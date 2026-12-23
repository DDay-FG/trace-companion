import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { redactText } from "../shared/redact.ts";
import type {
  HerdrAgentStatus,
  HerdrPaneSummary,
  HerdrSnapshotResponse,
  Provider,
  RedactionOptions,
  SessionSummary,
} from "../shared/types.ts";

export type HerdrRawFetcher = () => Promise<unknown | null>;

export type HerdrOptions = {
  timeoutMs?: number;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  fetchRawSnapshot?: HerdrRawFetcher;
  herdrBin?: string;
};

type ParsedRawPane = {
  paneId: string;
  workspaceId?: string;
  tabId?: string;
  provider: Provider | "unknown";
  status: HerdrAgentStatus;
  focused: boolean;
  cwd: string;
  title: string;
  stateChangeSeq: number;
  revision: number;
  orderIndex: number;
};

type ParsedRawSnapshot = {
  focusedPaneId?: string;
  panes: ParsedRawPane[];
};

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "this",
  "that",
  "into",
  "your",
  "our",
  "are",
  "was",
  "were",
  "has",
  "have",
  "not",
  "but",
  "can",
  "all",
  "new",
  "run",
]);

const SPINNER_PREFIX_RE = /^[\u25d0-\u25d3\u2800-\u28ff\u2733\u273b\u2722\u25cf\u25cb\u25cc\u25ef\u2022\u2299\u27f3\u21bb•·*✳✶✻✢⏳🔄]+\s*/u;

const encoder = new TextEncoder();

function formatSseEvent(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function resolveHerdrBinary(override?: string): string | null {
  if (override) return override;
  const fromPath = Bun.which("herdr");
  if (fromPath) return fromPath;
  const candidates = [
    join(homedir(), ".local", "bin", "herdr"),
    "/opt/homebrew/bin/herdr",
    "/usr/local/bin/herdr",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export async function execHerdrSnapshot(
  timeoutMs = 1500,
  herdrBin?: string,
): Promise<unknown | null> {
  const bin = resolveHerdrBinary(herdrBin);
  if (!bin) return null;

  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    proc = Bun.spawn([bin, "api", "snapshot"], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });

    const stdoutPromise = new Response(proc.stdout as ReadableStream).text();
    const exitPromise = proc.exited;

    const result = await Promise.race([
      Promise.all([exitPromise, stdoutPromise]).then(([exitCode, stdout]) => ({
        timedOut: false as const,
        exitCode,
        stdout,
      })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      }),
    ]);

    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    if (result.timedOut) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore kill failures on already-exited process
      }
      return null;
    }

    if (result.exitCode !== 0 || !result.stdout.trim()) {
      return null;
    }

    return JSON.parse(result.stdout) as unknown;
  } catch {
    if (timer) {
      clearTimeout(timer);
    }
    if (proc) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }
    return null;
  }
}

export function normalizeHerdrProvider(raw: unknown): Provider | "unknown" {
  if (typeof raw !== "string") return "unknown";
  const value = raw.trim().toLowerCase();
  if (value === "claude" || value === "claude-code" || value === "claude_code") {
    return "claude";
  }
  if (value === "codex" || value === "openai-codex" || value === "codex-cli") {
    return "codex";
  }
  if (value === "agy" || value === "antigravity" || value === "antigravity-cli") {
    return "agy";
  }
  if (value === "grok" || value === "grok-cli") {
    return "grok";
  }
  if (value === "teamup") {
    return "teamup";
  }
  return "unknown";
}

export function normalizeHerdrStatus(raw: unknown): HerdrAgentStatus {
  if (typeof raw !== "string") return "unknown";
  const value = raw.trim().toLowerCase();
  if (
    value === "working" ||
    value === "running" ||
    value === "busy" ||
    value === "thinking" ||
    value === "active"
  ) {
    return "working";
  }
  if (
    value === "idle" ||
    value === "ready" ||
    value === "waiting" ||
    value === "done"
  ) {
    return "idle";
  }
  if (
    value === "blocked" ||
    value === "needs_input" ||
    value === "waiting_input" ||
    value === "attention" ||
    value === "error"
  ) {
    return "blocked";
  }
  return "unknown";
}

