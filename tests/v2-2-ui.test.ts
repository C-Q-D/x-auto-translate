import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseHTML } from 'linkedom';

import { handleMessage } from '../src/background/index.ts';
import { createSettingsModal } from '../src/content/settings-modal.ts';
import { initPopup } from '../src/popup/index.ts';
import { REASONING_OPTIONS, resetApiKeyVisibilityElements } from '../src/popup/openai-section.ts';
import { SETTINGS_PANEL_CSS } from '../src/popup/panel-styles.ts';
import { bindSettingsPanel, buildSettingsPanelElement, getSelectValue, setSelectValue } from '../src/popup/panel-ui.ts';
import type { PanelStorageChangeListener } from '../src/popup/panel-ui.ts';
import type { ExtensionMessage, ExtensionResponse } from '../src/shared/messages.ts';
import type { OfflinePackController } from '../src/shared/offline-languages.ts';
import {
  EMPTY_OPENAI_MODELS_STORE,
  MAX_OPENAI_LISTED_MODELS,
  MAX_OPENAI_MODEL_PROFILES,
  OPENAI_PRESET_ENDPOINTS,
} from '../src/shared/openai-config.ts';
import type { OpenAIModelProfile, OpenAIModelsStore } from '../src/shared/openai-config.ts';
import { STORAGE_KEYS } from '../src/shared/storage.ts';
import type { PanelTheme, StorageAreaLike } from '../src/shared/storage.ts';

const rootDir = resolve(import.meta.dirname, '..');
const popupHtml = readFileSync(resolve(rootDir, 'src/popup/popup.html'), 'utf8');
const popupCss = readFileSync(resolve(rootDir, 'src/popup/popup.css'), 'utf8');
const openaiSectionSource = readFileSync(resolve(rootDir, 'src/popup/openai-section.ts'), 'utf8');
const panelUiSource = readFileSync(resolve(rootDir, 'src/popup/panel-ui.ts'), 'utf8');

function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function settle(): Promise<void> {
  return new Promise((done) => setImmediate(done));
}

function findEl<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  assert.ok(el, `Expected element matching ${selector}`);
  return el;
}

function createMemoryStorage(initial: Record<string, unknown> = {}) {
  const rows = new Map<string, unknown>(Object.entries(initial));
  const writes: Array<Record<string, unknown>> = [];
  const area: StorageAreaLike = {
    async get(keys) {
      const requested = typeof keys === 'string' ? [keys] : keys;
      return Object.fromEntries(requested.filter((key) => rows.has(key)).map((key) => [key, rows.get(key)]));
    },
    async set(items) {
      writes.push(items);
      for (const [key, value] of Object.entries(items)) {
        rows.set(key, value);
      }
    },
  };
  return { area, rows, writes };
}

function createOfflineStub(): OfflinePackController {
  return {
    async getAvailability(sourceLanguage) {
      return { sourceLanguage, state: 'available', progress: 100 };
    },
    startDownload(sourceLanguage) {
      return { sourceLanguage, state: 'downloading', progress: 0 };
    },
    getSnapshot(sourceLanguage) {
      return { sourceLanguage, state: 'available', progress: 100 };
    },
    subscribe() {
      return () => {};
    },
  };
}

function emitInput(DomEvent: typeof Event, input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new DomEvent('input', { bubbles: true }));
}

function emitKeydown(DomEvent: typeof Event, target: EventTarget, key: string): Event {
  const event = new DomEvent('keydown', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'key', { value: key });
  target.dispatchEvent(event);
  return event;
}

function makeProfile(id: string, overrides: Partial<OpenAIModelProfile> = {}): OpenAIModelProfile {
  return {
    id,
    name: `模型 ${id}`,
    baseUrl: 'https://api.example.test/v1',
    apiKey: `sk-test-${id}`,
    model: `model-${id}`,
    reasoning: 'off',
    ...overrides,
  };
}

