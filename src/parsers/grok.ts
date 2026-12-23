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
  deriveProjectName,
  encodeSessionId,
  extractTextContent,
  formatInputPreview,
  isActiveFromMtime,
  itemsChangedSince,
  normalizeItemTimestamps,
  ParseStateCache,
  parseTimestampMs,
  pushItem,
  replaceItem,
  safeReaddir,
  safeStat,
  summarizeToolCall,
  truncatePreview,
  type ParseState,
} from "./common.ts";

export type GrokDiscoveredFile = {
  filePath: string;
  encodedProject: string;
  sessionId: string;
  mtimeMs: number;
  size: number;
};

type GrokEventMeta = {
  startedAt?: string;
  model?: string;
  toolMetaByCallId: Map<
    string,
    { durationMs?: number; isError: boolean; timestamp?: string }
  >;
};

type GrokParseState = ParseState & {
  toolIndexByCallId: Map<string, number>;
  model?: string;
  startedAt?: string;
  firstUserPrompt?: string;
};

const SUMMARY_CACHE = new Map<
  string,
  { mtimeMs: number; size: number; summary: SessionSummary }
>();
const STATES = new ParseStateCache<GrokParseState>((base) => ({
  ...base,
  toolIndexByCallId: new Map(),
}));

export function discoverGrokFiles(grokDir: string): GrokDiscoveredFile[] {
  const results: GrokDiscoveredFile[] = [];
  const projectDirs = safeReaddir(grokDir);
  for (const projEntry of projectDirs) {
    if (!projEntry.isDirectory()) continue;
    const projPath = path.join(grokDir, projEntry.name);
    const sessionDirs = safeReaddir(projPath);
    for (const sessEntry of sessionDirs) {
      if (!sessEntry.isDirectory()) continue;
      const sessPath = path.join(projPath, sessEntry.name);
      const chatPath = path.join(sessPath, "chat_history.jsonl");
      const eventsPath = path.join(sessPath, "events.jsonl");

      const chatSt = safeStat(chatPath);
      const eventsSt = safeStat(eventsPath);
      if (chatSt && chatSt.isFile() && chatSt.size > 0) {
        results.push({
          filePath: chatPath,
          encodedProject: projEntry.name,
          sessionId: sessEntry.name,
          mtimeMs: Math.max(chatSt.mtimeMs, eventsSt?.mtimeMs ?? 0),
          size: chatSt.size,
        });
      } else if (eventsSt && eventsSt.isFile() && eventsSt.size > 0) {
        results.push({
          filePath: eventsPath,
          encodedProject: projEntry.name,
          sessionId: sessEntry.name,
          mtimeMs: eventsSt.mtimeMs,
          size: eventsSt.size,
        });
      }
    }
  }
  return results;
}

function readSiblingEventsMeta(filePath: string): GrokEventMeta {
  const meta: GrokEventMeta = { toolMetaByCallId: new Map() };
  const dir = path.dirname(filePath);
  const eventsPath =
    path.basename(filePath) === "events.jsonl"
      ? filePath
      : path.join(dir, "events.jsonl");
  if (!fs.existsSync(eventsPath)) return meta;

  try {
    const raw = fs.readFileSync(eventsPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue;
      if (
        !line.includes('"turn_started"') &&
        !line.includes('"tool_completed"')
      ) {
        continue;
      }
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = typeof obj.ts === "string" ? obj.ts : undefined;
      if (ts && !meta.startedAt) meta.startedAt = ts;
      if (obj.type === "turn_started") {
        if (typeof obj.model_id === "string" && obj.model_id) {
          meta.model = obj.model_id;
        }
      } else if (obj.type === "tool_completed") {
        const callId =
          typeof obj.tool_call_id === "string" ? obj.tool_call_id : "";
        if (callId) {
          meta.toolMetaByCallId.set(callId, {
            durationMs:
              typeof obj.duration_ms === "number" ? obj.duration_ms : undefined,
            isError:
              typeof obj.outcome === "string" && obj.outcome !== "success",
            timestamp: ts,
          });
        }
      }
    }
  } catch {
    // ignore unreadable sibling telemetry
  }
  return meta;
}