function cleanTerminalTitle(stripped: unknown, raw: unknown): string {
  if (typeof stripped === "string" && stripped.trim().length > 0) {
    return stripped.trim();
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim().replace(SPINNER_PREFIX_RE, "").trim();
  }
  return "";
}

export function parseHerdrRawSnapshot(raw: unknown): ParsedRawSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as Record<string, unknown>;
  const resultObj =
    root.result && typeof root.result === "object"
      ? (root.result as Record<string, unknown>)
      : root;
  const snapshotObj =
    resultObj.snapshot && typeof resultObj.snapshot === "object"
      ? (resultObj.snapshot as Record<string, unknown>)
      : null;

  if (!snapshotObj) return null;

  const rawAgents = Array.isArray(snapshotObj.agents) ? snapshotObj.agents : [];
  let focusedPaneId =
    typeof snapshotObj.focused_pane_id === "string" &&
    snapshotObj.focused_pane_id.trim().length > 0
      ? snapshotObj.focused_pane_id.trim()
      : undefined;

  const panes: ParsedRawPane[] = [];
  for (let i = 0; i < rawAgents.length; i++) {
    const entry = rawAgents[i];
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const paneId =
      typeof item.pane_id === "string" ? item.pane_id.trim() : "";
    if (!paneId) continue;

    const focused =
      item.focused === true ||
      (focusedPaneId !== undefined && paneId === focusedPaneId);
    if (focused && !focusedPaneId) {
      focusedPaneId = paneId;
    }

    const fgCwd =
      typeof item.foreground_cwd === "string" ? item.foreground_cwd.trim() : "";
    const baseCwd = typeof item.cwd === "string" ? item.cwd.trim() : "";
    const cwd = fgCwd || baseCwd;

    const workspaceId =
      typeof item.workspace_id === "string" && item.workspace_id.trim()
        ? item.workspace_id.trim()
        : undefined;
    const tabId =
      typeof item.tab_id === "string" && item.tab_id.trim()
        ? item.tab_id.trim()
        : undefined;

    panes.push({
      paneId,
      workspaceId,
      tabId,
      provider: normalizeHerdrProvider(item.agent),
      status: normalizeHerdrStatus(item.agent_status),
      focused,
      cwd,
      title: cleanTerminalTitle(
        item.terminal_title_stripped,
        item.terminal_title,
      ),
      stateChangeSeq:
        typeof item.state_change_seq === "number" ? item.state_change_seq : 0,
      revision: typeof item.revision === "number" ? item.revision : 0,
      orderIndex: i,
    });
  }

  return { focusedPaneId, panes };
}

function normalizeFsPath(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return "";
  let expanded = trimmed;
  if (expanded === "~") {
    expanded = homedir();
  } else if (expanded.startsWith("~/")) {
    expanded = join(homedir(), expanded.slice(2));
  }
  const collapsed = expanded.replace(/\/+/g, "/");
  const withoutTrailing =
    collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
  return withoutTrailing.toLowerCase();
}

function tokenizeTitle(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
  return new Set(tokens);
}

type MatchEdge = {
  paneIdx: number;
  sessionIdx: number;
  score: number;
  confidence: "exact" | "cwd" | "provider";
  panePriority: number;
  updatedMs: number;
};

