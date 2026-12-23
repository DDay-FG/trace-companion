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

export type AgyDiscoveredFile = {
  filePath: string;
  brainId: string;
  mtimeMs: number;
  size: number;
  isSubagent?: boolean;
  parentFilePath?: string;
};

type AgySwarmMemberRaw = {
  conversation_id?: string;
  role?: string;
  phase?: string;
  wake_mode?: string;
  killed?: boolean;
  model?: string;
  applied_model?: string;
  desired_model?: string;
};

type AgySwarmWorkerMeta = {
  memberName: string;
  brainId: string;
  coordBrainId: string;
  coordLogPath: string;
  workerLogPath: string;
  swarmTitle?: string;
  taskBrief?: string;
  killed: boolean;
  wakeMode?: string;
  phase?: string;
  model?: string;
  swarmMtimeMs: number;
};

type AgySwarmCoordinatorMeta = {
  coordBrainId: string;
  coordLogPath: string;
  swarmTitle?: string;
  swarmMtimeMs: number;
  workers: AgySwarmWorkerMeta[];
};

type AgySwarmIndex = {
  coordinators: Map<string, AgySwarmCoordinatorMeta>;
  workerByBrainId: Map<string, AgySwarmWorkerMeta>;
};

type AgyParseState = {
  filePath: string;
  rootDir: string;
  byteOffset: number;
  mtimeMs: number;
  lineIndex: number;
  items: TraceItem[];
  pendingToolQueue: number[];
  invokedSubagentNames: Map<number, string>;
  invokedSubagents: Map<string, string>;
  detectedSubagent: boolean;
  detectedSubagentLabel?: string;
  sawCoordinatorSwarmControl: boolean;
  sawUserInputBeforeParentMessage: boolean;
  lastToolWasSwarmWait: boolean;
  itemIds: Set<string>;
  model?: string;
  project?: string;
  cwd?: string;
  startedAt?: string;
  firstUserPrompt?: string;
};

type CachedBaseSummary = {
  mtimeMs: number;
  size: number;
  title: string;
  firstUserPrompt?: string;
  project: string;
  cwd?: string;
  model?: string;
  startedAt?: string;
  thinkingCount: number;
  thinkingChars: number;
  toolCount: number;
  signalCount: number;
};

const BASE_SUMMARY_CACHE = new Map<string, CachedBaseSummary>();
const STATE_CACHE = new Map<string, AgyParseState>();
const DIRECT_SUBAGENT_PARENTS = new Map<
  string,
  { coordBrainId: string; coordLogPath: string; name: string }
>();
const HEADER_SUBAGENT_CACHE = new Map<
  string,
  {
    mtimeMs: number;
    size: number;
    info: { coordBrainId: string; coordLogPath?: string; name: string } | null;
  }
>();
const MAX_STATE_CACHE = 32;

const SENDER_UUID_RE =
  /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

function extractWorkerRoleFromContent(content: string): string | undefined {
  const forMention = /\bfor\s+@([a-z0-9][a-z0-9_-]{0,31})\b/i.exec(content);
  if (forMention?.[1]) return forMention[1].trim();
  const youAre =
    /\bYou are\s+([a-z0-9][a-z0-9_-]{0,31}),\s+one agent in a swarm\b/i.exec(content);
  if (youAre?.[1]) return youAre[1].trim();
  return undefined;
}

function peekDirectSubagentFromHeader(
  filePath: string,
  brainId: string,
  agyDir: string,
  st: fs.Stats,
  swarmIndex: AgySwarmIndex,
): { coordBrainId: string; coordLogPath?: string; name: string } | null {
  if (swarmIndex.coordinators.has(brainId) || swarmIndex.workerByBrainId.has(brainId)) {
    return null;
  }
  const cacheKey = `${agyDir}::${filePath}`;
  const cached = HEADER_SUBAGENT_CACHE.get(cacheKey);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.info;
  }
  let info: { coordBrainId: string; coordLogPath?: string; name: string } | null = null;
  try {
    const readLen = Math.min(st.size, 32768);
    if (readLen > 0) {
      const buf = Buffer.allocUnsafe(readLen);
      const fd = fs.openSync(filePath, "r");
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
      } finally {
        fs.closeSync(fd);
      }
      const lines = buf
        .subarray(0, bytesRead)
        .toString("utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(0, 6);
      let sawUserInput = false;
      for (const line of lines) {
        let obj: Record<string, unknown>;
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          obj = parsed as Record<string, unknown>;
        } catch {
          continue;
        }
        const type = typeof obj.type === "string" ? obj.type : "";
        const content = typeof obj.content === "string" ? obj.content : "";
        if (type === "USER_INPUT") {
          sawUserInput = true;
          if (
            /<swarm_worker>/i.test(content) ||
            /You have just started\.\s*Your assignment/i.test(content)
          ) {
            info = {
              coordBrainId: "swarm",
              name: extractWorkerRoleFromContent(content) ?? "subagent",
            };
            break;
          }
          continue;
        }
        if (type === "SYSTEM_MESSAGE" && !sawUserInput) {
          const senderMatch = SENDER_UUID_RE.exec(content);
          const parentUuid = senderMatch?.[1];
          if (parentUuid && parentUuid !== brainId) {
            const parentLog = existingAgyLogPath(agyDir, parentUuid) ?? undefined;
            const name = extractWorkerRoleFromContent(content) ?? "subagent";
            info = {
              coordBrainId: parentUuid,
              ...(parentLog ? { coordLogPath: parentLog } : {}),
              name,
            };
            if (parentLog) {
              DIRECT_SUBAGENT_PARENTS.set(`${agyDir}::${brainId}`, {
                coordBrainId: parentUuid,
                coordLogPath: parentLog,
                name,
              });
            }
            break;
          }
          if (
            /<swarm_worker>/i.test(content) ||
            /You have just started\.\s*Your assignment/i.test(content)
          ) {
            info = {
              coordBrainId: "swarm",
              name: extractWorkerRoleFromContent(content) ?? "subagent",
            };
            break;
          }
        }
      }
    }
  } catch {
    info = null;
  }
  HEADER_SUBAGENT_CACHE.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, info });
  return info;
}

function putStateCache(key: string, state: AgyParseState): void {
  if (STATE_CACHE.has(key)) STATE_CACHE.delete(key);
  STATE_CACHE.set(key, state);
  if (STATE_CACHE.size > MAX_STATE_CACHE) {
    const oldest = STATE_CACHE.keys().next().value;
    if (oldest !== undefined) STATE_CACHE.delete(oldest);
  }
}

export function resolveAgyLogPath(agyDir: string, brainId: string): string {
  const logsDir = path.join(agyDir, brainId, ".system_generated", "logs");
  const fullPath = path.join(logsDir, "transcript_full.jsonl");
  if (fs.existsSync(fullPath)) return fullPath;
  const compactPath = path.join(logsDir, "transcript.jsonl");
  if (fs.existsSync(compactPath)) return compactPath;
  return fullPath;
}

