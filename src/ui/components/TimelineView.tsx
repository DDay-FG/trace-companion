import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  HerdrSnapshotResponse,
  SessionSummary,
  TimelineEvent,
  TimelineLane,
  TimelineResponse,
  ToolEvent,
} from "../../shared/types.ts";
import {
  fetchTimeline,
  keepUnchangedEvents,
  subscribeTimelineStream,
  type RedactionQuery,
  type StreamStatus,
} from "../api.ts";
import {
  formatChars,
  formatClockFromMs,
  formatDuration,
  formatGapDuration,
  formatNumber,
  formatProviderTag,
  PROVIDERS,
  shortSessionId,
  SIGNAL_META,
} from "../format.ts";
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  InterAgentIcon,
  LockIcon,
  MinusIcon,
  PlusIcon,
  SubagentIcon,
} from "../icons.tsx";
import {
  detectLabFromName,
  LabHighlightedText,
  TraceProse,
} from "../labHighlight.tsx";

export type TimelineZoom = "compact" | "balanced" | "detailed";
type TimelineFilter = "all" | "thinking" | "comms" | "signals";

const ZOOM_LEVELS: TimelineZoom[] = ["compact", "balanced", "detailed"];
const ZOOM_LABELS: Record<TimelineZoom, string> = {
  compact: "Compact",
  balanced: "Balanced",
  detailed: "Detailed",
};

const GAP_THRESHOLD_MS = 60_000;

interface TimelineViewProps {
  allSessions: SessionSummary[];
  initialIds: string[];
  expandSwarm?: boolean;
  onToggleExpandSwarm?: (next: boolean, coordinatorId?: string) => void;
  activeCoordinatorId?: string | null;
  redaction: RedactionQuery;
  herdrSnapshot: HerdrSnapshotResponse | null;
  zoom: TimelineZoom;
  onChangeZoom: (z: TimelineZoom) => void;
  onOpenSingleSession?: (sessionId: string) => void;
}

interface InlineCommandRowProps {
  tool: ToolEvent;
}

function InlineCommandRow({ tool }: InlineCommandRowProps) {
  const [open, setOpen] = useState(false);
  const dur = formatDuration(tool.durationMs);
  const lineText =
    tool.outputLines > 0
      ? `${formatNumber(tool.outputLines)} ${tool.outputLines === 1 ? "line" : "lines"}`
      : tool.outputPreview
        ? "output"
        : "";

  return (
    <div
      className={`tl-cmd-row${open ? " is-open" : ""}${tool.isError ? " is-error" : ""}`}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className="tl-cmd-trigger"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((p) => !p);
        }}
      >
        <span className="tl-cmd-left">
          {tool.isError && <span className="tool-error-dot" aria-label="Command error" />}
          <span className="tl-cmd-name">{tool.name || "Tool"}</span>
          <span className="tl-cmd-summary">{tool.summary || "Inspect command"}</span>
        </span>
        <span className="tl-cmd-right">
          {dur && <span className="tl-cmd-meta">{dur}</span>}
          {(tool.isError || lineText) && (
            <span className={`tl-cmd-meta${tool.isError ? " is-error" : ""}`}>
              {tool.isError ? "error" : lineText}
            </span>
          )}
          <ChevronRightIcon size={11} className="tl-cmd-chevron" />
        </span>
      </button>

      {open && (
        <div className="tl-cmd-detail">
          {tool.inputPreview && (
            <div className="tl-cmd-block">
              <div className="tl-cmd-label">Input</div>
              <pre className="tool-code tl-cmd-code">{tool.inputPreview}</pre>
            </div>
          )}
          {tool.outputPreview ? (
            <div className="tl-cmd-block">
              <div className="tl-cmd-label">Output</div>
              <pre className={`tool-code tl-cmd-code${tool.isError ? " is-error" : ""}`}>
                {tool.outputPreview}
              </pre>
            </div>
          ) : (
            <div className="tool-empty-output">No output captured.</div>
          )}
        </div>
      )}
    </div>
  );
}

interface TimelineCardProps {
  event: TimelineEvent;
  workerName?: string;
  zoom: TimelineZoom;
  pinned: boolean;
  isNew: boolean;
  onTogglePin: (id: string) => void;
  onHoverChange: (id: string, hovered: boolean) => void;
  onOpenSession?: (sessionId: string) => void;
}

