import fs from "node:fs";
import path from "node:path";
import { detectSignals } from "../shared/signals.ts";
import type { SessionSummary, ToolEvent, TraceItem } from "../shared/types.ts";
import {
  buildSummaryFromItems,
  classifyPromptOrigin,
  classifyToolInterAgent,
  cleanTitle,
  cloneTraceItem,
  countLines,
  encodeSessionId,
  extractTextContent,
  formatInputPreview,
  isActiveFromMtime,
  normalizeItemTimestamps,
  parseTimestampMs,
  safeReaddir,
  safeStat,
  summarizeToolCall,
  truncatePreview,
} from "./common.ts";

export type TeamupDiscoveredFile = {
  filePath: string;
  project: string;
  runName: string;
  mtimeMs: number;
  size: number;
};

type TeamupResultJson = {
  agent?: string;
  state?: string;
  cwd?: string;
  brief?: string;
  session_id?: string;
  model?: string;
  started?: string;
  ended?: string;
  verdict?: string;
  verdict_text?: string;
  findings?: Array<{
    key?: string;
    severity?: string;
    where?: string;
    body?: string;
  }>;
  exit_code?: number;
};

const SIBLING_WINDOW_MS = 15 * 60 * 1000;

const SUMMARY_CACHE = new Map<
  string,
  { fingerprint: string; isRunning: boolean; summary: SessionSummary }
>();

// For each run, the item signatures at the last few byte offsets. Every reader has its
// own offset, so a list refresh must not replace what an open stream compares with.
const ITEM_SIGNATURES = new Map<string, Map<number, Map<string, string>>>();
const MAX_SIGNATURE_OFFSETS = 8;

function itemSignature(item: TraceItem): string {
  return `${item.charCount}:${item.tool?.outputLines ?? 0}:${item.tool?.isError ?? false}`;
}

const TEAMUP_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "dist",
  "build",
  "target",
  ".next",
]);

export function discoverTeamupFiles(teamupDir: string): TeamupDiscoveredFile[] {
  const results: TeamupDiscoveredFile[] = [];
  const collectRunsIn = (runsDir: string, project: string) => {
    const runEntries = safeReaddir(runsDir);
    for (const runEntry of runEntries) {
      if (!runEntry.isDirectory()) continue;
      const resultPath = path.join(runsDir, runEntry.name, "result.json");
      const st = safeStat(resultPath);
      if (!st || !st.isFile()) continue;
      results.push({
        filePath: resultPath,
        project,
        runName: runEntry.name,
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
    }
  };

  const walk = (dir: string, depth: number, topProject?: string) => {
    const entries = safeReaddir(dir);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === ".teamup") {
        collectRunsIn(
          path.join(dir, ".teamup", "runs"),
          topProject || path.basename(dir) || "teamup",
        );
        continue;
      }
      if (entry.name.startsWith(".") || TEAMUP_SKIP_DIRS.has(entry.name)) {
        continue;
      }
      if (depth < 3) {
        walk(
          path.join(dir, entry.name),
          depth + 1,
          topProject || entry.name,
        );
      }
    }
  };

  walk(teamupDir, 0);
  return results;
}

function readResultJson(filePath: string): TeamupResultJson | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as TeamupResultJson;
  } catch {
    return null;
  }
}

function extractRunLabel(runDirName: string, agent: string): string {
  // Format: 20261128-144254-64106-claude-claudeHiddenTasks
  const match = /^\d{8}-\d{6}-\d+-[^-]+-(.+)$/.exec(runDirName);
  const suffix = match?.[1] ?? runDirName;
  return agent ? `[${agent}] ${suffix}` : suffix;
}

