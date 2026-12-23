import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  HerdrPaneSummary,
  HerdrSnapshotResponse,
  Provider,
  SessionDetail,
  SessionSummary,
  SignalKind,
} from "../shared/types.ts";
import {
  fetchHerdrSnapshot,
  fetchSessionDetail,
  fetchSessions,
  mergeTraceItems,
  subscribeHerdrStream,
  subscribeSessionStream,
  type StreamStatus,
} from "./api.ts";
import { HerdrRail } from "./components/HerdrRail.tsx";
import { ShortcutsModal } from "./components/ShortcutsModal.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { TimelineView, type TimelineZoom } from "./components/TimelineView.tsx";
import { TopBar } from "./components/TopBar.tsx";
import { TraceStream, type NavCommand, type ViewFilter } from "./components/TraceStream.tsx";
import { parseInitialUrlOptions, syncUrlOptions } from "./format.ts";
import {
  cycleGlassPreset,
  isGlassModeRequested,
  postGlassAction,
  readInitialGlassState,
  subscribeGlassState,
  type GlassState,
} from "./glassBridge.ts";

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

const ZOOM_STEPS: TimelineZoom[] = ["compact", "balanced", "detailed"];

export function App() {
  const initialUrl = useMemo(() => parseInitialUrlOptions(), []);
  const initialGlass = useMemo(() => readInitialGlassState(), []);
  const [glassState, setGlassState] = useState<GlassState>(initialGlass);
  const glassMode = useMemo(
    () => initialUrl.glass || glassState.native || isGlassModeRequested(),
    [initialUrl.glass, glassState.native]
  );

  const [viewportWidth, setViewportWidth] = useState<number>(() => window.innerWidth);

  const [theme, setTheme] = useState<"dark" | "light">(() => {
    if (initialGlass.native) return initialGlass.theme;
    const attr = document.documentElement.getAttribute("data-theme");
    return attr === "light" ? "light" : "dark";
  });

  const [cameraSafe, setCameraSafe] = useState<boolean>(initialUrl.cameraSafe);
  const [blurTerms, setBlurTerms] = useState<string>(initialUrl.blurTerms);
  const [mode, setMode] = useState<"single" | "timeline">(initialUrl.mode);
  const [timelineZoom, setTimelineZoom] = useState<TimelineZoom>("balanced");

  // Start sidebar collapsed in native/glass mode OR narrow viewports (< 960px)
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    const startGlass = initialUrl.glass || initialGlass.native;
    if (startGlass) return false;
    return window.innerWidth >= 960;
  });

  const [providerFilter, setProviderFilter] = useState<Provider | "all">("all");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [debouncedQuery, setDebouncedQuery] = useState<string>("");

  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [allSessionsCache, setAllSessionsCache] = useState<SessionSummary[]>([]);
  const [timelineSessionsCache, setTimelineSessionsCache] = useState<SessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState<boolean>(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState<number>(0);
  const [silentRefreshTick, setSilentRefreshTick] = useState<number>(0);

  // Live herdr pane binding (pause auto-follow when an explicit ?session= deep link is provided)
  const [herdrSnapshot, setHerdrSnapshot] = useState<HerdrSnapshotResponse | null>(null);
  const [followHerdr, setFollowHerdr] = useState<boolean>(() => !initialUrl.sessionId);
  const lastFollowedSessionRef = useRef<string | null>(null);
  const userPinnedSelectionRef = useRef<boolean>(Boolean(initialUrl.sessionId));
  const lastHerdrSigRef = useRef<string>("");

  const [selectedId, setSelectedId] = useState<string | null>(initialUrl.sessionId);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [streamStatus, setStreamStatus] = useState<StreamStatus>("idle");

  const [parentContext, setParentContext] = useState<{
    leadSummary: SessionSummary;
    subagents: SessionSummary[];
  } | null>(null);

  const [timelineIds, setTimelineIds] = useState<string[]>(initialUrl.ids);
  const [timelineExpandSwarm, setTimelineExpandSwarm] = useState<boolean>(
    initialUrl.expandSwarm
  );
  const [viewFilter, setViewFilter] = useState<ViewFilter>("all");
  const [signalKindFilter, setSignalKindFilter] = useState<SignalKind | null>(null);
  const [allToolsExpanded, setAllToolsExpanded] = useState<boolean>(false);
  const [toolsToggleVersion, setToolsToggleVersion] = useState<number>(0);
  const [shortcutsOpen, setShortcutsOpen] = useState<boolean>(false);
  const [navCommand, setNavCommand] = useState<NavCommand | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const navSeqRef = useRef<number>(0);

  // Track viewport width and auto-collapse sidebar when crossing below 960px
  const prevWidthRef = useRef<number>(window.innerWidth);
  useEffect(() => {
    const onResize = () => {
      const nextWidth = window.innerWidth;
      if (prevWidthRef.current >= 960 && nextWidth < 960) {
        setSidebarOpen(false);
      }
      prevWidthRef.current = nextWidth;
      setViewportWidth(nextWidth);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Subscribe to native macOS glass bridge state updates
  useEffect(() => {
    return subscribeGlassState((next) => {
      setGlassState(next);
      setTheme(next.theme);
    });
  }, []);

  // Sync glass mode classes & preset attribute on <html> and <body>
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("glass-mode", glassMode);
    document.body.classList.toggle("glass-mode", glassMode);
    root.classList.toggle("native-glass", glassState.native);
    root.setAttribute("data-glass-preset", glassState.preset);
    try {
      localStorage.setItem("traceCompanion.glassPreset", glassState.preset);
    } catch {
      // Ignore storage errors
    }
  }, [glassMode, glassState.native, glassState.preset]);

  // Sync theme to document root + meta theme-color + localStorage
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("traceCompanion.theme", theme);
    } catch {
      // Ignore storage failures
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]:not([media])');
    const color = theme === "light" ? "#F5F6F7" : "#0C0E11";
    if (metaTheme) {
      metaTheme.setAttribute("content", color);
    } else {
      const tag = document.createElement("meta");
      tag.name = "theme-color";
      tag.content = color;
      document.head.appendChild(tag);
    }
  }, [theme]);

  // Sync URL query params while preserving ?glass=1 and ?expandSwarm=1
  useEffect(() => {
    syncUrlOptions({
      cameraSafe,
      blurTerms,
      mode,
      glass: initialUrl.glass,
      expandSwarm: timelineExpandSwarm,
    });
  }, [cameraSafe, blurTerms, mode, initialUrl.glass, timelineExpandSwarm]);

  // Debounce search input
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchQuery);
    }, 140);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  // Subscribe to live herdr pane state
  useEffect(() => {
    const controller = new AbortController();
    fetchHerdrSnapshot({
      cameraSafe,
      blurTerms,
      signal: controller.signal,
    })
      .then((snap) => {
        if (!controller.signal.aborted) {
          setHerdrSnapshot(snap);
        }
      })
      .catch(() => {});

    const unsubscribe = subscribeHerdrStream(
      { cameraSafe, blurTerms },
      {
        onSnapshot: (snap) => {
          setHerdrSnapshot(snap);
        },
      }
    );

    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [cameraSafe, blurTerms]);

  // Auto-follow focused herdr pane whenever Follow Herdr is ON
  useEffect(() => {
    if (!followHerdr || mode !== "single" || userPinnedSelectionRef.current) return;
    if (!herdrSnapshot?.available || herdrSnapshot.panes.length === 0) return;

    const focusedPane =
      herdrSnapshot.panes.find((p) => p.focused) ??
      herdrSnapshot.panes.find((p) => p.paneId === herdrSnapshot.focusedPaneId);
    const matchedId = focusedPane?.matchedSessionId;
    if (!matchedId) return;

    if (matchedId !== lastFollowedSessionRef.current) {
      lastFollowedSessionRef.current = matchedId;
      if (selectedId !== matchedId) {
        setParentContext(null);
        setSelectedId(matchedId);
        setViewFilter("all");
        setSignalKindFilter(null);
      }
    }
  }, [herdrSnapshot, followHerdr, mode, selectedId]);

  // Refresh session summaries gently whenever herdr pane status or active swarm counts shift
  useEffect(() => {
    if (!herdrSnapshot?.available) return;
    const sig = herdrSnapshot.panes
      .map(
        (p) =>
          `${p.paneId}:${p.status}:${p.focused ? 1 : 0}:${p.matchedSessionId ?? ""}:${p.activeSubagentCount ?? 0}`
      )
      .join("|");
    if (lastHerdrSigRef.current && lastHerdrSigRef.current !== sig) {
      setSilentRefreshTick((t) => t + 1);
    }
    lastHerdrSigRef.current = sig;
  }, [herdrSnapshot]);

  // Fetch filtered sessions list (silent on background ticks so list never flashes)
  const sessionsLoadedOnceRef = useRef<boolean>(false);
  useEffect(() => {
    const controller = new AbortController();
    const isInitialOrFilterChange = !sessionsLoadedOnceRef.current;
    if (isInitialOrFilterChange) {
      setSessionsLoading(true);
    }
    setSessionsError(null);

    fetchSessions({
      provider: providerFilter,
      q: debouncedQuery,
      limit: 120,
      cameraSafe,
      blurTerms,
      signal: controller.signal,
    })
      .then((list) => {
        if (controller.signal.aborted) return;
        sessionsLoadedOnceRef.current = true;
        setSessions(list);
        if (providerFilter === "all" && !debouncedQuery) {
          setAllSessionsCache(list);
        }
        setSessionsLoading(false);
        setSelectedId((curr) => {
          if (curr) return curr;
          return list[0]?.id ?? null;
        });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setSessionsError(
          err instanceof Error ? err.message : "Could not fetch sessions."
        );
        setSessionsLoading(false);
      });

    return () => controller.abort();
  }, [providerFilter, debouncedQuery, cameraSafe, blurTerms, refreshTick, silentRefreshTick]);

  // Keep unfiltered sessions cache fresh for Timeline lane dropdowns
  useEffect(() => {
    if (providerFilter === "all" && !debouncedQuery) return;
    const controller = new AbortController();
    fetchSessions({
      provider: "all",
      limit: 120,
      cameraSafe,
      blurTerms,
      signal: controller.signal,
    })
      .then((list) => {
        if (!controller.signal.aborted) setAllSessionsCache(list);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [cameraSafe, blurTerms, providerFilter, debouncedQuery, silentRefreshTick]);

  // Fetch subagent-inclusive session pool while in Timeline mode so swarm workers appear cleanly in lane pickers
  useEffect(() => {
    if (mode !== "timeline") return;
    const controller = new AbortController();
    fetchSessions({
      provider: "all",
      limit: 160,
      includeSubagents: true,
      cameraSafe,
      blurTerms,
      signal: controller.signal,
    })
      .then((list) => {
        if (!controller.signal.aborted) setTimelineSessionsCache(list);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [mode, cameraSafe, blurTerms, refreshTick, silentRefreshTick]);

  // Background session list refresh (every 6s while visible)
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        setSilentRefreshTick((t) => t + 1);
      }
    }, 6000);
    return () => window.clearInterval(id);
  }, []);

  // Load active session detail & subscribe to live SSE stream in Single mode
  useEffect(() => {
    if (mode !== "single" || !selectedId) {
      if (!selectedId) {
        setDetail(null);
        setDetailLoading(false);
        setStreamStatus("idle");
      }
      return;
    }

    const controller = new AbortController();
    setDetailLoading(true);
    setDetailError(null);
    if (cameraSafe) {
      setDetail(null);
    }

    let loaded = false;
    const applyDetail = (next: SessionDetail) => {
      loaded = true;
      setDetail(next);
      setDetailLoading(false);
      setDetailError(null);
      if (!next.summary.parentSessionId && next.subagents.length > 0) {
        setParentContext(null);
      }
    };

    // The stream sends the full session first. An EventSource error has no text, so ask once
    // over plain HTTP when the stream fails before that.
    let askedOverHttp = false;
    const loadOverHttp = () => {
      if (askedOverHttp || loaded) return;
      askedOverHttp = true;
      fetchSessionDetail(selectedId, { cameraSafe, blurTerms, signal: controller.signal })
        .then((next) => {
          if (!controller.signal.aborted && !loaded) applyDetail(next);
        })
        .catch((err) => {
          if (controller.signal.aborted || loaded) return;
          setDetailError(
            err instanceof Error ? err.message : "Could not load session detail."
          );
          setDetailLoading(false);
        });
    };

    const unsubscribe = subscribeSessionStream(
      selectedId,
      { cameraSafe, blurTerms },
      {
        onInit: applyDetail,
        onAppend: (payload) => {
          setDetail((curr) => {
            if (!curr || curr.summary.id !== selectedId) return curr;
            const updatedSummary = payload.summary ?? curr.summary;
            return {
              ...curr,
              summary: updatedSummary,
              byteOffset: payload.byteOffset ?? curr.byteOffset,
              subagents: payload.subagents ?? curr.subagents,
              items: mergeTraceItems(curr.items, payload.items),
            };
          });
          if (payload.summary) {
            const nextSummary = payload.summary;
            setSessions((list) =>
              list.map((s) => (s.id === nextSummary.id ? nextSummary : s))
            );
            setAllSessionsCache((list) =>
              list.map((s) => (s.id === nextSummary.id ? nextSummary : s))
            );
          }
        },
        onSubagents: (payload) => {
          setDetail((curr) => {
            if (!curr || curr.summary.id !== selectedId) return curr;
            return {
              ...curr,
              summary: payload.summary ?? curr.summary,
              subagents: payload.subagents,
            };
          });
          if (payload.summary) {
            const nextSummary = payload.summary;
            setSessions((list) =>
              list.map((s) => (s.id === nextSummary.id ? nextSummary : s))
            );
            setAllSessionsCache((list) =>
              list.map((s) => (s.id === nextSummary.id ? nextSummary : s))
            );
            setParentContext((curr) => {
              if (!curr || curr.leadSummary.id !== nextSummary.id) return curr;
              return {
                leadSummary: nextSummary,
                subagents: payload.subagents,
              };
            });
          }
        },
        onSummary: (nextSummary) => {
          setDetail((curr) => {
            if (!curr || curr.summary.id !== nextSummary.id) return curr;
            return { ...curr, summary: nextSummary };
          });
          setSessions((list) =>
            list.map((s) => (s.id === nextSummary.id ? nextSummary : s))
          );
          setAllSessionsCache((list) =>
            list.map((s) => (s.id === nextSummary.id ? nextSummary : s))
          );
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
  }, [mode, selectedId, cameraSafe, blurTerms]);

  const handleToggleAllTools = useCallback(() => {
    setAllToolsExpanded((prev) => !prev);
    setToolsToggleVersion((v) => v + 1);
  }, []);

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      postGlassAction({ action: "setTheme", theme: next });
      return next;
    });
  }, []);

  const handleToggleDock = useCallback(() => {
    setGlassState((prev) => ({ ...prev, docked: !prev.docked }));
    postGlassAction({ action: "toggleDock" });
  }, []);

  const handleTogglePin = useCallback(() => {
    setGlassState((prev) => ({ ...prev, pinned: !prev.pinned }));
    postGlassAction({ action: "togglePin" });
  }, []);

  const handleCycleGlassPreset = useCallback(() => {
    setGlassState((prev) => {
      const nextPreset = cycleGlassPreset(prev.preset);
      postGlassAction({ action: "setPreset", preset: nextPreset });
      return { ...prev, preset: nextPreset };
    });
  }, []);

  const handleSelectSession = useCallback((session: SessionSummary) => {
    userPinnedSelectionRef.current = true;
    setFollowHerdr(false);
    setParentContext(null);
    setSelectedId(session.id);
    setViewFilter("all");
    setSignalKindFilter(null);
    setMode("single");
  }, []);

  const handleOpenSingleSession = useCallback((sessionId: string) => {
    userPinnedSelectionRef.current = true;
    setFollowHerdr(false);
    setParentContext(null);
    setSelectedId(sessionId);
    setViewFilter("all");
    setSignalKindFilter(null);
    setMode("single");
  }, []);

  const handleSelectHerdrPane = useCallback((pane: HerdrPaneSummary) => {
    if (!pane.matchedSessionId) return;
    if (pane.focused) {
      userPinnedSelectionRef.current = false;
      lastFollowedSessionRef.current = pane.matchedSessionId;
      setFollowHerdr(true);
    } else {
      userPinnedSelectionRef.current = true;
      setFollowHerdr(false);
    }
    setParentContext(null);
    setSelectedId(pane.matchedSessionId);
    setViewFilter("all");
    setSignalKindFilter(null);
    setMode("single");
  }, []);

  const handleToggleFollowHerdr = useCallback(() => {
    setFollowHerdr((prev) => {
      const next = !prev;
      if (next && herdrSnapshot?.available) {
        const focusedPane =
          herdrSnapshot.panes.find((p) => p.focused) ??
          herdrSnapshot.panes.find((p) => p.paneId === herdrSnapshot.focusedPaneId);
        if (focusedPane?.matchedSessionId) {
          userPinnedSelectionRef.current = false;
          lastFollowedSessionRef.current = focusedPane.matchedSessionId;
          setParentContext(null);
          setSelectedId(focusedPane.matchedSessionId);
          setViewFilter("all");
          setSignalKindFilter(null);
          setMode("single");
        }
      }
      return next;
    });
  }, [herdrSnapshot]);

  const handleSelectSessionById = useCallback(
    (id: string, preserveParent = false) => {
      userPinnedSelectionRef.current = true;
      setFollowHerdr(false);
      if (preserveParent && detail && !parentContext) {
        setParentContext({
          leadSummary: detail.summary,
          subagents: detail.subagents,
        });
      } else if (!preserveParent) {
        setParentContext(null);
      }
      setSelectedId(id);
      setViewFilter("all");
      setSignalKindFilter(null);
    },
    [detail, parentContext]
  );

  const handleReturnToLead = useCallback(() => {
    const targetId =
      parentContext?.leadSummary.id ?? detail?.summary.parentSessionId ?? null;
    setParentContext(null);
    if (targetId) {
      setSelectedId(targetId);
      setViewFilter("all");
      setSignalKindFilter(null);
    }
  }, [parentContext, detail?.summary.parentSessionId]);

  const handleUpdateBlurTerms = useCallback((next: string) => {
    setBlurTerms(next);
    if (next.trim().length > 0) {
      setCameraSafe(true);
    }
  }, []);

  const handleChangeMode = useCallback((nextMode: "single" | "timeline") => {
    setMode(nextMode);
    if (nextMode === "timeline" && window.innerWidth < 1280) {
      setSidebarOpen(false);
    }
  }, []);

  const handleOpenTimelineWithIds = useCallback(
    (ids: string[]) => {
      setTimelineExpandSwarm(false);
      setTimelineIds(ids);
      handleChangeMode("timeline");
    },
    [handleChangeMode]
  );

  const handleOpenSwarmTimeline = useCallback(
    (coordinatorId: string) => {
      setTimelineIds([coordinatorId]);
      setTimelineExpandSwarm(true);
      handleChangeMode("timeline");
    },
    [handleChangeMode]
  );

  const handleToggleTimelineExpandSwarm = useCallback(
    (next: boolean, coordinatorId?: string) => {
      setTimelineExpandSwarm(next);
      if (next && coordinatorId) {
        setTimelineIds([coordinatorId]);
      }
    },
    []
  );

  const triggerNav = useCallback((target: "thinking" | "signal", direction: 1 | -1) => {
    navSeqRef.current += 1;
    setNavCommand({ target, direction, seq: navSeqRef.current });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "Escape") {
        if (shortcutsOpen) {
          setShortcutsOpen(false);
          return;
        }
        if (document.activeElement === searchInputRef.current) {
          searchInputRef.current?.blur();
          return;
        }
        return;
      }

      if (isEditableElement(e.target)) return;

      switch (e.key) {
        case "?":
          e.preventDefault();
          setShortcutsOpen((prev) => !prev);
          break;
        case "[":
          e.preventDefault();
          setSidebarOpen((prev) => !prev);
          break;
        case "/":
          e.preventDefault();
          setSidebarOpen(true);
          window.setTimeout(() => {
            searchInputRef.current?.focus();
            searchInputRef.current?.select();
          }, 0);
          break;
        case "c":
          e.preventDefault();
          setCameraSafe((prev) => !prev);
          break;
        case "f":
          if (herdrSnapshot?.available) {
            e.preventDefault();
            handleToggleFollowHerdr();
          }
          break;
        case "t":
          if (mode === "single") {
            e.preventDefault();
            handleToggleAllTools();
          }
          break;
        case "1":
          e.preventDefault();
          handleChangeMode("single");
          break;
        case "2":
          e.preventDefault();
          handleChangeMode("timeline");
          break;
        case "-":
          if (mode === "timeline") {
            e.preventDefault();
            setTimelineZoom((curr) => {
              const i = ZOOM_STEPS.indexOf(curr);
              return ZOOM_STEPS[Math.max(0, i - 1)]!;
            });
          }
          break;
        case "=":
        case "+":
          if (mode === "timeline") {
            e.preventDefault();
            setTimelineZoom((curr) => {
              const i = ZOOM_STEPS.indexOf(curr);
              return ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, i + 1)]!;
            });
          }
          break;
        case "j":
          if (mode === "single") {
            e.preventDefault();
            triggerNav("thinking", 1);
          }
          break;
        case "k":
          if (mode === "single") {
            e.preventDefault();
            triggerNav("thinking", -1);
          }
          break;
        case "n":
          if (mode === "single") {
            e.preventDefault();
            triggerNav("signal", 1);
          }
          break;
        case "p":
          if (mode === "single") {
            e.preventDefault();
            triggerNav("signal", -1);
          }
          break;
        default:
          break;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    mode,
    shortcutsOpen,
    herdrSnapshot?.available,
    handleToggleAllTools,
    handleToggleFollowHerdr,
    handleChangeMode,
    triggerNav,
  ]);

  const sessionPool =
    timelineSessionsCache.length > 0
      ? timelineSessionsCache
      : allSessionsCache.length > 0
        ? allSessionsCache
        : sessions;
  const sidebarOverlayMode = glassMode || viewportWidth < 960;

  const activeCoordinatorId = useMemo<string | null>(() => {
    if (parentContext && parentContext.subagents.length > 0) {
      return parentContext.leadSummary.id;
    }
    if (
      detail &&
      (detail.subagents.length > 0 || (detail.summary.activeSubagentCount ?? 0) > 0)
    ) {
      return detail.summary.id;
    }
    const herdrSwarmPane = herdrSnapshot?.panes.find(
      (p) => p.matchedSessionId && (p.activeSubagentCount ?? 0) > 0
    );
    if (herdrSwarmPane?.matchedSessionId) {
      return herdrSwarmPane.matchedSessionId;
    }
    const activeCoord = (allSessionsCache.length > 0 ? allSessionsCache : sessions).find(
      (s) => !s.parentSessionId && (s.activeSubagentCount ?? 0) > 0
    );
    if (activeCoord) return activeCoord.id;
    const anyCoord = (allSessionsCache.length > 0 ? allSessionsCache : sessions).find(
      (s) => !s.parentSessionId && s.subagentCount > 0
    );
    return anyCoord?.id ?? null;
  }, [parentContext, detail, herdrSnapshot, allSessionsCache, sessions]);

  return (
    <div className={`app-shell${glassMode ? " is-glass" : ""}`}>
      <TopBar
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
        mode={mode}
        onChangeMode={handleChangeMode}
        cameraSafe={cameraSafe}
        onToggleCameraSafe={() => setCameraSafe((prev) => !prev)}
        blurTerms={blurTerms}
        onUpdateBlurTerms={handleUpdateBlurTerms}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        glassMode={glassMode}
        glassState={glassState}
        onToggleDock={handleToggleDock}
        onTogglePin={handleTogglePin}
        onCycleGlassPreset={handleCycleGlassPreset}
      />

      <HerdrRail
        snapshot={herdrSnapshot}
        followHerdr={followHerdr}
        onToggleFollow={handleToggleFollowHerdr}
        selectedSessionId={selectedId}
        onSelectPane={handleSelectHerdrPane}
      />

      <div className="workspace">
        <Sidebar
          open={sidebarOpen}
          overlayMode={sidebarOverlayMode}
          onCloseMobile={() => {
            if (sidebarOverlayMode) {
              setSidebarOpen(false);
            }
          }}
          sessions={sessions}
          loading={sessionsLoading}
          error={sessionsError}
          selectedId={selectedId}
          onSelectSession={handleSelectSession}
          providerFilter={providerFilter}
          onChangeProvider={setProviderFilter}
          searchQuery={searchQuery}
          onChangeSearch={setSearchQuery}
          onRefresh={() => setRefreshTick((t) => t + 1)}
          searchInputRef={searchInputRef}
        />

        <main className="main-stage" aria-label="Trace reader">
          {mode === "single" ? (
            <TraceStream
              detail={detail}
              loading={detailLoading}
              error={detailError}
              streamStatus={streamStatus}
              allToolsExpanded={allToolsExpanded}
              toolsToggleVersion={toolsToggleVersion}
              onToggleAllTools={handleToggleAllTools}
              onSelectSessionId={handleSelectSessionById}
              onOpenTimeline={handleOpenTimelineWithIds}
              onOpenSwarmTimeline={handleOpenSwarmTimeline}
              parentContext={parentContext}
              onReturnToLead={handleReturnToLead}
              viewFilter={viewFilter}
              onChangeViewFilter={setViewFilter}
              signalKindFilter={signalKindFilter}
              onChangeSignalKindFilter={setSignalKindFilter}
              navCommand={navCommand}
            />
          ) : (
            <TimelineView
              allSessions={sessionPool}
              initialIds={timelineIds}
              expandSwarm={timelineExpandSwarm}
              onToggleExpandSwarm={handleToggleTimelineExpandSwarm}
              activeCoordinatorId={activeCoordinatorId}
              redaction={{ cameraSafe, blurTerms }}
              herdrSnapshot={herdrSnapshot}
              zoom={timelineZoom}
              onChangeZoom={setTimelineZoom}
              onOpenSingleSession={handleOpenSingleSession}
            />
          )}
        </main>
      </div>

      <ShortcutsModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
      />
    </div>
  );
}
