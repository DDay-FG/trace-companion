import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  InterAgentMeta,
  PromptOrigin,
  Provider,
  SessionSummary,
  ToolEvent,
  TraceItem,
} from "../shared/types.ts";

export type ParserRoots = {
  claudeDir?: string;
  codexDir?: string;
  agyDir?: string;
  grokDir?: string;
  teamupDir?: string;
};

export type ResolvedRoots = {
  claudeDir: string;
  codexDir: string;
  agyDir: string;
  grokDir: string;
  teamupDir: string;
};

export const MAX_TOOL_PREVIEW_BYTES = 16 * 1024;
export const ACTIVE_WINDOW_MS = 2 * 60 * 1000;
export const SUBAGENT_WORKING_WINDOW_MS = 20 * 1000;

const VALID_PROVIDERS = new Set<Provider>([
  "claude",
  "codex",
  "agy",
  "grok",
  "teamup",
]);

export function resolveRoots(overrides?: ParserRoots): ResolvedRoots {
  const home = os.homedir();
  return {
    claudeDir: path.resolve(
      overrides?.claudeDir ?? path.join(home, ".claude", "projects"),
    ),
    codexDir: path.resolve(
      overrides?.codexDir ?? path.join(home, ".codex", "sessions"),
    ),
    agyDir: path.resolve(
      overrides?.agyDir ??
        path.join(home, ".gemini", "antigravity-cli", "brain"),
    ),
    grokDir: path.resolve(
      overrides?.grokDir ?? path.join(home, ".grok", "sessions"),
    ),
    teamupDir: path.resolve(
      overrides?.teamupDir ?? path.join(home, "projects", "active"),
    ),
  };
}

export function getRootForProvider(
  provider: Provider,
  roots: ResolvedRoots,
): string {
  switch (provider) {
    case "claude":
      return roots.claudeDir;
    case "codex":
      return roots.codexDir;
    case "agy":
      return roots.agyDir;
    case "grok":
      return roots.grokDir;
    case "teamup":
      return roots.teamupDir;
  }
}

export function encodeSessionId(
  provider: Provider,
  filePath: string,
  rootDir: string,
): string {
  const rel = path.relative(rootDir, filePath);
  const normalizedRel = rel.split(path.sep).join("/");
  return Buffer.from(`${provider}\n${normalizedRel}`, "utf8").toString(
    "base64url",
  );
}

export function decodeSessionId(
  id: string,
): { provider: Provider; relPath: string } | null {
  if (!id || typeof id !== "string" || id.length > 2048) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
  try {
    const decoded = Buffer.from(id, "base64url").toString("utf8");
    const nl = decoded.indexOf("\n");
    if (nl <= 0) return null;
    const provider = decoded.slice(0, nl) as Provider;
    const relPath = decoded.slice(nl + 1);
    if (!VALID_PROVIDERS.has(provider)) return null;
    if (!relPath || relPath.includes("\0")) return null;
    if (path.isAbsolute(relPath)) return null;
    const segments = relPath.split(/[\\/]+/);
    if (segments.some((seg) => seg === ".." || seg === "")) return null;
    return { provider, relPath };
  } catch {
    return null;
  }
}

export function isPathInsideRoot(candidate: string, rootDir: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidate);
  if (
    resolvedCandidate !== resolvedRoot &&
    !resolvedCandidate.startsWith(resolvedRoot + path.sep)
  ) {
    return false;
  }
  try {
    const realRoot = fs.realpathSync(resolvedRoot);
    const realCandidate = fs.realpathSync(resolvedCandidate);
    return (
      realCandidate === realRoot ||
      realCandidate.startsWith(realRoot + path.sep)
    );
  } catch {
    return false;
  }
}

export function isLogicalPathInsideRoot(
  candidate: string,
  rootDir: string,
): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidate);
  if (
    resolvedCandidate !== resolvedRoot &&
    !resolvedCandidate.startsWith(resolvedRoot + path.sep)
  ) {
    return false;
  }
  try {
    const realRoot = fs.realpathSync(resolvedRoot);
    // Walk up until we find an existing ancestor to validate against symlinks escaping root
    let cur = resolvedCandidate;
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
    const realAncestor = fs.realpathSync(cur);
    return (
      realAncestor === realRoot ||
      realAncestor.startsWith(realRoot + path.sep)
    );
  } catch {
    return false;
  }
}