function scoreTitleOverlap(
  paneTitle: string,
  candidateTitle: string,
): { titleScore: number; hasExactTitle: boolean } {
  if (paneTitle.length < 3 || candidateTitle.length < 3) {
    return { titleScore: 0, hasExactTitle: false };
  }
  if (paneTitle === candidateTitle) {
    return { titleScore: 1200, hasExactTitle: true };
  }
  if (
    (paneTitle.length >= 5 && candidateTitle.includes(paneTitle)) ||
    (candidateTitle.length >= 5 && paneTitle.includes(candidateTitle))
  ) {
    return { titleScore: 950, hasExactTitle: true };
  }
  const paneTokens = tokenizeTitle(paneTitle);
  const sessionTokens = tokenizeTitle(candidateTitle);
  if (paneTokens.size === 0 || sessionTokens.size === 0) {
    return { titleScore: 0, hasExactTitle: false };
  }
  let overlap = 0;
  for (const token of paneTokens) {
    if (sessionTokens.has(token)) overlap++;
  }
  if (overlap === 0) {
    return { titleScore: 0, hasExactTitle: false };
  }
  const paneCoverage = overlap / paneTokens.size;
  const unionSize = paneTokens.size + sessionTokens.size - overlap;
  const jaccard = unionSize > 0 ? overlap / unionSize : 0;
  if (overlap >= 2 || (paneTokens.size === 1 && overlap === 1)) {
    return {
      titleScore: 450 + Math.round(paneCoverage * 350 + jaccard * 150),
      hasExactTitle: overlap >= 2 && paneCoverage >= 0.5,
    };
  }
  return {
    titleScore: 180 + Math.round(paneCoverage * 120),
    hasExactTitle: false,
  };
}

// A working agent writes to its session file all the time. A file that did not change for
// an hour belongs to a different session, even when its title looks the same.
const WORKING_PANE_MAX_AGE_MS = 60 * 60 * 1000;
const STALE_SESSION_PENALTY = 5000;

function scorePair(
  pane: ParsedRawPane,
  session: SessionSummary,
  providerRecencyRank: number,
  homeNorm: string,
): { score: number; confidence: "exact" | "cwd" | "provider" } {
  const paneTitle = pane.title.trim().toLowerCase();
  const sessionTitle = session.title.trim().toLowerCase();
  const swarmTitle = (session.swarmTitle ?? "").trim().toLowerCase();

  const mainTitle = scoreTitleOverlap(paneTitle, sessionTitle);
  const swarmMatch = swarmTitle
    ? scoreTitleOverlap(paneTitle, swarmTitle)
    : { titleScore: 0, hasExactTitle: false };
  const titleScore = Math.max(mainTitle.titleScore, swarmMatch.titleScore);
  const hasExactTitle = mainTitle.hasExactTitle || swarmMatch.hasExactTitle;

  let cwdScore = 0;
  let hasCwdMatch = false;
  const paneCwdNorm = normalizeFsPath(pane.cwd);
  const sessionCwdNorm = session.cwd ? normalizeFsPath(session.cwd) : "";
  const paneIsHome = paneCwdNorm === homeNorm;

  if (paneCwdNorm && sessionCwdNorm) {
    if (paneCwdNorm === sessionCwdNorm) {
      cwdScore = paneIsHome ? 90 : 320;
      hasCwdMatch = true;
    } else if (
      !paneIsHome &&
      sessionCwdNorm !== homeNorm &&
      (sessionCwdNorm.startsWith(`${paneCwdNorm}/`) ||
        paneCwdNorm.startsWith(`${sessionCwdNorm}/`))
    ) {
      cwdScore = 180;
      hasCwdMatch = true;
    }
  }

  if (!hasCwdMatch && paneCwdNorm && !paneIsHome && session.project) {
    const paneBase = basename(paneCwdNorm).toLowerCase();
    const projectNorm = session.project.trim().toLowerCase();
    if (paneBase.length >= 2 && paneBase === projectNorm) {
      cwdScore = 160;
      hasCwdMatch = true;
    }
  }

  const activeSubs = session.activeSubagentCount ?? 0;
  const swarmCoordinatorBonus =
    activeSubs > 0
      ? 220
      : session.subagentCount > 0 && session.isActive
        ? 120
        : 0;

  const activityScore =
    (pane.status === "working" && session.isActive ? 140 : 0) +
    (session.isActive ? 65 : 0) +
    swarmCoordinatorBonus;
  const recencyScore = Math.max(0, 50 - providerRecencyRank * 2);
  const contentBonus =
    (session.thinkingCount > 0 ? 15 : 0) +
    (session.thinkingChars > 200 ? 5 : 0);

  const isStale =
    pane.status === "working" &&
    Date.now() - Date.parse(session.updatedAt) > WORKING_PANE_MAX_AGE_MS;
  const stalePenalty = isStale ? STALE_SESSION_PENALTY : 0;

  const confidence: "exact" | "cwd" | "provider" = hasExactTitle
    ? "exact"
    : hasCwdMatch
      ? "cwd"
      : "provider";

  return {
    score:
      titleScore +
      cwdScore +
      activityScore +
      recencyScore +
      contentBonus -
      stalePenalty,
    confidence,
  };
}

