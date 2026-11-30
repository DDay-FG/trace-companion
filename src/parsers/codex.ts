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
  computeDurationMs,
  countLines,
  deriveProjectName,
  encodeSessionId,
  extractTextContent,
  formatInputPreview,
  isActiveFromMtime,
  normalizeItemTimestamps,
  parseTimestampMs,
  readCompleteLinesFromOffset,
  safeReaddir,
  safeStat,
  summarizeToolCall,
  truncatePreview,
} from "./common.ts";

export type CodexDiscoveredFile = {
  filePath: string;
  mtimeMs: number;
  size: number;
};

type CodexParseState = {
  filePath: string;
  rootDir: string;
  byteOffset: number;
  mtimeMs: number;
  lineIndex: number;
  items: TraceItem[];
  toolIndexByCallId: Map<string, number>;
  seenUserTexts: Set<string>;
  model?: string;
  cwd?: string;
  startedAt?: string;
  firstUserPrompt?: string;
};

const SUMMARY_CACHE = new Map<
  string,
  { mtimeMs: number; size: number; summary: SessionSummary }
>();
const STATE_CACHE = new Map<string, CodexParseState>();
const MAX_STATE_CACHE = 24;

function putStateCache(key: string, state: CodexParseState): void {
  if (STATE_CACHE.has(key)) STATE_CACHE.delete(key);
  STATE_CACHE.set(key, state);
  if (STATE_CACHE.size > MAX_STATE_CACHE) {
    const oldest = STATE_CACHE.keys().next().value;
    if (oldest !== undefined) STATE_CACHE.delete(oldest);
  }
}

export function discoverCodexFiles(codexDir: string): CodexDiscoveredFile[] {
  const results: CodexDiscoveredFile[] = [];
  const walk = (dir: string) => {
    const entries = safeReaddir(dir);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.isFile() &&
        entry.name.startsWith("rollout-") &&
        entry.name.endsWith(".jsonl")
      ) {
        const st = safeStat(full);
        if (st && st.isFile()) {
          results.push({ filePath: full, mtimeMs: st.mtimeMs, size: st.size });
        }
      }
    }
  };
  walk(codexDir);
  return results;
}

function isRelevantCodexLine(line: string): boolean {
  const head = line.slice(0, 220);
  if (
    head.includes('"world_state"') ||
    head.includes('"compacted"') ||
    head.includes('"token_usage_record"') ||
    head.includes('"additional_tools"') ||
    head.includes('"token_count"')
  ) {
    return false;
  }
  return (
    head.includes('"reasoning"') ||
    head.includes('"message"') ||
    head.includes('"function_call"') ||
    head.includes('"custom_tool_call"') ||
    head.includes('"function_call_output"') ||
    head.includes('"custom_tool_call_output"') ||
    head.includes('"session_meta"') ||
    head.includes('"turn_context"') ||
    head.includes('"thread_settings_applied"') ||
    head.includes('"UserMessage"') ||
    head.includes('"agent_message"') ||
    head.includes('"event_msg"') ||
    head.includes('"response_item"')
  );
}

function extractReasoningText(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  const summary = payload.summary;
  if (Array.isArray(summary)) {
    for (const entry of summary) {
      if (typeof entry === "string" && entry.trim()) {
        parts.push(entry.trim());
      } else if (entry && typeof entry === "object") {
        const e = entry as Record<string, unknown>;
        if (typeof e.text === "string" && e.text.trim()) {
          parts.push(e.text.trim());
        }
      }
    }
  } else if (typeof summary === "string" && summary.trim()) {
    parts.push(summary.trim());
  }

  const content = payload.content;
  if (typeof content === "string" && content.trim()) {
    parts.push(content.trim());
  } else if (Array.isArray(content)) {
    const cText = extractTextContent(content).trim();
    if (cText) parts.push(cText);
  }

  if (typeof payload.text === "string" && payload.text.trim()) {
    parts.push(payload.text.trim());
  }

  return parts.join("\n\n");
}

