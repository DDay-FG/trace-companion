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

export type ClaudeDiscoveredFile = {
  filePath: string;
  projectSlug: string;
  mtimeMs: number;
  size: number;
  isSubagent: boolean;
  parentFilePath?: string;
};

type ClaudeParseState = {
  filePath: string;
  rootDir: string;
  byteOffset: number;
  mtimeMs: number;
  lineIndex: number;
  items: TraceItem[];
  toolIndexByUseId: Map<string, number>;
  model?: string;
  cwd?: string;
  startedAt?: string;
  customTitle?: string;
  agentName?: string;
  firstUserPrompt?: string;
  firstPromptWasCommand?: boolean;
  lastPrompt?: string;
};

const SUMMARY_CACHE = new Map<
  string,
  { mtimeMs: number; size: number; subagentCount: number; summary: SessionSummary }
>();

const STATE_CACHE = new Map<string, ClaudeParseState>();
const MAX_STATE_CACHE = 24;

function putStateCache(key: string, state: ClaudeParseState): void {
  if (STATE_CACHE.has(key)) STATE_CACHE.delete(key);
  STATE_CACHE.set(key, state);
  if (STATE_CACHE.size > MAX_STATE_CACHE) {
    const oldest = STATE_CACHE.keys().next().value;
    if (oldest !== undefined) STATE_CACHE.delete(oldest);
  }
}

export function discoverClaudeFiles(
  claudeDir: string,
  includeSubagents = false,
): ClaudeDiscoveredFile[] {
  const results: ClaudeDiscoveredFile[] = [];
  const projectDirs = safeReaddir(claudeDir);
  for (const projEntry of projectDirs) {
    if (!projEntry.isDirectory()) continue;
    const projSlug = projEntry.name;
    const projPath = path.join(claudeDir, projSlug);
    const entries = safeReaddir(projPath);
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const filePath = path.join(projPath, entry.name);
        const st = safeStat(filePath);
        if (!st || !st.isFile()) continue;
        results.push({
          filePath,
          projectSlug: projSlug,
          mtimeMs: st.mtimeMs,
          size: st.size,
          isSubagent: false,
        });

        if (includeSubagents) {
          const stem = entry.name.slice(0, -".jsonl".length);
          const subDir = path.join(projPath, stem, "subagents");
          const subEntries = safeReaddir(subDir);
          for (const subEntry of subEntries) {
            if (!subEntry.isFile() || !subEntry.name.endsWith(".jsonl")) {
              continue;
            }
            const subPath = path.join(subDir, subEntry.name);
            const subSt = safeStat(subPath);
            if (!subSt || !subSt.isFile()) continue;
            results.push({
              filePath: subPath,
              projectSlug: projSlug,
              mtimeMs: subSt.mtimeMs,
              size: subSt.size,
              isSubagent: true,
              parentFilePath: filePath,
            });
          }
        }
      }
    }
  }
  return results;
}

export function getClaudeSubagentPaths(sessionFilePath: string): string[] {
  if (!sessionFilePath.endsWith(".jsonl")) return [];
  const parentDir = path.dirname(sessionFilePath);
  if (path.basename(parentDir) === "subagents") return [];
  const stem = path.basename(sessionFilePath, ".jsonl");
  const subDir = path.join(parentDir, stem, "subagents");
  const entries = safeReaddir(subDir);
  const paths: { path: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const full = path.join(subDir, entry.name);
    const st = safeStat(full);
    if (st && st.isFile()) {
      paths.push({ path: full, mtimeMs: st.mtimeMs });
    }
  }
  paths.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return paths.map((p) => p.path);
}

export function getClaudeParentPath(
  sessionFilePath: string,
  claudeDir: string,
): string | undefined {
  const dir = path.dirname(sessionFilePath);
  if (path.basename(dir) !== "subagents") return undefined;
  const sessionFolder = path.dirname(dir);
  const sessionStem = path.basename(sessionFolder);
  const projDir = path.dirname(sessionFolder);
  const candidate = path.join(projDir, `${sessionStem}.jsonl`);
  if (!candidate.startsWith(path.resolve(claudeDir) + path.sep)) {
    return undefined;
  }
  return fs.existsSync(candidate) ? candidate : undefined;
}

