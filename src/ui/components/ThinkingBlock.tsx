import React, { useMemo } from "react";
import type { Provider, SignalKind, TraceItem } from "../../shared/types.ts";
import {
  formatClockTime,
  formatNumber,
  formatProviderTag,
  SIGNAL_META,
} from "../format.ts";
import { TraceProse } from "../labHighlight.tsx";

interface ThinkingBlockProps {
  item: TraceItem;
  turnNumber: number;
  provider: Provider;
  isFocused: boolean;
  activeSignalKey: string | null;
  onSelectSignalKind?: (kind: SignalKind) => void;
}

export function ThinkingBlock({
  item,
  turnNumber,
  provider,
  isFocused,
  activeSignalKey,
  onSelectSignalKind,
}: ThinkingBlockProps) {
  const signals = item.signals ?? [];
  const hasSignals = signals.length > 0;

  const uniqueKinds = useMemo(() => {
    const seen = new Set<SignalKind>();
    const list: SignalKind[] = [];
    for (const sig of signals) {
      if (!seen.has(sig.kind)) {
        seen.add(sig.kind);
        list.push(sig.kind);
      }
    }
    return list;
  }, [signals]);

  const timeLabel = formatClockTime(item.timestamp);
  const charCount = item.charCount || item.text.length;
  const paddedTurn = String(turnNumber).padStart(2, "0");

  return (
    <article
      className={`thinking-block lab-surface${hasSignals ? " has-signals" : ""}${isFocused ? " is-focused" : ""}`}
      data-thinking-id={item.id}
      data-provider={provider}
      data-lab={provider}
    >
      <header className="thinking-meta">
        <div className="thinking-meta-left">
          {timeLabel && <time className="thinking-time">{timeLabel}</time>}
          <span className="lab-tag" data-lab={provider}>
            {formatProviderTag(provider)}
          </span>
          <span className="thinking-turn">#{paddedTurn}</span>
          <span className="thinking-chars">{formatNumber(charCount)} chars</span>
          {item.model && <span className="thinking-model">{item.model}</span>}
        </div>

        {uniqueKinds.length > 0 && (
          <div className="thinking-signals" aria-label="Detected reasoning signals">
            {uniqueKinds.map((kind) => {
              const meta = SIGNAL_META[kind];
              return (
                <button
                  key={kind}
                  type="button"
                  className="signal-pill"
                  title={meta.description}
                  onClick={() => onSelectSignalKind?.(kind)}
                >
                  {meta.label}
                </button>
              );
            })}
          </div>
        )}
      </header>

      <div className="thinking-prose">
        <TraceProse
          text={item.text}
          signals={signals}
          itemId={item.id}
          activeSignalKey={activeSignalKey}
        />
      </div>
    </article>
  );
}