test('V2 static guards: 520px shell, soft slate-dark tokens, anti-clipping, no prototype chrome, no V1 dead code', () => {
  assert.equal(popupCss.replace(/\r\n/g, '\n').trim(), SETTINGS_PANEL_CSS.replace(/\r\n/g, '\n').trim());
  assert.doesNotMatch(popupHtml, /proto-bar|mock-x-backdrop|window-chrome/);
  assert.doesNotMatch(popupCss, /data:image\/svg\+xml/i);
  assert.doesNotMatch(popupCss, /light-dark\s*\(/i);
  assert.doesNotMatch(popupCss, /:root:has\s*\(/i);

  assert.match(popupCss, /width:\s*min\(520px,\s*calc\(100vw - 24px\)\)/);
  assert.match(popupCss, /--shell-bg:\s*#131924;/);
  assert.match(popupCss, /--surface:\s*#1b2332;/);
  assert.match(popupCss, /--control-bg:\s*#232e41;/);
  assert.match(popupCss, /\.toast\s*\{[^}]*top:\s*16px;/s);
  assert.match(popupCss, /\.toast\.is-error\s*\{[^}]*background:\s*#991b1b;/s);
  assert.match(popupCss, /\.ext-shell\s*\{[^}]*overflow:\s*visible;/s);
  assert.match(popupCss, /\.shell-bg-clip\s*\{[^}]*overflow:\s*hidden;/s);
  assert.match(popupCss, /\.paper-tooltip\s*\{[^}]*right:\s*0;/s);
  assert.match(popupCss, /\.model-item:last-child\s+\.popconfirm\s*\{[^}]*bottom:\s*calc\(100% \+ 6px\);/s);

  // V1 auto-save state machine dead code must be completely gone.
  for (const deadSymbol of [
    'PendingFlushDraft',
    'assemblePayload',
    'debounceTimer',
    'pendingFlushAfterLoad',
    'OPENAI_SAVE_DEBOUNCE_MS',
  ]) {
    assert.equal(openaiSectionSource.includes(deadSymbol), false, `Dead V1 symbol ${deadSymbol} must be removed`);
  }

  // Closed Shadow DOM tab keyboard navigation must not depend on document.activeElement.
  const panelUiCodeOnly = panelUiSource.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/g, '');
  assert.equal(panelUiCodeOnly.includes('document.activeElement'), false);
  assert.match(panelUiCodeOnly, /closest\?\.\('\[role="tab"\]'\)/);

  // Models tab subtitle must match exact approved copy.
  assert.match(popupHtml, /仅在手动触发大模型翻译时调用，日常刷推绝不消耗额度/);
  assert.match(openaiSectionSource, /仅在手动触发大模型翻译时调用，日常刷推绝不消耗额度/);
});

test('dual tabs switch via click, goto button, beforematch, and closed Shadow DOM keyboard navigation', async () => {
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const panel = buildSettingsPanelElement(doc, { mode: 'modal' });
  doc.body.append(panel);

  const handle = await bindSettingsPanel(panel, {
    mode: 'modal',
    offlinePacks: null,
    sendMessage: async (message) => {
      if (message.type === 'GET_ENABLED') return { ok: true, enabled: true };
      if (message.type === 'GET_BATCH_SIZE') return { ok: true, batchSize: 20 };
      if (message.type === 'GET_THEME') return { ok: true, theme: 'system' };
      if (message.type === 'GET_OPENAI_MODELS') return { ok: true, openaiModels: EMPTY_OPENAI_MODELS_STORE };
      return null;
    },
  });

  const tabGeneral = findEl<HTMLButtonElement>(panel, '#tab-general');
  const tabModels = findEl<HTMLButtonElement>(panel, '#tab-models');
  const panelGeneral = findEl<HTMLElement>(panel, '#panel-general');
  const panelModels = findEl<HTMLElement>(panel, '#panel-models');
  const gotoBtn = findEl<HTMLButtonElement>(panel, '#goto-models-btn');

  assert.equal(tabGeneral.getAttribute('aria-selected'), 'true');
  assert.equal(tabModels.getAttribute('aria-selected'), 'false');
  assert.equal(panelGeneral.hasAttribute('hidden'), false);
  assert.equal(panelModels.getAttribute('hidden'), 'until-found');

  // Click summary strip shortcut -> 模型 tab.
  gotoBtn.click();
  assert.equal(tabModels.getAttribute('aria-selected'), 'true');
  assert.equal(panelModels.hasAttribute('hidden'), false);
  assert.equal(panelGeneral.getAttribute('hidden'), 'until-found');

  // Find-in-page beforematch on hidden 常规 tab reveals it.
  panelGeneral.dispatchEvent(new DomEvent('beforematch'));
  assert.equal(tabGeneral.getAttribute('aria-selected'), 'true');
  assert.equal(panelGeneral.hasAttribute('hidden'), false);
  assert.equal(panelModels.getAttribute('hidden'), 'until-found');

  // Keyboard navigation works via event.target.closest('[role="tab"]') even from child span & without document.activeElement.
  const generalSpan = findEl(tabGeneral, 'span');
  const rightEvt = emitKeydown(DomEvent, generalSpan, 'ArrowRight');
  assert.equal(rightEvt.defaultPrevented, true);
  assert.equal(tabModels.getAttribute('aria-selected'), 'true');
  assert.equal(tabModels.getAttribute('tabindex'), '0');
  assert.equal(tabGeneral.getAttribute('tabindex'), '-1');

  emitKeydown(DomEvent, tabModels, 'ArrowLeft');
  assert.equal(tabGeneral.getAttribute('aria-selected'), 'true');

  emitKeydown(DomEvent, tabGeneral, 'End');
  assert.equal(tabModels.getAttribute('aria-selected'), 'true');

  emitKeydown(DomEvent, tabModels, 'Home');
  assert.equal(tabGeneral.getAttribute('aria-selected'), 'true');

  // Unhandled key does not preventDefault.
  const tabEvt = emitKeydown(DomEvent, tabGeneral, 'Tab');
  assert.equal(tabEvt.defaultPrevented, false);

  handle.dispose();
});

test('three-state theme persists via SET_THEME, reverts on explicit failure, syncs storage.onChanged and matchMedia', async () => {
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;

  let systemDark = false;
  const mqListeners = new Set<() => void>();
  const storageListeners = new Set<PanelStorageChangeListener>();
  const setThemeCalls: PanelTheme[] = [];
  const fallbackThemeWrites: PanelTheme[] = [];
  let themeWriteMode: 'ok' | 'fail' | 'null' = 'ok';

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    win: {
      matchMedia(query) {
        if (query === '(prefers-color-scheme: dark)') {
          return {
            get matches() {
              return systemDark;
            },
            addEventListener(_type, listener) {
              mqListeners.add(listener);
            },
            removeEventListener(_type, listener) {
              mqListeners.delete(listener);
            },
          };
        }
        return { matches: false };
      },
    },
    addStorageChangeListener: (listener) => storageListeners.add(listener),
    removeStorageChangeListener: (listener) => storageListeners.delete(listener),
    writePanelThemeFn: async (theme) => {
      fallbackThemeWrites.push(theme);
    },
    sendMessage: async (message) => {
      if (message.type === 'GET_ENABLED') return { ok: true, enabled: true };
      if (message.type === 'GET_BATCH_SIZE') return { ok: true, batchSize: 20 };
      if (message.type === 'GET_THEME') return { ok: true, theme: 'system' };
      if (message.type === 'GET_OPENAI_MODELS') return { ok: true, openaiModels: EMPTY_OPENAI_MODELS_STORE };
      if (message.type === 'SET_THEME') {
        setThemeCalls.push(message.theme);
        if (themeWriteMode === 'fail') return { ok: false, error: 'IO_FAIL' };
        if (themeWriteMode === 'null') return null;
        return { ok: true, theme: message.theme };
      }
      return null;
    },
  });
  await settle();

  const themeDesc = findEl(doc, '#theme-desc');
  const btnSystem = findEl<HTMLButtonElement>(doc, '#theme-btn-system');
  const btnLight = findEl<HTMLButtonElement>(doc, '#theme-btn-light');
  const btnDark = findEl<HTMLButtonElement>(doc, '#theme-btn-dark');
  const toast = findEl(doc, '#xat-toast');

  assert.equal(doc.documentElement.hasAttribute('data-theme'), false);
  assert.equal(themeDesc.textContent, '跟随系统（当前浅色）');

  // OS dark-mode change refreshes description while in system mode.
  systemDark = true;
  for (const listener of mqListeners) listener();
  assert.equal(themeDesc.textContent, '跟随系统（当前深色）');

  // Clicking 深色 fixes data-theme="dark" and persists.
  btnDark.click();
  await settle();
  assert.deepEqual(setThemeCalls, ['dark']);
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(btnDark.getAttribute('aria-pressed'), 'true');
  assert.equal(btnSystem.getAttribute('aria-pressed'), 'false');
  assert.equal(themeDesc.textContent, '已固定为柔和深色');

  // Clicking already active button does not send duplicate SET_THEME.
  btnDark.click();
  await settle();
  assert.deepEqual(setThemeCalls, ['dark']);

  // Explicit { ok: false } reverts UI to dark without fallback write.
  themeWriteMode = 'fail';
  btnLight.click();
  await settle();
  assert.deepEqual(fallbackThemeWrites, []);
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(btnDark.getAttribute('aria-pressed'), 'true');
  assert.equal(toast.classList.contains('is-error'), true);

  // Disconnected SW (null) uses writePanelThemeFn fallback.
  themeWriteMode = 'null';
  btnLight.click();
  await settle();
  assert.deepEqual(fallbackThemeWrites, ['light']);
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(themeDesc.textContent, '已固定为浅色');

  // Cross-window storage.onChanged ignores non-local / invalid values and syncs valid theme.
  for (const listener of storageListeners) {
    listener({ [STORAGE_KEYS.THEME]: { newValue: 'dark' } }, 'sync');
    listener({ [STORAGE_KEYS.THEME]: { newValue: 'sepia' } }, 'local');
  }
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');

  for (const listener of storageListeners) {
    listener({ [STORAGE_KEYS.THEME]: { newValue: 'system' } }, 'local');
  }
  assert.equal(doc.documentElement.hasAttribute('data-theme'), false);
  assert.equal(themeDesc.textContent, '跟随系统（当前深色）');

  assert.equal(mqListeners.size, 1);
  handle.dispose();
  assert.equal(mqListeners.size, 0);
  assert.equal(storageListeners.size, 0);
});

test('settings-modal persists explicit light/dark across reopen without overwriting host meta color-scheme', async () => {
  const parsed = parseHTML(
    '<!doctype html><html><head><meta name="color-scheme" content="dark"></head><body></body></html>',
  );
  const doc = parsed.document as unknown as Document;
  const hostMeta = findEl<HTMLMetaElement>(doc, 'meta[name="color-scheme"]');
  const { area } = createMemoryStorage({
    [STORAGE_KEYS.ENABLED]: true,
    [STORAGE_KEYS.BATCH_SIZE]: 20,
    [STORAGE_KEYS.THEME]: 'light',
  });
  const storageListeners = new Set<PanelStorageChangeListener>();
  let mountedRoot: ParentNode | null = null;
  let hostBg = 'rgb(0, 0, 0)'; // Host x.com is pitch dark.

  const modal = createSettingsModal(createOfflineStub(), {
    doc,
    win: {
      getComputedStyle: () => ({ backgroundColor: hostBg }),
      matchMedia: () => ({ matches: true }),
    },
    onMountRoot: (root) => {
      mountedRoot = root;
    },
    addStorageChangeListener: (listener) => storageListeners.add(listener),
    removeStorageChangeListener: (listener) => storageListeners.delete(listener),
    sendMessage: (message) => handleMessage(message, area),
  });

  modal.open();
  await settle();
  assert.ok(mountedRoot);
  const dialog = findEl<HTMLDialogElement>(mountedRoot, 'dialog.xat-modal-dialog');

  // Loaded persisted theme is explicit 'light' even though host x.com is black.
  assert.equal(dialog.getAttribute('data-theme'), 'light');
  assert.equal(hostMeta.getAttribute('content'), 'dark');
  assert.equal(doc.documentElement.hasAttribute('data-theme'), false);

  // Close and reopen: MUST NOT overwrite explicit 'light' with host detectTheme('dark').
  modal.close();
  modal.open();
  assert.equal(dialog.getAttribute('data-theme'), 'light');
  await settle();
  assert.equal(dialog.getAttribute('data-theme'), 'light');

  // Switch via cross-window storage.onChanged to 'dark', verify instant update and host untouched.
  await area.set({ [STORAGE_KEYS.THEME]: 'dark' });
  for (const listener of storageListeners) {
    listener({ [STORAGE_KEYS.THEME]: { newValue: 'dark' } }, 'local');
  }
  assert.equal(dialog.getAttribute('data-theme'), 'dark');
  hostBg = 'rgb(255, 255, 255)';
  modal.close();
  modal.open();
  assert.equal(dialog.getAttribute('data-theme'), 'dark');

  // Switch to 'system': now follows host detectTheme('light').
  findEl<HTMLButtonElement>(mountedRoot, '#theme-btn-system').click();
  await settle();
  assert.equal(dialog.getAttribute('data-theme'), 'light');
  assert.equal(hostMeta.getAttribute('content'), 'dark');
  assert.equal(doc.documentElement.hasAttribute('data-theme'), false);

  modal.dispose();
  assert.equal(storageListeners.size, 0);
});

test('batch size stepper removes 200 cap, floors at 1, and clamps safely at Number.MAX_SAFE_INTEGER', async () => {
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;
  const { area, rows } = createMemoryStorage({
    [STORAGE_KEYS.ENABLED]: true,
    [STORAGE_KEYS.BATCH_SIZE]: 3,
  });

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    sendMessage: (message) => handleMessage(message, area),
  });
  await settle();

  const input = findEl<HTMLInputElement>(doc, '#batch-size-input');
  const decBtn = findEl<HTMLButtonElement>(doc, '#batch-dec-btn');
  const incBtn = findEl<HTMLButtonElement>(doc, '#batch-inc-btn');

  decBtn.click();
  await settle();
  assert.equal(input.value, '1');
  assert.equal(rows.get(STORAGE_KEYS.BATCH_SIZE), 1);

  // Above 200 must work with zero artificial 200 cap.
  emitInput(DomEvent, input, '200');
  await settle();
  incBtn.click();
  await settle();
  assert.equal(input.value, '205');
  assert.equal(rows.get(STORAGE_KEYS.BATCH_SIZE), 205);

  incBtn.click();
  await settle();
  assert.equal(input.value, '210');
  assert.equal(rows.get(STORAGE_KEYS.BATCH_SIZE), 210);

  // Safe integer ceiling check.
  emitInput(DomEvent, input, String(Number.MAX_SAFE_INTEGER - 2));
  await settle();
  incBtn.click();
  await settle();
  assert.equal(input.value, String(Number.MAX_SAFE_INTEGER));
  assert.equal(rows.get(STORAGE_KEYS.BATCH_SIZE), Number.MAX_SAFE_INTEGER);
  assert.equal(Number.isSafeInteger(rows.get(STORAGE_KEYS.BATCH_SIZE)), true);

  handle.dispose();
});

test('multi-model CRUD: presets from shared constant, activate via click/keyboard, edit, Popconfirm outside-click & delete without red button, 20-item limit', async () => {
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;
  const { area, rows } = createMemoryStorage({
    [STORAGE_KEYS.ENABLED]: true,
    [STORAGE_KEYS.BATCH_SIZE]: 20,
  });

  let idSeq = 0;
  const handle = await bindSettingsPanel(doc, {
    mode: 'modal',
    offlinePacks: null,
    generateProfileId: () => {
      idSeq += 1;
      return `m-${idSeq}`;
    },
    sendMessage: (message) => handleMessage(message, area),
  });
  await settle();

  assert.equal(findEl(doc, '#models-count-badge').textContent, '0');
  assert.equal(findEl(doc, '#summary-model-name').textContent, '未配置模型');
  assert.equal(findEl(doc, '#summary-model-param').textContent, '仅免费层');

  findEl<HTMLButtonElement>(doc, '#tab-models').click();
  assert.equal(findEl(doc, '#models-empty').hidden, false);

  // Add first model via quick-fill preset imported from OPENAI_PRESET_ENDPOINTS.
  findEl<HTMLButtonElement>(doc, '#empty-add-btn').click();
  const deepseekPreset = OPENAI_PRESET_ENDPOINTS[0];
  findEl<HTMLButtonElement>(doc, `button.preset-pill[data-preset-id="${deepseekPreset.id}"]`).click();

  const card1 = findEl(doc, '.editor-card');
  const url1 = findEl<HTMLInputElement>(card1, 'input[name="model-base-url"]');
  const key1 = findEl<HTMLInputElement>(card1, 'input[name="model-api-key"]');
  const mdl1 = findEl<HTMLInputElement>(card1, 'input[name="model-id"]');
  const name1 = findEl<HTMLInputElement>(card1, 'input[name="model-display-name"]');
  const rsn1 = findEl<HTMLSelectElement>(card1, 'select[name="model-reasoning"]');
  assert.equal(url1.value, deepseekPreset.baseUrl);
  assert.equal(mdl1.value, deepseekPreset.defaultModel);
  assert.equal(name1.value, deepseekPreset.defaultName);
  assert.equal(getSelectValue(rsn1, 'default'), deepseekPreset.defaultReasoning);

  emitInput(DomEvent, key1, 'sk-deepseek-unit-test');
  findEl<HTMLButtonElement>(card1, 'button[data-action="save-model"]').click();
  await settle();

  assert.equal(findEl(doc, '#models-count-badge').textContent, '1');
  assert.equal(findEl(doc, '#summary-model-name').textContent, deepseekPreset.defaultName);
  assert.equal(findEl(doc, '#summary-model-param').textContent, '关闭思考');
  assert.equal(findEl(doc, '#goto-models-btn').textContent, '去切换 →');

  // Add second model (OpenAI preset with medium reasoning).
  findEl<HTMLButtonElement>(doc, '#add-model-btn').click();
  const openaiPreset = OPENAI_PRESET_ENDPOINTS[1];
  findEl<HTMLButtonElement>(doc, `button.preset-pill[data-preset-id="${openaiPreset.id}"]`).click();
  const card2 = findEl(doc, '.editor-card');
  emitInput(DomEvent, findEl<HTMLInputElement>(card2, 'input[name="model-api-key"]'), 'sk-openai-unit-test');
  setSelectValue(findEl<HTMLSelectElement>(card2, 'select[name="model-reasoning"]'), 'medium');
  findEl<HTMLButtonElement>(card2, 'button[data-action="save-model"]').click();
  await settle();

  assert.equal(findEl(doc, '#models-count-badge').textContent, '2');
  const items = [...doc.querySelectorAll<HTMLElement>('.model-item')];
  assert.equal(items.length, 2);
  assert.equal(items[0].getAttribute('data-active'), 'true');
  assert.equal(items[1].getAttribute('data-active'), 'false');

  // Activate second model via keyboard Enter.
  const secondSelectArea = findEl(items[1], '.model-select-area');
  emitKeydown(DomEvent, secondSelectArea, 'Enter');
  await settle();
  assert.equal((rows.get(STORAGE_KEYS.OPENAI_MODELS) as OpenAIModelsStore).activeId, 'm-2');
  assert.equal(findEl(doc, '#summary-model-name').textContent, openaiPreset.defaultName);
  assert.equal(findEl(doc, '#summary-model-param').textContent, '中推理');

  // Open edit on row 1, then open Popconfirm on row 2, then click outside on panel root -> Popconfirm closes WITHOUT wiping row 1's draft!
  findEl<HTMLButtonElement>(items[0], 'button[data-action="edit-model"]').click();
  const edit1 = findEl(doc, '.editor-card');
  const edit1Name = findEl<HTMLInputElement>(edit1, 'input[name="model-display-name"]');
  emitInput(DomEvent, edit1Name, '保留中的草稿');

  const row2DelBtn = findEl<HTMLButtonElement>(doc.querySelectorAll('.model-item')[1], 'button[data-action="delete-model"]');
  row2DelBtn.click();
  const pop2 = findEl<HTMLElement>(doc.querySelectorAll('.model-item')[1], '.popconfirm');
  assert.equal(pop2.hidden, false);

  // Confirm button uses slate pebble .btn-primary (zero red danger class).
  const pop2Confirm = findEl<HTMLButtonElement>(pop2, 'button[data-action="popconfirm-confirm"]');
  assert.equal(pop2Confirm.classList.contains('btn-primary'), true);
  assert.equal(/danger|red|destructive/i.test(pop2Confirm.className), false);

  // Outside click on header inside panel root dismisses Popconfirm without rebuilding editor.
  findEl(doc, '#openai-config-title').dispatchEvent(new DomEvent('click', { bubbles: true }));
  assert.equal(pop2.hidden, true);
  assert.equal(findEl<HTMLInputElement>(doc, '.editor-card input[name="model-display-name"]').value, '保留中的草稿');

  // Confirm delete of active model m-2 while editing m-1 -> m-1 promoted active & m-1 draft still alive.
  row2DelBtn.click();
  pop2Confirm.click();
  await settle();
  assert.equal((rows.get(STORAGE_KEYS.OPENAI_MODELS) as OpenAIModelsStore).activeId, 'm-1');
  assert.equal(findEl<HTMLInputElement>(doc, '.editor-card input[name="model-display-name"]').value, '保留中的草稿');

  // Save edited m-1.
  findEl<HTMLButtonElement>(doc, '.editor-card button[data-action="save-model"]').click();
  await settle();
  assert.equal(findEl(doc, '#summary-model-name').textContent, '保留中的草稿');

  // Delete last model -> empty state returns.
  findEl<HTMLButtonElement>(doc, '.model-item button[data-action="delete-model"]').click();
  findEl<HTMLButtonElement>(doc, '.popconfirm button[data-action="popconfirm-confirm"]').click();
  await settle();
  assert.equal(doc.querySelectorAll('.model-item').length, 0);
  assert.equal(findEl(doc, '#models-empty').hidden, false);
  handle.dispose();

  // 20-model cap disables add button.
  const fullProfiles = Array.from({ length: MAX_OPENAI_MODEL_PROFILES }, (_, i) => makeProfile(`p${i + 1}`));
  const fullDoc = parseHTML(popupHtml).document as unknown as Document;
  const fullHandle = await bindSettingsPanel(fullDoc, {
    mode: 'window',
    offlinePacks: null,
    sendMessage: async (message) => {
      if (message.type === 'GET_ENABLED') return { ok: true, enabled: true };
      if (message.type === 'GET_BATCH_SIZE') return { ok: true, batchSize: 20 };
      if (message.type === 'GET_THEME') return { ok: true, theme: 'system' };
      if (message.type === 'GET_OPENAI_MODELS') {
        return { ok: true, openaiModels: { version: 2, activeId: 'p1', profiles: fullProfiles } };
      }
      return null;
    },
  });
  await settle();
  assert.equal(findEl<HTMLButtonElement>(fullDoc, '#add-model-btn').disabled, true);
  fullHandle.dispose();
});

test('GET /models picker filters chat models, toggles show-all, searches, discards stale listSeq, auto-expands when chatCount===0, and shows truncation hint', async () => {
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const listGates: Array<{ baseUrl: string; gate: ReturnType<typeof deferred<ExtensionResponse>> }> = [];
  const permOrigins: string[] = [];

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    requestHostPermissionFn: async (origin) => {
      permOrigins.push(origin);
      return true;
    },
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') return Promise.resolve({ ok: true, openaiModels: EMPTY_OPENAI_MODELS_STORE });
      if (message.type === 'LIST_OPENAI_MODELS') {
        const gate = deferred<ExtensionResponse>();
        listGates.push({ baseUrl: message.baseUrl, gate });
        return gate.promise;
      }
      return Promise.resolve(null);
    },
  });
  await settle();

  findEl<HTMLButtonElement>(doc, '#tab-models').click();
  findEl<HTMLButtonElement>(doc, '#empty-add-btn').click();
  const card = findEl(doc, '.editor-card');
  const urlInput = findEl<HTMLInputElement>(card, 'input[name="model-base-url"]');
  const keyInput = findEl<HTMLInputElement>(card, 'input[name="model-api-key"]');
  const modelInput = findEl<HTMLInputElement>(card, 'input[name="model-id"]');
  const fetchBtn = findEl<HTMLButtonElement>(card, 'button[data-action="fetch-models"]');
  const picker = findEl<HTMLElement>(card, '.model-picker-panel');
  const search = findEl<HTMLInputElement>(card, '.picker-search');
  const toggleAll = findEl<HTMLButtonElement>(card, '.picker-toggle-btn');
  const truncatedHint = findEl<HTMLElement>(card, '.picker-truncated-hint');
  const feedback = findEl<HTMLElement>(card, '.editor-feedback');

  // Empty fields -> validation error, zero permission request, zero sendMessage.
  fetchBtn.click();
  assert.deepEqual(permOrigins, []);
  assert.equal(listGates.length, 0);
  assert.equal(feedback.classList.contains('is-error'), true);

  // Control char '\n' in baseUrl reports invalid (not missing).
  emitInput(DomEvent, urlInput, '\n');
  emitInput(DomEvent, keyInput, 'sk-valid');
  fetchBtn.click();
  assert.match(feedback.textContent ?? '', /控制字符|换行/u);
  assert.deepEqual(permOrigins, []);

  // Trigger fetch #1 for old.example, then edit urlInput to new.example (invalidates fetch #1 via listSeq) and trigger fetch #2.
  emitInput(DomEvent, urlInput, 'https://old.example/v1');
  fetchBtn.click();
  assert.deepEqual(permOrigins, ['https://old.example/*']); // Synchronous user gesture!
  await settle();
  assert.equal(listGates.length, 1);

  emitInput(DomEvent, urlInput, 'https://new.example/v1');
  assert.equal(fetchBtn.disabled, false);
  fetchBtn.click();
  assert.deepEqual(permOrigins, ['https://old.example/*', 'https://new.example/*']);
  await settle();
  assert.equal(listGates.length, 2);

  // Resolve fetch #2 first (with mixed chat + non-chat + truncated: true).
  listGates[1].gate.resolve({
    ok: true,
    openaiModelList: {
      models: [
        { id: 'gpt-5.2', chat: true },
        { id: 'gpt-4o-mini', chat: true },
        { id: 'text-embedding-3-small', chat: false },
        { id: 'whisper-1', chat: false },
      ],
      truncated: true,
    },
  });
  await settle();

  // Late stale fetch #1 arrives afterward -> MUST be discarded!
  listGates[0].gate.resolve({
    ok: true,
    openaiModelList: { models: [{ id: 'stale-old-model', chat: true }] },
  });
  await settle();

  assert.equal(picker.hidden, false);
  assert.equal(picker.getAttribute('data-show-all'), 'false');
  assert.equal(truncatedHint.hidden, false);
  assert.equal(truncatedHint.textContent, `仅展示前 ${MAX_OPENAI_LISTED_MODELS} 个，可直接手动输入模型名`);
  assert.deepEqual(
    [...card.querySelectorAll('.picker-option')].map((el) => el.getAttribute('data-model-option')),
    ['gpt-5.2', 'gpt-4o-mini'],
  );

  // Toggle 显示全部 -> shows all 4 including 非翻译 tags.
  assert.equal(toggleAll.textContent, '显示全部 (4)');
  toggleAll.click();
  assert.equal(picker.getAttribute('data-show-all'), 'true');
  assert.equal(card.querySelectorAll('.picker-option').length, 4);
  assert.equal(card.querySelectorAll('.picker-tag').length, 2);

  // Search filter + select option fills modelInput and closes picker.
  emitInput(DomEvent, search, '5.2');
  const filtered = [...card.querySelectorAll<HTMLButtonElement>('.picker-option')];
  assert.equal(filtered.length, 1);
  filtered[0].click();
  assert.equal(modelInput.value, 'gpt-5.2');
  assert.equal(picker.hidden, true);

  // models.length > 0 && chatCount === 0 -> auto-expands 显示全部!
  fetchBtn.click();
  await settle();
  listGates[2].gate.resolve({
    ok: true,
    openaiModelList: {
      models: [
        { id: 'text-embedding-3-large', chat: false },
        { id: 'tts-1', chat: false },
      ],
      truncated: false,
    },
  });
  await settle();
  assert.equal(picker.getAttribute('data-show-all'), 'true');
  assert.equal(truncatedHint.hidden, true);
  assert.equal(card.querySelectorAll('.picker-option').length, 2);

  // Empty models list shows manual input fallback message.
  fetchBtn.click();
  await settle();
  listGates[3].gate.resolve({ ok: true, openaiModelList: { models: [] } });
  await settle();
  assert.match(findEl(card, '.picker-empty').textContent ?? '', /手动输入/u);

  handle.dispose();
});