export function matchHerdrPanesToSessions(
  rawPanes: ParsedRawPane[],
  sessions: SessionSummary[],
): HerdrPaneSummary[] {
  const homeNorm = normalizeFsPath(homedir());
  const topLevelSessions = sessions
    .filter((s) => !s.parentSessionId)
    .slice()
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  // Track per-provider recency rank for smooth tiebreaking
  const providerCounters = new Map<Provider, number>();
  const sessionRank = new Map<number, number>();
  const sessionUpdatedMs = topLevelSessions.map((s) => Date.parse(s.updatedAt) || 0);
  for (let i = 0; i < topLevelSessions.length; i++) {
    const prov = topLevelSessions[i]!.provider;
    const rank = providerCounters.get(prov) ?? 0;
    sessionRank.set(i, rank);
    providerCounters.set(prov, rank + 1);
  }

  const edges: MatchEdge[] = [];
  for (let pIdx = 0; pIdx < rawPanes.length; pIdx++) {
    const pane = rawPanes[pIdx]!;
    if (pane.provider === "unknown") continue;

    const panePriority =
      (pane.focused ? 1_000_000 : 0) +
      (pane.status === "working" ? 500_000 : 0) +
      Math.min(pane.stateChangeSeq, 100_000) * 2 +
      Math.min(pane.revision, 50_000);

    for (let sIdx = 0; sIdx < topLevelSessions.length; sIdx++) {
      const session = topLevelSessions[sIdx]!;
      if (session.provider !== pane.provider) continue;
      const { score, confidence } = scorePair(
        pane,
        session,
        sessionRank.get(sIdx) ?? 25,
        homeNorm,
      );
      edges.push({
        paneIdx: pIdx,
        sessionIdx: sIdx,
        score,
        confidence,
        panePriority,
        updatedMs: sessionUpdatedMs[sIdx] ?? 0,
      });
    }
  }

  edges.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.panePriority !== a.panePriority) return b.panePriority - a.panePriority;
    if (b.updatedMs !== a.updatedMs) return b.updatedMs - a.updatedMs;
    if (a.paneIdx !== b.paneIdx) return a.paneIdx - b.paneIdx;
    return a.sessionIdx - b.sessionIdx;
  });

  const assignedByPane = new Map<
    number,
    { session: SessionSummary; confidence: "exact" | "cwd" | "provider" }
  >();
  const claimedSessions = new Set<number>();

  // Pass 1: assign unique sessions by highest global match score
  for (const edge of edges) {
    if (assignedByPane.has(edge.paneIdx) || claimedSessions.has(edge.sessionIdx)) {
      continue;
    }
    assignedByPane.set(edge.paneIdx, {
      session: topLevelSessions[edge.sessionIdx]!,
      confidence: edge.confidence,
    });
    claimedSessions.add(edge.sessionIdx);
  }

  // Pass 2: if more panes exist than sessions of that provider, fall back to best provider session
  for (const edge of edges) {
    if (assignedByPane.has(edge.paneIdx)) continue;
    assignedByPane.set(edge.paneIdx, {
      session: topLevelSessions[edge.sessionIdx]!,
      confidence: edge.confidence,
    });
  }

  return rawPanes.map((pane, idx) => {
    const match = assignedByPane.get(idx);
    const out: HerdrPaneSummary = {
      paneId: pane.paneId,
      ...(pane.workspaceId ? { workspaceId: pane.workspaceId } : {}),
      ...(pane.tabId ? { tabId: pane.tabId } : {}),
      provider: pane.provider,
      status: pane.status,
      focused: pane.focused,
      cwd: pane.cwd,
      title: pane.title,
    };
    if (match) {
      const sess = match.session;
      out.matchedSessionId = sess.id;
      out.matchedSessionTitle = sess.title;
      out.matchConfidence = match.confidence;

      const activeSubs = sess.activeSubagentCount ?? 0;
      const activeNames = sess.activeSubagentNames ?? [];
      if (activeSubs > 0) {
        out.activeSubagentCount = activeSubs;
      }
      if (activeNames.length > 0) {
        out.activeSubagentNames = activeNames.slice();
      }
      if (sess.swarmTitle) {
        out.swarmTitle = sess.swarmTitle;
      }
      if (
        (activeSubs > 0 || (sess.isActive && activeNames.length > 0)) &&
        (out.status === "idle" || out.status === "unknown")
      ) {
        out.status = "working";
      }
    }
    return out;
  });
}

