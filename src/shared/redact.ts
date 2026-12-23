import os from "node:os";
import { detectSignals } from "./signals.ts";
import type {
  HerdrSnapshotResponse,
  InterAgentMeta,
  RedactionOptions,
  SessionDetail,
  SessionSummary,
  TimelineResponse,
  ToolEvent,
  TraceItem,
} from "./types.ts";

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const API_KEY_RE =
  /\b(?:(?:sk|pk|rk)-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g;
const TAILNET_IP_RE =
  /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:\d{1,3}|x)\.(?:\d{1,3}|x)\b/gi;
const USER_HOME_RE = /\/(?:Users|home)\/[A-Za-z0-9._-]+/g;
const ENCODED_USER_HOME_RE = /%2F(?:Users|home)%2F[A-Za-z0-9._-]+/gi;
const CLAUDE_SLUG_HOME_RE = /(^|[\s/])-(?:Users|home)-[A-Za-z0-9._-]+(?=-|\/|$)/g;

const GENERIC_USERNAMES = new Set(["root", "user", "admin", "nobody", "daemon"]);
const GENERIC_HOSTNAMES = new Set(["localhost", "macbook", "unknown"]);

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getLocalUsernameRegex(): RegExp | null {
  try {
    const username = os.userInfo().username?.trim();
    if (
      !username ||
      username.length < 3 ||
      GENERIC_USERNAMES.has(username.toLowerCase())
    ) {
      return null;
    }
    return new RegExp(escapeRegExp(username), "gi");
  } catch {
    return null;
  }
}

function getLocalHostnameRegex(): RegExp | null {
  try {
    const rawHost = os.hostname()?.trim().replace(/\.local$/i, "");
    if (
      !rawHost ||
      rawHost.length < 4 ||
      GENERIC_HOSTNAMES.has(rawHost.toLowerCase())
    ) {
      return null;
    }
    return new RegExp(escapeRegExp(rawHost), "gi");
  } catch {
    return null;
  }
}

const LOCAL_USERNAME_RE = getLocalUsernameRegex();
const LOCAL_HOSTNAME_RE = getLocalHostnameRegex();