function TimelineCard({
  event,
  workerName,
  zoom,
  pinned,
  isNew,
  onTogglePin,
  onHoverChange,
  onOpenSession,
}: TimelineCardProps) {
  const [hovered, setHovered] = useState(false);
  const hoverTimerRef = useRef<number | null>(null);
  const leaveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
      }
      if (leaveTimerRef.current !== null) {
        window.clearTimeout(leaveTimerRef.current);
      }
    };
  }, []);

  const handlePointerEnter = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    onHoverChange(event.id, true);
    if (hovered) return;
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
    }
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      setHovered(true);
    }, 90);
  };

  const handlePointerLeave = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
    }
    leaveTimerRef.current = window.setTimeout(() => {
      leaveTimerRef.current = null;
      setHovered(false);
      onHoverChange(event.id, false);
    }, 70);
  };

  const expanded = hovered || pinned;
  const tools = event.associatedTools ?? (event.tool ? [event.tool] : []);
  const errorCount = tools.filter((t) => t.isError).length;
  const signals = event.signals ?? [];
  const clockTime = formatClockFromMs(event.timestampMs);
  const uniqueSignals = useMemo(() => {
    const seen = new Set<string>();
    return signals.filter((s) => {
      if (seen.has(s.kind)) return false;
      seen.add(s.kind);
      return true;
    });
  }, [signals]);

  const isHumanPrompt = event.kind === "human-prompt";
  const isSubagentPrompt =
    event.kind === "subagent-prompt" || event.origin === "subagent";
  const isSystemPrompt =
    !isSubagentPrompt &&
    event.kind === "agent-prompt" &&
    event.origin === "system" &&
    !event.interAgent;
  const isAgentOrInter =
    !isSubagentPrompt &&
    !isSystemPrompt &&
    (event.kind === "agent-prompt" || event.kind === "inter-agent");
  const isThinking = event.kind === "thinking";
  const isOpaqueThinking = isThinking && Boolean(event.opaqueReason);
  const isReply = event.kind === "assistant";
  const isStandaloneTool = event.kind === "tool";

  const fromAgent = event.interAgent?.fromAgent;
  const toAgent = event.interAgent?.toAgent ?? formatProviderTag(event.provider);
  const fromLab = detectLabFromName(fromAgent);
  const toLab = detectLabFromName(toAgent) ?? event.provider;
  const subagentRole = isSubagentPrompt
    ? event.subagentLabel || workerName
    : undefined;

  const handleCardKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onTogglePin(event.id);
    }
  };

  return (
    <article
      className={`tl-card tl-card-${event.kind} tl-zoom-${zoom}${isSystemPrompt ? " is-system-prompt" : ""}${isOpaqueThinking ? " is-opaque" : ""}${expanded ? " is-expanded" : ""}${pinned ? " is-pinned" : ""}${isNew ? " is-entering" : ""}`}
      data-event-id={event.id}
      data-lab={isHumanPrompt ? undefined : event.provider}
      tabIndex={0}
      role="button"
      aria-expanded={expanded}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onClick={() => onTogglePin(event.id)}
      onKeyDown={handleCardKeyDown}
    >
      <header className="tl-card-head">
        <div className="tl-card-head-left">
          {isHumanPrompt ? (
            <>
              <span className="origin-label origin-label-human" data-origin="human">YOU</span>
              <ArrowRightIcon size={10} className="route-arrow" />
              <span className="lab-tag" data-lab={event.provider}>
                {formatProviderTag(event.provider)}
              </span>
            </>
          ) : isSubagentPrompt ? (
            <>
              <span className="origin-label origin-label-subagent" data-origin="subagent">
                <SubagentIcon size={11} />
                <span>SUBAGENT</span>
                {subagentRole && (
                  <>
                    <span className="origin-role-sep" aria-hidden="true">·</span>
                    <span className="origin-role-name">{subagentRole}</span>
                  </>
                )}
              </span>
              {fromAgent ? (
                <span className="agent-route">
                  <span className="lab-tag" data-lab={fromLab ?? undefined}>
                    {fromAgent.toUpperCase()}
                  </span>
                  <ArrowRightIcon size={10} className="route-arrow" />
                  <span className="lab-tag" data-lab={toLab}>
                    {toAgent.toUpperCase()}
                  </span>
                </span>
              ) : (
                <span className="lab-tag" data-lab={event.provider}>
                  {formatProviderTag(event.provider)}
                </span>
              )}
              {event.interAgent?.channel && (
                <>
                  <span className="meta-middot" aria-hidden="true">·</span>
                  <span className="channel-tag">{event.interAgent.channel}</span>
                </>
              )}
            </>
          ) : isSystemPrompt ? (
            <>
              <span className="origin-label origin-label-system" data-origin="system">System</span>
              <ArrowRightIcon size={10} className="route-arrow" />
              <span className="lab-tag" data-lab={event.provider}>
                {formatProviderTag(event.provider)}
              </span>
            </>
          ) : isAgentOrInter ? (
            <>
              <span className="origin-label origin-label-agent" data-origin="agent">
                <InterAgentIcon size={11} />
                <span>
                  {event.kind === "inter-agent" ? "Inter-agent" : "Agent prompt"}
                </span>
              </span>
              {fromAgent ? (
                <span className="agent-route">
                  <span className="lab-tag" data-lab={fromLab ?? undefined}>
                    {fromAgent.toUpperCase()}
                  </span>
                  <ArrowRightIcon size={10} className="route-arrow" />
                  <span className="lab-tag" data-lab={toLab}>
                    {toAgent.toUpperCase()}
                  </span>
                </span>
              ) : (
                <span className="lab-tag" data-lab={event.provider}>
                  {formatProviderTag(event.provider)}
                </span>
              )}
              {event.interAgent?.channel && (
                <>
                  <span className="meta-middot" aria-hidden="true">·</span>
                  <span className="channel-tag">{event.interAgent.channel}</span>
                </>
              )}
            </>
          ) : (
            <>
              <span className="lab-tag" data-lab={event.provider}>
                {formatProviderTag(event.provider)}
              </span>
              {workerName && (
                <>
                  <span className="meta-middot" aria-hidden="true">·</span>
                  <span className="tl-worker-name">{workerName}</span>
                </>
              )}
              <span className="tl-kind-label">
                {isOpaqueThinking
                  ? "Withheld"
                  : isThinking
                    ? "Thinking"
                    : isReply
                      ? "Reply"
                      : isStandaloneTool
                        ? event.tool?.name || "Tool"
                        : ""}
              </span>
            </>
          )}

          {clockTime && <time className="tl-card-time">{clockTime}</time>}
        </div>

        <div className="tl-card-head-right">
          {uniqueSignals.length > 0 && (
            <span
              className="tl-signal-chip"
              title={uniqueSignals.map((s) => SIGNAL_META[s.kind].label).join(", ")}
            >
              <span className="tl-signal-tick" aria-hidden="true" />
              <span>{signals.length}</span>
            </span>
          )}

          {tools.length > 0 && (
            <span className={`tl-cmd-badge${errorCount > 0 ? " has-error" : ""}`}>
              <span>
                {tools.length} {tools.length === 1 ? "cmd" : "cmds"}
              </span>
              {errorCount > 0 && (
                <span className="tl-cmd-err-count">
                  {errorCount} err
                </span>
              )}
            </span>
          )}

          {pinned && <span className="tl-pinned-badge">Pinned</span>}
        </div>
      </header>

      {/* Single continuous prose block: clamped when compact, smoothly unclamped on hover/pin so height grows strictly monotonically */}
      <div
        className={`tl-card-prose${isThinking ? " is-thinking" : ""}${expanded ? " is-expanded" : ""}`}
      >
        {isStandaloneTool && event.tool ? (
          <span className="tl-tool-preview">
            {event.tool.summary || event.text}
          </span>
        ) : isOpaqueThinking ? (
          <span className="tl-opaque-note">
            <LockIcon size={10} />
            <span>{event.opaqueReason}</span>
          </span>
        ) : isThinking ? (
          <TraceProse text={event.text} signals={signals} itemId={event.id} />
        ) : (
          <LabHighlightedText
            text={expanded ? event.text : event.interAgent?.summary || event.text}
          />
        )}
      </div>

      {/* Silky GPU-friendly grid-row drawer for signals, associated commands, and footer */}
      <div className="tl-expand-wrap" aria-hidden={!expanded}>
        <div className="tl-expand-inner">
          <div className="tl-expand-content">
            {uniqueSignals.length > 0 && (
              <div className="tl-expand-signals">
                {uniqueSignals.map((s) => (
                  <span key={s.kind} className="signal-pill">
                    {SIGNAL_META[s.kind].label}
                  </span>
                ))}
              </div>
            )}

            {tools.length > 0 && (
              <div className="tl-cmd-list">
                <div className="tl-cmd-list-head">
                  <span>Associated commands ({tools.length})</span>
                </div>
                {tools.map((t) => (
                  <InlineCommandRow key={t.id} tool={t} />
                ))}
              </div>
            )}

            <div className="tl-expand-footer">
              <span className="tl-expand-meta">
                {event.charCount > 0 ? `${formatNumber(event.charCount)} chars` : ""}
                {event.model ? ` / ${event.model}` : ""}
              </span>
              {onOpenSession && (
                <button
                  type="button"
                  className="tl-open-session-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSession(event.sessionId);
                  }}
                >
                  Open in Single
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}

