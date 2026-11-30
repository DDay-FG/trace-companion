import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionDetail, SessionSummary, SignalKind } from "../../shared/types.ts";
import {
  fetchCompareSessions,
  fetchSessionDetail,
  mergeTraceItems,
  subscribeSessionStream,
  type RedactionQuery,
  type StreamStatus,
} from "../api.ts";
import {
  formatChars,
  formatProviderTag,
  PROVIDERS,
  shortProjectName,
  shortSessionId,
} from "../format.ts";
import { ChevronDownIcon, CloseIcon, PlusIcon } from "../icons.tsx";
import { TraceStream, type ViewFilter } from "./TraceStream.tsx";

interface CompareColumnProps {
  sessionId: string | null;
  initialDetail?: SessionDetail | null;
  allSessions: SessionSummary[];
  redaction: RedactionQuery;
  allToolsExpanded: boolean;
  toolsToggleVersion: number;
  canRemove: boolean;
  onSelectSession: (id: string) => void;
  onRemove: () => void;
  syncScroll: boolean;
  registerScroller: (key: string, el: HTMLDivElement | null) => void;
  onScrollSync: (sourceKey: string, ratio: number) => void;
  columnKey: string;
  isPrimary?: boolean;
}

function CompareColumn({
  sessionId,
  initialDetail,
  allSessions,
  redaction,
  allToolsExpanded,
  toolsToggleVersion,
  canRemove,
  onSelectSession,
  onRemove,
  syncScroll,
  registerScroller,
  onScrollSync,
  columnKey,
  isPrimary = false,
}: CompareColumnProps) {
  const [detail, setDetail] = useState<SessionDetail | null>(initialDetail ?? null);
  const [loading, setLoading] = useState<boolean>(Boolean(sessionId && !initialDetail));
  const [error, setError] = useState<string | null>(null);
  const [streamStatus, setStreamStatus] = useState<StreamStatus>("idle");
  const [viewFilter, setViewFilter] = useState<ViewFilter>("all");
  const [signalKindFilter, setSignalKindFilter] = useState<SignalKind | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    registerScroller(columnKey, scrollerRef.current);
    return () => registerScroller(columnKey, null);
  }, [columnKey, registerScroller, detail?.summary.id]);

  useEffect(() => {
    if (!sessionId) {
      setDetail(null);
      setLoading(false);
      setStreamStatus("idle");
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);
    if (redaction.cameraSafe) {
      setDetail(null);
    }

    fetchSessionDetail(sessionId, {
      ...redaction,
      signal: controller.signal,
    })
      .then((loaded) => {
        setDetail(loaded);
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Failed to load session.");
        setLoading(false);
      });

    const unsubscribe = subscribeSessionStream(sessionId, redaction, {
      onInit: (initDetail) => {
        setDetail(initDetail);
        setLoading(false);
        setError(null);
      },
      onAppend: (payload) => {
        setDetail((curr) => {
          if (!curr) return curr;
          return {
            ...curr,
            summary: payload.summary ?? curr.summary,
            byteOffset: payload.byteOffset ?? curr.byteOffset,
            subagents: payload.subagents ?? curr.subagents,
            items: mergeTraceItems(curr.items, payload.items),
          };
        });
      },
      onStatus: setStreamStatus,
    });

    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [sessionId, redaction.cameraSafe, redaction.blurTerms]);

  const groupedSessions = useMemo(() => {
    const groups = new Map<string, SessionSummary[]>();
    for (const p of PROVIDERS) {
      groups.set(p.id, []);
    }
    for (const s of allSessions) {
      const bucket = groups.get(s.provider) ?? [];
      bucket.push(s);
      groups.set(s.provider, bucket);
    }
    return groups;
  }, [allSessions]);

  const summary = detail?.summary;
  const providerTag = summary ? formatProviderTag(summary.provider) : "UNASSIGNED";

  return (
    <section
      className="compare-column"
      aria-label={`${providerTag} comparison column`}
    >
      <div
        className={`compare-col-accent${isPrimary ? " is-primary" : ""}`}
        aria-hidden="true"
      />
      <header className="compare-col-head">
        <div className="compare-col-top">
          <div className="compare-col-select-wrap">
            <select
              className="compare-select"
              value={sessionId ?? ""}
              onChange={(e) => onSelectSession(e.target.value)}
              aria-label="Choose session for column"
            >
              {!sessionId && <option value="">Select a session...</option>}
              {PROVIDERS.map((p) => {
                const list = groupedSessions.get(p.id) ?? [];
                if (list.length === 0) return null;
                return (
                  <optgroup key={p.id} label={p.monoTag}>
                    {list.map((s) => (
                      <option key={s.id} value={s.id}>
                        {`${s.title || shortSessionId(s.id)} (${formatChars(s.thinkingChars)})`}
                      </option>
                    ))}
                  </optgroup>
                );
              })}
            </select>
            <ChevronDownIcon size={12} className="compare-select-caret" />
          </div>

          {canRemove && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={onRemove}
              aria-label="Remove comparison column"
              title="Remove column"
            >
              <CloseIcon size={12} />
            </button>
          )}
        </div>

        <div className="compare-col-meta">
          <div className="compare-col-specs">
            <span className="meta-provider-tag">{providerTag}</span>
            {summary?.model && <span className="meta-mono">{summary.model}</span>}
            {summary && (
              <span className="meta-mono" title={summary.id}>
                {shortSessionId(summary.id)}
              </span>
            )}
            {summary && (
              <span className="meta-project">{shortProjectName(summary.project)}</span>
            )}
          </div>

          <div className="compare-col-filters">
            <button
              type="button"
              className={`mini-chip${viewFilter === "all" && !signalKindFilter ? " is-active" : ""}`}
              onClick={() => {
                setViewFilter("all");
                setSignalKindFilter(null);
              }}
            >
              All
            </button>
            <button
              type="button"
              className={`mini-chip${viewFilter === "signals" ? " is-active" : ""}`}
              onClick={() => {
                setViewFilter("signals");
                setSignalKindFilter(null);
              }}
            >
              Signals{summary && summary.signalCount > 0 ? ` (${summary.signalCount})` : ""}
            </button>
            <button
              type="button"
              className={`mini-chip${viewFilter === "thinking" ? " is-active" : ""}`}
              onClick={() => {
                setViewFilter("thinking");
                setSignalKindFilter(null);
              }}
            >
              Thinking
            </button>
          </div>
        </div>
      </header>

      <div className="compare-col-body">
        <TraceStream
          detail={detail}
          loading={loading}
          error={error}
          streamStatus={streamStatus}
          allToolsExpanded={allToolsExpanded}
          toolsToggleVersion={toolsToggleVersion}
          compact
          viewFilter={viewFilter}
          onChangeViewFilter={setViewFilter}
          signalKindFilter={signalKindFilter}
          onChangeSignalKindFilter={setSignalKindFilter}
          scrollContainerRef={scrollerRef}
          onScrollRatio={
            syncScroll ? (ratio) => onScrollSync(columnKey, ratio) : undefined
          }
        />
      </div>
    </section>
  );
}

