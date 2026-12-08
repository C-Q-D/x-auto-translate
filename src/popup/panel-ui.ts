import { createChromeOfflineAdapter } from '../content/chrome-offline-adapter.ts';
import type { ChromeOfflineAdapter } from '../content/chrome-offline-adapter.ts';
import type { ExtensionMessage, ExtensionResponse } from '../shared/messages.ts';
import { getDefaultTranslatorCtor, PRESET_OFFLINE_LANGUAGES } from '../shared/offline-languages.ts';
import type { OfflinePackController, OfflinePackSnapshot, OfflinePackState } from '../shared/offline-languages.ts';
import type { OpenAIModelsStore } from '../shared/openai-config.ts';
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_ENABLED,
  DEFAULT_PANEL_THEME,
  STORAGE_KEYS,
  parseBatchSize,
  parsePanelTheme,
  readBatchSize,
  readEnabled,
  readPanelTheme,
  writeBatchSize,
  writeEnabled,
  writePanelTheme,
} from '../shared/storage.ts';
import type { PanelTheme } from '../shared/storage.ts';
import {
  bindOpenAISection,
  buildOpenAISectionElement,
  getReasoningOption,
} from './openai-section.ts';
import type { RequestHostPermissionFn, WriteOpenAIModelsStoreFn } from './openai-section.ts';

export type SendMessageFn = (message: ExtensionMessage) => Promise<ExtensionResponse | null | undefined>;
export type SettingsPanelMode = 'modal' | 'window';
export type SettingsPanelTab = 'general' | 'models';
export type PanelStorageChangeListener = (
  changes: Record<string, { newValue?: unknown }>,
  areaName: string,
) => void;

export interface MediaQueryListLike {
  readonly matches: boolean;
  addEventListener?: (type: 'change', listener: () => void) => void;
  removeEventListener?: (type: 'change', listener: () => void) => void;
}

export interface PanelWindowLike {
  getComputedStyle?: (element: Element) => { readonly paddingLeft?: string; readonly backgroundColor?: string };
  matchMedia?: (query: string) => MediaQueryListLike;
  addEventListener?: (type: string, listener: EventListener) => void;
  removeEventListener?: (type: string, listener: EventListener) => void;
}

type BatchErrorKind = 'empty' | 'overflow' | 'invalid';
type LoadResult<T> = { ok: true; value: T } | { ok: false; fallback: T };

export interface SettingsPanelBuildOptions {
  mode: SettingsPanelMode;
  onClose?: () => void;
}

export interface SettingsPanelDeps {
  mode?: SettingsPanelMode;
  win?: PanelWindowLike | null;
  sendMessage?: SendMessageFn;
  readEnabledFn?: () => Promise<boolean>;
  writeEnabledFn?: (enabled: boolean) => Promise<void>;
  readBatchSizeFn?: () => Promise<number>;
  writeBatchSizeFn?: (batchSize: number) => Promise<void>;
  readPanelThemeFn?: () => Promise<PanelTheme>;
  writePanelThemeFn?: (theme: PanelTheme) => Promise<void>;
  resolveSystemTheme?: () => 'light' | 'dark';
  onThemeChange?: (theme: PanelTheme, resolved: 'light' | 'dark') => void;
  readOpenAIModelsStoreFn?: () => Promise<OpenAIModelsStore>;
  writeOpenAIModelsStoreFn?: WriteOpenAIModelsStoreFn;
  requestHostPermissionFn?: RequestHostPermissionFn;
  generateProfileId?: () => string;
  offlinePacks?: OfflinePackController | null;
  addStorageChangeListener?: (listener: PanelStorageChangeListener) => void;
  removeStorageChangeListener?: (listener: PanelStorageChangeListener) => void;
  scheduleFrame?: (callback: () => void) => void;
}

export interface RefreshSettingsPanelOptions {
  preserveDraft?: boolean;
  preserveOfflineError?: boolean;
}

export interface SettingsPanelHandle {
  refresh(options?: RefreshSettingsPanelOptions): Promise<void>;
  onPanelHide(): Promise<void>;
  dispose(): void;
}