function detectToolOutputError(outputText: string, payload: Record<string, unknown>): boolean {
  if (payload.is_error === true || payload.status === "failed" || payload.status === "error") {
    return true;
  }
  if (typeof payload.exit_code === "number" && payload.exit_code !== 0) {
    return true;
  }
  const head = outputText.slice(0, 300);
  const exitMatch = /Exit code:\s*(\d+)/i.exec(head);
  if (exitMatch && Number(exitMatch[1]) !== 0) return true;
  return false;
}

function applyCodexLines(state: CodexParseState, lines: string[]): TraceItem[] {
  const touched: TraceItem[] = [];
  const touchedSet = new Set<number>();

  const pushNew = (item: TraceItem): number => {
    const idx = state.items.length;
    state.items.push(item);
    touched.push(item);
    touchedSet.add(idx);
    return idx;
  };

  for (const line of lines) {
    const lineIdx = state.lineIndex++;
    if (!isRelevantCodexLine(line)) continue;

    let record: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      record = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const topType = typeof record.type === "string" ? record.type : "";
    const timestamp =
      typeof record.timestamp === "string" ? record.timestamp : undefined;
    const timestampMs = parseTimestampMs(timestamp);
    if (timestamp && !state.startedAt) state.startedAt = timestamp;

    const payload =
      record.payload && typeof record.payload === "object"
        ? (record.payload as Record<string, unknown>)
        : record;

    if (topType === "session_meta") {
      if (typeof payload.cwd === "string" && payload.cwd) {
        state.cwd = payload.cwd;
      }
      if (typeof payload.timestamp === "string" && payload.timestamp) {
        state.startedAt = payload.timestamp;
      }
      if (typeof payload.model === "string" && payload.model) {
        state.model = payload.model;
      }
      continue;
    }

    if (topType === "turn_context") {
      if (typeof payload.model === "string" && payload.model) {
        state.model = payload.model;
      }
      if (typeof payload.cwd === "string" && payload.cwd && !state.cwd) {
        state.cwd = payload.cwd;
      }
      continue;
    }

    if (topType === "event_msg") {
      const evType = typeof payload.type === "string" ? payload.type : "";
      if (evType === "thread_settings_applied") {
        const ts = payload.thread_settings as Record<string, unknown> | undefined;
        if (ts) {
          if (typeof ts.model === "string" && ts.model) state.model = ts.model;
          if (typeof ts.cwd === "string" && ts.cwd && !state.cwd) {
            state.cwd = ts.cwd;
          }
        }
      } else if (evType === "item_completed") {
        const itemObj = payload.item as Record<string, unknown> | undefined;
        if (itemObj && itemObj.type === "UserMessage") {
          const text = extractTextContent(itemObj.content).trim();
          const turnId =
            typeof payload.turn_id === "string" ? payload.turn_id : "";
          const dedupeKey = `${turnId}:${text.slice(0, 120)}`;
          if (text && !state.seenUserTexts.has(dedupeKey)) {
            state.seenUserTexts.add(dedupeKey);
            const isFirst = !state.firstUserPrompt;
            if (isFirst) state.firstUserPrompt = text;
            const classified = classifyPromptOrigin({
              text,
              provider: "codex",
              isFirstUserPrompt: isFirst,
            });
            const item: TraceItem = {
              id: `cx-${lineIdx}-user`,
              kind: "user",
              text,
              charCount: text.length,
              origin: classified.origin,
            };
            if (timestamp) item.timestamp = timestamp;
            if (timestampMs !== undefined) item.timestampMs = timestampMs;
            if (classified.interAgent) item.interAgent = classified.interAgent;
            pushNew(item);
          }
        }
      }
      continue;
    }

    const pType = typeof payload.type === "string" ? payload.type : topType;

    if (pType === "reasoning") {
      const text = extractReasoningText(payload);
      if (!text) continue;
      const signals = detectSignals(text);
      const item: TraceItem = {
        id:
          typeof payload.id === "string" && payload.id
            ? `cx-reason-${payload.id}-${lineIdx}`
            : `cx-${lineIdx}-reason`,
        kind: "thinking",
        text,
        charCount: text.length,
      };
      if (timestamp) item.timestamp = timestamp;
      if (timestampMs !== undefined) item.timestampMs = timestampMs;
      if (state.model) item.model = state.model;
      if (signals.length > 0) item.signals = signals;
      pushNew(item);
      continue;
    }

    if (pType === "message") {
      const role = typeof payload.role === "string" ? payload.role : "";
      if (role === "developer" || role === "system") continue;

      if (role === "user") {
        const meta = payload.internal_chat_message_metadata_passthrough as
          | Record<string, unknown>
          | undefined;
        const kinds = Array.isArray(meta?.content_item_kinds)
          ? (meta.content_item_kinds as string[])
          : null;

        let text = "";
        if (kinds && Array.isArray(payload.content)) {
          const userParts: string[] = [];
          for (let i = 0; i < payload.content.length; i++) {
            const k = kinds[i];
            if (k === "user.text" || k === "unknown" || k === undefined) {
              const partText = extractTextContent([payload.content[i]]).trim();
              if (partText) userParts.push(partText);
            }
          }
          text = userParts.join("\n").trim();
        } else {
          text = extractTextContent(payload.content).trim();
        }

        if (!text) continue;
        if (
          text.startsWith("# AGENTS.md") ||
          text.startsWith("<environment_context>")
        ) {
          continue;
        }
        const turnId = typeof meta?.turn_id === "string" ? meta.turn_id : "";
        const dedupeKey = `${turnId}:${text.slice(0, 120)}`;
        if (state.seenUserTexts.has(dedupeKey)) continue;
        state.seenUserTexts.add(dedupeKey);

        const isFirst = !state.firstUserPrompt;
        if (isFirst) state.firstUserPrompt = text;
        const classified = classifyPromptOrigin({
          text,
          provider: "codex",
          isFirstUserPrompt: isFirst,
        });
        const item: TraceItem = {
          id: `cx-${lineIdx}-user`,
          kind: "user",
          text,
          charCount: text.length,
          origin: classified.origin,
        };
        if (timestamp) item.timestamp = timestamp;
        if (timestampMs !== undefined) item.timestampMs = timestampMs;
        if (classified.interAgent) item.interAgent = classified.interAgent;
        pushNew(item);
      } else if (role === "assistant") {
        const text = extractTextContent(payload.content).trim();
        if (!text) continue;
        const item: TraceItem = {
          id:
            typeof payload.id === "string" && payload.id
              ? `cx-asst-${payload.id}`
              : `cx-${lineIdx}-asst`,
          kind: "assistant",
          text,
          charCount: text.length,
        };
        if (timestamp) item.timestamp = timestamp;
        if (timestampMs !== undefined) item.timestampMs = timestampMs;
        if (state.model) item.model = state.model;
        pushNew(item);
      }
      continue;
    }

    if (pType === "function_call" || pType === "custom_tool_call") {
      const callId =
        typeof payload.call_id === "string" && payload.call_id
          ? payload.call_id
          : typeof payload.id === "string" && payload.id
            ? payload.id
            : `cx-${lineIdx}-call`;
      const name =
        typeof payload.name === "string" ? payload.name : "tool";
      const rawInput =
        payload.arguments !== undefined ? payload.arguments : payload.input;
      const summary = summarizeToolCall(name, rawInput);
      const interAgent = classifyToolInterAgent(name, rawInput, "codex");
      const tool: ToolEvent = {
        id: callId,
        name,
        summary,
        inputPreview: formatInputPreview(rawInput),
        outputPreview: "",
        outputLines: 0,
        isError: false,
      };
      if (timestamp) tool.timestamp = timestamp;

      const item: TraceItem = {
        id: `tool:${callId}`,
        kind: "tool",
        text: summary,
        charCount: summary.length,
        tool,
      };
      if (timestamp) item.timestamp = timestamp;
      if (timestampMs !== undefined) item.timestampMs = timestampMs;
      if (state.model) item.model = state.model;
      if (interAgent) item.interAgent = interAgent;

      const existingIdx = state.toolIndexByCallId.get(callId);
      if (existingIdx !== undefined) {
        state.items[existingIdx] = item;
        if (!touchedSet.has(existingIdx)) {
          touched.push(item);
          touchedSet.add(existingIdx);
        }
      } else {
        const idx = pushNew(item);
        state.toolIndexByCallId.set(callId, idx);
      }
      continue;
    }

    if (pType === "function_call_output" || pType === "custom_tool_call_output") {
      const callId =
        typeof payload.call_id === "string" ? payload.call_id : "";
      const idx = callId ? state.toolIndexByCallId.get(callId) : undefined;
      if (idx !== undefined) {
        const targetItem = state.items[idx];
        if (targetItem?.tool) {
          const rawOut = extractTextContent(payload.output);
          const preview = truncatePreview(rawOut);
          const linesCount = countLines(rawOut);
          const isError = detectToolOutputError(rawOut, payload);
          const dur = computeDurationMs(targetItem.tool.timestamp, timestamp);
          const updatedTool: ToolEvent = {
            ...targetItem.tool,
            outputPreview: preview,
            outputLines: linesCount,
            isError,
          };
          if (dur !== undefined) updatedTool.durationMs = dur;
          const updatedItem: TraceItem = {
            ...targetItem,
            tool: updatedTool,
          };
          state.items[idx] = updatedItem;
          if (!touchedSet.has(idx)) {
            touched.push(updatedItem);
            touchedSet.add(idx);
          } else {
            const ti = touched.findIndex((t) => t.id === updatedItem.id);
            if (ti >= 0) touched[ti] = updatedItem;
          }
        }
      }
      continue;
    }

    if (pType === "agent_message") {
      const text = extractTextContent(payload.content).trim();
      if (!text) continue;
      const author =
        typeof payload.author === "string" ? payload.author : undefined;
      const recipient =
        typeof payload.recipient === "string" ? payload.recipient : "codex";
      const item: TraceItem = {
        id: `cx-${lineIdx}-agent`,
        kind: "system",
        text: author ? `[${author}] ${text}` : text,
        charCount: author ? text.length + author.length + 3 : text.length,
        origin: "agent",
        interAgent: {
          channel: "subagent",
          fromAgent: author || "subagent",
          toAgent: recipient,
          summary: text.replace(/\s+/g, " ").trim().slice(0, 100),
        },
      };
      if (timestamp) item.timestamp = timestamp;
      if (timestampMs !== undefined) item.timestampMs = timestampMs;
      if (author) item.subagentId = author;
      pushNew(item);
    }
  }

  return touched;
}

