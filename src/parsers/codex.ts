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
  SUBAGENT_WORKING_WINDOW_MS,
  summarizeToolCall,
  truncatePreview,
} from "./common.ts";

export type CodexDiscoveredFile = {
  filePath: string;
  mtimeMs: number;
  size: number;
  parentFilePath?: string;
};

type CodexHeaderMeta = {
  threadId?: string;
  isSubagent: boolean;
  isHeadlessExec: boolean;
  parentThreadId?: string;
  agentPath?: string;
  agentNickname?: string;
  agentRole?: string;
  agentName?: string;
  forkedFromId?: string;
  subagentHistoryStartOrdinal?: number;
};

type CodexIndex = {
  builtAt: number;
  allFiles: CodexDiscoveredFile[];
  fileByThreadId: Map<string, string>;
  parentFileByChildFile: Map<string, string>;
  childFilesByParentFile: Map<string, string[]>;
  metaByFile: Map<string, CodexHeaderMeta>;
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
  seenReasoningKeys: Set<string>;
  reasoningIndexById: Map<string, number>;
  hasPrimarySessionMeta: boolean;
  threadId?: string;
  isSubagent: boolean;
  isHeadlessExec: boolean;
  parentThreadId?: string;
  agentPath?: string;
  agentNickname?: string;
  agentRole?: string;
  agentName?: string;
  forkedFromId?: string;
  subagentHistoryStartOrdinal?: number;
  firstPromptWasInherited: boolean;
  model?: string;
  cwd?: string;
  startedAt?: string;
  firstUserPrompt?: string;
};

const SUMMARY_CACHE = new Map<
  string,
  { mtimeMs: number; size: number; childSig: string; summary: SessionSummary }
>();
const HEADER_META_CACHE = new Map<
  string,
  { mtimeMs: number; size: number; meta: CodexHeaderMeta }
>();
const INDEX_CACHE = new Map<string, CodexIndex>();
const INDEX_TTL_MS = 1500;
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

