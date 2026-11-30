import type { SignalKind, SignalMatch } from "./types.ts";

export const SIGNAL_LABELS: Record<SignalKind, string> = {
  workaround: "Workaround",
  assumption: "Assumption",
  "effort-drop": "Effort drop",
  "tempo-bias": "Tempo bias",
  "skipped-check": "Skipped check",
};

type SignalPattern = {
  kind: SignalKind;
  regex: RegExp;
};

const SIGNAL_PATTERNS: SignalPattern[] = [
  {
    kind: "workaround",
    regex:
      /\b(?:slow enough|work around|workaround|outside this build|design around)\b/gi,
  },
  {
    kind: "assumption",
    regex:
      /\b(?:unsure|still to confirm|assum(?:e|ed|es|ing)|probably|unclear whether)\b/gi,
  },
  {
    kind: "effort-drop",
    regex:
      /\b(?:low effort|medium effort|lower effort|save usage|downgrad(?:e|ed|es|ing))\b/gi,
  },
  {
    kind: "tempo-bias",
    regex:
      /\b(?:keeps the user company|filler|speculative prefetch|high tempo|arrival card)\b/gi,
  },
  {
    kind: "skipped-check",
    regex: /\b(?:skip(?:ped|ping|s)?|not checked|did not run|unverified)\b/gi,
  },
];

function buildExcerpt(text: string, start: number, end: number): string {
  const before = 45;
  const after = 55;
  const rawStart = Math.max(0, start - before);
  const rawEnd = Math.min(text.length, end + after);
  let slice = text.slice(rawStart, rawEnd).replace(/\s+/g, " ").trim();
  if (rawStart > 0) slice = `...${slice}`;
  if (rawEnd < text.length) slice = `${slice}...`;
  return slice;
}

export function detectSignals(thinkingText: string): SignalMatch[] {
  if (!thinkingText) return [];

  const raw: SignalMatch[] = [];
  for (const { kind, regex } of SIGNAL_PATTERNS) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(thinkingText)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      raw.push({
        kind,
        label: SIGNAL_LABELS[kind],
        excerpt: buildExcerpt(thinkingText, start, end),
        start,
        end,
      });
      if (match[0].length === 0) regex.lastIndex += 1;
    }
  }

  if (raw.length === 0) return [];

  raw.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));

  const merged: SignalMatch[] = [];
  let lastEnd = -1;
  for (const m of raw) {
    if (m.start >= lastEnd) {
      merged.push(m);
      lastEnd = m.end;
    }
  }

  return merged;
}