function getProjectSlugForFile(filePath: string, claudeDir: string): string {
  const rel = path.relative(claudeDir, filePath);
  const first = rel.split(path.sep)[0];
  return first || "workspace";
}

function isSubagentFile(filePath: string): boolean {
  return path.basename(path.dirname(filePath)) === "subagents";
}

function extractSubagentLabel(filePath: string): string | undefined {
  if (!isSubagentFile(filePath)) return undefined;
  return path.basename(filePath, ".jsonl");
}

const SYSTEM_REMINDER_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/gi;
const INTER_AGENT_REMINDER_RE =
  /\b(?:SubagentHandback|SendMessage|teammate|subagent|coordinator|swarm)\b|Other agents active in this session|do not show|don't show|not visible to (?:the )?user|hidden from (?:the )?(?:user|human)/i;

function extractInterAgentReminders(text: string): string[] {
  const found: string[] = [];
  SYSTEM_REMINDER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SYSTEM_REMINDER_RE.exec(text)) !== null) {
    const inner = (match[1] ?? "").trim();
    if (inner && INTER_AGENT_REMINDER_RE.test(inner)) {
      found.push(inner);
    }
  }
  SYSTEM_REMINDER_RE.lastIndex = 0;
  return found;
}

function stripSystemReminders(text: string): string {
  return text.replace(SYSTEM_REMINDER_RE, "").trim();
}

function unwrapAgentMessage(text: string): string {
  const m = /^<(teammate|agent)-message\b[^>]*>([\s\S]*?)<\/\1-message>$/i.exec(
    text.trim(),
  );
  if (m && m[2]?.trim()) return m[2].trim();
  return text;
}

const LOCAL_COMMAND_OUT_RE =
  /^\s*<local-command-(stdout|stderr|caveat)>([\s\S]*?)<\/local-command-\1>\s*$/i;
const COMMAND_NAME_XML_RE =
  /<command-name>\s*([\s\S]*?)\s*<\/command-name>/i;
const COMMAND_ARGS_XML_RE =
  /<command-args>\s*([\s\S]*?)\s*<\/command-args>/i;

function normalizeClaudeCommandEnvelope(text: string): {
  text: string;
  isLocalOutput: boolean;
  isSlashCommand: boolean;
} {
  const localMatch = LOCAL_COMMAND_OUT_RE.exec(text);
  if (localMatch) {
    const inner = (localMatch[2] ?? "").trim();
    return {
      text: inner || text.trim(),
      isLocalOutput: true,
      isSlashCommand: false,
    };
  }
  const cmdMatch = COMMAND_NAME_XML_RE.exec(text);
  if (cmdMatch) {
    const name = (cmdMatch[1] ?? "").trim();
    const args = (COMMAND_ARGS_XML_RE.exec(text)?.[1] ?? "").trim();
    const formatted = args ? `${name} ${args}` : name;
    return {
      text: formatted || text.trim(),
      isLocalOutput: false,
      isSlashCommand: true,
    };
  }
  return { text, isLocalOutput: false, isSlashCommand: false };
}

function inferCwdFromClaudeSlug(slug: string): string | undefined {
  const mActive = /^-(Users|home)-([^-]+)-projects-active-(.+)$/.exec(slug);
  if (mActive) {
    return `/${mActive[1]}/${mActive[2]}/projects/active/${mActive[3]}`;
  }
  const mWorktrees = /^-(Users|home)-([^-]+)-projects-worktrees-(.+)$/.exec(slug);
  if (mWorktrees) {
    return `/${mWorktrees[1]}/${mWorktrees[2]}/projects/worktrees/${mWorktrees[3]}`;
  }
  const mProjects = /^-(Users|home)-([^-]+)-projects-(.+)$/.exec(slug);
  if (mProjects) {
    return `/${mProjects[1]}/${mProjects[2]}/projects/${mProjects[3]}`;
  }
  const mHome = /^-(Users|home)-([^-]+)$/.exec(slug);
  if (mHome) {
    return `/${mHome[1]}/${mHome[2]}`;
  }
  return undefined;
}

