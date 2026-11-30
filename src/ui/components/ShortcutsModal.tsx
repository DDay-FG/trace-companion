import React, { useEffect } from "react";
import { CloseIcon } from "../icons.tsx";

interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS: Array<{ keys: string[]; label: string }> = [
  { keys: ["j", "k"], label: "Next or previous thinking block" },
  { keys: ["n", "p"], label: "Next or previous signal highlight" },
  { keys: ["t"], label: "Expand or collapse all tool rows" },
  { keys: ["f"], label: "Toggle Follow Herdr pane lock" },
  { keys: ["c"], label: "Toggle Camera Safe redaction" },
  { keys: ["["], label: "Toggle sessions drawer" },
  { keys: ["/"], label: "Focus session search" },
  { keys: ["1", "2"], label: "Switch between Single and Timeline view" },
  { keys: ["-", "+"], label: "Zoom Timeline density out or in" },
  { keys: ["?"], label: "Open or close this shortcut list" },
  { keys: ["Esc"], label: "Unpin card, close overlay, or clear search" },
];

export function ShortcutsModal({ open, onClose }: ShortcutsModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="shortcuts-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-modal-title"
      >
        <div className="shortcuts-modal-head">
          <h2 id="shortcuts-modal-title">Keyboard shortcuts</h2>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Close shortcuts"
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <ul className="shortcuts-list">
          {SHORTCUTS.map((entry) => (
            <li key={entry.label} className="shortcut-item">
              <span className="shortcut-label">{entry.label}</span>
              <span className="shortcut-keys">
                {entry.keys.map((k, idx) => (
                  <React.Fragment key={k}>
                    {idx > 0 && <span className="shortcut-sep">/</span>}
                    <kbd className="kbd">{k}</kbd>
                  </React.Fragment>
                ))}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