function extractGrokReasoning(record: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(record.summary)) {
    for (const entry of record.summary) {
      if (typeof entry === "string" && entry.trim()) {
        parts.push(entry.trim());
      } else if (entry && typeof entry === "object") {
        const e = entry as Record<string, unknown>;
        if (typeof e.text === "string" && e.text.trim()) {
          parts.push(e.text.trim());
        }
      }
    }
  }
  if (typeof record.reasoning_content === "string" && record.reasoning_content.trim()) {
    parts.push(record.reasoning_content.trim());
  }
  if (typeof record.thinking === "string" && record.thinking.trim()) {
    parts.push(record.thinking.trim());
  }
  if (typeof record.content === "string" && record.content.trim() && record.type === "reasoning") {
    parts.push(record.content.trim());
  }
  return parts.join("\n\n");
}

function applyGrokLines(
  state: GrokParseState,
  lines: Iterable<string>,
  eventsMeta: GrokEventMeta,
): void {
  const isEventsOnly = path.basename(state.filePath) === "events.jsonl";

  if (eventsMeta.startedAt && !state.startedAt) {
    state.startedAt = eventsMeta.startedAt;
  }
  if (eventsMeta.model && !state.model) {
    state.model = eventsMeta.model;
  }

  for (const line of lines) {
    const lineIdx = state.lineIndex++;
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

    const type = typeof record.type === "string" ? record.type : "";
    const timestamp =
      typeof record.ts === "string"
        ? record.ts
        : typeof record.timestamp === "string"
          ? record.timestamp
          : undefined;
    const timestampMs = parseTimestampMs(timestamp);
    if (timestamp && !state.startedAt) state.startedAt = timestamp;

    if (isEventsOnly) {
      if (type === "turn_started") {
        if (typeof record.model_id === "string" && record.model_id) {
          state.model = record.model_id;
        }
      } else if (type === "tool_completed") {
        const callId =
          typeof record.tool_call_id === "string" && record.tool_call_id
            ? record.tool_call_id
            : `grok-ev-${lineIdx}`;
        const name =
          typeof record.tool_name === "string" ? record.tool_name : "tool";
        const outcome =
          typeof record.outcome === "string" ? record.outcome : "completed";
        const tool: ToolEvent = {
          id: callId,
          name,
          summary: `${name} (${outcome})`,
          inputPreview: "",
          outputPreview: outcome,
          outputLines: 1,
          isError: outcome !== "success",
        };
        if (typeof record.duration_ms === "number") {
          tool.durationMs = record.duration_ms;
        }
        if (timestamp) tool.timestamp = timestamp;
        const item: TraceItem = {
          id: `tool:${callId}`,
          kind: "tool",
          text: tool.summary,
          charCount: tool.summary.length,
          tool,
        };
        if (timestamp) item.timestamp = timestamp;
        if (timestampMs !== undefined) item.timestampMs = timestampMs;
        if (state.model) item.model = state.model;
        pushItem(state, item);
      } else if (type === "mcp_server_failed") {
        const server =
          typeof record.server_name === "string" ? record.server_name : "mcp";
        const errMsg =
          typeof record.error_message === "string"
            ? record.error_message
            : "MCP server failed";
        const text = `${server}: ${errMsg}`;
        const item: TraceItem = {
          id: `grok-ev-${lineIdx}-sys`,
          kind: "system",
          text,
          charCount: text.length,
          origin: "system",
        };
        if (timestamp) item.timestamp = timestamp;
        if (timestampMs !== undefined) item.timestampMs = timestampMs;
        pushItem(state, item);
      }
      continue;
    }

    if (type === "system") continue;

    if (type === "user") {
      if (typeof record.synthetic_reason === "string" && record.synthetic_reason) {
        continue;
      }
      const rawText = extractTextContent(record.content).trim();
      if (!rawText) continue;
      if (
        (rawText.startsWith("<user_info>") ||
          rawText.startsWith("<system-reminder>")) &&
        !rawText.includes("<user_query>")
      ) {
        continue;
      }
      const queryMatch = /<user_query>([\s\S]*?)<\/user_query>/i.exec(rawText);
      const text = queryMatch?.[1]?.trim() || rawText;
      if (!text) continue;
      const isFirst = !state.firstUserPrompt;
      if (isFirst) state.firstUserPrompt = text;
      const classified = classifyPromptOrigin({
        text,
        rawText,
        provider: "grok",
        isFirstUserPrompt: isFirst,
        hasExplicitHumanRequest: Boolean(queryMatch),
      });
      const item: TraceItem = {
        id: `gk-${lineIdx}-user`,
        kind: "user",
        text,
        charCount: text.length,
        origin: classified.origin,
      };
      if (timestamp) item.timestamp = timestamp;
      if (timestampMs !== undefined) item.timestampMs = timestampMs;
      if (classified.interAgent) item.interAgent = classified.interAgent;
      pushItem(state, item);
      continue;
    }

    if (type === "reasoning") {
      const text = extractGrokReasoning(record);
      const hasEncrypted =
        typeof record.encrypted_content === "string" &&
        record.encrypted_content.trim().length > 0;
      if (text) {
        const signals = detectSignals(text);
        const item: TraceItem = {
          id:
            typeof record.id === "string" && record.id
              ? `gk-reason-${record.id}-${lineIdx}`
              : `gk-${lineIdx}-reason`,
          kind: "thinking",
          text,
          charCount: text.length,
        };
        if (timestamp) item.timestamp = timestamp;
        if (timestampMs !== undefined) item.timestampMs = timestampMs;
        if (state.model) item.model = state.model;
        if (signals.length > 0) item.signals = signals;
        pushItem(state, item);
      } else if (hasEncrypted) {
        const opaqueReason =
          "Encrypted reasoning block (summary withheld by provider)";
        const item: TraceItem = {
          id:
            typeof record.id === "string" && record.id
              ? `gk-reason-${record.id}-${lineIdx}`
              : `gk-${lineIdx}-reason`,
          kind: "thinking",
          text: opaqueReason,
          charCount: 0,
          opaqueReason,
        };
        if (timestamp) item.timestamp = timestamp;
        if (timestampMs !== undefined) item.timestampMs = timestampMs;
        if (state.model) item.model = state.model;
        pushItem(state, item);
      }
      continue;
    }

    if (type === "assistant") {
      const model =
        typeof record.model_id === "string"
          ? record.model_id
          : typeof record.model === "string"
            ? record.model
            : state.model;
      if (model) state.model = model;

      const inlineThinking = extractGrokReasoning(record);
      if (inlineThinking) {
        const signals = detectSignals(inlineThinking);
        const thinkItem: TraceItem = {
          id: `gk-${lineIdx}-think`,
          kind: "thinking",
          text: inlineThinking,
          charCount: inlineThinking.length,
        };
        if (timestamp) thinkItem.timestamp = timestamp;
        if (timestampMs !== undefined) thinkItem.timestampMs = timestampMs;
        if (model) thinkItem.model = model;
        if (signals.length > 0) thinkItem.signals = signals;
        pushItem(state, thinkItem);
      }

      const text = extractTextContent(record.content).trim();
      if (text) {
        const asstItem: TraceItem = {
          id: `gk-${lineIdx}-asst`,
          kind: "assistant",
          text,
          charCount: text.length,
        };
        if (timestamp) asstItem.timestamp = timestamp;
        if (timestampMs !== undefined) asstItem.timestampMs = timestampMs;
        if (model) asstItem.model = model;
        pushItem(state, asstItem);
      }

      const toolCalls = Array.isArray(record.tool_calls)
        ? record.tool_calls
        : [];
      for (let ti = 0; ti < toolCalls.length; ti++) {
        const rawCall = toolCalls[ti];
        if (!rawCall || typeof rawCall !== "object") continue;
        const call = rawCall as Record<string, unknown>;
        const callId =
          typeof call.id === "string" && call.id
            ? call.id
            : `gk-${lineIdx}-t${ti}`;
        const name = typeof call.name === "string" ? call.name : "tool";
        const args = call.arguments !== undefined ? call.arguments : call.input;
        const summary = summarizeToolCall(name, args);
        const interAgent = classifyToolInterAgent(name, args, "grok");
        const evMeta = eventsMeta.toolMetaByCallId.get(callId);
        const tool: ToolEvent = {
          id: callId,
          name,
          summary,
          inputPreview: formatInputPreview(args),
          outputPreview: "",
          outputLines: 0,
          isError: evMeta?.isError ?? false,
        };
        if (evMeta?.durationMs !== undefined) tool.durationMs = evMeta.durationMs;
        const toolTs = timestamp ?? evMeta?.timestamp;
        if (toolTs) tool.timestamp = toolTs;

        const item: TraceItem = {
          id: `tool:${callId}`,
          kind: "tool",
          text: summary,
          charCount: summary.length,
          tool,
        };
        if (toolTs) item.timestamp = toolTs;
        const toolTsMs = parseTimestampMs(toolTs);
        if (toolTsMs !== undefined) item.timestampMs = toolTsMs;
        if (model) item.model = model;
        if (interAgent) item.interAgent = interAgent;

        const existingIdx = state.toolIndexByCallId.get(callId);
        if (existingIdx !== undefined) {
          replaceItem(state, existingIdx, item);
        } else {
          const idx = pushItem(state, item);
          state.toolIndexByCallId.set(callId, idx);
        }
      }
      continue;
    }

    if (type === "tool_result") {
      const callId =
        typeof record.tool_call_id === "string" ? record.tool_call_id : "";
      const idx = callId ? state.toolIndexByCallId.get(callId) : undefined;
      if (idx !== undefined) {
        const targetItem = state.items[idx];
        if (targetItem?.tool) {
          const rawOut = extractTextContent(record.content);
          const isError =
            record.is_error === true || targetItem.tool.isError;
          const updatedTool: ToolEvent = {
            ...targetItem.tool,
            outputPreview: truncatePreview(rawOut),
            outputLines: countLines(rawOut),
            isError,
          };
          const updatedItem: TraceItem = {
            ...targetItem,
            tool: updatedTool,
          };
          replaceItem(state, idx, updatedItem);
        }
      }
    }
  }
}