function parseTeamupEvents(
  eventsPath: string,
  model?: string,
  defaultTimestamp?: string,
): TraceItem[] {
  if (!fs.existsSync(eventsPath)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(eventsPath, "utf8");
  } catch {
    return [];
  }

  const items: TraceItem[] = [];
  const toolIndexById = new Map<string, number>();
  const lines = raw.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof obj.type === "string" ? obj.type : "";
    const ts =
      typeof obj.timestamp === "string"
        ? obj.timestamp
        : typeof obj.ts === "string"
          ? obj.ts
          : defaultTimestamp;

    // Codex teamup JSONL stream format
    if (
      (type === "item.started" || type === "item.completed") &&
      obj.item &&
      typeof obj.item === "object"
    ) {
      const it = obj.item as Record<string, unknown>;
      const itType = typeof it.type === "string" ? it.type : "";
      const itId =
        typeof it.id === "string" && it.id ? it.id : `tu-ev-${i}`;

      if (itType === "reasoning" && type === "item.completed") {
        const text = typeof it.text === "string" ? it.text.trim() : "";
        const hasEncrypted =
          typeof it.encrypted_content === "string" &&
          it.encrypted_content.trim().length > 0;
        if (text) {
          const signals = detectSignals(text);
          const item: TraceItem = {
            id: `tu-reason-${itId}`,
            kind: "thinking",
            text,
            charCount: text.length,
          };
          if (ts) item.timestamp = ts;
          if (model) item.model = model;
          if (signals.length > 0) item.signals = signals;
          items.push(item);
        } else if (hasEncrypted) {
          const opaqueReason =
            "Encrypted reasoning block (summary withheld by provider)";
          const item: TraceItem = {
            id: `tu-reason-${itId}`,
            kind: "thinking",
            text: opaqueReason,
            charCount: 0,
            opaqueReason,
          };
          if (ts) item.timestamp = ts;
          if (model) item.model = model;
          items.push(item);
        }
      } else if (itType === "agent_message" && type === "item.completed") {
        const text = typeof it.text === "string" ? it.text.trim() : "";
        if (!text) continue;
        const item: TraceItem = {
          id: `tu-asst-${itId}`,
          kind: "assistant",
          text,
          charCount: text.length,
        };
        if (ts) item.timestamp = ts;
        if (model) item.model = model;
        items.push(item);
      } else if (itType === "command_execution" || itType === "web_search") {
        const name = itType === "command_execution" ? "Bash" : "web_search";
        const cmdOrQuery =
          typeof it.command === "string"
            ? it.command
            : typeof it.query === "string"
              ? it.query
              : "";
        const summary = summarizeToolCall(name, cmdOrQuery || it);
        const interAgent = classifyToolInterAgent(name, cmdOrQuery || it, "teamup");
        const outputRaw =
          typeof it.aggregated_output === "string" ? it.aggregated_output : "";
        const isError =
          (typeof it.exit_code === "number" && it.exit_code !== 0) ||
          it.status === "failed";
        const tool: ToolEvent = {
          id: itId,
          name,
          summary,
          inputPreview: formatInputPreview(cmdOrQuery || it),
          outputPreview: truncatePreview(outputRaw),
          outputLines: countLines(outputRaw),
          isError,
        };
        if (ts) tool.timestamp = ts;
        const traceItem: TraceItem = {
          id: `tool:${itId}`,
          kind: "tool",
          text: summary,
          charCount: summary.length,
          tool,
        };
        if (ts) traceItem.timestamp = ts;
        const tsMs = parseTimestampMs(ts);
        if (tsMs !== undefined) traceItem.timestampMs = tsMs;
        if (model) traceItem.model = model;
        if (interAgent) traceItem.interAgent = interAgent;

        const existingIdx = toolIndexById.get(itId);
        if (existingIdx !== undefined) {
          items[existingIdx] = traceItem;
        } else {
          toolIndexById.set(itId, items.length);
          items.push(traceItem);
        }
      } else if (itType === "error") {
        const msg = typeof it.message === "string" ? it.message.trim() : "";
        if (!msg) continue;
        const item: TraceItem = {
          id: `tu-err-${itId}`,
          kind: "system",
          text: msg,
          charCount: msg.length,
        };
        if (ts) item.timestamp = ts;
        items.push(item);
      }
      continue;
    }

    // Claude / generic stream assistant message
    if (type === "assistant" && obj.message && typeof obj.message === "object") {
      const msg = obj.message as Record<string, unknown>;
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (let bi = 0; bi < content.length; bi++) {
        const rawBlock = content[bi];
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === "thinking" && typeof block.thinking === "string") {
          const text = block.thinking.trim();
          const hasSignature =
            typeof block.signature === "string" &&
            block.signature.trim().length > 0;
          if (text) {
            const signals = detectSignals(text);
            const item: TraceItem = {
              id: `tu-${i}-${bi}-think`,
              kind: "thinking",
              text,
              charCount: text.length,
            };
            if (ts) item.timestamp = ts;
            if (model) item.model = model;
            if (signals.length > 0) item.signals = signals;
            items.push(item);
          } else if (hasSignature) {
            const opaqueReason =
              "Redacted thinking block (content withheld by Anthropic API)";
            const item: TraceItem = {
              id: `tu-${i}-${bi}-think`,
              kind: "thinking",
              text: opaqueReason,
              charCount: 0,
              opaqueReason,
            };
            if (ts) item.timestamp = ts;
            if (model) item.model = model;
            items.push(item);
          }
        } else if (block.type === "redacted_thinking") {
          const opaqueReason =
            "Redacted thinking block (content withheld by Anthropic API)";
          const item: TraceItem = {
            id: `tu-${i}-${bi}-redacted-think`,
            kind: "thinking",
            text: opaqueReason,
            charCount: 0,
            opaqueReason,
          };
          if (ts) item.timestamp = ts;
          if (model) item.model = model;
          items.push(item);
        } else if (block.type === "text" && typeof block.text === "string") {
          const text = block.text.trim();
          if (!text) continue;
          const item: TraceItem = {
            id: `tu-${i}-${bi}-asst`,
            kind: "assistant",
            text,
            charCount: text.length,
          };
          if (ts) item.timestamp = ts;
          if (model) item.model = model;
          items.push(item);
        } else if (block.type === "tool_use") {
          const useId =
            typeof block.id === "string" ? block.id : `tu-${i}-${bi}`;
          const name = typeof block.name === "string" ? block.name : "tool";
          const summary = summarizeToolCall(name, block.input);
          const interAgent = classifyToolInterAgent(name, block.input, "teamup");
          const tool: ToolEvent = {
            id: useId,
            name,
            summary,
            inputPreview: formatInputPreview(block.input),
            outputPreview: "",
            outputLines: 0,
            isError: false,
          };
          if (ts) tool.timestamp = ts;
          const item: TraceItem = {
            id: `tool:${useId}`,
            kind: "tool",
            text: summary,
            charCount: summary.length,
            tool,
          };
          if (ts) item.timestamp = ts;
          const tsMs = parseTimestampMs(ts);
          if (tsMs !== undefined) item.timestampMs = tsMs;
          if (model) item.model = model;
          if (interAgent) item.interAgent = interAgent;
          toolIndexById.set(useId, items.length);
          items.push(item);
        }
      }
      continue;
    }

    if (type === "user" && obj.message && typeof obj.message === "object") {
      const msg = obj.message as Record<string, unknown>;
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === "tool_result") {
          const useId =
            typeof block.tool_use_id === "string" ? block.tool_use_id : "";
          const idx = useId ? toolIndexById.get(useId) : undefined;
          if (idx !== undefined && items[idx]?.tool) {
            const out = extractTextContent(block.content);
            items[idx] = {
              ...items[idx],
              tool: {
                ...items[idx].tool!,
                outputPreview: truncatePreview(out),
                outputLines: countLines(out),
                isError: block.is_error === true,
              },
            };
          }
        }
      }
    }
  }

  return items;
}