export function redactHerdrSnapshot(
  snapshot: HerdrSnapshotResponse,
  redaction?: RedactionOptions,
): HerdrSnapshotResponse {
  if (!redaction?.enabled) return snapshot;
  return {
    available: snapshot.available,
    ...(snapshot.focusedPaneId !== undefined
      ? { focusedPaneId: redactText(snapshot.focusedPaneId, redaction) }
      : {}),
    updatedAt: snapshot.updatedAt,
    panes: snapshot.panes.map((pane) => ({
      paneId: redactText(pane.paneId, redaction),
      ...(pane.workspaceId !== undefined
        ? { workspaceId: redactText(pane.workspaceId, redaction) }
        : {}),
      ...(pane.tabId !== undefined
        ? { tabId: redactText(pane.tabId, redaction) }
        : {}),
      provider: pane.provider,
      status: pane.status,
      focused: pane.focused,
      cwd: redactText(pane.cwd, redaction),
      title: redactText(pane.title, redaction),
      ...(pane.matchedSessionId !== undefined
        ? { matchedSessionId: pane.matchedSessionId }
        : {}),
      ...(pane.matchedSessionTitle !== undefined
        ? {
            matchedSessionTitle: redactText(
              pane.matchedSessionTitle,
              redaction,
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
              redactText(name, redaction),
            ),
          }
        : {}),
      ...(pane.swarmTitle !== undefined
        ? { swarmTitle: redactText(pane.swarmTitle, redaction) }
        : {}),
    })),
  };
}

function snapshotSignature(snapshot: HerdrSnapshotResponse): string {
  return JSON.stringify({
    available: snapshot.available,
    focusedPaneId: snapshot.focusedPaneId ?? null,
    panes: snapshot.panes,
  });
}

export class HerdrService {
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly fetchRaw: HerdrRawFetcher;
  private readonly listUnredactedSessions: () =>
    | Promise<SessionSummary[]>
    | SessionSummary[];

  private readonly subscribers = new Set<{
    redaction: RedactionOptions;
    lastSignature: string | null;
    send: (event: string, data: unknown) => boolean;
    cleanup: () => void;
  }>();

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pollingInFlight = false;