function existingAgyLogPath(agyDir: string, brainId: string): string | null {
  const logsDir = path.join(agyDir, brainId, ".system_generated", "logs");
  const fullPath = path.join(logsDir, "transcript_full.jsonl");
  if (fs.existsSync(fullPath)) return fullPath;
  const compactPath = path.join(logsDir, "transcript.jsonl");
  if (fs.existsSync(compactPath)) return compactPath;
  return null;
}

function loadAgySwarmIndex(agyDir: string): AgySwarmIndex {
  const coordinators = new Map<string, AgySwarmCoordinatorMeta>();
  const workerByBrainId = new Map<string, AgySwarmWorkerMeta>();
  const brains = safeReaddir(agyDir);

  for (const brainEntry of brains) {
    if (!brainEntry.isDirectory()) continue;
    const coordBrainId = brainEntry.name;
    const swarmDir = path.join(
      agyDir,
      coordBrainId,
      ".system_generated",
      "swarm",
    );
    const membersPath = path.join(swarmDir, "members.json");
    const membersSt = safeStat(membersPath);
    if (!membersSt || !membersSt.isFile()) continue;

    let membersDoc: {
      title?: string;
      members?: Record<string, AgySwarmMemberRaw>;
    };
    try {
      const parsed = JSON.parse(fs.readFileSync(membersPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      membersDoc = parsed as {
        title?: string;
        members?: Record<string, AgySwarmMemberRaw>;
      };
    } catch {
      continue;
    }

    const boardSt = safeStat(path.join(swarmDir, "board.jsonl"));
    const planPath = path.join(swarmDir, "plan.json");
    let planDoc: {
      goal?: { title?: string };
      tasks?: Record<string, string>;
    } | null = null;
    if (fs.existsSync(planPath)) {
      try {
        const parsedPlan = JSON.parse(fs.readFileSync(planPath, "utf8"));
        if (parsedPlan && typeof parsedPlan === "object") {
          planDoc = parsedPlan as {
            goal?: { title?: string };
            tasks?: Record<string, string>;
          };
        }
      } catch {
        // ignore malformed plan.json
      }
    }

    const swarmTitle =
      (typeof membersDoc.title === "string" && membersDoc.title.trim()) ||
      (typeof planDoc?.goal?.title === "string" &&
        planDoc.goal.title.trim()) ||
      undefined;
    const swarmMtimeMs = Math.max(membersSt.mtimeMs, boardSt?.mtimeMs ?? 0);
    const coordLogPath = resolveAgyLogPath(agyDir, coordBrainId);
    const workers: AgySwarmWorkerMeta[] = [];

    const rawMembers = membersDoc.members;
    if (rawMembers && typeof rawMembers === "object") {
      for (const [memberName, raw] of Object.entries(rawMembers)) {
        if (!raw || typeof raw !== "object") continue;
        const convId =
          typeof raw.conversation_id === "string"
            ? raw.conversation_id.trim()
            : "";
        if (!convId) continue;
        if (
          raw.role === "coordinator" ||
          memberName === "coordinator" ||
          convId === coordBrainId
        ) {
          continue;
        }
        const workerLogPath = resolveAgyLogPath(agyDir, convId);
        const taskBrief =
          typeof planDoc?.tasks?.[memberName] === "string"
            ? planDoc.tasks[memberName]
            : undefined;
        const model =
          (typeof raw.model === "string" && raw.model) ||
          (typeof raw.applied_model === "string" && raw.applied_model) ||
          (typeof raw.desired_model === "string" && raw.desired_model) ||
          undefined;
        const meta: AgySwarmWorkerMeta = {
          memberName,
          brainId: convId,
          coordBrainId,
          coordLogPath,
          workerLogPath,
          swarmTitle,
          taskBrief,
          killed: raw.killed === true,
          wakeMode: typeof raw.wake_mode === "string" ? raw.wake_mode : undefined,
          phase: typeof raw.phase === "string" ? raw.phase : undefined,
          model,
          swarmMtimeMs,
        };
        workers.push(meta);
        workerByBrainId.set(convId, meta);
      }
    }

    coordinators.set(coordBrainId, {
      coordBrainId,
      coordLogPath,
      swarmTitle,
      swarmMtimeMs,
      workers,
    });
  }

  return { coordinators, workerByBrainId };
}

function computeWorkerAgentState(
  worker: AgySwarmWorkerMeta,
  transcriptMtimeMs?: number,
): SessionSummary["agentState"] {
  if (worker.killed) return "killed";
  if (
    worker.wakeMode === "working" ||
    (transcriptMtimeMs !== undefined &&
      Date.now() - transcriptMtimeMs <= SUBAGENT_WORKING_WINDOW_MS)
  ) {
    return "working";
  }
  if (worker.phase === "RUNNING") return "waiting";
  return "stopped";
}

function cleanWorkerPromptSnippet(prompt?: string): string | undefined {
  if (!prompt) return undefined;
  const stripped = prompt
    .replace(
      /^You have just started\.\s*Your assignment\s*\(recorded on the board as #\d+ for @[^)]+\):?\s*/i,
      "",
    )
    .trim();
  const single = stripped.replace(/\s+/g, " ").trim();
  if (!single) return undefined;
  return single.length > 72 ? `${single.slice(0, 69)}...` : single;
}

function formatWorkerTitle(
  worker: AgySwarmWorkerMeta,
  firstUserPrompt?: string,
): string {
  const brief =
    worker.taskBrief?.trim() || cleanWorkerPromptSnippet(firstUserPrompt);
  if (brief) {
    return cleanTitle(`${worker.memberName} · ${brief}`, worker.memberName);
  }
  if (worker.swarmTitle) {
    return cleanTitle(
      `${worker.memberName} (${worker.swarmTitle})`,
      worker.memberName,
    );
  }
  return worker.memberName;
}

export function discoverAgyFiles(
  agyDir: string,
  includeSubagents = false,
): AgyDiscoveredFile[] {
  const swarmIndex = loadAgySwarmIndex(agyDir);
  const results: AgyDiscoveredFile[] = [];
  const seenPaths = new Set<string>();
  const brains = safeReaddir(agyDir);

  for (const brainEntry of brains) {
    if (!brainEntry.isDirectory()) continue;
    const brainId = brainEntry.name;
    const workerMeta = swarmIndex.workerByBrainId.get(brainId);
    let directParent = DIRECT_SUBAGENT_PARENTS.get(`${agyDir}::${brainId}`);

    const chosen = existingAgyLogPath(agyDir, brainId);
    if (!chosen) continue;
    const st = safeStat(chosen);
    if (!st || !st.isFile()) continue;

    if (!workerMeta && !directParent) {
      const peeked = peekDirectSubagentFromHeader(chosen, brainId, agyDir, st, swarmIndex);
      if (peeked?.coordLogPath) {
        directParent = {
          coordBrainId: peeked.coordBrainId,
          coordLogPath: peeked.coordLogPath,
          name: peeked.name,
        };
      }
    }

    if (!includeSubagents && (workerMeta || directParent)) {
      continue;
    }

    let effectiveMtime = st.mtimeMs;
    const coordMeta = swarmIndex.coordinators.get(brainId);
    if (coordMeta) {
      effectiveMtime = Math.max(effectiveMtime, coordMeta.swarmMtimeMs);
      for (const w of coordMeta.workers) {
        if (w.killed) continue;
        const wSt = safeStat(w.workerLogPath);
        if (wSt && wSt.isFile()) {
          effectiveMtime = Math.max(effectiveMtime, wSt.mtimeMs);
        }
        if (w.wakeMode === "working") {
          effectiveMtime = Math.max(effectiveMtime, Date.now());
        }
      }
    }

    seenPaths.add(chosen);
    results.push({
      filePath: chosen,
      brainId,
      mtimeMs: effectiveMtime,
      size: st.size,
      isSubagent: Boolean(workerMeta || directParent),
      parentFilePath: workerMeta?.coordLogPath ?? directParent?.coordLogPath,
    });
  }

  // When subagents are requested, include freshly-spawned stub workers whose logs have not flushed yet
  if (includeSubagents) {
    for (const worker of swarmIndex.workerByBrainId.values()) {
      if (worker.killed) continue;
      if (seenPaths.has(worker.workerLogPath)) continue;
      seenPaths.add(worker.workerLogPath);
      const st = safeStat(worker.workerLogPath);
      const mtimeMs = Math.max(
        st?.mtimeMs ?? 0,
        worker.swarmMtimeMs,
        worker.wakeMode === "working" ? Date.now() : 0,
      );
      results.push({
        filePath: worker.workerLogPath,
        brainId: worker.brainId,
        mtimeMs,
        size: st?.size ?? 0,
        isSubagent: true,
        parentFilePath: worker.coordLogPath,
      });
    }
  }

  return results;
}

function extractAgyUserText(raw: string): string {
  const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  if (reqMatch && reqMatch[1]?.trim()) {
    return reqMatch[1].trim();
  }
  const stripped = raw
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
    .trim();
  return stripped || raw.trim();
}

function inferProjectFromText(text: string): string | undefined {
  const m = /\/projects\/active\/([A-Za-z0-9._-]+)/.exec(text);
  if (m && m[1]) return m[1];
  const m2 = /\/projects\/([A-Za-z0-9._-]+)/.exec(text);
  if (m2 && m2[1] && m2[1] !== "active" && m2[1] !== "worktrees") return m2[1];
  return undefined;
}

function inferCwdFromText(text: string): string | undefined {
  const cmdCwd = /Command Working Directory:\s*([^\n"'\\]+)/.exec(text);
  if (cmdCwd?.[1]?.trim()) return cmdCwd[1].trim();
  const activeProj =
    /(\/(?:Users|home)\/[^/\s"'\\]+\/projects\/(?:active|worktrees)\/[A-Za-z0-9._-]+)/.exec(
      text,
    );
  if (activeProj?.[1]) return activeProj[1];
  const proj =
    /(\/(?:Users|home)\/[^/\s"'\\]+\/projects\/[A-Za-z0-9._-]+)/.exec(text);
  if (proj?.[1]) return proj[1];
  const home = /(\/(?:Users|home)\/[A-Za-z0-9._-]+)(?=\/|\s|$)/.exec(text);
  if (home?.[1] && !text.includes(`${home[1]}/.gemini/`)) return home[1];
  return undefined;
}

function extractBrainId(filePath: string, agyDir: string): string {
  const rel = path.relative(agyDir, filePath);
  return rel.split(path.sep)[0] || "antigravity";
}

function extractInvokedSubagentName(args: unknown): string {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const obj = args as Record<string, unknown>;
    for (const k of ["name", "subagent", "agent", "role", "subagent_type"]) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return "subagent";
}

function extractAgySystemMessageBody(raw: string): string {
  const withoutPreamble = raw.replace(
    /^\s*The following is a\s*<SYSTEM_MESSAGE>\s*not actually sent by the user[^\n]*\n*/i,
    "",
  );
  const matches = Array.from(
    withoutPreamble.matchAll(/<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/gi),
  );
  if (matches.length > 0) {
    const lastBody = matches[matches.length - 1]?.[1]?.trim();
    if (lastBody) return lastBody;
  }
  return withoutPreamble.trim() || raw.trim();
}

function resolveAgySenderName(
  rawSender: string,
  selfBrainId: string,
  swarmIndex?: AgySwarmIndex,
): string {
  const trimmed = rawSender.trim();
  if (!trimmed) return "agent";
  const baseUuid = trimmed.split("/")[0] ?? trimmed;
  if (swarmIndex) {
    const worker = swarmIndex.workerByBrainId.get(baseUuid);
    if (worker) {
      return trimmed.includes("/")
        ? `${worker.memberName}/${trimmed.slice(baseUuid.length + 1)}`
        : worker.memberName;
    }
    if (swarmIndex.coordinators.has(baseUuid)) {
      return trimmed.includes("/")
        ? `coordinator/${trimmed.slice(baseUuid.length + 1)}`
        : "coordinator";
    }
  }
  if (baseUuid === selfBrainId) return "self";
  return trimmed;
}

function applyAgyLines(
  state: AgyParseState,
  lines: string[],
  swarmIndex?: AgySwarmIndex,
): TraceItem[] {
  const touched: TraceItem[] = [];
  const touchedSet = new Set<number>();
  const selfBrainId = extractBrainId(state.filePath, state.rootDir);
  const workerMeta = swarmIndex?.workerByBrainId.get(selfBrainId);
  const directParent = DIRECT_SUBAGENT_PARENTS.get(
    `${state.rootDir}::${selfBrainId}`,
  );
  const isCoordinatorSession = Boolean(swarmIndex?.coordinators.has(selfBrainId));
  if (workerMeta || directParent) {
    state.detectedSubagent = true;
    state.detectedSubagentLabel =
      state.detectedSubagentLabel ?? workerMeta?.memberName ?? directParent?.name;
  }
  const currentIsSubagent = () =>
    Boolean(workerMeta || directParent || state.detectedSubagent);
  const currentSubagentLabel = () =>
    workerMeta?.memberName ??
    directParent?.name ??
    state.detectedSubagentLabel;
  const currentToAgentName = () => currentSubagentLabel() ?? "agy";
  const defaultFromAgent = workerMeta
    ? "coordinator"
    : directParent
      ? "parent"
      : undefined;

  const pushNew = (item: TraceItem): number => {
    // A transcript can start its step numbers again, so the same id can come back.
    const baseId = item.id;
    const baseToolId = item.tool?.id;
    for (let n = 2; state.itemIds.has(item.id); n++) {
      item.id = `${baseId}~${n}`;
      if (item.tool) item.tool.id = `${baseToolId}~${n}`;
    }
    state.itemIds.add(item.id);
    const idx = state.items.length;
    state.items.push(item);
    touched.push(item);
    touchedSet.add(idx);
    return idx;
  };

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
    if (!state.cwd) {
      const explicitCwd =
        typeof record.cwd === "string"
          ? record.cwd.trim()
          : typeof record.working_directory === "string"
            ? record.working_directory.trim()
            : "";
      if (explicitCwd) state.cwd = explicitCwd;
    }
    const stepIndex =
      typeof record.step_index === "number" ? record.step_index : lineIdx;
    const timestamp =
      typeof record.created_at === "string"
        ? record.created_at
        : typeof record.timestamp === "string"
          ? record.timestamp
          : undefined;
    const timestampMs = parseTimestampMs(timestamp);
    if (timestamp && !state.startedAt) state.startedAt = timestamp;

    if (type === "USER_INPUT") {
      const raw = typeof record.content === "string" ? record.content : "";
      if (
        !isCoordinatorSession &&
        !state.sawCoordinatorSwarmControl &&
        (/<swarm_worker>/i.test(raw) ||
          /You have just started\.\s*Your assignment/i.test(raw))
      ) {
        state.detectedSubagent = true;
        const role = extractWorkerRoleFromContent(raw);
        if (role && !state.detectedSubagentLabel) {
          state.detectedSubagentLabel = role;
        }
      }
      if (!currentIsSubagent()) {
        state.sawUserInputBeforeParentMessage = true;
      }
      const isSub = currentIsSubagent();
      const subLabel = currentSubagentLabel();
      const toAgentName = currentToAgentName();
      const afterSwarmWait = state.lastToolWasSwarmWait;
      state.lastToolWasSwarmWait = false;

      const hasExplicitHumanRequest = /<USER_REQUEST>/i.test(raw) && !isSub;
      const text = extractAgyUserText(raw);
      if (!state.project && text) {
        const inferred = inferProjectFromText(text);
        if (inferred) state.project = inferred;
      }
      if (!state.cwd && text) {
        const inferredCwd = inferCwdFromText(text);
        if (inferredCwd) state.cwd = inferredCwd;
      }
      if (!text) continue;
      const isFirst = !state.firstUserPrompt;
      if (isFirst) state.firstUserPrompt = text;
      const classified = classifyPromptOrigin({
        text,
        rawText: raw,
        provider: "agy",
        isSubagent: isSub,
        subagentLabel: subLabel,
        afterSwarmWait,
        isFirstUserPrompt: isFirst,
        hasExplicitHumanRequest,
        fromAgentHint: defaultFromAgent ?? (isSub ? "coordinator" : undefined),
        toAgentHint: toAgentName,
      });
      const item: TraceItem = {
        id: `agy-${stepIndex}-user`,
        kind: "user",
        text,
        charCount: text.length,
        origin: classified.origin,
      };
      if (timestamp) item.timestamp = timestamp;
      if (timestampMs !== undefined) item.timestampMs = timestampMs;
      if (isSub) item.subagentId = toAgentName;
      if (classified.subagentLabel) item.subagentLabel = classified.subagentLabel;
      if (classified.interAgent) item.interAgent = classified.interAgent;
      pushNew(item);
      continue;
    }

    if (type === "SYSTEM_MESSAGE") {
      const raw = typeof record.content === "string" ? record.content : "";
      const body = extractAgySystemMessageBody(raw);
      if (!body) continue;

      if (
        !isCoordinatorSession &&
        !state.sawCoordinatorSwarmControl &&
        !state.sawUserInputBeforeParentMessage
      ) {
        const senderUuidMatch = SENDER_UUID_RE.exec(body);
        const parentUuid = senderUuidMatch?.[1];
        if (parentUuid && parentUuid !== selfBrainId) {
          state.detectedSubagent = true;
          const role = extractWorkerRoleFromContent(body);
          if (role && !state.detectedSubagentLabel) {
            state.detectedSubagentLabel = role;
          }
          const parentLog = existingAgyLogPath(state.rootDir, parentUuid);
          if (parentLog && !DIRECT_SUBAGENT_PARENTS.has(`${state.rootDir}::${selfBrainId}`)) {
            DIRECT_SUBAGENT_PARENTS.set(`${state.rootDir}::${selfBrainId}`, {
              coordBrainId: parentUuid,
              coordLogPath: parentLog,
              name: state.detectedSubagentLabel ?? "subagent",
            });
          }
        } else if (
          /<swarm_worker>/i.test(body) ||
          /You have just started\.\s*Your assignment/i.test(body)
        ) {
          state.detectedSubagent = true;
          const role = extractWorkerRoleFromContent(body);
          if (role && !state.detectedSubagentLabel) {
            state.detectedSubagentLabel = role;
          }
        }
      }

      const isSub = currentIsSubagent();
      const subLabel = currentSubagentLabel();
      const toAgentName = currentToAgentName();
      const senderMatch = /sender=([a-zA-Z0-9._:/-]+)/.exec(body);
      const resolvedSender = senderMatch?.[1]
        ? resolveAgySenderName(senderMatch[1], selfBrainId, swarmIndex)
        : defaultFromAgent;
      const isInterAgentMsg =
        /\[Message\]\s+timestamp=/i.test(body) ||
        /\[swarm\]/i.test(body) ||
        /\[board\]/i.test(body) ||
        /new board message/i.test(body) ||
        /Your assignment \(recorded on the board/i.test(body) ||
        /You have just started\.\s*Your assignment/i.test(body) ||
        /<swarm_worker>/i.test(body);
      const classified = classifyPromptOrigin({
        text: body,
        rawText: raw,
        provider: "agy",
        isSubagent: isSub && isInterAgentMsg,
        subagentLabel: subLabel,
        isFirstUserPrompt: false,
        hasExplicitHumanRequest: false,
        fromAgentHint: resolvedSender,
        toAgentHint: toAgentName,
        isSystemMeta: true,
      });
      if (
        classified.origin === "subagent" ||
        classified.origin === "agent" ||
        classified.interAgent
      ) {
        const item: TraceItem = {
          id: `agy-${stepIndex}-sysmsg`,
          kind: "user",
          text: body,
          charCount: body.length,
          origin: classified.origin === "subagent" ? "subagent" : "agent",
          ...(classified.subagentLabel
            ? { subagentLabel: classified.subagentLabel }
            : {}),
          ...(classified.interAgent ? { interAgent: classified.interAgent } : {}),
        };
        if (timestamp) item.timestamp = timestamp;
        if (timestampMs !== undefined) item.timestampMs = timestampMs;
        if (isSub) item.subagentId = toAgentName;
        pushNew(item);
      } else {
        const item: TraceItem = {
          id: `agy-${stepIndex}-sys`,
          kind: "system",
          text: body,
          charCount: body.length,
          origin: "system",
        };
        if (timestamp) item.timestamp = timestamp;
        if (timestampMs !== undefined) item.timestampMs = timestampMs;
        pushNew(item);
      }
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      const model =
        typeof record.model === "string" ? record.model : state.model;
      if (model) state.model = model;

      const rawThinking =
        typeof record.thinking === "string"
          ? record.thinking
          : typeof record.thought === "string"
            ? record.thought
            : typeof record.reasoning === "string"
              ? record.reasoning
              : typeof record.thinking_process === "string"
                ? record.thinking_process
                : "";
      const thinking = rawThinking.trim();
      if (thinking) {
        const signals = detectSignals(thinking);
        const item: TraceItem = {
          id: `agy-${stepIndex}-think`,
          kind: "thinking",
          text: thinking,
          charCount: thinking.length,
        };
        if (timestamp) item.timestamp = timestamp;
        if (timestampMs !== undefined) item.timestampMs = timestampMs;
        if (model) item.model = model;
        if (signals.length > 0) item.signals = signals;
        pushNew(item);
      }

      const content =
        typeof record.content === "string" ? record.content.trim() : "";
      if (content) {
        const item: TraceItem = {
          id: `agy-${stepIndex}-asst`,
          kind: "assistant",
          text: content,
          charCount: content.length,
        };
        if (timestamp) item.timestamp = timestamp;
        if (timestampMs !== undefined) item.timestampMs = timestampMs;
        if (model) item.model = model;
        pushNew(item);
      }

      const toolCalls = Array.isArray(record.tool_calls)
        ? record.tool_calls
        : [];
      let calledSwarmWait = false;
      for (let ti = 0; ti < toolCalls.length; ti++) {
        const rawCall = toolCalls[ti];
        if (!rawCall || typeof rawCall !== "object") continue;
        const call = rawCall as Record<string, unknown>;
        const name = typeof call.name === "string" ? call.name : "tool";
        const args = call.args !== undefined ? call.args : call.arguments;
        const lowerName = name.toLowerCase();
        if (lowerName === "swarm_wait" || lowerName.endsWith("__swarm_wait")) {
          calledSwarmWait = true;
          if (!isCoordinatorSession && !state.sawCoordinatorSwarmControl && !state.sawUserInputBeforeParentMessage) {
            state.detectedSubagent = true;
          }
        } else if (lowerName === "swarm" || lowerName.endsWith("__swarm")) {
          const act =
            args && typeof args === "object" && !Array.isArray(args)
              ? String((args as Record<string, unknown>).action ?? "").toLowerCase()
              : "";
          if (act === "add" || act === "title" || act === "kill") {
            state.sawCoordinatorSwarmControl = true;
          }
        }
        const inputPreview = formatInputPreview(args);
        if (!state.project && inputPreview) {
          const inferred = inferProjectFromText(inputPreview);
          if (inferred) state.project = inferred;
        }
        if (!state.cwd && inputPreview) {
          const inferredCwd = inferCwdFromText(inputPreview);
          if (inferredCwd) state.cwd = inferredCwd;
        }
        const callId =
          typeof call.id === "string" && call.id
            ? call.id
            : `agy-${stepIndex}-t${ti}`;
        const summary = summarizeToolCall(name, args);
        const interAgent = classifyToolInterAgent(name, args, "agy");
        const tool: ToolEvent = {
          id: callId,
          name,
          summary,
          inputPreview,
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
        if (model) item.model = model;
        if (interAgent) item.interAgent = interAgent;

        const idx = pushNew(item);
        state.pendingToolQueue.push(idx);
        if (name.toLowerCase().includes("invoke_subagent")) {
          state.invokedSubagentNames.set(idx, extractInvokedSubagentName(args));
        }
      }
      if (calledSwarmWait) {
        state.lastToolWasSwarmWait = true;
      } else if (toolCalls.length > 0 || content.length > 0) {
        state.lastToolWasSwarmWait = false;
      }
      continue;
    }

    if (type === "GENERIC" || type === "ERROR_MESSAGE") {
      const content = typeof record.content === "string" ? record.content : "";
      const errorStr = typeof record.error === "string" ? record.error : "";
      const isError =
        type === "ERROR_MESSAGE" || record.status === "ERROR" || Boolean(errorStr);
      const combined = errorStr
        ? content
          ? `${errorStr}\n${content}`
          : errorStr
        : content;

      // An ERROR_MESSAGE is about the session. It is not the result of a pending tool.
      if (type === "GENERIC" && state.pendingToolQueue.length > 0) {
        const idx = state.pendingToolQueue.shift()!;
        const targetItem = state.items[idx];
        const subName = state.invokedSubagentNames.get(idx);
        if (subName && combined) {
          const uuidMatch =
            /(?:conversation[_ ]?id["':=\s]+)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(
              combined,
            );
          const childId = uuidMatch?.[1];
          if (
            childId &&
            childId !== selfBrainId &&
            fs.existsSync(path.join(state.rootDir, childId))
          ) {
            state.invokedSubagents.set(childId, subName);
            DIRECT_SUBAGENT_PARENTS.set(`${state.rootDir}::${childId}`, {
              coordBrainId: selfBrainId,
              coordLogPath: state.filePath,
              name: subName,
            });
          }
        }
        if (targetItem?.tool) {
          const dur = computeDurationMs(targetItem.tool.timestamp, timestamp);
          const updatedTool: ToolEvent = {
            ...targetItem.tool,
            outputPreview: truncatePreview(combined),
            outputLines: countLines(combined),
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
            const existingTouched = touched.findIndex(
              (t) => t.id === updatedItem.id,
            );
            if (existingTouched >= 0) touched[existingTouched] = updatedItem;
          }
        }
      } else if (isError && combined.trim()) {
        const item: TraceItem = {
          id: `agy-${stepIndex}-err`,
          kind: "system",
          text: combined.trim(),
          charCount: combined.trim().length,
          origin: "system",
        };
        if (timestamp) item.timestamp = timestamp;
        if (timestampMs !== undefined) item.timestampMs = timestampMs;
        pushNew(item);
      }
      continue;
    }

    if (type === "CHECKPOINT") {
      const text = "Context checkpoint";
      const item: TraceItem = {
        id: `agy-${stepIndex}-ckpt`,
        kind: "system",
        text,
        charCount: text.length,
        origin: "system",
      };
      if (timestamp) item.timestamp = timestamp;
      if (timestampMs !== undefined) item.timestampMs = timestampMs;
      pushNew(item);
    }
  }

  return touched;
}

function ensureAgyState(
  filePath: string,
  agyDir: string,
  st: fs.Stats,
  swarmIndex?: AgySwarmIndex,
): AgyParseState {
  const cacheKey = `${agyDir}::${filePath}`;
  let state = STATE_CACHE.get(cacheKey);
  if (!state || state.byteOffset > st.size) {
    state = {
      filePath,
      rootDir: agyDir,
      byteOffset: 0,
      mtimeMs: st.mtimeMs,
      lineIndex: 0,
      items: [],
      pendingToolQueue: [],
      invokedSubagentNames: new Map(),
      invokedSubagents: new Map(),
      detectedSubagent: false,
      sawCoordinatorSwarmControl: false,
      sawUserInputBeforeParentMessage: false,
      lastToolWasSwarmWait: false,
      itemIds: new Set(),
    };
  }

  if (state.byteOffset < st.size) {
    const chunk = readCompleteLinesFromOffset(filePath, state.byteOffset);
    if (chunk.reset) {
      state.items = [];
      state.pendingToolQueue = [];
      state.invokedSubagentNames.clear();
      state.invokedSubagents.clear();
      state.detectedSubagent = false;
      state.detectedSubagentLabel = undefined;
      state.sawCoordinatorSwarmControl = false;
      state.sawUserInputBeforeParentMessage = false;
      state.lastToolWasSwarmWait = false;
      state.itemIds.clear();
      state.lineIndex = 0;
    }
    applyAgyLines(state, chunk.lines, swarmIndex);
    state.byteOffset = chunk.nextByteOffset;
    state.mtimeMs = chunk.mtimeMs;
  } else {
    state.mtimeMs = st.mtimeMs;
  }

  putStateCache(cacheKey, state);
  return state;
}

function getBaseSummaryForExistingFile(
  filePath: string,
  agyDir: string,
  st: fs.Stats,
  swarmIndex?: AgySwarmIndex,
): CachedBaseSummary {
  const cached = BASE_SUMMARY_CACHE.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached;
  }

  const state = ensureAgyState(filePath, agyDir, st, swarmIndex);
  const brainId = extractBrainId(filePath, agyDir);
  const project = state.project
    ? deriveProjectName(state.project)
    : `brain-${brainId.slice(0, 8)}`;
  const fallbackTitle = `Antigravity ${brainId.slice(0, 8)}`;
  const title = cleanTitle(state.firstUserPrompt || fallbackTitle, fallbackTitle);

  let thinkingCount = 0;
  let thinkingChars = 0;
  let toolCount = 0;
  let signalCount = 0;
  for (const item of state.items) {
    if (item.kind === "thinking") {
      thinkingCount += 1;
      thinkingChars += item.charCount;
      signalCount += item.signals?.length ?? 0;
    } else if (item.kind === "tool") {
      toolCount += 1;
    }
  }

  const base: CachedBaseSummary = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    title,
    firstUserPrompt: state.firstUserPrompt,
    project,
    cwd: state.cwd,
    model: state.model,
    startedAt: state.startedAt,
    thinkingCount,
    thinkingChars,
    toolCount,
    signalCount,
  };
  BASE_SUMMARY_CACHE.set(filePath, base);
  return base;
}

function buildWorkerSummary(
  worker: AgySwarmWorkerMeta,
  agyDir: string,
  coordContext?: { project?: string; cwd?: string },
  swarmIndex?: AgySwarmIndex,
): SessionSummary {
  const id = encodeSessionId("agy", worker.workerLogPath, agyDir);
  const parentSessionId = encodeSessionId("agy", worker.coordLogPath, agyDir);
  const st = safeStat(worker.workerLogPath);

  if (st && st.isFile()) {
    const base = getBaseSummaryForExistingFile(
      worker.workerLogPath,
      agyDir,
      st,
      swarmIndex,
    );
    const agentState = computeWorkerAgentState(worker, st.mtimeMs);
    const isActive = !worker.killed && agentState === "working";
    const summary: SessionSummary = {
      id,
      provider: "agy",
      title: formatWorkerTitle(worker, base.firstUserPrompt),
      project:
        base.project.startsWith("brain-") && coordContext?.project
          ? coordContext.project
          : base.project,
      filePath: worker.workerLogPath,
      updatedAt: new Date(
        Math.max(st.mtimeMs, isActive ? worker.swarmMtimeMs : 0),
      ).toISOString(),
      isActive,
      thinkingCount: base.thinkingCount,
      thinkingChars: base.thinkingChars,
      toolCount: base.toolCount,
      signalCount: base.signalCount,
      subagentCount: 0,
      parentSessionId,
      agentName: worker.memberName,
      agentState,
    };
    const cwd = base.cwd || coordContext?.cwd;
    if (cwd) summary.cwd = cwd;
    const model = base.model || worker.model;
    if (model) summary.model = model;
    if (base.startedAt) summary.startedAt = base.startedAt;
    if (worker.swarmTitle) summary.swarmTitle = worker.swarmTitle;
    return summary;
  }

  // Freshly spawned worker whose transcript has not flushed to disk yet
  const agentState = computeWorkerAgentState(worker, undefined);
  const isActive = !worker.killed && agentState === "working";
  const stub: SessionSummary = {
    id,
    provider: "agy",
    title: formatWorkerTitle(worker),
    project: coordContext?.project || `brain-${worker.brainId.slice(0, 8)}`,
    filePath: worker.workerLogPath,
    updatedAt: new Date(worker.swarmMtimeMs || Date.now()).toISOString(),
    isActive,
    thinkingCount: 0,
    thinkingChars: 0,
    toolCount: 0,
    signalCount: 0,
    subagentCount: 0,
    parentSessionId,
    agentName: worker.memberName,
    agentState,
  };
  if (coordContext?.cwd) stub.cwd = coordContext.cwd;
  if (worker.model) stub.model = worker.model;
  if (worker.swarmTitle) stub.swarmTitle = worker.swarmTitle;
  return stub;
}

function agentStateSortRank(state?: SessionSummary["agentState"]): number {
  switch (state) {
    case "working":
      return 0;
    case "waiting":
      return 1;
    case "idle":
    case "stopped":
    case undefined:
      return 2;
    case "killed":
      return 3;
  }
}

function sortSubagentSummaries(subagents: SessionSummary[]): SessionSummary[] {
  return [...subagents].sort((a, b) => {
    const rankDiff =
      agentStateSortRank(a.agentState) - agentStateSortRank(b.agentState);
    if (rankDiff !== 0) return rankDiff;
    const timeDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    if (timeDiff !== 0) return timeDiff;
    return (a.agentName ?? a.title).localeCompare(b.agentName ?? b.title);
  });
}

function buildCoordinatorSubagents(
  coordBrainId: string,
  coordFilePath: string,
  agyDir: string,
  swarmIndex: AgySwarmIndex,
  coordContext: {
    project?: string;
    cwd?: string;
    invokedSubagents?: Map<string, string>;
  },
): {
  subagents: SessionSummary[];
  subagentCount: number;
  activeSubagentCount: number;
  activeSubagentNames: string[];
  swarmTitle?: string;
  maxActivityMtimeMs: number;
} {
  const coordMeta = swarmIndex.coordinators.get(coordBrainId);
  const seenBrainIds = new Set<string>();
  const collected: SessionSummary[] = [];
  let maxActivityMtimeMs = coordMeta?.swarmMtimeMs ?? 0;

  if (coordMeta) {
    for (const worker of coordMeta.workers) {
      seenBrainIds.add(worker.brainId);
      const summary = buildWorkerSummary(worker, agyDir, coordContext, swarmIndex);
      // Omit dead killed workers that produced zero work
      if (
        summary.agentState === "killed" &&
        summary.thinkingCount === 0 &&
        summary.toolCount === 0
      ) {
        continue;
      }
      const wTs = Date.parse(summary.updatedAt);
      if (Number.isFinite(wTs) && summary.agentState !== "killed") {
        maxActivityMtimeMs = Math.max(maxActivityMtimeMs, wTs);
      }
      collected.push(summary);
    }
  }

  // Merge direct invoke_subagent children not already represented in members.json
  const mergedDirectChildren = new Map<string, string>(
    coordContext.invokedSubagents ?? [],
  );
  const dirPrefix = `${agyDir}::`;
  for (const [cacheKey, entry] of DIRECT_SUBAGENT_PARENTS) {
    if (!cacheKey.startsWith(dirPrefix)) continue;
    if (entry.coordBrainId !== coordBrainId) continue;
    const childBrainId = cacheKey.slice(dirPrefix.length);
    if (!mergedDirectChildren.has(childBrainId)) {
      mergedDirectChildren.set(childBrainId, entry.name);
    }
  }
  if (mergedDirectChildren.size > 0) {
    const parentSessionId = encodeSessionId("agy", coordFilePath, agyDir);
    for (const [childBrainId, childName] of mergedDirectChildren) {
      if (seenBrainIds.has(childBrainId)) continue;
      const childLogPath = existingAgyLogPath(agyDir, childBrainId);
      if (!childLogPath) continue;
      const st = safeStat(childLogPath);
      if (!st || !st.isFile()) continue;
      seenBrainIds.add(childBrainId);
      const base = getBaseSummaryForExistingFile(
        childLogPath,
        agyDir,
        st,
        swarmIndex,
      );
      const agentState: SessionSummary["agentState"] =
        Date.now() - st.mtimeMs <= SUBAGENT_WORKING_WINDOW_MS
          ? "working"
          : "idle";
      const summary: SessionSummary = {
        id: encodeSessionId("agy", childLogPath, agyDir),
        provider: "agy",
        title: cleanTitle(`${childName} · ${base.title}`, childName),
        project:
          base.project.startsWith("brain-") && coordContext.project
            ? coordContext.project
            : base.project,
        filePath: childLogPath,
        updatedAt: new Date(st.mtimeMs).toISOString(),
        isActive: agentState === "working",
        thinkingCount: base.thinkingCount,
        thinkingChars: base.thinkingChars,
        toolCount: base.toolCount,
        signalCount: base.signalCount,
        subagentCount: 0,
        parentSessionId,
        agentName: childName,
        agentState,
      };
      if (base.cwd || coordContext.cwd) summary.cwd = base.cwd || coordContext.cwd;
      if (base.model) summary.model = base.model;
      if (base.startedAt) summary.startedAt = base.startedAt;
      maxActivityMtimeMs = Math.max(maxActivityMtimeMs, st.mtimeMs);
      collected.push(summary);
    }
  }

  const subagents = sortSubagentSummaries(collected);
  const nonKilled = subagents.filter((s) => s.agentState !== "killed");
  const working = nonKilled.filter((s) => s.agentState === "working");
  const activeSubagentNames = working
    .map((s) => s.agentName || s.title)
    .sort((a, b) => a.localeCompare(b));

  return {
    subagents,
    subagentCount: nonKilled.length,
    activeSubagentCount: working.length,
    activeSubagentNames,
    swarmTitle: coordMeta?.swarmTitle,
    maxActivityMtimeMs,
  };
}

function buildAgySummaryWithSwarm(
  filePath: string,
  agyDir: string,
  base: CachedBaseSummary,
  swarmIndex: AgySwarmIndex,
  invokedSubagents?: Map<string, string>,
): { summary: SessionSummary; subagents: SessionSummary[] } {
  const brainId = extractBrainId(filePath, agyDir);

  // Worker path
  const workerMeta = swarmIndex.workerByBrainId.get(brainId);
  if (workerMeta) {
    const coordSt = safeStat(workerMeta.coordLogPath);
    const coordBase =
      coordSt && coordSt.isFile()
        ? getBaseSummaryForExistingFile(
            workerMeta.coordLogPath,
            agyDir,
            coordSt,
            swarmIndex,
          )
        : undefined;
    const summary = buildWorkerSummary(
      workerMeta,
      agyDir,
      {
        project: coordBase?.project,
        cwd: coordBase?.cwd,
      },
      swarmIndex,
    );
    return { summary, subagents: [] };
  }

  // Direct invoke_subagent child path
  const directParent = DIRECT_SUBAGENT_PARENTS.get(`${agyDir}::${brainId}`);
  if (directParent) {
    const agentState: SessionSummary["agentState"] =
      Date.now() - base.mtimeMs <= SUBAGENT_WORKING_WINDOW_MS
        ? "working"
        : "idle";
    const summary: SessionSummary = {
      id: encodeSessionId("agy", filePath, agyDir),
      provider: "agy",
      title: cleanTitle(`${directParent.name} · ${base.title}`, directParent.name),
      project: base.project,
      filePath,
      updatedAt: new Date(base.mtimeMs).toISOString(),
      isActive: agentState === "working",
      thinkingCount: base.thinkingCount,
      thinkingChars: base.thinkingChars,
      toolCount: base.toolCount,
      signalCount: base.signalCount,
      subagentCount: 0,
      parentSessionId: encodeSessionId("agy", directParent.coordLogPath, agyDir),
      agentName: directParent.name,
      agentState,
    };
    if (base.cwd) summary.cwd = base.cwd;
    if (base.model) summary.model = base.model;
    if (base.startedAt) summary.startedAt = base.startedAt;
    return { summary, subagents: [] };
  }

  // Coordinator or standalone session
  const swarmInfo = buildCoordinatorSubagents(
    brainId,
    filePath,
    agyDir,
    swarmIndex,
    {
      project: base.project,
      cwd: base.cwd,
      invokedSubagents,
    },
  );

  const effectiveMtimeMs = Math.max(base.mtimeMs, swarmInfo.maxActivityMtimeMs);
  const isActive =
    isActiveFromMtime(base.mtimeMs) || swarmInfo.activeSubagentCount > 0;
  const summary: SessionSummary = {
    id: encodeSessionId("agy", filePath, agyDir),
    provider: "agy",
    title: base.title,
    project: base.project,
    filePath,
    updatedAt: new Date(effectiveMtimeMs).toISOString(),
    isActive,
    thinkingCount: base.thinkingCount,
    thinkingChars: base.thinkingChars,
    toolCount: base.toolCount,
    signalCount: base.signalCount,
    subagentCount: swarmInfo.subagentCount,
  };
  if (base.cwd) summary.cwd = base.cwd;
  if (base.model) summary.model = base.model;
  if (base.startedAt) summary.startedAt = base.startedAt;
  if (swarmInfo.activeSubagentCount > 0) {
    summary.activeSubagentCount = swarmInfo.activeSubagentCount;
    summary.activeSubagentNames = swarmInfo.activeSubagentNames;
  }
  if (swarmInfo.swarmTitle) {
    summary.swarmTitle = swarmInfo.swarmTitle;
  }

  return { summary, subagents: swarmInfo.subagents };
}

export function summarizeAgyFile(
  filePath: string,
  agyDir: string,
): SessionSummary | null {
  const swarmIndex = loadAgySwarmIndex(agyDir);
  const st = safeStat(filePath);
  if (!st || !st.isFile()) {
    const brainId = extractBrainId(filePath, agyDir);
    const workerMeta = swarmIndex.workerByBrainId.get(brainId);
    if (!workerMeta) return null;
    const coordSt = safeStat(workerMeta.coordLogPath);
    const coordBase =
      coordSt && coordSt.isFile()
        ? getBaseSummaryForExistingFile(
            workerMeta.coordLogPath,
            agyDir,
            coordSt,
            swarmIndex,
          )
        : undefined;
    return buildWorkerSummary(
      workerMeta,
      agyDir,
      {
        project: coordBase?.project,
        cwd: coordBase?.cwd,
      },
      swarmIndex,
    );
  }

  const base = getBaseSummaryForExistingFile(filePath, agyDir, st, swarmIndex);
  const cachedState = STATE_CACHE.get(`${agyDir}::${filePath}`);
  return buildAgySummaryWithSwarm(
    filePath,
    agyDir,
    base,
    swarmIndex,
    cachedState?.invokedSubagents,
  ).summary;
}

export function parseAgyFile(
  filePath: string,
  agyDir: string,
): {
  summary: SessionSummary;
  items: TraceItem[];
  byteOffset: number;
  subagents: SessionSummary[];
} | null {
  const swarmIndex = loadAgySwarmIndex(agyDir);
  const st = safeStat(filePath);
  if (!st || !st.isFile()) {
    const brainId = extractBrainId(filePath, agyDir);
    const workerMeta = swarmIndex.workerByBrainId.get(brainId);
    if (!workerMeta) return null;
    const coordSt = safeStat(workerMeta.coordLogPath);
    const coordBase =
      coordSt && coordSt.isFile()
        ? getBaseSummaryForExistingFile(
            workerMeta.coordLogPath,
            agyDir,
            coordSt,
            swarmIndex,
          )
        : undefined;
    return {
      summary: buildWorkerSummary(
        workerMeta,
        agyDir,
        {
          project: coordBase?.project,
          cwd: coordBase?.cwd,
        },
        swarmIndex,
      ),
      items: [],
      byteOffset: 0,
      subagents: [],
    };
  }

  const state = ensureAgyState(filePath, agyDir, st, swarmIndex);
  const base = getBaseSummaryForExistingFile(filePath, agyDir, st, swarmIndex);
  const { summary, subagents } = buildAgySummaryWithSwarm(
    filePath,
    agyDir,
    base,
    swarmIndex,
    state.invokedSubagents,
  );
  normalizeItemTimestamps(state.items, state.startedAt, summary.updatedAt);

  return {
    summary,
    items: state.items.map(cloneTraceItem),
    byteOffset: state.byteOffset,
    subagents,
  };
}

export function readAgyIncremental(
  filePath: string,
  agyDir: string,
  fromByteOffset: number,
): {
  items: TraceItem[];
  summary: SessionSummary;
  byteOffset: number;
  subagents: SessionSummary[];
} | null {
  const swarmIndex = loadAgySwarmIndex(agyDir);
  const st = safeStat(filePath);
  if (!st || !st.isFile()) {
    const brainId = extractBrainId(filePath, agyDir);
    const workerMeta = swarmIndex.workerByBrainId.get(brainId);
    if (!workerMeta) return null;
    const coordSt = safeStat(workerMeta.coordLogPath);
    const coordBase =
      coordSt && coordSt.isFile()
        ? getBaseSummaryForExistingFile(
            workerMeta.coordLogPath,
            agyDir,
            coordSt,
            swarmIndex,
          )
        : undefined;
    return {
      items: [],
      summary: buildWorkerSummary(
        workerMeta,
        agyDir,
        {
          project: coordBase?.project,
          cwd: coordBase?.cwd,
        },
        swarmIndex,
      ),
      byteOffset: 0,
      subagents: [],
    };
  }

  const cacheKey = `${agyDir}::${filePath}`;
  let state = STATE_CACHE.get(cacheKey);
  let deltaItems: TraceItem[] = [];

  if (state && state.byteOffset === fromByteOffset && st.size >= fromByteOffset) {
    if (st.size > fromByteOffset) {
      const chunk = readCompleteLinesFromOffset(filePath, fromByteOffset);
      deltaItems = applyAgyLines(state, chunk.lines, swarmIndex);
      state.byteOffset = chunk.nextByteOffset;
      state.mtimeMs = chunk.mtimeMs;
    } else {
      state.mtimeMs = st.mtimeMs;
    }
  } else {
    state = {
      filePath,
      rootDir: agyDir,
      byteOffset: 0,
      mtimeMs: st.mtimeMs,
      lineIndex: 0,
      items: [],
      pendingToolQueue: [],
      invokedSubagentNames: new Map(),
      invokedSubagents: new Map(),
      detectedSubagent: false,
      sawCoordinatorSwarmControl: false,
      sawUserInputBeforeParentMessage: false,
      lastToolWasSwarmWait: false,
      itemIds: new Set(),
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
      applyAgyLines(state, prefixLines, swarmIndex);
      state.byteOffset = read;

      const chunk = readCompleteLinesFromOffset(filePath, read);
      deltaItems = applyAgyLines(state, chunk.lines, swarmIndex);
      state.byteOffset = chunk.nextByteOffset;
      state.mtimeMs = chunk.mtimeMs;
    } else {
      const chunk = readCompleteLinesFromOffset(filePath, 0);
      deltaItems = applyAgyLines(state, chunk.lines, swarmIndex);
      state.byteOffset = chunk.nextByteOffset;
      state.mtimeMs = chunk.mtimeMs;
    }
  }

  putStateCache(cacheKey, state);
  const base = getBaseSummaryForExistingFile(filePath, agyDir, st, swarmIndex);
  const { summary, subagents } = buildAgySummaryWithSwarm(
    filePath,
    agyDir,
    base,
    swarmIndex,
    state.invokedSubagents,
  );
  normalizeItemTimestamps(state.items, state.startedAt, summary.updatedAt);

  return {
    items: deltaItems.map(cloneTraceItem),
    summary,
    byteOffset: state.byteOffset,
    subagents,
  };
}