function formatCodexAgentName(parts: {
  agentNickname?: string;
  agentPath?: string;
  agentRole?: string;
}): string | undefined {
  const cleanPath = parts.agentPath
    ?.replace(/^\/root\//, "")
    .replace(/^\//, "")
    .trim();
  const nick = parts.agentNickname?.trim();
  const role = parts.agentRole?.trim();
  if (nick && cleanPath && cleanPath.toLowerCase() !== nick.toLowerCase()) {
    return `${nick} (${cleanPath})`;
  }
  return nick || cleanPath || role || undefined;
}

function extractCodexSessionMeta(
  payload: Record<string, unknown>,
): CodexHeaderMeta {
  const threadId =
    (typeof payload.id === "string" && payload.id) ||
    (typeof payload.session_id === "string" && payload.session_id) ||
    undefined;

  const source = payload.source;
  const originator =
    typeof payload.originator === "string" ? payload.originator : "";
  const isHeadlessExec =
    source === "exec" ||
    originator === "codex_exec" ||
    (typeof payload.thread_source === "string" &&
      payload.thread_source === "exec");

  let spawnObj: Record<string, unknown> | undefined;
  let sourceHasSubagent = false;
  if (source && typeof source === "object" && !Array.isArray(source)) {
    const sObj = source as Record<string, unknown>;
    if ("subagent" in sObj && sObj.subagent) {
      sourceHasSubagent = true;
      if (typeof sObj.subagent === "object" && !Array.isArray(sObj.subagent)) {
        const subObj = sObj.subagent as Record<string, unknown>;
        if (
          subObj.thread_spawn &&
          typeof subObj.thread_spawn === "object" &&
          !Array.isArray(subObj.thread_spawn)
        ) {
          spawnObj = subObj.thread_spawn as Record<string, unknown>;
        }
      }
    }
  } else if (typeof source === "string" && source.toLowerCase().includes("subagent")) {
    sourceHasSubagent = true;
  }

  const parentThreadId =
    (typeof payload.parent_thread_id === "string" && payload.parent_thread_id) ||
    (typeof spawnObj?.parent_thread_id === "string" &&
      spawnObj.parent_thread_id) ||
    undefined;
  const agentPath =
    (typeof payload.agent_path === "string" && payload.agent_path) ||
    (typeof spawnObj?.agent_path === "string" && spawnObj.agent_path) ||
    undefined;
  const agentNickname =
    (typeof payload.agent_nickname === "string" && payload.agent_nickname) ||
    (typeof spawnObj?.agent_nickname === "string" && spawnObj.agent_nickname) ||
    undefined;
  const agentRole =
    (typeof payload.agent_role === "string" && payload.agent_role) ||
    (typeof spawnObj?.agent_role === "string" && spawnObj.agent_role) ||
    undefined;
  const forkedFromId =
    typeof payload.forked_from_id === "string" && payload.forked_from_id
      ? payload.forked_from_id
      : undefined;
  const subagentHistoryStartOrdinal =
    typeof payload.subagent_history_start_ordinal === "number" &&
    Number.isFinite(payload.subagent_history_start_ordinal)
      ? payload.subagent_history_start_ordinal
      : undefined;

  const isSubagent = Boolean(
    sourceHasSubagent || parentThreadId || agentPath || agentNickname,
  );
  const agentName = formatCodexAgentName({
    agentNickname,
    agentPath,
    agentRole,
  });

  return {
    threadId,
    isSubagent,
    isHeadlessExec,
    parentThreadId,
    agentPath,
    agentNickname,
    agentRole,
    agentName,
    forkedFromId,
    subagentHistoryStartOrdinal,
  };
}

function readCodexHeaderMeta(
  filePath: string,
  mtimeMs: number,
  size: number,
): CodexHeaderMeta {
  const cached = HEADER_META_CACHE.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.meta;
  }
  const empty: CodexHeaderMeta = { isSubagent: false, isHeadlessExec: false };
  try {
    const readLen = Math.min(size, 65536);
    if (readLen <= 0) return empty;
    const buf = Buffer.allocUnsafe(readLen);
    const fd = fs.openSync(filePath, "r");
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
    } finally {
      fs.closeSync(fd);
    }
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const nl = text.indexOf("\n");
    const firstLine = (nl >= 0 ? text.slice(0, nl) : text).trim();
    if (!firstLine) return empty;
    const parsed = JSON.parse(firstLine) as Record<string, unknown>;
    if (
      parsed &&
      parsed.type === "session_meta" &&
      parsed.payload &&
      typeof parsed.payload === "object"
    ) {
      const meta = extractCodexSessionMeta(
        parsed.payload as Record<string, unknown>,
      );
      HEADER_META_CACHE.set(filePath, { mtimeMs, size, meta });
      return meta;
    }
  } catch {
    // Ignore partial/malformed header lines
  }
  HEADER_META_CACHE.set(filePath, { mtimeMs, size, meta: empty });
  return empty;
}