function buildCodexSummary(state: CodexParseState): SessionSummary {
  const id = encodeSessionId("codex", state.filePath, state.rootDir);
  const project = deriveProjectName(state.cwd || "codex");
  const base = path.basename(state.filePath, ".jsonl");
  const fallbackTitle = `Codex ${base.slice(-12)}`;
  const title = cleanTitle(state.firstUserPrompt || fallbackTitle, fallbackTitle);

  return buildSummaryFromItems({
    id,
    provider: "codex",
    title,
    project,
    cwd: state.cwd,
    filePath: state.filePath,
    model: state.model,
    updatedAt: new Date(state.mtimeMs).toISOString(),
    startedAt: state.startedAt,
    isActive: isActiveFromMtime(state.mtimeMs),
    items: state.items,
  });
}

function ensureCodexState(
  filePath: string,
  codexDir: string,
  st: fs.Stats,
): CodexParseState {
  const cacheKey = `${codexDir}::${filePath}`;
  let state = STATE_CACHE.get(cacheKey);
  if (!state || state.byteOffset > st.size) {
    state = {
      filePath,
      rootDir: codexDir,
      byteOffset: 0,
      mtimeMs: st.mtimeMs,
      lineIndex: 0,
      items: [],
      toolIndexByCallId: new Map(),
      seenUserTexts: new Set(),
    };
  }

  if (state.byteOffset < st.size) {
    const chunk = readCompleteLinesFromOffset(filePath, state.byteOffset);
    if (chunk.reset) {
      state.items = [];
      state.toolIndexByCallId.clear();
      state.seenUserTexts.clear();
      state.lineIndex = 0;
    }
    applyCodexLines(state, chunk.lines);
    state.byteOffset = chunk.nextByteOffset;
    state.mtimeMs = chunk.mtimeMs;
  } else {
    state.mtimeMs = st.mtimeMs;
  }

  putStateCache(cacheKey, state);
  return state;
}