function isRegisteredAgySwarmStub(
  relPath: string,
  agyDir: string,
): boolean {
  const m = /^([^/]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/.exec(
    relPath,
  );
  if (!m?.[1]) return false;
  const targetBrainId = m[1];
  const brains = safeReaddir(agyDir);
  for (const entry of brains) {
    if (!entry.isDirectory()) continue;
    const membersPath = path.join(
      agyDir,
      entry.name,
      ".system_generated",
      "swarm",
      "members.json",
    );
    if (!fs.existsSync(membersPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(membersPath, "utf8")) as {
        members?: Record<string, { conversation_id?: string }>;
      };
      if (parsed && typeof parsed.members === "object" && parsed.members) {
        for (const member of Object.values(parsed.members)) {
          if (member?.conversation_id === targetBrainId) return true;
        }
      }
    } catch {
      // ignore malformed members.json
    }
  }
  return false;
}

export function resolveSessionFilePath(
  id: string,
  overrides?: ParserRoots,
): { provider: Provider; filePath: string; rootDir: string } | null {
  const decoded = decodeSessionId(id);
  if (!decoded) return null;
  const roots = resolveRoots(overrides);
  const rootDir = getRootForProvider(decoded.provider, roots);
  const candidate = path.resolve(rootDir, decoded.relPath);
  if (isPathInsideRoot(candidate, rootDir)) {
    try {
      const st = fs.statSync(candidate);
      if (st.isFile()) {
        return { provider: decoded.provider, filePath: candidate, rootDir };
      }
    } catch {
      // fall through
    }
    return null;
  }
  // Allow freshly-spawned Antigravity swarm workers whose transcript has not flushed to disk yet
  if (
    decoded.provider === "agy" &&
    isLogicalPathInsideRoot(candidate, rootDir) &&
    isRegisteredAgySwarmStub(decoded.relPath, rootDir)
  ) {
    return { provider: "agy", filePath: candidate, rootDir };
  }
  return null;
}

export function truncatePreview(
  text: string,
  maxBytes = MAX_TOOL_PREVIEW_BYTES,
): string {
  if (!text) return "";
  const byteLen = Buffer.byteLength(text, "utf8");
  if (byteLen <= maxBytes) return text;
  const suffix = "\n...[truncated]";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  const buf = Buffer.from(text, "utf8");
  let end = budget;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8") + suffix;
}

export function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  if (text.endsWith("\n")) count = Math.max(1, count - 1);
  return count;
}

export function formatInputPreview(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return truncatePreview(input);
  try {
    return truncatePreview(JSON.stringify(input, null, 2));
  } catch {
    return truncatePreview(String(input));
  }
}

function firstSingleLine(value: string, maxLen = 80): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

export function summarizeToolCall(name: string, rawInput: unknown): string {
  let obj: Record<string, unknown> | null = null;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        // treat as plain command/input string
      }
    }
    if (!obj) {
      return firstSingleLine(trimmed, 80) || name;
    }
  } else if (
    rawInput &&
    typeof rawInput === "object" &&
    !Array.isArray(rawInput)
  ) {
    obj = rawInput as Record<string, unknown>;
  }

  if (obj) {
    const fileKeys = [
      "file_path",
      "filePath",
      "path",
      "Path",
      "TargetFile",
      "target_file",
      "filename",
    ];
    for (const k of fileKeys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) {
        const base = path.basename(v.trim());
        return firstSingleLine(base || v.trim(), 80);
      }
    }

    const cmdKeys = ["command", "CommandLine", "cmd", "script"];
    for (const k of cmdKeys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) {
        return firstSingleLine(v, 80);
      }
    }

    const queryKeys = ["pattern", "query", "Query", "url", "Url", "prompt"];
    for (const k of queryKeys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) {
        return firstSingleLine(v, 80);
      }
    }

    for (const v of Object.values(obj)) {
      if (typeof v === "string" && v.trim()) {
        return firstSingleLine(v, 80);
      }
    }
  }

  return name;
}

export function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (block && typeof block === "object") {
        const b = block as Record<string, unknown>;
        if (
          typeof b.text === "string" &&
          (b.type === undefined ||
            b.type === "text" ||
            b.type === "input_text" ||
            b.type === "output_text" ||
            b.type === "summary_text")
        ) {
          parts.push(b.text);
        } else if (typeof b.content === "string") {
          parts.push(b.content);
        }
      }
    }
    return parts.join("\n");
  }
  if (content && typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    try {
      return JSON.stringify(obj);
    } catch {
      return String(obj);
    }
  }
  return "";
}

export function cleanTitle(raw: string, fallback: string): string {
  if (!raw) return fallback;
  let cleaned = raw
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, " ")
    .replace(/<\/?[a-zA-Z_][a-zA-Z0-9_-]*(?:\s+[^>]*)?>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  if (cleaned.length > 100) {
    cleaned = `${cleaned.slice(0, 97)}...`;
  }
  return cleaned;
}

export function deriveProjectName(rawPath: string): string {
  if (!rawPath) return "workspace";
  let decoded = rawPath;
  if (decoded.includes("%2F") || decoded.includes("%2f")) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // ignore invalid escape
    }
  }
  // Claude project directory slug: -Users-alice-projects-active-myRepo
  if (decoded.startsWith("-Users-") || decoded.startsWith("-home-")) {
    const activeIdx = decoded.indexOf("-projects-active-");
    if (activeIdx >= 0) {
      return decoded.slice(activeIdx + "-projects-active-".length) || "workspace";
    }
    const projectsIdx = decoded.indexOf("-projects-");
    if (projectsIdx >= 0) {
      return decoded.slice(projectsIdx + "-projects-".length) || "workspace";
    }
    const parts = decoded.split("-").filter(Boolean);
    return parts[parts.length - 1] || "workspace";
  }
  const trimmed = decoded.replace(/[\\/]+$/, "");
  if (!trimmed) return "workspace";
  const base = path.basename(trimmed);
  return base || "workspace";
}

export function isActiveFromMtime(mtimeMs: number): boolean {
  return Date.now() - mtimeMs <= ACTIVE_WINDOW_MS;
}

export function computeDurationMs(
  startIso?: string,
  endIso?: string,
): number | undefined {
  if (!startIso || !endIso) return undefined;
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (Number.isNaN(s) || Number.isNaN(e) || e < s) return undefined;
  return e - s;
}