function buildGrokSummary(state: GrokParseState): SessionSummary {
  const id = encodeSessionId("grok", state.filePath, state.rootDir);
  const rel = path.relative(state.rootDir, state.filePath);
  const parts = rel.split(path.sep);
  const encodedProj = parts[0] || "grok";
  const sessionId = parts[1] || "session";
  const project = deriveProjectName(encodedProj);
  let decodedCwd: string | undefined;
  try {
    const candidate = decodeURIComponent(encodedProj);
    if (candidate.startsWith("/")) decodedCwd = candidate;
  } catch {
    // ignore invalid URI encoding
  }
  const fallbackTitle = `Grok ${sessionId.slice(0, 8)}`;
  const title = cleanTitle(state.firstUserPrompt || fallbackTitle, fallbackTitle);

  return buildSummaryFromItems({
    id,
    provider: "grok",
    title,
    project,
    cwd: decodedCwd,
    filePath: state.filePath,
    model: state.model,
    updatedAt: new Date(state.mtimeMs).toISOString(),
    startedAt: state.startedAt,
    isActive: isActiveFromMtime(state.mtimeMs),
    items: state.items,
  });
}

export function summarizeGrokFile(
  filePath: string,
  grokDir: string,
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

  return openGrokSession(filePath, grokDir, false)?.summary ?? null;
}