interface TimelineEventRowProps extends Omit<TimelineCardProps, "event"> {
  event: TimelineEvent;
  gridStyle?: React.CSSProperties;
  gridColumn?: string;
}

/** Memoized: a long timeline has thousands of rows, and most updates change only a few of them. */
const TimelineEventRow = React.memo(function TimelineEventRow({
  event,
  gridStyle,
  gridColumn,
  ...card
}: TimelineEventRowProps) {
  const isHuman = event.kind === "human-prompt";
  return (
    <div
      className={`tl-event-row${isFullSpanEvent(event) ? " is-full-span" : ""}`}
      style={gridStyle}
    >
      <div className="tl-time-cell">
        <span
          className={`tl-time-node${isHuman ? " is-human" : ""}`}
          data-lab={isHuman ? undefined : event.provider}
          aria-hidden="true"
        />
        <time className="tl-time-text">{formatClockFromMs(event.timestampMs)}</time>
      </div>

      <div className="tl-card-cell" style={gridColumn ? { gridColumn } : undefined}>
        <TimelineCard event={event} {...card} />
      </div>
    </div>
  );
});

function isFullSpanEvent(event: TimelineEvent): boolean {
  return (
    event.kind === "human-prompt" ||
    event.kind === "subagent-prompt" ||
    event.kind === "agent-prompt" ||
    event.kind === "inter-agent"
  );
}

interface TimelineScrubberProps {
  events: TimelineEvent[];
  rowCount: number;
  zoom: TimelineZoom;
  containerWidth: number;
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  onScrub: () => void;
}

/**
 * Right-edge time scrubber and minimap. It keeps the scroll position in its own state,
 * so that a scroll step renders this rail only and not every timeline row.
 */