/** What a JSONL parser keeps for one session file, so that a refresh reads only the new lines. */
export type ParseState = {
  filePath: string;
  rootDir: string;
  /** Offset after the last line that the parser used. */
  byteOffset: number;
  mtimeMs: number;
  lineIndex: number;
  items: TraceItem[];
  /** For each item, the byte offset after the line that last changed it. */
  changedAt: number[];
};

export function pushItem(state: ParseState, item: TraceItem): number {
  state.changedAt.push(state.byteOffset);
  return state.items.push(item) - 1;
}

export function replaceItem(state: ParseState, idx: number, item: TraceItem): void {
  state.items[idx] = item;
  state.changedAt[idx] = state.byteOffset;
}

/** Copies of the items that changed after a byte offset. A smaller file means a new file. */
export function itemsChangedSince(state: ParseState, byteOffset: number): TraceItem[] {
  const all = byteOffset > state.byteOffset;
  return state.items
    .filter((_, idx) => all || state.changedAt[idx]! > byteOffset)
    .map(cloneTraceItem);
}

const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const LINE_HEAD_BYTES = 260;

/**
 * Yields the complete lines after `state.byteOffset`, and moves the offset and the line
 * index with each one. A last line without a newline counts only when it is valid JSON,
 * because a live session can be in the middle of a write.
 *
 * `canSkip` gets the first 260 bytes of a line. A line that it skips is never decoded.
 */
