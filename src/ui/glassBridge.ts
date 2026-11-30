export type GlassPreset = "clear" | "frosted" | "smoke";

export interface GlassState {
  native: boolean;
  docked: boolean;
  pinned: boolean;
  preset: GlassPreset;
  theme: "dark" | "light";
  wezTermFound: boolean;
}

export type GlassBridgeMessage =
  | { action: "setPreset"; preset: GlassPreset }
  | { action: "setTheme"; theme: "dark" | "light" }
  | { action: "toggleDock" }
  | { action: "snapToWezTerm" }
  | { action: "togglePin" }
  | { action: "startWindowDrag" };

interface WebKitBridgeHost {
  messageHandlers?: {
    traceGlass?: {
      postMessage: (payload: GlassBridgeMessage) => void;
    };
  };
}

declare global {
  interface Window {
    __traceGlass?: Partial<GlassState>;
    webkit?: WebKitBridgeHost;
  }
}

const VALID_PRESETS = new Set<GlassPreset>(["clear", "frosted", "smoke"]);

function normalizePreset(raw?: string | null): GlassPreset {
  if (raw && VALID_PRESETS.has(raw as GlassPreset)) {
    return raw as GlassPreset;
  }
  return "frosted";
}

export function isGlassModeRequested(): boolean {
  if (window.__traceGlass?.native) return true;
  const params = new URLSearchParams(window.location.search);
  const g = params.get("glass");
  return g === "1" || g === "true";
}

export function readInitialGlassState(): GlassState {
  const injected = window.__traceGlass;
  const params = new URLSearchParams(window.location.search);
  let storedPreset: string | null = null;
  try {
    storedPreset = localStorage.getItem("traceCompanion.glassPreset");
  } catch {
    storedPreset = null;
  }

  const preset = normalizePreset(
    injected?.preset ?? params.get("preset") ?? storedPreset
  );

  const rootTheme = document.documentElement.getAttribute("data-theme");
  const theme: "dark" | "light" =
    injected?.theme === "light" || injected?.theme === "dark"
      ? injected.theme
      : rootTheme === "light"
        ? "light"
        : "dark";

  return {
    native: Boolean(injected?.native),
    docked: Boolean(injected?.docked),
    pinned: Boolean(injected?.pinned),
    preset,
    theme,
    wezTermFound: Boolean(injected?.wezTermFound),
  };
}

export function subscribeGlassState(
  onChange: (next: GlassState) => void
): () => void {
  const handler = (evt: Event) => {
    const detail = (evt as CustomEvent<Partial<GlassState>>).detail;
    if (!detail || typeof detail !== "object") return;
    onChange({
      native: Boolean(detail.native ?? window.__traceGlass?.native),
      docked: Boolean(detail.docked),
      pinned: Boolean(detail.pinned),
      preset: normalizePreset(detail.preset),
      theme: detail.theme === "light" ? "light" : "dark",
      wezTermFound: Boolean(detail.wezTermFound),
    });
  };
  window.addEventListener("trace-glass-state", handler);
  return () => window.removeEventListener("trace-glass-state", handler);
}

export function postGlassAction(message: GlassBridgeMessage): boolean {
  try {
    const handler = window.webkit?.messageHandlers?.traceGlass;
    if (handler && typeof handler.postMessage === "function") {
      handler.postMessage(message);
      return true;
    }
  } catch {
    // Ignore bridge call errors outside native shell
  }
  return false;
}

export function cycleGlassPreset(current: GlassPreset): GlassPreset {
  if (current === "frosted") return "clear";
  if (current === "clear") return "smoke";
  return "frosted";
}

export function formatGlassPresetLabel(preset: GlassPreset): string {
  if (preset === "clear") return "Clear";
  if (preset === "smoke") return "Smoke";
  return "Frosted";
}