test('pure-Chinese 6-level reasoning select contains zero English param names, handles unsupported errors, and quick-test uses sync user gesture + skipSave:true', async () => {
  assert.deepEqual(
    REASONING_OPTIONS.map((o) => [o.value, o.label]),
    [
      ['default', '默认（跟随模型）'],
      ['off', '关闭思考'],
      ['minimal', '极低'],
      ['low', '低'],
      ['medium', '中'],
      ['high', '高'],
    ],
  );

  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const profile = makeProfile('ds', { name: 'DeepSeek 极速', model: 'deepseek-flash', reasoning: 'off' });
  const sent: ExtensionMessage[] = [];
  let nextError: ExtensionResponse | null = null;

  // Test modal mode sync user gesture for BOTH LIST_OPENAI_MODELS and row quick-test.
  const handle = await bindSettingsPanel(doc, {
    mode: 'modal',
    offlinePacks: null,
    sendMessage(message) {
      sent.push(message);
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') {
        return Promise.resolve({ ok: true, openaiModels: { version: 2, activeId: 'ds', profiles: [profile] } });
      }
      if (message.type === 'TEST_OPENAI_CONNECTION') {
        return Promise.resolve(
          nextError ?? { ok: true, openaiTest: { connected: true, baseUrl: profile.baseUrl, model: profile.model } },
        );
      }
      if (message.type === 'LIST_OPENAI_MODELS') {
        return Promise.resolve({ ok: true, openaiModelList: { models: [] } });
      }
      return Promise.resolve(null);
    },
  });
  await settle();
  sent.length = 0;

  // Row quick test in modal mode sends requestPermission:true & skipSave:true synchronously.
  findEl<HTMLButtonElement>(doc, 'button[data-action="quick-test"]').click();
  assert.deepEqual(sent, [
    {
      type: 'TEST_OPENAI_CONNECTION',
      config: {
        baseUrl: profile.baseUrl,
        apiKey: profile.apiKey,
        model: profile.model,
        reasoning: 'off',
      },
      requestPermission: true,
      skipSave: true,
    },
  ]);
  await settle();
  assert.match(findEl(doc, '#models-status-feedback').textContent ?? '', /连接成功/u);

  // Open edit form and verify ZERO English reasoning param names or JSON preview in user-facing UI copy/values.
  findEl<HTMLButtonElement>(doc, 'button[data-action="edit-model"]').click();
  const card = findEl(doc, '.editor-card');
  const renderedHtml = card.outerHTML;
  const renderedHtmlWithoutFillNone = renderedHtml.replace(/\sfill="none"(?=[\s/>])/g, '');
  const forbiddenParamPattern = /\bthinking\b|reasoning_effort|\bnone\b/i;
  assert.equal(/\bthinking\b|reasoning_effort/i.test(renderedHtml), false);
  assert.equal(/\bnone\b/i.test(renderedHtmlWithoutFillNone), false);
  assert.equal(renderedHtml.includes('{"'), false, 'must not render JSON preview strip');

  const visibleText = card.textContent ?? '';
  assert.equal(forbiddenParamPattern.test(visibleText), false);
  assert.equal(visibleText.includes('{"'), false, 'must not render JSON preview strip');

  for (const el of [card, ...card.querySelectorAll('*')]) {
    for (const attr of ['title', 'aria-label', 'placeholder']) {
      const attrVal = el.getAttribute(attr);
      if (attrVal) {
        assert.equal(forbiddenParamPattern.test(attrVal), false, `${attr} must not leak English param name: ${attrVal}`);
        assert.equal(attrVal.includes('{"'), false, `${attr} must not contain JSON preview`);
      }
    }
  }
  for (const tip of [...card.querySelectorAll('[role="tooltip"]')]) {
    assert.equal(forbiddenParamPattern.test(tip.textContent ?? ''), false);
  }

  const select = findEl<HTMLSelectElement>(card, 'select[name="model-reasoning"]');
  for (const option of Array.from(select.options)) {
    assert.equal(forbiddenParamPattern.test(option.value), false, `option value must not leak param name: ${option.value}`);
    assert.equal(forbiddenParamPattern.test(option.textContent ?? ''), false, `option label must not leak param name: ${option.textContent}`);
  }
  assert.deepEqual(
    Array.from(select.options).map((o) => o.textContent),
    ['默认（跟随模型）', '关闭思考', '极低', '低', '中', '高'],
  );

  // Modal LIST_OPENAI_MODELS synchronous dispatch with requestPermission:true.
  sent.length = 0;
  findEl<HTMLButtonElement>(card, 'button[data-action="fetch-models"]').click();
  assert.deepEqual(sent, [
    {
      type: 'LIST_OPENAI_MODELS',
      baseUrl: profile.baseUrl,
      apiKey: profile.apiKey,
      requestPermission: true,
    },
  ]);
  await settle();

  // Structured OPENAI_UNSUPPORTED_THINKING_OFF and OPENAI_UNSUPPORTED_REASONING render cleanly.
  const testBtn = findEl<HTMLButtonElement>(card, 'button[data-action="test-model"]');
  const feedback = findEl(card, '.editor-feedback');

  nextError = {
    ok: false,
    error: 'OPENAI_UNSUPPORTED_THINKING_OFF',
    openaiError: {
      code: 'OPENAI_UNSUPPORTED_THINKING_OFF',
      message: '当前模型不支持关闭思考，建议改选「极低」「低」或「默认」',
    },
  };
  testBtn.click();
  await settle();
  assert.equal(feedback.textContent, '当前模型不支持关闭思考，建议改选「极低」「低」或「默认」');

  setSelectValue(select, 'high');
  nextError = {
    ok: false,
    error: 'OPENAI_UNSUPPORTED_REASONING',
    openaiError: {
      code: 'OPENAI_UNSUPPORTED_REASONING',
      message: '当前模型不支持所选推理强度，建议改选其他档位或「默认」',
    },
  };
  testBtn.click();
  await settle();
  assert.equal(feedback.textContent, '当前模型不支持所选推理强度，建议改选其他档位或「默认」');

  handle.dispose();
});

