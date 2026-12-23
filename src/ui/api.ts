import type {
  HerdrSnapshotResponse,
  Provider,
  SessionDetail,
  SessionSummary,
  TimelineEvent,
  TimelineResponse,
  TraceItem,
} from "../shared/types.ts";

export interface RedactionQuery {
  cameraSafe: boolean;
  blurTerms: string;
}

export type StreamStatus = "idle" | "connecting" | "connected" | "reconnecting" | "error";

export interface StreamAppendPayload {
  items: TraceItem[];
  summary?: SessionSummary;
  byteOffset?: number;
  subagents?: SessionSummary[];
}

function appendRedactionParams(params: URLSearchParams, opts: RedactionQuery): void {
  params.set("cameraSafe", opts.cameraSafe ? "1" : "0");
  const cleaned = opts.blurTerms
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)
    .join(",");
  if (cleaned) {
    params.set("blur", cleaned);
  }
}

export async function fetchSessions(opts: {
  provider?: Provider | "all";
  q?: string;
  limit?: number;
  includeSubagents?: boolean;
  cameraSafe: boolean;
  blurTerms: string;
  signal?: AbortSignal;
}): Promise<SessionSummary[]> {
  const params = new URLSearchParams();
  if (opts.provider && opts.provider !== "all") {
    params.set("provider", opts.provider);
  }
  if (opts.q && opts.q.trim()) {
    params.set("q", opts.q.trim());
  }
  if (opts.limit) {
    params.set("limit", String(opts.limit));
  }
  if (opts.includeSubagents) {
    params.set("includeSubagents", "1");
  }
  appendRedactionParams(params, opts);

  const res = await fetch(`/api/sessions?${params.toString()}`, {
    signal: opts.signal,
  });
  if (!res.ok) {
    throw new Error(`Sessions request failed (${res.status})`);
  }
  const data = (await res.json()) as { sessions?: SessionSummary[] };
  return Array.isArray(data.sessions) ? data.sessions : [];
}

export async function fetchSessionDetail(
  id: string,
  opts: RedactionQuery & { signal?: AbortSignal }
): Promise<SessionDetail> {
  const params = new URLSearchParams();
  appendRedactionParams(params, opts);

  const res = await fetch(`/api/session/${encodeURIComponent(id)}?${params.toString()}`, {
    signal: opts.signal,
  });
  if (!res.ok) {
    throw new Error(
      res.status === 404
        ? "Session was not found."
        : `Session request failed (${res.status})`
    );
  }
  return (await res.json()) as SessionDetail;
}

export async function fetchCompareSessions(opts: {
  ids?: string[];
  cameraSafe: boolean;
  blurTerms: string;
  signal?: AbortSignal;
}): Promise<SessionDetail[]> {
  const params = new URLSearchParams();
  if (opts.ids && opts.ids.length > 0) {
    params.set("ids", opts.ids.join(","));
  }
  appendRedactionParams(params, opts);

  const res = await fetch(`/api/compare?${params.toString()}`, {
    signal: opts.signal,
  });
  if (!res.ok) {
    throw new Error(`Compare request failed (${res.status})`);
  }
  const data = (await res.json()) as { sessions?: SessionDetail[] };
  return Array.isArray(data.sessions) ? data.sessions : [];
}

export async function fetchTimeline(opts: {
  ids?: string[];
  expandSwarm?: boolean;
  cameraSafe: boolean;
  blurTerms: string;
  signal?: AbortSignal;
}): Promise<TimelineResponse> {
  const params = new URLSearchParams();
  if (opts.ids && opts.ids.length > 0) {
    params.set("ids", opts.ids.join(","));
  }
  if (opts.expandSwarm) {
    params.set("expandSwarm", "1");
  }
  appendRedactionParams(params, opts);

  const res = await fetch(`/api/timeline?${params.toString()}`, {
    signal: opts.signal,
  });
  if (!res.ok) {
    throw new Error(`Timeline request failed (${res.status})`);
  }
  const data = (await res.json()) as TimelineResponse;
  return {
    lanes: Array.isArray(data.lanes) ? data.lanes : [],
    events: Array.isArray(data.events) ? data.events : [],
    minTimestampMs: Number.isFinite(data.minTimestampMs) ? data.minTimestampMs : 0,
    maxTimestampMs: Number.isFinite(data.maxTimestampMs) ? data.maxTimestampMs : 0,
    updatedAt: data.updatedAt ?? new Date().toISOString(),
  };
}