function isRelevantClaudeLine(line: string, needCwd: boolean): boolean {
  const head = line.slice(0, 180);
  if (
    head.includes('"api-request-shape"') ||
    head.includes('"api-request-blob"') ||
    head.includes('"data-flow-records"') ||
    head.includes('"file-history-snapshot"') ||
    head.includes('"api-request"') ||
    head.includes('"queue-operation"')
  ) {
    return false;
  }
  if (head.includes('"attachment"')) {
    return (
      line.slice(0, 400).includes('"queued_command"') ||
      (needCwd && line.includes('"cwd"'))
    );
  }
  const tail = line.length > 360 ? line.slice(-220) : "";
  const probe = tail ? `${head} ${tail}` : line;
  return (
    probe.includes('"assistant"') ||
    probe.includes('"user"') ||
    probe.includes('"custom-title"') ||
    probe.includes('"agent-name"') ||
    probe.includes('"last-prompt"') ||
    line.includes('"type":"assistant"') ||
    line.includes('"type": "assistant"') ||
    line.includes('"type":"user"') ||
    line.includes('"type": "user"')
  );
}

function applyClaudeLines(
  state: ClaudeParseState,
  lines: string[],
): TraceItem[] {
  const touched: TraceItem[] = [];
  const touchedSet = new Set<number>();
  const subagentId = extractSubagentLabel(state.filePath);

  const pushNew = (item: TraceItem): number => {
    const idx = state.items.length;
    state.items.push(item);
    touched.push(item);
    touchedSet.add(idx);
    return idx;
  };

  for (const line of lines) {
    const lineIdx = state.lineIndex++;
    if (!isRelevantClaudeLine(line, !state.cwd)) continue;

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
    if (typeof record.cwd === "string" && record.cwd.trim()) {
      const candidateCwd = record.cwd.trim();
      // Prefer non-scratch workspace cwd when available
      if (!state.cwd || !candidateCwd.includes("scratch-workspaces")) {
        state.cwd = candidateCwd;
      }
    }
    const timestamp =
      typeof record.timestamp === "string" ? record.timestamp : undefined;
    const timestampMs = parseTimestampMs(timestamp);
    if (timestamp && !state.startedAt) {
      state.startedAt = timestamp;
    }

    if (type === "custom-title" && typeof record.customTitle === "string") {
      state.customTitle = record.customTitle;
      continue;
    }
    if (type === "agent-name" && typeof record.agentName === "string") {
      state.agentName = record.agentName;
      continue;
    }
    if (type === "last-prompt" && typeof record.lastPrompt === "string") {
      state.lastPrompt = record.lastPrompt;
      continue;
    }

    if (type === "assistant") {
      const msg = record.message as Record<string, unknown> | undefined;
      if (!msg || typeof msg !== "object") continue;
      const model =
        typeof msg.model === "string"
          ? msg.model
          : typeof record.requestedModel === "string"
            ? record.requestedModel
            : undefined;
      if (model) state.model = model;

      const content = msg.content;
      if (!Array.isArray(content)) continue;

      for (let bi = 0; bi < content.length; bi++) {
        const rawBlock = content[bi];
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as Record<string, unknown>;
        const bType = typeof block.type === "string" ? block.type : "";

        if (bType === "thinking" || bType === "redacted_thinking") {
          const thinkingText =
            typeof block.thinking === "string"
              ? block.thinking
              : typeof block.text === "string"
                ? block.text
                : "";
          const hasOpaqueData =
            bType === "redacted_thinking" ||
            (typeof block.signature === "string" && block.signature.length > 0) ||
            (typeof block.data === "string" && block.data.length > 0);
          if (!thinkingText.trim() && !hasOpaqueData) continue;
          const isOpaque = !thinkingText.trim();
          const finalText = isOpaque
            ? "Redacted thinking block (content withheld by Anthropic API)"
            : thinkingText;
          const signals = isOpaque ? [] : detectSignals(thinkingText);
          const item: TraceItem = {
            id: `cl-${lineIdx}-${bi}-think`,
            kind: "thinking",
            text: finalText,
            charCount: isOpaque ? 0 : thinkingText.length,
          };
          if (isOpaque) {
            item.opaqueReason = "Redacted thinking block (content withheld by Anthropic API)";
          }
          if (timestamp) item.timestamp = timestamp;
          if (timestampMs !== undefined) item.timestampMs = timestampMs;
          if (model) item.model = model;
          if (subagentId) item.subagentId = subagentId;
          if (signals.length > 0) item.signals = signals;
          pushNew(item);
        } else if (bType === "text") {
          const text = typeof block.text === "string" ? block.text : "";
          if (!text.trim()) continue;
          const item: TraceItem = {
            id: `cl-${lineIdx}-${bi}-asst`,
            kind: "assistant",
            text,
            charCount: text.length,
          };
          if (timestamp) item.timestamp = timestamp;
          if (timestampMs !== undefined) item.timestampMs = timestampMs;
          if (model) item.model = model;
          if (subagentId) item.subagentId = subagentId;
          pushNew(item);
        } else if (bType === "tool_use") {
          const useId =
            typeof block.id === "string" && block.id
              ? block.id
              : `cl-${lineIdx}-${bi}`;
          const toolName =
            typeof block.name === "string" ? block.name : "tool";
          const summary = summarizeToolCall(toolName, block.input);
          const interAgent = classifyToolInterAgent(toolName, block.input, "claude");
          const tool: ToolEvent = {
            id: useId,
            name: toolName,
            summary,
            inputPreview: formatInputPreview(block.input),
            outputPreview: "",
            outputLines: 0,
            isError: false,
          };
          if (timestamp) tool.timestamp = timestamp;

          const item: TraceItem = {
            id: `tool:${useId}`,
            kind: "tool",
            text: summary,
            charCount: summary.length,
            tool,
          };
          if (timestamp) item.timestamp = timestamp;
          if (timestampMs !== undefined) item.timestampMs = timestampMs;
          if (model) item.model = model;
          if (subagentId) item.subagentId = subagentId;
          if (interAgent) item.interAgent = interAgent;

          const existingIdx = state.toolIndexByUseId.get(useId);
          if (existingIdx !== undefined) {
            state.items[existingIdx] = item;
            if (!touchedSet.has(existingIdx)) {
              touched.push(item);
              touchedSet.add(existingIdx);
            }
          } else {
            const idx = pushNew(item);
            state.toolIndexByUseId.set(useId, idx);
          }
        }
      }
      continue;
    }

    // A prompt that arrives while the agent works is stored as a "queued_command"
    // attachment, and no "user" record repeats it.
    const attachment = record.attachment as Record<string, unknown> | undefined;
    const queued =
      type === "attachment" && attachment?.type === "queued_command"
        ? attachment
        : undefined;
    if (type === "user" || queued) {
      const msg = record.message as Record<string, unknown> | undefined;
      if (!queued && (!msg || typeof msg !== "object")) continue;
      const content = queued ? queued.prompt : msg!.content;
      const isMeta = record.isMeta === true || queued?.isMeta === true;
      const isSidechain = record.isSidechain === true;
      const effectiveSubagentId =
        subagentId ||
        (typeof record.agentId === "string" && record.agentId.trim()
          ? record.agentId.trim()
          : undefined);
      const rawOrigin = queued ? queued.origin : record.origin;
      const originObj =
        rawOrigin && typeof rawOrigin === "object"
          ? (rawOrigin as Record<string, unknown>)
          : undefined;
      const originKindHint =
        typeof originObj?.kind === "string" ? originObj.kind : undefined;
      const isFromAgent =
        originKindHint === "peer" || originKindHint === "coordinator";
      const isSub = Boolean(effectiveSubagentId) || isSidechain;

      const emitUserText = (
        rawPiece: string,
        suffix: string,
        metaFlag: boolean,
      ) => {
        const interAgentReminders = extractInterAgentReminders(rawPiece);
        for (let ri = 0; ri < interAgentReminders.length; ri++) {
          const remText = interAgentReminders[ri]!;
          const classifiedRem = classifyPromptOrigin({
            text: remText,
            rawText: `<system-reminder>${remText}</system-reminder>`,
            provider: "claude",
            isSubagent: isSub,
            subagentLabel: effectiveSubagentId,
            isFirstUserPrompt: false,
            toAgentHint: effectiveSubagentId,
            originKindHint,
            isSystemMeta: true,
          });
          const remItem: TraceItem = {
            id: `cl-${lineIdx}-${suffix}-rem${ri}`,
            kind: "user",
            text: remText,
            charCount: remText.length,
            origin: classifiedRem.origin,
          };
          if (timestamp) remItem.timestamp = timestamp;
          if (timestampMs !== undefined) remItem.timestampMs = timestampMs;
          if (effectiveSubagentId) remItem.subagentId = effectiveSubagentId;
          if (classifiedRem.subagentLabel) remItem.subagentLabel = classifiedRem.subagentLabel;
          if (classifiedRem.interAgent) remItem.interAgent = classifiedRem.interAgent;
          pushNew(remItem);
        }

        const stripped = stripSystemReminders(rawPiece);
        if (!stripped) return;
        // Skip noisy non-orchestration isMeta payloads (e.g. image dimension hints)
        if (metaFlag && !isFromAgent && !INTER_AGENT_REMINDER_RE.test(stripped)) {
          return;
        }
        const cmdNorm = normalizeClaudeCommandEnvelope(
          unwrapAgentMessage(stripped),
        );
        const displayText = cmdNorm.text;
        if (!displayText) return;
        const isFirst = !state.firstUserPrompt;
        const classified = classifyPromptOrigin({
          text: displayText,
          rawText: rawPiece,
          provider: "claude",
          isSubagent: isSub,
          subagentLabel: effectiveSubagentId,
          isFirstUserPrompt: isFirst,
          toAgentHint: effectiveSubagentId,
          originKindHint,
          isSystemMeta: metaFlag || cmdNorm.isLocalOutput,
        });
        if (classified.origin !== "system") {
          if (isFirst) {
            state.firstUserPrompt = displayText;
            state.firstPromptWasCommand = cmdNorm.isSlashCommand;
          } else if (
            state.firstPromptWasCommand &&
            !cmdNorm.isSlashCommand &&
            (isSub || classified.origin === "human")
          ) {
            state.firstUserPrompt = displayText;
            state.firstPromptWasCommand = false;
          }
        }
        const item: TraceItem = {
          id: `cl-${lineIdx}-${suffix}`,
          kind: "user",
          text: displayText,
          charCount: displayText.length,
          origin: classified.origin,
        };
        if (timestamp) item.timestamp = timestamp;
        if (timestampMs !== undefined) item.timestampMs = timestampMs;
        if (effectiveSubagentId) item.subagentId = effectiveSubagentId;
        if (classified.subagentLabel) item.subagentLabel = classified.subagentLabel;
        if (classified.interAgent) item.interAgent = classified.interAgent;
        pushNew(item);
      };

      if (Array.isArray(content)) {
        const rawUserTextParts: string[] = [];
        for (const rawBlock of content) {
          if (typeof rawBlock === "string") {
            if (rawBlock.trim()) rawUserTextParts.push(rawBlock);
            continue;
          }
          if (!rawBlock || typeof rawBlock !== "object") continue;
          const block = rawBlock as Record<string, unknown>;
          if (block.type === "tool_result") {
            const useId =
              typeof block.tool_use_id === "string" ? block.tool_use_id : "";
            const idx = useId ? state.toolIndexByUseId.get(useId) : undefined;
            if (idx !== undefined) {
              const targetItem = state.items[idx];
              if (targetItem?.tool) {
                const rawOut = extractTextContent(block.content);
                const preview = truncatePreview(rawOut);
                const linesCount = countLines(rawOut);
                const isError = block.is_error === true;
                const dur = computeDurationMs(
                  targetItem.tool.timestamp,
                  timestamp,
                );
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
          } else if (block.type === "text" && typeof block.text === "string") {
            if (block.text.trim()) rawUserTextParts.push(block.text);
          }
        }

        const joinedRaw = rawUserTextParts.join("\n").trim();
        if (joinedRaw) {
          emitUserText(joinedRaw, "user", isMeta);
        }
      } else if (typeof content === "string") {
        if (content.trim()) {
          emitUserText(content, "user", isMeta);
        }
      }
    }
  }

  return touched;
}

function getClaudeSubagentActivity(subagentPaths: string[]): {
  activeSubagentCount: number;
  activeSubagentNames: string[];
  maxMtimeMs: number;
} {
  const now = Date.now();
  const activeNames: string[] = [];
  let maxMtimeMs = 0;
  for (const subPath of subagentPaths) {
    const st = safeStat(subPath);
    if (!st || !st.isFile()) continue;
    if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
    if (now - st.mtimeMs <= SUBAGENT_WORKING_WINDOW_MS) {
      activeNames.push(path.basename(subPath, ".jsonl"));
    }
  }
  activeNames.sort((a, b) => a.localeCompare(b));
  return {
    activeSubagentCount: activeNames.length,
    activeSubagentNames: activeNames,
    maxMtimeMs,
  };
}

function buildClaudeSummary(
  state: ClaudeParseState,
  subagentPaths: string[],
  parentSessionId?: string,
): SessionSummary {
  const id = encodeSessionId("claude", state.filePath, state.rootDir);
  const projSlug = getProjectSlugForFile(state.filePath, state.rootDir);
  const project = deriveProjectName(projSlug);
  const stem = path.basename(state.filePath, ".jsonl");
  const isSub = isSubagentFile(state.filePath);
  const fallbackTitle = isSub
    ? `Subagent ${stem}`
    : `Claude ${stem.slice(0, 8)}`;
  const rawTitle =
    state.customTitle ||
    state.agentName ||
    state.firstUserPrompt ||
    state.lastPrompt ||
    fallbackTitle;
  const title = cleanTitle(rawTitle, fallbackTitle);

  const slugCwd = inferCwdFromClaudeSlug(projSlug);
  const cwd =
    state.cwd && !state.cwd.includes("scratch-workspaces")
      ? state.cwd
      : slugCwd || state.cwd;

  const subActivity = getClaudeSubagentActivity(subagentPaths);
  const effectiveMtimeMs = Math.max(state.mtimeMs, subActivity.maxMtimeMs);
  const subAgentState: SessionSummary["agentState"] = isSub
    ? Date.now() - state.mtimeMs <= SUBAGENT_WORKING_WINDOW_MS
      ? "working"
      : "idle"
    : undefined;
  const isActive = isSub
    ? subAgentState === "working"
    : isActiveFromMtime(state.mtimeMs) || subActivity.activeSubagentCount > 0;

  return buildSummaryFromItems({
    id,
    provider: "claude",
    title,
    project,
    cwd,
    filePath: state.filePath,
    model: state.model,
    updatedAt: new Date(effectiveMtimeMs).toISOString(),
    startedAt: state.startedAt,
    isActive,
    items: state.items,
    subagentCount: subagentPaths.length,
    parentSessionId,
    ...(isSub ? { agentName: stem, agentState: subAgentState } : {}),
    ...(subActivity.activeSubagentCount > 0
      ? {
          activeSubagentCount: subActivity.activeSubagentCount,
          activeSubagentNames: subActivity.activeSubagentNames,
        }
      : {}),
  });
}

function ensureClaudeState(
  filePath: string,
  claudeDir: string,
  st: fs.Stats,
): ClaudeParseState {
  const cacheKey = `${claudeDir}::${filePath}`;
  let state = STATE_CACHE.get(cacheKey);
  if (!state || state.byteOffset > st.size) {
    state = {
      filePath,
      rootDir: claudeDir,
      byteOffset: 0,
      mtimeMs: st.mtimeMs,
      lineIndex: 0,
      items: [],
      toolIndexByUseId: new Map(),
    };
  }

  if (state.byteOffset < st.size) {
    const chunk = readCompleteLinesFromOffset(filePath, state.byteOffset);
    if (chunk.reset) {
      state.items = [];
      state.toolIndexByUseId.clear();
      state.lineIndex = 0;
    }
    applyClaudeLines(state, chunk.lines);
    state.byteOffset = chunk.nextByteOffset;
    state.mtimeMs = chunk.mtimeMs;
  } else {
    state.mtimeMs = st.mtimeMs;
  }

  putStateCache(cacheKey, state);
  return state;
}

export function summarizeClaudeFile(
  filePath: string,
  claudeDir: string,
  parentSessionId?: string,
): SessionSummary | null {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;
  const subagentPaths = getClaudeSubagentPaths(filePath);
  const subagentCount = subagentPaths.length;
  const subActivity = getClaudeSubagentActivity(subagentPaths);
  const isSub = isSubagentFile(filePath);

  const cached = SUMMARY_CACHE.get(filePath);
  if (
    cached &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size &&
    cached.subagentCount === subagentCount
  ) {
    const effectiveMtimeMs = Math.max(st.mtimeMs, subActivity.maxMtimeMs);
    const subAgentState: SessionSummary["agentState"] = isSub
      ? Date.now() - st.mtimeMs <= SUBAGENT_WORKING_WINDOW_MS
        ? "working"
        : "idle"
      : undefined;
    const isActive = isSub
      ? subAgentState === "working"
      : isActiveFromMtime(st.mtimeMs) || subActivity.activeSubagentCount > 0;
    const out: SessionSummary = {
      ...cached.summary,
      updatedAt: new Date(effectiveMtimeMs).toISOString(),
      isActive,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(isSub ? { agentState: subAgentState } : {}),
    };
    if (subActivity.activeSubagentCount > 0) {
      out.activeSubagentCount = subActivity.activeSubagentCount;
      out.activeSubagentNames = subActivity.activeSubagentNames;
    } else {
      delete out.activeSubagentCount;
      delete out.activeSubagentNames;
    }
    return out;
  }

  const resolvedParentPath =
    parentSessionId === undefined
      ? getClaudeParentPath(filePath, claudeDir)
      : undefined;
  const effectiveParentId =
    parentSessionId ??
    (resolvedParentPath
      ? encodeSessionId("claude", resolvedParentPath, claudeDir)
      : undefined);

  const state = ensureClaudeState(filePath, claudeDir, st);
  const summary = buildClaudeSummary(state, subagentPaths, effectiveParentId);
  SUMMARY_CACHE.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    subagentCount,
    summary,
  });
  return summary;
}

