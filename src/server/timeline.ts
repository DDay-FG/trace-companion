import { statSync, watch, type FSWatcher } from "node:fs";
import { redactTimelineResponse } from "../shared/redact.ts";
import type {
  HerdrSnapshotResponse,
  Provider,
  RedactionOptions,
  SessionDetail,
  SessionSummary,
  TimelineEvent,
  TimelineLane,
  TimelineResponse,
  ToolEvent,
  TraceItem,
} from "../shared/types.ts";
import { SUBAGENT_WORKING_WINDOW_MS } from "../parsers/common.ts";
import { resolveAuxiliaryWatchPaths } from "./watcher.ts";

export interface TimelineDataSource {
  listSessions(opts?: {
    provider?: Provider;
    q?: string;
    limit?: number;
    includeSubagents?: boolean;
    redaction?: RedactionOptions;
  }): Promise<SessionSummary[]> | SessionSummary[];
  readSession(
    id: string,
    opts?: { redaction?: RedactionOptions },
  ): Promise<SessionDetail | null> | SessionDetail | null;
  resolveWatchPath?(id: string): string | null;
}

export type TimelineStreamOptions = {
  throttleMs?: number;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  activityRecheckMs?: number;
};

type SortableEvent = {
  event: TimelineEvent;
  laneIdx: number;
  itemIdx: number;
};

const PREFERRED_PROVIDERS: Provider[] = [
  "claude",
  "codex",
  "agy",
  "grok",
  "teamup",
];

const encoder = new TextEncoder();

