import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Provider,
  SessionDetail,
  SessionSummary,
  SignalKind,
  TraceItem,
} from "../../shared/types.ts";
import type { StreamStatus } from "../api.ts";
import {
  buildHighlightedSegments,
  formatChars,
  formatClockTime,
  formatNumber,
  formatProviderTag,
  shortProjectName,
  shortSessionId,
  SIGNAL_META,
  SIGNAL_ORDER,
} from "../format.ts";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  InterAgentIcon,
  SubagentIcon,
  TimelineIcon,
} from "../icons.tsx";
import { detectLabFromName, LabHighlightedText } from "../labHighlight.tsx";
import { ThinkingBlock } from "./ThinkingBlock.tsx";
import { ToolRow } from "./ToolRow.tsx";

export type ViewFilter = "all" | "signals" | "thinking";

export interface NavCommand {
  target: "thinking" | "signal";
  direction: 1 | -1;
  seq: number;
}

interface ParentSubagentContext {
  leadSummary: SessionSummary;
  subagents: SessionSummary[];
}

interface TraceStreamProps {
  detail: SessionDetail | null;
  loading: boolean;
  error: string | null;
  streamStatus: StreamStatus;
  allToolsExpanded: boolean;
  toolsToggleVersion: number;
  onToggleAllTools?: () => void;
  onSelectSessionId?: (id: string, preserveParent?: boolean) => void;
  onOpenTimeline?: (ids: string[]) => void;
  onOpenSwarmTimeline?: (coordinatorId: string) => void;
  parentContext?: ParentSubagentContext | null;
  onReturnToLead?: () => void;
  compact?: boolean;
  viewFilter?: ViewFilter;
  onChangeViewFilter?: (f: ViewFilter) => void;
  signalKindFilter?: SignalKind | null;
  onChangeSignalKindFilter?: (k: SignalKind | null) => void;
  navCommand?: NavCommand | null;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  onScrollRatio?: (ratio: number) => void;
}

const PromptBlock = React.memo(function PromptBlock({
  item,
  provider,
}: {
  item: TraceItem;
  provider: Provider;
}) {
  const isLong = item.text.length > 420;
  const [expanded, setExpanded] = useState(false);
  const displayText =
    isLong && !expanded ? `${item.text.slice(0, 380).trimEnd()}...` : item.text;
  const timeLabel = formatClockTime(item.timestamp);

  const isSubagentPrompt = item.origin === "subagent";
  const isAgentPrompt =
    !isSubagentPrompt && (item.origin === "agent" || Boolean(item.interAgent));
  const isSystemPrompt =
    !isSubagentPrompt && !isAgentPrompt && item.origin === "system";
  const fromAgent = item.interAgent?.fromAgent;
  const toAgent = item.interAgent?.toAgent ?? formatProviderTag(provider);
  const fromLab = detectLabFromName(fromAgent);
  const toLab = detectLabFromName(toAgent) ?? provider;
  const subagentRole = isSubagentPrompt
    ? item.subagentLabel || (item.subagentId && item.subagentId !== "subagent" ? item.subagentId : undefined)
    : undefined;

  const promptStateClass = isSubagentPrompt
    ? " is-subagent-prompt"
    : isAgentPrompt
      ? " is-agent-prompt"
      : isSystemPrompt
        ? " is-system-prompt"
        : " is-human-prompt";
  const ariaLabel = isSubagentPrompt
    ? subagentRole
      ? `Subagent prompt (${subagentRole})`
      : "Subagent prompt"
    : isAgentPrompt
      ? item.kind === "system"
        ? "Inter-agent message"
        : "Agent-submitted prompt"
      : isSystemPrompt
        ? "System prompt"
        : "Human prompt";

  return (
    <section
      className={`prompt-block${promptStateClass}`}
      data-origin={item.origin ?? "human"}
      aria-label={ariaLabel}
    >
      <div className="prompt-head">
        {isSubagentPrompt ? (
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
              <>
                <ArrowRightIcon size={10} className="route-arrow" />
                <span className="lab-tag" data-lab={provider}>
                  {formatProviderTag(provider)}
                </span>
              </>
            )}
            {item.interAgent?.channel && (
              <>
                <span className="meta-middot" aria-hidden="true">·</span>
                <span className="channel-tag">{item.interAgent.channel}</span>
              </>
            )}
          </>
        ) : isAgentPrompt ? (
          <>
            <span className="origin-label origin-label-agent" data-origin="agent">
              <InterAgentIcon size={11} />
              <span>{item.kind === "system" ? "Inter-agent" : "Agent prompt"}</span>
            </span>
            {fromAgent && (
              <span className="agent-route">
                <span className="lab-tag" data-lab={fromLab ?? undefined}>
                  {fromAgent.toUpperCase()}
                </span>
                <ArrowRightIcon size={10} className="route-arrow" />
                <span className="lab-tag" data-lab={toLab}>
                  {toAgent.toUpperCase()}
                </span>
              </span>
            )}
            {item.interAgent?.channel && (
              <>
                <span className="meta-middot" aria-hidden="true">·</span>
                <span className="channel-tag">{item.interAgent.channel}</span>
              </>
            )}
          </>
        ) : isSystemPrompt ? (
          <>
            <span className="origin-label origin-label-system" data-origin="system">System</span>
            <ArrowRightIcon size={10} className="route-arrow" />
            <span className="lab-tag" data-lab={provider}>
              {formatProviderTag(provider)}
            </span>
          </>
        ) : (
          <>
            <span className="origin-label origin-label-human" data-origin="human">YOU</span>
            <ArrowRightIcon size={10} className="route-arrow" />
            <span className="lab-tag" data-lab={provider}>
              {formatProviderTag(provider)}
            </span>
          </>
        )}
        {timeLabel && <time className="block-time">{timeLabel}</time>}
      </div>
      <div className="prompt-text">
        <LabHighlightedText text={displayText} />
      </div>
      {isLong && (
        <button
          type="button"
          className="text-toggle-btn"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded
            ? "Collapse prompt"
            : `Show full prompt (${formatChars(item.text.length)} chars)`}
        </button>
      )}
    </section>
  );
});