function TimelineScrubber({
  events,
  rowCount,
  zoom,
  containerWidth,
  scrollerRef,
  onScrub,
}: TimelineScrubberProps) {
  const [thumb, setThumb] = useState<{ topPct: number; heightPct: number }>({
    topPct: 0,
    heightPct: 100,
  });
  const [timeLabel, setTimeLabel] = useState<string | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<boolean>(false);

  // Update the viewport thumb on scroll and whenever the content height can change
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const updateThumb = () => {
      const total = Math.max(1, el.scrollHeight);
      const view = Math.max(1, el.clientHeight);
      const heightPct = Math.max(8, Math.min(100, (view / total) * 100));
      const maxScroll = Math.max(1, total - view);
      const ratio = Math.max(0, Math.min(1, el.scrollTop / maxScroll));
      setThumb({ topPct: ratio * (100 - heightPct), heightPct });
    };
    updateThumb();
    el.addEventListener("scroll", updateThumb, { passive: true });
    return () => el.removeEventListener("scroll", updateThumb);
  }, [rowCount, zoom, containerWidth, scrollerRef]);

  // Minimap blips distributed across timeline index so dense clusters stay readable
  const blips = useMemo(() => {
    const maxBlips = 140;
    const step = Math.max(1, Math.ceil(events.length / maxBlips));
    const denom = Math.max(1, events.length - 1);
    const out: Array<{ event: TimelineEvent; pct: number }> = [];
    for (let i = 0; i < events.length; i += step) {
      out.push({ event: events[i]!, pct: (i / denom) * 100 });
    }
    return out;
  }, [events]);

  const scrubToClientY = (clientY: number, smooth: boolean) => {
    const rail = railRef.current;
    const scroller = scrollerRef.current;
    if (!rail || !scroller) return;
    const rect = rail.getBoundingClientRect();
    if (rect.height <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    onScrub();
    scroller.scrollTo({
      top: ratio * maxScroll,
      behavior:
        smooth && !window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "smooth"
          : "auto",
    });
    const ev = events[Math.round(ratio * (events.length - 1))];
    if (ev) setTimeLabel(formatClockFromMs(ev.timestampMs));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    scrubToClientY(e.clientY, true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    scrubToClientY(e.clientY, false);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
    setTimeLabel(null);
  };

  return (
    <div
      className="tl-scrubber"
      ref={railRef}
      role="slider"
      aria-label="Timeline time scrubber"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(thumb.topPct)}
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
    >
      <div className="tl-scrubber-track">
        {blips.map(({ event, pct }) => (
          <span
            key={event.id}
            className={`tl-scrub-blip${event.kind === "human-prompt" ? " is-human" : ""}${event.kind === "agent-prompt" || event.kind === "inter-agent" ? " is-inter" : ""}`}
            data-lab={event.kind === "human-prompt" ? undefined : event.provider}
            style={{ top: `${pct}%` }}
          />
        ))}
        <div
          className="tl-scrub-thumb"
          style={{ top: `${thumb.topPct}%`, height: `${thumb.heightPct}%` }}
        />
      </div>
      {timeLabel && <div className="tl-scrub-tooltip">{timeLabel}</div>}
    </div>
  );
}

type TimelineRowItem =
  | { type: "gap"; id: string; durationMs: number; fromMs: number; toMs: number }
  | { type: "event"; event: TimelineEvent };