export function subscribeTimelineStream(
  opts: RedactionQuery & { ids?: string[]; expandSwarm?: boolean },
  handlers: {
    onTimeline: (data: TimelineResponse) => void;
    onStatus?: (status: StreamStatus) => void;
  }
): () => void {
  let closed = false;
  let source: EventSource | null = null;
  let retryTimer: number | null = null;
  let attempt = 0;

  const params = new URLSearchParams();
  if (opts.ids && opts.ids.length > 0) {
    params.set("ids", opts.ids.join(","));
  }
  if (opts.expandSwarm) {
    params.set("expandSwarm", "1");
  }
  appendRedactionParams(params, opts);
  const url = `/api/timeline/stream?${params.toString()}`;

  const connect = () => {
    if (closed) return;
    handlers.onStatus?.(attempt === 0 ? "connecting" : "reconnecting");

    const es = new EventSource(url);
    source = es;

    es.onopen = () => {
      if (closed) return;
      attempt = 0;
      handlers.onStatus?.("connected");
    };

    es.addEventListener("timeline", (evt) => {
      if (closed) return;
      try {
        const parsed = JSON.parse((evt as MessageEvent).data) as TimelineResponse;
        attempt = 0;
        handlers.onStatus?.("connected");
        handlers.onTimeline({
          lanes: Array.isArray(parsed.lanes) ? parsed.lanes : [],
          events: Array.isArray(parsed.events) ? parsed.events : [],
          minTimestampMs: Number.isFinite(parsed.minTimestampMs) ? parsed.minTimestampMs : 0,
          maxTimestampMs: Number.isFinite(parsed.maxTimestampMs) ? parsed.maxTimestampMs : 0,
          updatedAt: parsed.updatedAt ?? new Date().toISOString(),
        });
      } catch {
        // Ignore single malformed frame
      }
    });

    es.addEventListener("heartbeat", () => {
      if (closed) return;
      handlers.onStatus?.("connected");
    });

    es.onerror = () => {
      if (closed) return;
      es.close();
      source = null;
      attempt += 1;
      handlers.onStatus?.("reconnecting");
      const delayMs = Math.min(8000, 1200 * Math.pow(1.6, Math.min(attempt - 1, 4)));
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, delayMs);
    };
  };

  connect();

  return () => {
    closed = true;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (source) {
      source.close();
      source = null;
    }
  };
}

export async function fetchHerdrSnapshot(
  opts: RedactionQuery & { signal?: AbortSignal }
): Promise<HerdrSnapshotResponse> {
  const params = new URLSearchParams();
  appendRedactionParams(params, opts);
  const res = await fetch(`/api/herdr?${params.toString()}`, {
    signal: opts.signal,
  });
  if (!res.ok) {
    return { available: false, updatedAt: new Date().toISOString(), panes: [] };
  }
  const data = (await res.json()) as HerdrSnapshotResponse;
  return {
    available: Boolean(data.available),
    focusedPaneId: data.focusedPaneId,
    updatedAt: data.updatedAt ?? new Date().toISOString(),
    panes: Array.isArray(data.panes) ? data.panes : [],
  };
}

export function subscribeHerdrStream(
  opts: RedactionQuery,
  handlers: {
    onSnapshot: (snapshot: HerdrSnapshotResponse) => void;
    onError?: () => void;
  }
): () => void {
  let closed = false;
  let source: EventSource | null = null;
  let retryTimer: number | null = null;
  let attempt = 0;

  const params = new URLSearchParams();
  appendRedactionParams(params, opts);
  const url = `/api/herdr/stream?${params.toString()}`;

  const connect = () => {
    if (closed) return;
    const es = new EventSource(url);
    source = es;

    es.addEventListener("herdr", (evt) => {
      if (closed) return;
      try {
        const parsed = JSON.parse((evt as MessageEvent).data) as HerdrSnapshotResponse;
        attempt = 0;
        handlers.onSnapshot({
          available: Boolean(parsed.available),
          focusedPaneId: parsed.focusedPaneId,
          updatedAt: parsed.updatedAt ?? new Date().toISOString(),
          panes: Array.isArray(parsed.panes) ? parsed.panes : [],
        });
      } catch {
        // Ignore single malformed event frame
      }
    });

    es.onerror = () => {
      if (closed) return;
      es.close();
      source = null;
      attempt += 1;
      handlers.onError?.();
      const delayMs = Math.min(10000, 1500 * Math.pow(1.6, Math.min(attempt - 1, 4)));
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, delayMs);
    };
  };

  connect();

  return () => {
    closed = true;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (source) {
      source.close();
      source = null;
    }
  };
}

