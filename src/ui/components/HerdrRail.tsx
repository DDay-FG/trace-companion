import React from "react";
import type { HerdrPaneSummary, HerdrSnapshotResponse } from "../../shared/types.ts";
import { formatProviderTag, shortProjectName } from "../format.ts";
import { LabHighlightedText } from "../labHighlight.tsx";

interface HerdrRailProps {
  snapshot: HerdrSnapshotResponse | null;
  followHerdr: boolean;
  onToggleFollow: () => void;
  selectedSessionId: string | null;
  onSelectPane: (pane: HerdrPaneSummary) => void;
}

function statusText(status: HerdrPaneSummary["status"]): string {
  if (status === "working") return "working";
  if (status === "idle") return "idle";
  if (status === "blocked") return "blocked";
  return "";
}

export function HerdrRail({
  snapshot,
  followHerdr,
  onToggleFollow,
  selectedSessionId,
  onSelectPane,
}: HerdrRailProps) {
  if (!snapshot || !snapshot.available || snapshot.panes.length === 0) {
    return null;
  }

  const orderedPanes = React.useMemo(() => {
    const rank = (p: HerdrPaneSummary): number => {
      if (p.focused) return 0;
      if ((p.activeSubagentCount ?? 0) > 0) return 1;
      if (p.status === "working") return 2;
      if (p.status === "blocked") return 3;
      return 4;
    };
    return snapshot.panes.slice().sort((a, b) => rank(a) - rank(b));
  }, [snapshot.panes]);

  return (
    <div className="herdr-rail" role="region" aria-label="Live WezTerm and herdr panes">
      <button
        type="button"
        className={`herdr-follow-btn${followHerdr ? " is-active" : ""}`}
        onClick={onToggleFollow}
        aria-pressed={followHerdr}
        title={
          followHerdr
            ? "Following focused WezTerm pane (press f to pause)"
            : "Paused following WezTerm pane (press f to resume)"
        }
      >
        <span className="herdr-follow-dot" aria-hidden="true" />
        <span className="herdr-follow-label">Follow</span>
      </button>

      <div className="herdr-divider" aria-hidden="true" />

      <div className="herdr-panes" role="tablist" aria-label="Active herdr agent panes">
        {orderedPanes.map((pane) => {
          const isSelected = Boolean(
            pane.matchedSessionId && pane.matchedSessionId === selectedSessionId
          );
          const providerTag = formatProviderTag(pane.provider);
          const activeSwarmCount = pane.activeSubagentCount ?? 0;
          const isWorking = pane.status === "working" || activeSwarmCount > 0;
          const status = activeSwarmCount > 0 && pane.status === "idle"
            ? "working"
            : statusText(pane.status);
          const cwdShort = pane.cwd ? shortProjectName(pane.cwd) : "";
          const swarmSummary =
            activeSwarmCount > 0
              ? `${activeSwarmCount} swarm${
                  pane.activeSubagentNames && pane.activeSubagentNames.length > 0
                    ? ` (${pane.activeSubagentNames.join(", ")})`
                    : ""
                }`
              : "";
          const tooltipParts = [
            providerTag,
            status,
            swarmSummary,
            pane.swarmTitle || pane.title || cwdShort,
          ].filter(Boolean);

          return (
            <button
              key={pane.paneId}
              type="button"
              role="tab"
              aria-selected={isSelected}
              className={`herdr-pane-chip${pane.focused ? " is-focused" : ""}${isSelected ? " is-selected" : ""}${isWorking ? " is-working" : ""}${!pane.matchedSessionId ? " is-unmatched" : ""}`}
              data-status={isWorking ? "working" : pane.status}
              data-lab={pane.provider !== "unknown" ? pane.provider : undefined}
              onClick={() => onSelectPane(pane)}
              disabled={!pane.matchedSessionId}
              title={
                pane.matchedSessionId
                  ? tooltipParts.join(" · ")
                  : `${tooltipParts.join(" · ")} (no matching trace yet)`
              }
            >
              <span
                className={`herdr-status-dot${pane.focused ? " is-focused" : ""}${isWorking ? " is-breathing" : ""}`}
                data-status={isWorking ? "working" : pane.status}
                aria-hidden="true"
              />
              <span
                className="herdr-pane-provider"
                data-lab={pane.provider !== "unknown" ? pane.provider : undefined}
              >
                {providerTag}
              </span>
              {status && (
                <>
                  <span className="meta-middot" aria-hidden="true">·</span>
                  <span className="herdr-pane-status">{status}</span>
                </>
              )}
              {activeSwarmCount > 0 && (
                <>
                  <span className="meta-middot" aria-hidden="true">·</span>
                  <span className="herdr-pane-swarm">{activeSwarmCount} swarm</span>
                </>
              )}
              {activeSwarmCount === 0 && cwdShort && (
                <span className="herdr-pane-cwd">
                  <LabHighlightedText text={cwdShort} />
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
