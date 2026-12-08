export const SETTINGS_PANEL_CSS = `:root,
:host {
  color-scheme: light dark;

  --lumno-font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --lumno-font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace;

  --lumno-radius-xs: 4px;
  --lumno-radius-sm: 6px;
  --lumno-radius-md: 8px;
  --lumno-radius-lg: 10px;
  --lumno-radius-xl: 12px;
  --lumno-radius-2xl: 14px;
  --lumno-radius-menu: 16px;
  --lumno-radius-dialog: 18px;
  --lumno-radius-shell: 22px;
  --lumno-radius-pill: 999px;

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
  --lumno-slide: var(--lumno-duration-3xl) var(--lumno-ease-spring);
  --lumno-accordion-open: 50ms cubic-bezier(0.41, 0.1, 0.67, 0.52);

  /* Light Watercolor Paper Tokens */
  --stage-bg: #e9eef5;
  --shell-bg: #f4f6f9;
  --shell-border: rgba(15, 23, 42, 0.11);
  --surface: #ffffff;
  --surface-border: rgba(15, 23, 42, 0.10);
  --surface-inner: #f8fafc;
  --surface-elevated: #ffffff;

  --text: #111827;
  --text-muted: #64748b;
  --text-faint: #94a3b8;
  --divider: rgba(15, 23, 42, 0.10);

  --control-bg: rgba(15, 23, 42, 0.04);
  --control-border: rgba(15, 23, 42, 0.06);
  --control-hover-bg: rgba(15, 23, 42, 0.06);
  --control-open-bg: rgba(15, 23, 42, 0.08);
  --control-open-ring: rgba(15, 23, 42, 0.08);
  --lumno-color-focus-ring: rgba(59, 130, 246, 0.65);
  --control-focus-bg: rgba(59, 130, 246, 0.08);
  --fill-subtle: rgba(15, 23, 42, 0.10);
  --fill-subtle-hover: rgba(15, 23, 42, 0.15);
  --hover-row: rgba(15, 23, 42, 0.035);

  --tabs-bg: rgba(255, 255, 255, 0.65);
  --tabs-border: rgba(146, 161, 114, 0.28);
  --tabs-text: #64748b;
  --tabs-active-text: #0f172a;
  --version-pill-bg: rgba(255, 255, 255, 0.72);

  --selected-bg: #111827;
  --selected-text: #f9fafb;
  --menu-bg: #ffffff;
  --menu-border: rgba(15, 23, 42, 0.09);
  --menu-hover: rgba(15, 23, 42, 0.07);

  --secondary-bg: #ffffff;
  --secondary-hover: #f8fafc;
  --secondary-border: rgba(15, 23, 42, 0.09);
  --secondary-text: #1f2937;

  --ghost-text: rgba(100, 116, 139, 0.90);
  --ghost-hover-bg: rgba(15, 23, 42, 0.05);
  --ghost-hover-text: #0f172a;

  --badge-ready-bg: rgba(22, 163, 74, 0.09);
  --badge-ready-border: rgba(22, 163, 74, 0.20);
  --badge-ready-text: #15803d;
  --badge-ready-dot: #16a34a;

  --badge-info-bg: rgba(52, 98, 173, 0.09);
  --badge-info-border: rgba(52, 98, 173, 0.22);
  --badge-info-text: #274c8a;

  --badge-neutral-bg: rgba(15, 23, 42, 0.05);
  --badge-neutral-border: rgba(15, 23, 42, 0.08);
  --badge-neutral-text: #475569;

  --lumno-color-error: #ef4444;
  --error-text: #dc2626;
  --error-bg: rgba(239, 68, 68, 0.07);
  --error-badge-border: rgba(239, 68, 68, 0.22);
  --lumno-color-success-text: #15803d;

  --model-active-border: rgba(15, 23, 42, 0.22);
  --radio-border: rgba(15, 23, 42, 0.30);
  --dashed-border: rgba(15, 23, 42, 0.16);
  --dashed-hover-bg: rgba(15, 23, 42, 0.025);
  --backdrop-bg: rgba(15, 23, 42, 0.28);

  --accent-brand: #3462ad;
  --empty-tile: #fafafa;
  --empty-hatch: rgba(15, 23, 42, 0.05);
  --empty-card: #ffffff;
  --empty-line: #e5e9ef;
  --picker-selected-tag-bg: rgba(255, 255, 255, 0.18);

  --header-glow:
    radial-gradient(ellipse 68% 92% at 20% -14%, rgba(168, 200, 162, 0.42), transparent 72%),
    radial-gradient(ellipse 62% 88% at 84% -16%, rgba(147, 197, 253, 0.38), transparent 70%);
  --paper-texture:
    radial-gradient(circle at 18% 24%, rgba(255, 255, 255, 0.55) 0, transparent 42%),
    radial-gradient(circle at 82% 72%, rgba(15, 23, 42, 0.025) 0, transparent 48%),
    repeating-linear-gradient(135deg, rgba(15, 23, 42, 0.012) 0 1px, transparent 1px 6px);
  --panel-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
  --shell-shadow: 0 22px 54px rgba(15, 23, 42, 0.16), 0 2px 8px rgba(15, 23, 42, 0.06);
  --tabs-slider-bg: #ffffff;
  --tabs-slider-border: transparent;
  --tabs-slider-shadow: 0 1px 3px rgba(15, 23, 42, 0.09);
  --seg-slider-bg: #ffffff;
  --seg-slider-shadow: 0 1px 3px rgba(15, 23, 42, 0.12);
  --primary-bg: linear-gradient(180deg, #404859 0%, #273042 100%);
  --primary-hover-bg: linear-gradient(180deg, #4a5467 0%, #2f3a4f 100%);
  --primary-border: #12161f;
  --primary-shadow: 0 1px 2px rgba(15, 23, 42, 0.18), 0 3px 6px -2px rgba(15, 23, 42, 0.24);
  --primary-sheen: inset 0 1px 0 rgba(255, 255, 255, 0.18), inset 0 1px 3px rgba(255, 255, 255, 0.10), inset 0 -1px 0 rgba(0, 0, 0, 0.22);
  --secondary-shadow: 0 2px 2px rgba(15, 23, 42, 0.025), 0 1px 1px rgba(15, 23, 42, 0.035), 0 0 1px rgba(15, 23, 42, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.75);
  --switch-accent: linear-gradient(180deg, #4d7dcb 0%, #3462ad 100%);
  --switch-track-inset: inset 0 0 0 0.5px rgba(15, 23, 42, 0.08), inset 0 1px 2px rgba(15, 23, 42, 0.10);
  --switch-knob-shadow: 0 0 0 0.5px rgba(15, 23, 42, 0.08), 0 1px 2px rgba(15, 23, 42, 0.14), 0 2px 5px rgba(15, 23, 42, 0.18);
  --paper-float-bg: linear-gradient(180deg, #ffffff 0%, #f7f9fc 100%);
  --paper-float-border: rgba(214, 219, 227, 0.95);
  --paper-float-shadow: 0 16px 36px rgba(17, 24, 39, 0.10), 0 3px 10px rgba(17, 24, 39, 0.05);
  --menu-shadow: 0 10px 24px rgba(15, 23, 42, 0.13);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]),
  :host(:not([data-theme="light"])) {
    color-scheme: dark;

    --stage-bg: #0c111a;
    --shell-bg: #131924;
    --shell-border: rgba(148, 163, 184, 0.20);
    --surface: #1b2332;
    --surface-border: rgba(148, 163, 184, 0.18);
    --surface-inner: #171f2e;
    --surface-elevated: #202a3c;

    --text: #f1f5f9;
    --text-muted: #94a3b8;
    --text-faint: #64748b;
    --divider: rgba(148, 163, 184, 0.15);

    --control-bg: #232e41;
    --control-border: rgba(148, 163, 184, 0.18);
    --control-hover-bg: #29374f;
    --control-open-bg: #2f3f59;
    --control-open-ring: rgba(148, 163, 184, 0.20);
    --lumno-color-focus-ring: rgba(147, 197, 253, 0.68);
    --control-focus-bg: #29374f;
    --fill-subtle: rgba(148, 163, 184, 0.20);
    --fill-subtle-hover: rgba(148, 163, 184, 0.28);
    --hover-row: rgba(148, 163, 184, 0.08);

    --tabs-bg: #1f2939;
    --tabs-border: rgba(148, 163, 184, 0.22);
    --tabs-text: #94a3b8;
    --tabs-active-text: #f8fafc;
    --version-pill-bg: rgba(31, 41, 57, 0.85);

    --selected-bg: #e2e8f0;
    --selected-text: #0f172a;
    --menu-bg: #1f293b;
    --menu-border: rgba(148, 163, 184, 0.22);
    --menu-hover: #2b384f;

    --secondary-bg: #253145;
    --secondary-hover: #2d3b53;
    --secondary-border: rgba(148, 163, 184, 0.22);
    --secondary-text: #e2e8f0;

    --ghost-text: #94a3b8;
    --ghost-hover-bg: rgba(148, 163, 184, 0.14);
    --ghost-hover-text: #f8fafc;

    --badge-ready-bg: rgba(74, 222, 128, 0.14);
    --badge-ready-border: rgba(74, 222, 128, 0.26);
    --badge-ready-text: #86efac;
    --badge-ready-dot: #4ade80;

    --badge-info-bg: rgba(96, 165, 250, 0.15);
    --badge-info-border: rgba(147, 197, 253, 0.28);
    --badge-info-text: #93c5fd;

    --badge-neutral-bg: rgba(148, 163, 184, 0.14);
    --badge-neutral-border: rgba(148, 163, 184, 0.20);
    --badge-neutral-text: #cbd5e1;

    --lumno-color-error: #f87171;
    --error-text: #fca5a5;
    --error-bg: rgba(239, 68, 68, 0.14);
    --error-badge-border: rgba(248, 113, 113, 0.28);
    --lumno-color-success-text: #86efac;

    --model-active-border: rgba(148, 163, 184, 0.36);
    --radio-border: rgba(148, 163, 184, 0.45);
    --dashed-border: rgba(148, 163, 184, 0.26);
    --dashed-hover-bg: rgba(148, 163, 184, 0.08);
    --backdrop-bg: rgba(5, 8, 15, 0.56);

    --accent-brand: #7ea6ea;
    --empty-tile: #1f2939;
    --empty-hatch: rgba(148, 163, 184, 0.08);
    --empty-card: #273347;
    --empty-line: #36445c;
    --picker-selected-tag-bg: rgba(15, 23, 42, 0.16);

    --header-glow:
      radial-gradient(ellipse 68% 92% at 20% -14%, rgba(77, 125, 203, 0.26), transparent 72%),
      radial-gradient(ellipse 62% 88% at 84% -16%, rgba(110, 158, 138, 0.20), transparent 70%);
    --paper-texture:
      radial-gradient(circle at 20% 18%, rgba(148, 163, 184, 0.05) 0, transparent 42%),
      radial-gradient(circle at 80% 78%, rgba(15, 23, 42, 0.20) 0, transparent 48%),
      repeating-linear-gradient(135deg, rgba(148, 163, 184, 0.018) 0 1px, transparent 1px 6px);
    --panel-shadow: 0 1px 3px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.06);
    --shell-shadow: 0 24px 60px rgba(0, 0, 0, 0.50), 0 0 0 1px rgba(148, 163, 184, 0.10);
    --tabs-slider-bg: linear-gradient(180deg, #475569 0%, #3d4f6b 100%);
    --tabs-slider-border: rgba(148, 163, 184, 0.36);
    --tabs-slider-shadow: 0 1px 3px rgba(0, 0, 0, 0.30);
    --seg-slider-bg: #36455e;
    --seg-slider-shadow: 0 1px 3px rgba(0, 0, 0, 0.32);
    --primary-bg: linear-gradient(180deg, #4b5a73 0%, #334259 100%);
    --primary-hover-bg: linear-gradient(180deg, #566784 0%, #3b4d68 100%);
    --primary-border: #0b0e14;
    --primary-shadow: 0 1px 2px rgba(0, 0, 0, 0.32), 0 3px 8px -2px rgba(0, 0, 0, 0.40);
    --primary-sheen: inset 0 1px 0 rgba(255, 255, 255, 0.20), inset 0 -1px 0 rgba(0, 0, 0, 0.35);
    --secondary-shadow: 0 1px 2px rgba(0, 0, 0, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.06);
    --switch-accent: linear-gradient(180deg, #5f8ad4 0%, #4470ba 100%);
    --switch-track-inset: inset 0 0 0 0.5px rgba(255, 255, 255, 0.06), inset 0 1px 2px rgba(0, 0, 0, 0.24);
    --switch-knob-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.20), 0 1px 2px rgba(0, 0, 0, 0.24), 0 2px 5px rgba(0, 0, 0, 0.32);
    --paper-float-bg: linear-gradient(180deg, #243045 0%, #1c2638 100%);
    --paper-float-border: rgba(148, 163, 184, 0.26);
    --paper-float-shadow: 0 16px 36px rgba(0, 0, 0, 0.48), 0 3px 10px rgba(0, 0, 0, 0.28);
    --menu-shadow: 0 14px 32px rgba(0, 0, 0, 0.45);
  }
}

[data-theme="light"],
:host([data-theme="light"]) {
  color-scheme: light;

  --stage-bg: #e9eef5;
  --shell-bg: #f4f6f9;
  --shell-border: rgba(15, 23, 42, 0.11);
  --surface: #ffffff;
  --surface-border: rgba(15, 23, 42, 0.10);
  --surface-inner: #f8fafc;
  --surface-elevated: #ffffff;

  --text: #111827;
  --text-muted: #64748b;
  --text-faint: #94a3b8;
  --divider: rgba(15, 23, 42, 0.10);

  --control-bg: rgba(15, 23, 42, 0.04);
  --control-border: rgba(15, 23, 42, 0.06);
  --control-hover-bg: rgba(15, 23, 42, 0.06);
  --control-open-bg: rgba(15, 23, 42, 0.08);
  --control-open-ring: rgba(15, 23, 42, 0.08);
  --lumno-color-focus-ring: rgba(59, 130, 246, 0.65);
  --control-focus-bg: rgba(59, 130, 246, 0.08);
  --fill-subtle: rgba(15, 23, 42, 0.10);
  --fill-subtle-hover: rgba(15, 23, 42, 0.15);
  --hover-row: rgba(15, 23, 42, 0.035);

  --tabs-bg: rgba(255, 255, 255, 0.65);
  --tabs-border: rgba(146, 161, 114, 0.28);
  --tabs-text: #64748b;
  --tabs-active-text: #0f172a;
  --version-pill-bg: rgba(255, 255, 255, 0.72);

  --selected-bg: #111827;
  --selected-text: #f9fafb;
  --menu-bg: #ffffff;
  --menu-border: rgba(15, 23, 42, 0.09);
  --menu-hover: rgba(15, 23, 42, 0.07);

  --secondary-bg: #ffffff;
  --secondary-hover: #f8fafc;
  --secondary-border: rgba(15, 23, 42, 0.09);
  --secondary-text: #1f2937;

  --ghost-text: rgba(100, 116, 139, 0.90);
  --ghost-hover-bg: rgba(15, 23, 42, 0.05);
  --ghost-hover-text: #0f172a;

  --badge-ready-bg: rgba(22, 163, 74, 0.09);
  --badge-ready-border: rgba(22, 163, 74, 0.20);
  --badge-ready-text: #15803d;
  --badge-ready-dot: #16a34a;

  --badge-info-bg: rgba(52, 98, 173, 0.09);
  --badge-info-border: rgba(52, 98, 173, 0.22);
  --badge-info-text: #274c8a;

  --badge-neutral-bg: rgba(15, 23, 42, 0.05);
  --badge-neutral-border: rgba(15, 23, 42, 0.08);
  --badge-neutral-text: #475569;

  --lumno-color-error: #ef4444;
  --error-text: #dc2626;
  --error-bg: rgba(239, 68, 68, 0.07);
  --error-badge-border: rgba(239, 68, 68, 0.22);
  --lumno-color-success-text: #15803d;

  --model-active-border: rgba(15, 23, 42, 0.22);
  --radio-border: rgba(15, 23, 42, 0.30);
  --dashed-border: rgba(15, 23, 42, 0.16);
  --dashed-hover-bg: rgba(15, 23, 42, 0.025);
  --backdrop-bg: rgba(15, 23, 42, 0.28);

  --accent-brand: #3462ad;
  --empty-tile: #fafafa;
  --empty-hatch: rgba(15, 23, 42, 0.05);
  --empty-card: #ffffff;
  --empty-line: #e5e9ef;
  --picker-selected-tag-bg: rgba(255, 255, 255, 0.18);

  --header-glow:
    radial-gradient(ellipse 68% 92% at 20% -14%, rgba(168, 200, 162, 0.42), transparent 72%),
    radial-gradient(ellipse 62% 88% at 84% -16%, rgba(147, 197, 253, 0.38), transparent 70%);
  --paper-texture:
    radial-gradient(circle at 18% 24%, rgba(255, 255, 255, 0.55) 0, transparent 42%),
    radial-gradient(circle at 82% 72%, rgba(15, 23, 42, 0.025) 0, transparent 48%),
    repeating-linear-gradient(135deg, rgba(15, 23, 42, 0.012) 0 1px, transparent 1px 6px);
  --panel-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
  --shell-shadow: 0 22px 54px rgba(15, 23, 42, 0.16), 0 2px 8px rgba(15, 23, 42, 0.06);
  --tabs-slider-bg: #ffffff;
  --tabs-slider-border: transparent;
  --tabs-slider-shadow: 0 1px 3px rgba(15, 23, 42, 0.09);
  --seg-slider-bg: #ffffff;
  --seg-slider-shadow: 0 1px 3px rgba(15, 23, 42, 0.12);
  --primary-bg: linear-gradient(180deg, #404859 0%, #273042 100%);
  --primary-hover-bg: linear-gradient(180deg, #4a5467 0%, #2f3a4f 100%);
  --primary-border: #12161f;
  --primary-shadow: 0 1px 2px rgba(15, 23, 42, 0.18), 0 3px 6px -2px rgba(15, 23, 42, 0.24);
  --primary-sheen: inset 0 1px 0 rgba(255, 255, 255, 0.18), inset 0 1px 3px rgba(255, 255, 255, 0.10), inset 0 -1px 0 rgba(0, 0, 0, 0.22);
  --secondary-shadow: 0 2px 2px rgba(15, 23, 42, 0.025), 0 1px 1px rgba(15, 23, 42, 0.035), 0 0 1px rgba(15, 23, 42, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.75);
  --switch-accent: linear-gradient(180deg, #4d7dcb 0%, #3462ad 100%);
  --switch-track-inset: inset 0 0 0 0.5px rgba(15, 23, 42, 0.08), inset 0 1px 2px rgba(15, 23, 42, 0.10);
  --switch-knob-shadow: 0 0 0 0.5px rgba(15, 23, 42, 0.08), 0 1px 2px rgba(15, 23, 42, 0.14), 0 2px 5px rgba(15, 23, 42, 0.18);
  --paper-float-bg: linear-gradient(180deg, #ffffff 0%, #f7f9fc 100%);
  --paper-float-border: rgba(214, 219, 227, 0.95);
  --paper-float-shadow: 0 16px 36px rgba(17, 24, 39, 0.10), 0 3px 10px rgba(17, 24, 39, 0.05);
  --menu-shadow: 0 10px 24px rgba(15, 23, 42, 0.13);
}

[data-theme="dark"],
:host([data-theme="dark"]) {
  color-scheme: dark;

  --stage-bg: #0c111a;
  --shell-bg: #131924;
  --shell-border: rgba(148, 163, 184, 0.20);
  --surface: #1b2332;
  --surface-border: rgba(148, 163, 184, 0.18);
  --surface-inner: #171f2e;
  --surface-elevated: #202a3c;

  --text: #f1f5f9;
  --text-muted: #94a3b8;
  --text-faint: #64748b;
  --divider: rgba(148, 163, 184, 0.15);

  --control-bg: #232e41;
  --control-border: rgba(148, 163, 184, 0.18);
  --control-hover-bg: #29374f;
  --control-open-bg: #2f3f59;
  --control-open-ring: rgba(148, 163, 184, 0.20);
  --lumno-color-focus-ring: rgba(147, 197, 253, 0.68);
  --control-focus-bg: #29374f;
  --fill-subtle: rgba(148, 163, 184, 0.20);
  --fill-subtle-hover: rgba(148, 163, 184, 0.28);
  --hover-row: rgba(148, 163, 184, 0.08);

  --tabs-bg: #1f2939;
  --tabs-border: rgba(148, 163, 184, 0.22);
  --tabs-text: #94a3b8;
  --tabs-active-text: #f8fafc;
  --version-pill-bg: rgba(31, 41, 57, 0.85);

  --selected-bg: #e2e8f0;
  --selected-text: #0f172a;
  --menu-bg: #1f293b;
  --menu-border: rgba(148, 163, 184, 0.22);
  --menu-hover: #2b384f;

  --secondary-bg: #253145;
  --secondary-hover: #2d3b53;
  --secondary-border: rgba(148, 163, 184, 0.22);
  --secondary-text: #e2e8f0;

  --ghost-text: #94a3b8;
  --ghost-hover-bg: rgba(148, 163, 184, 0.14);
  --ghost-hover-text: #f8fafc;

  --badge-ready-bg: rgba(74, 222, 128, 0.14);
  --badge-ready-border: rgba(74, 222, 128, 0.26);
  --badge-ready-text: #86efac;
  --badge-ready-dot: #4ade80;

  --badge-info-bg: rgba(96, 165, 250, 0.15);
  --badge-info-border: rgba(147, 197, 253, 0.28);
  --badge-info-text: #93c5fd;

  --badge-neutral-bg: rgba(148, 163, 184, 0.14);
  --badge-neutral-border: rgba(148, 163, 184, 0.20);
  --badge-neutral-text: #cbd5e1;

  --lumno-color-error: #f87171;
  --error-text: #fca5a5;
  --error-bg: rgba(239, 68, 68, 0.14);
  --error-badge-border: rgba(248, 113, 113, 0.28);
  --lumno-color-success-text: #86efac;

  --model-active-border: rgba(148, 163, 184, 0.36);
  --radio-border: rgba(148, 163, 184, 0.45);
  --dashed-border: rgba(148, 163, 184, 0.26);
  --dashed-hover-bg: rgba(148, 163, 184, 0.08);
  --backdrop-bg: rgba(5, 8, 15, 0.56);

  --accent-brand: #7ea6ea;
  --empty-tile: #1f2939;
  --empty-hatch: rgba(148, 163, 184, 0.08);
  --empty-card: #273347;
  --empty-line: #36445c;
  --picker-selected-tag-bg: rgba(15, 23, 42, 0.16);

  --header-glow:
    radial-gradient(ellipse 68% 92% at 20% -14%, rgba(77, 125, 203, 0.26), transparent 72%),
    radial-gradient(ellipse 62% 88% at 84% -16%, rgba(110, 158, 138, 0.20), transparent 70%);
  --paper-texture:
    radial-gradient(circle at 20% 18%, rgba(148, 163, 184, 0.05) 0, transparent 42%),
    radial-gradient(circle at 80% 78%, rgba(15, 23, 42, 0.20) 0, transparent 48%),
    repeating-linear-gradient(135deg, rgba(148, 163, 184, 0.018) 0 1px, transparent 1px 6px);
  --panel-shadow: 0 1px 3px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.06);
  --shell-shadow: 0 24px 60px rgba(0, 0, 0, 0.50), 0 0 0 1px rgba(148, 163, 184, 0.10);
  --tabs-slider-bg: linear-gradient(180deg, #475569 0%, #3d4f6b 100%);
  --tabs-slider-border: rgba(148, 163, 184, 0.36);
  --tabs-slider-shadow: 0 1px 3px rgba(0, 0, 0, 0.30);
  --seg-slider-bg: #36455e;
  --seg-slider-shadow: 0 1px 3px rgba(0, 0, 0, 0.32);
  --primary-bg: linear-gradient(180deg, #4b5a73 0%, #334259 100%);
  --primary-hover-bg: linear-gradient(180deg, #566784 0%, #3b4d68 100%);
  --primary-border: #0b0e14;
  --primary-shadow: 0 1px 2px rgba(0, 0, 0, 0.32), 0 3px 8px -2px rgba(0, 0, 0, 0.40);
  --primary-sheen: inset 0 1px 0 rgba(255, 255, 255, 0.20), inset 0 -1px 0 rgba(0, 0, 0, 0.35);
  --secondary-shadow: 0 1px 2px rgba(0, 0, 0, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.06);
  --switch-accent: linear-gradient(180deg, #5f8ad4 0%, #4470ba 100%);
  --switch-track-inset: inset 0 0 0 0.5px rgba(255, 255, 255, 0.06), inset 0 1px 2px rgba(0, 0, 0, 0.24);
  --switch-knob-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.20), 0 1px 2px rgba(0, 0, 0, 0.24), 0 2px 5px rgba(0, 0, 0, 0.32);
  --paper-float-bg: linear-gradient(180deg, #243045 0%, #1c2638 100%);
  --paper-float-border: rgba(148, 163, 184, 0.26);
  --paper-float-shadow: 0 16px 36px rgba(0, 0, 0, 0.48), 0 3px 10px rgba(0, 0, 0, 0.28);
  --menu-shadow: 0 14px 32px rgba(0, 0, 0, 0.45);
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
  padding: 12px 0 18px;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  background: var(--stage-bg);
  color: var(--text);
  font-family: var(--lumno-font-sans);
  font-size: 13px;
  line-height: 1.45;
  overflow-y: auto;
  overflow-x: auto;
  -webkit-font-smoothing: antialiased;
}

.lumno-num-tabular {
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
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

/* Modal Dialog Host (Closed Shadow DOM on x.com) */
.xat-modal-dialog {
  width: min(520px, calc(100vw - 24px));
  max-width: none;
  max-height: calc(100vh - 24px);
  margin: auto;
  padding: 0;
  border-radius: var(--lumno-radius-shell);
  border: 1px solid var(--shell-border);
  background: var(--shell-bg);
  color: var(--text);
  box-shadow: var(--shell-shadow);
  font-family: var(--lumno-font-sans);
  font-size: 13px;
  line-height: 1.45;
  text-align: left;
  overflow-y: auto;
  overflow-x: hidden;
  -webkit-font-smoothing: antialiased;
}

.xat-modal-dialog[open] {
  animation: xat-modal-blur-in var(--lumno-duration-xl) var(--lumno-ease-out);
}

.xat-modal-dialog::backdrop {
  background: var(--backdrop-bg);
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
}

@keyframes xat-modal-blur-in {
  from {
    opacity: 0;
    filter: blur(6px);
    transform: scale(0.98);
  }
  to {
    opacity: 1;
    filter: none;
    transform: none;
  }
}

/* Real Extension Settings Shell (520px) */
.ext-shell {
  position: relative;
  width: min(520px, calc(100vw - 24px));
  background: var(--shell-bg);
  border: 1px solid var(--shell-border);
  border-radius: var(--lumno-radius-shell);
  box-shadow: var(--shell-shadow);
  overflow: visible;
  color: var(--text);
  font-family: var(--lumno-font-sans);
  font-size: 13px;
  line-height: 1.45;
}

.ext-shell[data-mode="window"] {
  border-radius: var(--lumno-radius-dialog);
}

.xat-modal-dialog .ext-shell {
  width: 100%;
  border: 0;
  border-radius: inherit;
  background: transparent;
  box-shadow: none;
}

/* Clip ONLY decorative background glow & subtle paper sheen so popconfirm & tooltips never clip */
.shell-bg-clip {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  overflow: hidden;
  pointer-events: none;
  z-index: 0;
}

.shell-grain {
  position: absolute;
  inset: 0;
  background: var(--paper-texture);
  pointer-events: none;
}

.shell-glow {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 140px;
  background: var(--header-glow);
  -webkit-mask-image: linear-gradient(to bottom, #000 52%, transparent 100%);
  mask-image: linear-gradient(to bottom, #000 52%, transparent 100%);
  pointer-events: none;
}

.shell-content {
  position: relative;
  z-index: 1;
  padding: 16px 16px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* Header Row */
.ext-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 2px 2px 0;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.brand-mark {
  width: 30px;
  height: 30px;
  border-radius: 9px;
  background: var(--primary-bg);
  border: 1px solid var(--primary-border);
  box-shadow: var(--primary-shadow), var(--primary-sheen);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #f8fafc;
  flex-shrink: 0;
}

.brand-meta {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.brand-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.3;
  letter-spacing: -0.01em;
  color: var(--text);
  white-space: nowrap;
}

.version-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: var(--lumno-radius-pill);
  font-size: 11px;
  font-weight: 500;
  color: var(--text-muted);
  background: var(--version-pill-bg);
  border: 1px solid var(--surface-border);
}

.header-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.live-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: var(--lumno-radius-pill);
  font-size: 11px;
  font-weight: 500;
  background: var(--badge-ready-bg);
  border: 1px solid var(--badge-ready-border);
  color: var(--badge-ready-text);
  white-space: nowrap;
  transition:
    background-color var(--lumno-duration-sm) ease,
    color var(--lumno-duration-sm) ease,
    border-color var(--lumno-duration-sm) ease;
}

.live-pill[data-paused="true"] {
  background: var(--badge-neutral-bg);
  border-color: var(--badge-neutral-border);
  color: var(--badge-neutral-text);
}

.live-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--badge-ready-dot);
  flex-shrink: 0;
}

.live-pill[data-paused="true"] .live-dot {
  background: var(--text-faint);
}

.close-btn {
  appearance: none;
  border: 0;
  background: transparent;
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: var(--lumno-radius-md);
  color: var(--ghost-text);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition:
    background-color var(--lumno-duration-sm) ease,
    color var(--lumno-duration-sm) ease,
    transform var(--lumno-duration-2xs) ease;
}

.close-btn:hover {
  background: var(--ghost-hover-bg);
  color: var(--ghost-hover-text);
}

.close-btn:active {
  transform: scale(0.95);
}

.close-btn:focus-visible {
  outline: 2px solid var(--lumno-color-focus-ring);
  outline-offset: 2px;
}

.close-btn svg {
  display: block;
  pointer-events: none;
}

/* Capsule Dual Tab Bar */
.tabs-frame {
  position: relative;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 4px;
  border-radius: var(--lumno-radius-xl);
  background: var(--tabs-bg);
  border: 1px solid var(--tabs-border);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.tabs-slider {
  position: absolute;
  top: 4px;
  left: 4px;
  height: calc(100% - 8px);
  width: calc(50% - 6px);
  border-radius: var(--lumno-radius-md);
  background: var(--tabs-slider-bg);
  border: 1px solid var(--tabs-slider-border);
  box-shadow: var(--tabs-slider-shadow);
  pointer-events: none;
  z-index: 0;
  transition: transform var(--lumno-slide), width var(--lumno-slide);
}

.tabs-slider.no-anim,
.seg-slider.no-anim {
  transition: none !important;
}

.tab-btn {
  position: relative;
  z-index: 1;
  appearance: none;
  border: 0;
  background: transparent;
  padding: 7px 10px;
  border-radius: var(--lumno-radius-md);
  font: 500 13px/18px var(--lumno-font-sans);
  color: var(--tabs-text);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  cursor: pointer;
  transition: color var(--lumno-duration-sm) ease;
}

.tab-btn svg {
  opacity: 0.72;
  transform: scale(0.94);
  transition:
    opacity var(--lumno-duration-sm) ease,
    transform var(--lumno-duration-sm) ease;
  pointer-events: none;
}

.tab-btn[aria-selected="true"] {
  color: var(--tabs-active-text);
}

.tab-btn[aria-selected="true"] svg {
  opacity: 1;
  transform: scale(1);
}

.tab-btn[aria-selected="true"]::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  border: 1px solid transparent;
  pointer-events: none;
}

@media (forced-colors: active) {
  .tab-btn[aria-selected="true"]::after {
    border-color: Highlight;
  }
}

.tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: var(--lumno-radius-pill);
  font-size: 11px;
  font-weight: 600;
  background: var(--badge-neutral-bg);
  color: var(--text-muted);
}

.tab-btn[aria-selected="true"] .tab-count {
  background: var(--selected-bg);
  color: var(--selected-text);
}

/* Single Flat Main Panel */
.main-panel {
  background: var(--surface);
  border: 1px solid var(--surface-border);
  border-radius: var(--lumno-radius-dialog);
  box-shadow: var(--panel-shadow);
  overflow: visible;
}

.panels-grid {
  display: grid;
}

/* Keep [role="tabpanel"] unstyled so hidden="until-found" collapses cleanly */
[role="tabpanel"] {
  grid-area: 1 / 1;
  min-width: 0;
}

.tab-panel-inner {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 0;
}

.section-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 2px 0;
}

.section-divider {
  height: 0.5px;
  margin: 12px 4px;
  background: var(--divider);
  border: 0;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 0 4px 2px;
}

.section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--text);
  display: inline-flex;
  align-items: center;
  gap: 7px;
}

.section-title svg {
  color: var(--text-muted);
  flex-shrink: 0;
}

.section-sub {
  margin: 0 4px 4px;
  font-size: 12px;
  color: var(--text-muted);
}

/* Setting Row */
.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 9px 10px;
  border-radius: var(--lumno-radius-xl);
  transition: background-color var(--lumno-duration-sm) ease;
}

label.setting-row {
  cursor: pointer;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
}

.setting-row:hover {
  background: var(--hover-row);
}

.row-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.row-title {
  font-size: 13px;
  font-weight: 400;
  line-height: 1.4;
  color: var(--text);
}

.row-desc {
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-muted);
}

/* Switch */
.switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  cursor: pointer;
}

.switch-input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}

.switch-track {
  position: relative;
  width: 44px;
  height: 24px;
  border-radius: var(--lumno-radius-pill);
  background: var(--fill-subtle);
  box-shadow: var(--switch-track-inset);
  overflow: hidden;
  pointer-events: none;
  transition: background-color var(--lumno-duration-lg) ease;
}

.switch-track::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: var(--switch-accent);
  box-shadow: inset 0 1px 2px rgba(12, 32, 72, 0.30);
  opacity: 0;
  transition: opacity var(--lumno-duration-2xl) ease;
}

.setting-row:hover .switch-input:not(:disabled):not(:checked) + .switch-track,
.switch:hover .switch-input:not(:disabled):not(:checked) + .switch-track {
  background: var(--fill-subtle-hover);
}

.switch-input:checked + .switch-track::after {
  opacity: 1;
}

.switch-knob {
  position: absolute;
  top: 2px;
  left: 2px;
  z-index: 1;
  width: 20px;
  height: 20px;
  border-radius: var(--lumno-radius-pill);
  background: #ffffff;
  box-shadow: var(--switch-knob-shadow);
  transition: transform var(--lumno-slide), width var(--lumno-slide);
}

.switch-input:checked + .switch-track .switch-knob {
  transform: translateX(20px);
}

.switch:active .switch-input:not(:disabled) + .switch-track .switch-knob,
label.setting-row:active .switch-input:not(:disabled) + .switch-track .switch-knob {
  width: 24px;
}

.switch:active .switch-input:not(:disabled):checked + .switch-track .switch-knob,
label.setting-row:active .switch-input:not(:disabled):checked + .switch-track .switch-knob {
  transform: translateX(16px);
}

.switch-input:disabled {
  cursor: not-allowed;
}

.switch-input:disabled + .switch-track {
  opacity: 0.48;
}

.switch-input:focus-visible + .switch-track {
  outline: 2px solid var(--lumno-color-focus-ring);
  outline-offset: 2px;
}

.is-initializing,
.is-initializing::after,
.is-initializing .switch-knob {
  transition: none !important;
}

/* Stepper Input (Batch size) */
.stepper {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 9px;
  background: var(--control-bg);
  border: 1px solid var(--control-border);
  flex-shrink: 0;
  transition:
    border-color var(--lumno-duration-sm) ease,
    background-color var(--lumno-duration-sm) ease;
}

.stepper:hover,
.stepper:focus-within {
  border-color: var(--lumno-color-focus-ring);
  background: var(--control-focus-bg);
}

.stepper[data-invalid="true"],
.stepper[data-invalid="true"]:hover,
.stepper[data-invalid="true"]:focus-within {
  border-color: var(--lumno-color-error);
  background: var(--error-bg);
}

.stepper-btn {
  appearance: none;
  border: 0;
  background: transparent;
  width: 26px;
  height: 26px;
  padding: 0;
  border-radius: var(--lumno-radius-sm);
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition:
    background-color var(--lumno-duration-2xs) ease,
    color var(--lumno-duration-2xs) ease;
}

.stepper-btn:hover:not(:disabled) {
  background: var(--ghost-hover-bg);
  color: var(--text);
}

.stepper-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.stepper-btn:focus-visible {
  outline: 1.5px solid var(--lumno-color-focus-ring);
  outline-offset: 1px;
}

.stepper-input {
  width: 56px;
  height: 26px;
  padding: 0 4px;
  border: 0;
  border-radius: var(--lumno-radius-xs);
  background: transparent;
  color: var(--text);
  text-align: center;
  font: 500 13px/1 var(--lumno-font-sans);
  outline: none;
}

.stepper-input.is-invalid:focus-visible:not(:disabled),
.stepper-input[aria-invalid="true"]:focus-visible:not(:disabled) {
  outline: 1.5px solid var(--lumno-color-error);
  outline-offset: 1px;
}

.stepper-input:disabled {
  opacity: 0.56;
  cursor: not-allowed;
}

.inline-feedback {
  margin: -2px 10px 2px;
  font-size: 12px;
  line-height: 1.45;
  font-variant-numeric: tabular-nums;
  overflow-wrap: break-word;
  color: var(--text-muted);
}

.inline-feedback:empty {
  display: none;
}

.inline-feedback.is-error {
  color: var(--error-text);
}

.inline-feedback.is-success {
  color: var(--lumno-color-success-text);
}

/* Quick Active Model Summary Strip */
.model-summary-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 10px;
  border-radius: var(--lumno-radius-xl);
  background: var(--surface-inner);
  border: 1px solid var(--control-border);
}

.model-summary-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.model-summary-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Buttons */
.btn {
  position: relative;
  appearance: none;
  border-radius: var(--lumno-radius-pill);
  min-height: 32px;
  padding: 0 14px;
  font: 500 12.5px/1 var(--lumno-font-sans);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition:
    transform var(--lumno-duration-2xs) ease,
    filter var(--lumno-duration-2xs) ease,
    background var(--lumno-duration-sm) ease,
    border-color var(--lumno-duration-sm) ease,
    color var(--lumno-duration-sm) ease,
    opacity var(--lumno-duration-sm) ease;
}

.btn:active:not(:disabled) {
  transform: translateY(1px) scale(0.98);
  filter: brightness(0.95);
}

.btn:disabled {
  opacity: 0.52;
  cursor: not-allowed;
}

.btn:focus-visible,
.icon-btn:focus-visible,
.tab-btn:focus-visible,
.seg-btn:focus-visible,
.info-btn:focus-visible,
.preset-pill:focus-visible,
.add-dashed-btn:focus-visible,
.picker-toggle-btn:focus-visible,
.picker-option:focus-visible,
.model-select-area:focus-visible {
  outline: 2px solid var(--lumno-color-focus-ring);
  outline-offset: 2px;
}

.btn-primary {
  background: var(--primary-bg);
  border: 1px solid var(--primary-border);
  color: #f8fafc;
  box-shadow: var(--primary-shadow);
}

.btn-primary::before {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  box-shadow: var(--primary-sheen);
  pointer-events: none;
}

.btn-primary:hover:not(:disabled) {
  background: var(--primary-hover-bg);
}

.btn-primary:active:not(:disabled)::before {
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.40);
}

.btn-secondary {
  background: var(--secondary-bg);
  border: 1px solid var(--secondary-border);
  color: var(--secondary-text);
  box-shadow: var(--secondary-shadow);
}

.btn-secondary:hover:not(:disabled) {
  background: var(--secondary-hover);
}

.btn-ghost {
  min-height: 28px;
  padding: 4px 10px;
  border: 0;
  background: transparent;
  color: var(--ghost-text);
}

.btn-ghost:hover:not(:disabled) {
  background: var(--ghost-hover-bg);
  color: var(--ghost-hover-text);
}

.btn-sm {
  min-height: 28px;
  padding: 0 11px;
  font-size: 12px;
}

/* 240ms delayed busy spinner */
.btn[aria-busy="true"] {
  cursor: progress;
}

.btn .btn-text {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: opacity 0s linear var(--lumno-duration-2xl);
}

.btn[aria-busy="true"] .btn-text {
  opacity: 0;
}

.btn .btn-spinner {
  position: absolute;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 1.6px solid currentColor;
  border-right-color: transparent;
  opacity: 0;
  pointer-events: none;
}

.btn[aria-busy="true"] .btn-spinner {
  opacity: 1;
  transition: opacity 0s linear var(--lumno-duration-2xl);
  animation: xat-spin 900ms linear infinite;
}

@keyframes xat-spin {
  to {
    transform: rotate(360deg);
  }
}

.icon-btn {
  appearance: none;
  border: 0;
  background: transparent;
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: var(--lumno-radius-md);
  color: var(--ghost-text);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition:
    background-color var(--lumno-duration-sm) ease,
    color var(--lumno-duration-sm) ease;
}

.icon-btn:hover:not(:disabled) {
  background: var(--ghost-hover-bg);
  color: var(--ghost-hover-text);
}

.icon-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.icon-btn svg {
  display: block;
  pointer-events: none;
}

/* Custom Select (Offline languages & Reasoning control) */
select.offline-select,
select.offline-select::picker(select),
select.lumno-select,
select.lumno-select::picker(select) {
  appearance: base-select;
}

select.offline-select,
select.lumno-select {
  min-height: 34px;
  padding: 6px 10px;
  border-radius: var(--lumno-radius-md);
  background: var(--control-bg);
  border: 1px solid var(--control-border);
  color: var(--text);
  font: 400 13px/18px var(--lumno-font-sans);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  outline: none;
  transition:
    border-color var(--lumno-duration-sm) ease,
    background-color var(--lumno-duration-sm) ease,
    box-shadow var(--lumno-duration-md) ease;
}

select.offline-select:hover:not(:disabled),
select.lumno-select:hover:not(:disabled),
select.offline-select:focus-visible,
select.lumno-select:focus-visible {
  border-color: var(--lumno-color-focus-ring);
  background: var(--control-focus-bg);
  outline: none;
}

select.offline-select:open,
select.lumno-select:open {
  background: var(--control-open-bg);
  box-shadow: 0 0 0 2px var(--control-open-ring);
}

select.offline-select:disabled,
select.lumno-select:disabled {
  opacity: 0.56;
  cursor: not-allowed;
}

select.offline-select::picker-icon,
select.lumno-select::picker-icon {
  color: var(--text-muted);
  margin-inline-start: auto;
  transition:
    transform var(--lumno-duration-md) var(--lumno-ease-out),
    color var(--lumno-duration-sm) ease;
}

select.offline-select:open::picker-icon,
select.lumno-select:open::picker-icon {
  color: var(--text);
  transform: rotate(180deg);
}

select.offline-select::picker(select),
select.lumno-select::picker(select) {
  box-sizing: border-box;
  margin-block: 6px;
  padding: 5px;
  border-radius: var(--lumno-radius-menu);
  background: var(--menu-bg);
  border: 1px solid var(--menu-border);
  box-shadow: var(--menu-shadow);
  color: var(--text);
  min-width: anchor-size(width);
  opacity: 0;
  transform: translateY(-6px) scale(0.96, 0.86);
  transform-origin: top center;
  transition:
    opacity 170ms ease,
    transform 360ms var(--lumno-ease-menu),
    overlay 170ms allow-discrete,
    display 170ms allow-discrete;
}

select.offline-select:open::picker(select),
select.lumno-select:open::picker(select) {
  opacity: 1;
  transform: translateY(0) scale(1, 1);
}

@starting-style {
  select.offline-select:open::picker(select),
  select.lumno-select:open::picker(select) {
    opacity: 0;
    transform: translateY(-6px) scale(0.96, 0.86);
  }
}

select.offline-select option,
select.lumno-select option {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: var(--lumno-radius-lg);
  font-size: 13px;
  line-height: 18px;
  color: var(--text);
  background: transparent;
  cursor: pointer;
  transition:
    background-color 140ms ease,
    color 140ms ease;
}

select.offline-select option + option,
select.lumno-select option + option {
  margin-top: 2px;
}

select.offline-select option::checkmark {
  display: none;
}

select.lumno-select option::checkmark {
  display: none;
}

select.offline-select option:hover:not(:checked),
select.lumno-select option:hover:not(:checked) {
  background: var(--menu-hover);
}

select.offline-select option:checked,
select.lumno-select option:checked {
  background: var(--selected-bg);
  color: var(--selected-text);
  font-weight: 500;
}

.offline-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 4px;
}

.offline-controls .offline-select {
  flex: 1;
  min-width: 0;
}

/* Status Badges */
.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--lumno-radius-pill);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  border: 1px solid var(--badge-neutral-border);
  background: var(--badge-neutral-bg);
  color: var(--badge-neutral-text);
  transition:
    background-color var(--lumno-duration-sm) ease,
    border-color var(--lumno-duration-sm) ease,
    color var(--lumno-duration-sm) ease;
}

.status-badge::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.7;
}

.status-badge[data-state="available"] {
  background: var(--badge-ready-bg);
  border-color: var(--badge-ready-border);
  color: var(--badge-ready-text);
}

.status-badge[data-state="available"]::before {
  background: var(--badge-ready-dot);
  opacity: 1;
}

.status-badge[data-state="downloading"] {
  background: var(--badge-info-bg);
  border-color: var(--badge-info-border);
  color: var(--badge-info-text);
}

.status-badge[data-state="error"],
.status-badge[data-state="unavailable"] {
  background: var(--error-bg);
  border-color: var(--error-badge-border);
  color: var(--error-text);
}

/* Progress Bar */
.progress-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 4px 2px;
}

.progress-wrap[hidden] {
  display: none;
}

.progress-track {
  position: relative;
  flex: 1;
  height: 5px;
  border-radius: var(--lumno-radius-pill);
  background: var(--fill-subtle);
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  width: var(--progress, 0%);
  border-radius: inherit;
  background: var(--switch-accent);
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
  min-width: 3.5ch;
  text-align: right;
  font-size: 12px;
  color: var(--text-muted);
}

/* 3-State Theme Segmented Control */
.seg-control {
  position: relative;
  display: inline-grid;
  grid-template-columns: repeat(3, 1fr);
  padding: 2px;
  border-radius: 9px;
  background: var(--control-bg);
  border: 1px solid var(--control-border);
  flex-shrink: 0;
}

.seg-slider {
  position: absolute;
  top: 2px;
  left: 2px;
  height: calc(100% - 4px);
  width: calc((100% - 4px) / 3);
  border-radius: 7px;
  background: var(--seg-slider-bg);
  box-shadow: var(--seg-slider-shadow);
  pointer-events: none;
  transition: transform var(--lumno-slide), width var(--lumno-slide);
}

.seg-btn {
  position: relative;
  z-index: 1;
  appearance: none;
  border: 0;
  background: transparent;
  height: 26px;
  padding: 0 11px;
  border-radius: 7px;
  font: 500 12px/1 var(--lumno-font-sans);
  color: var(--text-muted);
  cursor: pointer;
  white-space: nowrap;
  transition: color var(--lumno-duration-sm) ease;
}

.seg-btn[aria-pressed="true"] {
  color: var(--text);
}

/* Models List & Inline Accordion */
.openai-section {
  gap: 8px;
}

.models-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 6px;
}

.models-list:empty {
  display: none;
}

.model-item {
  position: relative;
  border-radius: 13px;
  background: var(--surface-inner);
  border: 1px solid var(--control-border);
  transition:
    border-color var(--lumno-duration-sm) ease,
    background-color var(--lumno-duration-sm) ease;
}

.model-item[data-active="true"] {
  border-color: var(--model-active-border);
  background: var(--surface-elevated);
}

.model-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 12px;
}

.model-select-area {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
  flex: 1;
  border-radius: var(--lumno-radius-md);
  cursor: pointer;
}

.radio-dot {
  margin-top: 2px;
  width: 17px;
  height: 17px;
  border-radius: 50%;
  border: 1.5px solid var(--radio-border);
  background: var(--surface);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition:
    border-color var(--lumno-duration-sm) ease,
    background-color var(--lumno-duration-sm) ease;
}

.model-item[data-active="true"] .radio-dot {
  border-color: var(--selected-bg);
  background: var(--selected-bg);
}

.radio-dot::after {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--selected-text);
  transform: scale(0);
  transition: transform 140ms var(--lumno-ease-out);
}

.model-item[data-active="true"] .radio-dot::after {
  transform: scale(1);
}

.model-info {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.model-head-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.model-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  overflow-wrap: anywhere;
}

.active-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: var(--lumno-radius-pill);
  font-size: 10.5px;
  font-weight: 600;
  background: var(--selected-bg);
  color: var(--selected-text);
  white-space: nowrap;
}

.param-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: var(--lumno-radius-sm);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  background: var(--badge-info-bg);
  border: 1px solid var(--badge-info-border);
  color: var(--badge-info-text);
}

.param-chip[data-mode="default"] {
  background: var(--badge-neutral-bg);
  border-color: var(--badge-neutral-border);
  color: var(--badge-neutral-text);
}

.model-sub-line {
  font-family: var(--lumno-font-mono);
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.model-actions {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

/* Inline Popconfirm (NO solid red delete button; last row flips upward) */
.popconfirm {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 30;
  min-width: 196px;
  max-width: 260px;
  padding: 11px 12px;
  border-radius: var(--lumno-radius-xl);
  background: var(--paper-float-bg);
  border: 1px solid var(--paper-float-border);
  box-shadow: var(--paper-float-shadow);
  transform-origin: top right;
  animation: xat-pop-in 180ms var(--lumno-ease-out);
}

.model-item:last-child .popconfirm {
  top: auto;
  bottom: calc(100% + 6px);
  transform-origin: bottom right;
  animation-name: xat-pop-in-up;
}

.popconfirm[hidden] {
  display: none;
}

@keyframes xat-pop-in {
  from {
    opacity: 0;
    transform: translateY(-6px) scale(0.97);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes xat-pop-in-up {
  from {
    opacity: 0;
    transform: translateY(6px) scale(0.97);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

.popconfirm-msg {
  margin: 0 0 10px;
  font-size: 12.5px;
  color: var(--text);
  overflow-wrap: anywhere;
}

.popconfirm-btns {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}

/* Inline Editor Card */
.editor-card {
  margin: 0 10px 10px;
  padding: 13px;
  border-radius: 11px;
  background: var(--surface);
  border: 1px solid var(--surface-border);
  box-shadow: var(--panel-shadow);
  display: flex;
  flex-direction: column;
  gap: 10px;
  animation: xat-accordion-open var(--lumno-accordion-open);
}

.editor-card.is-new {
  margin: 8px 0 0;
}

@keyframes xat-accordion-open {
  from {
    opacity: 0;
    transform: translateY(-4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.preset-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.preset-label {
  font-size: 11.5px;
  color: var(--text-muted);
}

.preset-pill {
  appearance: none;
  border: 1px solid var(--control-border);
  background: var(--control-bg);
  color: var(--text);
  border-radius: var(--lumno-radius-pill);
  padding: 3px 9px;
  font: 500 11.5px/1.3 var(--lumno-font-sans);
  cursor: pointer;
  transition:
    border-color var(--lumno-duration-sm) ease,
    background-color var(--lumno-duration-sm) ease;
}

.preset-pill:hover:not(:disabled) {
  border-color: var(--lumno-color-focus-ring);
  background: var(--control-focus-bg);
}

.preset-pill:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.field-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.field.full {
  grid-column: 1 / -1;
}

.field-label-row {
  display: flex;
  align-items: center;
  gap: 5px;
}

.field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-muted);
}

/* Text Input */
.text-input {
  width: 100%;
  min-width: 0;
  min-height: 34px;
  padding: 6px 10px;
  border-radius: var(--lumno-radius-md);
  background: var(--control-bg);
  border: 1px solid var(--control-border);
  color: var(--text);
  font: 400 13px/18px var(--lumno-font-sans);
  outline: none;
  transition:
    border-color var(--lumno-duration-sm) ease,
    background-color var(--lumno-duration-sm) ease;
}

.text-input.is-mono {
  font-family: var(--lumno-font-mono);
  font-size: 12px;
}

.text-input::placeholder {
  color: var(--text-faint);
}

.text-input:hover:not(:disabled),
.text-input:focus:not(:disabled) {
  border-color: var(--lumno-color-focus-ring);
  background: var(--control-focus-bg);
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
  background: var(--error-bg);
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

.secret-wrap {
  display: flex;
  align-items: center;
  border-radius: var(--lumno-radius-md);
  background: var(--control-bg);
  border: 1px solid var(--control-border);
  padding-right: 4px;
  transition:
    border-color var(--lumno-duration-sm) ease,
    background-color var(--lumno-duration-sm) ease;
}

.secret-wrap:hover,
.secret-wrap:focus-within {
  border-color: var(--lumno-color-focus-ring);
  background: var(--control-focus-bg);
}

.secret-wrap[data-invalid="true"],
.secret-wrap[data-invalid="true"]:hover,
.secret-wrap[data-invalid="true"]:focus-within {
  border-color: var(--lumno-color-error);
  background: var(--error-bg);
}

.secret-wrap .text-input,
.secret-wrap .text-input:hover:not(:disabled),
.secret-wrap .text-input:focus:not(:disabled),
.secret-wrap .text-input.is-invalid,
.secret-wrap .text-input[aria-invalid="true"] {
  border: 0;
  background: transparent;
}

.model-input-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.model-input-row .text-input {
  flex: 1;
  min-width: 0;
}

/* Model Picker Panel (16px - 1px - 5px = 10px concentric) */
.model-picker-panel {
  margin-top: 6px;
  padding: 5px;
  border-radius: var(--lumno-radius-menu);
  background: var(--menu-bg);
  border: 1px solid var(--menu-border);
  box-shadow: var(--menu-shadow);
  display: flex;
  flex-direction: column;
  gap: 5px;
  animation: xat-pop-in 180ms var(--lumno-ease-out);
}

.model-picker-panel[hidden] {
  display: none;
}

.picker-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 2px 4px;
  border-bottom: 0.5px solid var(--divider);
}

.picker-search {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 4px 8px;
  border-radius: var(--lumno-radius-md);
  background: var(--control-bg);
  border: 1px solid var(--control-border);
  color: var(--text);
  font: 400 12px/1 var(--lumno-font-sans);
  outline: none;
}

.picker-search:focus {
  border-color: var(--lumno-color-focus-ring);
  background: var(--control-focus-bg);
}

.picker-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 5px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.picker-truncated-hint {
  margin: 0;
  padding: 2px 5px;
  font-size: 11px;
  line-height: 1.35;
  color: var(--text-muted);
}

.picker-truncated-hint[hidden] {
  display: none;
}

.picker-toggle-btn {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 2px 6px;
  border-radius: var(--lumno-radius-sm);
  font: 500 11.5px/1.2 var(--lumno-font-sans);
  color: var(--accent-brand);
  cursor: pointer;
}

.picker-toggle-btn:hover {
  background: var(--ghost-hover-bg);
}

.picker-toggle-btn[hidden] {
  display: none;
}

.picker-list {
  max-height: 176px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.picker-option {
  appearance: none;
  border: 0;
  background: transparent;
  width: 100%;
  padding: 7px 10px;
  border-radius: var(--lumno-radius-lg);
  color: var(--text);
  font: 400 12px/18px var(--lumno-font-mono);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  text-align: left;
  cursor: pointer;
  transition:
    background-color var(--lumno-duration-2xs) ease,
    color var(--lumno-duration-2xs) ease;
}

.picker-option:hover {
  background: var(--menu-hover);
}

.picker-option-id,
.picker-option > span:first-child {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.picker-option[aria-selected="true"] {
  background: var(--selected-bg);
  color: var(--selected-text);
  font-weight: 500;
}

.picker-tag {
  font-family: var(--lumno-font-sans);
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: var(--lumno-radius-pill);
  background: var(--badge-neutral-bg);
  color: var(--badge-neutral-text);
  flex-shrink: 0;
}

.picker-option[aria-selected="true"] .picker-tag {
  background: var(--picker-selected-tag-bg);
  color: inherit;
}

.picker-empty {
  padding: 12px 8px;
  text-align: center;
  font-size: 12px;
  color: var(--text-muted);
}

.field .lumno-select {
  width: 100%;
}

/* Info button + right-aligned arrowless paper Tooltip (prevents right-edge clipping) */
.info-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.info-btn {
  appearance: none;
  border: 0;
  background: transparent;
  width: 20px;
  height: 20px;
  padding: 0;
  border-radius: 50%;
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: help;
  transition:
    background-color var(--lumno-duration-sm) ease,
    color var(--lumno-duration-sm) ease;
}

.info-btn:hover,
.info-btn:focus-visible {
  background: var(--badge-info-bg);
  color: var(--accent-brand);
}

.paper-tooltip {
  position: absolute;
  bottom: calc(100% + 8px);
  right: 0;
  left: auto;
  transform: translateY(4px);
  width: 236px;
  max-width: calc(100vw - 64px);
  padding: 8px 11px;
  border-radius: var(--lumno-radius-lg);
  background: var(--paper-float-bg);
  border: 1px solid var(--paper-float-border);
  box-shadow: var(--paper-float-shadow);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.4;
  color: var(--text-muted);
  opacity: 0;
  pointer-events: none;
  z-index: 40;
  transition:
    opacity var(--lumno-duration-2xs) ease,
    transform var(--lumno-duration-2xs) ease;
}

.info-wrap:hover .paper-tooltip,
.info-wrap:focus-within .paper-tooltip {
  opacity: 1;
  transform: translateY(0);
}

.editor-feedback {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  overflow-wrap: break-word;
  color: var(--text-muted);
}

.editor-feedback:empty {
  display: none;
}

.editor-feedback.is-error {
  color: var(--error-text);
}

.editor-feedback.is-success {
  color: var(--lumno-color-success-text);
}

.editor-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 2px;
}

.editor-actions-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

/* Dashed Add Model Button */
.add-dashed-btn {
  appearance: none;
  margin-top: 4px;
  width: 100%;
  min-height: 50px;
  border-radius: var(--lumno-radius-2xl);
  border: 1px dashed var(--dashed-border);
  background: transparent;
  color: var(--text-muted);
  font: 500 13px/1 var(--lumno-font-sans);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  cursor: pointer;
  transition:
    background-color var(--lumno-duration-sm) ease,
    border-color var(--lumno-duration-sm) ease,
    color var(--lumno-duration-sm) ease;
}

.add-dashed-btn[hidden] {
  display: none;
}

.add-dashed-btn:hover:not(:disabled) {
  background: var(--dashed-hover-bg);
  border-color: var(--lumno-color-focus-ring);
  color: var(--text);
}

.add-dashed-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* Empty State (160x120 hatched miniature) */
.empty-state {
  padding: 18px 12px 12px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
}

.empty-state[hidden] {
  display: none;
}

.empty-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}

.empty-desc {
  margin: -4px 0 4px;
  font-size: 12px;
  color: var(--text-muted);
}

/* Footer Strip */
.ext-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 6px 0;
  font-size: 11.5px;
  color: var(--text-faint);
}

/* Top-Centered Pill Toast (ONLY error state uses #991b1b) */
.toast {
  position: fixed;
  top: 16px;
  left: 50%;
  transform: translateX(-50%) translateY(-10px);
  z-index: 90;
  max-width: min(460px, calc(100vw - 32px));
  padding: 9px 16px;
  border-radius: var(--lumno-radius-pill);
  background: var(--paper-float-bg);
  border: 1px solid var(--paper-float-border);
  box-shadow: var(--paper-float-shadow);
  color: var(--text);
  font: 500 12px/18px var(--lumno-font-sans);
  text-align: center;
  opacity: 0;
  pointer-events: none;
  transition:
    opacity var(--lumno-duration-lg) ease,
    transform var(--lumno-duration-lg) var(--lumno-ease-out);
}

.toast.is-visible {
  opacity: 1;
  transform: translateX(-50%) translateY(0);
}

.toast.is-error {
  background: #991b1b;
  border-color: rgba(255, 255, 255, 0.16);
  color: #ffffff;
}

@supports (corner-shape: superellipse(1.25)) {
  .xat-modal-dialog,
  .ext-shell,
  .brand-mark,
  .close-btn,
  .tabs-frame,
  .tabs-slider,
  .tab-btn,
  .main-panel,
  .setting-row,
  .stepper,
  .stepper-btn,
  .model-summary-strip,
  .icon-btn,
  select.offline-select,
  select.offline-select::picker(select),
  select.offline-select option,
  select.lumno-select,
  select.lumno-select::picker(select),
  select.lumno-select option,
  .seg-control,
  .seg-slider,
  .model-item,
  .param-chip,
  .popconfirm,
  .editor-card,
  .text-input,
  .secret-wrap,
  .model-picker-panel,
  .picker-search,
  .picker-option,
  .paper-tooltip,
  .add-dashed-btn {
    corner-shape: superellipse(1.25);
  }

  .version-pill,
  .live-pill,
  .live-dot,
  .tab-count,
  .switch-track,
  .switch-knob,
  .btn,
  .btn-spinner,
  .status-badge,
  .status-badge::before,
  .progress-track,
  .progress-fill,
  .radio-dot,
  .radio-dot::after,
  .active-pill,
  .preset-pill,
  .picker-tag,
  .info-btn,
  .toast {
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

  .btn[aria-busy="true"] .btn-text {
    opacity: 1 !important;
  }

  .btn[aria-busy="true"] .btn-spinner {
    display: none !important;
  }
}
`;
