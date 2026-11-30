import type { Provider, SignalKind, SignalMatch } from "../shared/types.ts";

export interface ProviderMeta {
  id: Provider;
  label: string;
  shortLabel: string;
  monoTag: string;
}

export const PROVIDERS: ProviderMeta[] = [
  { id: "claude", label: "Claude", shortLabel: "Claude", monoTag: "CLAUDE" },
  { id: "codex", label: "Codex", shortLabel: "Codex", monoTag: "CODEX" },
  { id: "agy", label: "Antigravity", shortLabel: "AGY", monoTag: "AGY" },
  { id: "grok", label: "Grok", shortLabel: "Grok", monoTag: "GROK" },
  { id: "teamup", label: "teamup", shortLabel: "teamup", monoTag: "TEAMUP" },
];

export const PROVIDER_MAP: Record<Provider, ProviderMeta> = {
  claude: PROVIDERS[0]!,
  codex: PROVIDERS[1]!,
  agy: PROVIDERS[2]!,
  grok: PROVIDERS[3]!,
  teamup: PROVIDERS[4]!,
};

export function formatProviderTag(provider: Provider | "unknown"): string {
  if (provider === "unknown") return "AGENT";
  return PROVIDER_MAP[provider]?.monoTag ?? String(provider).toUpperCase();
}

export const SIGNAL_META: Record<SignalKind, { label: string; description: string }> = {
  workaround: {
    label: "Workaround",
    description: "Model routes around a problem or delays a proper fix.",
  },
  assumption: {
    label: "Assumption",
    description: "Unconfirmed premise or guess in reasoning.",
  },
  "effort-drop": {
    label: "Effort drop",
    description: "Reasoning mentions lowering effort or cutting depth.",
  },
  "tempo-bias": {
    label: "Tempo bias",
    description: "Filler or speculative output aimed at speed over rigor.",
  },
  "skipped-check": {
    label: "Skipped check",
    description: "Verification step noted as skipped or unverified.",
  },
};

export const SIGNAL_ORDER: SignalKind[] = [
  "workaround",
  "assumption",
  "effort-drop",
  "tempo-bias",
  "skipped-check",
];

export function formatChars(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count < 1000) return String(Math.round(count));
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  return `${Math.round(count / 1000)}k`;
}

export function formatNumber(count: number): string {
  if (!Number.isFinite(count)) return "0";
  return count.toLocaleString("en-US");
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return "Just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  const d = new Date(ts);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function formatClockTime(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const d = new Date(ts);
  return d.toLocaleTimeString("en-US", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m ${rem}s`;
}

export function shortSessionId(id: string): string {
  if (!id) return "";
  if (id.length <= 8 && /^[a-zA-Z0-9_-]+$/.test(id)) return id;
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i += 1) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function shortProjectName(project: string): string {
  if (!project) return "local";
  const trimmed = project.replace(/\/+$/, "");
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length === 0) return trimmed;
  return parts[parts.length - 1] ?? trimmed;
}

export interface TextSegment {
  text: string;
  signal?: SignalMatch;
  signalIndex?: number;
}

export function buildHighlightedSegments(
  text: string,
  signals?: SignalMatch[]
): TextSegment[] {
  if (!text) return [];
  if (!signals || signals.length === 0) {
    return [{ text }];
  }

  const len = text.length;
  const normalized = signals
    .map((sig, idx) => ({
      signal: sig,
      signalIndex: idx,
      start: Math.max(0, Math.min(len, sig.start)),
      end: Math.max(0, Math.min(len, sig.end)),
    }))
    .filter((entry) => entry.end > entry.start)
    .sort((a, b) => a.start - b.start || b.end - a.end);

  if (normalized.length === 0) {
    return [{ text }];
  }

  const segments: TextSegment[] = [];
  let cursor = 0;

  for (const entry of normalized) {
    const segStart = Math.max(cursor, entry.start);
    if (segStart >= entry.end) continue;

    if (segStart > cursor) {
      segments.push({ text: text.slice(cursor, segStart) });
    }
    segments.push({
      text: text.slice(segStart, entry.end),
      signal: entry.signal,
      signalIndex: entry.signalIndex,
    });
    cursor = entry.end;
  }

  if (cursor < len) {
    segments.push({ text: text.slice(cursor) });
  }

  return segments;
}

export function parseInitialUrlOptions(): {
  cameraSafe: boolean;
  blurTerms: string;
  sessionId: string | null;
  mode: "single" | "timeline";
  glass: boolean;
  ids: string[];
  expandSwarm: boolean;
} {
  const params = new URLSearchParams(window.location.search);
  const rawSafe = params.get("cameraSafe");
  const cameraSafe = rawSafe === "1" || rawSafe === "true";
  const blurTerms = params.get("blur") ?? "";
  const sessionId = params.get("session");
  const rawMode = params.get("mode");
  const mode =
    rawMode === "timeline" || rawMode === "compare" ? "timeline" : "single";
  const rawGlass = params.get("glass");
  const glass = rawGlass === "1" || rawGlass === "true";
  const rawIds = params.get("ids") ?? "";
  const ids = rawIds
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const rawExpand = params.get("expandSwarm");
  const expandSwarm = rawExpand === "1" || rawExpand === "true";
  return { cameraSafe, blurTerms, sessionId, mode, glass, ids, expandSwarm };
}

export function syncUrlOptions(opts: {
  cameraSafe: boolean;
  blurTerms: string;
  mode: "single" | "timeline";
  glass?: boolean;
  expandSwarm?: boolean;
}): void {
  const url = new URL(window.location.href);
  if (opts.cameraSafe) {
    url.searchParams.set("cameraSafe", "1");
  } else {
    url.searchParams.delete("cameraSafe");
  }

  const cleanBlur = opts.blurTerms
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .join(",");

  if (cleanBlur) {
    url.searchParams.set("blur", cleanBlur);
  } else {
    url.searchParams.delete("blur");
  }

  if (opts.mode === "timeline") {
    url.searchParams.set("mode", "timeline");
    if (opts.expandSwarm) {
      url.searchParams.set("expandSwarm", "1");
    } else {
      url.searchParams.delete("expandSwarm");
    }
  } else {
    url.searchParams.delete("mode");
    url.searchParams.delete("expandSwarm");
  }

  if (opts.glass) {
    url.searchParams.set("glass", "1");
  }

  window.history.replaceState(null, "", url.toString());
}

export function formatClockFromMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  return d.toLocaleTimeString("en-US", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatGapDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (min < 60) {
    return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`;
  }
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}