function getRunMetaFilesState(resultFilePath: string): {
  totalBytes: number;
  maxMtimeMs: number;
  fingerprint: string;
} {
  const dir = path.dirname(resultFilePath);
  let totalBytes = 0;
  let maxMtimeMs = 0;
  const parts: string[] = [];
  for (const fname of ["result.json", "prompt.md", "events.jsonl", "reply.md"]) {
    const st = safeStat(path.join(dir, fname));
    if (st && st.isFile()) {
      totalBytes += st.size;
      if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
      parts.push(`${fname}:${st.size}:${st.mtimeMs}`);
    }
  }
  return { totalBytes, maxMtimeMs, fingerprint: parts.join("|") };
}

function getRunTimestampMs(result: TeamupResultJson | null, fallbackMs: number): number {
  if (result?.started) {
    const parsed = Date.parse(result.started);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallbackMs;
}

export function findTeamupSiblingRuns(
  resultFilePath: string,
  teamupDir: string,
): SessionSummary[] {
  const targetResult = readResultJson(resultFilePath);
  const targetSt = safeStat(resultFilePath);
  if (!targetSt) return [];

  const targetTs = getRunTimestampMs(targetResult, targetSt.mtimeMs);
  const runDir = path.dirname(resultFilePath);
  const runsDir = path.dirname(runDir);
  const entries = safeReaddir(runsDir);

  const siblings: Array<{ ts: number; summary: SessionSummary }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const siblingResultPath = path.join(runsDir, entry.name, "result.json");
    if (path.resolve(siblingResultPath) === path.resolve(resultFilePath)) {
      continue;
    }
    const st = safeStat(siblingResultPath);
    if (!st || !st.isFile()) continue;
    const sibResult = readResultJson(siblingResultPath);
    const sibTs = getRunTimestampMs(sibResult, st.mtimeMs);
    if (Math.abs(sibTs - targetTs) <= SIBLING_WINDOW_MS) {
      const summary = summarizeTeamupFile(siblingResultPath, teamupDir);
      if (summary) siblings.push({ ts: sibTs, summary });
    }
  }

  siblings.sort((a, b) => a.ts - b.ts);
  return siblings.map((s) => s.summary);
}