test('window mode row quick-test requests host permission synchronously and resetApiKeyVisibilityElements handles multiple inputs', async () => {
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const winTarget = new EventTarget();
  const profile = makeProfile('w1', { name: 'Window Model', reasoning: 'low' });
  const events: string[] = [];

  await initPopup({
    doc,
    win: winTarget as unknown as Window,
    offlinePacks: createOfflineStub(),
    requestHostPermissionFn: async (origin) => {
      events.push(`perm:${origin}`);
      return false;
    },
    sendMessage: async (message) => {
      if (message.type === 'GET_ENABLED') return { ok: true, enabled: true };
      if (message.type === 'GET_BATCH_SIZE') return { ok: true, batchSize: 20 };
      if (message.type === 'GET_THEME') return { ok: true, theme: 'system' };
      if (message.type === 'GET_OPENAI_MODELS') {
        return { ok: true, openaiModels: { version: 2, activeId: 'w1', profiles: [profile] } };
      }
      events.push(`msg:${message.type}`);
      return null;
    },
  });
  await settle();

  findEl<HTMLButtonElement>(doc, 'button[data-action="quick-test"]').click();
  assert.deepEqual(events, ['perm:https://api.example.test/*']);
  await settle();
  assert.deepEqual(events, ['perm:https://api.example.test/*']);
  assert.equal(findEl(doc, '#models-status-feedback').textContent, '未授予该模型域名的访问权限，未发起请求');

  // Verify standalone resetApiKeyVisibilityElements resets stable data-xat-secret-* selectors.
  findEl<HTMLButtonElement>(doc, 'button[data-action="edit-model"]').click();
  const input = findEl<HTMLInputElement>(doc, '[data-xat-secret-input="true"]');
  const toggle = findEl<HTMLButtonElement>(doc, '[data-xat-secret-toggle="true"]');
  toggle.click();
  assert.equal(input.getAttribute('type'), 'text');
  resetApiKeyVisibilityElements(doc);
  assert.equal(input.getAttribute('type'), 'password');
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(toggle.getAttribute('aria-label'), '显示密钥');

  winTarget.dispatchEvent(new Event('pagehide'));
});