export function summarizeCodexFile(
  filePath: string,
  codexDir: string,
): SessionSummary | null {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;

  const cached = SUMMARY_CACHE.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return {
      ...cached.summary,
      isActive: isActiveFromMtime(st.mtimeMs),
    };
  }

  const state = ensureCodexState(filePath, codexDir, st);
  const summary = buildCodexSummary(state);
  SUMMARY_CACHE.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    summary,
  });
  return summary;
}

export function parseCodexFile(
  filePath: string,
  codexDir: string,
): {
  summary: SessionSummary;
  items: TraceItem[];
  byteOffset: number;
} | null {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;

  const state = ensureCodexState(filePath, codexDir, st);
  const summary = buildCodexSummary(state);
  normalizeItemTimestamps(state.items, state.startedAt, summary.updatedAt);
  SUMMARY_CACHE.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    summary,
  });

  return {
    summary,
    items: state.items.map(cloneTraceItem),
    byteOffset: state.byteOffset,
  };
}

export function readCodexIncremental(
  filePath: string,
  codexDir: string,
  fromByteOffset: number,
): {
  items: TraceItem[];
  summary: SessionSummary;
  byteOffset: number;
} | null {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;

  const cacheKey = `${codexDir}::${filePath}`;
  let state = STATE_CACHE.get(cacheKey);
  let deltaItems: TraceItem[] = [];

  if (state && state.byteOffset === fromByteOffset && st.size >= fromByteOffset) {
    if (st.size > fromByteOffset) {
      const chunk = readCompleteLinesFromOffset(filePath, fromByteOffset);
      deltaItems = applyCodexLines(state, chunk.lines);
      state.byteOffset = chunk.nextByteOffset;
      state.mtimeMs = chunk.mtimeMs;
    } else {
      state.mtimeMs = st.mtimeMs;
    }
  } else {
    state = {
      filePath,
      rootDir: codexDir,
      byteOffset: 0,
      mtimeMs: st.mtimeMs,
      lineIndex: 0,
      items: [],
      toolIndexByCallId: new Map(),
      seenUserTexts: new Set(),
    };
    if (fromByteOffset > 0 && fromByteOffset <= st.size) {
      const prefixBuf = Buffer.allocUnsafe(fromByteOffset);
      const fd = fs.openSync(filePath, "r");
      let read = 0;
      try {
        while (read < fromByteOffset) {
          const n = fs.readSync(fd, prefixBuf, read, fromByteOffset - read, read);
          if (n <= 0) break;
          read += n;
        }
      } finally {
        fs.closeSync(fd);
      }
      const prefixLines = prefixBuf
        .subarray(0, read)
        .toString("utf8")
        .split(/\r?\n/)
        .filter(Boolean);
      applyCodexLines(state, prefixLines);
      state.byteOffset = read;

      const chunk = readCompleteLinesFromOffset(filePath, read);
      deltaItems = applyCodexLines(state, chunk.lines);
      state.byteOffset = chunk.nextByteOffset;
      state.mtimeMs = chunk.mtimeMs;
    } else {
      const chunk = readCompleteLinesFromOffset(filePath, 0);
      deltaItems = applyCodexLines(state, chunk.lines);
      state.byteOffset = chunk.nextByteOffset;
      state.mtimeMs = chunk.mtimeMs;
    }
  }

  putStateCache(cacheKey, state);
  const summary = buildCodexSummary(state);
  normalizeItemTimestamps(state.items, state.startedAt, summary.updatedAt);
  SUMMARY_CACHE.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    summary,
  });

  return {
    items: deltaItems.map(cloneTraceItem),
    summary,
    byteOffset: state.byteOffset,
  };
}