function formatSseEvent(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function parseIsoMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function resolveItemTimestampMs(
  item: TraceItem,
  fallbackMs: number,
): number {
  if (
    typeof item.timestampMs === "number" &&
    Number.isFinite(item.timestampMs) &&
    item.timestampMs > 0
  ) {
    return item.timestampMs;
  }
  const fromIso = parseIsoMs(item.timestamp);
  if (fromIso !== null) return fromIso;
  return fallbackMs;
}

function resolveToolEndMs(tool: ToolEvent | undefined, startMs: number): number {
  const toolStart = parseIsoMs(tool?.timestamp) ?? startMs;
  const duration =
    tool && typeof tool.durationMs === "number" && tool.durationMs > 0
      ? tool.durationMs
      : 0;
  return Math.max(startMs, toolStart + duration);
}

/**
 * Pure chronological merger that turns parallel SessionDetail traces into a
 * single time-anchored TimelineResponse with associated commands grouped onto
 * their parent thinking blocks and clear human vs agent/inter-agent typing.
 */
export function buildTimeline(details: SessionDetail[]): TimelineResponse {
  const lanes: TimelineLane[] = details.map((detail) => {
    const s = detail.summary;
    return {
      sessionId: s.id,
      provider: s.provider,
      title: s.title,
      project: s.project,
      ...(s.model ? { model: s.model } : {}),
      isActive: s.isActive,
      updatedAt: s.updatedAt,
      thinkingCount: s.thinkingCount,
      signalCount: s.signalCount,
    };
  });

  const sortable: SortableEvent[] = [];

  for (let laneIdx = 0; laneIdx < details.length; laneIdx++) {
    const detail = details[laneIdx]!;
    const s = detail.summary;
    const baseMs =
      parseIsoMs(s.startedAt) ?? parseIsoMs(s.updatedAt) ?? Date.now();
    let lastTsMs = baseMs;
    let activeThinking: TimelineEvent | null = null;

    for (let itemIdx = 0; itemIdx < detail.items.length; itemIdx++) {
      const item = detail.items[itemIdx]!;
      const tsMs = resolveItemTimestampMs(item, lastTsMs + 1);
      lastTsMs = Math.max(lastTsMs, tsMs);
      const eventId = `${s.id}:${item.id}`;
      const model = item.model ?? s.model;

      if (item.kind === "thinking") {
        const event: TimelineEvent = {
          id: eventId,
          sessionId: s.id,
          provider: s.provider,
          sessionTitle: s.title,
          ...(model ? { model } : {}),
          kind: "thinking",
          ...(item.timestamp ? { timestamp: item.timestamp } : {}),
          timestampMs: tsMs,
          text: item.text,
          charCount: item.charCount,
          ...(item.signals && item.signals.length > 0
            ? { signals: item.signals }
            : {}),
          ...(item.origin ? { origin: item.origin } : {}),
          ...(item.interAgent ? { interAgent: item.interAgent } : {}),
          ...(item.opaqueReason ? { opaqueReason: item.opaqueReason } : {}),
        };
        sortable.push({ event, laneIdx, itemIdx });
        activeThinking = event;
        continue;
      }

      if (item.kind === "tool") {
        if (item.interAgent) {
          const text =
            item.interAgent.summary ||
            item.tool?.summary ||
            item.text ||
            item.tool?.name ||
            "Inter-agent call";
          const endMs = resolveToolEndMs(item.tool, tsMs);
          const event: TimelineEvent = {
            id: eventId,
            sessionId: s.id,
            provider: s.provider,
            sessionTitle: s.title,
            ...(model ? { model } : {}),
            kind: "inter-agent",
            ...(item.timestamp ? { timestamp: item.timestamp } : {}),
            timestampMs: tsMs,
            ...(endMs > tsMs ? { endTimestampMs: endMs } : {}),
            text,
            charCount: text.length,
            origin: item.origin ?? "agent",
            interAgent: item.interAgent,
            ...(item.tool ? { tool: item.tool } : {}),
          };
          sortable.push({ event, laneIdx, itemIdx });
          continue;
        }

        if (activeThinking && item.tool) {
          if (!activeThinking.associatedTools) {
            activeThinking.associatedTools = [];
          }
          activeThinking.associatedTools.push(item.tool);
          const toolEndMs = resolveToolEndMs(item.tool, tsMs);
          activeThinking.endTimestampMs = Math.max(
            activeThinking.endTimestampMs ?? activeThinking.timestampMs,
            toolEndMs,
            tsMs,
          );
          continue;
        }

        const text =
          item.text || item.tool?.summary || item.tool?.name || "Tool";
        const endMs = resolveToolEndMs(item.tool, tsMs);
        const event: TimelineEvent = {
          id: eventId,
          sessionId: s.id,
          provider: s.provider,
          sessionTitle: s.title,
          ...(model ? { model } : {}),
          kind: "tool",
          ...(item.timestamp ? { timestamp: item.timestamp } : {}),
          timestampMs: tsMs,
          ...(endMs > tsMs ? { endTimestampMs: endMs } : {}),
          text,
          charCount: text.length,
          ...(item.tool ? { tool: item.tool } : {}),
        };
        sortable.push({ event, laneIdx, itemIdx });
        continue;
      }

      if (item.kind === "user") {
        activeThinking = null;
        const origin = item.origin ?? "human";
        const kind =
          origin === "subagent"
            ? "subagent-prompt"
            : origin === "agent"
              ? "agent-prompt"
              : origin === "system"
                ? item.interAgent
                  ? "inter-agent"
                  : "agent-prompt"
                : "human-prompt";
        const subagentLabel = item.subagentLabel ?? (origin === "subagent" ? item.subagentId : undefined);
        const event: TimelineEvent = {
          id: eventId,
          sessionId: s.id,
          provider: s.provider,
          sessionTitle: s.title,
          ...(model ? { model } : {}),
          kind,
          ...(item.timestamp ? { timestamp: item.timestamp } : {}),
          timestampMs: tsMs,
          text: item.text,
          charCount: item.charCount,
          origin,
          ...(subagentLabel ? { subagentLabel } : {}),
          ...(item.interAgent ? { interAgent: item.interAgent } : {}),
        };
        sortable.push({ event, laneIdx, itemIdx });
        continue;
      }

      if (item.kind === "assistant") {
        activeThinking = null;
        const event: TimelineEvent = {
          id: eventId,
          sessionId: s.id,
          provider: s.provider,
          sessionTitle: s.title,
          ...(model ? { model } : {}),
          kind: item.interAgent ? "inter-agent" : "assistant",
          ...(item.timestamp ? { timestamp: item.timestamp } : {}),
          timestampMs: tsMs,
          text: item.text,
          charCount: item.charCount,
          ...(item.origin ? { origin: item.origin } : {}),
          ...(item.interAgent ? { interAgent: item.interAgent } : {}),
        };
        sortable.push({ event, laneIdx, itemIdx });
        continue;
      }

      if (item.kind === "system") {
        activeThinking = null;
        if (item.origin === "subagent") {
          const subagentLabel = item.subagentLabel ?? item.subagentId;
          const event: TimelineEvent = {
            id: eventId,
            sessionId: s.id,
            provider: s.provider,
            sessionTitle: s.title,
            ...(model ? { model } : {}),
            kind: "subagent-prompt",
            ...(item.timestamp ? { timestamp: item.timestamp } : {}),
            timestampMs: tsMs,
            text: item.text,
            charCount: item.charCount,
            origin: "subagent",
            ...(subagentLabel ? { subagentLabel } : {}),
            ...(item.interAgent ? { interAgent: item.interAgent } : {}),
          };
          sortable.push({ event, laneIdx, itemIdx });
        } else if (item.interAgent) {
          const event: TimelineEvent = {
            id: eventId,
            sessionId: s.id,
            provider: s.provider,
            sessionTitle: s.title,
            ...(model ? { model } : {}),
            kind: "inter-agent",
            ...(item.timestamp ? { timestamp: item.timestamp } : {}),
            timestampMs: tsMs,
            text: item.text,
            charCount: item.charCount,
            origin: item.origin ?? "agent",
            interAgent: item.interAgent,
          };
          sortable.push({ event, laneIdx, itemIdx });
        } else if (item.origin === "agent" || item.subagentId) {
          const event: TimelineEvent = {
            id: eventId,
            sessionId: s.id,
            provider: s.provider,
            sessionTitle: s.title,
            ...(model ? { model } : {}),
            kind: "inter-agent",
            ...(item.timestamp ? { timestamp: item.timestamp } : {}),
            timestampMs: tsMs,
            text: item.text,
            charCount: item.charCount,
            origin: item.origin ?? "agent",
            ...(item.subagentId
              ? {
                  interAgent: {
                    channel: "subagent",
                    fromAgent: item.subagentId,
                    toAgent: s.provider,
                  },
                }
              : {}),
          };
          sortable.push({ event, laneIdx, itemIdx });
        }
      }
    }
  }

  sortable.sort((a, b) => {
    if (a.event.timestampMs !== b.event.timestampMs) {
      return a.event.timestampMs - b.event.timestampMs;
    }
    if (a.laneIdx !== b.laneIdx) {
      return a.laneIdx - b.laneIdx;
    }
    return a.itemIdx - b.itemIdx;
  });

  const events = sortable.map((entry) => entry.event);
  let minTimestampMs = 0;
  let maxTimestampMs = 0;
  if (events.length > 0) {
    minTimestampMs = events[0]!.timestampMs;
    maxTimestampMs = events[0]!.endTimestampMs ?? events[0]!.timestampMs;
    for (const ev of events) {
      if (ev.timestampMs < minTimestampMs) minTimestampMs = ev.timestampMs;
      const endMs = ev.endTimestampMs ?? ev.timestampMs;
      if (endMs > maxTimestampMs) maxTimestampMs = endMs;
    }
  }

  return {
    lanes,
    events,
    minTimestampMs,
    maxTimestampMs,
    updatedAt: new Date().toISOString(),
  };
}

export async function selectDefaultTimelineIds(
  dataSource: TimelineDataSource,
  getHerdrSnapshot?: () => Promise<HerdrSnapshotResponse | null>,
  maxSessions = 4,
): Promise<string[]> {
  const [sessions, herdr] = await Promise.all([
    Promise.resolve(
      dataSource.listSessions({
        redaction: { enabled: false },
        limit: 150,
      }),
    ),
    getHerdrSnapshot
      ? getHerdrSnapshot().catch(() => null)
      : Promise.resolve(null),
  ]);

  if (sessions.length === 0) return [];
  const topLevel = sessions.filter((s) => !s.parentSessionId);
  const pool = topLevel.length > 0 ? topLevel : sessions;
  const byId = new Map(pool.map((s) => [s.id, s]));

  const pickedIds: string[] = [];
  const pickedSet = new Set<string>();
  const pickedProviders = new Set<Provider>();

  // 1. Prefer live herdr-matched sessions for distinct providers (focused/working first)
  if (herdr?.available && herdr.panes.length > 0) {
    const sortedPanes = herdr.panes
      .filter((p) => p.provider !== "unknown" && p.matchedSessionId)
      .slice()
      .sort((a, b) => {
        if (a.focused !== b.focused) return a.focused ? -1 : 1;
        const aWork = a.status === "working" ? 1 : 0;
        const bWork = b.status === "working" ? 1 : 0;
        if (aWork !== bWork) return bWork - aWork;
        const aSess = a.matchedSessionId ? byId.get(a.matchedSessionId) : undefined;
        const bSess = b.matchedSessionId ? byId.get(b.matchedSessionId) : undefined;
        return (bSess?.thinkingCount ?? 0) - (aSess?.thinkingCount ?? 0);
      });

    for (const pane of sortedPanes) {
      if (pickedIds.length >= maxSessions) break;
      const prov = pane.provider;
      if (prov === "unknown" || pickedProviders.has(prov)) continue;
      const sid = pane.matchedSessionId;
      if (!sid || pickedSet.has(sid) || !byId.has(sid)) continue;
      pickedIds.push(sid);
      pickedSet.add(sid);
      pickedProviders.add(prov);
    }
  }

  // 2. Fill remaining distinct providers in canonical priority order (preferring thinking traces)
  for (const prov of PREFERRED_PROVIDERS) {
    if (pickedIds.length >= maxSessions) break;
    if (pickedProviders.has(prov)) continue;
    const withThinking = pool.find(
      (s) => s.provider === prov && s.thinkingCount > 0 && !pickedSet.has(s.id),
    );
    const fallback = pool.find(
      (s) => s.provider === prov && !pickedSet.has(s.id),
    );
    const chosen = withThinking ?? fallback;
    if (chosen) {
      pickedIds.push(chosen.id);
      pickedSet.add(chosen.id);
      pickedProviders.add(prov);
    }
  }

  return pickedIds;
}

function subagentRank(s: SessionSummary): number {
  if (s.agentState === "working" || s.isActive) return 3;
  if (s.agentState === "waiting") return 2;
  if (s.agentState === "killed") return 0;
  return 1;
}

export async function expandSwarmSessionIds(
  baseIds: string[],
  dataSource: TimelineDataSource,
  maxSubagents = 4,
): Promise<string[]> {
  const expanded: string[] = [];
  const seen = new Set<string>();

  for (const id of baseIds) {
    if (!seen.has(id)) {
      seen.add(id);
      expanded.push(id);
    }

    const detail = await Promise.resolve(
      dataSource.readSession(id, { redaction: { enabled: false } }),
    );
    if (!detail || detail.subagents.length === 0) continue;

    const nonKilled = detail.subagents.filter(
      (s) => s.agentState !== "killed",
    );
    const pool = nonKilled.length > 0 ? nonKilled : detail.subagents;
    const ranked = pool.slice().sort((a, b) => {
      const rankDiff = subagentRank(b) - subagentRank(a);
      if (rankDiff !== 0) return rankDiff;
      const timeDiff = (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
      if (timeDiff !== 0) return timeDiff;
      return b.thinkingCount - a.thinkingCount;
    });

    let addedForCoord = 0;
    for (const sub of ranked) {
      if (addedForCoord >= maxSubagents || expanded.length >= 6) break;
      if (!seen.has(sub.id)) {
        seen.add(sub.id);
        expanded.push(sub.id);
        addedForCoord++;
      }
    }
  }

  return expanded;
}

export async function selectDefaultSwarmCoordinatorIds(
  dataSource: TimelineDataSource,
  getHerdrSnapshot?: () => Promise<HerdrSnapshotResponse | null>,
): Promise<string[]> {
  const [sessions, herdr] = await Promise.all([
    Promise.resolve(
      dataSource.listSessions({
        redaction: { enabled: false },
        limit: 150,
      }),
    ),
    getHerdrSnapshot
      ? getHerdrSnapshot().catch(() => null)
      : Promise.resolve(null),
  ]);

  const topLevel = sessions.filter((s) => !s.parentSessionId);
  const byId = new Map(topLevel.map((s) => [s.id, s]));

  if (herdr?.available && herdr.panes.length > 0) {
    const swarmPanes = herdr.panes
      .filter((p) => {
        if (!p.matchedSessionId) return false;
        const s = byId.get(p.matchedSessionId);
        return Boolean(
          s && ((s.activeSubagentCount ?? 0) > 0 || s.subagentCount > 0),
        );
      })
      .sort((a, b) => {
        if (a.focused !== b.focused) return a.focused ? -1 : 1;
        return (b.activeSubagentCount ?? 0) - (a.activeSubagentCount ?? 0);
      });
    if (swarmPanes[0]?.matchedSessionId) {
      return [swarmPanes[0].matchedSessionId];
    }
  }

  const activeSwarm = topLevel.find((s) => (s.activeSubagentCount ?? 0) > 0);
  if (activeSwarm) return [activeSwarm.id];

  const anySwarm = topLevel.find((s) => s.subagentCount > 0);
  if (anySwarm) return [anySwarm.id];

  return selectDefaultTimelineIds(dataSource, getHerdrSnapshot, 4);
}

export async function loadTimelineResponse(
  sessionIds: string[],
  redaction: RedactionOptions,
  dataSource: TimelineDataSource,
): Promise<{ timeline: TimelineResponse; details: SessionDetail[] }> {
  const loaded = await Promise.all(
    sessionIds.map((id) =>
      Promise.resolve(
        dataSource.readSession(id, { redaction: { enabled: false } }),
      ),
    ),
  );
  const details = loaded.filter((d): d is SessionDetail => d !== null);
  const rawTimeline = buildTimeline(details);
  const timeline = redaction.enabled
    ? redactTimelineResponse(rawTimeline, redaction)
    : rawTimeline;
  return { timeline, details };
}

function computeTimelineSignature(
  timeline: TimelineResponse,
  details: SessionDetail[],
): string {
  const offsets = details.map((d) => `${d.summary.id}:${d.byteOffset}:${d.items.length}`);
  const lastEvent = timeline.events[timeline.events.length - 1];
  let totalTools = 0;
  let totalChars = 0;
  for (const ev of timeline.events) {
    totalChars += ev.charCount;
    totalTools += ev.associatedTools?.length ?? 0;
  }
  return JSON.stringify({
    offsets,
    lanes: timeline.lanes.map((l) => `${l.sessionId}:${l.isActive}:${l.thinkingCount}:${l.signalCount}`),
    eventCount: timeline.events.length,
    totalTools,
    totalChars,
    lastId: lastEvent?.id ?? null,
    maxTs: timeline.maxTimestampMs,
  });
}

export class TimelineStreamManager {
  private readonly throttleMs: number;
  private readonly pollIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly activityRecheckMs: number;
  private readonly activeCleanups = new Set<() => void>();
  private readonly activeWatchers = new Set<FSWatcher>();

  constructor(opts: TimelineStreamOptions = {}) {
    this.throttleMs = opts.throttleMs ?? 250;
    this.pollIntervalMs = opts.pollIntervalMs ?? 450;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 15_000;
    this.activityRecheckMs = opts.activityRecheckMs ?? SUBAGENT_WORKING_WINDOW_MS;
  }

  get activeCount(): number {
    return this.activeCleanups.size;
  }

  get watchedFileCount(): number {
    return this.activeWatchers.size;
  }

  closeAll(): void {
    for (const cleanup of Array.from(this.activeCleanups)) {
      cleanup();
    }
  }

  async createStreamResponse(
    req: Request,
    baseSessionIds: string[],
    redaction: RedactionOptions,
    dataSource: TimelineDataSource,
    opts?: { expandSwarm?: boolean },
  ): Promise<Response> {
    const expandSwarm = Boolean(opts?.expandSwarm);
    let currentSessionIds = expandSwarm
      ? await expandSwarmSessionIds(baseSessionIds, dataSource)
      : baseSessionIds.slice();

    const initialLoad = await loadTimelineResponse(
      currentSessionIds,
      redaction,
      dataSource,
    );
    let lastSig = computeTimelineSignature(
      initialLoad.timeline,
      initialLoad.details,
    );

    // A session stops being active because time passes, and no file changes then. While
    // a lane shows as active, load the timeline again after this time.
    const nextRecheckMs = (timeline: TimelineResponse): number =>
      timeline.lanes.some((lane) => lane.isActive)
        ? Date.now() + this.activityRecheckMs
        : Infinity;
    let recheckAtMs = nextRecheckMs(initialLoad.timeline);

    const lastFileStats = new Map<string, string>();
    const desiredWatchPaths = new Set<string>();

    const recordStat = (filePath: string): string => {
      try {
        const st = statSync(filePath);
        return `${st.size}:${st.mtimeMs}`;
      } catch {
        return "missing";
      }
    };

    const computeDesiredWatchPaths = (
      sessionIds: string[],
      details: SessionDetail[],
    ): Set<string> => {
      const paths = new Set<string>();
      const providerById = new Map(
        details.map((d) => [d.summary.id, d.summary.provider]),
      );
      for (const sid of sessionIds) {
        const resolved = dataSource.resolveWatchPath
          ? dataSource.resolveWatchPath(sid)
          : null;
        if (resolved) {
          paths.add(resolved);
          if (expandSwarm && baseSessionIds.includes(sid)) {
            const prov = providerById.get(sid);
            if (prov) {
              for (const aux of resolveAuxiliaryWatchPaths(resolved, prov)) {
                paths.add(aux);
              }
            }
          }
        }
      }
      return paths;
    };

    let closed = false;
    let rebuilding = false;
    let pendingRebuild = false;
    let throttleTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null =
      null;
    const localWatchers = new Map<string, FSWatcher>();

    const closeWatcherForPath = (filePath: string) => {
      const existing = localWatchers.get(filePath);
      if (existing) {
        localWatchers.delete(filePath);
        this.activeWatchers.delete(existing);
        try {
          existing.close();
        } catch {
          // Ignore close errors
        }
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;

      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      for (const filePath of Array.from(localWatchers.keys())) {
        closeWatcherForPath(filePath);
      }
      req.signal.removeEventListener("abort", cleanup);
      this.activeCleanups.delete(cleanup);

      if (streamController) {
        try {
          streamController.close();
        } catch {
          // Ignore already-closed stream
        }
        streamController = null;
      }
    };

    const enqueueSafe = (chunk: Uint8Array): boolean => {
      if (closed || !streamController) return false;
      try {
        streamController.enqueue(chunk);
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    const attachWatcherForPath = (filePath: string) => {
      if (closed) return;
      closeWatcherForPath(filePath);
      try {
        const w = watch(filePath, { persistent: false }, (eventType) => {
          if (closed) return;
          if (eventType === "rename") {
            setTimeout(() => attachWatcherForPath(filePath), 60);
          }
          lastFileStats.set(filePath, recordStat(filePath));
          scheduleThrottledRebuild();
        });
        w.on("error", () => {
          closeWatcherForPath(filePath);
        });
        localWatchers.set(filePath, w);
        this.activeWatchers.add(w);
      } catch {
        // Polling fallback handles missing/unwatchable paths
      }
    };

    const syncWatchers = (sessionIds: string[], details: SessionDetail[]) => {
      if (closed) return;
      const nextPaths = computeDesiredWatchPaths(sessionIds, details);
      for (const existingPath of Array.from(desiredWatchPaths)) {
        if (!nextPaths.has(existingPath)) {
          desiredWatchPaths.delete(existingPath);
          lastFileStats.delete(existingPath);
          closeWatcherForPath(existingPath);
        }
      }
      for (const filePath of nextPaths) {
        desiredWatchPaths.add(filePath);
        if (!lastFileStats.has(filePath)) {
          lastFileStats.set(filePath, recordStat(filePath));
        }
        if (!localWatchers.has(filePath)) {
          attachWatcherForPath(filePath);
        }
      }
    };

    const runRebuild = async () => {
      if (closed) return;
      try {
        if (expandSwarm) {
          currentSessionIds = await expandSwarmSessionIds(
            baseSessionIds,
            dataSource,
          );
          if (closed) return;
        }
        const nextLoad = await loadTimelineResponse(
          currentSessionIds,
          redaction,
          dataSource,
        );
        if (closed) return;
        syncWatchers(currentSessionIds, nextLoad.details);
        recheckAtMs = nextRecheckMs(nextLoad.timeline);
        const nextSig = computeTimelineSignature(
          nextLoad.timeline,
          nextLoad.details,
        );
        if (nextSig !== lastSig) {
          lastSig = nextSig;
          enqueueSafe(formatSseEvent("timeline", nextLoad.timeline));
        }
      } catch {
        // Transient read errors while file is mid-write retry on next change/poll
      }
    };

    const triggerRebuild = () => {
      if (closed) return;
      if (rebuilding) {
        pendingRebuild = true;
        return;
      }
      rebuilding = true;
      void runRebuild().finally(() => {
        rebuilding = false;
        if (pendingRebuild && !closed) {
          pendingRebuild = false;
          triggerRebuild();
        }
      });
    };

    const scheduleThrottledRebuild = () => {
      if (closed || throttleTimer) return;
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        triggerRebuild();
      }, this.throttleMs);
    };

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        streamController = controller;
        this.activeCleanups.add(cleanup);

        if (req.signal.aborted) {
          cleanup();
          return;
        }
        req.signal.addEventListener("abort", cleanup, { once: true });

        if (!enqueueSafe(formatSseEvent("timeline", initialLoad.timeline))) {
          return;
        }

        syncWatchers(currentSessionIds, initialLoad.details);

        pollTimer = setInterval(() => {
          if (closed) return;
          if (desiredWatchPaths.size === 0) {
            // Mock / non-file data sources: check directly
            triggerRebuild();
            return;
          }
          let changed = false;
          for (const filePath of desiredWatchPaths) {
            const nextStat = recordStat(filePath);
            if (nextStat !== lastFileStats.get(filePath)) {
              lastFileStats.set(filePath, nextStat);
              changed = true;
            }
          }
          if (changed || Date.now() >= recheckAtMs) {
            scheduleThrottledRebuild();
          }
        }, this.pollIntervalMs);

        heartbeatTimer = setInterval(() => {
          enqueueSafe(formatSseEvent("heartbeat", { ts: Date.now() }));
        }, this.heartbeatIntervalMs);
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