test('dispose() symmetrically unbinds resize, matchMedia.change, storage.onChanged, and panel root click listeners', async () => {
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  const doc = parsed.document as unknown as Document;
  const panel = buildSettingsPanelElement(doc, { mode: 'modal' });
  doc.body.append(panel);

  let resizeCount = 0;
  let mqCount = 0;
  let storageCount = 0;
  let rootClickCount = 0;
  let rootKeydownCount = 0;

  const origAdd = panel.addEventListener.bind(panel);
  const origRemove = panel.removeEventListener.bind(panel);
  panel.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === 'click') rootClickCount += 1;
    if (type === 'keydown') rootKeydownCount += 1;
    return origAdd(type, listener, options);
  }) as HTMLElement['addEventListener'];
  panel.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
    if (type === 'click') rootClickCount -= 1;
    if (type === 'keydown') rootKeydownCount -= 1;
    return origRemove(type, listener, options);
  }) as HTMLElement['removeEventListener'];

  const handle = await bindSettingsPanel(panel, {
    mode: 'modal',
    offlinePacks: null,
    win: {
      addEventListener(type) {
        if (type === 'resize') resizeCount += 1;
      },
      removeEventListener(type) {
        if (type === 'resize') resizeCount -= 1;
      },
      matchMedia(query) {
        if (query === '(prefers-color-scheme: dark)') {
          return {
            matches: false,
            addEventListener() {
              mqCount += 1;
            },
            removeEventListener() {
              mqCount -= 1;
            },
          };
        }
        return { matches: false };
      },
    },
    addStorageChangeListener() {
      storageCount += 1;
    },
    removeStorageChangeListener() {
      storageCount -= 1;
    },
    sendMessage: async (message) => {
      if (message.type === 'GET_ENABLED') return { ok: true, enabled: true };
      if (message.type === 'GET_BATCH_SIZE') return { ok: true, batchSize: 20 };
      if (message.type === 'GET_THEME') return { ok: true, theme: 'system' };
      if (message.type === 'GET_OPENAI_MODELS') return { ok: true, openaiModels: EMPTY_OPENAI_MODELS_STORE };
      return null;
    },
  });

  assert.equal(resizeCount, 1);
  assert.equal(mqCount, 1);
  assert.equal(storageCount, 1);
  assert.equal(rootClickCount, 1);
  assert.equal(rootKeydownCount, 1);

  handle.dispose();
  assert.equal(resizeCount, 0);
  assert.equal(mqCount, 0);
  assert.equal(storageCount, 0);
  assert.equal(rootClickCount, 0);
  assert.equal(rootKeydownCount, 0);
});