  constructor(
    listUnredactedSessions: () => Promise<SessionSummary[]> | SessionSummary[],
    opts: HerdrOptions = {},
  ) {
    this.listUnredactedSessions = listUnredactedSessions;
    this.timeoutMs = opts.timeoutMs ?? 1500;
    this.pollIntervalMs = opts.pollIntervalMs ?? 750;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 15_000;
    this.fetchRaw =
      opts.fetchRawSnapshot ??
      (() => execHerdrSnapshot(this.timeoutMs, opts.herdrBin));
  }

  get activeStreamCount(): number {
    return this.subscribers.size;
  }

  get isPolling(): boolean {
    return this.pollTimer !== null;
  }

  async getSnapshot(
    redaction?: RedactionOptions,
  ): Promise<HerdrSnapshotResponse> {
    const updatedAt = new Date().toISOString();
    let raw: unknown | null = null;
    try {
      raw = await this.fetchRaw();
    } catch {
      raw = null;
    }

    const parsed = parseHerdrRawSnapshot(raw);
    if (!parsed) {
      return {
        available: false,
        updatedAt,
        panes: [],
      };
    }

    let sessions: SessionSummary[] = [];
    try {
      sessions = await this.listUnredactedSessions();
    } catch {
      sessions = [];
    }

    const matchedPanes = matchHerdrPanesToSessions(parsed.panes, sessions);
    const snapshot: HerdrSnapshotResponse = {
      available: true,
      ...(parsed.focusedPaneId ? { focusedPaneId: parsed.focusedPaneId } : {}),
      updatedAt,
      panes: matchedPanes,
    };

    return redactHerdrSnapshot(snapshot, redaction);
  }

  private ensureTimers(): void {
    if (this.subscribers.size === 0) return;

    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        void this.pollAndBroadcast();
      }, this.pollIntervalMs);
    }

    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        const payload = { ts: Date.now() };
        for (const sub of Array.from(this.subscribers)) {
          sub.send("heartbeat", payload);
        }
      }, this.heartbeatIntervalMs);
    }
  }

  private stopTimersIfIdle(): void {
    if (this.subscribers.size > 0) return;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private async pollAndBroadcast(): Promise<void> {
    if (this.pollingInFlight || this.subscribers.size === 0) return;
    this.pollingInFlight = true;
    try {
      const baseSnapshot = await this.getSnapshot({ enabled: false });
      for (const sub of Array.from(this.subscribers)) {
        const view = redactHerdrSnapshot(baseSnapshot, sub.redaction);
        const sig = snapshotSignature(view);
        if (sig !== sub.lastSignature) {
          sub.lastSignature = sig;
          sub.send("herdr", view);
        }
      }
    } catch {
      // Ignore transient poll errors; next tick retries cleanly
    } finally {
      this.pollingInFlight = false;
    }
  }

  closeAll(): void {
    for (const sub of Array.from(this.subscribers)) {
      sub.cleanup();
    }
    this.stopTimersIfIdle();
  }

  async createStreamResponse(
    req: Request,
    redaction: RedactionOptions,
  ): Promise<Response> {
    const initial = await this.getSnapshot(redaction);
    const initialSig = snapshotSignature(initial);

    let closed = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null =
      null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      req.signal.removeEventListener("abort", cleanup);
      this.subscribers.delete(subscriber);
      this.stopTimersIfIdle();
      if (streamController) {
        try {
          streamController.close();
        } catch {
          // Ignore already closed controller
        }
        streamController = null;
      }
    };

    const send = (event: string, data: unknown): boolean => {
      if (closed || !streamController) return false;
      try {
        streamController.enqueue(formatSseEvent(event, data));
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    const subscriber = {
      redaction,
      lastSignature: initialSig as string | null,
      send,
      cleanup,
    };

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        streamController = controller;
        if (req.signal.aborted) {
          cleanup();
          return;
        }
        req.signal.addEventListener("abort", cleanup, { once: true });
        this.subscribers.add(subscriber);

        if (!send("herdr", initial)) {
          return;
        }
        this.ensureTimers();
      },
      cancel: () => {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
}