function getEnvRedactTerms(): string[] {
  const raw =
    process.env.TRACE_REDACT_TERMS ??
    process.env.TRACE_COMPANION_REDACT ??
    "";
  if (!raw.trim()) return [];
  return raw
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function compileCustomTerms(customTerms?: string[]): RegExp | null {
  const merged = [...getEnvRedactTerms(), ...(customTerms ?? [])];
  if (merged.length === 0) return null;
  const cleaned = Array.from(
    new Set(
      merged
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    ),
  ).sort((a, b) => b.length - a.length);
  if (cleaned.length === 0) return null;
  return new RegExp(cleaned.map(escapeRegExp).join("|"), "gi");
}

export function redactText(text: string, options?: RedactionOptions): string {
  if (!options?.enabled || !text) return text;
  const customRe = compileCustomTerms(options.customTerms);
  return redactTextWithCompiled(text, customRe);
}

function redactTextWithCompiled(text: string, customRe: RegExp | null): string {
  if (!text) return text;
  let out = text;
  out = out.replace(EMAIL_RE, "[email]");
  out = out.replace(BEARER_RE, "Bearer [redacted]");
  out = out.replace(API_KEY_RE, "[token]");
  out = out.replace(TAILNET_IP_RE, "[tailnet-ip]");
  out = out.replace(USER_HOME_RE, "~");
  out = out.replace(ENCODED_USER_HOME_RE, "~");
  out = out.replace(CLAUDE_SLUG_HOME_RE, "$1~");
  if (LOCAL_HOSTNAME_RE) {
    out = out.replace(LOCAL_HOSTNAME_RE, "[host]");
  }
  if (customRe) {
    out = out.replace(customRe, "[redacted]");
  }
  if (LOCAL_USERNAME_RE) {
    out = out.replace(LOCAL_USERNAME_RE, "[user]");
  }
  return out;
}

function redactToolWithCompiled(
  tool: ToolEvent,
  customRe: RegExp | null,
): ToolEvent {
  return {
    ...tool,
    name: redactTextWithCompiled(tool.name, customRe),
    summary: redactTextWithCompiled(tool.summary, customRe),
    inputPreview: redactTextWithCompiled(tool.inputPreview, customRe),
    outputPreview: redactTextWithCompiled(tool.outputPreview, customRe),
  };
}

export function redactToolEvent(
  tool: ToolEvent,
  options?: RedactionOptions,
): ToolEvent {
  if (!options?.enabled) return tool;
  return redactToolWithCompiled(tool, compileCustomTerms(options.customTerms));
}

function redactInterAgentWithCompiled(
  meta: InterAgentMeta,
  customRe: RegExp | null,
): InterAgentMeta {
  const next: InterAgentMeta = {};
  if (meta.channel !== undefined) next.channel = meta.channel;
  if (meta.fromAgent !== undefined) {
    next.fromAgent = redactTextWithCompiled(meta.fromAgent, customRe);
  }
  if (meta.toAgent !== undefined) {
    next.toAgent = redactTextWithCompiled(meta.toAgent, customRe);
  }
  if (meta.summary !== undefined) {
    next.summary = redactTextWithCompiled(meta.summary, customRe);
  }
  return next;
}

function redactTraceItemWithCompiled(
  item: TraceItem,
  customRe: RegExp | null,
): TraceItem {
  const text = redactTextWithCompiled(item.text, customRe);
  const next: TraceItem = {
    ...item,
    text,
    charCount: item.opaqueReason ? 0 : text.length,
  };
  if (item.model !== undefined) {
    next.model = redactTextWithCompiled(item.model, customRe);
  }
  if (item.subagentId !== undefined) {
    next.subagentId = redactTextWithCompiled(item.subagentId, customRe);
  }
  if (item.subagentLabel !== undefined) {
    next.subagentLabel = redactTextWithCompiled(item.subagentLabel, customRe);
  }
  if (item.tool !== undefined) {
    next.tool = redactToolWithCompiled(item.tool, customRe);
  }
  if (item.interAgent !== undefined) {
    next.interAgent = redactInterAgentWithCompiled(item.interAgent, customRe);
  }
  if (item.opaqueReason !== undefined) {
    next.opaqueReason = redactTextWithCompiled(item.opaqueReason, customRe);
  }
  if (item.kind === "thinking" && !item.opaqueReason) {
    const signals = detectSignals(text);
    if (signals.length > 0) {
      next.signals = signals;
    } else {
      delete next.signals;
    }
  } else if (item.signals && item.signals.length > 0) {
    next.signals = item.signals.map((s) => ({
      ...s,
      excerpt: redactTextWithCompiled(s.excerpt, customRe),
    }));
  }
  return next;
}

export function redactTraceItem(
  item: TraceItem,
  options?: RedactionOptions,
): TraceItem {
  if (!options?.enabled) return item;
  return redactTraceItemWithCompiled(
    item,
    compileCustomTerms(options.customTerms),
  );
}

function redactSummaryWithCompiled(
  summary: SessionSummary,
  customRe: RegExp | null,
): SessionSummary {
  const next: SessionSummary = {
    ...summary,
    title: redactTextWithCompiled(summary.title, customRe),
    project: redactTextWithCompiled(summary.project, customRe),
    filePath: redactTextWithCompiled(summary.filePath, customRe),
  };
  if (summary.cwd !== undefined) {
    next.cwd = redactTextWithCompiled(summary.cwd, customRe);
  }
  if (summary.model !== undefined) {
    next.model = redactTextWithCompiled(summary.model, customRe);
  }
  if (summary.agentName !== undefined) {
    next.agentName = redactTextWithCompiled(summary.agentName, customRe);
  }
  if (summary.activeSubagentNames !== undefined) {
    next.activeSubagentNames = summary.activeSubagentNames.map((n) =>
      redactTextWithCompiled(n, customRe),
    );
  }
  if (summary.swarmTitle !== undefined) {
    next.swarmTitle = redactTextWithCompiled(summary.swarmTitle, customRe);
  }
  return next;
}

export function redactHerdrSnapshot(
  snapshot: HerdrSnapshotResponse,
  options?: RedactionOptions,
): HerdrSnapshotResponse {
  if (!options?.enabled) return snapshot;
  const customRe = compileCustomTerms(options.customTerms);
  return {
    available: snapshot.available,
    ...(snapshot.focusedPaneId !== undefined
      ? { focusedPaneId: redactTextWithCompiled(snapshot.focusedPaneId, customRe) }
      : {}),
    updatedAt: snapshot.updatedAt,
    panes: snapshot.panes.map((pane) => ({
      paneId: redactTextWithCompiled(pane.paneId, customRe),
      ...(pane.workspaceId !== undefined
        ? { workspaceId: redactTextWithCompiled(pane.workspaceId, customRe) }
        : {}),
      ...(pane.tabId !== undefined
        ? { tabId: redactTextWithCompiled(pane.tabId, customRe) }
        : {}),
      provider: pane.provider,
      status: pane.status,
      focused: pane.focused,
      cwd: redactTextWithCompiled(pane.cwd, customRe),
      title: redactTextWithCompiled(pane.title, customRe),
      ...(pane.matchedSessionId !== undefined
        ? { matchedSessionId: pane.matchedSessionId }
        : {}),
      ...(pane.matchedSessionTitle !== undefined
        ? {
            matchedSessionTitle: redactTextWithCompiled(
              pane.matchedSessionTitle,
              customRe,
            ),
          }
        : {}),
      ...(pane.matchConfidence !== undefined
        ? { matchConfidence: pane.matchConfidence }
        : {}),
      ...(pane.activeSubagentCount !== undefined
        ? { activeSubagentCount: pane.activeSubagentCount }
        : {}),
      ...(pane.activeSubagentNames !== undefined
        ? {
            activeSubagentNames: pane.activeSubagentNames.map((name) =>
              redactTextWithCompiled(name, customRe),
            ),
          }
        : {}),
      ...(pane.swarmTitle !== undefined
        ? { swarmTitle: redactTextWithCompiled(pane.swarmTitle, customRe) }
        : {}),
    })),
  };
}

export function redactTimelineResponse(
  timeline: TimelineResponse,
  options?: RedactionOptions,
): TimelineResponse {
  if (!options?.enabled) return timeline;
  const customRe = compileCustomTerms(options.customTerms);
  return {
    ...timeline,
    lanes: timeline.lanes.map((lane) => ({
      ...lane,
      title: redactTextWithCompiled(lane.title, customRe),
      project: redactTextWithCompiled(lane.project, customRe),
      ...(lane.model !== undefined
        ? { model: redactTextWithCompiled(lane.model, customRe) }
        : {}),
    })),
    events: timeline.events.map((ev) => {
      const text = redactTextWithCompiled(ev.text, customRe);
      const next = {
        ...ev,
        sessionTitle: redactTextWithCompiled(ev.sessionTitle, customRe),
        text,
        charCount: ev.opaqueReason ? 0 : text.length,
      };
      if (ev.model !== undefined) {
        next.model = redactTextWithCompiled(ev.model, customRe);
      }
      if (ev.subagentLabel !== undefined) {
        next.subagentLabel = redactTextWithCompiled(ev.subagentLabel, customRe);
      }
      if (ev.interAgent !== undefined) {
        next.interAgent = redactInterAgentWithCompiled(ev.interAgent, customRe);
      }
      if (ev.opaqueReason !== undefined) {
        next.opaqueReason = redactTextWithCompiled(ev.opaqueReason, customRe);
      }
      if (ev.tool !== undefined) {
        next.tool = redactToolWithCompiled(ev.tool, customRe);
      }
      if (ev.associatedTools !== undefined) {
        next.associatedTools = ev.associatedTools.map((t) =>
          redactToolWithCompiled(t, customRe),
        );
      }
      if (ev.kind === "thinking" && !ev.opaqueReason) {
        const signals = detectSignals(text);
        if (signals.length > 0) {
          next.signals = signals;
        } else {
          delete next.signals;
        }
      } else if (ev.signals && ev.signals.length > 0) {
        next.signals = ev.signals.map((s) => ({
          ...s,
          excerpt: redactTextWithCompiled(s.excerpt, customRe),
        }));
      }
      return next;
    }),
  };
}

export function redactSessionSummary(
  summary: SessionSummary,
  options?: RedactionOptions,
): SessionSummary {
  if (!options?.enabled) return summary;
  return redactSummaryWithCompiled(
    summary,
    compileCustomTerms(options.customTerms),
  );
}

export function redactSessionDetail(
  detail: SessionDetail,
  options?: RedactionOptions,
): SessionDetail {
  if (!options?.enabled) return detail;
  const customRe = compileCustomTerms(options.customTerms);
  const items = detail.items.map((item) =>
    redactTraceItemWithCompiled(item, customRe),
  );
  const summary = redactSummaryWithCompiled(detail.summary, customRe);
  let thinkingCount = 0;
  let thinkingChars = 0;
  let signalCount = 0;
  for (const item of items) {
    if (item.kind === "thinking") {
      if (!item.opaqueReason) {
        thinkingCount += 1;
        thinkingChars += item.charCount;
      }
      signalCount += item.signals?.length ?? 0;
    }
  }
  summary.thinkingCount = thinkingCount;
  summary.thinkingChars = thinkingChars;
  summary.signalCount = signalCount;

  return {
    summary,
    items,
    subagents: detail.subagents.map((s) =>
      redactSummaryWithCompiled(s, customRe),
    ),
    linkedRuns: detail.linkedRuns.map((s) =>
      redactSummaryWithCompiled(s, customRe),
    ),
    byteOffset: detail.byteOffset,
  };
}