export function parseTeamupFile(
  resultFilePath: string,
  teamupDir: string,
  includeLinkedRuns = true,
): {
  summary: SessionSummary;
  items: TraceItem[];
  byteOffset: number;
  linkedRuns: SessionSummary[];
} | null {
  const st = safeStat(resultFilePath);
  if (!st || !st.isFile()) return null;

  const result = readResultJson(resultFilePath);
  if (!result) return null;

  const runDir = path.dirname(resultFilePath);
  const runDirName = path.basename(runDir);
  const rel = path.relative(teamupDir, resultFilePath);
  const project = rel.split(path.sep)[0] || "teamup";
  const metaState = getRunMetaFilesState(resultFilePath);

  const agent = typeof result.agent === "string" ? result.agent : "agent";
  const model =
    typeof result.model === "string" && result.model
      ? result.model
      : agent;
  const startedAt =
    typeof result.started === "string" ? result.started : undefined;
  const endedAt = typeof result.ended === "string" ? result.ended : undefined;

  const items: TraceItem[] = [];

  const promptPath = path.join(runDir, "prompt.md");
  if (fs.existsSync(promptPath)) {
    try {
      const promptText = fs.readFileSync(promptPath, "utf8").trim();
      if (promptText) {
        const classified = classifyPromptOrigin({
          text: promptText,
          provider: "teamup",
          isFirstUserPrompt: true,
          toAgentHint: agent,
        });
        const item: TraceItem = {
          id: "tu-prompt",
          kind: "user",
          text: promptText,
          charCount: promptText.length,
          origin: classified.origin,
        };
        if (startedAt) {
          item.timestamp = startedAt;
          const startedMs = parseTimestampMs(startedAt);
          if (startedMs !== undefined) item.timestampMs = startedMs;
        }
        if (classified.interAgent) item.interAgent = classified.interAgent;
        items.push(item);
      }
    } catch {
      // ignore
    }
  }

  const eventsPath = path.join(runDir, "events.jsonl");
  const eventItems = parseTeamupEvents(eventsPath, model, startedAt);
  items.push(...eventItems);

  const replyPath = path.join(runDir, "reply.md");
  if (fs.existsSync(replyPath)) {
    try {
      const replyText = fs.readFileSync(replyPath, "utf8").trim();
      if (replyText) {
        const lastAssistant = [...items]
          .reverse()
          .find((it) => it.kind === "assistant");
        if (!lastAssistant || lastAssistant.text.trim() !== replyText) {
          const item: TraceItem = {
            id: "tu-reply",
            kind: "assistant",
            text: replyText,
            charCount: replyText.length,
          };
          if (endedAt || startedAt) item.timestamp = endedAt || startedAt;
          if (model) item.model = model;
          items.push(item);
        }
      }
    } catch {
      // ignore
    }
  }

  if (result.verdict || result.verdict_text || (result.findings && result.findings.length > 0)) {
    const lines: string[] = [];
    if (result.verdict || result.verdict_text) {
      lines.push(
        `Verdict: ${result.verdict ?? "DONE"}${result.verdict_text ? ` - ${result.verdict_text}` : ""}`,
      );
    }
    if (Array.isArray(result.findings) && result.findings.length > 0) {
      for (const f of result.findings) {
        const sev = f.severity ? `[${f.severity}] ` : "";
        const where = f.where ? `(${f.where}) ` : "";
        const body = f.body ?? f.key ?? "";
        if (body) lines.push(`${sev}${where}${body}`);
      }
    }
    const text = lines.join("\n").trim();
    if (text) {
      const item: TraceItem = {
        id: "tu-verdict",
        kind: "system",
        text,
        charCount: text.length,
        origin: "system",
      };
      if (endedAt || startedAt) item.timestamp = endedAt || startedAt;
      items.push(item);
    }
  }

  const id = encodeSessionId("teamup", resultFilePath, teamupDir);
  const label = extractRunLabel(runDirName, agent);
  const rawTitle = result.verdict ? `${label} (${result.verdict})` : label;
  const title = cleanTitle(rawTitle, label);
  const updatedMs = metaState.maxMtimeMs || st.mtimeMs;
  const updatedIso = new Date(updatedMs).toISOString();
  normalizeItemTimestamps(items, startedAt, updatedIso);
  const isRunning = result.state === "running";

  const cwd =
    typeof result.cwd === "string" && result.cwd.trim()
      ? result.cwd.trim()
      : path.join(teamupDir, project);

  const summary = buildSummaryFromItems({
    id,
    provider: "teamup",
    title,
    project,
    cwd,
    filePath: resultFilePath,
    model,
    updatedAt: updatedIso,
    startedAt,
    isActive: isRunning || isActiveFromMtime(updatedMs),
    items,
  });

  SUMMARY_CACHE.set(resultFilePath, {
    fingerprint: metaState.fingerprint,
    isRunning,
    summary,
  });

  const byOffset = ITEM_SIGNATURES.get(resultFilePath) ?? new Map();
  ITEM_SIGNATURES.set(resultFilePath, byOffset);
  byOffset.delete(metaState.totalBytes);
  byOffset.set(
    metaState.totalBytes,
    new Map(items.map((it) => [it.id, itemSignature(it)])),
  );
  if (byOffset.size > MAX_SIGNATURE_OFFSETS) {
    byOffset.delete(byOffset.keys().next().value!);
  }

  const linkedRuns = includeLinkedRuns
    ? findTeamupSiblingRuns(resultFilePath, teamupDir)
    : [];

  return {
    summary,
    items: items.map(cloneTraceItem),
    byteOffset: metaState.totalBytes,
    linkedRuns,
  };
}