export function parseClaudeFile(
  filePath: string,
  claudeDir: string,
  parentSessionId?: string,
): {
  summary: SessionSummary;
  items: TraceItem[];
  byteOffset: number;
  subagents: SessionSummary[];
} | null {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;

  const resolvedParentPath =
    parentSessionId === undefined
      ? getClaudeParentPath(filePath, claudeDir)
      : undefined;
  const effectiveParentId =
    parentSessionId ??
    (resolvedParentPath
      ? encodeSessionId("claude", resolvedParentPath, claudeDir)
      : undefined);

  const state = ensureClaudeState(filePath, claudeDir, st);

  const selfId = encodeSessionId("claude", filePath, claudeDir);
  const subagentPaths = getClaudeSubagentPaths(filePath);
  const subagents: SessionSummary[] = [];
  for (const subPath of subagentPaths) {
    const subSummary = summarizeClaudeFile(subPath, claudeDir, selfId);
    if (subSummary) subagents.push(subSummary);
  }

  const summary = buildClaudeSummary(state, subagentPaths, effectiveParentId);
  normalizeItemTimestamps(state.items, state.startedAt, summary.updatedAt);
  SUMMARY_CACHE.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    subagentCount: subagents.length,
    summary,
  });

  return {
    summary,
    items: state.items.map(cloneTraceItem),
    byteOffset: state.byteOffset,
    subagents,
  };
}