const AssistantBlock = React.memo(function AssistantBlock({
  item,
  provider,
}: {
  item: TraceItem;
  provider: Provider;
}) {
  const timeLabel = formatClockTime(item.timestamp);
  return (
    <section className="reply-block" data-lab={provider} aria-label="Assistant reply">
      <div className="reply-head">
        <span className="reply-label">Reply</span>
        {timeLabel && <time className="block-time">{timeLabel}</time>}
        {item.model && <span className="block-model">{item.model}</span>}
      </div>
      <div className="reply-prose">
        <LabHighlightedText text={item.text} />
      </div>
    </section>
  );
});

const SystemLineBlock = React.memo(function SystemLineBlock({ item }: { item: TraceItem }) {
  const isLong = item.text.length > 200;
  const [expanded, setExpanded] = useState(false);
  const displayText =
    isLong && !expanded ? `${item.text.slice(0, 180).trimEnd()}...` : item.text;
  const timeLabel = formatClockTime(item.timestamp);

  return (
    <div className="system-line">
      <div className="system-line-head">
        <span className="origin-label origin-label-system">System</span>
        {timeLabel && <time className="block-time">{timeLabel}</time>}
      </div>
      <div className="system-text">
        <LabHighlightedText text={displayText} />
      </div>
      {isLong && (
        <button
          type="button"
          className="text-toggle-btn"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded
            ? "Collapse system notice"
            : `Show full system notice (${formatChars(item.text.length)} chars)`}
        </button>
      )}
    </div>
  );
});