export function summarizeTeamupFile(
  resultFilePath: string,
  teamupDir: string,
): SessionSummary | null {
  const st = safeStat(resultFilePath);
  if (!st || !st.isFile()) return null;

  const metaState = getRunMetaFilesState(resultFilePath);
  const cached = SUMMARY_CACHE.get(resultFilePath);
  if (cached && cached.fingerprint === metaState.fingerprint) {
    return {
      ...cached.summary,
      isActive:
        cached.isRunning ||
        isActiveFromMtime(metaState.maxMtimeMs || st.mtimeMs),
    };
  }

  const parsed = parseTeamupFile(resultFilePath, teamupDir, false);
  return parsed?.summary ?? null;
}

export function readTeamupIncremental(
  resultFilePath: string,
  teamupDir: string,
  fromByteOffset: number,
): {
  items: TraceItem[];
  summary: SessionSummary;
  byteOffset: number;
} | null {
  const metaState = getRunMetaFilesState(resultFilePath);
  if (metaState.totalBytes === fromByteOffset) {
    const summary = summarizeTeamupFile(resultFilePath, teamupDir);
    if (!summary) return null;
    return { items: [], summary, byteOffset: fromByteOffset };
  }

  const previous = ITEM_SIGNATURES.get(resultFilePath)?.get(fromByteOffset);
  const parsed = parseTeamupFile(resultFilePath, teamupDir, false);
  if (!parsed) return null;

  const changed = parsed.items.filter(
    (it) => previous?.get(it.id) !== itemSignature(it),
  );

  return {
    items: changed,
    summary: parsed.summary,
    byteOffset: parsed.byteOffset,
  };
}