interface PanelElements {
  extShell: HTMLElement | null;
  livePill: HTMLElement;
  livePillText: HTMLElement;
  tabsFrame: HTMLElement;
  tabsSlider: HTMLElement;
  tabGeneral: HTMLButtonElement;
  tabModels: HTMLButtonElement;
  modelsCountBadge: HTMLElement;
  mainPanel: HTMLElement;
  panelGeneral: HTMLElement;
  panelModels: HTMLElement;
  toggle: HTMLInputElement;
  status: HTMLElement;
  switchTrack: HTMLElement | null;
  batchStepper: HTMLElement;
  batchDecBtn: HTMLButtonElement;
  batchIncBtn: HTMLButtonElement;
  batchInput: HTMLInputElement;
  batchFeedback: HTMLElement;
  summaryModelName: HTMLElement;
  summaryModelParam: HTMLElement;
  gotoModelsBtn: HTMLButtonElement;
  offlineSelect: HTMLSelectElement;
  offlineStatus: HTMLElement;
  offlineDownloadBtn: HTMLButtonElement;
  offlineProgressWrap: HTMLElement;
  offlineProgressTrack: HTMLElement;
  offlineProgressText: HTMLElement;
  offlineFeedback: HTMLElement;
  themeDesc: HTMLElement;
  themeSeg: HTMLElement;
  themeSegSlider: HTMLElement;
  themeButtons: HTMLButtonElement[];
  toast: HTMLElement | null;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const DEFAULT_OFFLINE_FEEDBACK = '列表外语种可在推文旁点「重试」下载';
const BATCH_STEP = 5;
const TOAST_DURATION_MS = 2400;

export function setSelectValue(select: HTMLSelectElement, value: string): void {
  let matched: HTMLOptionElement | null = null;
  for (const option of Array.from(select.options)) {
    if (option.value === value && matched === null) {
      matched = option;
    } else if (option.selected) {
      option.selected = false;
    }
  }
  if (matched) {
    matched.selected = true;
  }
}

export function getSelectValue(
  select: HTMLSelectElement,
  fallback: string = PRESET_OFFLINE_LANGUAGES[0].code,
): string {
  const selected = Array.from(select.options).find((option) => option.selected && option.value.length > 0);
  if (selected) {
    return selected.value;
  }
  const current = select.value;
  if (typeof current === 'string' && current.length > 0) {
    return current;
  }
  return select.options[0]?.value ?? fallback;
}

function formatOfflineLanguageLabel(code: string, label: string): string {
  return `${label} (${code}) → 简中`;
}

function syncOfflineLanguageOptions(select: HTMLSelectElement): void {
  const existing = Array.from(select.options);
  const inSync =
    existing.length === PRESET_OFFLINE_LANGUAGES.length &&
    PRESET_OFFLINE_LANGUAGES.every((language, index) => {
      const option = existing[index];
      return (
        option !== undefined &&
        option.value === language.code &&
        option.textContent === formatOfflineLanguageLabel(language.code, language.label)
      );
    });
  if (inSync) {
    return;
  }

  const currentValue = getSelectValue(select);
  const hasCurrent = PRESET_OFFLINE_LANGUAGES.some((language) => language.code === currentValue);
  const nextValue = hasCurrent ? currentValue : PRESET_OFFLINE_LANGUAGES[0].code;

  const doc = select.ownerDocument;
  while (select.firstChild) {
    select.firstChild.remove();
  }
  for (const language of PRESET_OFFLINE_LANGUAGES) {
    const option = doc.createElement('option');
    option.value = language.code;
    option.textContent = formatOfflineLanguageLabel(language.code, language.label);
    select.append(option);
  }
  setSelectValue(select, nextValue);
}

function createIconSvg(
  doc: Document,
  options: {
    viewBox?: string;
    size: number;
    strokeWidth?: string;
    paths?: ReadonlyArray<string>;
    circles?: ReadonlyArray<{ cx: string; cy: string; r: string; fill?: string }>;
  },
): SVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', options.viewBox ?? '0 0 16 16');
  svg.setAttribute('width', String(options.size));
  svg.setAttribute('height', String(options.size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', options.strokeWidth ?? '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  if (options.paths) {
    for (const d of options.paths) {
      const path = doc.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
  }
  if (options.circles) {
    for (const item of options.circles) {
      const circle = doc.createElementNS(SVG_NS, 'circle');
      circle.setAttribute('cx', item.cx);
      circle.setAttribute('cy', item.cy);
      circle.setAttribute('r', item.r);
      if (item.fill) {
        circle.setAttribute('fill', item.fill);
      }
      svg.append(circle);
    }
  }
  return svg;
}

export function buildSettingsPanelElement(doc: Document, options: SettingsPanelBuildOptions): HTMLElement {
  const shell = doc.createElement('section');
  shell.id = 'ext-shell';
  shell.className = 'ext-shell';
  shell.setAttribute('data-mode', options.mode);
  shell.setAttribute('aria-labelledby', 'xat-panel-title');

  const bgClip = doc.createElement('div');
  bgClip.className = 'shell-bg-clip';
  bgClip.setAttribute('aria-hidden', 'true');
  const grain = doc.createElement('div');
  grain.className = 'shell-grain';
  const glow = doc.createElement('div');
  glow.className = 'shell-glow';
  bgClip.append(grain, glow);

  const shellContent = doc.createElement('div');
  shellContent.className = 'shell-content';

  // Header
  const header = doc.createElement('header');
  header.className = 'ext-header';

  const brand = doc.createElement('div');
  brand.className = 'brand';

  const brandMark = doc.createElement('span');
  brandMark.className = 'brand-mark';
  brandMark.setAttribute('aria-hidden', 'true');
  brandMark.append(
    createIconSvg(doc, {
      viewBox: '0 0 20 20',
      size: 16,
      strokeWidth: '1.7',
      paths: [
        'M3.5 5.5h8.5M7.75 3.5v2M5 5.5c.6 3 2.5 5.4 5.5 6.8M10.5 5.5c-.9 2.7-2.8 5-5.8 6.5',
        'M11.2 16.5l2.6-6.8 2.7 6.8M12.1 14.3h3.5',
      ],
    }),
  );

  const brandMeta = doc.createElement('div');
  brandMeta.className = 'brand-meta';

  const title = doc.createElement('h1');
  title.id = 'xat-panel-title';
  title.className = 'brand-title';
  title.textContent = 'X Auto Translate';

  const versionPill = doc.createElement('span');
  versionPill.className = 'version-pill';
  versionPill.textContent = 'V2';
  brandMeta.append(title, versionPill);
  brand.append(brandMark, brandMeta);

  const headerRight = doc.createElement('div');
  headerRight.className = 'header-right';

  const livePill = doc.createElement('span');
  livePill.id = 'live-pill';
  livePill.className = 'live-pill';
  livePill.setAttribute('data-paused', 'false');
  livePill.setAttribute('aria-live', 'polite');
  const liveDot = doc.createElement('span');
  liveDot.className = 'live-dot';
  liveDot.setAttribute('aria-hidden', 'true');
  const livePillText = doc.createElement('span');
  livePillText.id = 'live-pill-text';
  livePillText.textContent = '读取中…';
  livePill.append(liveDot, livePillText);
  headerRight.append(livePill);

  if (options.mode === 'modal') {
    const closeBtn = doc.createElement('button');
    closeBtn.id = 'modal-close-btn';
    closeBtn.className = 'close-btn';
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭设置');
    closeBtn.setAttribute('title', '关闭');
    closeBtn.append(
      createIconSvg(doc, {
        size: 15,
        strokeWidth: '1.6',
        paths: ['M4 4l8 8M12 4l-8 8'],
      }),
    );
    if (options.onClose) {
      closeBtn.addEventListener('click', options.onClose);
    }
    headerRight.append(closeBtn);
  }

  header.append(brand, headerRight);

  // Dual Capsule Tab Bar
  const tabsFrame = doc.createElement('div');
  tabsFrame.id = 'tabs-frame';
  tabsFrame.className = 'tabs-frame';
  tabsFrame.setAttribute('role', 'tablist');
  tabsFrame.setAttribute('aria-label', '设置分组');

  const tabsSlider = doc.createElement('div');
  tabsSlider.id = 'tabs-slider';
  tabsSlider.className = 'tabs-slider no-anim';
  tabsSlider.setAttribute('aria-hidden', 'true');

  const tabGeneral = doc.createElement('button');
  tabGeneral.type = 'button';
  tabGeneral.id = 'tab-general';
  tabGeneral.className = 'tab-btn';
  tabGeneral.setAttribute('role', 'tab');
  tabGeneral.setAttribute('aria-selected', 'true');
  tabGeneral.setAttribute('aria-controls', 'panel-general');
  tabGeneral.setAttribute('tabindex', '0');
  const tabGeneralText = doc.createElement('span');
  tabGeneralText.textContent = '常规';
  tabGeneral.append(
    createIconSvg(doc, {
      size: 14,
      paths: ['M2.5 4.5h11M2.5 8h11M2.5 11.5h11'],
      circles: [
        { cx: '5.5', cy: '4.5', r: '1.4', fill: 'currentColor' },
        { cx: '10.5', cy: '8', r: '1.4', fill: 'currentColor' },
        { cx: '6.5', cy: '11.5', r: '1.4', fill: 'currentColor' },
      ],
    }),
    tabGeneralText,
  );

  const tabModels = doc.createElement('button');
  tabModels.type = 'button';
  tabModels.id = 'tab-models';
  tabModels.className = 'tab-btn';
  tabModels.setAttribute('role', 'tab');
  tabModels.setAttribute('aria-selected', 'false');
  tabModels.setAttribute('aria-controls', 'panel-models');
  tabModels.setAttribute('tabindex', '-1');
  const tabModelsText = doc.createElement('span');
  tabModelsText.textContent = '模型';
  const modelsCountBadge = doc.createElement('span');
  modelsCountBadge.id = 'models-count-badge';
  modelsCountBadge.className = 'tab-count lumno-num-tabular';
  modelsCountBadge.textContent = '0';
  tabModels.append(
    createIconSvg(doc, {
      size: 14,
      paths: [
        'M8 2l1.4 3.6L13 7l-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.4L8 2z',
        'M12.5 11.2l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z',
      ],
    }),
    tabModelsText,
    modelsCountBadge,
  );

  tabsFrame.append(tabsSlider, tabGeneral, tabModels);

  // Main Panel
  const mainPanel = doc.createElement('main');
  mainPanel.id = 'main-panel';
  mainPanel.className = 'main-panel';

  const panelsGrid = doc.createElement('div');
  panelsGrid.className = 'panels-grid';

  // Tab 1: General
  const panelGeneral = doc.createElement('div');
  panelGeneral.id = 'panel-general';
  panelGeneral.setAttribute('role', 'tabpanel');
  panelGeneral.setAttribute('aria-labelledby', 'tab-general');

  const generalInner = doc.createElement('div');
  generalInner.className = 'tab-panel-inner';

  // Section 1: Translation controls
  const controlBlock = doc.createElement('div');
  controlBlock.className = 'section-block';

  const controlHead = doc.createElement('div');
  controlHead.className = 'section-head';
  const controlTitle = doc.createElement('h2');
  controlTitle.className = 'section-title';
  const controlTitleText = doc.createElement('span');
  controlTitleText.textContent = '翻译控制';
  controlTitle.append(
    createIconSvg(doc, {
      size: 15,
      paths: [
        'M2.5 4h7M6 2.5V4M3.5 4c.5 2.4 2 4.3 4.4 5.4M8 4c-.7 2.2-2.2 4-4.6 5.2',
        'M9.5 13.5l2-5.2 2 5.2M10.2 11.8h2.6',
      ],
    }),
    controlTitleText,
  );
  controlHead.append(controlTitle);

  const toggleRow = doc.createElement('label');
  toggleRow.className = 'setting-row';
  toggleRow.setAttribute('for', 'master-toggle');

  const toggleMeta = doc.createElement('span');
  toggleMeta.className = 'row-meta';
  const toggleLabel = doc.createElement('span');
  toggleLabel.className = 'row-title';
  toggleLabel.textContent = '自动翻译总开关';
  const statusText = doc.createElement('span');
  statusText.id = 'status-text';
  statusText.className = 'row-desc';
  statusText.setAttribute('role', 'status');
  statusText.setAttribute('aria-live', 'polite');
  statusText.textContent = '读取中…';
  toggleMeta.append(toggleLabel, statusText);

  const switchWrap = doc.createElement('span');
  switchWrap.className = 'switch';
  const toggleInput = doc.createElement('input');
  toggleInput.id = 'master-toggle';
  toggleInput.className = 'switch-input';
  toggleInput.type = 'checkbox';
  toggleInput.setAttribute('type', 'checkbox');
  toggleInput.setAttribute('role', 'switch');
  const switchTrack = doc.createElement('span');
  switchTrack.className = 'switch-track';
  switchTrack.setAttribute('aria-hidden', 'true');
  const switchKnob = doc.createElement('span');
  switchKnob.className = 'switch-knob';
  switchTrack.append(switchKnob);
  switchWrap.append(toggleInput, switchTrack);
  toggleRow.append(toggleMeta, switchWrap);

  const batchRow = doc.createElement('div');
  batchRow.className = 'setting-row';
  const batchMeta = doc.createElement('div');
  batchMeta.className = 'row-meta';
  const batchLabel = doc.createElement('label');
  batchLabel.className = 'row-title';
  batchLabel.setAttribute('for', 'batch-size-input');
  batchLabel.textContent = '每批最大翻译条数';
  const batchDesc = doc.createElement('span');
  batchDesc.className = 'row-desc';
  batchDesc.textContent = '普通推文与折叠帖合并计数，默认 20';
  batchMeta.append(batchLabel, batchDesc);

  const batchStepper = doc.createElement('div');
  batchStepper.id = 'batch-stepper';
  batchStepper.className = 'stepper';
  batchStepper.setAttribute('data-invalid', 'false');

  const batchDecBtn = doc.createElement('button');
  batchDecBtn.id = 'batch-dec-btn';
  batchDecBtn.type = 'button';
  batchDecBtn.className = 'stepper-btn';
  batchDecBtn.setAttribute('aria-label', '减少每批条数');
  batchDecBtn.append(createIconSvg(doc, { size: 13, strokeWidth: '1.7', paths: ['M3.5 8h9'] }));

  const batchInput = doc.createElement('input');
  batchInput.id = 'batch-size-input';
  batchInput.className = 'stepper-input lumno-num-tabular';
  batchInput.type = 'text';
  batchInput.setAttribute('type', 'text');
  batchInput.setAttribute('inputmode', 'numeric');
  batchInput.setAttribute('autocomplete', 'off');
  batchInput.setAttribute('spellcheck', 'false');
  batchInput.setAttribute('aria-describedby', 'batch-size-feedback');
  batchInput.setAttribute('aria-invalid', 'false');

  const batchIncBtn = doc.createElement('button');
  batchIncBtn.id = 'batch-inc-btn';
  batchIncBtn.type = 'button';
  batchIncBtn.className = 'stepper-btn';
  batchIncBtn.setAttribute('aria-label', '增加每批条数');
  batchIncBtn.append(createIconSvg(doc, { size: 13, strokeWidth: '1.7', paths: ['M8 3.5v9M3.5 8h9'] }));

  batchStepper.append(batchDecBtn, batchInput, batchIncBtn);
  batchRow.append(batchMeta, batchStepper);

  const batchFeedback = doc.createElement('p');
  batchFeedback.id = 'batch-size-feedback';
  batchFeedback.className = 'inline-feedback';
  batchFeedback.setAttribute('aria-live', 'polite');
  batchFeedback.textContent = '读取中…';

  const summaryStrip = doc.createElement('div');
  summaryStrip.className = 'model-summary-strip';
  const summaryLeft = doc.createElement('div');
  summaryLeft.className = 'model-summary-left';
  const summaryLabel = doc.createElement('span');
  summaryLabel.className = 'row-desc';
  summaryLabel.textContent = '当前大模型';
  const summaryModelName = doc.createElement('span');
  summaryModelName.id = 'summary-model-name';
  summaryModelName.className = 'model-summary-name';
  summaryModelName.textContent = '未配置模型';
  const summaryModelParam = doc.createElement('span');
  summaryModelParam.id = 'summary-model-param';
  summaryModelParam.className = 'param-chip';
  summaryModelParam.setAttribute('data-mode', 'default');
  summaryModelParam.textContent = '仅免费层';
  summaryLeft.append(summaryLabel, summaryModelName, summaryModelParam);

  const gotoModelsBtn = doc.createElement('button');
  gotoModelsBtn.id = 'goto-models-btn';
  gotoModelsBtn.type = 'button';
  gotoModelsBtn.className = 'btn btn-ghost btn-sm';
  gotoModelsBtn.textContent = '去配置 →';
  summaryStrip.append(summaryLeft, gotoModelsBtn);

  controlBlock.append(controlHead, toggleRow, batchRow, batchFeedback, summaryStrip);

  const divider1 = doc.createElement('hr');
  divider1.className = 'section-divider';

  // Section 2: Offline language packs
  const offlineSection = doc.createElement('section');
  offlineSection.className = 'section-block offline-pack-section';
  offlineSection.setAttribute('aria-labelledby', 'offline-pack-title');

  const offlineHeader = doc.createElement('div');
  offlineHeader.className = 'section-head';
  const offlineTitle = doc.createElement('h2');
  offlineTitle.id = 'offline-pack-title';
  offlineTitle.className = 'section-title';
  const offlineTitleText = doc.createElement('span');
  offlineTitleText.textContent = '离线语言包';
  offlineTitle.append(
    createIconSvg(doc, {
      size: 15,
      paths: ['M8 2.5v7.5M5.2 7.5L8 10.3l2.8-2.8', 'M3 12.2v.8a1 1 0 001 1h8a1 1 0 001-1v-.8'],
    }),
    offlineTitleText,
  );
  const offlineStatus = doc.createElement('span');
  offlineStatus.id = 'offline-pack-status';
  offlineStatus.className = 'status-badge';
  offlineStatus.setAttribute('data-state', 'checking');
  offlineStatus.setAttribute('role', 'status');
  offlineStatus.setAttribute('aria-live', 'polite');
  offlineStatus.textContent = '检测中…';
  offlineHeader.append(offlineTitle, offlineStatus);

  const offlineControls = doc.createElement('div');
  offlineControls.className = 'offline-controls';
  const selectLabel = doc.createElement('label');
  selectLabel.className = 'sr-only';
  selectLabel.setAttribute('for', 'offline-lang-select');
  selectLabel.textContent = '选择离线语言包';

  const offlineSelect = doc.createElement('select');
  offlineSelect.id = 'offline-lang-select';
  offlineSelect.setAttribute('name', 'offline-language');
  offlineSelect.className = 'offline-select lumno-select';
  PRESET_OFFLINE_LANGUAGES.forEach((language, index) => {
    const option = doc.createElement('option');
    option.value = language.code;
    option.textContent = formatOfflineLanguageLabel(language.code, language.label);
    if (index === 0) {
      option.selected = true;
      option.setAttribute('selected', '');
    }
    offlineSelect.append(option);
  });

  const downloadBtn = doc.createElement('button');
  downloadBtn.id = 'offline-download-btn';
  downloadBtn.type = 'button';
  downloadBtn.className = 'btn btn-primary';
  downloadBtn.disabled = true;
  const downloadBtnText = doc.createElement('span');
  downloadBtnText.className = 'btn-text';
  downloadBtnText.textContent = '检测中';
  const downloadBtnSpinner = doc.createElement('span');
  downloadBtnSpinner.className = 'btn-spinner';
  downloadBtnSpinner.setAttribute('aria-hidden', 'true');
  downloadBtn.append(downloadBtnText, downloadBtnSpinner);
  offlineControls.append(selectLabel, offlineSelect, downloadBtn);

  const progressWrap = doc.createElement('div');
  progressWrap.id = 'offline-pack-progress-wrap';
  progressWrap.className = 'progress-wrap';
  progressWrap.hidden = true;
  progressWrap.setAttribute('hidden', '');

  const progressTrack = doc.createElement('div');
  progressTrack.id = 'offline-pack-progress';
  progressTrack.className = 'progress-track';
  progressTrack.setAttribute('role', 'progressbar');
  progressTrack.setAttribute('aria-valuemin', '0');
  progressTrack.setAttribute('aria-valuemax', '100');
  progressTrack.setAttribute('aria-label', '离线语言包下载进度');
  const progressFill = doc.createElement('div');
  progressFill.className = 'progress-fill';
  progressTrack.append(progressFill);

  const progressText = doc.createElement('span');
  progressText.id = 'offline-pack-progress-text';
  progressText.className = 'progress-text lumno-num-tabular';
  progressWrap.append(progressTrack, progressText);

  const offlineFeedback = doc.createElement('p');
  offlineFeedback.id = 'offline-pack-feedback';
  offlineFeedback.className = 'inline-feedback';
  offlineFeedback.setAttribute('aria-live', 'polite');
  offlineFeedback.textContent = DEFAULT_OFFLINE_FEEDBACK;

  offlineSection.append(offlineHeader, offlineControls, progressWrap, offlineFeedback);

  const divider2 = doc.createElement('hr');
  divider2.className = 'section-divider';

  // Section 3: Appearance (3-state theme segmented control)
  const appearanceSection = doc.createElement('section');
  appearanceSection.className = 'section-block';
  appearanceSection.setAttribute('aria-labelledby', 'appearance-title');

  const appearanceHead = doc.createElement('div');
  appearanceHead.className = 'section-head';
  const appearanceTitle = doc.createElement('h2');
  appearanceTitle.id = 'appearance-title';
  appearanceTitle.className = 'section-title';
  const appearanceTitleText = doc.createElement('span');
  appearanceTitleText.textContent = '外观';
  appearanceTitle.append(
    createIconSvg(doc, {
      size: 15,
      circles: [{ cx: '8', cy: '8', r: '3' }],
      paths: ['M8 2v1.3M8 12.7V14M2 8h1.3M12.7 8H14M3.8 3.8l.9.9M11.3 11.3l.9.9M12.2 3.8l-.9.9M4.7 11.3l-.9.9'],
    }),
    appearanceTitleText,
  );
  appearanceHead.append(appearanceTitle);

  const themeRow = doc.createElement('div');
  themeRow.className = 'setting-row';
  const themeMeta = doc.createElement('div');
  themeMeta.className = 'row-meta';
  const themeTitle = doc.createElement('span');
  themeTitle.className = 'row-title';
  themeTitle.textContent = '界面主题';
  const themeDesc = doc.createElement('span');
  themeDesc.id = 'theme-desc';
  themeDesc.className = 'row-desc';
  themeDesc.textContent = '跟随系统（当前浅色）';
  themeMeta.append(themeTitle, themeDesc);

  const themeSeg = doc.createElement('div');
  themeSeg.id = 'theme-seg';
  themeSeg.className = 'seg-control';
  themeSeg.setAttribute('role', 'group');
  themeSeg.setAttribute('aria-label', '界面主题');

  const themeSegSlider = doc.createElement('div');
  themeSegSlider.id = 'theme-seg-slider';
  themeSegSlider.className = 'seg-slider no-anim';
  themeSegSlider.setAttribute('aria-hidden', 'true');
  themeSeg.append(themeSegSlider);

  const themeChoices: ReadonlyArray<{ choice: PanelTheme; label: string }> = [
    { choice: 'system', label: '自动' },
    { choice: 'light', label: '浅色' },
    { choice: 'dark', label: '深色' },
  ];
  for (const item of themeChoices) {
    const btn = doc.createElement('button');
    btn.id = `theme-btn-${item.choice}`;
    btn.type = 'button';
    btn.className = 'seg-btn';
    btn.setAttribute('data-theme-choice', item.choice);
    btn.setAttribute('aria-pressed', item.choice === 'system' ? 'true' : 'false');
    btn.textContent = item.label;
    themeSeg.append(btn);
  }

  themeRow.append(themeMeta, themeSeg);
  appearanceSection.append(appearanceHead, themeRow);

  generalInner.append(controlBlock, divider1, offlineSection, divider2, appearanceSection);
  panelGeneral.append(generalInner);

  // Tab 2: Models
  const panelModels = doc.createElement('div');
  panelModels.id = 'panel-models';
  panelModels.setAttribute('role', 'tabpanel');
  panelModels.setAttribute('aria-labelledby', 'tab-models');
  panelModels.setAttribute('hidden', 'until-found');

  const modelsInner = doc.createElement('div');
  modelsInner.className = 'tab-panel-inner';
  modelsInner.append(buildOpenAISectionElement(doc));
  panelModels.append(modelsInner);

  panelsGrid.append(panelGeneral, panelModels);
  mainPanel.append(panelsGrid);

  // Footer
  const footer = doc.createElement('footer');
  footer.className = 'ext-footer';
  const footerLeft = doc.createElement('span');
  footerLeft.textContent = '配置与 24 小时缓存仅保存在本机';
  const footerRight = doc.createElement('span');
  footerRight.textContent = '免费自动 · 大模型手动';
  footer.append(footerLeft, footerRight);

  shellContent.append(header, tabsFrame, mainPanel, footer);

  const toast = doc.createElement('div');
  toast.id = 'xat-toast';
  toast.className = 'toast';
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');

  shell.append(bgClip, shellContent, toast);
  return shell;
}

function getElements(root: ParentNode): PanelElements {
  const extShell =
    root instanceof Object && 'id' in root && (root as HTMLElement).id === 'ext-shell'
      ? (root as HTMLElement)
      : root.querySelector<HTMLElement>('#ext-shell');
  const livePill = root.querySelector<HTMLElement>('#live-pill');
  const livePillText = root.querySelector<HTMLElement>('#live-pill-text');
  const tabsFrame = root.querySelector<HTMLElement>('#tabs-frame');
  const tabsSlider = root.querySelector<HTMLElement>('#tabs-slider');
  const tabGeneral = root.querySelector<HTMLButtonElement>('#tab-general');
  const tabModels = root.querySelector<HTMLButtonElement>('#tab-models');
  const modelsCountBadge = root.querySelector<HTMLElement>('#models-count-badge');
  const mainPanel = root.querySelector<HTMLElement>('#main-panel');
  const panelGeneral = root.querySelector<HTMLElement>('#panel-general');
  const panelModels = root.querySelector<HTMLElement>('#panel-models');
  const toggle = root.querySelector<HTMLInputElement>('#master-toggle');
  const status = root.querySelector<HTMLElement>('#status-text');
  const switchTrack = root.querySelector<HTMLElement>('.switch-track');
  const batchStepper = root.querySelector<HTMLElement>('#batch-stepper');
  const batchDecBtn = root.querySelector<HTMLButtonElement>('#batch-dec-btn');
  const batchIncBtn = root.querySelector<HTMLButtonElement>('#batch-inc-btn');
  const batchInput = root.querySelector<HTMLInputElement>('#batch-size-input');
  const batchFeedback = root.querySelector<HTMLElement>('#batch-size-feedback');
  const summaryModelName = root.querySelector<HTMLElement>('#summary-model-name');
  const summaryModelParam = root.querySelector<HTMLElement>('#summary-model-param');
  const gotoModelsBtn = root.querySelector<HTMLButtonElement>('#goto-models-btn');
  const offlineSelect = root.querySelector<HTMLSelectElement>('#offline-lang-select');
  const offlineStatus = root.querySelector<HTMLElement>('#offline-pack-status');
  const offlineDownloadBtn = root.querySelector<HTMLButtonElement>('#offline-download-btn');
  const offlineProgressWrap = root.querySelector<HTMLElement>('#offline-pack-progress-wrap');
  const offlineProgressTrack = root.querySelector<HTMLElement>('#offline-pack-progress');
  const offlineProgressText = root.querySelector<HTMLElement>('#offline-pack-progress-text');
  const offlineFeedback = root.querySelector<HTMLElement>('#offline-pack-feedback');
  const themeDesc = root.querySelector<HTMLElement>('#theme-desc');
  const themeSeg = root.querySelector<HTMLElement>('#theme-seg');
  const themeSegSlider = root.querySelector<HTMLElement>('#theme-seg-slider');
  const toast = root.querySelector<HTMLElement>('#xat-toast');

  if (
    !livePill ||
    !livePillText ||
    !tabsFrame ||
    !tabsSlider ||
    !tabGeneral ||
    !tabModels ||
    !modelsCountBadge ||
    !mainPanel ||
    !panelGeneral ||
    !panelModels ||
    !toggle ||
    !status ||
    !batchStepper ||
    !batchDecBtn ||
    !batchIncBtn ||
    !batchInput ||
    !batchFeedback ||
    !summaryModelName ||
    !summaryModelParam ||
    !gotoModelsBtn ||
    !offlineSelect ||
    !offlineStatus ||
    !offlineDownloadBtn ||
    !offlineProgressWrap ||
    !offlineProgressTrack ||
    !offlineProgressText ||
    !offlineFeedback ||
    !themeDesc ||
    !themeSeg ||
    !themeSegSlider
  ) {
    throw new Error('Popup elements missing');
  }

  const themeButtons = Array.from(themeSeg.querySelectorAll<HTMLButtonElement>('.seg-btn[data-theme-choice]'));

  return {
    extShell,
    livePill,
    livePillText,
    tabsFrame,
    tabsSlider,
    tabGeneral,
    tabModels,
    modelsCountBadge,
    mainPanel,
    panelGeneral,
    panelModels,
    toggle,
    status,
    switchTrack,
    batchStepper,
    batchDecBtn,
    batchIncBtn,
    batchInput,
    batchFeedback,
    summaryModelName,
    summaryModelParam,
    gotoModelsBtn,
    offlineSelect,
    offlineStatus,
    offlineDownloadBtn,
    offlineProgressWrap,
    offlineProgressTrack,
    offlineProgressText,
    offlineFeedback,
    themeDesc,
    themeSeg,
    themeSegSlider,
    themeButtons,
    toast,
  };
}

function renderLivePill(livePill: HTMLElement, livePillText: HTMLElement, state: 'on' | 'off' | 'unknown'): void {
  if (state === 'on') {
    livePill.setAttribute('data-paused', 'false');
    livePillText.textContent = '自动翻译中';
    return;
  }
  livePill.setAttribute('data-paused', 'true');
  livePillText.textContent = state === 'off' ? '已暂停' : '状态未知';
}

function renderState(
  toggle: HTMLInputElement,
  status: HTMLElement,
  livePill: HTMLElement,
  livePillText: HTMLElement,
  enabled: boolean,
): void {
  toggle.checked = enabled;
  status.textContent = enabled ? '已开启（自动翻译外语推文）' : '已暂停（页面已还原原文）';
  renderLivePill(livePill, livePillText, enabled ? 'on' : 'off');
}

function renderToggleFailure(
  toggle: HTMLInputElement,
  status: HTMLElement,
  livePill: HTMLElement,
  livePillText: HTMLElement,
  previousEnabled: boolean,
  known: boolean,
): void {
  toggle.checked = previousEnabled;
  if (!known) {
    status.textContent = '保存失败，当前状态未知，请重试切换';
    renderLivePill(livePill, livePillText, 'unknown');
    return;
  }
  status.textContent = previousEnabled ? '保存失败，仍保持已开启' : '保存失败，仍保持已暂停';
  renderLivePill(livePill, livePillText, previousEnabled ? 'on' : 'off');
}

function classifyBatchError(raw: string): BatchErrorKind {
  if (raw === '') return 'empty';
  if (/^[1-9]\d*$/u.test(raw)) return 'overflow';
  return 'invalid';
}

function formatCurrentBatchText(batchSize: number): string {
  return `当前生效：每批最多 ${batchSize} 条（对后续新批次生效）`;
}

function formatSavedBatchText(batchSize: number): string {
  return `已保存：每批最多 ${batchSize} 条（对后续新批次生效）`;
}

function formatBatchErrorText(kind: BatchErrorKind, knownBatchSize: number | null): string {
  const suffix = knownBatchSize === null
    ? '当前配置读取失败，尚未覆盖原值'
    : `当前仍沿用 ${knownBatchSize} 条`;
  switch (kind) {
    case 'empty':
      return `请输入大于 0 的整数，${suffix}`;
    case 'overflow':
      return `数值过大，请输入安全范围内的正整数，${suffix}`;
    case 'invalid':
      return `仅支持正整数（如 20），不支持 0、负数、小数或非数字，${suffix}`;
  }
}

function formatBatchSaveFailureText(knownBatchSize: number | null): string {
  if (knownBatchSize === null) {
    return '保存失败，当前配置未知，尚未覆盖原值';
  }
  return `保存失败，当前仍沿用 ${knownBatchSize} 条`;
}

function setBatchFeedback(
  input: HTMLInputElement,
  stepper: HTMLElement,
  feedback: HTMLElement,
  isError: boolean,
  message: string,
): void {
  input.setAttribute('aria-invalid', isError ? 'true' : 'false');
  stepper.setAttribute('data-invalid', isError ? 'true' : 'false');
  if (isError) {
    input.classList.add('is-invalid');
    feedback.classList.add('is-error');
  } else {
    input.classList.remove('is-invalid');
    feedback.classList.remove('is-error');
  }
  feedback.textContent = message;
}

function isComposingInput(event: Event): boolean {
  return event.type === 'input' && (event as InputEvent).isComposing === true;
}

async function sendToBackground(message: ExtensionMessage): Promise<ExtensionResponse | null> {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
    return null;
  }
  try {
    const response = (await chrome.runtime.sendMessage(message)) as ExtensionResponse | null | undefined;
    return response ?? null;
  } catch {
    return null;
  }
}

async function sendMessageSafely(
  sendMessage: SendMessageFn,
  message: ExtensionMessage,
): Promise<ExtensionResponse | null> {
  try {
    const response = await sendMessage(message);
    return response ?? null;
  } catch {
    return null;
  }
}

async function loadInitialEnabled(
  sendMessage: SendMessageFn,
  readEnabledFn: () => Promise<boolean>,
): Promise<LoadResult<boolean>> {
  const response = await sendMessageSafely(sendMessage, { type: 'GET_ENABLED' });
  if (response !== null && response.ok && 'enabled' in response && typeof response.enabled === 'boolean') {
    return { ok: true, value: response.enabled };
  }
  try {
    const stored = await readEnabledFn();
    if (typeof stored === 'boolean') {
      return { ok: true, value: stored };
    }
  } catch {
    return { ok: false, fallback: DEFAULT_ENABLED };
  }
  return { ok: false, fallback: DEFAULT_ENABLED };
}

async function loadInitialBatchSize(
  sendMessage: SendMessageFn,
  readBatchSizeFn: () => Promise<number>,
): Promise<LoadResult<number>> {
  const response = await sendMessageSafely(sendMessage, { type: 'GET_BATCH_SIZE' });
  if (response !== null && response.ok && 'batchSize' in response && typeof response.batchSize === 'number') {
    const parsed = parseBatchSize(response.batchSize);
    if (parsed !== null) {
      return { ok: true, value: parsed };
    }
  }
  try {
    const stored = await readBatchSizeFn();
    const parsed = typeof stored === 'number' ? parseBatchSize(stored) : null;
    if (parsed !== null) {
      return { ok: true, value: parsed };
    }
  } catch {
    return { ok: false, fallback: DEFAULT_BATCH_SIZE };
  }
  return { ok: false, fallback: DEFAULT_BATCH_SIZE };
}

async function loadInitialTheme(
  sendMessage: SendMessageFn,
  readPanelThemeFn: () => Promise<PanelTheme>,
): Promise<LoadResult<PanelTheme>> {
  const response = await sendMessageSafely(sendMessage, { type: 'GET_THEME' });
  if (response !== null && response.ok && 'theme' in response) {
    const parsed = parsePanelTheme(response.theme);
    if (parsed !== null) {
      return { ok: true, value: parsed };
    }
  }
  try {
    const stored = await readPanelThemeFn();
    const parsed = parsePanelTheme(stored);
    if (parsed !== null) {
      return { ok: true, value: parsed };
    }
  } catch {
    return { ok: false, fallback: DEFAULT_PANEL_THEME };
  }
  return { ok: false, fallback: DEFAULT_PANEL_THEME };
}

interface OfflineViewCopy {
  badge: string;
  button: string;
  disabled: boolean;
  busy: boolean;
  feedback: string;
  isError: boolean;
}

function getOfflineViewCopy(state: OfflinePackState, mode: SettingsPanelMode): OfflineViewCopy {
  switch (state) {
    case 'checking':
      return {
        badge: '检测中…',
        button: '检测中',
        disabled: true,
        busy: true,
        feedback: DEFAULT_OFFLINE_FEEDBACK,
        isError: false,
      };
    case 'downloadable':
      return {
        badge: '未下载',
        button: '下载',
        disabled: false,
        busy: false,
        feedback: DEFAULT_OFFLINE_FEEDBACK,
        isError: false,
      };
    case 'downloading':
      return {
        badge: '下载中…',
        button: '下载中',
        disabled: true,
        busy: true,
        feedback: mode === 'modal' ? '关闭卡片后仍会在后台继续下载' : '下载期间请保持此窗口打开',
        isError: false,
      };
    case 'available':
      return {
        badge: '已就绪',
        button: '已就绪',
        disabled: true,
        busy: false,
        feedback: '该语种离线语言包已就绪',
        isError: false,
      };
    case 'error':
      return {
        badge: '下载失败',
        button: '重试下载',
        disabled: false,
        busy: false,
        feedback: '下载失败，请点击重试下载',
        isError: true,
      };
    case 'unsupported':
      return {
        badge: '暂不可用',
        button: '暂不可用',
        disabled: true,
        busy: false,
        feedback: '当前浏览器不支持内置离线翻译',
        isError: false,
      };
    case 'unavailable':
      return {
        badge: '暂不可用',
        button: '暂不可用',
        disabled: true,
        busy: false,
        feedback: DEFAULT_OFFLINE_FEEDBACK,
        isError: false,
      };
  }
}

function setDownloadButtonLabel(button: HTMLButtonElement, text: string): void {
  let label = button.querySelector<HTMLElement>('.btn-text');
  if (!label) {
    label = button.ownerDocument.createElement('span');
    label.className = 'btn-text';
    button.textContent = '';
    button.append(label);
    const spinner = button.ownerDocument.createElement('span');
    spinner.className = 'btn-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    button.append(spinner);
  }
  label.textContent = text;
}

function defaultScheduleFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => callback());
    return;
  }
  queueMicrotask(callback);
}