export function readClaudeIncremental(
  filePath: string,
  claudeDir: string,
  fromByteOffset: number,
): {
  items: TraceItem[];
  summary: SessionSummary;
  byteOffset: number;
  subagents: SessionSummary[];
} | null {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;

  const parentPath = getClaudeParentPath(filePath, claudeDir);
  const parentSessionId = parentPath
    ? encodeSessionId("claude", parentPath, claudeDir)
    : undefined;

  const cacheKey = `${claudeDir}::${filePath}`;
  let state = STATE_CACHE.get(cacheKey);
  let deltaItems: TraceItem[] = [];

  if (state && state.byteOffset === fromByteOffset && st.size >= fromByteOffset) {
    if (st.size > fromByteOffset) {
      const chunk = readCompleteLinesFromOffset(filePath, fromByteOffset);
      deltaItems = applyClaudeLines(state, chunk.lines);
      state.byteOffset = chunk.nextByteOffset;
      state.mtimeMs = chunk.mtimeMs;
    } else {
      state.mtimeMs = st.mtimeMs;
    }
  } else {
    state = {
      filePath,
      rootDir: claudeDir,
      byteOffset: 0,
      mtimeMs: st.mtimeMs,
      lineIndex: 0,
      items: [],
      toolIndexByUseId: new Map(),
    };
    if (fromByteOffset > 0 && fromByteOffset <= st.size) {
      // Seed state up to fromByteOffset, then apply remaining as delta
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
      const prefixText = prefixBuf.subarray(0, read).toString("utf8");
      const prefixLines = prefixText.split(/\r?\n/).filter(Boolean);
      applyClaudeLines(state, prefixLines);
      state.byteOffset = read;

      const chunk = readCompleteLinesFromOffset(filePath, read);
      deltaItems = applyClaudeLines(state, chunk.lines);
      state.byteOffset = chunk.nextByteOffset;
      state.mtimeMs = chunk.mtimeMs;
    } else {
      const chunk = readCompleteLinesFromOffset(filePath, 0);
      deltaItems = applyClaudeLines(state, chunk.lines);
      state.byteOffset = chunk.nextByteOffset;
      state.mtimeMs = chunk.mtimeMs;
    }
  }

  putStateCache(cacheKey, state);

  const selfId = encodeSessionId("claude", filePath, claudeDir);
  const subagentPaths = getClaudeSubagentPaths(filePath);
  const subagents: SessionSummary[] = [];
  for (const subPath of subagentPaths) {
    const subSummary = summarizeClaudeFile(subPath, claudeDir, selfId);
    if (subSummary) subagents.push(subSummary);
  }

  const summary = buildClaudeSummary(state, subagentPaths, parentSessionId);
  normalizeItemTimestamps(state.items, state.startedAt, summary.updatedAt);
  SUMMARY_CACHE.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    subagentCount: subagents.length,
    summary,
  });

  return {
    items: deltaItems.map(cloneTraceItem),
    summary,
    byteOffset: state.byteOffset,
    subagents,
  };
}
