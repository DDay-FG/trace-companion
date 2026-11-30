import React, { useEffect, useRef, useState } from "react";
import {
  formatGlassPresetLabel,
  postGlassAction,
  type GlassPreset,
  type GlassState,
} from "../glassBridge.ts";
import {
  BrandMark,
  CloseIcon,
  DockIcon,
  GlassIcon,
  MoonIcon,
  PinIcon,
  SidebarIcon,
  SlidersIcon,
  SunIcon,
} from "../icons.tsx";

interface TopBarProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  mode: "single" | "timeline";
  onChangeMode: (mode: "single" | "timeline") => void;
  cameraSafe: boolean;
  onToggleCameraSafe: () => void;
  blurTerms: string;
  onUpdateBlurTerms: (next: string) => void;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  onOpenShortcuts: () => void;
  glassMode: boolean;
  glassState: GlassState;
  onToggleDock: () => void;
  onTogglePin: () => void;
  onCycleGlassPreset: () => void;
}

const INTERACTIVE_SELECTOR =
  'button, input, select, textarea, a, [role="dialog"], .blur-popover';

export function TopBar({
  sidebarOpen,
  onToggleSidebar,
  mode,
  onChangeMode,
  cameraSafe,
  onToggleCameraSafe,
  blurTerms,
  onUpdateBlurTerms,
  theme,
  onToggleTheme,
  onOpenShortcuts,
  glassMode,
  glassState,
  onToggleDock,
  onTogglePin,
  onCycleGlassPreset,
}: TopBarProps) {
  const [blurPopoverOpen, setBlurPopoverOpen] = useState(false);
  const [draftBlur, setDraftBlur] = useState(blurTerms);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraftBlur(blurTerms);
  }, [blurTerms]);

  useEffect(() => {
    if (!blurPopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setBlurPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setBlurPopoverOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [blurPopoverOpen]);

  const activeBlurList = blurTerms
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  const handleApplyBlur = (e: React.FormEvent) => {
    e.preventDefault();
    onUpdateBlurTerms(draftBlur);
    setBlurPopoverOpen(false);
  };

  const handleRemoveTerm = (term: string) => {
    const next = activeBlurList.filter((t) => t !== term).join(", ");
    setDraftBlur(next);
    onUpdateBlurTerms(next);
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target && target.closest(INTERACTIVE_SELECTOR)) return;
    if (glassState.native) {
      postGlassAction({ action: "startWindowDrag" });
    }
  };

  const presetLabel = formatGlassPresetLabel(glassState.preset as GlassPreset);

  return (
    <header
      className={`topbar${glassState.native ? " is-native-glass" : ""}${glassMode ? " is-glass" : ""}`}
      onMouseDown={handleMouseDown}
    >
      <div className="topbar-left">
        <button
          type="button"
          className={`icon-btn${sidebarOpen ? " is-active" : ""}`}
          onClick={onToggleSidebar}
          aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
          aria-pressed={sidebarOpen}
          title={sidebarOpen ? "Hide sessions ([)" : "Show sessions ([)"}
        >
          <SidebarIcon size={15} />
        </button>

        <div className="brand" aria-label="Trace Companion">
          <BrandMark size={15} className="brand-emblem" />
          <span className="brand-title">Trace Companion</span>
        </div>
      </div>

      <div className="topbar-center">
        <div className="mode-tabs" role="tablist" aria-label="Reading layout">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "single"}
            className={`mode-tab${mode === "single" ? " is-active" : ""}`}
            onClick={() => onChangeMode("single")}
            title="Single session view (1)"
          >
            Single
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "timeline"}
            className={`mode-tab${mode === "timeline" ? " is-active" : ""}`}
            onClick={() => onChangeMode("timeline")}
            title="Unified multi-lab timeline (2)"
          >
            Timeline
          </button>
        </div>
      </div>

      <div className="topbar-right">
        {glassState.native && (
          <div className="glass-controls" role="group" aria-label="Glass window controls">
            <button
              type="button"
              className={`glass-ctrl-btn${glassState.docked ? " is-active" : ""}`}
              onClick={onToggleDock}
              aria-pressed={glassState.docked}
              aria-label={
                glassState.docked ? "Undock from WezTerm" : "Dock beside WezTerm"
              }
              title={
                glassState.docked
                  ? "Docked beside WezTerm (click to undock)"
                  : glassState.wezTermFound
                    ? "Snap beside WezTerm"
                    : "Dock beside WezTerm"
              }
            >
              <DockIcon size={13} />
              <span className="glass-ctrl-label">Dock</span>
            </button>

            <button
              type="button"
              className={`glass-ctrl-btn${glassState.pinned ? " is-active" : ""}`}
              onClick={onTogglePin}
              aria-pressed={glassState.pinned}
              aria-label={glassState.pinned ? "Unpin window" : "Pin always on top"}
              title={glassState.pinned ? "Always on top enabled" : "Pin always on top"}
            >
              <PinIcon size={12} />
              <span className="glass-ctrl-label">Pin</span>
            </button>

            <button
              type="button"
              className="glass-ctrl-btn glass-preset-btn"
              onClick={onCycleGlassPreset}
              aria-label={`Glass material: ${presetLabel}. Click to cycle.`}
              title={`Glass preset: ${presetLabel} (click to cycle Clear, Frosted, Smoke)`}
            >
              <GlassIcon size={12} />
              <span className="glass-preset-label">{presetLabel}</span>
            </button>
          </div>
        )}

        <div className="camera-safe-group" ref={popoverRef}>
          <button
            type="button"
            className={`camera-safe-btn${cameraSafe ? " is-armed" : ""}`}
            onClick={onToggleCameraSafe}
            aria-pressed={cameraSafe}
            title="Toggle Camera Safe redaction (c)"
          >
            <span className="camera-safe-dot" aria-hidden="true" />
            <span className="camera-safe-label">Camera Safe</span>
            <span className="camera-safe-label-short" aria-hidden="true">Safe</span>
            {activeBlurList.length > 0 && (
              <span className="camera-safe-count">+{activeBlurList.length}</span>
            )}
          </button>

          <button
            type="button"
            className={`camera-safe-tune${blurPopoverOpen ? " is-open" : ""}`}
            onClick={() => setBlurPopoverOpen((prev) => !prev)}
            aria-label="Configure custom blur terms"
            aria-expanded={blurPopoverOpen}
            title="Custom blur words"
          >
            <SlidersIcon size={12} />
          </button>

          {blurPopoverOpen && (
            <div className="blur-popover" role="dialog" aria-label="Custom blur terms">
              <div className="blur-popover-head">
                <span className="blur-popover-title">Custom blur words</span>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  onClick={() => setBlurPopoverOpen(false)}
                  aria-label="Close custom blur words"
                >
                  <CloseIcon size={13} />
                </button>
              </div>
              <p className="blur-popover-desc">
                Comma-separated words masked in addition to home paths, usernames, hostnames, emails, tokens, and tailnet IPs.
              </p>
              <form className="blur-popover-form" onSubmit={handleApplyBlur}>
                <input
                  ref={inputRef}
                  type="text"
                  className="text-input"
                  value={draftBlur}
                  onChange={(e) => setDraftBlur(e.target.value)}
                  placeholder="client, project, internal-code"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <div className="blur-popover-actions">
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => {
                      setDraftBlur("");
                      onUpdateBlurTerms("");
                    }}
                    disabled={!draftBlur && activeBlurList.length === 0}
                  >
                    Clear
                  </button>
                  <button type="submit" className="btn-primary">
                    Apply
                  </button>
                </div>
              </form>

              {activeBlurList.length > 0 && (
                <div className="blur-chips">
                  {activeBlurList.map((term) => (
                    <span key={term} className="blur-chip">
                      <span>{term}</span>
                      <button
                        type="button"
                        className="blur-chip-remove"
                        onClick={() => handleRemoveTerm(term)}
                        aria-label={`Remove ${term}`}
                      >
                        <CloseIcon size={10} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          className="icon-btn"
          onClick={onToggleTheme}
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          title={theme === "dark" ? "Light glass theme" : "Dark glass theme"}
        >
          {theme === "dark" ? <SunIcon size={14} /> : <MoonIcon size={14} />}
        </button>

        <button
          type="button"
          className="icon-btn shortcut-trigger"
          onClick={onOpenShortcuts}
          aria-label="Keyboard shortcuts"
          title="Keyboard shortcuts (?)"
        >
          <span className="shortcut-glyph" aria-hidden="true">?</span>
        </button>
      </div>
    </header>
  );
}