test('r1: !loaded blocks add-model and dual-read load failure shows sanitized error without empty-state spoof', async () => {
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const loadGate = deferred<ExtensionResponse | null>();
  const writes: OpenAIModelsStore[] = [];

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    sendMessage: (message) => {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') return loadGate.promise;
      if (message.type === 'SET_OPENAI_MODELS') {
        writes.push(message.store);
        return Promise.resolve({ ok: true, openaiModels: message.store });
      }
      return Promise.resolve(null);
    },
    readOpenAIModelsStoreFn: async () => {
      throw new Error('RAW_STORAGE_FAIL');
    },
  });

  const addBtn = findEl<HTMLButtonElement>(doc, '#add-model-btn');
  const emptyState = findEl<HTMLElement>(doc, '#models-empty');
  assert.equal(addBtn.disabled, true);
  assert.equal(emptyState.hidden, true);
  addBtn.click();
  assert.equal(doc.querySelector('.editor-card'), null);

  loadGate.resolve(null);
  await settle();
  await settle();

  assert.equal(addBtn.disabled, true);
  assert.equal(emptyState.hidden, true);
  const status = findEl<HTMLElement>(doc, '#models-status-feedback');
  assert.equal(status.classList.contains('is-error'), true);
  assert.equal(status.textContent, '读取模型列表失败，请重新打开设置面板后重试');
  assert.doesNotMatch(status.textContent ?? '', /RAW_STORAGE_FAIL/);
  addBtn.click();
  assert.equal(doc.querySelector('.editor-card'), null);
  assert.equal(writes.length, 0);
  handle.dispose();
});

test('r1: savingEditor/pendingWriteCount blocks concurrent edits and unlocks form on stale fallback outcome', async () => {
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const p1: OpenAIModelProfile = {
    id: 'p1',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test-111',
    model: 'deepseek-chat',
    reasoning: 'default',
  };
  const p2: OpenAIModelProfile = {
    id: 'p2',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-222',
    model: 'gpt-4o-mini',
    reasoning: 'off',
  };
  const saveGate = deferred<ExtensionResponse | null>();
  const sentSaves: OpenAIModelsStore[] = [];
  const fallbackWrites: OpenAIModelsStore[] = [];
  let storageListener: PanelStorageChangeListener | null = null;

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    addStorageChangeListener: (listener) => {
      storageListener = listener;
    },
    removeStorageChangeListener: () => {
      storageListener = null;
    },
    sendMessage: (message) => {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') {
        return Promise.resolve({ ok: true, openaiModels: { version: 2, activeId: 'p1', profiles: [p1, p2] } });
      }
      if (message.type === 'SET_OPENAI_MODELS') {
        sentSaves.push(message.store);
        return saveGate.promise;
      }
      return Promise.resolve(null);
    },
    writeOpenAIModelsStoreFn: async (next) => {
      fallbackWrites.push(next);
      return next;
    },
  });
  await settle();

  const editBtns = [...doc.querySelectorAll<HTMLButtonElement>('button[data-action="edit-model"]')];
  editBtns[0].click();
  const saveBtn = findEl<HTMLButtonElement>(doc, 'button[data-action="save-model"]');
  const cancelBtn = findEl<HTMLButtonElement>(doc, 'button[data-action="cancel-model"]');

  saveBtn.click();
  assert.equal(sentSaves.length, 1);
  assert.equal(saveBtn.disabled, true);
  assert.equal(cancelBtn.disabled, true);

  // Concurrent activate, delete popconfirm, edit, and add are all blocked while saving.
  doc.querySelectorAll<HTMLElement>('.model-select-area')[1].click();
  doc.querySelectorAll<HTMLButtonElement>('button[data-action="delete-model"]')[1].click();
  editBtns[1].click();
  findEl<HTMLButtonElement>(doc, '#add-model-btn').click();
  assert.equal(sentSaves.length, 1);
  assert.equal(doc.querySelectorAll<HTMLElement>('.popconfirm')[1].hidden, true);

  // Remote storage change arrives before SW returns null -> fallback marks save stale and unlocks form.
  assert.ok(storageListener);
  const triggerStorage: PanelStorageChangeListener = storageListener;
  triggerStorage({ [STORAGE_KEYS.OPENAI_MODELS]: { newValue: { version: 2, activeId: 'p2', profiles: [p1, p2] } } }, 'local');
  saveGate.resolve(null);
  await settle();
  await settle();

  assert.equal(fallbackWrites.length, 0);
  const liveSaveBtn = findEl<HTMLButtonElement>(doc, '.editor-card button[data-action="save-model"]');
  const liveCancelBtn = findEl<HTMLButtonElement>(doc, '.editor-card button[data-action="cancel-model"]');
  const liveFeedback = findEl<HTMLElement>(doc, '.editor-card .editor-feedback');
  assert.equal(liveSaveBtn.isConnected, true);
  assert.equal(liveCancelBtn.isConnected, true);
  assert.equal(liveFeedback.isConnected, true);
  assert.equal(liveSaveBtn.disabled, false);
  assert.equal(liveCancelBtn.disabled, false);
  assert.equal(liveFeedback.classList.contains('is-error'), true);
  assert.equal(liveFeedback.textContent, '检测到更新的配置变更，请核对后重试保存');
  handle.dispose();
});