export function mergeTraceItems(existing: TraceItem[], incoming: TraceItem[]): TraceItem[] {
  if (incoming.length === 0) return existing;
  const map = new Map<string, number>();
  const next = existing.slice();
  for (let i = 0; i < next.length; i += 1) {
    map.set(next[i]!.id, i);
  }
  for (const item of incoming) {
    const idx = map.get(item.id);
    if (idx !== undefined) {
      next[idx] = item;
    } else {
      map.set(item.id, next.length);
      next.push(item);
    }
  }
  return next;
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => sameJson(left[key], right[key]))
  );
}

/**
 * A timeline update carries every event again. Keep the objects of the events that did not
 * change, so that only new and changed rows render.
 */
export function keepUnchangedEvents(
  existing: TimelineEvent[],
  incoming: TimelineEvent[]
): TimelineEvent[] {
  const byId = new Map(existing.map((ev) => [ev.id, ev]));
  return incoming.map((ev) => {
    const prev = byId.get(ev.id);
    return prev && sameJson(prev, ev) ? prev : ev;
  });
}

export interface StreamSubagentsPayload {
  subagents: SessionSummary[];
  summary?: SessionSummary;
}

export interface StreamHandlers {
  onInit: (detail: SessionDetail) => void;
  onAppend: (payload: StreamAppendPayload) => void;
  onSubagents?: (payload: StreamSubagentsPayload) => void;
  onSummary?: (summary: SessionSummary) => void;
  onStatus: (status: StreamStatus) => void;
  onError?: (message: string) => void;
}

export function subscribeSessionStream(
  sessionId: string,
  opts: RedactionQuery,
  handlers: StreamHandlers
): () => void {
  let closed = false;
  let source: EventSource | null = null;
  let retryTimer: number | null = null;
  let attempt = 0;

  const params = new URLSearchParams();
  params.set("id", sessionId);
  appendRedactionParams(params, opts);
  const url = `/api/stream?${params.toString()}`;

  const connect = () => {
    if (closed) return;
    handlers.onStatus(attempt === 0 ? "connecting" : "reconnecting");

    const es = new EventSource(url);
    source = es;

    es.onopen = () => {
      if (closed) return;
      attempt = 0;
      handlers.onStatus("connected");
    };

    es.addEventListener("init", (evt) => {
      if (closed) return;
      try {
        const parsed = JSON.parse((evt as MessageEvent).data) as SessionDetail;
        attempt = 0;
        handlers.onStatus("connected");
        handlers.onInit(parsed);
      } catch {
        handlers.onError?.("Received malformed init event from stream.");
      }
    });

    es.addEventListener("append", (evt) => {
      if (closed) return;
      try {
        const parsed = JSON.parse((evt as MessageEvent).data) as StreamAppendPayload;
        handlers.onAppend(parsed);
      } catch {
        // Ignore single malformed append frame
      }
    });

    es.addEventListener("subagents", (evt) => {
      if (closed) return;
      try {
        const parsed = JSON.parse((evt as MessageEvent).data) as StreamSubagentsPayload;
        if (Array.isArray(parsed.subagents)) {
          handlers.onSubagents?.(parsed);
        }
      } catch {
        // Ignore single malformed subagents frame
      }
    });

    es.addEventListener("summary", (evt) => {
      if (closed) return;
      try {
        const parsed = JSON.parse((evt as MessageEvent).data) as SessionSummary;
        if (parsed && typeof parsed.id === "string") {
          handlers.onSummary?.(parsed);
        }
      } catch {
        // Ignore single malformed summary frame
      }
    });

    es.addEventListener("heartbeat", () => {
      if (closed) return;
      handlers.onStatus("connected");
    });

    es.onerror = () => {
      if (closed) return;
      es.close();
      source = null;
      attempt += 1;
      const delayMs = Math.min(8000, 1000 * Math.pow(1.6, Math.min(attempt - 1, 4)));
      handlers.onStatus("reconnecting");
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, delayMs);
    };
  };

  connect();

  return () => {
    closed = true;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (source) {
      source.close();
      source = null;
    }
  };
}
