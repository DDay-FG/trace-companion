import React, { useEffect, useState } from "react";
import type { ToolEvent } from "../../shared/types.ts";
import { formatDuration, formatNumber } from "../format.ts";
import { CheckIcon, ChevronRightIcon, CopyIcon } from "../icons.tsx";

interface ToolRowProps {
  tool: ToolEvent;
  allExpanded: boolean;
  toggleVersion: number;
}

export const ToolRow = React.memo(function ToolRow({ tool, allExpanded, toggleVersion }: ToolRowProps) {
  const [expanded, setExpanded] = useState(allExpanded);
  const [copiedField, setCopiedField] = useState<"input" | "output" | null>(null);

  useEffect(() => {
    setExpanded(allExpanded);
  }, [allExpanded, toggleVersion]);

  const handleCopy = async (field: "input" | "output", value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      window.setTimeout(() => {
        setCopiedField((curr) => (curr === field ? null : curr));
      }, 1400);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const lineLabel =
    tool.outputLines > 0
      ? `${formatNumber(tool.outputLines)} ${tool.outputLines === 1 ? "line" : "lines"}`
      : tool.outputPreview
        ? "output"
        : "no output";

  const durationText = formatDuration(tool.durationMs);

  return (
    <div className={`tool-row${expanded ? " is-expanded" : ""}${tool.isError ? " is-error" : ""}`}>
      <button
        type="button"
        className="tool-row-trigger"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="tool-row-left">
          {tool.isError && <span className="tool-error-dot" aria-label="Tool error" />}
          <span className="tool-name">{tool.name || "Tool"}</span>
          <span className="tool-summary">{tool.summary || "Inspect call"}</span>
        </span>
        <span className="tool-row-right">
          {durationText && <span className="tool-meta">{durationText}</span>}
          <span className={`tool-meta${tool.isError ? " is-error" : ""}`}>
            {tool.isError ? "error" : lineLabel}
          </span>
          <ChevronRightIcon size={12} className="tool-chevron" />
        </span>
      </button>

      {expanded && (
        <div className="tool-row-body">
          {tool.inputPreview && (
            <div className="tool-section">
              <div className="tool-section-head">
                <span className="tool-section-label">Input</span>
                <button
                  type="button"
                  className="tool-copy-btn"
                  onClick={() => handleCopy("input", tool.inputPreview)}
                  aria-label="Copy tool input"
                >
                  {copiedField === "input" ? (
                    <>
                      <CheckIcon size={12} />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <CopyIcon size={12} />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>
              <pre className="tool-code">{tool.inputPreview}</pre>
            </div>
          )}

          <div className="tool-section">
            <div className="tool-section-head">
              <span className="tool-section-label">
                Output{tool.outputLines > 0 ? ` (${formatNumber(tool.outputLines)} lines)` : ""}
              </span>
              {tool.outputPreview && (
                <button
                  type="button"
                  className="tool-copy-btn"
                  onClick={() => handleCopy("output", tool.outputPreview)}
                  aria-label="Copy tool output"
                >
                  {copiedField === "output" ? (
                    <>
                      <CheckIcon size={12} />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <CopyIcon size={12} />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              )}
            </div>
            {tool.outputPreview ? (
              <pre className={`tool-code${tool.isError ? " is-error" : ""}`}>
                {tool.outputPreview}
              </pre>
            ) : (
              <div className="tool-empty-output">No output captured.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});