test('r1: testBtn/saveBtn invalidates pending model fetch, finishListModels preserves model invalid state, picker keyboard nav & ellipsis CSS', async () => {
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;
  const listGate = deferred<ExtensionResponse | null>();
  const testGate = deferred<ExtensionResponse | null>();
  const saveGate = deferred<ExtensionResponse | null>();
  const listGateSave = deferred<ExtensionResponse | null>();
  let listCalls = 0;

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    requestHostPermissionFn: async () => true,
    sendMessage: (message) => {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') return Promise.resolve({ ok: true, openaiModels: EMPTY_OPENAI_MODELS_STORE });
      if (message.type === 'LIST_OPENAI_MODELS') {
        listCalls += 1;
        if (listCalls === 1) {
          return Promise.resolve({
            ok: false,
            error: 'OPENAI_NETWORK_ERROR',
            openaiError: { code: 'OPENAI_NETWORK_ERROR', message: '网络连接失败' },
          });
        }
        if (listCalls === 2) {
          return Promise.resolve({
            ok: true,
            openaiModelList: {
              models: [
                { id: 'alpha-very-long-unbroken-model-identifier-0001', chat: true },
                { id: 'beta-model', chat: true },
                { id: 'gamma-model', chat: true },
              ],
              truncated: false,
            },
          });
        }
        return listCalls === 3 ? listGate.promise : listGateSave.promise;
      }
      if (message.type === 'TEST_OPENAI_CONNECTION') return testGate.promise;
      if (message.type === 'SET_OPENAI_MODELS') return saveGate.promise;
      return Promise.resolve(null);
    },
  });
  await settle();

  findEl<HTMLButtonElement>(doc, '#empty-add-btn').click();
  const urlInput = findEl<HTMLInputElement>(doc, 'input[name="model-base-url"]');
  const keyInput = findEl<HTMLInputElement>(doc, 'input[name="model-api-key"]');
  const modelInput = findEl<HTMLInputElement>(doc, 'input[name="model-id"]');
  const fetchBtn = findEl<HTMLButtonElement>(doc, 'button[data-action="fetch-models"]');
  const testBtn = findEl<HTMLButtonElement>(doc, 'button[data-action="test-model"]');
  const saveBtn = findEl<HTMLButtonElement>(doc, 'button[data-action="save-model"]');
  const pickerPanel = findEl<HTMLElement>(doc, '.model-picker-panel');
  const pickerList = findEl<HTMLElement>(doc, '.picker-list');

  urlInput.value = 'https://api.example.test/v1';
  keyInput.value = 'sk-valid-key';
  // Trigger missing model highlight first.
  testBtn.click();
  assert.equal(modelInput.getAttribute('aria-invalid'), 'true');

  // Network error on LIST_OPENAI_MODELS must NOT clear modelInput aria-invalid="true".
  fetchBtn.click();
  await settle();
  await settle();
  assert.equal(modelInput.getAttribute('aria-invalid'), 'true');

  // Fetch models and verify ArrowDown/ArrowUp/Home/End focus navigation on pickerList.
  fetchBtn.click();
  await settle();
  await settle();
  assert.equal(pickerPanel.hidden, false);
  const options = [...pickerList.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  assert.equal(options.length, 3);
  assert.equal(options[0].title, 'alpha-very-long-unbroken-model-identifier-0001');
  assert.equal(options[0].getAttribute('title'), 'alpha-very-long-unbroken-model-identifier-0001');
  const focusedIds: string[] = [];
  for (const opt of options) {
    opt.focus = () => {
      focusedIds.push(opt.getAttribute('data-model-option') ?? '');
    };
  }
  emitKeydown(DomEvent, options[0], 'ArrowDown');
  emitKeydown(DomEvent, options[1], 'End');
  emitKeydown(DomEvent, options[2], 'Home');
  emitKeydown(DomEvent, options[0], 'ArrowUp');
  assert.deepEqual(focusedIds, [
    'beta-model',
    'gamma-model',
    'alpha-very-long-unbroken-model-identifier-0001',
    'gamma-model',
  ]);

  // Start a 3rd pending fetch, then click testBtn -> invalidates fetch and closes picker; stale option click ignored.
  modelInput.value = 'manual-model';
  fetchBtn.click();
  await settle();
  testBtn.click();
  assert.equal(pickerPanel.hidden, true);
  options[1].click();
  assert.equal(modelInput.value, 'manual-model');

  listGate.resolve({
    ok: true,
    openaiModelList: { models: [{ id: 'stale-model', chat: true }], truncated: false },
  });
  await settle();
  assert.equal(pickerPanel.hidden, true);

  testGate.resolve({
    ok: true,
    openaiTest: { connected: true, baseUrl: 'https://api.example.test/v1', model: 'manual-model' },
  });
  await settle();
  await settle();

  // Start a 4th pending fetch, then click saveBtn -> invalidates fetch and blocks stale picker re-open.
  fetchBtn.click();
  await settle();
  saveBtn.click();
  listGateSave.resolve({
    ok: true,
    openaiModelList: { models: [{ id: 'stale-after-save', chat: true }], truncated: false },
  });
  await settle();
  assert.equal(pickerPanel.hidden, true);
  saveGate.resolve({ ok: false, error: 'SAVE_FAIL' });
  await settle();

  // Verify ellipsis CSS rule and SETTINGS_PANEL_CSS LF byte parity.
  assert.match(popupCss, /\.picker-option-id[\s\S]*text-overflow:\s*ellipsis/u);
  assert.equal(SETTINGS_PANEL_CSS.replace(/\r\n/g, '\n'), popupCss.replace(/\r\n/g, '\n'));
  handle.dispose();
});

test('r1: inFlightQuickTestIds survives edit re-render, Escape closes Popconfirm only, goto-models focuses tabModels', async () => {
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;
  const outer = doc.createElement('div');
  const panel = buildSettingsPanelElement(doc, { mode: 'modal' });
  outer.append(panel);
  doc.body.append(outer);

  const profile: OpenAIModelProfile = {
    id: 'q1',
    name: 'QuickModel',
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'sk-quick',
    model: 'gpt-4o-mini',
    reasoning: 'default',
  };
  const testGates: Array<ReturnType<typeof deferred<ExtensionResponse | null>>> = [];
  let probeCalls = 0;

  const handle = await bindSettingsPanel(panel, {
    mode: 'modal',
    offlinePacks: null,
    sendMessage: (message) => {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') {
        return Promise.resolve({ ok: true, openaiModels: { version: 2, activeId: 'q1', profiles: [profile] } });
      }
      if (message.type === 'TEST_OPENAI_CONNECTION') {
        probeCalls += 1;
        const gate = deferred<ExtensionResponse | null>();
        testGates.push(gate);
        return gate.promise;
      }
      return Promise.resolve(null);
    },
  });
  await settle();

  // #goto-models-btn transfers focus to #tab-models.
  const tabModels = findEl<HTMLButtonElement>(panel, '#tab-models');
  let tabModelsFocused = false;
  tabModels.focus = () => {
    tabModelsFocused = true;
  };
  findEl<HTMLButtonElement>(panel, '#goto-models-btn').click();
  assert.equal(tabModelsFocused, true);
  assert.equal(tabModels.getAttribute('aria-selected'), 'true');

  // Start quick-test, click edit to force renderModels(), verify new button remains disabled & blocks duplicate probe.
  findEl<HTMLButtonElement>(panel, 'button[data-action="quick-test"]').click();
  assert.equal(probeCalls, 1);
  findEl<HTMLButtonElement>(panel, 'button[data-action="edit-model"]').click();
  const rebuiltQuickBtn = findEl<HTMLButtonElement>(panel, 'button[data-action="quick-test"]');
  assert.equal(rebuiltQuickBtn.disabled, true);
  assert.equal(rebuiltQuickBtn.getAttribute('aria-busy'), 'true');
  assert.equal(rebuiltQuickBtn.querySelector('.btn-text')?.textContent, '测试中…');
  rebuiltQuickBtn.click();
  assert.equal(probeCalls, 1);

  testGates[0].resolve({
    ok: true,
    openaiTest: { connected: true, baseUrl: 'https://api.example.test/v1', model: 'gpt-4o-mini' },
  });
  await settle();
  const liveQuickBtn = findEl<HTMLButtonElement>(panel, 'button[data-action="quick-test"]');
  assert.equal(liveQuickBtn.isConnected, true);
  assert.equal(liveQuickBtn.disabled, false);
  assert.equal(liveQuickBtn.querySelector('.btn-text')?.textContent, '测试');

  // Clicking inline quick-test again after settle issues a real second probe.
  liveQuickBtn.click();
  assert.equal(probeCalls, 2);
  testGates[1].resolve({
    ok: true,
    openaiTest: { connected: true, baseUrl: 'https://api.example.test/v1', model: 'gpt-4o-mini' },
  });
  await settle();

  // Escape closes Popconfirm with preventDefault + stopPropagation and returns focus to delete button.
  let outerEscapeCount = 0;
  outer.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Escape') {
      outerEscapeCount += 1;
    }
  });
  const delBtn = findEl<HTMLButtonElement>(panel, 'button[data-action="delete-model"]');
  let delBtnFocused = false;
  delBtn.focus = () => {
    delBtnFocused = true;
  };
  delBtn.click();
  const pop = findEl<HTMLElement>(panel, '.popconfirm');
  assert.equal(pop.hidden, false);
  const escEvent = emitKeydown(DomEvent, pop, 'Escape');
  assert.equal(pop.hidden, true);
  assert.equal(escEvent.defaultPrevented, true);
  assert.equal(outerEscapeCount, 0);
  assert.equal(delBtnFocused, true);

  // When no Popconfirm is open, Escape bubbles normally to outer container.
  emitKeydown(DomEvent, panel, 'Escape');
  assert.equal(outerEscapeCount, 1);
  handle.dispose();
});

