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

export type ChunkReadResult = {
  lines: string[];
  nextByteOffset: number;
  fileSize: number;
  mtimeMs: number;
  reset: boolean;
};

export function readCompleteLinesFromOffset(
  filePath: string,
  fromByteOffset: number,
): ChunkReadResult {
  const st = fs.statSync(filePath);
  const fileSize = st.size;
  const mtimeMs = st.mtimeMs;
  let offset = Math.max(0, fromByteOffset);
  let reset = false;

  if (offset > fileSize) {
    offset = 0;
    reset = true;
  }

  if (offset === fileSize) {
    return { lines: [], nextByteOffset: offset, fileSize, mtimeMs, reset };
  }

  const length = fileSize - offset;
  const buf = Buffer.allocUnsafe(length);
  const fd = fs.openSync(filePath, "r");
  let bytesRead = 0;
  try {
    while (bytesRead < length) {
      const n = fs.readSync(fd, buf, bytesRead, length - bytesRead, offset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally {
    fs.closeSync(fd);
  }

  const slice = bytesRead < length ? buf.subarray(0, bytesRead) : buf;
  const lastNewline = slice.lastIndexOf(0x0a);

  let consumedBytes = 0;
  let textToSplit = "";

  if (lastNewline >= 0) {
    consumedBytes = lastNewline + 1;
    textToSplit = slice.subarray(0, consumedBytes).toString("utf8");
  }

  const trailing = slice.subarray(consumedBytes);
  const lines: string[] = [];

  if (textToSplit.length > 0) {
    let start = 0;
    while (start < textToSplit.length) {
      let nl = textToSplit.indexOf("\n", start);
      if (nl === -1) nl = textToSplit.length;
      let line = textToSplit.slice(start, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > 0) lines.push(line);
      start = nl + 1;
    }
  }

  if (trailing.length > 0) {
    const tailStr = trailing.toString("utf8").trim();
    if (tailStr.length > 0) {
      try {
        JSON.parse(tailStr);
        lines.push(tailStr);
        consumedBytes = slice.length;
      } catch {
        // Partial JSON line being written; keep byteOffset at last complete newline
      }
    } else {
      consumedBytes = slice.length;
    }
  }

  return {
    lines,
    nextByteOffset: offset + consumedBytes,
    fileSize,
    mtimeMs,
    reset,
  };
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
      thinkingCount += 1;
      thinkingChars += item.charCount;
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

export function classifyPromptOrigin(params: {
  text: string;
  rawText?: string;
  provider: Provider;
  isSubagent?: boolean;
  isFirstUserPrompt?: boolean;
  hasExplicitHumanRequest?: boolean;
  fromAgentHint?: string;
  toAgentHint?: string;
}): { origin: PromptOrigin; interAgent?: InterAgentMeta } {
  const combined = params.rawText ? `${params.rawText}\n${params.text}` : params.text;
  const summary = firstSingleLine(params.text, 100);
  const target = params.toAgentHint || params.provider;

  // 1. Teamup runs or agent-started teamup prompts
  if (
    params.provider === "teamup" ||
    /you were started by another agent through teamup/i.test(combined) ||
    /\b(?:started|called|invoked)\s+(?:via|through|by)\s+teamup\b/i.test(combined)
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

  // 2. Swarm board messages / worker assignments
  if (
    /\[swarm\]/i.test(combined) ||
    /new board message/i.test(combined) ||
    /Swarm Worker/i.test(combined) ||
    /Your assignment \(recorded on the board/i.test(combined) ||
    /<swarm_worker>/i.test(combined)
  ) {
    const forMatch = /for @([a-z0-9_-]+)/i.exec(combined);
    const toAgent = forMatch?.[1] || target;
    const fromAgent = /recorded on the board/i.test(combined)
      ? "coordinator"
      : params.fromAgentHint || "swarm";
    return {
      origin: "agent",
      interAgent: {
        channel: "swarm",
        fromAgent,
        toAgent,
        summary,
      },
    };
  }

  // 3. Hcom messages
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

  // 4. Subagent sessions receiving their task prompt from a parent agent
  if (params.isSubagent && params.isFirstUserPrompt) {
    return {
      origin: "agent",
      interAgent: {
        channel: "subagent",
        fromAgent: params.fromAgentHint || params.provider,
        toAgent: params.toAgentHint || "subagent",
        summary,
      },
    };
  }

  // 5. Explicit peer/subagent orchestration messages
  if (
    !params.hasExplicitHumanRequest &&
    (/\b(?:post_message|send_message|invoke_subagent)\b/.test(combined) ||
      /\[Message\]\s+timestamp=/i.test(combined))
  ) {
    if (/sender=system\b/i.test(combined) && !/\[swarm\]/i.test(combined)) {
      return { origin: "system" };
    }
    const senderMatch = /sender=([a-zA-Z0-9_-]+)/.exec(combined);
    return {
      origin: "agent",
      interAgent: {
        channel: /\binvoke_subagent\b/.test(combined) ? "subagent" : "peer",
        fromAgent: senderMatch?.[1] || params.fromAgentHint || "agent",
        toAgent: target,
        summary,
      },
    };
  }

  // 6. Pure <SYSTEM_MESSAGE> without an explicit <USER_REQUEST>
  if (
    !params.hasExplicitHumanRequest &&
    /<SYSTEM_MESSAGE>/i.test(combined) &&
    !/<USER_REQUEST>/i.test(combined)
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

export function safeReaddir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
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