function* readNewLines(
  state: ParseState,
  fileSize: number,
  canSkip?: (head: string) => boolean,
): Generator<string> {
  const fd = fs.openSync(state.filePath, "r");
  try {
    let buf = Buffer.allocUnsafe(
      Math.min(READ_CHUNK_BYTES, fileSize - state.byteOffset),
    );
    let filled = 0;
    let readAt = state.byteOffset;
    while (true) {
      const n = fs.readSync(
        fd,
        buf,
        filled,
        Math.min(buf.length - filled, fileSize - readAt),
        readAt,
      );
      if (n <= 0) break;
      const data = buf.subarray(0, filled + n);
      let lineStart = 0;
      let newline = data.indexOf(0x0a, filled);
      while (newline >= 0) {
        const lineEnd =
          newline > lineStart && data[newline - 1] === 0x0d ? newline - 1 : newline;
        state.byteOffset += newline + 1 - lineStart;
        if (lineEnd > lineStart) {
          const headEnd = Math.min(lineEnd, lineStart + LINE_HEAD_BYTES);
          if (canSkip?.(data.toString("latin1", lineStart, headEnd))) {
            state.lineIndex += 1;
          } else {
            yield data.toString("utf8", lineStart, lineEnd);
          }
        }
        lineStart = newline + 1;
        newline = data.indexOf(0x0a, lineStart);
      }
      readAt += n;
      filled = data.length - lineStart;
      if (lineStart > 0) {
        buf.copyWithin(0, lineStart, data.length);
      } else if (filled === buf.length && readAt < fileSize) {
        const larger = Buffer.allocUnsafe(
          Math.min(buf.length * 2, filled + fileSize - readAt),
        );
        buf.copy(larger, 0, 0, filled);
        buf = larger;
      }
    }

    if (filled > 0) {
      const tail = buf.toString("utf8", 0, filled).trim();
      if (tail) {
        try {
          JSON.parse(tail);
        } catch {
          return;
        }
      }
      state.byteOffset += filled;
      if (canSkip?.(tail.slice(0, LINE_HEAD_BYTES))) {
        state.lineIndex += 1;
      } else if (tail) {
        yield tail;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

const MAX_CACHED_STATES = 24;

/** The parse states of the sessions of one provider that were used most recently. */
export class ParseStateCache<S extends ParseState> {
  private readonly entries = new Map<string, { state: S; usedAtMs: number }>();

  constructor(
    private readonly create: (base: ParseState) => S,
    private readonly canSkip?: (head: string) => boolean,
  ) {}

  get(filePath: string, rootDir: string): S | undefined {
    return this.entries.get(`${rootDir}::${filePath}`)?.state;
  }

  /**
   * Reads the file up to the size in `st` and gives the new lines to `apply`. A session
   * that a person opened counts as used now, and a session that only the list needs counts
   * as used when its file last changed. The list can then never push out an open session.
   */
  update(
    filePath: string,
    rootDir: string,
    st: fs.Stats,
    apply: (state: S, lines: Iterable<string>) => void,
    isOpen: boolean,
  ): S {
    const key = `${rootDir}::${filePath}`;
    const entry = this.entries.get(key);
    let state = entry?.state;
    if (!state || state.byteOffset > st.size) {
      state = this.create({
        filePath,
        rootDir,
        byteOffset: 0,
        mtimeMs: st.mtimeMs,
        lineIndex: 0,
        items: [],
        changedAt: [],
      });
    }
    if (state.byteOffset < st.size) {
      apply(state, readNewLines(state, st.size, this.canSkip));
    }
    state.mtimeMs = st.mtimeMs;

    const usedAtMs = Math.max(entry?.usedAtMs ?? 0, isOpen ? Date.now() : st.mtimeMs);
    this.entries.set(key, { state, usedAtMs });
    if (this.entries.size > MAX_CACHED_STATES) {
      let oldestKey = key;
      let oldestMs = Infinity;
      for (const [candidate, { usedAtMs: ms }] of this.entries) {
        if (ms < oldestMs) {
          oldestKey = candidate;
          oldestMs = ms;
        }
      }
      this.entries.delete(oldestKey);
    }
    return state;
  }
}

export function buildSummaryFromItems(params: {
  id: string;
  provider: Provider;
  title: string;
  project: string;
  cwd?: string;
  filePath: string;
  model?: string;
  updatedAt: string;
  startedAt?: string;
  isActive: boolean;
  items: TraceItem[];
  subagentCount?: number;
  parentSessionId?: string;
  agentName?: string;
  agentState?: SessionSummary["agentState"];
  activeSubagentCount?: number;
  activeSubagentNames?: string[];
  swarmTitle?: string;
}): SessionSummary {
  let thinkingCount = 0;
  let thinkingChars = 0;
  let toolCount = 0;
  let signalCount = 0;
  for (const item of params.items) {
    if (item.kind === "thinking") {
      if (!item.opaqueReason) {
        thinkingCount += 1;
        thinkingChars += item.charCount;
      }
      signalCount += item.signals?.length ?? 0;
    } else if (item.kind === "tool") {
      toolCount += 1;
    }
  }
  const summary: SessionSummary = {
    id: params.id,
    provider: params.provider,
    title: params.title,
    project: params.project,
    filePath: params.filePath,
    updatedAt: params.updatedAt,
    isActive: params.isActive,
    thinkingCount,
    thinkingChars,
    toolCount,
    signalCount,
    subagentCount: params.subagentCount ?? 0,
  };
  if (params.cwd) summary.cwd = params.cwd;
  if (params.model) summary.model = params.model;
  if (params.startedAt) summary.startedAt = params.startedAt;
  if (params.parentSessionId) summary.parentSessionId = params.parentSessionId;
  if (params.agentName) summary.agentName = params.agentName;
  if (params.agentState) summary.agentState = params.agentState;
  if (params.activeSubagentCount !== undefined) {
    summary.activeSubagentCount = params.activeSubagentCount;
  }
  if (params.activeSubagentNames !== undefined) {
    summary.activeSubagentNames = params.activeSubagentNames;
  }
  if (params.swarmTitle) summary.swarmTitle = params.swarmTitle;
  return summary;
}

export function cloneTraceItem(item: TraceItem): TraceItem {
  const cloned: TraceItem = { ...item };
  if (item.signals) {
    cloned.signals = item.signals.map((s) => ({ ...s }));
  }
  if (item.tool) {
    cloned.tool = { ...item.tool };
  }
  if (item.interAgent) {
    cloned.interAgent = { ...item.interAgent };
  }
  return cloned;
}

export function parseTimestampMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

export function normalizeItemTimestamps(
  items: TraceItem[],
  startedAt?: string,
  updatedAt?: string,
): void {
  if (items.length === 0) return;

  for (const item of items) {
    if (typeof item.timestampMs !== "number" || !Number.isFinite(item.timestampMs)) {
      const parsed = parseTimestampMs(item.timestamp);
      if (parsed !== undefined) {
        item.timestampMs = parsed;
      }
    }
  }

  const startMs = parseTimestampMs(startedAt);
  const endMs = parseTimestampMs(updatedAt) ?? Date.now();

  let i = 0;
  while (i < items.length) {
    if (typeof items[i]!.timestampMs === "number") {
      i += 1;
      continue;
    }

    const runStart = i;
    while (i < items.length && typeof items[i]!.timestampMs !== "number") {
      i += 1;
    }
    const runEnd = i; // exclusive
    const runLen = runEnd - runStart;

    const prevMs =
      runStart > 0 ? items[runStart - 1]!.timestampMs! : startMs;
    const nextMs =
      runEnd < items.length ? items[runEnd]!.timestampMs! : undefined;

    if (prevMs !== undefined && nextMs !== undefined) {
      const span = Math.max(0, nextMs - prevMs);
      for (let k = 0; k < runLen; k++) {
        items[runStart + k]!.timestampMs = Math.round(
          prevMs + ((k + 1) / (runLen + 1)) * span,
        );
      }
    } else if (prevMs !== undefined) {
      const targetEnd = Math.max(prevMs, endMs);
      const span = targetEnd - prevMs;
      for (let k = 0; k < runLen; k++) {
        items[runStart + k]!.timestampMs = Math.round(
          prevMs + ((k + 1) / (runLen + 1)) * span,
        );
      }
    } else if (nextMs !== undefined) {
      const baseStart = Math.min(nextMs, startMs ?? nextMs - runLen * 1000);
      const span = Math.max(0, nextMs - baseStart);
      for (let k = 0; k < runLen; k++) {
        items[runStart + k]!.timestampMs = Math.round(
          baseStart + (k / runLen) * span,
        );
      }
    } else {
      const baseStart = endMs - runLen * 1000;
      for (let k = 0; k < runLen; k++) {
        items[runStart + k]!.timestampMs = baseStart + k * 1000;
      }
    }
  }

  // Ensure monotonic non-decreasing timestamps across items in the same session
  let lastMs = items[0]!.timestampMs!;
  for (let idx = 1; idx < items.length; idx++) {
    const cur = items[idx]!.timestampMs!;
    if (cur < lastMs) {
      items[idx]!.timestampMs = lastMs;
    } else {
      lastMs = cur;
    }
  }
}

function parseInputObject(rawInput: unknown): Record<string, unknown> | null {
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    return rawInput as Record<string, unknown>;
  }
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function getStringField(
  obj: Record<string, unknown> | null,
  keys: string[],
): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function extractCommandString(rawInput: unknown): string {
  if (typeof rawInput === "string") {
    const obj = parseInputObject(rawInput);
    if (obj) {
      return (
        getStringField(obj, ["command", "CommandLine", "cmd", "script"]) ??
        rawInput
      );
    }
    return rawInput;
  }
  const obj = parseInputObject(rawInput);
  return getStringField(obj, ["command", "CommandLine", "cmd", "script"]) ?? "";
}

function extractLabNameFromText(text: string): string | undefined {
  const m =
    /\b(?:from|by)\s+(claude|codex|agy|gemini|antigravity|grok|coordinator)\b/i.exec(
      text,
    );
  if (m?.[1]) return m[1].toLowerCase();
  return undefined;
}

function normalizeSubagentLabel(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^@+/, "");
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  if (
    lower === "subagent" ||
    lower === "agent" ||
    lower === "agy" ||
    lower === "claude" ||
    lower === "codex" ||
    lower === "grok" ||
    lower === "system" ||
    lower === "peer"
  ) {
    return undefined;
  }
  return cleaned;
}

function extractSwarmRoleFromText(text: string): string | undefined {
  const forMention = /\bfor\s+@([a-z0-9][a-z0-9_-]{0,31})\b/i.exec(text);
  if (forMention?.[1]) return normalizeSubagentLabel(forMention[1]);
  const identityLine =
    /\bYou are\s+([a-z0-9][a-z0-9_-]{0,31}),\s+one agent in a swarm\b/i.exec(text);
  if (identityLine?.[1]) return normalizeSubagentLabel(identityLine[1]);
  return undefined;
}

function isBareSkillSlashInjection(text: string, rawText?: string): boolean {
  const trimmed = text.trim();
  if (!/^\/[a-z0-9][a-z0-9._-]*$/i.test(trimmed)) return false;
  if (!rawText) return false;
  return (
    /\[Slash Command\]:/i.test(rawText) ||
    /<SKILL>[\s\S]*?The user has explicitly invoked the \([^)]+\) skill/i.test(rawText) ||
    /<ADDITIONAL_METADATA>[\s\S]*?The user has mentioned some items in the form @\[ITEM\]/i.test(
      rawText,
    )
  );
}

export function classifyPromptOrigin(params: {
  text: string;
  rawText?: string;
  provider: Provider;
  isSubagent?: boolean;
  subagentLabel?: string;
  afterSwarmWait?: boolean;
  isFirstUserPrompt?: boolean;
  hasExplicitHumanRequest?: boolean;
  fromAgentHint?: string;
  toAgentHint?: string;
  originKindHint?: string;
  isHeadlessExec?: boolean;
  isSystemMeta?: boolean;
}): { origin: PromptOrigin; interAgent?: InterAgentMeta; subagentLabel?: string } {
  const combined = params.rawText ? `${params.rawText}\n${params.text}` : params.text;
  const summary = firstSingleLine(params.text, 100);
  const target = params.toAgentHint || params.provider;
  const hintLabel =
    normalizeSubagentLabel(params.subagentLabel) ??
    (params.isSubagent ? normalizeSubagentLabel(params.toAgentHint) : undefined);

  // 1. Teamup runs or agent-started cross-lab prompts (even when wrapped in <USER_REQUEST>)
  if (
    params.provider === "teamup" ||
    /\byou were started by another agent\b/i.test(combined) ||
    /\b(?:started|called|invoked)\s+(?:via|through|by)\s+teamup\b/i.test(combined) ||
    /^\s*(?:\/plan\s+(?:dgm\s+)?)?(?:#\s*One-pass independent audit of a system design|You are an auditor from a different AI lab|The owner of this project wants one open pass from a model built by a different lab)\b/i.test(
      params.text,
    )
  ) {
    const fromAgent =
      params.fromAgentHint ||
      extractLabNameFromText(combined) ||
      "peer";
    return {
      origin: "agent",
      interAgent: {
        channel: "teamup",
        fromAgent,
        toAgent: target,
        summary,
      },
    };
  }

  // 2. Claude / multi-agent <teammate-message> envelopes
  const teammateMatch =
    /<teammate-message\b[^>]*teammate_id=["']([^"']+)["'][^>]*>/i.exec(combined);
  if (teammateMatch || /<teammate-message\b/i.test(combined)) {
    const fromAgent =
      teammateMatch?.[1]?.trim() || params.fromAgentHint || "team-lead";
    const subLabel = normalizeSubagentLabel(fromAgent) ?? hintLabel;
    return {
      origin: "subagent",
      ...(subLabel ? { subagentLabel: subLabel } : {}),
      interAgent: {
        channel: "subagent",
        fromAgent,
        toAgent: target,
        summary,
      },
    };
  }

  // 3. Claude / Codex background subagent completion envelopes (<task-notification>, <subagent_notification>, <codex_delegation>)
  if (
    params.originKindHint === "task-notification" ||
    /<task-notification\b/i.test(combined) ||
    /<subagent_notification\b/i.test(combined) ||
    /<codex_delegation\b/i.test(combined)
  ) {
    const taskIdMatch = /<task-id>([^<]+)<\/task-id>/i.exec(combined);
    const fromAgent =
      params.fromAgentHint ||
      (taskIdMatch?.[1] ? `task:${taskIdMatch[1].trim()}` : "subagent");
    const subLabel = normalizeSubagentLabel(fromAgent) ?? hintLabel;
    return {
      origin: "subagent",
      ...(subLabel ? { subagentLabel: subLabel } : {}),
      interAgent: {
        channel: "subagent",
        fromAgent,
        toAgent: target,
        summary,
      },
    };
  }

  // 4. Codex structured inter-agent envelope (`Message Type: NEW_TASK|MESSAGE|FINAL_ANSWER`)
  const msgTypeMatch =
    /Message Type:\s*(NEW_TASK|MESSAGE|FINAL_ANSWER)\b[\s\S]{0,200}?Sender:\s*([^\n\r]+)/i.exec(
      combined,
    );
  if (msgTypeMatch) {
    const sender = msgTypeMatch[2]?.trim() || params.fromAgentHint || "agent";
    const taskMatch = /Task name:\s*([^\n\r]+)/i.exec(combined);
    const resolvedTarget = taskMatch?.[1]?.trim() || target;
    const subLabel =
      hintLabel ?? normalizeSubagentLabel(taskMatch?.[1]?.trim()) ?? normalizeSubagentLabel(sender);
    return {
      origin: "subagent",
      ...(subLabel ? { subagentLabel: subLabel } : {}),
      interAgent: {
        channel: "subagent",
        fromAgent: sender,
        toAgent: resolvedTarget,
        summary,
      },
    };
  }

  // 5. Swarm board messages, wakeups, and worker assignments ([swarm], [board], <swarm_worker>)
  const hasSwarmEnvelope =
    /(?:^|[\n\r=])\[swarm\]/i.test(combined) ||
    /(?:^|[\n\r=])\[board\]/i.test(combined) ||
    /<SYSTEM_MESSAGE>[\s\S]*?\[(?:swarm|board)\]/i.test(combined) ||
    /new board message/i.test(combined) ||
    /Swarm Worker/i.test(combined) ||
    /Your assignment \(recorded on the board/i.test(combined) ||
    /You have just started\.\s*Your assignment/i.test(combined) ||
    /<swarm_worker>/i.test(combined);
  if (hasSwarmEnvelope) {
    const extractedRole = extractSwarmRoleFromText(combined);
    const toAgent = extractedRole || target;
    const fromAgent = /recorded on the board/i.test(combined)
      ? "coordinator"
      : params.fromAgentHint || "swarm";
    const subLabel =
      extractedRole ??
      hintLabel ??
      (fromAgent !== "coordinator" && fromAgent !== "system"
        ? normalizeSubagentLabel(fromAgent)
        : undefined);
    return {
      origin: "subagent",
      ...(subLabel ? { subagentLabel: subLabel } : {}),
      interAgent: {
        channel: "swarm",
        fromAgent,
        toAgent,
        summary,
      },
    };
  }

  // 6. Hcom messages
  if (/\[hcom\]/i.test(combined) || /\bhcom\s+(?:message|from|send)\b/i.test(combined)) {
    return {
      origin: "agent",
      interAgent: {
        channel: "hcom",
        fromAgent: params.fromAgentHint || extractLabNameFromText(combined) || "peer",
        toAgent: target,
        summary,
      },
    };
  }

  // 7. Harness compaction summaries and non-human system/harness reminders (never Darrell!)
  if (
    /^\s*This session is being continued from a previous conversation\b/i.test(params.text) ||
    /^\s*(?:You were previously working|Please continue from where|Another language model started to solve)\b/i.test(params.text) ||
    /^\s*(?:Stop hook feedback|Caveat: The messages below were generated by the user while running local commands|\[Image: (?:original|source)|Base directory for this skill)\b/i.test(params.text) ||
    /^\s*\[SYSTEM NOTIFICATION - NOT USER INPUT\]/i.test(params.text) ||
    /^\s*The following system message was injected by a SessionStart hook/i.test(params.text)
  ) {
    return { origin: "system" };
  }

  // 8. Subagent orchestration reminders (`SubagentHandback`, active teammate roster)
  if (
    params.originKindHint === "coordinator" ||
    /\bSubagentHandback\b/.test(combined) ||
    /Other agents active in this session,\s*addressable via SendMessage/i.test(combined) ||
    /The coordinator sent a message while you were working/i.test(combined)
  ) {
    const subLabel =
      hintLabel ?? normalizeSubagentLabel(params.fromAgentHint);
    return {
      origin: "subagent",
      ...(subLabel ? { subagentLabel: subLabel } : {}),
      interAgent: {
        channel: "subagent",
        fromAgent: params.fromAgentHint || "coordinator",
        toAgent: target,
        summary,
      },
    };
  }

  // 9. Explicit Antigravity / peer [Message] envelopes (even when inside SYSTEM_MESSAGE or wrapped)
  if (/\[Message\]\s+timestamp=/i.test(combined)) {
    const senderMatch = /sender=([a-zA-Z0-9._:/-]+)/.exec(combined);
    const rawSender = senderMatch?.[1] || params.fromAgentHint || "agent";
    const resolvedFrom = params.fromAgentHint || rawSender;
    if (
      /^system$/i.test(rawSender) &&
      !/\[(?:swarm|board)\]/i.test(combined) &&
      !/board/i.test(combined) &&
      !/subagent/i.test(combined)
    ) {
      return { origin: "system" };
    }
    const isSwarmOrSubagentMsg =
      Boolean(params.isSubagent) ||
      /\[(?:swarm|board)\]/i.test(combined) ||
      /task-\d+/i.test(rawSender) ||
      resolvedFrom !== rawSender ||
      /^coordinator$/i.test(resolvedFrom);
    const subLabel = isSwarmOrSubagentMsg
      ? hintLabel ??
        (resolvedFrom !== "coordinator" && resolvedFrom !== "system"
          ? normalizeSubagentLabel(resolvedFrom)
          : undefined)
      : undefined;
    return {
      origin: isSwarmOrSubagentMsg ? "subagent" : "agent",
      ...(subLabel ? { subagentLabel: subLabel } : {}),
      interAgent: {
        channel: /\[(?:swarm|board)\]/i.test(combined)
          ? "swarm"
          : isSwarmOrSubagentMsg
            ? "subagent"
            : "peer",
        fromAgent: resolvedFrom,
        toAgent: target,
        summary,
      },
    };
  }

  // 10. Peer messages and known cross-agent orchestration briefs shared with corpus-warehouse/v2/build/humanRules.py
  const peerSender = /^\s*<agent-message\b[^>]*\bfrom="([^"]+)"/i.exec(combined)?.[1];
  if (
    params.originKindHint === "peer" ||
    peerSender ||
    /^\s*(?:Main (?:Codex|Claude|Antigravity|Gemini) clarification|Another (?:Claude|Codex|agent) session sent a message|This came from another (?:Claude|Codex) session|Companion check:|ROLE:|AUDIT (?:RESULT|REQUEST)\b|\[(?:companion-audit|shepherd|sidecar|supervisor lane)[^\]]*\]|IMPORTANT: You are running in non-interactive --print mode|A previous agent produced the plan below|You are (?:the )?(?:editor|reviewer|verifier|worker) named\b)/i.test(
      params.text,
    ) ||
    /^\s*Read\s+\/Users\/[^/\s]+\/[^\n]*brief\.md\s+in\s+full\b/i.test(params.text)
  ) {
    return {
      origin: params.isSubagent ? "subagent" : "agent",
      ...(params.isSubagent && hintLabel ? { subagentLabel: hintLabel } : {}),
      interAgent: {
        channel: params.isSubagent ? "subagent" : "peer",
        fromAgent:
          params.fromAgentHint ||
          peerSender ||
          extractLabNameFromText(combined) ||
          "agent",
        toAgent: target,
        summary,
      },
    };
  }

  // 11. ANY prompt delivered inside a subagent / swarm-worker session (turns 1, 2, ..., slash commands, or <USER_REQUEST>)
  if (params.isSubagent) {
    const subLabel =
      hintLabel ??
      extractSwarmRoleFromText(combined) ??
      normalizeSubagentLabel(params.toAgentHint);
    return {
      origin: "subagent",
      ...(subLabel ? { subagentLabel: subLabel } : {}),
      interAgent: {
        channel: params.fromAgentHint === "coordinator" ? "swarm" : "subagent",
        fromAgent: params.fromAgentHint || params.provider,
        toAgent: params.toAgentHint || "subagent",
        summary,
      },
    };
  }

  // 12. Bare auto-injected slash-command skill payload immediately following `swarm_wait` (e.g. `/write-swift` after `swarm_wait`)
  if (params.afterSwarmWait && isBareSkillSlashInjection(params.text, params.rawText)) {
    const subLabel = hintLabel ?? "swarm";
    return {
      origin: "subagent",
      subagentLabel: subLabel,
      interAgent: {
        channel: "swarm",
        fromAgent: "swarm",
        toAgent: target,
        summary,
      },
    };
  }

  // 13. Headless `codex_exec` / non-interactive agent-launched sessions
  if (params.isHeadlessExec) {
    return {
      origin: "agent",
      interAgent: {
        channel: "peer",
        fromAgent: params.fromAgentHint || extractLabNameFromText(combined) || "orchestrator",
        toAgent: target,
        summary,
      },
    };
  }

  // 14. Explicit peer/subagent orchestration tool mentions without explicit human request
  if (
    !params.hasExplicitHumanRequest &&
    /\b(?:post_message|send_message|invoke_subagent)\b/.test(combined)
  ) {
    const isSub = /\binvoke_subagent\b/.test(combined);
    return {
      origin: isSub ? "subagent" : "agent",
      ...(isSub && hintLabel ? { subagentLabel: hintLabel } : {}),
      interAgent: {
        channel: isSub ? "subagent" : "peer",
        fromAgent: params.fromAgentHint || "agent",
        toAgent: target,
        summary,
      },
    };
  }

  // 15. Pure <SYSTEM_MESSAGE> or isMeta record without explicit human request
  if (
    params.isSystemMeta ||
    (!params.hasExplicitHumanRequest &&
      /<SYSTEM_MESSAGE>/i.test(combined) &&
      !/<USER_REQUEST>/i.test(combined))
  ) {
    return { origin: "system" };
  }

  return { origin: "human" };
}

export function classifyToolInterAgent(
  name: string,
  rawInput: unknown,
  provider: Provider,
): InterAgentMeta | undefined {
  const lower = name.toLowerCase();
  const baseName = lower.includes("__")
    ? lower.slice(lower.lastIndexOf("__") + 2)
    : lower;
  const obj = parseInputObject(rawInput);

  if (baseName === "post_message") {
    const text = getStringField(obj, ["text", "message", "content"]) ?? "";
    const mention = /@([a-z0-9_-]+)/i.exec(text);
    return {
      channel: "swarm",
      fromAgent: provider,
      toAgent: mention?.[1] || "swarm",
      summary: firstSingleLine(text || "Post board message", 100),
    };
  }

  if (baseName === "swarm") {
    const action = getStringField(obj, ["action"]) ?? "";
    if (action === "status" || action === "models") return undefined;
    const target = getStringField(obj, ["name", "title"]) || "swarm";
    const brief = getStringField(obj, ["brief"]) || `${action || "swarm"} ${target}`;
    return {
      channel: "swarm",
      fromAgent: provider,
      toAgent: target,
      summary: firstSingleLine(brief, 100),
    };
  }

  if (baseName === "send_message") {
    const target =
      getStringField(obj, ["to", "recipient", "target", "agent", "conversationId"]) ||
      "peer";
    const msg = getStringField(obj, ["message", "text", "content"]) || `Message ${target}`;
    return {
      channel: "peer",
      fromAgent: provider,
      toAgent: target,
      summary: firstSingleLine(msg, 100),
    };
  }

  if (
    baseName === "invoke_subagent" ||
    baseName === "spawn_agent" ||
    baseName === "agent" ||
    baseName === "task"
  ) {
    const target =
      getStringField(obj, [
        "subagent_type",
        "name",
        "agent",
        "role",
        "description",
      ]) || "subagent";
    const desc =
      getStringField(obj, ["description", "prompt", "task", "brief"]) ||
      `Invoke ${target}`;
    return {
      channel: "subagent",
      fromAgent: provider,
      toAgent: target,
      summary: firstSingleLine(desc, 100),
    };
  }

  if (baseName.includes("teamup")) {
    const target = getStringField(obj, ["agent", "target", "provider"]) || "peer";
    const desc = getStringField(obj, ["brief", "prompt"]) || summarizeToolCall(name, rawInput);
    return {
      channel: "teamup",
      fromAgent: provider,
      toAgent: target,
      summary: firstSingleLine(desc, 100),
    };
  }

  if (baseName.includes("hcom")) {
    const target = getStringField(obj, ["to", "target", "recipient"]) || "peer";
    const desc = getStringField(obj, ["message", "text"]) || summarizeToolCall(name, rawInput);
    return {
      channel: "hcom",
      fromAgent: provider,
      toAgent: target,
      summary: firstSingleLine(desc, 100),
    };
  }

  // Shell / command tools invoking `teamup ask ...` or `hcom ...`
  const isShellTool =
    baseName === "bash" ||
    baseName === "exec" ||
    baseName === "run_command" ||
    baseName === "shell" ||
    baseName === "command_execution";
  if (isShellTool) {
    const cmd = extractCommandString(rawInput);
    if (!cmd) return undefined;
    const teamupAsk = /\bteamup\s+ask\s+([a-zA-Z0-9._-]+)/i.exec(cmd);
    if (teamupAsk) {
      return {
        channel: "teamup",
        fromAgent: provider,
        toAgent: teamupAsk[1]!.toLowerCase(),
        summary: firstSingleLine(cmd, 100),
      };
    }
    const hcomCmd = /\bhcom\s+(?:send|ask|tell|msg|broadcast)(?:\s+([a-zA-Z0-9._@-]+))?/i.exec(
      cmd,
    );
    if (hcomCmd) {
      return {
        channel: "hcom",
        fromAgent: provider,
        toAgent: hcomCmd[1]?.replace(/^@/, "") || "peer",
        summary: firstSingleLine(cmd, 100),
      };
    }
  }

  return undefined;
}

export function cloneToolEvent(tool: ToolEvent): ToolEvent {
  return { ...tool };
}

const DIR_CACHE = new Map<string, { mtimeMs: number; entries: readonly fs.Dirent[] }>();
const DIR_SETTLED_MS = 2000;

/**
 * Lists a directory. The list views look at more than a thousand directories on each
 * refresh, and the modification time of a directory changes when an entry comes or goes,
 * so an unchanged directory needs only a stat. A directory that changed in the last two
 * seconds is not cached, because some file systems store times with a low resolution.
 */
export function safeReaddir(dir: string): readonly fs.Dirent[] {
  const st = safeStat(dir);
  if (!st) {
    DIR_CACHE.delete(dir);
    return [];
  }
  const cached = DIR_CACHE.get(dir);
  if (cached && cached.mtimeMs === st.mtimeMs) return cached.entries;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (Date.now() - st.mtimeMs > DIR_SETTLED_MS) {
      DIR_CACHE.set(dir, { mtimeMs: st.mtimeMs, entries });
    } else {
      DIR_CACHE.delete(dir);
    }
    return entries;
  } catch {
    DIR_CACHE.delete(dir);
    return [];
  }
}

export function safeStat(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}
