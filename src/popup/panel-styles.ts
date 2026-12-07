export const SETTINGS_PANEL_CSS = `
:root,
:host {
  color-scheme: light dark;
  --lumno-radius-sm: 6px;
  --lumno-radius-md: 8px;
  --lumno-radius-lg: 10px;
  --lumno-radius-menu: 16px;
  --lumno-radius-dialog: 18px;
  --lumno-radius-pill: 999px;

  --lumno-font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;

  --lumno-duration-2xs: 120ms;
  --lumno-duration-sm: 160ms;
  --lumno-duration-md: 180ms;
  --lumno-duration-lg: 200ms;
  --lumno-duration-xl: 220ms;
  --lumno-duration-2xl: 240ms;
  --lumno-duration-3xl: 280ms;

  --lumno-ease-out: cubic-bezier(0.22, 1, 0.36, 1);
  --lumno-ease-spring: cubic-bezier(0.32, 0.72, 0, 1);
  --lumno-ease-menu: cubic-bezier(0.2, 1.45, 0.35, 1);

  --lumno-color-surface: #ffffff;
  --lumno-color-surface-modal: rgba(255, 255, 255, 0.98);
  --lumno-color-surface-border: rgba(0, 0, 0, 0.12);
  --lumno-color-text: #111827;
  --lumno-color-text-muted: #6b7280;
  --lumno-color-divider: rgba(15, 23, 42, 0.12);

  --lumno-color-control-bg: rgba(15, 23, 42, 0.04);
  --lumno-color-control-border: rgba(15, 23, 42, 0.05);
  --lumno-color-control-hover: rgba(0, 0, 0, 0.05);
  --lumno-color-control-open: rgba(0, 0, 0, 0.08);
  --lumno-color-control-open-ring: rgba(0, 0, 0, 0.08);
  --lumno-color-fill-subtle: rgba(15, 23, 42, 0.1);
  --lumno-color-fill-subtle-hover: rgba(15, 23, 42, 0.15);
  --lumno-color-hover: rgba(15, 23, 42, 0.08);

  --lumno-color-menu-bg: #ffffff;
  --lumno-color-menu-border: rgba(15, 23, 42, 0.08);
  --lumno-color-selected: #111827;
  --lumno-color-selected-text: #f9fafb;

  --lumno-color-focus-ring: rgba(59, 130, 246, 0.65);
  --lumno-color-input-focus-bg: rgba(59, 130, 246, 0.08);

  --lumno-color-error: #ef4444;
  --lumno-color-error-text: #dc2626;
  --lumno-color-error-bg: rgba(239, 68, 68, 0.07);
  --lumno-color-success-text: #15803d;

  --lumno-color-badge-bg: rgba(15, 23, 42, 0.04);
  --lumno-color-badge-border: rgba(15, 23, 42, 0.06);
  --lumno-color-badge-text: #4b5563;
  --lumno-color-badge-ready-bg: rgba(15, 23, 42, 0.07);
  --lumno-color-badge-ready-border: rgba(15, 23, 42, 0.12);
  --lumno-color-badge-ready-text: #111827;
  --lumno-color-badge-active-bg: rgba(52, 98, 173, 0.09);
  --lumno-color-badge-active-border: rgba(52, 98, 173, 0.22);
  --lumno-color-badge-active-text: #274c8a;
  --lumno-color-badge-error-bg: rgba(239, 68, 68, 0.08);
  --lumno-color-badge-error-border: rgba(239, 68, 68, 0.22);
  --lumno-color-badge-error-text: #b91c1c;

  --lumno-color-ghost-text: rgba(107, 114, 128, 0.86);
  --lumno-color-ghost-hover-bg: rgba(15, 23, 42, 0.05);

  --lumno-color-accent: linear-gradient(180deg, #4d7dcb 0%, #3462ad 100%);
  --lumno-color-primary: linear-gradient(180deg, #404859 0%, #273042 100%);
  --lumno-color-primary-hover: linear-gradient(180deg, #4a5467 0%, #2f3a4f 100%);
  --lumno-color-primary-border: #12161f;
  --lumno-color-on-primary: #ffffff;
  --lumno-color-knob: #ffffff;

  --lumno-shadow-dialog: 0 18px 44px rgba(0, 0, 0, 0.14);
  --lumno-shadow-menu: 0 10px 24px rgba(15, 23, 42, 0.14);
  --lumno-shadow-knob:
    0 0 0 0.5px rgba(15, 23, 42, 0.06),
    0 1px 1px rgba(15, 23, 42, 0.06),
    0 2px 5px rgba(15, 23, 42, 0.14);
  --lumno-shadow-track-inset:
    inset 0 0 0 0.5px rgba(15, 23, 42, 0.06),
    inset 0 1px 2px rgba(15, 23, 42, 0.08);
  --lumno-shadow-track-on: inset 0 1px 2px rgba(12, 32, 72, 0.3);
  --lumno-shadow-primary:
    0 1px 2px rgba(15, 23, 42, 0.18),
    0 3px 6px -2px rgba(15, 23, 42, 0.24);
  --lumno-shadow-primary-hover:
    0 2px 3px rgba(15, 23, 42, 0.2),
    0 6px 12px -4px rgba(15, 23, 42, 0.3);
  --lumno-shadow-primary-pressed: 0 1px 1px rgba(15, 23, 42, 0.14);
  --lumno-shadow-primary-sheen:
    inset 0 1px 0 rgba(255, 255, 255, 0.18),
    inset 0 1px 3px rgba(255, 255, 255, 0.1),
    inset 0 -1px 0 rgba(0, 0, 0, 0.22);
  --lumno-shadow-primary-sheen-pressed: inset 0 1px 2px rgba(0, 0, 0, 0.4);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]),
  :host(:not([data-theme="light"])) {
    color-scheme: dark;
    --lumno-color-surface: rgb(25, 25, 25);
    --lumno-color-surface-modal: rgba(25, 25, 25, 0.98);
    --lumno-color-surface-border: rgba(255, 255, 255, 0.10);
    --lumno-color-text: #e5e7eb;
    --lumno-color-text-muted: #9ca3af;
    --lumno-color-divider: rgba(255, 255, 255, 0.10);

    --lumno-color-control-bg: #2f2f2f;
    --lumno-color-control-border: rgba(255, 255, 255, 0.12);
    --lumno-color-control-hover: #363636;
    --lumno-color-control-open: #404040;
    --lumno-color-control-open-ring: rgba(255, 255, 255, 0.14);
    --lumno-color-fill-subtle: rgba(255, 255, 255, 0.14);
    --lumno-color-fill-subtle-hover: rgba(255, 255, 255, 0.2);
    --lumno-color-hover: #363636;

    --lumno-color-menu-bg: #252525;
    --lumno-color-menu-border: rgba(255, 255, 255, 0.12);
    --lumno-color-selected: #3f3f3f;
    --lumno-color-selected-text: #f8fafc;

    --lumno-color-focus-ring: rgba(191, 219, 254, 0.7);
    --lumno-color-input-focus-bg: #383838;

    --lumno-color-error: #f87171;
    --lumno-color-error-text: #f87171;
    --lumno-color-error-bg: rgba(248, 113, 113, 0.12);
    --lumno-color-success-text: #86efac;

    --lumno-color-badge-bg: rgba(255, 255, 255, 0.06);
    --lumno-color-badge-border: rgba(255, 255, 255, 0.10);
    --lumno-color-badge-text: #d1d5db;
    --lumno-color-badge-ready-bg: rgba(255, 255, 255, 0.11);
    --lumno-color-badge-ready-border: rgba(255, 255, 255, 0.18);
    --lumno-color-badge-ready-text: #f9fafb;
    --lumno-color-badge-active-bg: rgba(95, 138, 212, 0.18);
    --lumno-color-badge-active-border: rgba(147, 197, 253, 0.28);
    --lumno-color-badge-active-text: #bfdbfe;
    --lumno-color-badge-error-bg: rgba(248, 113, 113, 0.14);
    --lumno-color-badge-error-border: rgba(248, 113, 113, 0.28);
    --lumno-color-badge-error-text: #fca5a5;

    --lumno-color-ghost-text: #9ca3af;
    --lumno-color-ghost-hover-bg: rgba(255, 255, 255, 0.08);

    --lumno-color-accent: linear-gradient(180deg, #5f8ad4 0%, #4470ba 100%);
    --lumno-color-primary: linear-gradient(180deg, #4a566c 0%, #334157 100%);
    --lumno-color-primary-hover: linear-gradient(180deg, #56647c 0%, #3a4b66 100%);
    --lumno-color-primary-border: #0b0e14;
    --lumno-color-on-primary: #f8fafc;
    --lumno-color-knob: #f4f4f4;

    --lumno-shadow-dialog: 0 20px 50px rgba(0, 0, 0, 0.5);
    --lumno-shadow-menu: 0 10px 24px rgba(0, 0, 0, 0.46);
    --lumno-shadow-knob:
      0 0 0 0.5px rgba(0, 0, 0, 0.2),
      0 1px 1px rgba(0, 0, 0, 0.2),
      0 2px 5px rgba(0, 0, 0, 0.32);
    --lumno-shadow-track-inset:
      inset 0 0 0 0.5px rgba(255, 255, 255, 0.04),
      inset 0 1px 2px rgba(0, 0, 0, 0.24);
    --lumno-shadow-track-on: inset 0 1px 2px rgba(0, 0, 0, 0.32);
    --lumno-shadow-primary:
      0 1px 2px rgba(0, 0, 0, 0.32),
      0 3px 6px -2px rgba(0, 0, 0, 0.4);
    --lumno-shadow-primary-hover:
      0 2px 3px rgba(0, 0, 0, 0.34),
      0 6px 12px -4px rgba(0, 0, 0, 0.46);
    --lumno-shadow-primary-pressed: 0 1px 1px rgba(0, 0, 0, 0.28);
    --lumno-shadow-primary-sheen:
      inset 0 1px 0 rgba(255, 255, 255, 0.16),
      inset 0 1px 3px rgba(255, 255, 255, 0.08),
      inset 0 -1px 0 rgba(0, 0, 0, 0.2);
    --lumno-shadow-primary-sheen-pressed: inset 0 1px 2px rgba(0, 0, 0, 0.42);
  }
}

[data-theme="light"] {
  color-scheme: light;
  --lumno-color-surface: #ffffff;
  --lumno-color-surface-modal: rgba(255, 255, 255, 0.98);
  --lumno-color-surface-border: rgba(0, 0, 0, 0.12);
  --lumno-color-text: #111827;
  --lumno-color-text-muted: #6b7280;
  --lumno-color-divider: rgba(15, 23, 42, 0.12);

  --lumno-color-control-bg: rgba(15, 23, 42, 0.04);
  --lumno-color-control-border: rgba(15, 23, 42, 0.05);
  --lumno-color-control-hover: rgba(0, 0, 0, 0.05);
  --lumno-color-control-open: rgba(0, 0, 0, 0.08);
  --lumno-color-control-open-ring: rgba(0, 0, 0, 0.08);
  --lumno-color-fill-subtle: rgba(15, 23, 42, 0.1);
  --lumno-color-fill-subtle-hover: rgba(15, 23, 42, 0.15);
  --lumno-color-hover: rgba(15, 23, 42, 0.08);

  --lumno-color-menu-bg: #ffffff;
  --lumno-color-menu-border: rgba(15, 23, 42, 0.08);
  --lumno-color-selected: #111827;
  --lumno-color-selected-text: #f9fafb;

  --lumno-color-focus-ring: rgba(59, 130, 246, 0.65);
  --lumno-color-input-focus-bg: rgba(59, 130, 246, 0.08);

  --lumno-color-error: #ef4444;
  --lumno-color-error-text: #dc2626;
  --lumno-color-error-bg: rgba(239, 68, 68, 0.07);
  --lumno-color-success-text: #15803d;

  --lumno-color-badge-bg: rgba(15, 23, 42, 0.04);
  --lumno-color-badge-border: rgba(15, 23, 42, 0.06);
  --lumno-color-badge-text: #4b5563;
  --lumno-color-badge-ready-bg: rgba(15, 23, 42, 0.07);
  --lumno-color-badge-ready-border: rgba(15, 23, 42, 0.12);
  --lumno-color-badge-ready-text: #111827;
  --lumno-color-badge-active-bg: rgba(52, 98, 173, 0.09);
  --lumno-color-badge-active-border: rgba(52, 98, 173, 0.22);
  --lumno-color-badge-active-text: #274c8a;
  --lumno-color-badge-error-bg: rgba(239, 68, 68, 0.08);
  --lumno-color-badge-error-border: rgba(239, 68, 68, 0.22);
  --lumno-color-badge-error-text: #b91c1c;

  --lumno-color-ghost-text: rgba(107, 114, 128, 0.86);
  --lumno-color-ghost-hover-bg: rgba(15, 23, 42, 0.05);

  --lumno-color-accent: linear-gradient(180deg, #4d7dcb 0%, #3462ad 100%);
  --lumno-color-primary: linear-gradient(180deg, #404859 0%, #273042 100%);
  --lumno-color-primary-hover: linear-gradient(180deg, #4a5467 0%, #2f3a4f 100%);
  --lumno-color-primary-border: #12161f;
  --lumno-color-on-primary: #ffffff;
  --lumno-color-knob: #ffffff;

  --lumno-shadow-dialog: 0 18px 44px rgba(0, 0, 0, 0.14);
  --lumno-shadow-menu: 0 10px 24px rgba(15, 23, 42, 0.14);
  --lumno-shadow-knob:
    0 0 0 0.5px rgba(15, 23, 42, 0.06),
    0 1px 1px rgba(15, 23, 42, 0.06),
    0 2px 5px rgba(15, 23, 42, 0.14);
  --lumno-shadow-track-inset:
    inset 0 0 0 0.5px rgba(15, 23, 42, 0.06),
    inset 0 1px 2px rgba(15, 23, 42, 0.08);
  --lumno-shadow-track-on: inset 0 1px 2px rgba(12, 32, 72, 0.3);
  --lumno-shadow-primary:
    0 1px 2px rgba(15, 23, 42, 0.18),
    0 3px 6px -2px rgba(15, 23, 42, 0.24);
  --lumno-shadow-primary-hover:
    0 2px 3px rgba(15, 23, 42, 0.2),
    0 6px 12px -4px rgba(15, 23, 42, 0.3);
  --lumno-shadow-primary-pressed: 0 1px 1px rgba(15, 23, 42, 0.14);
  --lumno-shadow-primary-sheen:
    inset 0 1px 0 rgba(255, 255, 255, 0.18),
    inset 0 1px 3px rgba(255, 255, 255, 0.1),
    inset 0 -1px 0 rgba(0, 0, 0, 0.22);
  --lumno-shadow-primary-sheen-pressed: inset 0 1px 2px rgba(0, 0, 0, 0.4);
}

[data-theme="dark"] {
  color-scheme: dark;
  --lumno-color-surface: rgb(25, 25, 25);
  --lumno-color-surface-modal: rgba(25, 25, 25, 0.98);
  --lumno-color-surface-border: rgba(255, 255, 255, 0.10);
  --lumno-color-text: #e5e7eb;
  --lumno-color-text-muted: #9ca3af;
  --lumno-color-divider: rgba(255, 255, 255, 0.10);

  --lumno-color-control-bg: #2f2f2f;
  --lumno-color-control-border: rgba(255, 255, 255, 0.12);
  --lumno-color-control-hover: #363636;
  --lumno-color-control-open: #404040;
  --lumno-color-control-open-ring: rgba(255, 255, 255, 0.14);
  --lumno-color-fill-subtle: rgba(255, 255, 255, 0.14);
  --lumno-color-fill-subtle-hover: rgba(255, 255, 255, 0.2);
  --lumno-color-hover: #363636;

  --lumno-color-menu-bg: #252525;
  --lumno-color-menu-border: rgba(255, 255, 255, 0.12);
  --lumno-color-selected: #3f3f3f;
  --lumno-color-selected-text: #f8fafc;

  --lumno-color-focus-ring: rgba(191, 219, 254, 0.7);
  --lumno-color-input-focus-bg: #383838;

  --lumno-color-error: #f87171;
  --lumno-color-error-text: #f87171;
  --lumno-color-error-bg: rgba(248, 113, 113, 0.12);
  --lumno-color-success-text: #86efac;

  --lumno-color-badge-bg: rgba(255, 255, 255, 0.06);
  --lumno-color-badge-border: rgba(255, 255, 255, 0.10);
  --lumno-color-badge-text: #d1d5db;
  --lumno-color-badge-ready-bg: rgba(255, 255, 255, 0.11);
  --lumno-color-badge-ready-border: rgba(255, 255, 255, 0.18);
  --lumno-color-badge-ready-text: #f9fafb;
  --lumno-color-badge-active-bg: rgba(95, 138, 212, 0.18);
  --lumno-color-badge-active-border: rgba(147, 197, 253, 0.28);
  --lumno-color-badge-active-text: #bfdbfe;
  --lumno-color-badge-error-bg: rgba(248, 113, 113, 0.14);
  --lumno-color-badge-error-border: rgba(248, 113, 113, 0.28);
  --lumno-color-badge-error-text: #fca5a5;

  --lumno-color-ghost-text: #9ca3af;
  --lumno-color-ghost-hover-bg: rgba(255, 255, 255, 0.08);

  --lumno-color-accent: linear-gradient(180deg, #5f8ad4 0%, #4470ba 100%);
  --lumno-color-primary: linear-gradient(180deg, #4a566c 0%, #334157 100%);
  --lumno-color-primary-hover: linear-gradient(180deg, #56647c 0%, #3a4b66 100%);
  --lumno-color-primary-border: #0b0e14;
  --lumno-color-on-primary: #f8fafc;
  --lumno-color-knob: #f4f4f4;

  --lumno-shadow-dialog: 0 20px 50px rgba(0, 0, 0, 0.5);
  --lumno-shadow-menu: 0 10px 24px rgba(0, 0, 0, 0.46);
  --lumno-shadow-knob:
    0 0 0 0.5px rgba(0, 0, 0, 0.2),
    0 1px 1px rgba(0, 0, 0, 0.2),
    0 2px 5px rgba(0, 0, 0, 0.32);
  --lumno-shadow-track-inset:
    inset 0 0 0 0.5px rgba(255, 255, 255, 0.04),
    inset 0 1px 2px rgba(0, 0, 0, 0.24);
  --lumno-shadow-track-on: inset 0 1px 2px rgba(0, 0, 0, 0.32);
  --lumno-shadow-primary:
    0 1px 2px rgba(0, 0, 0, 0.32),
    0 3px 6px -2px rgba(0, 0, 0, 0.4);
  --lumno-shadow-primary-hover:
    0 2px 3px rgba(0, 0, 0, 0.34),
    0 6px 12px -4px rgba(0, 0, 0, 0.46);
  --lumno-shadow-primary-pressed: 0 1px 1px rgba(0, 0, 0, 0.28);
  --lumno-shadow-primary-sheen:
    inset 0 1px 0 rgba(255, 255, 255, 0.16),
    inset 0 1px 3px rgba(255, 255, 255, 0.08),
    inset 0 -1px 0 rgba(0, 0, 0, 0.2);
  --lumno-shadow-primary-sheen-pressed: inset 0 1px 2px rgba(0, 0, 0, 0.42);
}

*,
*::before,
*::after {
  box-sizing: border-box;
}

body {
  width: 100%;
  min-width: 320px;
  min-height: 100vh;
  margin: 0;
  background: var(--lumno-color-surface);
  color: var(--lumno-color-text);
  font-family: var(--lumno-font-sans);
  font-size: 13px;
  line-height: 1.45;
  overflow-y: auto;
  overflow-x: auto;
  -webkit-font-smoothing: antialiased;
}

.xat-modal-dialog {
  width: min(368px, calc(100vw - 32px));
  max-width: none;
  max-height: calc(100vh - 32px);
  margin: auto;
  padding: 0;
  border-radius: var(--lumno-radius-dialog);
  border: 1px solid var(--lumno-color-surface-border);
  background: var(--lumno-color-surface-modal);
  color: var(--lumno-color-text);
  box-shadow: var(--lumno-shadow-dialog);
  font-family: var(--lumno-font-sans);
  font-size: 13px;
  line-height: 1.45;
  text-align: left;
  overflow: auto;
  -webkit-font-smoothing: antialiased;
}

.xat-modal-dialog[open] {
  animation: xat-modal-blur-in var(--lumno-duration-xl) var(--lumno-ease-out);
}

.xat-modal-dialog::backdrop {
  background: rgba(15, 23, 42, 0.42);
  backdrop-filter: blur(2px);
  -webkit-backdrop-filter: blur(2px);
}

@keyframes xat-modal-blur-in {
  from {
    opacity: 0;
    filter: blur(6px);
    transform: scale(0.98);
  }
  to {
    opacity: 1;
    filter: blur(0);
    transform: scale(1);
  }
}

.popup {
  display: flex;
  flex-direction: column;
  width: 100%;
  padding: 16px 18px 18px;
  background: var(--lumno-color-surface);
  color: var(--lumno-color-text);
  font-family: var(--lumno-font-sans);
  font-size: 13px;
  line-height: 1.45;
}

.xat-modal-dialog .popup {
  background: transparent;
}

.popup-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 28px;
  padding-bottom: 12px;
}

.popup-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.3;
  letter-spacing: -0.01em;
  color: var(--lumno-color-text);
}

.close-btn {
  width: 28px;
  height: 28px;
  padding: 0;
  margin-inline-end: -4px;
  border: 0;
  border-radius: var(--lumno-radius-md);
  background: transparent;
  color: var(--lumno-color-ghost-text);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  cursor: pointer;
  transition:
    background-color var(--lumno-duration-sm) ease,
    color var(--lumno-duration-sm) ease,
    transform var(--lumno-duration-2xs) ease;
}

.close-btn:hover {
  background: var(--lumno-color-ghost-hover-bg);
  color: var(--lumno-color-text);
}

.close-btn:active {
  transform: scale(0.95);
}

.close-btn:focus-visible {
  outline: 2px solid var(--lumno-color-focus-ring);
  outline-offset: 2px;
}

.close-btn svg {
  width: 16px;
  height: 16px;
  display: block;
  pointer-events: none;
}

.toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 0;
  border-top: 0.5px solid var(--lumno-color-divider);
  cursor: pointer;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
}

.toggle-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.toggle-label,
.setting-label {
  font-size: 13px;
  font-weight: 400;
  line-height: 1.4;
  color: var(--lumno-color-text);
}

.toggle-status {
  font-size: 12px;
  line-height: 1.45;
  color: var(--lumno-color-text-muted);
}

.switch {
  --switch-width: 36px;
  --switch-height: 20px;
  --switch-inset: 2px;
  --switch-knob-size: 16px;
  --switch-knob-width: var(--switch-knob-size);
  --switch-knob-stretch: 4px;
  position: relative;
  display: inline-block;
  width: var(--switch-width);
  height: var(--switch-height);
  flex: 0 0 auto;
}

.toggle-input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}

.switch-slider {
  position: absolute;
  inset: 0;
  border-radius: var(--lumno-radius-pill);
  corner-shape: round;
  background: var(--lumno-color-fill-subtle);
  box-shadow: var(--lumno-shadow-track-inset);
  overflow: hidden;
  isolation: isolate;
  pointer-events: none;
  transition:
    background-color var(--lumno-duration-lg) ease,
    opacity var(--lumno-duration-lg) ease;
}

.switch-slider::after {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 1;
  border-radius: inherit;
  corner-shape: round;
  background: var(--lumno-color-accent);
  box-shadow: var(--lumno-shadow-track-on);
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--lumno-duration-2xl) ease;
}

.switch-slider::before {
  content: "";
  position: absolute;
  top: var(--switch-inset);
  left: var(--switch-inset);
  z-index: 2;
  width: var(--switch-knob-width);
  height: var(--switch-knob-size);
  border-radius: var(--lumno-radius-pill);
  corner-shape: round;
  background: var(--lumno-color-knob);
  box-shadow: var(--lumno-shadow-knob);
  transition:
    transform var(--lumno-duration-3xl) var(--lumno-ease-spring),
    width var(--lumno-duration-3xl) var(--lumno-ease-spring),
    background-color var(--lumno-duration-lg) ease;
}

.toggle-row:hover .toggle-input:not(:disabled):not(:checked) + .switch-slider,
.switch:hover .toggle-input:not(:disabled):not(:checked) + .switch-slider {
  background-color: var(--lumno-color-fill-subtle-hover);
}

.toggle-row:active .toggle-input:not(:disabled) + .switch-slider,
.switch:active .toggle-input:not(:disabled) + .switch-slider {
  --switch-knob-width: calc(var(--switch-knob-size) + var(--switch-knob-stretch));
}

.toggle-input:checked + .switch-slider::after {
  opacity: 1;
}

.toggle-input:checked + .switch-slider::before {
  transform: translateX(calc(var(--switch-width) - var(--switch-knob-width) - var(--switch-inset) * 2));
}

.toggle-input:disabled {
  cursor: not-allowed;
}

.toggle-input:disabled + .switch-slider {
  opacity: 0.45;
}

.toggle-input:focus-visible + .switch-slider {
  outline: 2px solid var(--lumno-color-focus-ring);
  outline-offset: 2px;
}

.is-initializing,
.is-initializing::before,
.is-initializing::after,
.is-initializing .switch-slider,
.is-initializing .switch-slider::before,
.is-initializing .switch-slider::after {
  transition: none !important;
}

.setting-card,
.setting-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px 0;
  border-top: 0.5px solid var(--lumno-color-divider);
}

.openai-section {
  gap: 0;
  padding-bottom: 2px;
}

.field-label {
  display: block;
  margin-top: 8px;
  margin-bottom: 4px;
  font-size: 12px;
  font-weight: 400;
  line-height: 1.4;
  color: var(--lumno-color-text-muted);
}

.number-input {
  width: 100%;
  min-height: 34px;
  padding: 6px 10px;
  border-radius: var(--lumno-radius-md);
  border: 1px solid var(--lumno-color-control-border);
  background: var(--lumno-color-control-bg);
  color: var(--lumno-color-text);
  font: inherit;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  line-height: 1.4;
  outline: none;
  box-shadow: none;
  transition:
    border-color var(--lumno-duration-md) ease,
    background-color var(--lumno-duration-lg) ease;
}

.number-input:hover:not(:disabled),
.number-input:focus:not(:disabled) {
  border-color: var(--lumno-color-focus-ring);
  background: var(--lumno-color-input-focus-bg);
  outline: none;
  box-shadow: none;
}

.number-input.is-invalid,
.number-input[aria-invalid="true"],
.number-input.is-invalid:hover:not(:disabled),
.number-input[aria-invalid="true"]:hover:not(:disabled),
.number-input.is-invalid:focus:not(:disabled),
.number-input[aria-invalid="true"]:focus:not(:disabled) {
  border-color: var(--lumno-color-error);
  background: var(--lumno-color-error-bg);
  outline: none;
  box-shadow: none;
}

.number-input.is-invalid:focus-visible:not(:disabled),
.number-input[aria-invalid="true"]:focus-visible:not(:disabled) {
  outline: 1.5px solid var(--lumno-color-error);
  outline-offset: 1px;
}

.number-input:disabled {
  opacity: 0.56;
  cursor: not-allowed;
}

.text-input {
  width: 100%;
  min-width: 0;
  min-height: 34px;
  padding: 6px 10px;
  border-radius: var(--lumno-radius-md);
  border: 1px solid var(--lumno-color-control-border);
  background: var(--lumno-color-control-bg);
  color: var(--lumno-color-text);
  font: inherit;
  font-size: 13px;
  line-height: 1.4;
  outline: none;
  box-shadow: none;
  transition:
    border-color var(--lumno-duration-md) ease,
    background-color var(--lumno-duration-lg) ease;
}

.text-input::placeholder {
  color: var(--lumno-color-text-muted);
  opacity: 0.72;
}

.text-input:hover:not(:disabled),
.text-input:focus:not(:disabled) {
  border-color: var(--lumno-color-focus-ring);
  background: var(--lumno-color-input-focus-bg);
  outline: none;
  box-shadow: none;
}

.text-input:focus-visible:not(:disabled) {
  outline: 1.5px solid var(--lumno-color-focus-ring);
  outline-offset: 1px;
}

.text-input.is-invalid,
.text-input[aria-invalid="true"],
.text-input.is-invalid:hover:not(:disabled),
.text-input[aria-invalid="true"]:hover:not(:disabled),
.text-input.is-invalid:focus:not(:disabled),
.text-input[aria-invalid="true"]:focus:not(:disabled) {
  border-color: var(--lumno-color-error);
  background: var(--lumno-color-error-bg);
  outline: none;
  box-shadow: none;
}

.text-input.is-invalid:focus-visible:not(:disabled),
.text-input[aria-invalid="true"]:focus-visible:not(:disabled) {
  outline: 1.5px solid var(--lumno-color-error);
  outline-offset: 1px;
}

.text-input:disabled {
  opacity: 0.56;
  cursor: not-allowed;
}

.secret-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
}

.secret-input {
  padding-inline-end: 36px;
}

.icon-toggle-btn {
  position: absolute;
  inset-inline-end: 3px;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--lumno-color-ghost-text);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition:
    background-color var(--lumno-duration-sm) ease,
    color var(--lumno-duration-sm) ease,
    transform var(--lumno-duration-2xs) ease;
}

.icon-toggle-btn:hover {
  background: var(--lumno-color-ghost-hover-bg);
  color: var(--lumno-color-text);
}

.icon-toggle-btn:active {
  transform: scale(0.94);
}

.icon-toggle-btn:focus-visible {
  outline: 2px solid var(--lumno-color-focus-ring);
  outline-offset: 1px;
}

.icon-toggle-btn svg {
  width: 15px;
  height: 15px;
  display: block;
  pointer-events: none;
}

.openai-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  margin-top: 10px;
}

.openai-test-btn {
  min-width: 84px;
}

.setting-feedback {
  margin: 0;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  line-height: 1.45;
  overflow-wrap: break-word;
  color: var(--lumno-color-text-muted);
  transition: color var(--lumno-duration-sm) ease;
}

.setting-feedback.is-error {
  color: var(--lumno-color-error-text);
}

.setting-feedback.is-success {
  color: var(--lumno-color-success-text);
}

.openai-section .setting-feedback:not(:empty) {
  margin-top: 8px;
}

.offline-pack-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.status-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: var(--lumno-radius-sm);
  border: 1px solid var(--lumno-color-badge-border);
  background: var(--lumno-color-badge-bg);
  color: var(--lumno-color-badge-text);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
  white-space: nowrap;
  transition:
    background-color var(--lumno-duration-sm) ease,
    border-color var(--lumno-duration-sm) ease,
    color var(--lumno-duration-sm) ease;
}

.status-badge[data-state="available"] {
  background: var(--lumno-color-badge-ready-bg);
  border-color: var(--lumno-color-badge-ready-border);
  color: var(--lumno-color-badge-ready-text);
}

.status-badge[data-state="downloading"] {
  background: var(--lumno-color-badge-active-bg);
  border-color: var(--lumno-color-badge-active-border);
  color: var(--lumno-color-badge-active-text);
}

.status-badge[data-state="error"] {
  background: var(--lumno-color-badge-error-bg);
  border-color: var(--lumno-color-badge-error-border);
  color: var(--lumno-color-badge-error-text);
}

.offline-pack-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}

select.offline-select,
select.offline-select::picker(select) {
  appearance: base-select;
}

select.offline-select {
  flex: 1;
  min-width: 0;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--lumno-radius-md);
  border: 1px solid var(--lumno-color-control-border);
  background: var(--lumno-color-control-bg);
  color: var(--lumno-color-text);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.4;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  outline: none;
  transition:
    border-color var(--lumno-duration-sm) ease,
    background-color var(--lumno-duration-sm) ease,
    box-shadow var(--lumno-duration-md) ease;
}

select.offline-select:hover:not(:disabled) {
  background: var(--lumno-color-control-hover);
  border-color: var(--lumno-color-focus-ring);
}

select.offline-select:focus-visible {
  border-color: var(--lumno-color-focus-ring);
  background: var(--lumno-color-input-focus-bg);
  outline: none;
}

select.offline-select:open {
  background: var(--lumno-color-control-open);
  box-shadow: 0 0 0 2px var(--lumno-color-control-open-ring);
}

select.offline-select:disabled {
  opacity: 0.56;
  cursor: not-allowed;
}

select.offline-select::picker-icon {
  color: var(--lumno-color-text-muted);
  font-size: 12px;
  margin-inline-start: auto;
  transition:
    transform var(--lumno-duration-md) ease,
    color var(--lumno-duration-sm) ease;
}

select.offline-select:hover::picker-icon {
  color: var(--lumno-color-text);
}

select.offline-select:open::picker-icon {
  color: var(--lumno-color-text);
  transform: rotate(180deg);
}

select.offline-select::picker(select) {
  box-sizing: border-box;
  margin-block: 6px;
  padding: 5px;
  border-radius: var(--lumno-radius-menu);
  border: 1px solid var(--lumno-color-menu-border);
  background: var(--lumno-color-menu-bg);
  color: var(--lumno-color-text);
  box-shadow: var(--lumno-shadow-menu);
  opacity: 0;
  transform: translateY(-6px) scale(0.96, 0.86);
  transform-origin: top center;
  transition:
    opacity 170ms ease,
    transform 360ms var(--lumno-ease-menu),
    overlay 170ms allow-discrete,
    display 170ms allow-discrete;
}

select.offline-select:open::picker(select) {
  opacity: 1;
  transform: translateY(0) scale(1, 1);
}

@starting-style {
  select.offline-select:open::picker(select) {
    opacity: 0;
    transform: translateY(-6px) scale(0.96, 0.86);
  }
}

select.offline-select option {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: var(--lumno-radius-lg);
  font-size: 13px;
  font-weight: 400;
  line-height: 18px;
  color: var(--lumno-color-text);
  background: transparent;
  cursor: pointer;
  transition:
    background-color 140ms ease,
    color 140ms ease;
}

select.offline-select option + option {
  margin-top: 2px;
}

select.offline-select option:hover:not(:checked) {
  background: var(--lumno-color-hover);
}

select.offline-select option:checked {
  background: var(--lumno-color-selected);
  color: var(--lumno-color-selected-text);
  font-weight: 500;
}

select.offline-select option::checkmark {
  display: none;
}

.primary-btn {
  position: relative;
  flex-shrink: 0;
  min-height: 34px;
  padding: 0 14px;
  border-radius: var(--lumno-radius-pill);
  corner-shape: round;
  border: 1px solid var(--lumno-color-primary-border);
  background: var(--lumno-color-primary);
  background-clip: padding-box;
  color: var(--lumno-color-on-primary);
  box-shadow: var(--lumno-shadow-primary);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  overflow: hidden;
  transition:
    transform var(--lumno-duration-2xs) ease,
    filter var(--lumno-duration-2xs) ease,
    background var(--lumno-duration-sm) ease,
    border-color var(--lumno-duration-sm) ease,
    box-shadow var(--lumno-duration-sm) ease,
    opacity var(--lumno-duration-sm) ease;
}

.primary-btn::before {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  corner-shape: round;
  pointer-events: none;
  box-shadow: var(--lumno-shadow-primary-sheen);
  transition: box-shadow var(--lumno-duration-2xs) ease;
}

.primary-btn:hover:not(:disabled) {
  background: var(--lumno-color-primary-hover);
  box-shadow: var(--lumno-shadow-primary-hover);
}

.primary-btn:active:not(:disabled) {
  transform: translateY(1px) scale(0.98);
  filter: brightness(0.95);
  background: var(--lumno-color-primary);
  box-shadow: var(--lumno-shadow-primary-pressed);
}

.primary-btn:active:not(:disabled)::before {
  box-shadow: var(--lumno-shadow-primary-sheen-pressed);
}

.primary-btn:focus-visible {
  outline: 2px solid var(--lumno-color-focus-ring);
  outline-offset: 2px;
}

.primary-btn:disabled {
  cursor: not-allowed;
  opacity: 0.56;
  transform: none;
  filter: none;
}

.primary-btn[aria-busy="true"] {
  cursor: progress;
}

.primary-btn .btn-label {
  display: inline-flex;
  align-items: center;
}

.primary-btn[aria-busy="true"] .btn-label {
  animation: xat-busy-hide 0s linear var(--lumno-duration-2xl) forwards;
}

.primary-btn[aria-busy="true"]::after {
  content: "";
  position: absolute;
  inset: 0;
  width: 12px;
  height: 12px;
  margin: auto;
  border: 1.5px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  corner-shape: round;
  opacity: 0;
  pointer-events: none;
  animation:
    xat-busy-show 0s linear var(--lumno-duration-2xl) forwards,
    xat-busy-spin 900ms linear infinite;
}

@keyframes xat-busy-hide {
  to {
    opacity: 0;
  }
}

@keyframes xat-busy-show {
  to {
    opacity: 0.85;
  }
}

@keyframes xat-busy-spin {
  to {
    transform: rotate(360deg);
  }
}

.progress-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-top: 2px;
}

.progress-wrap[hidden] {
  display: none;
}

.progress-track {
  position: relative;
  flex: 1;
  height: 4px;
  border-radius: var(--lumno-radius-pill);
  corner-shape: round;
  background: var(--lumno-color-fill-subtle);
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  width: var(--progress, 0%);
  border-radius: var(--lumno-radius-pill);
  corner-shape: round;
  background: var(--lumno-color-text);
  transition: width var(--lumno-duration-sm) ease;
}

.progress-track.is-indeterminate .progress-fill {
  position: absolute;
  top: 0;
  left: 0;
  width: 38%;
  transition: none;
  animation: xat-progress-indeterminate 1.25s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes xat-progress-indeterminate {
  0% {
    transform: translateX(-110%);
  }
  100% {
    transform: translateX(300%);
  }
}

.progress-text {
  flex-shrink: 0;
  min-width: 34px;
  text-align: right;
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
  color: var(--lumno-color-text-muted);
}

@supports (corner-shape: superellipse(1.25)) {
  .xat-modal-dialog,
  .close-btn,
  .number-input,
  .text-input,
  .icon-toggle-btn,
  .status-badge,
  select.offline-select,
  select.offline-select::picker(select),
  select.offline-select option {
    corner-shape: superellipse(1.25);
  }

  .switch-slider,
  .switch-slider::before,
  .switch-slider::after,
  .primary-btn,
  .primary-btn::before,
  .primary-btn::after,
  .progress-track,
  .progress-fill {
    corner-shape: round;
  }
}

@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    transition-duration: 0s !important;
    transition-delay: 0s !important;
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
  }

  .primary-btn[aria-busy="true"] .btn-label {
    opacity: 1 !important;
    animation: none !important;
  }

  .primary-btn[aria-busy="true"]::after {
    display: none !important;
  }
}
`;
