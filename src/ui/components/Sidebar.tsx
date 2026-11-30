import React from "react";
import type { Provider, SessionSummary } from "../../shared/types.ts";
import {
  formatChars,
  formatProviderTag,
  formatRelativeTime,
  PROVIDERS,
  shortProjectName,
} from "../format.ts";
import { CloseIcon, RefreshIcon, SearchIcon } from "../icons.tsx";
import { LabHighlightedText } from "../labHighlight.tsx";

interface SidebarProps {
  open: boolean;
  overlayMode: boolean;
  onCloseMobile: () => void;
  sessions: SessionSummary[];
  loading: boolean;
  error: string | null;
  selectedId: string | null;
  onSelectSession: (session: SessionSummary) => void;
  providerFilter: Provider | "all";
  onChangeProvider: (provider: Provider | "all") => void;
  searchQuery: string;
  onChangeSearch: (q: string) => void;
  onRefresh: () => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
}

export function Sidebar({
  open,
  overlayMode,
  onCloseMobile,
  sessions,
  loading,
  error,
  selectedId,
  onSelectSession,
  providerFilter,
  onChangeProvider,
  searchQuery,
  onChangeSearch,
  onRefresh,
  searchInputRef,
}: SidebarProps) {
  return (
    <>
      {open && (
        <div
          className={`sidebar-backdrop${overlayMode ? " is-overlay" : ""}`}
          aria-hidden="true"
          onClick={onCloseMobile}
        />
      )}
      <aside
        className={`sidebar${open ? " is-open" : " is-collapsed"}${overlayMode ? " is-overlay" : ""}`}
        aria-label="Sessions"
        aria-hidden={!open}
      >
        <div className="sidebar-top">
          <div className="search-field">
            <SearchIcon size={13} className="search-icon" />
            <input
              ref={searchInputRef}
              type="search"
              className="search-input"
              value={searchQuery}
              onChange={(e) => onChangeSearch(e.target.value)}
              placeholder="Search sessions..."
              aria-label="Search sessions"
              enterKeyHint="search"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
            {searchQuery ? (
              <button
                type="button"
                className="search-clear"
                onClick={() => onChangeSearch("")}
                aria-label="Clear search"
              >
                <CloseIcon size={12} />
              </button>
            ) : (
              <kbd className="search-hint" aria-hidden="true">/</kbd>
            )}
          </div>

          <div className="provider-filters" role="group" aria-label="Filter by provider">
            <button
              type="button"
              className={`provider-chip${providerFilter === "all" ? " is-active" : ""}`}
              onClick={() => onChangeProvider("all")}
              aria-pressed={providerFilter === "all"}
            >
              ALL
            </button>
            {PROVIDERS.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`provider-chip${providerFilter === p.id ? " is-active" : ""}`}
                data-lab={p.id}
                onClick={() => onChangeProvider(p.id)}
                aria-pressed={providerFilter === p.id}
              >
                <span className="lab-dot" data-lab={p.id} aria-hidden="true" />
                <span>{p.monoTag}</span>
              </button>
            ))}
          </div>

          <div className="sidebar-status-row">
            <span className="sidebar-count">
              {loading && sessions.length === 0
                ? "Loading..."
                : `${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}`}
            </span>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={onRefresh}
              aria-label="Refresh sessions"
              title="Refresh sessions"
            >
              <RefreshIcon size={12} />
            </button>
          </div>
        </div>

        <div className="session-list" role="listbox" aria-label="Recent sessions">
          {error && (
            <div className="sidebar-state sidebar-state-error">
              <p>{error}</p>
              <button type="button" className="btn-ghost" onClick={onRefresh}>
                Retry
              </button>
            </div>
          )}

          {!error && loading && sessions.length === 0 && (
            <div className="session-skeletons" aria-busy="true" aria-label="Loading sessions">
              {Array.from({ length: 6 }).map((_, idx) => (
                <div key={idx} className="session-skeleton">
                  <div className="skeleton-line skeleton-short" />
                  <div className="skeleton-line skeleton-long" />
                  <div className="skeleton-line skeleton-mid" />
                </div>
              ))}
            </div>
          )}

          {!error && !loading && sessions.length === 0 && (
            <div className="sidebar-state">
              <p>No matching sessions found.</p>
              {(providerFilter !== "all" || searchQuery) && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    onChangeProvider("all");
                    onChangeSearch("");
                  }}
                >
                  Clear filters
                </button>
              )}
            </div>
          )}

          {sessions.map((session) => {
            const isSelected = session.id === selectedId;
            const projectLabel = shortProjectName(session.project);
            return (
              <button
                key={session.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`session-row${isSelected ? " is-selected" : ""}`}
                data-lab={session.provider}
                onClick={() => {
                  onSelectSession(session);
                  onCloseMobile();
                }}
              >
                <div className="session-row-head">
                  <span className="lab-tag" data-lab={session.provider}>
                    {formatProviderTag(session.provider)}
                  </span>
                  <span
                    className={`session-row-time${session.isActive ? " is-live" : ""}`}
                  >
                    {session.isActive && (
                      <span className="live-dot" aria-label="Live session" />
                    )}
                    <span>{formatRelativeTime(session.updatedAt)}</span>
                  </span>
                </div>

                <div className="session-row-title">
                  <LabHighlightedText text={session.title || "Untitled session"} />
                </div>

                <div className="session-row-meta">
                  <span className="session-row-project" title={session.project}>
                    {projectLabel}
                  </span>
                  <span className="session-row-stats">
                    {session.thinkingChars > 0 && (
                      <span className="stat-meta" title="Thinking characters">
                        {formatChars(session.thinkingChars)}
                      </span>
                    )}
                    {(session.activeSubagentCount ?? 0) > 0 ? (
                      <span
                        className="stat-meta stat-meta-active"
                        title={
                          session.activeSubagentNames?.length
                            ? `Active swarm: ${session.activeSubagentNames.join(", ")}`
                            : "Active swarm workers"
                        }
                      >
                        {session.activeSubagentCount} swarm
                      </span>
                    ) : (
                      session.subagentCount > 0 && (
                        <span className="stat-meta" title="Subagents">
                          {session.subagentCount} sub
                        </span>
                      )
                    )}
                    {session.signalCount > 0 && (
                      <span className="stat-meta stat-meta-signal" title="Detected signals">
                        {session.signalCount} sig
                      </span>
                    )}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </aside>
    </>
  );
}
