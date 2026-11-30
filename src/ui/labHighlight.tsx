import React from "react";
import type { Provider, SignalMatch } from "../shared/types.ts";
import { buildHighlightedSegments, SIGNAL_META } from "./format.ts";

export interface LabColorInfo {
  id: Provider;
  displayName: string;
  monoTag: string;
  accentHex: string;
}

export const LAB_INFO: Record<Provider, LabColorInfo> = {
  claude: {
    id: "claude",
    displayName: "Claude",
    monoTag: "CLAUDE",
    accentHex: "#D97757",
  },
  codex: {
    id: "codex",
    displayName: "Codex",
    monoTag: "CODEX",
    accentHex: "#3D9A7E",
  },
  agy: {
    id: "agy",
    displayName: "Gemini",
    monoTag: "AGY",
    accentHex: "#5B8EC9",
  },
  grok: {
    id: "grok",
    displayName: "Grok",
    monoTag: "GROK",
    accentHex: "#9484BE",
  },
  teamup: {
    id: "teamup",
    displayName: "teamup",
    monoTag: "TEAMUP",
    accentHex: "#CF1041",
  },
};

// Multi-word phrases first so "Claude Code" and "Grok Bot" highlight as one token.
const LAB_MENTION_RE =
  /\b(Claude\s+Code|Claude|Anthropic|Opus|Sonnet|Haiku|ChatGPT|OpenAI|Codex|GPT(?:-[0-9]+(?:\.[0-9]+)?[a-zA-Z0-9-]*)?|Antigravity|DeepMind|Gemini|Agy|Grok(?:\s*bot)?|xAI|teamup)\b/gi;

export function classifyLabToken(token: string): Provider | null {
  const lower = token.trim().toLowerCase();
  if (!lower) return null;
  if (
    lower.startsWith("claude") ||
    lower === "anthropic" ||
    lower === "opus" ||
    lower === "sonnet" ||
    lower === "haiku"
  ) {
    return "claude";
  }
  if (
    lower === "codex" ||
    lower === "chatgpt" ||
    lower === "openai" ||
    lower.startsWith("gpt")
  ) {
    return "codex";
  }
  if (
    lower === "gemini" ||
    lower === "antigravity" ||
    lower === "agy" ||
    lower === "deepmind"
  ) {
    return "agy";
  }
  if (lower.startsWith("grok") || lower === "xai") {
    return "grok";
  }
  if (lower === "teamup") {
    return "teamup";
  }
  return null;
}

export function detectLabFromName(name?: string): Provider | null {
  if (!name) return null;
  const direct = classifyLabToken(name);
  if (direct) return direct;
  const lower = name.toLowerCase();
  if (lower.includes("claude") || lower.includes("anthropic") || lower.includes("opus") || lower.includes("sonnet") || lower.includes("haiku")) {
    return "claude";
  }
  if (lower.includes("codex") || lower.includes("chatgpt") || lower.includes("openai") || /\bgpt/.test(lower)) {
    return "codex";
  }
  if (lower.includes("gemini") || lower.includes("antigravity") || /\bagy\b/.test(lower) || lower.includes("deepmind")) {
    return "agy";
  }
  if (lower.includes("grok") || lower.includes("xai")) {
    return "grok";
  }
  if (lower.includes("teamup")) {
    return "teamup";
  }
  return null;
}

/**
 * Splits arbitrary text into plain strings and signature-shaded inline provider mentions.
 * Preserves every single character in exact order.
 */
export function renderLabMentions(
  text: string,
  keyPrefix = "m"
): React.ReactNode {
  if (!text) return null;

  LAB_MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null = LAB_MENTION_RE.exec(text);
  if (!match) return text;

  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let partIdx = 0;

  while (match !== null) {
    const start = match.index;
    const raw = match[0];
    const end = start + raw.length;
    const lab = classifyLabToken(raw);

    if (start > cursor) {
      nodes.push(text.slice(cursor, start));
    }

    if (lab) {
      nodes.push(
        <span
          key={`${keyPrefix}-${partIdx}`}
          className="lab-mention"
          data-lab={lab}
        >
          {raw}
        </span>
      );
    } else {
      nodes.push(raw);
    }

    cursor = end;
    partIdx += 1;
    match = LAB_MENTION_RE.exec(text);
  }

  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }

  return nodes;
}

interface LabHighlightedTextProps {
  text: string;
}

export function LabHighlightedText({ text }: LabHighlightedTextProps) {
  return <>{renderLabMentions(text, "lt")}</>;
}

interface TraceProseProps {
  text: string;
  signals?: SignalMatch[];
  itemId: string;
  activeSignalKey?: string | null;
}

/**
 * Composes SignalMatch highlights and inline provider-name highlights cleanly
 * without ever duplicating or dropping characters.
 */
export function TraceProse({
  text,
  signals,
  itemId,
  activeSignalKey = null,
}: TraceProseProps) {
  const segments = React.useMemo(
    () => buildHighlightedSegments(text, signals),
    [text, signals]
  );

  return (
    <>
      {segments.map((seg, idx) => {
        const rendered = renderLabMentions(seg.text, `${itemId}-${idx}`);
        if (!seg.signal) {
          return <React.Fragment key={idx}>{rendered}</React.Fragment>;
        }
        const sigKey = `${itemId}:${seg.signalIndex ?? idx}`;
        const isActiveMark = activeSignalKey === sigKey;
        const meta = SIGNAL_META[seg.signal.kind];
        return (
          <mark
            key={idx}
            className={`signal-mark${isActiveMark ? " is-active" : ""}`}
            data-signal-key={sigKey}
            data-signal-kind={seg.signal.kind}
            title={`${meta.label}: ${meta.description}`}
          >
            {rendered}
          </mark>
        );
      })}
    </>
  );
}