export function TraceStream({
  detail,
  loading,
  error,
  streamStatus,
  allToolsExpanded,
  toolsToggleVersion,
  onToggleAllTools,
  onSelectSessionId,
  onOpenTimeline,
  onOpenSwarmTimeline,
  parentContext,
  onReturnToLead,
  compact = false,
  viewFilter: controlledFilter,
  onChangeViewFilter,
  signalKindFilter: controlledSignalKind,
  onChangeSignalKindFilter,
  navCommand,
  scrollContainerRef,
  onScrollRatio,
}: TraceStreamProps) {
  const [internalFilter, setInternalFilter] = useState<ViewFilter>("all");
  const [internalSignalKind, setInternalSignalKind] = useState<SignalKind | null>(null);
  const viewFilter = controlledFilter ?? internalFilter;
  const setViewFilter = onChangeViewFilter ?? setInternalFilter;
  const signalKindFilter =
    controlledSignalKind !== undefined ? controlledSignalKind : internalSignalKind;
  const setSignalKindFilter = onChangeSignalKindFilter ?? setInternalSignalKind;

  const internalScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = scrollContainerRef ?? internalScrollRef;

  const [autoFollow, setAutoFollow] = useState(true);
  const [unreadCount, setUnreadCount] = useState(0);
  const [focusedThinkingId, setFocusedThinkingId] = useState<string | null>(null);
  const [activeSignalKey, setActiveSignalKey] = useState<string | null>(null);

  const prevSessionIdRef = useRef<string | null>(null);
  const prevItemCountRef = useRef<number>(0);

  useEffect(() => {
    const nextId = detail?.summary.id ?? null;
    if (nextId !== prevSessionIdRef.current) {
      prevSessionIdRef.current = nextId;
      prevItemCountRef.current = detail?.items.length ?? 0;
      setAutoFollow(true);
      setUnreadCount(0);
      setFocusedThinkingId(null);
      setActiveSignalKey(null);
      if (scrollerRef.current) {
        scrollerRef.current.scrollTop = 0;
      }
    }
  }, [detail?.summary.id, detail?.items.length, scrollerRef]);

  const signalCounts = useMemo(() => {
    const counts: Record<SignalKind, number> = {
      workaround: 0,
      assumption: 0,
      "effort-drop": 0,
      "tempo-bias": 0,
      "skipped-check": 0,
    };
    if (!detail) return counts;
    for (const item of detail.items) {
      if (item.kind !== "thinking" || !item.signals) continue;
      for (const sig of item.signals) {
        counts[sig.kind] = (counts[sig.kind] ?? 0) + 1;
      }
    }
    return counts;
  }, [detail]);

  const totalSignals = useMemo(
    () => SIGNAL_ORDER.reduce((acc, k) => acc + signalCounts[k], 0),
    [signalCounts]
  );

  const visibleItems = useMemo(() => {
    if (!detail) return [];
    return detail.items.filter((item) => {
      if (signalKindFilter) {
        return (
          item.kind === "thinking" &&
          Boolean(item.signals?.some((s) => s.kind === signalKindFilter))
        );
      }
      if (viewFilter === "signals") {
        return item.kind === "thinking" && Boolean(item.signals && item.signals.length > 0);
      }
      if (viewFilter === "thinking") {
        return item.kind === "thinking";
      }
      return true;
    });
  }, [detail, viewFilter, signalKindFilter]);

  const thinkingTurnNumbers = useMemo(() => {
    const map = new Map<string, number>();
    if (!detail) return map;
    let n = 0;
    for (const item of detail.items) {
      if (item.kind === "thinking") {
        n += 1;
        map.set(item.id, n);
      }
    }
    return map;
  }, [detail]);

  const visibleThinkingIds = useMemo(
    () => visibleItems.filter((i) => i.kind === "thinking").map((i) => i.id),
    [visibleItems]
  );

  const visibleSignalKeys = useMemo(() => {
    const keys: string[] = [];
    for (const item of visibleItems) {
      if (item.kind !== "thinking" || !item.signals || item.signals.length === 0) continue;
      const segs = buildHighlightedSegments(item.text, item.signals);
      for (let i = 0; i < segs.length; i += 1) {
        const seg = segs[i]!;
        if (seg.signal) {
          keys.push(`${item.id}:${seg.signalIndex ?? i}`);
        }
      }
    }
    return keys;
  }, [visibleItems]);

  useEffect(() => {
    const count = detail?.items.length ?? 0;
    const prev = prevItemCountRef.current;
    if (count > prev && prev > 0) {
      const added = count - prev;
      const el = scrollerRef.current;
      if (el) {
        if (autoFollow) {
          requestAnimationFrame(() => {
            el.scrollTop = el.scrollHeight;
          });
        } else {
          setUnreadCount((c) => c + added);
        }
      }
    }
    prevItemCountRef.current = count;
  }, [detail?.items.length, autoFollow, scrollerRef]);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const maxScroll = el.scrollHeight - el.clientHeight;
    const distanceFromBottom = maxScroll - el.scrollTop;
    const atBottom = distanceFromBottom <= 96;
    if (atBottom && !autoFollow) {
      setAutoFollow(true);
      setUnreadCount(0);
    } else if (!atBottom && autoFollow && maxScroll > 140) {
      setAutoFollow(false);
    }
    if (onScrollRatio && maxScroll > 0) {
      onScrollRatio(el.scrollTop / maxScroll);
    }
  }, [autoFollow, onScrollRatio, scrollerRef]);

  const jumpToBottom = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    setAutoFollow(true);
    setUnreadCount(0);
    el.scrollTo({
      top: el.scrollHeight,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
  }, [scrollerRef]);

  const lastHandledSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!navCommand || navCommand.seq === lastHandledSeqRef.current) return;
    lastHandledSeqRef.current = navCommand.seq;
    const scroller = scrollerRef.current;
    if (!scroller) return;

    if (navCommand.target === "thinking") {
      if (visibleThinkingIds.length === 0) return;
      const currentIdx = focusedThinkingId
        ? visibleThinkingIds.indexOf(focusedThinkingId)
        : -1;
      let nextIdx: number;
      if (currentIdx === -1) {
        nextIdx = navCommand.direction > 0 ? 0 : visibleThinkingIds.length - 1;
      } else {
        nextIdx =
          (currentIdx + navCommand.direction + visibleThinkingIds.length) %
          visibleThinkingIds.length;
      }
      const nextId = visibleThinkingIds[nextIdx]!;
      setFocusedThinkingId(nextId);
      setActiveSignalKey(null);
      setAutoFollow(false);

      const node = scroller.querySelector(
        `[data-thinking-id="${CSS.escape(nextId)}"]`
      );
      if (node instanceof HTMLElement) {
        node.scrollIntoView({ block: "center", behavior: "instant" });
      }
      return;
    }

    if (navCommand.target === "signal") {
      if (visibleSignalKeys.length === 0) return;
      const currentIdx = activeSignalKey
        ? visibleSignalKeys.indexOf(activeSignalKey)
        : -1;
      let nextIdx: number;
      if (currentIdx === -1) {
        nextIdx = navCommand.direction > 0 ? 0 : visibleSignalKeys.length - 1;
      } else {
        nextIdx =
          (currentIdx + navCommand.direction + visibleSignalKeys.length) %
          visibleSignalKeys.length;
      }
      const nextKey = visibleSignalKeys[nextIdx]!;
      const itemId = nextKey.split(":")[0] ?? null;
      setActiveSignalKey(nextKey);
      setFocusedThinkingId(itemId);
      setAutoFollow(false);

      const node = scroller.querySelector(
        `[data-signal-key="${CSS.escape(nextKey)}"]`
      );
      if (node instanceof HTMLElement) {
        node.scrollIntoView({ block: "center", behavior: "instant" });
      }
    }
  }, [navCommand, visibleThinkingIds, visibleSignalKeys, focusedThinkingId, activeSignalKey, scrollerRef]);

  const handleToggleSignalKind = useCallback(
    (kind: SignalKind) => {
      setSignalKindFilter(signalKindFilter === kind ? null : kind);
    },
    [signalKindFilter, setSignalKindFilter]
  );

  if (loading && !detail) {
    return (
      <div className="trace-shell">
        <div className="trace-scroller">
          <div className={`trace-measure${compact ? " is-compact" : ""}`}>
            <div className="trace-loading" aria-busy="true">
              <div className="skeleton-line skeleton-title" />
              <div className="skeleton-line skeleton-meta" />
              <div className="skeleton-prose-block">
                <div className="skeleton-line skeleton-full" />
                <div className="skeleton-line skeleton-full" />
                <div className="skeleton-line skeleton-mid" />
              </div>
              <div className="skeleton-prose-block">
                <div className="skeleton-line skeleton-full" />
                <div className="skeleton-line skeleton-long" />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (error && !detail) {
    return (
      <div className="trace-shell">
        <div className="trace-empty-state">
          <p className="trace-empty-title">Could not load session</p>
          <p className="trace-empty-desc">{error}</p>
        </div>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="trace-shell">
        <div className="trace-empty-state">
          <p className="trace-empty-title">Select a session to read its trace</p>
          <p className="trace-empty-desc">
            Open the sessions drawer with [ or focus a live pane in WezTerm. Press 2 to open the unified multi-lab Timeline.
          </p>
        </div>
      </div>
    );
  }

  const { summary } = detail;
  const isSubagentView = Boolean(summary.parentSessionId || parentContext);
  const subagentsList =
    detail.subagents.length > 0
      ? detail.subagents
      : parentContext?.subagents ?? [];
  const leadSummary = parentContext?.leadSummary ?? summary;
  const hasTools = detail.items.some((i) => i.kind === "tool");
  const opaqueThinkingCount = detail.items.filter(
    (i) => i.kind === "thinking" && Boolean(i.opaqueReason),
  ).length;

  const statusLabel =
    streamStatus === "connected"
      ? summary.isActive
        ? "Live"
        : "Synced"
      : streamStatus === "reconnecting"
        ? "Reconnecting"
        : streamStatus === "connecting"
          ? "Connecting"
          : "Idle";

  const isSwarm =
    Boolean(leadSummary.swarmTitle) ||
    (summary.provider === "agy" &&
      subagentsList.some((sub) => Boolean(sub.agentName)));
  const showSignalKindStrip =
    totalSignals > 0 && (viewFilter === "signals" || signalKindFilter !== null);

  const displayTitle = (() => {
    const base = summary.swarmTitle || summary.title || "Untitled session";
    if (!summary.agentName) return base;
    if (base.toLowerCase().startsWith(summary.agentName.toLowerCase())) {
      return base;
    }
    return `${summary.agentName} · ${base}`;
  })();

  return (
    <div className={`trace-shell${compact ? " is-compact" : ""}`}>
      {!compact && (
        <div className="session-header">
          <div className="session-header-inner">
            {isSubagentView && (onReturnToLead || summary.parentSessionId) && (
              <div className="breadcrumb-row">
                <button
                  type="button"
                  className="breadcrumb-back"
                  onClick={() => {
                    if (onReturnToLead) {
                      onReturnToLead();
                    } else if (summary.parentSessionId && onSelectSessionId) {
                      onSelectSessionId(summary.parentSessionId, false);
                    }
                  }}
                >
                  <ArrowLeftIcon size={12} />
                  <span>Back to lead</span>
                </button>
                <span className="meta-middot" aria-hidden="true">·</span>
                <span className="breadcrumb-current">
                  {summary.agentName ? `Worker ${summary.agentName}` : "Subagent trace"}
                </span>
              </div>
            )}

            <h1 className="session-title">
              <LabHighlightedText text={displayTitle} />
            </h1>

            <div className="session-meta-row">
              <span className="lab-tag" data-lab={summary.provider}>
                {formatProviderTag(summary.provider)}
              </span>
              {summary.model && (
                <>
                  <span className="meta-middot" aria-hidden="true">·</span>
                  <span className="meta-mono">{summary.model}</span>
                </>
              )}
              <span className="meta-middot meta-hide-narrow" aria-hidden="true">·</span>
              <span
                className="meta-project meta-hide-narrow"
                title={summary.cwd || summary.project}
              >
                {shortProjectName(summary.project)}
              </span>
              <span className="meta-middot" aria-hidden="true">·</span>
              <span className="meta-stat" title={`Session ${shortSessionId(summary.id)}`}>
                {formatNumber(summary.thinkingCount)} thinking
              </span>
              {opaqueThinkingCount > 0 && (
                <>
                  <span className="meta-middot" aria-hidden="true">·</span>
                  <span
                    className="meta-stat meta-stat-withheld"
                    title="Reasoning turns encrypted or redacted by the provider API"
                  >
                    {formatNumber(opaqueThinkingCount)} withheld
                  </span>
                </>
              )}
              {summary.toolCount > 0 && (
                <>
                  <span className="meta-middot" aria-hidden="true">·</span>
                  <span className="meta-stat">
                    {formatNumber(summary.toolCount)} tools
                  </span>
                </>
              )}
              <span className="meta-middot" aria-hidden="true">·</span>
              <span
                className={`stream-status-inline stream-status-${streamStatus}${summary.isActive ? " is-live" : ""}`}
                title={`Stream status: ${statusLabel}`}
              >
                <span className="stream-pill-dot" aria-hidden="true" />
                <span>{statusLabel}</span>
              </span>
            </div>

            {subagentsList.length > 0 && onSelectSessionId && (
              <div className="subagent-strip" role="navigation" aria-label="Session subagents">
                <span className="strip-label">{isSwarm ? "Swarm" : "Agents"}</span>
                <div className="strip-items">
                  <button
                    type="button"
                    className={`strip-pill${summary.id === leadSummary.id ? " is-active" : ""}`}
                    onClick={() => {
                      if (onReturnToLead) {
                        onReturnToLead();
                      } else {
                        onSelectSessionId(leadSummary.id, false);
                      }
                    }}
                  >
                    {leadSummary.isActive && <span className="live-dot" aria-hidden="true" />}
                    <span>Lead</span>
                    {leadSummary.thinkingChars > 0 && (
                      <span className="strip-pill-meta">
                        {formatChars(leadSummary.thinkingChars)}
                      </span>
                    )}
                  </button>

                  {subagentsList.map((sub, idx) => {
                    const isCurrent = sub.id === summary.id;
                    const label = sub.agentName || sub.title?.trim() || `Subagent ${idx + 1}`;
                    const isWorkerActive =
                      sub.agentState === "working" || (!sub.agentState && sub.isActive);
                    const isWorkerWaiting = sub.agentState === "waiting";
                    const isWorkerEnded =
                      sub.agentState === "killed" || sub.agentState === "stopped";
                    const tooltip = [
                      label,
                      sub.agentState,
                      sub.title && sub.title !== label ? sub.title : undefined,
                      sub.thinkingChars > 0
                        ? `${formatChars(sub.thinkingChars)} thinking chars`
                        : undefined,
                    ]
                      .filter(Boolean)
                      .join(" · ");

                    return (
                      <button
                        key={sub.id}
                        type="button"
                        className={`strip-pill${isCurrent ? " is-active" : ""}${isWorkerEnded ? " is-ended" : ""}`}
                        onClick={() => onSelectSessionId(sub.id, true)}
                        title={tooltip}
                      >
                        {isWorkerActive ? (
                          <span className="live-dot" aria-hidden="true" />
                        ) : isWorkerWaiting ? (
                          <span className="wait-dot" aria-hidden="true" />
                        ) : null}
                        <span className="strip-pill-label">
                          <LabHighlightedText text={label} />
                        </span>
                        {sub.thinkingChars > 0 && (
                          <span className="strip-pill-meta">
                            {formatChars(sub.thinkingChars)}
                          </span>
                        )}
                        {sub.signalCount > 0 && (
                          <span
                            className="strip-signal-dot"
                            aria-label={`${sub.signalCount} signals`}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>

                {onOpenSwarmTimeline && (
                  <button
                    type="button"
                    className="strip-timeline-link"
                    onClick={() => onOpenSwarmTimeline(leadSummary.id)}
                    title={
                      isSwarm
                        ? "Open coordinator and swarm workers together in Timeline"
                        : "Open lead and subagents together in Timeline"
                    }
                  >
                    <TimelineIcon size={11} />
                    <span>{isSwarm ? "Swarm timeline" : "Timeline"}</span>
                  </button>
                )}
              </div>
            )}

            <div className="filter-bar">
              <div className="filter-group" role="group" aria-label="Trace filter">
                <button
                  type="button"
                  className={`filter-tab${viewFilter === "all" && !signalKindFilter ? " is-active" : ""}`}
                  onClick={() => {
                    setViewFilter("all");
                    setSignalKindFilter(null);
                  }}
                >
                  All
                </button>
                <button
                  type="button"
                  className={`filter-tab${viewFilter === "thinking" && !signalKindFilter ? " is-active" : ""}`}
                  onClick={() => {
                    setViewFilter("thinking");
                    setSignalKindFilter(null);
                  }}
                >
                  Thinking
                </button>
                <button
                  type="button"
                  className={`filter-tab${viewFilter === "signals" || signalKindFilter ? " is-active" : ""}`}
                  onClick={() => {
                    setViewFilter("signals");
                    setSignalKindFilter(null);
                  }}
                >
                  <span>Signals</span>
                  {totalSignals > 0 && (
                    <span className="filter-count is-signal">{totalSignals}</span>
                  )}
                </button>
              </div>

              <div className="filter-actions">
                {detail.linkedRuns.length > 0 && onOpenTimeline && (
                  <button
                    type="button"
                    className="ghost-action"
                    onClick={() => {
                      const ids = [
                        summary.id,
                        ...detail.linkedRuns.slice(0, 3).map((r) => r.id),
                      ];
                      onOpenTimeline(ids);
                    }}
                  >
                    <TimelineIcon size={11} />
                    <span>Timeline ({detail.linkedRuns.length + 1})</span>
                  </button>
                )}

                {hasTools && onToggleAllTools && (
                  <button
                    type="button"
                    className="ghost-action"
                    onClick={onToggleAllTools}
                    title="Toggle all tool rows (t)"
                  >
                    <span>{allToolsExpanded ? "Collapse tools" : "Expand tools"}</span>
                    <kbd className="kbd-inline">t</kbd>
                  </button>
                )}
              </div>
            </div>

            {showSignalKindStrip && (
              <div className="signal-strip" role="group" aria-label="Filter by signal kind">
                <span className="strip-label">Kind</span>
                <div className="strip-items">
                  {SIGNAL_ORDER.map((kind) => {
                    const count = signalCounts[kind];
                    if (count === 0) return null;
                    const meta = SIGNAL_META[kind];
                    const active = signalKindFilter === kind;
                    return (
                      <button
                        key={kind}
                        type="button"
                        className={`filter-tab filter-tab-signal${active ? " is-active" : ""}`}
                        onClick={() => handleToggleSignalKind(kind)}
                        title={meta.description}
                      >
                        <span>{meta.label}</span>
                        <span className="filter-count">{count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <div
        className="trace-scroller"
        ref={scrollerRef}
        onScroll={handleScroll}
      >
        <div className={`trace-measure${compact ? " is-compact" : ""}`}>
          {visibleItems.length === 0 ? (
            <div className="trace-empty-inline">
              <p className="trace-empty-title">
                {signalKindFilter
                  ? `No ${SIGNAL_META[signalKindFilter].label.toLowerCase()} signals in this session`
                  : viewFilter === "signals"
                    ? "No signals flagged in this session"
                    : viewFilter === "thinking"
                      ? "No thinking blocks recorded in this session"
                      : "Waiting for trace entries..."}
              </p>
              {(viewFilter !== "all" || signalKindFilter) && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    setViewFilter("all");
                    setSignalKindFilter(null);
                  }}
                >
                  Show all items
                </button>
              )}
            </div>
          ) : (
            <div className="trace-feed">
              {visibleItems.map((item) => {
                if (item.kind === "thinking") {
                  return (
                    <ThinkingBlock
                      key={item.id}
                      item={item}
                      turnNumber={thinkingTurnNumbers.get(item.id) ?? 1}
                      provider={summary.provider}
                      isFocused={focusedThinkingId === item.id}
                      activeSignalKey={
                        activeSignalKey?.startsWith(`${item.id}:`) ? activeSignalKey : null
                      }
                      onSelectSignalKind={handleToggleSignalKind}
                    />
                  );
                }

                if (item.kind === "tool" && item.tool) {
                  return (
                    <ToolRow
                      key={item.id}
                      tool={item.tool}
                      allExpanded={allToolsExpanded}
                      toggleVersion={toolsToggleVersion}
                    />
                  );
                }

                if (item.kind === "user") {
                  return (
                    <PromptBlock
                      key={item.id}
                      item={item}
                      provider={summary.provider}
                    />
                  );
                }

                if (item.kind === "assistant") {
                  return (
                    <AssistantBlock
                      key={item.id}
                      item={item}
                      provider={summary.provider}
                    />
                  );
                }

                if (
                  item.kind === "system" &&
                  (item.interAgent || item.origin === "agent" || item.origin === "subagent")
                ) {
                  return (
                    <PromptBlock
                      key={item.id}
                      item={item}
                      provider={summary.provider}
                    />
                  );
                }

                return <SystemLineBlock key={item.id} item={item} />;
              })}
            </div>
          )}
        </div>
      </div>

      {!autoFollow && unreadCount > 0 && (
        <button
          type="button"
          className="new-trace-pill"
          onClick={jumpToBottom}
        >
          <ArrowDownIcon size={12} />
          <span>New trace below ({unreadCount})</span>
        </button>
      )}
    </div>
  );
}