function defaultAddStorageChangeListener(listener: PanelStorageChangeListener): void {
  if (typeof chrome !== 'undefined' && typeof chrome.storage?.onChanged?.addListener === 'function') {
    chrome.storage.onChanged.addListener(listener);
  }
}

function defaultRemoveStorageChangeListener(listener: PanelStorageChangeListener): void {
  if (typeof chrome !== 'undefined' && typeof chrome.storage?.onChanged?.removeListener === 'function') {
    chrome.storage.onChanged.removeListener(listener);
  }
}

function resolvePanelWindow(root: ParentNode, injected?: PanelWindowLike | null): PanelWindowLike | null {
  if (injected !== undefined) {
    return injected;
  }
  const ownerDoc = 'ownerDocument' in root && root.ownerDocument ? root.ownerDocument : (root as Document);
  if (ownerDoc?.defaultView) {
    return ownerDoc.defaultView as unknown as PanelWindowLike;
  }
  return typeof window === 'undefined' ? null : (window as unknown as PanelWindowLike);
}

function safeMatchMedia(win: PanelWindowLike | null, query: string): MediaQueryListLike | null {
  if (!win || typeof win.matchMedia !== 'function') {
    return null;
  }
  try {
    return win.matchMedia(query) ?? null;
  } catch {
    return null;
  }
}