interface CompareViewProps {
  allSessions: SessionSummary[];
  initialIds: string[];
  redaction: RedactionQuery;
  allToolsExpanded: boolean;
  toolsToggleVersion: number;
  onToggleAllTools: () => void;
}

export function CompareView({
  allSessions,
  initialIds,
  redaction,
  allToolsExpanded,
  toolsToggleVersion,
  onToggleAllTools,
}: CompareViewProps) {
  const [columnIds, setColumnIds] = useState<Array<string | null>>(
    initialIds.length >= 2 ? initialIds.slice(0, 3) : []
  );
  const [prefetchedMap, setPrefetchedMap] = useState<Record<string, SessionDetail>>({});
  const [loadingInit, setLoadingInit] = useState<boolean>(initialIds.length < 2);
  const [syncScroll, setSyncScroll] = useState<boolean>(false);
  const [mobileTabIdx, setMobileTabIdx] = useState<number>(0);

  const scrollersRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const syncingRef = useRef<boolean>(false);

  useEffect(() => {
    if (initialIds.length >= 2) {
      setColumnIds(initialIds.slice(0, 3));
      setLoadingInit(false);
    }
  }, [initialIds.join(",")]);

  useEffect(() => {
    if (columnIds.length >= 2) {
      setLoadingInit(false);
      return;
    }

    const controller = new AbortController();
    setLoadingInit(true);

    fetchCompareSessions({
      ...redaction,
      signal: controller.signal,
    })
      .then((details) => {
        if (controller.signal.aborted) return;
        const map: Record<string, SessionDetail> = {};
        const picked: string[] = [];
        for (const d of details.slice(0, 3)) {
          map[d.summary.id] = d;
          picked.push(d.summary.id);
        }
        if (picked.length < 2 && allSessions.length > 0) {
          const seenProviders = new Set<string>(
            details.map((d) => d.summary.provider)
          );
          for (const s of allSessions) {
            if (picked.length >= 3) break;
            if (picked.includes(s.id)) continue;
            if (!seenProviders.has(s.provider) || picked.length < 2) {
              seenProviders.add(s.provider);
              picked.push(s.id);
            }
          }
        }
        setPrefetchedMap(map);
        setColumnIds(picked.length >= 2 ? picked : [picked[0] ?? null, null]);
        setLoadingInit(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        const fallback: Array<string | null> = [];
        const seenProviders = new Set<string>();
        for (const s of allSessions) {
          if (fallback.length >= 3) break;
          if (!seenProviders.has(s.provider)) {
            seenProviders.add(s.provider);
            fallback.push(s.id);
          }
        }
        for (const s of allSessions) {
          if (fallback.length >= 2) break;
          if (!fallback.includes(s.id)) fallback.push(s.id);
        }
        setColumnIds(fallback.length >= 2 ? fallback : [fallback[0] ?? null, null]);
        setLoadingInit(false);
      });

    return () => controller.abort();
  }, [columnIds.length, allSessions.length, redaction.cameraSafe, redaction.blurTerms]);

  const registerScroller = useCallback((key: string, el: HTMLDivElement | null) => {
    if (el) {
      scrollersRef.current.set(key, el);
    } else {
      scrollersRef.current.delete(key);
    }
  }, []);

  const handleScrollSync = useCallback((sourceKey: string, ratio: number) => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    scrollersRef.current.forEach((el, key) => {
      if (key === sourceKey) return;
      const max = el.scrollHeight - el.clientHeight;
      if (max > 0) {
        el.scrollTop = ratio * max;
      }
    });
    requestAnimationFrame(() => {
      syncingRef.current = false;
    });
  }, []);

  const handleAddColumn = () => {
    if (columnIds.length >= 3) return;
    const chosenSet = new Set(columnIds.filter(Boolean) as string[]);
    const chosenProviders = new Set(
      allSessions.filter((s) => chosenSet.has(s.id)).map((s) => s.provider)
    );
    const nextCandidate =
      allSessions.find((s) => !chosenSet.has(s.id) && !chosenProviders.has(s.provider)) ??
      allSessions.find((s) => !chosenSet.has(s.id));
    setColumnIds((prev) => [...prev, nextCandidate?.id ?? null]);
  };

  const handleRemoveColumn = (index: number) => {
    if (columnIds.length <= 2) return;
    setColumnIds((prev) => prev.filter((_, idx) => idx !== index));
    setMobileTabIdx((curr) => Math.max(0, Math.min(curr, columnIds.length - 2)));
  };

  const handleChangeColumnSession = (index: number, nextId: string) => {
    setColumnIds((prev) => prev.map((id, idx) => (idx === index ? nextId || null : id)));
  };

  const safeTabIdx = Math.min(mobileTabIdx, Math.max(0, columnIds.length - 1));

  return (
    <div className="compare-view">
      <div className="compare-toolbar">
        <div className="compare-toolbar-left">
          <span className="compare-heading">Multi-lab split</span>
          <span className="compare-sub">{columnIds.length} columns</span>
        </div>

        <div className="compare-toolbar-right">
          <button
            type="button"
            className={`action-chip${syncScroll ? " is-active" : ""}`}
            aria-pressed={syncScroll}
            onClick={() => setSyncScroll((prev) => !prev)}
          >
            Sync scroll
          </button>

          <button
            type="button"
            className="action-chip"
            onClick={onToggleAllTools}
          >
            <span>{allToolsExpanded ? "Collapse tools" : "Expand tools"}</span>
            <kbd className="kbd-inline">t</kbd>
          </button>

          {columnIds.length < 3 && (
            <button
              type="button"
              className="action-chip"
              onClick={handleAddColumn}
            >
              <PlusIcon size={12} />
              <span>Add column</span>
            </button>
          )}
        </div>
      </div>

      {columnIds.length > 0 && (
        <div className="compare-mobile-tabs" role="tablist" aria-label="Comparison panes">
          {columnIds.map((id, idx) => {
            const match = allSessions.find((s) => s.id === id);
            const label = match ? formatProviderTag(match.provider) : `PANE ${idx + 1}`;
            return (
              <button
                key={`tab-${idx}`}
                type="button"
                role="tab"
                aria-selected={safeTabIdx === idx}
                className={`compare-mobile-tab${safeTabIdx === idx ? " is-active" : ""}`}
                onClick={() => setMobileTabIdx(idx)}
              >
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      )}

      {loadingInit && columnIds.length === 0 ? (
        <div className="trace-empty-state">
          <p className="trace-empty-title">Loading cross-lab sessions...</p>
        </div>
      ) : (
        <div
          className={`compare-grid compare-cols-${columnIds.length}`}
          data-mobile-tab={safeTabIdx}
        >
          {columnIds.map((id, idx) => (
            <div
              key={`col-slot-${idx}`}
              className={`compare-slot${safeTabIdx === idx ? " is-mobile-active" : ""}`}
            >
              <CompareColumn
                columnKey={`col-${idx}`}
                sessionId={id}
                initialDetail={id ? prefetchedMap[id] ?? null : null}
                allSessions={allSessions}
                redaction={redaction}
                allToolsExpanded={allToolsExpanded}
                toolsToggleVersion={toolsToggleVersion}
                canRemove={columnIds.length > 2}
                onSelectSession={(nextId) => handleChangeColumnSession(idx, nextId)}
                onRemove={() => handleRemoveColumn(idx)}
                syncScroll={syncScroll}
                registerScroller={registerScroller}
                onScrollSync={handleScrollSync}
                isPrimary={idx === 0}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