export function TimelineView({
  allSessions,
  initialIds,
  expandSwarm = false,
  onToggleExpandSwarm,
  activeCoordinatorId = null,
  redaction,
  herdrSnapshot,
  zoom,
  onChangeZoom,
  onOpenSingleSession,
}: TimelineViewProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    initialIds.slice(0, 4)
  );
  const [timeline, setTimeline] = useState<TimelineResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [streamStatus, setStreamStatus] = useState<StreamStatus>("idle");

  const [filter, setFilter] = useState<TimelineFilter>("all");
  const [liveFollow, setLiveFollow] = useState<boolean>(true);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(() => new Set());
  const [newEventIds, setNewEventIds] = useState<Set<string>>(() => new Set());
  const [expandedGaps, setExpandedGaps] = useState<Set<string>>(() => new Set());
  const [addMenuOpen, setAddMenuOpen] = useState<boolean>(false);

  const [containerWidth, setContainerWidth] = useState<number>(() => window.innerWidth);

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const addMenuRef = useRef<HTMLDivElement | null>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const initialLoadedRef = useRef<boolean>(false);
  const liveFollowRef = useRef<boolean>(liveFollow);
  const hoveredIdRef = useRef<string | null>(null);
  const pinnedCountRef = useRef<number>(pinnedIds.size);

  liveFollowRef.current = liveFollow;
  pinnedCountRef.current = pinnedIds.size;

  // Sync preset IDs when caller explicitly requests specific linked sessions
  useEffect(() => {
    if (initialIds.length > 0) {
      setSelectedIds(initialIds.slice(0, 4));
    }
  }, [initialIds.join(",")]);

  // Measure container width so swimlanes cleanly adapt when sidebar opens or docked at 520px
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && Number.isFinite(w)) {
        setContainerWidth(w);
      }
    });
    ro.observe(el);
    setContainerWidth(el.clientWidth || window.innerWidth);
    return () => ro.disconnect();
  }, []);

  // Close Add Session popover on click-outside / Escape
  useEffect(() => {
    if (!addMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (addMenuRef.current && !addMenuRef.current.contains(e.target as Node)) {
        setAddMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAddMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [addMenuOpen]);

  // Escape unpins any pinned cards
  useEffect(() => {
    if (pinnedIds.size === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPinnedIds(new Set());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pinnedIds.size]);

  const idsParamKey = selectedIds.join(",");

  const applyTimelineUpdate = useCallback(
    (incoming: TimelineResponse, isStreamUpdate: boolean) => {
      if (isStreamUpdate && initialLoadedRef.current) {
        const fresh: string[] = [];
        for (const ev of incoming.events) {
          if (!seenIdsRef.current.has(ev.id)) {
            fresh.push(ev.id);
            seenIdsRef.current.add(ev.id);
          }
        }
        if (fresh.length > 0) {
          setNewEventIds((prev) => {
            const next = new Set(prev);
            for (const id of fresh) next.add(id);
            return next;
          });
          window.setTimeout(() => {
            setNewEventIds((prev) => {
              const next = new Set(prev);
              for (const id of fresh) next.delete(id);
              return next;
            });
          }, 600);

          const el = scrollerRef.current;
          const scrolledUp =
            el !== null &&
            el.scrollHeight - el.clientHeight > 140 &&
            el.scrollHeight - el.clientHeight - el.scrollTop > 96;
          const isReadingPaused =
            !liveFollowRef.current ||
            scrolledUp ||
            Boolean(hoveredIdRef.current) ||
            pinnedCountRef.current > 0;
          if (isReadingPaused) {
            setUnreadCount((c) => c + fresh.length);
          } else {
            requestAnimationFrame(() => {
              const target = scrollerRef.current;
              if (!target) return;
              if (
                !liveFollowRef.current ||
                Boolean(hoveredIdRef.current) ||
                pinnedCountRef.current > 0
              ) {
                return;
              }
              const reduced = window.matchMedia(
                "(prefers-reduced-motion: reduce)"
              ).matches;
              target.scrollTo({
                top: target.scrollHeight,
                behavior: reduced ? "auto" : "smooth",
              });
            });
          }
        }
      } else {
        seenIdsRef.current = new Set(incoming.events.map((e) => e.id));
        initialLoadedRef.current = true;
      }

      setTimeline((prev) =>
        prev
          ? { ...incoming, events: keepUnchangedEvents(prev.events, incoming.events) }
          : incoming
      );
      setLoading(false);
      setError(null);
    },
    []
  );

  const applyTimelineUpdateRef = useRef(applyTimelineUpdate);
  applyTimelineUpdateRef.current = applyTimelineUpdate;

  // Subscribe to the live SSE stream. Its first message is the full timeline.
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    initialLoadedRef.current = false;
    if (redaction.cameraSafe) {
      setTimeline(null);
    }

    const idsArg = selectedIds.length > 0 ? selectedIds : undefined;

    // An EventSource error has no text, so ask once over plain HTTP when the stream fails first
    let askedOverHttp = false;
    const loadOverHttp = () => {
      if (askedOverHttp || initialLoadedRef.current) return;
      askedOverHttp = true;
      fetchTimeline({
        ids: idsArg,
        expandSwarm,
        cameraSafe: redaction.cameraSafe,
        blurTerms: redaction.blurTerms,
        signal: controller.signal,
      })
        .then((res) => {
          if (controller.signal.aborted || initialLoadedRef.current) return;
          applyTimelineUpdateRef.current(res, false);
        })
        .catch((err) => {
          if (controller.signal.aborted || initialLoadedRef.current) return;
          setError(err instanceof Error ? err.message : "Failed to load timeline.");
          setLoading(false);
        });
    };

    const unsubscribe = subscribeTimelineStream(
      {
        ids: idsArg,
        expandSwarm,
        cameraSafe: redaction.cameraSafe,
        blurTerms: redaction.blurTerms,
      },
      {
        onTimeline: (res) => {
          applyTimelineUpdateRef.current(res, true);
        },
        onStatus: (status) => {
          setStreamStatus(status);
          if (status === "reconnecting") loadOverHttp();
        },
      }
    );

    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [idsParamKey, expandSwarm, redaction.cameraSafe, redaction.blurTerms]);

  const lanes: TimelineLane[] = timeline?.lanes ?? [];
  const laneIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    lanes.forEach((l, idx) => map.set(l.sessionId, idx));
    return map;
  }, [lanes]);

  const filteredEvents = useMemo(() => {
    const raw = timeline?.events ?? [];
    if (filter === "all") return raw;
    if (filter === "thinking") {
      return raw.filter((e) => e.kind === "thinking");
    }
    if (filter === "comms") {
      return raw.filter(
        (e) =>
          e.kind === "human-prompt" ||
          e.kind === "subagent-prompt" ||
          e.kind === "agent-prompt" ||
          e.kind === "inter-agent"
      );
    }
    if (filter === "signals") {
      return raw.filter(
        (e) => e.kind === "thinking" && Boolean(e.signals && e.signals.length > 0)
      );
    }
    return raw;
  }, [timeline?.events, filter]);

  // Insert collapsible dead-air gap markers between widely spaced events
  const rows: TimelineRowItem[] = useMemo(() => {
    const out: TimelineRowItem[] = [];
    for (let i = 0; i < filteredEvents.length; i += 1) {
      const ev = filteredEvents[i]!;
      if (i > 0) {
        const prev = filteredEvents[i - 1]!;
        const gapMs = ev.timestampMs - prev.timestampMs;
        if (gapMs >= GAP_THRESHOLD_MS) {
          out.push({
            type: "gap",
            id: `gap-${prev.id}-${ev.id}`,
            durationMs: gapMs,
            fromMs: prev.timestampMs,
            toMs: ev.timestampMs,
          });
        }
      }
      out.push({ type: "event", event: ev });
    }
    return out;
  }, [filteredEvents]);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const maxScroll = el.scrollHeight - el.clientHeight;
    const distFromBottom = maxScroll - el.scrollTop;
    if (distFromBottom > 96 && liveFollowRef.current && maxScroll > 140) {
      liveFollowRef.current = false;
      setLiveFollow(false);
    } else if (distFromBottom <= 64 && unreadCount > 0) {
      setUnreadCount(0);
    }
  }, [unreadCount]);

  // Smooth Ctrl/Cmd + Wheel zoom support
  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const idx = ZOOM_LEVELS.indexOf(zoom);
      if (e.deltaY < 0 && idx < ZOOM_LEVELS.length - 1) {
        onChangeZoom(ZOOM_LEVELS[idx + 1]!);
      } else if (e.deltaY > 0 && idx > 0) {
        onChangeZoom(ZOOM_LEVELS[idx - 1]!);
      }
    },
    [zoom, onChangeZoom]
  );

  const handleTogglePin = useCallback((id: string) => {
    setPinnedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
        liveFollowRef.current = false;
        setLiveFollow(false);
      }
      pinnedCountRef.current = next.size;
      return next;
    });
  }, []);

  const handleCardHoverChange = useCallback((id: string, isHovered: boolean) => {
    if (isHovered) hoveredIdRef.current = id;
    else if (hoveredIdRef.current === id) hoveredIdRef.current = null;
  }, []);

  const handleScrub = useCallback(() => {
    liveFollowRef.current = false;
    setLiveFollow(false);
  }, []);

  const handleResumeLive = () => {
    liveFollowRef.current = true;
    pinnedCountRef.current = 0;
    setLiveFollow(true);
    setUnreadCount(0);
    setPinnedIds(new Set());
    const el = scrollerRef.current;
    if (el) {
      el.scrollTo({
        top: el.scrollHeight,
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
      });
    }
  };

  const sessionById = useMemo(() => {
    const map = new Map<string, SessionSummary>();
    for (const s of allSessions) {
      map.set(s.id, s);
    }
    return map;
  }, [allSessions]);

  const formatSessionOptionLabel = useCallback((s: SessionSummary): string => {
    const rawTitle = s.title || shortSessionId(s.id);
    if (
      s.agentName &&
      !rawTitle.toLowerCase().startsWith(s.agentName.toLowerCase())
    ) {
      return `${s.agentName} · ${rawTitle}`;
    }
    return rawTitle;
  }, []);

  const laneDisplayLabel = useCallback(
    (lane: TimelineLane): string => {
      const meta = sessionById.get(lane.sessionId);
      if (meta?.agentName) return meta.agentName;
      return lane.title || shortSessionId(lane.sessionId);
    },
    [sessionById]
  );

  // Lane management
  const activeLaneIds = useMemo(
    () =>
      expandSwarm || selectedIds.length === 0
        ? lanes.map((l) => l.sessionId)
        : selectedIds,
    [expandSwarm, selectedIds, lanes]
  );

  const handleAddLane = (sessionId: string) => {
    if (!sessionId) return;
    if (expandSwarm) onToggleExpandSwarm?.(false);
    const base = activeLaneIds.filter((id) => id !== sessionId);
    if (base.length >= 4) return;
    setSelectedIds([...base, sessionId]);
    setAddMenuOpen(false);
  };

  const handleRemoveLane = (sessionId: string) => {
    if (expandSwarm) onToggleExpandSwarm?.(false);
    const next = activeLaneIds.filter((id) => id !== sessionId);
    if (next.length === 0) return;
    setSelectedIds(next);
  };

  const handleSwapLane = (oldId: string, nextId: string) => {
    if (!nextId || oldId === nextId) return;
    if (expandSwarm) onToggleExpandSwarm?.(false);
    const next = activeLaneIds.map((id) => (id === oldId ? nextId : id));
    setSelectedIds(Array.from(new Set(next)).slice(0, 4));
  };

  const herdrMatchedIds = useMemo(() => {
    if (!herdrSnapshot?.available) return [];
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const p of herdrSnapshot.panes) {
      if (p.matchedSessionId && !seen.has(p.matchedSessionId)) {
        seen.add(p.matchedSessionId);
        ids.push(p.matchedSessionId);
      }
      if (ids.length >= 4) break;
    }
    return ids;
  }, [herdrSnapshot]);

  const availableToAdd = useMemo(() => {
    const chosen = new Set(activeLaneIds);
    return allSessions.filter((s) => !chosen.has(s.id));
  }, [allSessions, activeLaneIds]);

  const groupedAllSessions = useMemo(() => {
    const groups = new Map<string, SessionSummary[]>();
    for (const p of PROVIDERS) groups.set(p.id, []);
    for (const s of allSessions) {
      const bucket = groups.get(s.provider) ?? [];
      bucket.push(s);
      groups.set(s.provider, bucket);
    }
    return groups;
  }, [allSessions]);

  const useSwimlanes = containerWidth >= 720 && lanes.length >= 2;
  const zoomIdx = ZOOM_LEVELS.indexOf(zoom);

  const signalTotal = useMemo(
    () =>
      (timeline?.events ?? []).filter(
        (e) => e.kind === "thinking" && Boolean(e.signals && e.signals.length > 0)
      ).length,
    [timeline?.events]
  );

  const swimlaneGridStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (!useSwimlanes) return undefined;
    return {
      gridTemplateColumns: `72px repeat(${lanes.length}, minmax(0, 1fr))`,
    };
  }, [useSwimlanes, lanes.length]);

  return (
    <div className="timeline-view" onWheel={handleWheel}>
      {/* Consolidated Single Hairline Controls Strip */}
      <div className="tl-controls">
        <div className="tl-lanes-bar">
          <div className="tl-lanes-scroll">
            {lanes.map((lane) => {
              const label = laneDisplayLabel(lane);
              return (
                <span
                  key={lane.sessionId}
                  className="tl-lane-tab"
                  data-lab={lane.provider}
                  title={lane.title || shortSessionId(lane.sessionId)}
                >
                  {lane.isActive && <span className="live-dot" aria-hidden="true" />}
                  <span className="tl-lane-tab-lab" data-lab={lane.provider}>
                    {formatProviderTag(lane.provider)}
                  </span>
                  <span className="tl-lane-tab-title">{label}</span>
                  {lanes.length > 1 && (
                    <button
                      type="button"
                      className="tl-lane-remove"
                      onClick={() => handleRemoveLane(lane.sessionId)}
                      aria-label={`Remove ${label} from timeline`}
                    >
                      <CloseIcon size={10} />
                    </button>
                  )}
                </span>
              );
            })}
          </div>

          {activeLaneIds.length < 4 && availableToAdd.length > 0 && (
            <div className="tl-add-wrap" ref={addMenuRef}>
              <button
                type="button"
                className="ghost-action tl-add-btn"
                onClick={() => setAddMenuOpen((p) => !p)}
                aria-expanded={addMenuOpen}
                aria-label="Add lane to timeline"
                title="Add session lane"
              >
                <PlusIcon size={11} />
              </button>

              {addMenuOpen && (
                <div className="tl-add-popover" role="listbox" aria-label="Add session lane">
                  <div className="tl-add-popover-head">Add session to timeline</div>
                  <div className="tl-add-popover-list">
                    {availableToAdd.slice(0, 36).map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        className="tl-add-option"
                        onClick={() => handleAddLane(s.id)}
                      >
                        <span className="lab-tag" data-lab={s.provider}>
                          {formatProviderTag(s.provider)}
                        </span>
                        <span className="tl-add-option-title">
                          {formatSessionOptionLabel(s)}
                        </span>
                        <span className="tl-add-option-chars">
                          {formatChars(s.thinkingChars)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {(expandSwarm || Boolean(activeCoordinatorId)) && onToggleExpandSwarm && (
            <button
              type="button"
              className={`ghost-action tl-swarm-toggle${expandSwarm ? " is-active" : ""}`}
              aria-pressed={expandSwarm}
              onClick={() => {
                if (expandSwarm) {
                  setSelectedIds([]);
                  onToggleExpandSwarm(false);
                } else {
                  onToggleExpandSwarm(true, activeCoordinatorId ?? undefined);
                }
              }}
              title={
                expandSwarm
                  ? "Showing live swarm coordinator and active workers"
                  : "Expand active swarm workers into timeline lanes"
              }
            >
              {expandSwarm && <span className="live-dot" aria-hidden="true" />}
              <span>Swarm</span>
            </button>
          )}

          {herdrMatchedIds.length > 0 && (
            <button
              type="button"
              className="ghost-action"
              onClick={() => {
                if (expandSwarm) onToggleExpandSwarm?.(false);
                setSelectedIds(herdrMatchedIds);
              }}
              title="Load active WezTerm/herdr panes into timeline"
            >
              <span>Herdr</span>
            </button>
          )}
        </div>

        <div className="tl-tools-bar">
          <div className="tl-filter-group" role="group" aria-label="Timeline filter">
            <button
              type="button"
              className={`filter-tab${filter === "all" ? " is-active" : ""}`}
              onClick={() => setFilter("all")}
            >
              All
            </button>
            <button
              type="button"
              className={`filter-tab${filter === "thinking" ? " is-active" : ""}`}
              onClick={() => setFilter("thinking")}
            >
              Thinking
            </button>
            <button
              type="button"
              className={`filter-tab${filter === "comms" ? " is-active" : ""}`}
              onClick={() => setFilter("comms")}
            >
              Prompts
            </button>
            <button
              type="button"
              className={`filter-tab${filter === "signals" ? " is-active" : ""}`}
              onClick={() => setFilter("signals")}
            >
              <span>Signals</span>
              {signalTotal > 0 && (
                <span className="filter-count is-signal">{signalTotal}</span>
              )}
            </button>
          </div>

          <div className="tl-right-controls">
            <div className="tl-zoom-group" role="group" aria-label="Timeline zoom">
              <button
                type="button"
                className="tl-zoom-btn"
                disabled={zoomIdx <= 0}
                onClick={() => onChangeZoom(ZOOM_LEVELS[Math.max(0, zoomIdx - 1)]!)}
                aria-label="Zoom out"
                title="Zoom out (-)"
              >
                <MinusIcon size={11} />
              </button>
              <button
                type="button"
                className="tl-zoom-label"
                onClick={() =>
                  onChangeZoom(ZOOM_LEVELS[(zoomIdx + 1) % ZOOM_LEVELS.length]!)
                }
                title="Cycle timeline density"
              >
                {ZOOM_LABELS[zoom]}
              </button>
              <button
                type="button"
                className="tl-zoom-btn"
                disabled={zoomIdx >= ZOOM_LEVELS.length - 1}
                onClick={() =>
                  onChangeZoom(
                    ZOOM_LEVELS[Math.min(ZOOM_LEVELS.length - 1, zoomIdx + 1)]!
                  )
                }
                aria-label="Zoom in"
                title="Zoom in (+)"
              >
                <PlusIcon size={11} />
              </button>
            </div>

            <button
              type="button"
              className={`tl-live-btn${liveFollow ? " is-active" : ""}`}
              aria-pressed={liveFollow}
              onClick={() => {
                if (liveFollow) {
                  liveFollowRef.current = false;
                  setLiveFollow(false);
                } else {
                  handleResumeLive();
                }
              }}
              title={
                liveFollow
                  ? "Live auto-scroll enabled (pauses on scroll up or card hover)"
                  : "Resume live auto-scroll"
              }
            >
              <span
                className={`tl-live-dot${streamStatus === "reconnecting" ? " is-reconnecting" : ""}`}
                aria-hidden="true"
              />
              <span>Live</span>
            </button>
          </div>
        </div>
      </div>

      {/* Main Timeline Body + Right Edge Scrubber */}
      <div className="tl-body" ref={bodyRef}>
        {loading && !timeline ? (
          <div className="trace-empty-state">
            <p className="trace-empty-title">Building multi-lab timeline...</p>
          </div>
        ) : error && !timeline ? (
          <div className="trace-empty-state">
            <p className="trace-empty-title">Could not load timeline</p>
            <p className="trace-empty-desc">{error}</p>
          </div>
        ) : (
          <>
            <div className="tl-stage">
              {/* Sticky Swimlane Header Row (Wide >= 720px & >= 2 lanes) */}
              {useSwimlanes && (
                <div className="tl-lane-headers" style={swimlaneGridStyle}>
                  <div className="tl-ruler-head">TIME</div>
                  {lanes.map((lane) => {
                    const meta = sessionById.get(lane.sessionId);
                    return (
                      <div
                        key={lane.sessionId}
                        className="tl-lane-head"
                        data-lab={lane.provider}
                      >
                        <div className="tl-lane-head-top">
                          <span className="lab-tag" data-lab={lane.provider}>
                            {formatProviderTag(lane.provider)}
                          </span>
                          {meta?.agentName && (
                            <>
                              <span className="meta-middot" aria-hidden="true">·</span>
                              <span className="tl-lane-worker">{meta.agentName}</span>
                            </>
                          )}
                          {lane.model && <span className="tl-lane-model">{lane.model}</span>}
                          {lane.isActive && <span className="live-dot" aria-label="Live" />}
                        </div>
                        <div className="tl-lane-swap-wrap">
                          <select
                            className="tl-lane-swap"
                            value={lane.sessionId}
                            onChange={(e) => handleSwapLane(lane.sessionId, e.target.value)}
                            aria-label={`Swap ${lane.provider} lane session`}
                          >
                            {!sessionById.has(lane.sessionId) && (
                              <option value={lane.sessionId}>
                                {lane.title || shortSessionId(lane.sessionId)}
                              </option>
                            )}
                            {PROVIDERS.map((p) => {
                              const list = groupedAllSessions.get(p.id) ?? [];
                              if (list.length === 0) return null;
                              return (
                                <optgroup key={p.id} label={p.monoTag}>
                                  {list.map((s) => (
                                    <option key={s.id} value={s.id}>
                                      {`${formatSessionOptionLabel(s)} (${formatChars(s.thinkingChars)})`}
                                    </option>
                                  ))}
                                </optgroup>
                              );
                            })}
                          </select>
                          <ChevronDownIcon size={11} className="tl-lane-swap-caret" />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Chronological Scroll Surface */}
              <div
                className="tl-scroller"
                ref={scrollerRef}
                onScroll={handleScroll}
              >
                {rows.length === 0 ? (
                  <div className="trace-empty-inline">
                    <p className="trace-empty-title">
                      {filter === "all"
                        ? "No timeline events yet"
                        : "No events match this filter"}
                    </p>
                    {filter !== "all" && (
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => setFilter("all")}
                      >
                        Show all events
                      </button>
                    )}
                  </div>
                ) : (
                  <div
                    className={`tl-canvas${useSwimlanes ? " is-swimlanes" : " is-spine"} tl-zoom-${zoom}`}
                  >
                    {/* Translucent Vertical Lab Swimlane Backdrop Guides */}
                    {useSwimlanes && (
                      <div
                        className="tl-swimlane-guides"
                        style={swimlaneGridStyle}
                        aria-hidden="true"
                      >
                        <div className="tl-guide-ruler" />
                        {lanes.map((lane) => (
                          <div
                            key={`guide-${lane.sessionId}`}
                            className="tl-guide-col"
                            data-lab={lane.provider}
                          />
                        ))}
                      </div>
                    )}

                    {/* Chronological Rows */}
                    <div className="tl-rows">
                      {rows.map((row) => {
                        if (row.type === "gap") {
                          const isGapOpen = expandedGaps.has(row.id);
                          return (
                            <div
                              key={row.id}
                              className="tl-gap-row"
                              style={swimlaneGridStyle}
                            >
                              <div className="tl-time-cell tl-time-gap" />
                              <div
                                className="tl-gap-cell"
                                style={
                                  useSwimlanes
                                    ? { gridColumn: `2 / ${lanes.length + 2}` }
                                    : undefined
                                }
                              >
                                <button
                                  type="button"
                                  className="tl-gap-pill"
                                  onClick={() =>
                                    setExpandedGaps((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(row.id)) next.delete(row.id);
                                      else next.add(row.id);
                                      return next;
                                    })
                                  }
                                >
                                  <span>{formatGapDuration(row.durationMs)} pause</span>
                                  {isGapOpen && (
                                    <span className="tl-gap-range">
                                      {formatClockFromMs(row.fromMs)} to{" "}
                                      {formatClockFromMs(row.toMs)}
                                    </span>
                                  )}
                                </button>
                              </div>
                            </div>
                          );
                        }

                        const ev = row.event;
                        const laneIdx = laneIndexMap.get(ev.sessionId) ?? 0;
                        const gridColumn = !useSwimlanes
                          ? undefined
                          : isFullSpanEvent(ev)
                            ? `2 / ${lanes.length + 2}`
                            : `${laneIdx + 2} / ${laneIdx + 3}`;

                        return (
                          <TimelineEventRow
                            key={ev.id}
                            event={ev}
                            gridStyle={swimlaneGridStyle}
                            gridColumn={gridColumn}
                            workerName={sessionById.get(ev.sessionId)?.agentName}
                            zoom={zoom}
                            pinned={pinnedIds.has(ev.id)}
                            isNew={newEventIds.has(ev.id)}
                            onTogglePin={handleTogglePin}
                            onHoverChange={handleCardHoverChange}
                            onOpenSession={onOpenSingleSession}
                          />
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {!liveFollow && unreadCount > 0 && (
                <button
                  type="button"
                  className="new-trace-pill"
                  onClick={handleResumeLive}
                >
                  <ArrowDownIcon size={12} />
                  <span>Resume live ({unreadCount} new)</span>
                </button>
              )}
            </div>

            {/* Interactive Right-Edge Time Scrubber / Minimap Rail */}
            {filteredEvents.length > 0 && (
              <TimelineScrubber
                events={filteredEvents}
                rowCount={rows.length}
                zoom={zoom}
                containerWidth={containerWidth}
                scrollerRef={scrollerRef}
                onScrub={handleScrub}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
