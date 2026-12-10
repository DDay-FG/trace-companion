import { existsSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import type {
  Provider,
  RedactionOptions,
  SessionDetail,
  SessionSummary,
  TraceItem,
} from "../shared/types.ts";

export type IncrementalUpdate = {
  items: TraceItem[];
  summary?: SessionSummary;
  subagents?: SessionSummary[];
  byteOffset: number;
};

export interface StreamDataSource {
  readSession(
    id: string,
    opts?: { redaction?: RedactionOptions },
  ): Promise<SessionDetail | null> | SessionDetail | null;
  readIncremental(
    id: string,
    fromByteOffset: number,
    opts?: { redaction?: RedactionOptions },
  ): Promise<IncrementalUpdate | null> | IncrementalUpdate | null;
  resolveWatchPath?(id: string): string | null;
}

export type StreamManagerOptions = {
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  debounceMs?: number;
};

const encoder = new TextEncoder();

function formatSseEvent(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function summaryChanged(
  prev: SessionSummary,
  next: SessionSummary | undefined,
): boolean {
  if (!next) return false;
  return (
    prev.updatedAt !== next.updatedAt ||
    prev.isActive !== next.isActive ||
    prev.thinkingCount !== next.thinkingCount ||
    prev.thinkingChars !== next.thinkingChars ||
    prev.toolCount !== next.toolCount ||
    prev.signalCount !== next.signalCount ||
    prev.subagentCount !== next.subagentCount ||
    prev.activeSubagentCount !== next.activeSubagentCount ||
    prev.agentState !== next.agentState ||
    prev.swarmTitle !== next.swarmTitle ||
    (prev.activeSubagentNames ?? []).join("\0") !==
      (next.activeSubagentNames ?? []).join("\0") ||
    prev.title !== next.title
  );
}

function subagentsSignature(subagents: SessionSummary[] | undefined): string {
  if (!subagents || subagents.length === 0) return "[]";
  return JSON.stringify(
    subagents.map((s) => [
      s.id,
      s.agentName ?? "",
      s.agentState ?? "",
      s.isActive,
      s.thinkingCount,
      s.thinkingChars,
      s.toolCount,
      s.signalCount,
      s.updatedAt,
      s.title,
    ]),
  );
}

export function resolveAuxiliaryWatchPaths(
  watchPath: string | null,
  provider: Provider,
): string[] {
  if (!watchPath) return [];
  const targets: string[] = [];

  if (provider === "agy") {
    // watchPath is <brainDir>/.system_generated/logs/transcript[_full].jsonl
    const logsDir = dirname(watchPath);
    const sysGenDir = dirname(logsDir);
    const swarmDir = join(sysGenDir, "swarm");
    const membersPath = join(swarmDir, "members.json");
    const boardPath = join(swarmDir, "board.jsonl");
    if (existsSync(membersPath)) targets.push(membersPath);
    if (existsSync(boardPath)) targets.push(boardPath);
    if (existsSync(swarmDir)) {
      targets.push(swarmDir);
    } else if (existsSync(sysGenDir)) {
      targets.push(sysGenDir);
    }
  } else if (provider === "claude") {
    // watchPath is <projectDir>/<sessionId>.jsonl (skip if already inside subagents/)
    const parentDir = dirname(watchPath);
    if (basename(parentDir) !== "subagents" && watchPath.endsWith(".jsonl")) {
      const stem = basename(watchPath, ".jsonl");
      const sessionDir = join(parentDir, stem);
      const subagentsDir = join(sessionDir, "subagents");
      if (existsSync(subagentsDir)) {
        targets.push(subagentsDir);
      } else if (existsSync(sessionDir)) {
        targets.push(sessionDir);
      }
    }
  } else if (provider === "codex") {
    // Codex spawns sibling rollout-*.jsonl files in the same day directory
    const dayDir = dirname(watchPath);
    if (existsSync(dayDir)) {
      targets.push(dayDir);
    }
  }

  return targets;
}

export class StreamManager {
  private readonly pollIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly debounceMs: number;
  private readonly activeCleanups = new Set<() => void>();

  constructor(opts: StreamManagerOptions = {}) {
    this.pollIntervalMs = opts.pollIntervalMs ?? 350;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 15_000;
    this.debounceMs = opts.debounceMs ?? 25;
  }

  get activeCount(): number {
    return this.activeCleanups.size;
  }

  closeAll(): void {
    const cleanups = Array.from(this.activeCleanups);
    for (const cleanup of cleanups) {
      cleanup();
    }
  }

  async createStreamResponse(
    req: Request,
    sessionId: string,
    redaction: RedactionOptions,
    dataSource: StreamDataSource,
  ): Promise<Response | null> {
    const initial = await dataSource.readSession(sessionId, { redaction });
    if (!initial) {
      return null;
    }

    const watchPath = dataSource.resolveWatchPath
      ? dataSource.resolveWatchPath(sessionId)
      : redaction.enabled
        ? null
        : initial.summary.filePath;
    const provider = initial.summary.provider;

    let currentOffset = initial.byteOffset;
    let currentSummary = initial.summary;
    let currentSubagentsSig = subagentsSignature(initial.subagents);
    let closed = false;
    let checking = false;
    let pendingCheck = false;
    let auxChangedPending = false;
    let watcher: FSWatcher | null = null;
    const auxWatchers = new Map<string, FSWatcher>();
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null =
      null;

    const closeAuxWatcher = (targetPath: string) => {
      const existing = auxWatchers.get(targetPath);
      if (existing) {
        auxWatchers.delete(targetPath);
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

      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors on already-closed watchers
        }
        watcher = null;
      }
      for (const targetPath of Array.from(auxWatchers.keys())) {
        closeAuxWatcher(targetPath);
      }
      req.signal.removeEventListener("abort", cleanup);
      this.activeCleanups.delete(cleanup);

      if (streamController) {
        try {
          streamController.close();
        } catch {
          // Ignore if already closed or errored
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

    const attachWatcher = () => {
      if (closed || !watchPath) return;
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore
        }
        watcher = null;
      }
      try {
        watcher = watch(watchPath, { persistent: false }, (eventType) => {
          if (closed) return;
          if (eventType === "rename") {
            setTimeout(() => attachWatcher(), 50);
          }
          scheduleCheck(false);
        });
        watcher.on("error", () => {
          if (watcher) {
            try {
              watcher.close();
            } catch {
              // Ignore
            }
            watcher = null;
          }
        });
      } catch {
        watcher = null;
      }
    };

    const syncAuxWatchers = () => {
      if (closed || !watchPath) return;
      const desired = new Set(resolveAuxiliaryWatchPaths(watchPath, provider));
      for (const existingPath of Array.from(auxWatchers.keys())) {
        if (!desired.has(existingPath)) {
          closeAuxWatcher(existingPath);
        }
      }
      for (const targetPath of desired) {
        if (auxWatchers.has(targetPath)) continue;
        try {
          const w = watch(targetPath, { persistent: false }, (eventType) => {
            if (closed) return;
            if (eventType === "rename") {
              closeAuxWatcher(targetPath);
              setTimeout(() => syncAuxWatchers(), 50);
            }
            scheduleCheck(true);
          });
          w.on("error", () => {
            closeAuxWatcher(targetPath);
          });
          auxWatchers.set(targetPath, w);
        } catch {
          // Polling fallback handles missing/unwatchable aux paths
        }
      }
    };

    const runCheck = async (forceSubagentCheck: boolean) => {
      if (closed) return;
      try {
        const update = await dataSource.readIncremental(
          sessionId,
          currentOffset,
          { redaction },
        );
        if (closed) return;

        let nextItems: TraceItem[] = update?.items ?? [];
        let nextSummary: SessionSummary | undefined = update?.summary;
        let nextSubagents: SessionSummary[] | undefined = update?.subagents;
        let nextOffset = update?.byteOffset ?? currentOffset;

        // If an auxiliary swarm/subagent file changed and readIncremental didn't return subagents,
        // fall back to readSession so live swarm state always propagates.
        if (forceSubagentCheck && nextSubagents === undefined) {
          const full = await dataSource.readSession(sessionId, { redaction });
          if (closed) return;
          if (full) {
            nextSubagents = full.subagents;
            nextSummary = full.summary;
          }
        }

        const hasItems = nextItems.length > 0;
        const hasSummaryChange = summaryChanged(currentSummary, nextSummary);
        const nextSubagentsSig =
          nextSubagents !== undefined
            ? subagentsSignature(nextSubagents)
            : null;
        const hasSubagentsChange =
          nextSubagentsSig !== null && nextSubagentsSig !== currentSubagentsSig;

        if (nextOffset !== currentOffset) {
          currentOffset = nextOffset;
        }
        if (nextSummary) {
          currentSummary = nextSummary;
        }
        if (nextSubagentsSig !== null) {
          currentSubagentsSig = nextSubagentsSig;
        }

        if (hasItems) {
          const payload: {
            items: TraceItem[];
            summary: SessionSummary;
            byteOffset: number;
            subagents?: SessionSummary[];
          } = {
            items: nextItems,
            summary: currentSummary,
            byteOffset: currentOffset,
          };
          if (nextSubagents !== undefined) {
            payload.subagents = nextSubagents;
          }
          enqueueSafe(formatSseEvent("append", payload));
        }

        if (hasSubagentsChange && nextSubagents !== undefined) {
          enqueueSafe(
            formatSseEvent("subagents", {
              subagents: nextSubagents,
              summary: currentSummary,
            }),
          );
        }

        if ((!hasItems && hasSummaryChange) || hasSubagentsChange) {
          enqueueSafe(formatSseEvent("summary", currentSummary));
        }
      } catch {
        // Transient read errors while file is mid-write are retried on next event/poll
      }
    };

    const triggerCheck = (fromAux: boolean) => {
      if (closed) return;
      if (fromAux) auxChangedPending = true;
      if (checking) {
        pendingCheck = true;
        return;
      }
      checking = true;
      const shouldForceAux = auxChangedPending;
      auxChangedPending = false;
      void runCheck(shouldForceAux).finally(() => {
        checking = false;
        if (pendingCheck && !closed) {
          pendingCheck = false;
          triggerCheck(false);
        }
      });
    };

    const scheduleCheck = (fromAux: boolean) => {
      if (closed) return;
      if (fromAux) auxChangedPending = true;
      if (debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        triggerCheck(false);
      }, this.debounceMs);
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

        if (!enqueueSafe(formatSseEvent("init", initial))) {
          return;
        }

        attachWatcher();
        syncAuxWatchers();

        pollTimer = setInterval(() => {
          syncAuxWatchers();
          triggerCheck(false);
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