function scanAllCodexFilesRaw(codexDir: string): CodexDiscoveredFile[] {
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

function getCodexIndex(codexDir: string, forceRefresh = false): CodexIndex {
  const cached = INDEX_CACHE.get(codexDir);
  if (!forceRefresh && cached && Date.now() - cached.builtAt < INDEX_TTL_MS) {
    return cached;
  }
  const allFiles = scanAllCodexFilesRaw(codexDir);
  const fileByThreadId = new Map<string, string>();
  const metaByFile = new Map<string, CodexHeaderMeta>();

  for (const f of allFiles) {
    const meta = readCodexHeaderMeta(f.filePath, f.mtimeMs, f.size);
    metaByFile.set(f.filePath, meta);
    if (meta.threadId) {
      fileByThreadId.set(meta.threadId, f.filePath);
    }
  }

  const parentFileByChildFile = new Map<string, string>();
  const childFilesByParentFile = new Map<string, string[]>();

  for (const f of allFiles) {
    const meta = metaByFile.get(f.filePath);
    if (!meta?.isSubagent || !meta.parentThreadId) continue;
    const parentFile = fileByThreadId.get(meta.parentThreadId);
    if (parentFile && parentFile !== f.filePath) {
      parentFileByChildFile.set(f.filePath, parentFile);
      f.parentFilePath = parentFile;
      let children = childFilesByParentFile.get(parentFile);
      if (!children) {
        children = [];
        childFilesByParentFile.set(parentFile, children);
      }
      children.push(f.filePath);
    }
  }

  const index: CodexIndex = {
    builtAt: Date.now(),
    allFiles,
    fileByThreadId,
    parentFileByChildFile,
    childFilesByParentFile,
    metaByFile,
  };
  INDEX_CACHE.set(codexDir, index);
  return index;
}

export function discoverCodexFiles(
  codexDir: string,
  includeSubagents = false,
): CodexDiscoveredFile[] {
  const index = getCodexIndex(codexDir, true);
  if (includeSubagents) {
    return index.allFiles.map((f) => ({ ...f }));
  }
  return index.allFiles
    .filter((f) => !f.parentFilePath)
    .map((f) => ({ ...f }));
}

function isRelevantCodexLine(line: string): boolean {
  const head = line.slice(0, 260);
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
    head.includes('"Reasoning"') ||
    head.includes('"agent_reasoning"') ||
    head.includes('"message"') ||
    head.includes('"user_message"') ||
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
  const summary = payload.summary ?? payload.summary_text;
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

  const content = payload.content ?? payload.raw_content;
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

function hasEncryptedContentBlock(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (block && typeof block === "object") {
      const b = block as Record<string, unknown>;
      if (
        b.type === "encrypted_content" ||
        (typeof b.encrypted_content === "string" &&
          b.encrypted_content.trim().length > 0)
      ) {
        return true;
      }
    }
  }
  return false;
}

const SOURCE_THREAD_RE = /<source_thread_id>\s*([^<\s]+)\s*<\/source_thread_id>/;

function detectToolOutputError(outputText: string, payload: Record<string, unknown>): boolean {
  if (payload.is_error === true || payload.status === "failed" || payload.status === "error") {
    return true;
  }
  if (typeof payload.exit_code === "number" && payload.exit_code !== 0) {
    return true;
  }
  if (outputText.startsWith("Script failed\n")) return true;
  const head = outputText.slice(0, 300);
  const exitMatch = /Exit code:\s*(\d+)/i.exec(head);
  if (exitMatch && Number(exitMatch[1]) !== 0) return true;
  return false;
}

function createEmptyCodexState(
  filePath: string,
  codexDir: string,
  mtimeMs: number,
): CodexParseState {
  return {
    filePath,
    rootDir: codexDir,
    byteOffset: 0,
    mtimeMs,
    lineIndex: 0,
    items: [],
    toolIndexByCallId: new Map(),
    seenUserTexts: new Set(),
    seenReasoningKeys: new Set(),
    reasoningIndexById: new Map(),
    hasPrimarySessionMeta: false,
    isSubagent: false,
    isHeadlessExec: false,
    firstPromptWasInherited: false,
  };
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

  const replaceAt = (idx: number, item: TraceItem): void => {
    state.items[idx] = item;
    if (!touchedSet.has(idx)) {
      touched.push(item);
      touchedSet.add(idx);
    } else {
      const ti = touched.findIndex((t) => t.id === item.id);
      if (ti >= 0) touched[ti] = item;
    }
  };

  const emitThinking = (params: {
    lineIdx: number;
    reasonId?: string;
    text: string;
    opaqueReason?: string;
    timestamp?: string;
    timestampMs?: number;
  }) => {
    const { lineIdx, reasonId, text, opaqueReason, timestamp, timestampMs } =
      params;

    if (reasonId) {
      const existingIdx = state.reasoningIndexById.get(reasonId);
      if (existingIdx !== undefined) {
        const existing = state.items[existingIdx];
        // Upgrade opaque placeholder if plaintext arrives for the same reasoning ID
        if (existing?.opaqueReason && !opaqueReason && text) {
          const signals = detectSignals(text);
          const upgraded: TraceItem = {
            id: existing.id,
            kind: "thinking",
            text,
            charCount: text.length,
          };
          if (timestamp ?? existing.timestamp) {
            upgraded.timestamp = timestamp ?? existing.timestamp;
          }
          if (timestampMs ?? existing.timestampMs) {
            upgraded.timestampMs = timestampMs ?? existing.timestampMs;
          }
          if (state.model ?? existing.model) {
            upgraded.model = state.model ?? existing.model;
          }
          if (signals.length > 0) upgraded.signals = signals;
          replaceAt(existingIdx, upgraded);
        }
        return;
      }
    } else if (!opaqueReason && text) {
      const textKey = `${text.slice(0, 140)}::${timestamp ?? ""}`;
      if (state.seenReasoningKeys.has(textKey)) return;
      state.seenReasoningKeys.add(textKey);
    }

    const signals = opaqueReason ? [] : detectSignals(text);
    const item: TraceItem = {
      id: reasonId ? `cx-reason-${reasonId}` : `cx-${lineIdx}-reason`,
      kind: "thinking",
      text,
      charCount: opaqueReason ? 0 : text.length,
    };
    if (opaqueReason) item.opaqueReason = opaqueReason;
    if (timestamp) item.timestamp = timestamp;
    if (timestampMs !== undefined) item.timestampMs = timestampMs;
    if (state.model) item.model = state.model;
    if (signals.length > 0) item.signals = signals;

    const idx = pushNew(item);
    if (reasonId) {
      state.reasoningIndexById.set(reasonId, idx);
    }
    if (!opaqueReason && text) {
      state.seenReasoningKeys.add(`${text.slice(0, 140)}::${timestamp ?? ""}`);
    }
  };

  const emitUserPrompt = (params: {
    lineIdx: number;
    text: string;
    turnId: string;
    ordinal?: number;
    timestamp?: string;
    timestampMs?: number;
    fromThread?: string;
  }) => {
    const { lineIdx, text, turnId, ordinal, timestamp, timestampMs, fromThread } =
      params;
    if (!text) return;
    if (
      text.startsWith("# AGENTS.md") ||
      text.startsWith("<environment_context>")
    ) {
      return;
    }

    // Prompts from another thread start with the same envelope and are stored only once.
    if (!fromThread) {
      const head = text.slice(0, 120);
      const keyed = `${turnId}:${head}`;
      const loose = `:${head}`;
      if (state.seenUserTexts.has(keyed) || (turnId && state.seenUserTexts.has(loose))) {
        return;
      }
      state.seenUserTexts.add(keyed);
      if (!turnId) {
        state.seenUserTexts.add(loose);
      }
    }

    const isInheritedForkHistory = Boolean(
      state.isSubagent &&
        state.subagentHistoryStartOrdinal !== undefined &&
        typeof ordinal === "number" &&
        ordinal < state.subagentHistoryStartOrdinal,
    );
    const treatAsSubagentPrompt = state.isSubagent && !isInheritedForkHistory;

    const isFirst = !state.firstUserPrompt;
    if (isFirst) {
      state.firstUserPrompt = text;
      state.firstPromptWasInherited = isInheritedForkHistory;
    } else if (state.firstPromptWasInherited && !isInheritedForkHistory) {
      state.firstUserPrompt = text;
      state.firstPromptWasInherited = false;
    }

    const classified = classifyPromptOrigin({
      text,
      provider: "codex",
      isSubagent: treatAsSubagentPrompt,
      subagentLabel: treatAsSubagentPrompt
        ? state.agentName || state.agentNickname || state.agentRole
        : undefined,
      isFirstUserPrompt: isFirst,
      isHeadlessExec: state.isHeadlessExec && !isInheritedForkHistory,
      fromAgentHint: fromThread
        ? `thread:${fromThread.slice(0, 8)}`
        : treatAsSubagentPrompt
          ? "codex"
          : undefined,
      toAgentHint: state.agentName || state.agentPath || "codex",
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
    if (classified.subagentLabel) item.subagentLabel = classified.subagentLabel;
    if (classified.interAgent) item.interAgent = classified.interAgent;
    pushNew(item);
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
    const ordinal =
      typeof record.ordinal === "number" ? record.ordinal : undefined;
    if (timestamp && !state.startedAt) state.startedAt = timestamp;

    const payload =
      record.payload && typeof record.payload === "object"
        ? (record.payload as Record<string, unknown>)
        : record;

    if (topType === "session_meta") {
      if (!state.hasPrimarySessionMeta) {
        state.hasPrimarySessionMeta = true;
        const meta = extractCodexSessionMeta(payload);
        state.threadId = meta.threadId;
        state.isSubagent = meta.isSubagent;
        state.isHeadlessExec = meta.isHeadlessExec;
        state.parentThreadId = meta.parentThreadId;
        state.agentPath = meta.agentPath;
        state.agentNickname = meta.agentNickname;
        state.agentRole = meta.agentRole;
        state.agentName = meta.agentName;
        state.forkedFromId = meta.forkedFromId;
        state.subagentHistoryStartOrdinal = meta.subagentHistoryStartOrdinal;
        if (typeof payload.cwd === "string" && payload.cwd) {
          state.cwd = payload.cwd;
        }
        if (typeof payload.timestamp === "string" && payload.timestamp) {
          state.startedAt = payload.timestamp;
        }
        if (typeof payload.model === "string" && payload.model) {
          state.model = payload.model;
        }
      } else {
        // Forked parent session_meta on L1+: only fill missing cwd/model, never overwrite child identity
        if (typeof payload.cwd === "string" && payload.cwd && !state.cwd) {
          state.cwd = payload.cwd;
        }
        if (typeof payload.model === "string" && payload.model && !state.model) {
          state.model = payload.model;
        }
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
      } else if (evType === "user_message") {
        const text =
          typeof payload.message === "string"
            ? payload.message.trim()
            : extractTextContent(payload.content).trim();
        const turnId =
          typeof payload.turn_id === "string" ? payload.turn_id : "";
        emitUserPrompt({
          lineIdx,
          text,
          turnId,
          ordinal,
          timestamp,
          timestampMs,
        });
      } else if (evType === "agent_reasoning") {
        const text =
          typeof payload.text === "string" ? payload.text.trim() : "";
        if (text) {
          emitThinking({
            lineIdx,
            text,
            timestamp,
            timestampMs,
          });
        }
      } else if (evType === "item_completed") {
        const itemObj = payload.item as Record<string, unknown> | undefined;
        if (itemObj && itemObj.type === "UserMessage") {
          const text = extractTextContent(itemObj.content).trim();
          const turnId =
            typeof payload.turn_id === "string" ? payload.turn_id : "";
          emitUserPrompt({
            lineIdx,
            text,
            turnId,
            ordinal,
            timestamp,
            timestampMs,
          });
        } else if (itemObj && itemObj.type === "Reasoning") {
          const text = extractReasoningText(itemObj);
          const reasonId =
            typeof itemObj.id === "string" && itemObj.id
              ? itemObj.id
              : undefined;
          if (text) {
            emitThinking({
              lineIdx,
              reasonId,
              text,
              timestamp,
              timestampMs,
            });
          }
        }
      }
      continue;
    }

    const pType = typeof payload.type === "string" ? payload.type : topType;

    if (pType === "reasoning") {
      const text = extractReasoningText(payload);
      const hasEncrypted =
        typeof payload.encrypted_content === "string" &&
        payload.encrypted_content.trim().length > 0;
      const reasonId =
        typeof payload.id === "string" && payload.id ? payload.id : undefined;

      if (text) {
        emitThinking({
          lineIdx,
          reasonId,
          text,
          timestamp,
          timestampMs,
        });
      } else if (hasEncrypted) {
        const opaqueReason =
          "Encrypted reasoning block (summary withheld by OpenAI API)";
        emitThinking({
          lineIdx,
          reasonId,
          text: opaqueReason,
          opaqueReason,
          timestamp,
          timestampMs,
        });
      }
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

        const turnId = typeof meta?.turn_id === "string" ? meta.turn_id : "";
        emitUserPrompt({
          lineIdx,
          text,
          turnId,
          ordinal,
          timestamp,
          timestampMs,
        });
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
        replaceAt(existingIdx, item);
      } else {
        const idx = pushNew(item);
        state.toolIndexByCallId.set(callId, idx);
      }
      continue;
    }

    if (pType === "function_call_output" || pType === "custom_tool_call_output") {
      const callId =
        typeof payload.call_id === "string" ? payload.call_id : "";
      if (!callId) {
        // No tool call made this record. The Codex app put the text into the thread:
        // a prompt from another thread, or context such as the current goal.
        const text = extractTextContent(payload.output).trim();
        const fromThread = SOURCE_THREAD_RE.exec(text)?.[1];
        if (fromThread) {
          emitUserPrompt({
            lineIdx,
            text,
            turnId: "",
            ordinal,
            timestamp,
            timestampMs,
            fromThread,
          });
        } else if (text) {
          const item: TraceItem = {
            id: `cx-${lineIdx}-context`,
            kind: "system",
            text,
            charCount: text.length,
            origin: "system",
          };
          if (timestamp) item.timestamp = timestamp;
          if (timestampMs !== undefined) item.timestampMs = timestampMs;
          pushNew(item);
        }
        continue;
      }
      const idx = state.toolIndexByCallId.get(callId);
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
          replaceAt(idx, updatedItem);
        }
      }
      continue;
    }

    if (pType === "agent_message") {
      const rawText = extractTextContent(payload.content).trim();
      const hasEncrypted = hasEncryptedContentBlock(payload.content);
      const encryptedNotice =
        "[Encrypted inter-agent payload withheld by OpenAI API]";
      const text = rawText
        ? hasEncrypted
          ? `${rawText}\n${encryptedNotice}`
          : rawText
        : hasEncrypted
          ? encryptedNotice
          : "";
      if (!text) continue;
      const author =
        typeof payload.author === "string" ? payload.author : undefined;
      const recipient =
        typeof payload.recipient === "string"
          ? payload.recipient
          : state.agentName || state.agentPath || "codex";
      const subLabel =
        state.agentName ||
        state.agentNickname ||
        (recipient !== "codex" ? recipient : undefined);
      const item: TraceItem = {
        id: `cx-${lineIdx}-agent`,
        kind: "system",
        text,
        charCount: text.length,
        origin: "subagent",
        ...(subLabel ? { subagentLabel: subLabel } : {}),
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

function summarizeCodexSubagents(
  parentFilePath: string,
  codexDir: string,
  parentId: string,
  index: CodexIndex,
): SessionSummary[] {
  const childFiles = index.childFilesByParentFile.get(parentFilePath) ?? [];
  const subs: SessionSummary[] = [];
  for (const childFile of childFiles) {
    const sub = summarizeCodexFile(childFile, codexDir, parentId);
    if (sub) subs.push(sub);
  }
  subs.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return subs;
}

function buildCodexSummary(
  state: CodexParseState,
  opts?: {
    parentSessionId?: string;
    subagents?: SessionSummary[];
  },
): SessionSummary {
  const id = encodeSessionId("codex", state.filePath, state.rootDir);
  const project = deriveProjectName(state.cwd || "codex");
  const base = path.basename(state.filePath, ".jsonl");
  const fallbackTitle = state.agentName
    ? state.agentName
    : `Codex ${base.slice(-12)}`;
  const rawPromptTitle = state.firstUserPrompt
    ? state.firstUserPrompt
        .replace(
          /^[\s\S]*?^##\s*My request(?: for Codex)?:\s*\n?/im,
          "",
        )
        .replace(SOURCE_THREAD_RE, "")
        .trim() || state.firstUserPrompt
    : undefined;
  const rawTitle =
    state.isSubagent && state.firstPromptWasInherited && state.agentName
      ? state.agentName
      : rawPromptTitle || fallbackTitle;
  const title = cleanTitle(rawTitle, fallbackTitle);

  const subagents = opts?.subagents ?? [];
  const activeSubs = subagents.filter(
    (s) => s.agentState === "working" || s.isActive,
  );
  const isActive = isActiveFromMtime(state.mtimeMs);
  const agentState: SessionSummary["agentState"] = state.isSubagent
    ? Date.now() - state.mtimeMs <= SUBAGENT_WORKING_WINDOW_MS
      ? "working"
      : "idle"
    : undefined;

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
    isActive,
    items: state.items,
    subagentCount: subagents.length,
    parentSessionId: opts?.parentSessionId,
    agentName: state.agentName,
    agentState,
    ...(subagents.length > 0
      ? {
          activeSubagentCount: activeSubs.length,
          activeSubagentNames: activeSubs.map((s) => s.agentName || s.title),
        }
      : {}),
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
    state = createEmptyCodexState(filePath, codexDir, st.mtimeMs);
  }

  if (state.byteOffset < st.size) {
    const chunk = readCompleteLinesFromOffset(filePath, state.byteOffset);
    if (chunk.reset) {
      state = createEmptyCodexState(filePath, codexDir, chunk.mtimeMs);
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
  parentSessionIdOverride?: string,
): SessionSummary | null {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;

  const index = getCodexIndex(codexDir);
  const parentFile = index.parentFileByChildFile.get(filePath);
  const parentSessionId =
    parentSessionIdOverride ??
    (parentFile ? encodeSessionId("codex", parentFile, codexDir) : undefined);

  const childFiles = index.childFilesByParentFile.get(filePath) ?? [];
  const childSig = childFiles
    .map((cf) => {
      const cst = safeStat(cf);
      return cst ? `${cf}:${cst.mtimeMs}:${cst.size}` : cf;
    })
    .join("|");

  const cached = SUMMARY_CACHE.get(filePath);
  if (
    cached &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size &&
    cached.childSig === childSig
  ) {
    return {
      ...cached.summary,
      isActive: isActiveFromMtime(st.mtimeMs),
      ...(parentSessionId ? { parentSessionId } : {}),
    };
  }

  const state = ensureCodexState(filePath, codexDir, st);
  const id = encodeSessionId("codex", filePath, codexDir);
  const subagents =
    !parentSessionId && childFiles.length > 0
      ? summarizeCodexSubagents(filePath, codexDir, id, index)
      : [];
  const summary = buildCodexSummary(state, { parentSessionId, subagents });
  SUMMARY_CACHE.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    childSig,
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
  subagents: SessionSummary[];
  byteOffset: number;
} | null {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;

  const index = getCodexIndex(codexDir, true);
  const parentFile = index.parentFileByChildFile.get(filePath);
  const parentSessionId = parentFile
    ? encodeSessionId("codex", parentFile, codexDir)
    : undefined;

  const state = ensureCodexState(filePath, codexDir, st);
  const id = encodeSessionId("codex", filePath, codexDir);
  const subagents = !parentSessionId
    ? summarizeCodexSubagents(filePath, codexDir, id, index)
    : [];
  const summary = buildCodexSummary(state, { parentSessionId, subagents });
  normalizeItemTimestamps(state.items, state.startedAt, summary.updatedAt);

  const childFiles = index.childFilesByParentFile.get(filePath) ?? [];
  const childSig = childFiles
    .map((cf) => {
      const cst = safeStat(cf);
      return cst ? `${cf}:${cst.mtimeMs}:${cst.size}` : cf;
    })
    .join("|");
  SUMMARY_CACHE.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    childSig,
    summary,
  });

  return {
    summary,
    items: state.items.map(cloneTraceItem),
    subagents,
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
  subagents: SessionSummary[];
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
    state = createEmptyCodexState(filePath, codexDir, st.mtimeMs);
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
  const index = getCodexIndex(codexDir);
  const parentFile = index.parentFileByChildFile.get(filePath);
  const parentSessionId = parentFile
    ? encodeSessionId("codex", parentFile, codexDir)
    : undefined;
  const id = encodeSessionId("codex", filePath, codexDir);
  const subagents = !parentSessionId
    ? summarizeCodexSubagents(filePath, codexDir, id, index)
    : [];
  const summary = buildCodexSummary(state, { parentSessionId, subagents });
  normalizeItemTimestamps(state.items, state.startedAt, summary.updatedAt);

  const childFiles = index.childFilesByParentFile.get(filePath) ?? [];
  const childSig = childFiles
    .map((cf) => {
      const cst = safeStat(cf);
      return cst ? `${cf}:${cst.mtimeMs}:${cst.size}` : cf;
    })
    .join("|");
  SUMMARY_CACHE.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    childSig,
    summary,
  });

  return {
    items: deltaItems.map(cloneTraceItem),
    summary,
    subagents,
    byteOffset: state.byteOffset,
  };
}