test('r1: committedTheme rolls back rapid failures, defers storage flash during write, and keeps explicit theme on load failure', async () => {
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const setGates: Array<ReturnType<typeof deferred<ExtensionResponse | null>>> = [];
  let storageListener: PanelStorageChangeListener | null = null;
  let getThemeMode: 'ok' | 'fail' = 'ok';

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    addStorageChangeListener: (listener) => {
      storageListener = listener;
    },
    removeStorageChangeListener: () => {
      storageListener = null;
    },
    readPanelThemeFn: async () => {
      throw new Error('THEME_READ_FAIL');
    },
    sendMessage: (message) => {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_MODELS') return Promise.resolve({ ok: true, openaiModels: EMPTY_OPENAI_MODELS_STORE });
      if (message.type === 'GET_THEME') {
        return getThemeMode === 'ok' ? Promise.resolve({ ok: true, theme: 'light' }) : Promise.resolve(null);
      }
      if (message.type === 'SET_THEME') {
        const gate = deferred<ExtensionResponse | null>();
        setGates.push(gate);
        return gate.promise;
      }
      return Promise.resolve(null);
    },
  });
  await settle();
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');

  // Dual-path loadTheme failure after themeLoaded === true must NOT reset explicit 'light' back to 'system'.
  getThemeMode = 'fail';
  await handle.refresh();
  await settle();
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');

  // Rapid click dark -> system while both writes stay pending and then fail -> rolls back to committed 'light'.
  const darkBtn = findEl<HTMLButtonElement>(doc, 'button[data-theme-choice="dark"]');
  const sysBtn = findEl<HTMLButtonElement>(doc, 'button[data-theme-choice="system"]');
  darkBtn.click();
  sysBtn.click();
  assert.equal(setGates.length, 2);
  assert.equal(doc.documentElement.getAttribute('data-theme'), null);

  // Remote storage.onChanged ('dark', distinct from initial 'light') updates committedTheme without flashing UI.
  assert.ok(storageListener);
  const triggerStorage: PanelStorageChangeListener = storageListener;
  triggerStorage({ [STORAGE_KEYS.THEME]: { newValue: 'dark' } }, 'local');
  assert.equal(doc.documentElement.getAttribute('data-theme'), null);

  setGates[0].resolve({ ok: false, error: 'FAIL_1' });
  await settle();
  assert.equal(doc.documentElement.getAttribute('data-theme'), null);

  setGates[1].resolve({ ok: false, error: 'FAIL_2' });
  await settle();
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(findEl<HTMLButtonElement>(doc, 'button[data-theme-choice="dark"]').getAttribute('aria-pressed'), 'true');
  handle.dispose();
});

test('r2: saving edited model invalidates its in-flight quick-test', async () => {
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const profile = makeProfile('e1', { name: 'Alpha', model: 'old-model' });
  const quickTestGate = deferred<ExtensionResponse | null>();

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    requestHostPermissionFn: async () => true,
    sendMessage: (message) => {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') {
        return Promise.resolve({ ok: true, openaiModels: { version: 2, activeId: 'e1', profiles: [profile] } });
      }
      if (message.type === 'TEST_OPENAI_CONNECTION') return quickTestGate.promise;
      if (message.type === 'SET_OPENAI_MODELS') {
        return Promise.resolve({ ok: true, openaiModels: message.store });
      }
      return Promise.resolve(null);
    },
  });
  await settle();

  findEl<HTMLButtonElement>(doc, 'button[data-action="quick-test"]').click();
  await settle();
  findEl<HTMLButtonElement>(doc, 'button[data-action="edit-model"]').click();
  const modelInput = findEl<HTMLInputElement>(doc, '.editor-card input[name="model-id"]');
  modelInput.value = 'new-model';
  findEl<HTMLButtonElement>(doc, '.editor-card button[data-action="save-model"]').click();
  await settle();
  await settle();

  const quickBtnAfterSave = findEl<HTMLButtonElement>(doc, 'button[data-action="quick-test"]');
  assert.equal(quickBtnAfterSave.disabled, false);
  assert.equal(quickBtnAfterSave.querySelector('.btn-text')?.textContent, '测试');

  // Resolving the obsolete quick-test must not report success against the newly saved config.
  quickTestGate.resolve({
    ok: true,
    openaiTest: { connected: true, baseUrl: profile.baseUrl, model: 'old-model' },
  });
  await settle();
  const status = findEl<HTMLElement>(doc, '#models-status-feedback');
  assert.equal(status.classList.contains('is-success'), false);
  assert.equal(status.textContent, '');
  assert.doesNotMatch(findEl<HTMLElement>(doc, '#xat-toast').textContent ?? '', /连接成功/u);
  handle.dispose();
});

test('r2: stale activateProfile re-renders updated list DOM and shows neutral hint', async () => {
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const p1 = makeProfile('s1', { name: 'One' });
  const p2 = makeProfile('s2', { name: 'Two' });
  const p3 = makeProfile('s3', { name: 'Three' });
  const activateGate = deferred<ExtensionResponse | null>();
  const fallbackWrites: OpenAIModelsStore[] = [];
  let storageListener: PanelStorageChangeListener | null = null;

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    addStorageChangeListener: (listener) => {
      storageListener = listener;
    },
    removeStorageChangeListener: () => {
      storageListener = null;
    },
    sendMessage: (message) => {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') {
        return Promise.resolve({ ok: true, openaiModels: { version: 2, activeId: 's1', profiles: [p1, p2] } });
      }
      if (message.type === 'SET_OPENAI_MODELS') return activateGate.promise;
      return Promise.resolve(null);
    },
    writeOpenAIModelsStoreFn: async (next) => {
      fallbackWrites.push(next);
      return next;
    },
  });
  await settle();

  doc.querySelectorAll<HTMLElement>('.model-select-area')[1].click();
  assert.ok(storageListener);
  const triggerStorage: PanelStorageChangeListener = storageListener;
  triggerStorage({ [STORAGE_KEYS.OPENAI_MODELS]: { newValue: { version: 2, activeId: 's3', profiles: [p1, p3] } } }, 'local');

  activateGate.resolve(null);
  await settle();
  await settle();

  assert.equal(fallbackWrites.length, 0);
  assert.equal(doc.querySelector('.model-item[data-model-id="s2"]'), null);
  assert.equal(doc.querySelector('.model-item[data-model-id="s3"]')?.getAttribute('data-active'), 'true');
  assert.equal(findEl<HTMLElement>(doc, '#models-count-badge').textContent, '2');
  assert.equal(findEl<HTMLElement>(doc, '#summary-model-name').textContent, 'Three');
  assert.equal(findEl<HTMLElement>(doc, '#models-status-feedback').textContent, '模型列表已更新，请重新选择启用模型');
  handle.dispose();
});

test('r2: cross-window theme update received during local SET_THEME applies after write settles', async () => {
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const setGates: Array<ReturnType<typeof deferred<ExtensionResponse | null>>> = [];
  let storageListener: PanelStorageChangeListener | null = null;

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    addStorageChangeListener: (listener) => {
      storageListener = listener;
    },
    removeStorageChangeListener: () => {
      storageListener = null;
    },
    sendMessage: (message) => {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_MODELS') return Promise.resolve({ ok: true, openaiModels: EMPTY_OPENAI_MODELS_STORE });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'SET_THEME') {
        const gate = deferred<ExtensionResponse | null>();
        setGates.push(gate);
        return gate.promise;
      }
      return Promise.resolve(null);
    },
  });
  await settle();

  // Panel A switches to dark; while in flight, Panel B persists light via storage.onChanged.
  findEl<HTMLButtonElement>(doc, 'button[data-theme-choice="dark"]').click();
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
  assert.ok(storageListener);
  const triggerStorage: PanelStorageChangeListener = storageListener;
  triggerStorage({ [STORAGE_KEYS.THEME]: { newValue: 'light' } }, 'local');
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');

  // Panel A's stale ok response settles -> pendingRemoteTheme ('light') wins and updates committedTheme.
  setGates[0].resolve({ ok: true, theme: 'dark' });
  await settle();
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(findEl<HTMLButtonElement>(doc, 'button[data-theme-choice="light"]').getAttribute('aria-pressed'), 'true');

  // Subsequent failed local switch rolls back to committed 'light' (not stale 'dark').
  findEl<HTMLButtonElement>(doc, 'button[data-theme-choice="system"]').click();
  setGates[1].resolve({ ok: false, error: 'FAIL_AFTER_REMOTE' });
  await settle();
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');
  handle.dispose();
});