function unrefTimerIfSupported(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    const candidate = timer as { unref?: () => void };
    if (typeof candidate.unref === 'function') {
      candidate.unref();
    }
  }
}

export async function bindSettingsPanel(
  root: ParentNode,
  deps: SettingsPanelDeps = {},
): Promise<SettingsPanelHandle> {
  const mode: SettingsPanelMode = deps.mode ?? 'window';
  const win = resolvePanelWindow(root, deps.win);
  const sendMessage = deps.sendMessage ?? sendToBackground;
  const readEnabledFn = deps.readEnabledFn ?? readEnabled;
  const writeEnabledFn = deps.writeEnabledFn ?? writeEnabled;
  const readBatchSizeFn = deps.readBatchSizeFn ?? readBatchSize;
  const writeBatchSizeFn = deps.writeBatchSizeFn ?? writeBatchSize;
  const readPanelThemeFn = deps.readPanelThemeFn ?? readPanelTheme;
  const writePanelThemeFn = deps.writePanelThemeFn ?? writePanelTheme;
  const scheduleFrame = deps.scheduleFrame ?? defaultScheduleFrame;
  const hasCustomStorageListener = deps.addStorageChangeListener !== undefined;
  const addStorageChangeListener = deps.addStorageChangeListener ?? defaultAddStorageChangeListener;
  const removeStorageChangeListener = hasCustomStorageListener
    ? deps.removeStorageChangeListener
    : defaultRemoveStorageChangeListener;

  const {
    extShell,
    livePill,
    livePillText,
    tabsFrame,
    tabsSlider,
    tabGeneral,
    tabModels,
    modelsCountBadge,
    mainPanel,
    panelGeneral,
    panelModels,
    toggle,
    status,
    switchTrack,
    batchStepper,
    batchDecBtn,
    batchIncBtn,
    batchInput,
    batchFeedback,
    summaryModelName,
    summaryModelParam,
    gotoModelsBtn,
    offlineSelect,
    offlineStatus,
    offlineDownloadBtn,
    offlineProgressWrap,
    offlineProgressTrack,
    offlineProgressText,
    offlineFeedback,
    themeDesc,
    themeSeg,
    themeSegSlider,
    themeButtons,
    toast,
  } = getElements(root);

  const ownerDoc = toggle.ownerDocument;
  syncOfflineLanguageOptions(offlineSelect);

  let disposed = false;
  let activeTab: SettingsPanelTab = 'general';
  let currentTheme: PanelTheme = DEFAULT_PANEL_THEME;
  let committedTheme: PanelTheme = DEFAULT_PANEL_THEME;
  let pendingRemoteTheme: PanelTheme | null = null;
  let themeLoaded = false;
  let themePendingWriteCount = 0;
  let themeLoadSeq = 0;
  let themeWriteSeq = 0;
  let latestThemeCommittedSeq = 0;
  let latestThemeFallbackSeq = 0;
  let storageThemeUpdateSeq = 0;
  let themeFallbackChain: Promise<void> = Promise.resolve();
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

  const clearToast = (): void => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (toast) {
      toast.classList.remove('is-visible', 'is-error');
    }
  };

  const showToast = (message: string, isError = false): void => {
    if (disposed || !toast) {
      return;
    }
    toast.textContent = message;
    if (isError) {
      toast.classList.add('is-error');
    } else {
      toast.classList.remove('is-error');
    }
    toast.classList.add('is-visible');
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
    }
    toastTimer = setTimeout(() => {
      toastTimer = null;
      if (!disposed) {
        toast.classList.remove('is-visible');
      }
    }, TOAST_DURATION_MS);
    unrefTimerIfSupported(toastTimer);
  };

  const renderSummaryStrip = (store: OpenAIModelsStore): void => {
    modelsCountBadge.textContent = String(store.profiles.length);
    const active =
      (store.activeId !== null ? store.profiles.find((profile) => profile.id === store.activeId) : undefined) ??
      store.profiles[0] ??
      null;
    if (!active) {
      summaryModelName.textContent = '未配置模型';
      summaryModelParam.textContent = '仅免费层';
      summaryModelParam.setAttribute('data-mode', 'default');
      gotoModelsBtn.textContent = '去配置 →';
      return;
    }
    const opt = getReasoningOption(active.reasoning);
    summaryModelName.textContent = active.name || active.model || '默认模型';
    summaryModelParam.textContent = opt.short;
    summaryModelParam.setAttribute('data-mode', active.reasoning === 'default' ? 'default' : 'active');
    gotoModelsBtn.textContent = '去切换 →';
  };

  const openaiSection = bindOpenAISection(root, {
    mode,
    sendMessage,
    readOpenAIModelsStoreFn: deps.readOpenAIModelsStoreFn,
    writeOpenAIModelsStoreFn: deps.writeOpenAIModelsStoreFn,
    requestHostPermissionFn: deps.requestHostPermissionFn,
    generateProfileId: deps.generateProfileId,
    onStoreChange: (nextStore) => {
      if (!disposed) {
        renderSummaryStrip(nextStore);
      }
    },
    onToast: showToast,
  });

  const ownedAdapter: ChromeOfflineAdapter | null =
    deps.offlinePacks === undefined && getDefaultTranslatorCtor()
      ? createChromeOfflineAdapter()
      : null;
  const offlinePacks: OfflinePackController | null = deps.offlinePacks ?? ownedAdapter;

  const prefersDarkMq = safeMatchMedia(win, '(prefers-color-scheme: dark)');

  const resolveSystemColorScheme = (): 'light' | 'dark' => {
    if (deps.resolveSystemTheme) {
      return deps.resolveSystemTheme();
    }
    const mq = safeMatchMedia(win, '(prefers-color-scheme: dark)');
    return mq?.matches ? 'dark' : 'light';
  };

  const prefersReducedMotion = (): boolean => {
    const mq = safeMatchMedia(win, '(prefers-reduced-motion: reduce)');
    return Boolean(mq?.matches);
  };

  const positionSlider = (
    sliderEl: HTMLElement,
    targetBtn: HTMLElement | undefined,
    containerEl: HTMLElement,
    animate: boolean,
  ): void => {
    if (
      !targetBtn ||
      typeof containerEl.getBoundingClientRect !== 'function' ||
      typeof targetBtn.getBoundingClientRect !== 'function'
    ) {
      return;
    }
    const cRect = containerEl.getBoundingClientRect();
    const bRect = targetBtn.getBoundingClientRect();
    if (!Number.isFinite(bRect.width) || bRect.width <= 0) {
      return;
    }
    let padLeft = 0;
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        padLeft = Number.parseFloat(win.getComputedStyle(containerEl).paddingLeft ?? '0') || 0;
      } catch {
        padLeft = 0;
      }
    }
    const offsetX = bRect.left - cRect.left - padLeft;
    if (!animate) {
      sliderEl.classList.add('no-anim');
    }
    sliderEl.style.width = `${bRect.width}px`;
    sliderEl.style.transform = `translateX(${offsetX}px)`;
    if (!animate) {
      scheduleFrame(() => {
        if (!disposed) {
          sliderEl.classList.remove('no-anim');
        }
      });
    }
  };

  const syncSliders = (animate: boolean): void => {
    positionSlider(tabsSlider, activeTab === 'general' ? tabGeneral : tabModels, tabsFrame, animate);
    const activeThemeBtn = themeButtons.find((btn) => btn.getAttribute('data-theme-choice') === currentTheme) ?? themeButtons[0];
    positionSlider(themeSegSlider, activeThemeBtn, themeSeg, animate);
  };

  const applyThemeUi = (choice: PanelTheme, animate: boolean): void => {
    currentTheme = choice;
    const resolved: 'light' | 'dark' = choice === 'system' ? resolveSystemColorScheme() : choice;

    if (mode === 'window') {
      const targetEl = ownerDoc?.documentElement ?? extShell;
      if (targetEl) {
        if (choice === 'system') {
          targetEl.removeAttribute('data-theme');
        } else {
          targetEl.setAttribute('data-theme', choice);
        }
      }
    } else if (deps.onThemeChange) {
      deps.onThemeChange(choice, resolved);
    } else if (extShell) {
      extShell.setAttribute('data-theme', resolved);
    }

    if (choice === 'system') {
      themeDesc.textContent = `跟随系统（当前${resolved === 'dark' ? '深色' : '浅色'}）`;
    } else {
      themeDesc.textContent = choice === 'dark' ? '已固定为柔和深色' : '已固定为浅色';
    }

    let activeBtn = themeButtons[0];
    for (const btn of themeButtons) {
      const isSelected = btn.getAttribute('data-theme-choice') === choice;
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      if (isSelected) {
        activeBtn = btn;
      }
    }
    positionSlider(themeSegSlider, activeBtn, themeSeg, animate);
  };

  const enqueueThemeFallbackWrite = (seq: number, theme: PanelTheme): Promise<'saved' | 'stale'> => {
    if (seq < themeWriteSeq || seq <= latestThemeCommittedSeq || seq < latestThemeFallbackSeq) {
      return Promise.resolve('stale');
    }
    const run = themeFallbackChain.then(async (): Promise<'saved' | 'stale'> => {
      if (seq < themeWriteSeq || seq <= latestThemeCommittedSeq || seq < latestThemeFallbackSeq) {
        return 'stale';
      }
      latestThemeFallbackSeq = seq;
      await writePanelThemeFn(theme);
      return 'saved';
    });
    themeFallbackChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const handleThemeSelect = (choice: PanelTheme): void => {
    if (disposed || choice === currentTheme) {
      return;
    }
    themeWriteSeq += 1;
    const seq = themeWriteSeq;
    pendingRemoteTheme = null;
    themePendingWriteCount += 1;
    applyThemeUi(choice, true);

    let sendPromise: Promise<ExtensionResponse | null | undefined>;
    try {
      sendPromise = Promise.resolve(sendMessage({ type: 'SET_THEME', theme: choice }));
    } catch (error) {
      sendPromise = Promise.reject(error);
    }

    void (async (): Promise<void> => {
      let outcome: 'saved' | 'stale' | 'failed' = 'failed';
      try {
        const response = await sendPromise;
        if (response == null) {
          outcome = await enqueueThemeFallbackWrite(seq, choice);
        } else if (response.ok) {
          outcome = 'saved';
        }
      } catch {
        outcome = 'failed';
      } finally {
        themePendingWriteCount -= 1;
      }

      if (disposed) {
        return;
      }
      if (outcome === 'saved') {
        if (seq > latestThemeCommittedSeq) {
          latestThemeCommittedSeq = seq;
          committedTheme = choice;
          themeLoaded = true;
        }
      } else if (outcome === 'failed' && seq === themeWriteSeq) {
        applyThemeUi(committedTheme, false);
        showToast('主题保存失败，请稍后重试', true);
      }

      if (themePendingWriteCount === 0 && pendingRemoteTheme !== null) {
        const remoteTheme = pendingRemoteTheme;
        pendingRemoteTheme = null;
        committedTheme = remoteTheme;
        themeLoaded = true;
        if (remoteTheme !== currentTheme) {
          applyThemeUi(remoteTheme, activeTab === 'general');
        }
      }
    })();
  };

  const loadTheme = async (): Promise<void> => {
    themeLoadSeq += 1;
    const seq = themeLoadSeq;
    const startWriteSeq = themeWriteSeq;
    const startStorageSeq = storageThemeUpdateSeq;

    const result = await loadInitialTheme(sendMessage, readPanelThemeFn);
    if (
      disposed ||
      seq !== themeLoadSeq ||
      themeWriteSeq !== startWriteSeq ||
      storageThemeUpdateSeq !== startStorageSeq ||
      themePendingWriteCount > 0
    ) {
      return;
    }
    if (result.ok) {
      committedTheme = result.value;
      themeLoaded = true;
      applyThemeUi(result.value, false);
      return;
    }
    if (!themeLoaded) {
      committedTheme = result.fallback;
      applyThemeUi(result.fallback, false);
    }
  };

  const tabButtons: HTMLButtonElement[] = [tabGeneral, tabModels];

  const selectTab = (tabName: SettingsPanelTab, animate: boolean): void => {
    if (disposed) {
      return;
    }
    const prevTab = activeTab;
    const prevHeight =
      animate && typeof mainPanel.getBoundingClientRect === 'function'
        ? mainPanel.getBoundingClientRect().height
        : 0;

    if (prevTab === 'models' && tabName === 'general') {
      openaiSection.resetApiKeyVisibility();
      openaiSection.closePopconfirm();
    }

    activeTab = tabName;
    const isGeneral = tabName === 'general';

    tabGeneral.setAttribute('aria-selected', isGeneral ? 'true' : 'false');
    tabGeneral.setAttribute('tabindex', isGeneral ? '0' : '-1');
    tabModels.setAttribute('aria-selected', isGeneral ? 'false' : 'true');
    tabModels.setAttribute('tabindex', isGeneral ? '-1' : '0');

    if (isGeneral) {
      panelGeneral.removeAttribute('hidden');
      panelModels.setAttribute('hidden', 'until-found');
    } else {
      panelModels.removeAttribute('hidden');
      panelGeneral.setAttribute('hidden', 'until-found');
    }

    positionSlider(tabsSlider, isGeneral ? tabGeneral : tabModels, tabsFrame, animate);
    if (isGeneral) {
      const activeThemeBtn = themeButtons.find((btn) => btn.getAttribute('data-theme-choice') === currentTheme) ?? themeButtons[0];
      positionSlider(themeSegSlider, activeThemeBtn, themeSeg, false);
    }

    if (
      animate &&
      !prefersReducedMotion() &&
      prevHeight > 0 &&
      typeof mainPanel.getBoundingClientRect === 'function' &&
      typeof mainPanel.animate === 'function'
    ) {
      const nextHeight = mainPanel.getBoundingClientRect().height;
      if (Number.isFinite(nextHeight) && Math.abs(nextHeight - prevHeight) > 2) {
        try {
          mainPanel.animate(
            [
              { height: `${prevHeight}px`, overflow: 'hidden' },
              { height: `${nextHeight}px`, overflow: 'hidden' },
            ],
            { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
          );
        } catch {
          return;
        }
      }
    }
  };

  let loadedEnabledKnown = false;
  let lastEnabled = DEFAULT_ENABLED;
  let loadedBatchSizeKnown = false;
  let lastValidBatchSize = DEFAULT_BATCH_SIZE;
  let loadSeq = 0;
  let toggleWriteSeq = 0;
  let toggleWriteInFlight = false;
  let storageEnabledUpdateSeq = 0;
  let storageBatchUpdateSeq = 0;
  let initFrameSeq = 0;

  let saveSeq = 0;
  let latestValidSaveSeq = 0;
  let latestCommittedSeq = 0;
  let latestFallbackWriteSeq = 0;
  let pendingWriteCount = 0;
  let activeErrorKind: BatchErrorKind | null = null;
  let saveErrorActive = false;
  let fallbackWriteChain: Promise<void> = Promise.resolve();

  let availabilitySeq = 0;
  let startDownloadEmittedLang: string | null = null;
  let preservedErrorSnapshot: OfflinePackSnapshot | null = null;
  let preservingErrorSeq: number | null = null;

  const suppressSwitchTransitionOnce = (): void => {
    if (!switchTrack) return;
    switchTrack.classList.add('is-initializing');
  };

  const releaseSwitchTransitionSoon = (): void => {
    if (!switchTrack) return;
    initFrameSeq += 1;
    const seq = initFrameSeq;
    scheduleFrame(() => {
      if (!disposed && seq === initFrameSeq) {
        switchTrack.classList.remove('is-initializing');
      }
    });
  };

  const renderOfflineSnapshot = (snapshot: OfflinePackSnapshot): void => {
    const copy = getOfflineViewCopy(snapshot.state, mode);
    offlineStatus.setAttribute('data-state', snapshot.state);
    offlineStatus.textContent = copy.badge;
    setDownloadButtonLabel(offlineDownloadBtn, copy.button);
    offlineDownloadBtn.disabled = copy.disabled;
    offlineDownloadBtn.setAttribute('aria-busy', copy.busy ? 'true' : 'false');
    offlineFeedback.textContent = copy.feedback;
    if (copy.isError) {
      offlineFeedback.classList.add('is-error');
    } else {
      offlineFeedback.classList.remove('is-error');
    }

    if (snapshot.state === 'downloading') {
      offlineProgressWrap.hidden = false;
      offlineProgressWrap.removeAttribute('hidden');
      if (snapshot.progress !== null && Number.isFinite(snapshot.progress)) {
        const clamped = Math.round(Math.min(100, Math.max(0, snapshot.progress)));
        offlineProgressTrack.classList.remove('is-indeterminate');
        offlineProgressTrack.setAttribute('aria-valuenow', String(clamped));
        offlineProgressTrack.style.setProperty('--progress', `${clamped}%`);
        offlineProgressText.textContent = `${clamped}%`;
      } else {
        offlineProgressTrack.classList.add('is-indeterminate');
        offlineProgressTrack.removeAttribute('aria-valuenow');
        offlineProgressTrack.style.removeProperty('--progress');
        offlineProgressText.textContent = '下载中…';
      }
      return;
    }

    offlineProgressWrap.hidden = true;
    offlineProgressWrap.setAttribute('hidden', '');
    offlineProgressTrack.classList.remove('is-indeterminate');
    offlineProgressTrack.removeAttribute('aria-valuenow');
    offlineProgressTrack.style.removeProperty('--progress');
    offlineProgressText.textContent = '';
  };

  const syncOfflinePack = (lang: string, preserveOfflineError = false): Promise<void> => {
    availabilitySeq += 1;
    const seq = availabilitySeq;
    const normalizedLang = lang.toLowerCase();

    if (!offlinePacks) {
      preservedErrorSnapshot = null;
      preservingErrorSeq = null;
      renderOfflineSnapshot({ sourceLanguage: lang, state: 'unsupported', progress: null });
      return Promise.resolve();
    }

    const cachedSnapshot = offlinePacks.getSnapshot(lang);
    const trackedError =
      preserveOfflineError &&
      preservedErrorSnapshot &&
      preservedErrorSnapshot.sourceLanguage.toLowerCase() === normalizedLang &&
      (!cachedSnapshot || cachedSnapshot.state === 'error' || cachedSnapshot.state === 'downloadable')
        ? preservedErrorSnapshot
        : null;
    const errorToPreserve =
      preserveOfflineError && cachedSnapshot?.state === 'error' ? cachedSnapshot : trackedError;

    preservedErrorSnapshot = errorToPreserve;
    preservingErrorSeq = errorToPreserve ? seq : null;

    if (errorToPreserve) {
      renderOfflineSnapshot(errorToPreserve);
    } else if (cachedSnapshot) {
      renderOfflineSnapshot(cachedSnapshot);
    } else {
      renderOfflineSnapshot({ sourceLanguage: lang, state: 'checking', progress: null });
    }

    let request: Promise<OfflinePackSnapshot>;
    try {
      request = Promise.resolve(offlinePacks.getAvailability(lang));
    } catch {
      preservedErrorSnapshot = null;
      preservingErrorSeq = null;
      renderOfflineSnapshot({ sourceLanguage: lang, state: 'error', progress: null });
      return Promise.resolve();
    }

    return request.then(
      (next) => {
        if (preservingErrorSeq === seq) {
          preservingErrorSeq = null;
        }
        if (disposed || seq !== availabilitySeq || getSelectValue(offlineSelect).toLowerCase() !== normalizedLang) {
          return;
        }
        if (preserveOfflineError && errorToPreserve && next.state === 'downloadable') {
          renderOfflineSnapshot(errorToPreserve);
          return;
        }
        preservedErrorSnapshot = next.state === 'error' ? next : null;
        renderOfflineSnapshot(next);
      },
      () => {
        if (preservingErrorSeq === seq) {
          preservingErrorSeq = null;
        }
        if (disposed || seq !== availabilitySeq || getSelectValue(offlineSelect).toLowerCase() !== normalizedLang) {
          return;
        }
        preservedErrorSnapshot = null;
        renderOfflineSnapshot({ sourceLanguage: lang, state: 'error', progress: null });
      },
    );
  };

  const unsubscribeOffline = offlinePacks
    ? offlinePacks.subscribe((snapshot) => {
        if (disposed) return;
        const selectedLang = getSelectValue(offlineSelect);
        if (snapshot.sourceLanguage.toLowerCase() !== selectedLang.toLowerCase()) {
          return;
        }
        if (
          preservingErrorSeq === availabilitySeq &&
          preservedErrorSnapshot &&
          preservedErrorSnapshot.sourceLanguage.toLowerCase() === selectedLang.toLowerCase() &&
          snapshot.state === 'downloadable'
        ) {
          renderOfflineSnapshot(preservedErrorSnapshot);
          return;
        }
        preservingErrorSeq = null;
        preservedErrorSnapshot = snapshot.state === 'error' ? snapshot : null;
        availabilitySeq += 1;
        startDownloadEmittedLang = selectedLang.toLowerCase();
        renderOfflineSnapshot(snapshot);
      })
    : null;

  const handleOfflineSelectChange = (): void => {
    if (disposed) return;
    preservedErrorSnapshot = null;
    preservingErrorSeq = null;
    void syncOfflinePack(getSelectValue(offlineSelect));
  };

  const handleDownloadClick = (): void => {
    if (disposed || !offlinePacks || offlineDownloadBtn.disabled) {
      return;
    }
    const selectedLang = getSelectValue(offlineSelect);
    preservedErrorSnapshot = null;
    preservingErrorSeq = null;
    availabilitySeq += 1;
    startDownloadEmittedLang = null;
    try {
      const snapshot = offlinePacks.startDownload(selectedLang);
      if (startDownloadEmittedLang !== selectedLang.toLowerCase()) {
        renderOfflineSnapshot(snapshot);
      }
    } catch {
      renderOfflineSnapshot({ sourceLanguage: selectedLang, state: 'error', progress: null });
    } finally {
      startDownloadEmittedLang = null;
    }
  };

  const enqueueFallbackWrite = (seq: number, batchSize: number): Promise<'saved' | 'stale'> => {
    if (seq < latestValidSaveSeq || seq <= latestCommittedSeq) {
      return Promise.resolve('stale');
    }
    const run = fallbackWriteChain.then(async (): Promise<'saved' | 'stale'> => {
      if (seq < latestValidSaveSeq || seq <= latestCommittedSeq || seq < latestFallbackWriteSeq) {
        return 'stale';
      }
      latestFallbackWriteSeq = seq;
      await writeBatchSizeFn(batchSize);
      return 'saved';
    });
    fallbackWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const processBatchInput = (): void => {
    const raw = batchInput.value;
    const parsed = parseBatchSize(raw);
    saveSeq += 1;
    const seq = saveSeq;
    saveErrorActive = false;

    if (parsed === null) {
      const errorKind = classifyBatchError(raw);
      activeErrorKind = errorKind;
      setBatchFeedback(
        batchInput,
        batchStepper,
        batchFeedback,
        true,
        formatBatchErrorText(errorKind, loadedBatchSizeKnown ? lastValidBatchSize : null),
      );
      return;
    }

    activeErrorKind = null;
    if (loadedBatchSizeKnown && parsed === lastValidBatchSize && pendingWriteCount === 0) {
      setBatchFeedback(batchInput, batchStepper, batchFeedback, false, formatCurrentBatchText(lastValidBatchSize));
      return;
    }

    latestValidSaveSeq = seq;
    setBatchFeedback(batchInput, batchStepper, batchFeedback, false, '保存中…');
    pendingWriteCount += 1;

    let sendPromise: Promise<ExtensionResponse | null | undefined>;
    try {
      sendPromise = Promise.resolve(sendMessage({ type: 'SET_BATCH_SIZE', batchSize: parsed }));
    } catch (err) {
      sendPromise = Promise.reject(err);
    }

    void (async (): Promise<void> => {
      let outcome: 'saved' | 'stale' | 'failed' = 'failed';
      try {
        const resp = await sendPromise;
        if (resp == null) {
          outcome = await enqueueFallbackWrite(seq, parsed);
        } else if (resp.ok) {
          outcome = 'saved';
        }
      } catch {
        outcome = 'failed';
      } finally {
        pendingWriteCount -= 1;
      }

      if (disposed || outcome === 'stale') {
        return;
      }

      if (outcome === 'saved') {
        if (seq > latestCommittedSeq) {
          latestCommittedSeq = seq;
          lastValidBatchSize = parsed;
          loadedBatchSizeKnown = true;
          if (seq === saveSeq) {
            saveErrorActive = false;
            setBatchFeedback(batchInput, batchStepper, batchFeedback, false, formatSavedBatchText(parsed));
          } else if (activeErrorKind !== null) {
            setBatchFeedback(
              batchInput,
              batchStepper,
              batchFeedback,
              true,
              formatBatchErrorText(activeErrorKind, lastValidBatchSize),
            );
          } else if (saveErrorActive) {
            setBatchFeedback(
              batchInput,
              batchStepper,
              batchFeedback,
              true,
              formatBatchSaveFailureText(lastValidBatchSize),
            );
          }
        }
        return;
      }

      if (seq === saveSeq) {
        saveErrorActive = true;
        setBatchFeedback(
          batchInput,
          batchStepper,
          batchFeedback,
          true,
          formatBatchSaveFailureText(loadedBatchSizeKnown ? lastValidBatchSize : null),
        );
      }
    })();
  };

  const handleBatchEvent = (event: Event): void => {
    if (disposed || batchInput.disabled || isComposingInput(event)) {
      return;
    }
    processBatchInput();
  };

  const stepBatchSize = (direction: -1 | 1): void => {
    if (disposed || batchInput.disabled) {
      return;
    }
    const base =
      parseBatchSize(batchInput.value) ??
      (loadedBatchSizeKnown ? lastValidBatchSize : DEFAULT_BATCH_SIZE);
    let next: number;
    if (direction < 0) {
      next = base > BATCH_STEP ? base - BATCH_STEP : 1;
    } else if (base > Number.MAX_SAFE_INTEGER - BATCH_STEP) {
      next = Number.MAX_SAFE_INTEGER;
    } else {
      const candidate = base + BATCH_STEP;
      next = Number.isSafeInteger(candidate) && candidate >= 1 ? candidate : Number.MAX_SAFE_INTEGER;
    }
    const validated = parseBatchSize(next);
    if (validated === null) {
      return;
    }
    batchInput.value = String(validated);
    processBatchInput();
  };

  const handleBatchDecClick = (): void => stepBatchSize(-1);
  const handleBatchIncClick = (): void => stepBatchSize(1);

  const handleToggleChange = (): void => {
    if (disposed || toggle.disabled) {
      return;
    }
    toggleWriteSeq += 1;
    toggleWriteInFlight = true;
    void (async () => {
      const previousEnabled = lastEnabled;
      const previousKnown = loadedEnabledKnown;
      const nextEnabled = toggle.checked;
      toggle.disabled = true;
      try {
        const updateResp = await sendMessage({ type: 'SET_ENABLED', enabled: nextEnabled });
        if (disposed) return;
        if (updateResp == null) {
          await writeEnabledFn(nextEnabled);
          if (disposed) return;
        } else if (!updateResp.ok) {
          renderToggleFailure(toggle, status, livePill, livePillText, previousEnabled, previousKnown);
          showToast('开关保存失败，请重试', true);
          return;
        }
        lastEnabled = nextEnabled;
        loadedEnabledKnown = true;
        renderState(toggle, status, livePill, livePillText, nextEnabled);
        showToast(nextEnabled ? '已开启自动翻译' : '已暂停翻译，页面已还原原文');
      } catch {
        if (!disposed) {
          renderToggleFailure(toggle, status, livePill, livePillText, previousEnabled, previousKnown);
          showToast('开关保存失败，请重试', true);
        }
      } finally {
        toggleWriteInFlight = false;
        if (!disposed) {
          toggle.disabled = false;
        }
      }
    })();
  };

  const handleStorageChange: PanelStorageChangeListener = (changes, areaName) => {
    if (disposed || areaName !== 'local') {
      return;
    }

    if (STORAGE_KEYS.ENABLED in changes) {
      const nextEnabled = changes[STORAGE_KEYS.ENABLED]?.newValue;
      if (typeof nextEnabled === 'boolean') {
        storageEnabledUpdateSeq += 1;
        lastEnabled = nextEnabled;
        loadedEnabledKnown = true;
        if (!toggleWriteInFlight) {
          renderState(toggle, status, livePill, livePillText, nextEnabled);
        }
      }
    }

    if (STORAGE_KEYS.BATCH_SIZE in changes) {
      const nextBatch = changes[STORAGE_KEYS.BATCH_SIZE]?.newValue;
      if (typeof nextBatch === 'number' && parseBatchSize(nextBatch) !== null) {
        storageBatchUpdateSeq += 1;
        const shouldSyncUi =
          !loadedBatchSizeKnown || nextBatch !== lastValidBatchSize || batchInput.value !== String(nextBatch);
        lastValidBatchSize = nextBatch;
        loadedBatchSizeKnown = true;
        if (pendingWriteCount === 0 && activeErrorKind === null && !saveErrorActive) {
          if (shouldSyncUi) {
            batchInput.value = String(nextBatch);
            setBatchFeedback(batchInput, batchStepper, batchFeedback, false, formatCurrentBatchText(nextBatch));
          }
        } else if (activeErrorKind !== null) {
          setBatchFeedback(
            batchInput,
            batchStepper,
            batchFeedback,
            true,
            formatBatchErrorText(activeErrorKind, lastValidBatchSize),
          );
        } else if (saveErrorActive) {
          setBatchFeedback(
            batchInput,
            batchStepper,
            batchFeedback,
            true,
            formatBatchSaveFailureText(lastValidBatchSize),
          );
        }
      }
    }

    if (STORAGE_KEYS.THEME in changes) {
      const parsedTheme = parsePanelTheme(changes[STORAGE_KEYS.THEME]?.newValue);
      if (parsedTheme !== null) {
        storageThemeUpdateSeq += 1;
        committedTheme = parsedTheme;
        themeLoaded = true;
        if (themePendingWriteCount === 0) {
          pendingRemoteTheme = null;
          applyThemeUi(parsedTheme, activeTab === 'general');
        } else {
          pendingRemoteTheme = parsedTheme;
        }
      }
    }

    const hasModels = STORAGE_KEYS.OPENAI_MODELS in changes;
    const hasLegacy = STORAGE_KEYS.OPENAI_CONFIG in changes;
    if (hasModels || hasLegacy) {
      openaiSection.handleStorageChange({
        ...(hasModels ? { models: changes[STORAGE_KEYS.OPENAI_MODELS] } : {}),
        ...(hasLegacy ? { legacyConfig: changes[STORAGE_KEYS.OPENAI_CONFIG] } : {}),
      });
    }
  };

  const loadSettings = async (isInitial: boolean, preserveDraft = false): Promise<void> => {
    loadSeq += 1;
    const seq = loadSeq;
    const startToggleSeq = toggleWriteSeq;
    const startSaveSeq = saveSeq;
    const startStorageEnabledSeq = storageEnabledUpdateSeq;
    const startStorageBatchSeq = storageBatchUpdateSeq;

    if (isInitial) {
      suppressSwitchTransitionOnce();
      toggle.disabled = true;
      batchInput.disabled = true;
      batchDecBtn.disabled = true;
      batchIncBtn.disabled = true;
    }

    try {
      const [enabledResult, batchResult] = await Promise.all([
        loadInitialEnabled(sendMessage, readEnabledFn),
        loadInitialBatchSize(sendMessage, readBatchSizeFn),
      ]);
      if (disposed || seq !== loadSeq) {
        return;
      }

      if (
        storageEnabledUpdateSeq === startStorageEnabledSeq &&
        (isInitial || (!toggleWriteInFlight && toggleWriteSeq === startToggleSeq))
      ) {
        if (!isInitial && enabledResult.ok && toggle.checked !== enabledResult.value) {
          suppressSwitchTransitionOnce();
          releaseSwitchTransitionSoon();
        }
        if (enabledResult.ok) {
          loadedEnabledKnown = true;
          lastEnabled = enabledResult.value;
          renderState(toggle, status, livePill, livePillText, lastEnabled);
        } else {
          loadedEnabledKnown = false;
          lastEnabled = enabledResult.fallback;
          toggle.checked = lastEnabled;
          status.textContent = '读取开关状态失败，请重试切换';
          renderLivePill(livePill, livePillText, 'unknown');
        }
      }

      if (
        storageBatchUpdateSeq === startStorageBatchSeq &&
        (isInitial || (pendingWriteCount === 0 && saveSeq === startSaveSeq))
      ) {
        if (preserveDraft && (activeErrorKind !== null || saveErrorActive)) {
          if (batchResult.ok) {
            loadedBatchSizeKnown = true;
            lastValidBatchSize = batchResult.value;
            if (activeErrorKind !== null) {
              setBatchFeedback(
                batchInput,
                batchStepper,
                batchFeedback,
                true,
                formatBatchErrorText(activeErrorKind, lastValidBatchSize),
              );
            } else {
              setBatchFeedback(
                batchInput,
                batchStepper,
                batchFeedback,
                true,
                formatBatchSaveFailureText(lastValidBatchSize),
              );
            }
          }
        } else {
          activeErrorKind = null;
          saveErrorActive = false;
          if (batchResult.ok) {
            loadedBatchSizeKnown = true;
            lastValidBatchSize = batchResult.value;
            batchInput.value = String(lastValidBatchSize);
            setBatchFeedback(batchInput, batchStepper, batchFeedback, false, formatCurrentBatchText(lastValidBatchSize));
          } else {
            loadedBatchSizeKnown = false;
            lastValidBatchSize = batchResult.fallback;
            batchInput.value = '';
            batchInput.setAttribute('aria-invalid', 'false');
            batchStepper.setAttribute('data-invalid', 'false');
            batchInput.classList.remove('is-invalid');
            batchFeedback.classList.add('is-error');
            batchFeedback.textContent = '读取当前配置失败，可输入新正整数保存';
          }
        }
      }
    } finally {
      if (isInitial && !disposed) {
        toggle.disabled = false;
        batchInput.disabled = false;
        batchDecBtn.disabled = false;
        batchIncBtn.disabled = false;
        releaseSwitchTransitionSoon();
      }
    }
  };

  const handleTabGeneralClick = (): void => selectTab('general', true);
  const handleTabModelsClick = (): void => selectTab('models', true);
  const handleGotoModelsClick = (): void => {
    selectTab('models', true);
    if (typeof tabModels.focus === 'function') {
      tabModels.focus();
    }
  };

  // Use event.target.closest('[role="tab"]') for closed Shadow DOM safety instead of global focus lookup.
  const handleTabsKeyDown = (event: Event): void => {
    if (disposed) return;
    const keyEvent = event as KeyboardEvent;
    const targetTab = (event.target as Element | null)?.closest?.('[role="tab"]');
    const idx = targetTab ? tabButtons.indexOf(targetTab as HTMLButtonElement) : -1;
    if (idx === -1) return;

    let nextIdx = idx;
    if (keyEvent.key === 'ArrowRight') {
      nextIdx = (idx + 1) % tabButtons.length;
    } else if (keyEvent.key === 'ArrowLeft') {
      nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
    } else if (keyEvent.key === 'Home') {
      nextIdx = 0;
    } else if (keyEvent.key === 'End') {
      nextIdx = tabButtons.length - 1;
    } else {
      return;
    }
    keyEvent.preventDefault();
    if (typeof tabButtons[nextIdx].focus === 'function') {
      tabButtons[nextIdx].focus();
    }
    selectTab(nextIdx === 0 ? 'general' : 'models', true);
  };

  const handlePanelGeneralBeforeMatch = (): void => selectTab('general', true);
  const handlePanelModelsBeforeMatch = (): void => selectTab('models', true);

  const handleColorSchemeChange = (): void => {
    if (!disposed && currentTheme === 'system') {
      applyThemeUi('system', false);
    }
  };

  const handleWindowResize: EventListener = () => {
    if (!disposed) {
      syncSliders(false);
    }
  };

  const themeClickHandlers: Array<{ button: HTMLButtonElement; handler: () => void }> = [];
  for (const button of themeButtons) {
    const choice = parsePanelTheme(button.getAttribute('data-theme-choice'));
    if (choice === null) continue;
    const handler = (): void => handleThemeSelect(choice);
    button.addEventListener('click', handler);
    themeClickHandlers.push({ button, handler });
  }

  addStorageChangeListener(handleStorageChange);
  tabGeneral.addEventListener('click', handleTabGeneralClick);
  tabModels.addEventListener('click', handleTabModelsClick);
  tabsFrame.addEventListener('keydown', handleTabsKeyDown);
  panelGeneral.addEventListener('beforematch', handlePanelGeneralBeforeMatch);
  panelModels.addEventListener('beforematch', handlePanelModelsBeforeMatch);
  gotoModelsBtn.addEventListener('click', handleGotoModelsClick);
  offlineSelect.addEventListener('change', handleOfflineSelectChange);
  offlineDownloadBtn.addEventListener('click', handleDownloadClick);
  batchInput.addEventListener('input', handleBatchEvent);
  batchInput.addEventListener('compositionend', handleBatchEvent);
  batchDecBtn.addEventListener('click', handleBatchDecClick);
  batchIncBtn.addEventListener('click', handleBatchIncClick);
  toggle.addEventListener('change', handleToggleChange);

  if (prefersDarkMq && typeof prefersDarkMq.addEventListener === 'function') {
    prefersDarkMq.addEventListener('change', handleColorSchemeChange);
  }
  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('resize', handleWindowResize);
  }

  // Initial synchronous layout setup without blocking master toggle / batch size unlock.
  applyThemeUi(currentTheme, false);
  selectTab('general', false);
  void syncOfflinePack(getSelectValue(offlineSelect));
  const initialSettingsLoad = loadSettings(true);
  void loadTheme();
  void openaiSection.load({ preserveDraft: true });
  await initialSettingsLoad;

  return {
    async refresh(options?: RefreshSettingsPanelOptions): Promise<void> {
      if (disposed) return;
      const preserveDraft = options?.preserveDraft === true;
      const offlineSync = syncOfflinePack(
        getSelectValue(offlineSelect),
        options?.preserveOfflineError === true,
      );
      const themeSync = loadTheme();
      const openaiLoad = openaiSection.load({ preserveDraft });
      await loadSettings(false, preserveDraft);
      await Promise.all([offlineSync, themeSync, openaiLoad]);
      if (!disposed) {
        syncSliders(false);
      }
    },
    onPanelHide(): Promise<void> {
      openaiSection.resetApiKeyVisibility();
      openaiSection.closePopconfirm();
      clearToast();
      return Promise.resolve();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearToast();
      removeStorageChangeListener?.(handleStorageChange);
      unsubscribeOffline?.();
      tabGeneral.removeEventListener('click', handleTabGeneralClick);
      tabModels.removeEventListener('click', handleTabModelsClick);
      tabsFrame.removeEventListener('keydown', handleTabsKeyDown);
      panelGeneral.removeEventListener('beforematch', handlePanelGeneralBeforeMatch);
      panelModels.removeEventListener('beforematch', handlePanelModelsBeforeMatch);
      gotoModelsBtn.removeEventListener('click', handleGotoModelsClick);
      offlineSelect.removeEventListener('change', handleOfflineSelectChange);
      offlineDownloadBtn.removeEventListener('click', handleDownloadClick);
      batchInput.removeEventListener('input', handleBatchEvent);
      batchInput.removeEventListener('compositionend', handleBatchEvent);
      batchDecBtn.removeEventListener('click', handleBatchDecClick);
      batchIncBtn.removeEventListener('click', handleBatchIncClick);
      toggle.removeEventListener('change', handleToggleChange);
      for (const { button, handler } of themeClickHandlers) {
        button.removeEventListener('click', handler);
      }
      if (prefersDarkMq && typeof prefersDarkMq.removeEventListener === 'function') {
        prefersDarkMq.removeEventListener('change', handleColorSchemeChange);
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('resize', handleWindowResize);
      }
      openaiSection.dispose();
      ownedAdapter?.stop();
    },
  };
}