function openGrokSession(
  filePath: string,
  grokDir: string,
  isOpen: boolean,
): { state: GrokParseState; summary: SessionSummary } | null {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;

  const eventsMeta = readSiblingEventsMeta(filePath);
  const state = STATES.update(
    filePath,
    grokDir,
    st,
    (target, lines) => applyGrokLines(target, lines, eventsMeta),
    isOpen,
  );
  const summary = buildGrokSummary(state);
  normalizeItemTimestamps(state.items, state.startedAt, summary.updatedAt);
  SUMMARY_CACHE.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, summary });
  return { state, summary };
}

export function parseGrokFile(
  filePath: string,
  grokDir: string,
): {
  summary: SessionSummary;
  items: TraceItem[];
  byteOffset: number;
} | null {
  const session = openGrokSession(filePath, grokDir, true);
  if (!session) return null;
  const { state, summary } = session;
  return {
    summary,
    items: state.items.map(cloneTraceItem),
    byteOffset: state.byteOffset,
  };
}

export function readGrokIncremental(
  filePath: string,
  grokDir: string,
  fromByteOffset: number,
): {
  items: TraceItem[];
  summary: SessionSummary;
  byteOffset: number;
} | null {
  const session = openGrokSession(filePath, grokDir, true);
  if (!session) return null;
  const { state, summary } = session;
  return {
    items: itemsChangedSince(state, fromByteOffset),
    summary,
    byteOffset: state.byteOffset,
  };
}
