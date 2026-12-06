import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseHTML } from 'linkedom';

import { handleMessage } from '../src/background/index.ts';
import { createChromeOfflineAdapter } from '../src/content/chrome-offline-adapter.ts';
import { createFreeTierTranslator } from '../src/content/free-tier-translator.ts';
import { createContentController } from '../src/content/index.ts';
import type { ContentControllerDeps } from '../src/content/index.ts';
import { createSettingsModal, SETTINGS_HOST_ID } from '../src/content/settings-modal.ts';
import { initPopup } from '../src/popup/index.ts';
import { SETTINGS_PANEL_CSS } from '../src/popup/panel-styles.ts';
import { bindSettingsPanel, buildSettingsPanelElement, getSelectValue, setSelectValue } from '../src/popup/panel-ui.ts';
import type { ContentCommandResponse } from '../src/shared/messages.ts';
import { PRESET_OFFLINE_LANGUAGES } from '../src/shared/offline-languages.ts';
import type {
  ChromeDownloadProgressEvent,
  ChromeTranslator,
  ChromeTranslatorConstructor,
  OfflinePackController,
  OfflinePackSnapshot,
} from '../src/shared/offline-languages.ts';
import { STORAGE_KEYS } from '../src/shared/storage.ts';
import type { CacheStorageAreaLike } from '../src/shared/storage.ts';

const rootDir = resolve(import.meta.dirname, '..');
const popupHtml = readFileSync(resolve(rootDir, 'src/popup/popup.html'), 'utf8');
const popupCss = readFileSync(resolve(rootDir, 'src/popup/popup.css'), 'utf8');
const panelStylesSource = readFileSync(resolve(rootDir, 'src/popup/panel-styles.ts'), 'utf8');
const panelUiSource = readFileSync(resolve(rootDir, 'src/popup/panel-ui.ts'), 'utf8');
const popupIndexSource = readFileSync(resolve(rootDir, 'src/popup/index.ts'), 'utf8');
const settingsModalSource = readFileSync(resolve(rootDir, 'src/content/settings-modal.ts'), 'utf8');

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

function createMemoryStorage(initial: Record<string, unknown> = {}) {
  const rows = new Map(Object.entries(initial));
  const area: CacheStorageAreaLike = {
    async get(keys) {
      const requested = typeof keys === 'string' ? [keys] : keys ?? [...rows.keys()];
      return Object.fromEntries(requested.filter((key) => rows.has(key)).map((key) => [key, rows.get(key)]));
    },
    async set(items) {
      for (const [key, value] of Object.entries(items)) {
        rows.set(key, value);
      }
    },
    async remove(keys) {
      for (const key of typeof keys === 'string' ? [keys] : keys) {
        rows.delete(key);
      }
    },
    async getKeys() {
      return [...rows.keys()];
    },
  };
  return { area, rows };
}

function createFakeDoc(html = '<!doctype html><html><body></body></html>') {
  const parsed = parseHTML(html);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;
  return { doc, DomEvent };
}

function getModalRoot(host: HTMLElement): ParentNode {
  return host.shadowRoot ?? host;
}

function findEl<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  assert.ok(el, `Expected element matching ${selector}`);
  return el;
}

function createMockOfflineController(overrides: Partial<OfflinePackController> = {}) {
  const snapshots = new Map<string, OfflinePackSnapshot>();
  const listeners = new Set<(snapshot: OfflinePackSnapshot) => void>();
  const started: string[] = [];
  const checked: string[] = [];

  const emit = (snapshot: OfflinePackSnapshot): void => {
    snapshots.set(snapshot.sourceLanguage, snapshot);
    for (const listener of listeners) {
      listener(snapshot);
    }
  };

  const controller: OfflinePackController = {
    async getAvailability(sourceLanguage) {
      checked.push(sourceLanguage);
      const existing = snapshots.get(sourceLanguage);
      if (existing) return existing;
      const next: OfflinePackSnapshot = { sourceLanguage, state: 'downloadable', progress: null };
      snapshots.set(sourceLanguage, next);
      return next;
    },
    startDownload(sourceLanguage) {
      started.push(sourceLanguage);
      const next: OfflinePackSnapshot = { sourceLanguage, state: 'downloading', progress: null };
      emit(next);
      return next;
    },
    getSnapshot(sourceLanguage) {
      return snapshots.get(sourceLanguage) ?? null;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ...overrides,
  };

  return { controller, snapshots, listeners, started, checked, emit };
}

test('popup.css stays byte-identical to SETTINGS_PANEL_CSS and meets Lumno / security source guards', () => {
  assert.equal(popupCss.trim(), SETTINGS_PANEL_CSS.trim());

  const strictNoHttpFiles = [
    ['popup.html', popupHtml],
    ['popup.css', popupCss],
    ['panel-styles.ts', panelStylesSource],
    ['index.ts', popupIndexSource],
    ['settings-modal.ts', settingsModalSource],
  ] as const;

  for (const [name, content] of strictNoHttpFiles) {
    assert.equal(/https?:\/\//i.test(content), false, `${name} must not contain http(s):// URLs`);
  }

  // panel-ui.ts may only contain the fixed W3C SVG XML namespace identifier for createElementNS.
  const panelUiUrls = panelUiSource.match(/https?:\/\/[^\s'"`)]+/gi) ?? [];
  assert.deepEqual(
    panelUiUrls.filter((uri) => uri !== 'http://www.w3.org/2000/svg'),
    [],
    'panel-ui.ts must not contain external http(s):// URLs',
  );

  for (const [name, content] of [...strictNoHttpFiles, ['panel-ui.ts', panelUiSource] as const]) {
    assert.equal(/\binnerHTML\b/.test(content), false, `${name} must not use innerHTML`);
  }

  const forbiddenPattern =
    /openai|base\s*url|api\s*key|测试连接|清空缓存|缓存时长|翻译源|双语|目标语言|提示词|黑白名单|费用|设置页|options_page|大模型重翻/i;
  assert.equal(forbiddenPattern.test(popupHtml), false);
  assert.equal(forbiddenPattern.test(panelUiSource), false);
  assert.equal(/保存/.test(popupHtml), false);

  assert.match(SETTINGS_PANEL_CSS, /appearance:\s*base-select/);
  assert.match(SETTINGS_PANEL_CSS, /select\.offline-select::picker\(select\)/);
  assert.match(SETTINGS_PANEL_CSS, /select\.offline-select::picker-icon/);
  assert.match(SETTINGS_PANEL_CSS, /select\.offline-select option::checkmark\s*\{\s*display:\s*none;/);
  assert.match(SETTINGS_PANEL_CSS, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(SETTINGS_PANEL_CSS, /:root,\s*:host\s*\{/);
  assert.match(SETTINGS_PANEL_CSS, /\[data-theme="dark"\]/);
  assert.match(SETTINGS_PANEL_CSS, /\[data-theme="light"\]/);
  assert.match(SETTINGS_PANEL_CSS, /--lumno-radius-menu:\s*16px/);
  assert.match(SETTINGS_PANEL_CSS, /--lumno-radius-lg:\s*10px/);
  assert.match(SETTINGS_PANEL_CSS, /padding:\s*5px/);

  assert.match(settingsModalSource, /setAttribute\('closedby',\s*'any'\)/);
  assert.match(settingsModalSource, /'closedBy'\s+in\s+dialogCtor\.prototype/);
  assert.match(settingsModalSource, /if\s*\(!supportsClosedBy\)/);
  assert.match(settingsModalSource, /attachShadow\(\{\s*mode:\s*'open'\s*\}\)/);
  assert.match(settingsModalSource, /showModal/);
});

test('createSettingsModal mounts lazily on documentElement, supports backdrop light-dismiss fallback and theme detection', async () => {
  const { doc, DomEvent } = createFakeDoc();
  const bodyBefore = doc.body.children.length;
  const mock = createMockOfflineController();
  let bodyBg = 'rgb(21, 32, 43)';
  let prefersDark = false;
  let shadowAttached = false;

  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = ((tagName: string) => {
    const el = origCreateElement(tagName);
    if (tagName.toLowerCase() === 'div') {
      const hostEl = el as HTMLElement & {
        attachShadow?: (init: ShadowRootInit) => ShadowRoot;
      };
      hostEl.attachShadow = (init: ShadowRootInit) => {
        assert.equal(init.mode, 'open');
        shadowAttached = true;
        const shadowContainer = origCreateElement('div') as unknown as ShadowRoot;
        Object.defineProperty(hostEl, 'shadowRoot', { value: shadowContainer, configurable: true });
        return shadowContainer;
      };
    }
    return el;
  }) as Document['createElement'];

  const { area } = createMemoryStorage({ [STORAGE_KEYS.ENABLED]: true, [STORAGE_KEYS.BATCH_SIZE]: 15 });
  const modal = createSettingsModal(mock.controller, {
    doc,
    win: {
      getComputedStyle: () => ({ backgroundColor: bodyBg }),
      matchMedia: () => ({ matches: prefersDark }),
    },
    sendMessage: (message) => handleMessage(message, area),
  });

  // Lazy mount: zero DOM mutations before open()/toggle().
  assert.equal(doc.getElementById(SETTINGS_HOST_ID), null);
  assert.equal(modal.isOpen(), false);
  modal.close();
  assert.equal(doc.getElementById(SETTINGS_HOST_ID), null);

  assert.equal(modal.toggle(), true);
  assert.equal(modal.isOpen(), true);
  assert.equal(shadowAttached, true);
  assert.equal(doc.body.children.length, bodyBefore);

  const host = doc.documentElement.querySelector<HTMLElement>(`#${SETTINGS_HOST_ID}`);
  assert.ok(host);
  assert.equal(host.getAttribute('data-xat-ui'), 'true');
  assert.equal(host.parentElement, doc.documentElement);

  const root = getModalRoot(host);
  const styleEl = findEl(root, 'style');
  assert.equal(styleEl.textContent?.trim(), SETTINGS_PANEL_CSS.trim());

  const dialog = findEl<HTMLDialogElement>(root, 'dialog.xat-modal-dialog');
  assert.equal(dialog.getAttribute('closedby'), 'any');
  assert.equal(dialog.getAttribute('aria-labelledby'), 'xat-panel-title');
  assert.equal(dialog.getAttribute('data-theme'), 'dark');

  const closeBtn = findEl<HTMLButtonElement>(root, 'button.close-btn[aria-label="关闭设置"]');
  assert.ok(closeBtn.querySelector('svg'));
  await settle();

  // Light-dismiss fallback ignores child clicks and clicks inside dialog rect, closes outside clicks.
  dialog.getBoundingClientRect = () =>
    ({ left: 100, top: 100, width: 368, height: 340, right: 468, bottom: 440, x: 100, y: 100, toJSON: () => ({}) });

  const insideClick = new DomEvent('click', { bubbles: true }) as unknown as MouseEvent;
  Object.defineProperty(insideClick, 'clientX', { value: 220 });
  Object.defineProperty(insideClick, 'clientY', { value: 200 });
  dialog.dispatchEvent(insideClick);
  assert.equal(modal.isOpen(), true);

  const childClick = new DomEvent('click', { bubbles: true }) as unknown as MouseEvent;
  Object.defineProperty(childClick, 'clientX', { value: 5 });
  Object.defineProperty(childClick, 'clientY', { value: 5 });
  findEl(root, '.popup-title').dispatchEvent(childClick);
  assert.equal(modal.isOpen(), true);

  const outsideClick = new DomEvent('click', { bubbles: true }) as unknown as MouseEvent;
  Object.defineProperty(outsideClick, 'clientX', { value: 20 });
  Object.defineProperty(outsideClick, 'clientY', { value: 20 });
  dialog.dispatchEvent(outsideClick);
  assert.equal(modal.isOpen(), false);

  // Reopen detects updated light theme and also works with transparent background + matchMedia fallback.
  bodyBg = 'rgb(255, 255, 255)';
  modal.open();
  assert.equal(modal.isOpen(), true);
  assert.equal(dialog.getAttribute('data-theme'), 'light');

  // Visible close button closes dialog.
  closeBtn.dispatchEvent(new DomEvent('click', { bubbles: true }));
  assert.equal(modal.isOpen(), false);

  bodyBg = 'rgba(0, 0, 0, 0)';
  prefersDark = true;
  modal.open();
  assert.equal(dialog.getAttribute('data-theme'), 'dark');

  // When closedBy IS natively supported, fallback backdrop click listener is not attached.
  const nativeDoc = createFakeDoc();
  class NativeDialog {
    get closedBy(): string {
      return 'any';
    }
  }
  const nativeModal = createSettingsModal(mock.controller, {
    doc: nativeDoc.doc,
    win: { HTMLDialogElement: NativeDialog },
    sendMessage: (message) => handleMessage(message, area),
  });
  nativeModal.open();
  const nativeHost = findEl(nativeDoc.doc.documentElement, `#${SETTINGS_HOST_ID}`);
  const nativeDialog = findEl<HTMLDialogElement>(getModalRoot(nativeHost), 'dialog.xat-modal-dialog');
  nativeDialog.getBoundingClientRect = () =>
    ({ left: 100, top: 100, width: 368, height: 340, right: 468, bottom: 440, x: 100, y: 100, toJSON: () => ({}) });
  const ignoredOutside = new nativeDoc.DomEvent('click', { bubbles: true }) as unknown as MouseEvent;
  Object.defineProperty(ignoredOutside, 'clientX', { value: 1 });
  Object.defineProperty(ignoredOutside, 'clientY', { value: 1 });
  nativeDialog.dispatchEvent(ignoredOutside);
  assert.equal(nativeModal.isOpen(), true);
  nativeModal.dispose();
  await settle();

  assert.equal(mock.listeners.size, 1);
  modal.dispose();
  assert.equal(mock.listeners.size, 0);
  assert.equal(doc.documentElement.querySelector(`#${SETTINGS_HOST_ID}`), null);
  assert.equal(modal.isOpen(), false);
  assert.equal(modal.toggle(), false);
});

test('closing settings modal preserves shared offline download and reopening syncs 42% -> 100% progress', async () => {
  const { doc, DomEvent } = createFakeDoc();
  const createGate = deferred<ChromeTranslator>();
  const progressListeners: Array<(event: ChromeDownloadProgressEvent) => void> = [];
  let destroyCount = 0;

  const ctor: ChromeTranslatorConstructor = {
    async availability() {
      return 'downloadable';
    },
    create(options) {
      options.monitor?.({
        addEventListener(type, listener) {
          if (type === 'downloadprogress') {
            progressListeners.push(listener);
          }
        },
      });
      return createGate.promise;
    },
  };

  const adapter = createChromeOfflineAdapter({ getTranslatorCtor: () => ctor });
  const { area } = createMemoryStorage({ [STORAGE_KEYS.ENABLED]: true, [STORAGE_KEYS.BATCH_SIZE]: 20 });
  const modal = createSettingsModal(adapter, {
    doc,
    win: null,
    sendMessage: (message) => handleMessage(message, area),
  });

  modal.open();
  await settle();

  const host = findEl(doc.documentElement, `#${SETTINGS_HOST_ID}`);
  const root = getModalRoot(host);
  const badge = findEl(root, '#offline-pack-status');
  const btn = findEl<HTMLButtonElement>(root, '#offline-download-btn');
  const progressWrap = findEl(root, '#offline-pack-progress-wrap');
  const progressTrack = findEl(root, '#offline-pack-progress');
  const progressText = findEl(root, '#offline-pack-progress-text');
  const feedback = findEl(root, '#offline-pack-feedback');

  assert.equal(badge.textContent, '未下载');
  assert.equal(btn.textContent, '下载');
  assert.equal(btn.disabled, false);

  // Synchronous click starts download immediately without awaiting.
  btn.dispatchEvent(new DomEvent('click', { bubbles: true }));
  assert.equal(progressListeners.length, 1);
  assert.equal(badge.textContent, '下载中…');
  assert.equal(btn.disabled, true);
  assert.equal(btn.getAttribute('aria-busy'), 'true');
  assert.equal(progressWrap.hidden, false);
  assert.equal(progressTrack.classList.contains('is-indeterminate'), true);
  assert.equal(progressText.textContent, '下载中…');
  assert.equal(feedback.textContent, '关闭卡片后仍会在后台继续下载');

  // Close modal mid-download: download MUST continue.
  modal.close();
  assert.equal(modal.isOpen(), false);
  assert.equal(destroyCount, 0);

  progressListeners[0]({ loaded: 0.42 });
  assert.deepEqual(adapter.getSnapshot('en'), { sourceLanguage: 'en', state: 'downloading', progress: 42 });

  // Reopen modal and verify 42% live progress + persisted setting refresh.
  await area.set({ [STORAGE_KEYS.BATCH_SIZE]: 32 });
  modal.open();
  await settle();
  assert.equal(findEl<HTMLInputElement>(root, '#batch-size-input').value, '32');
  assert.equal(progressWrap.hidden, false);
  assert.equal(progressTrack.classList.contains('is-indeterminate'), false);
  assert.equal(progressTrack.getAttribute('aria-valuenow'), '42');
  assert.equal(progressTrack.style.getPropertyValue('--progress'), '42%');
  assert.equal(progressText.textContent, '42%');

  // Close again, finish download in background, reopen and see ready state.
  modal.close();
  progressListeners[0]({ loaded: 1 });
  createGate.resolve({
    translate: async (text) => text,
    destroy: () => {
      destroyCount += 1;
    },
  });
  await settle();
  assert.equal(destroyCount, 0);

  modal.open();
  await settle();
  assert.equal(badge.textContent, '已就绪');
  assert.equal(badge.getAttribute('data-state'), 'available');
  assert.equal(btn.textContent, '已就绪');
  assert.equal(btn.disabled, true);
  assert.equal(btn.getAttribute('aria-busy'), 'false');
  assert.equal(progressWrap.hidden, true);
  assert.equal(feedback.textContent, '该语种离线语言包已就绪');

  modal.dispose();
  assert.equal(destroyCount, 0);
  adapter.stop();
  assert.equal(destroyCount, 1);
});

test('panel supports all 7 preset languages, stale availability guard, sync startDownload, error retry and unsupported state', async () => {
  const { doc, DomEvent } = createFakeDoc();
  const panel = buildSettingsPanelElement(doc, { mode: 'modal' });
  doc.body.append(panel);

  const select = findEl<HTMLSelectElement>(panel, '#offline-lang-select');
  assert.deepEqual(
    Array.from(select.options).map((option) => option.value),
    PRESET_OFFLINE_LANGUAGES.map((item) => item.code),
  );
  assert.equal(getSelectValue(select), 'en');

  const gates = new Map<string, ReturnType<typeof deferred<OfflinePackSnapshot>>>();
  const syncCalls: string[] = [];
  const mock = createMockOfflineController({
    getAvailability(lang) {
      const gate = deferred<OfflinePackSnapshot>();
      gates.set(lang, gate);
      return gate.promise;
    },
    startDownload(lang) {
      syncCalls.push(lang);
      const snap: OfflinePackSnapshot = { sourceLanguage: lang, state: 'downloading', progress: null };
      mock.emit(snap);
      return snap;
    },
  });

  const frames: Array<() => void> = [];
  const handle = await bindSettingsPanel(panel, {
    mode: 'modal',
    offlinePacks: mock.controller,
    scheduleFrame: (cb) => frames.push(cb),
    sendMessage: async (message) =>
      message.type === 'GET_ENABLED' ? { ok: true, enabled: true } : { ok: true, batchSize: 20 },
  });

  // Slow getAvailability MUST NOT block toggle or batchInput from enabling.
  const toggle = findEl<HTMLInputElement>(panel, '#master-toggle');
  const batchInput = findEl<HTMLInputElement>(panel, '#batch-size-input');
  const switchSlider = findEl(panel, '.switch-slider');
  assert.equal(toggle.disabled, false);
  assert.equal(batchInput.disabled, false);
  assert.equal(switchSlider.classList.contains('is-initializing'), true);
  for (const frame of frames) frame();
  assert.equal(switchSlider.classList.contains('is-initializing'), false);

  const badge = findEl(panel, '#offline-pack-status');
  const btn = findEl<HTMLButtonElement>(panel, '#offline-download-btn');
  const progressWrap = findEl(panel, '#offline-pack-progress-wrap');
  const progressTrack = findEl(panel, '#offline-pack-progress');
  const progressText = findEl(panel, '#offline-pack-progress-text');
  const feedback = findEl(panel, '#offline-pack-feedback');

  // Switch rapidly en -> ja -> ko; late ja response must NOT overwrite ko.
  setSelectValue(select, 'ja');
  select.dispatchEvent(new DomEvent('change', { bubbles: true }));
  setSelectValue(select, 'ko');
  select.dispatchEvent(new DomEvent('change', { bubbles: true }));

  gates.get('ko')!.resolve({ sourceLanguage: 'ko', state: 'downloadable', progress: null });
  await settle();
  assert.equal(badge.textContent, '未下载');
  assert.equal(btn.disabled, false);

  gates.get('ja')!.resolve({ sourceLanguage: 'ja', state: 'available', progress: 100 });
  gates.get('en')!.resolve({ sourceLanguage: 'en', state: 'unavailable', progress: null });
  await settle();
  assert.equal(getSelectValue(select), 'ko');
  assert.equal(badge.textContent, '未下载');

  // Synchronous click starts download before any microtask.
  btn.dispatchEvent(new DomEvent('click', { bubbles: true }));
  assert.deepEqual(syncCalls, ['ko']);
  assert.equal(progressWrap.hidden, false);
  assert.equal(progressTrack.classList.contains('is-indeterminate'), true);
  assert.equal(progressText.textContent, '下载中…');

  // Determinate progress update for ko; unrelated language update for fr is ignored.
  mock.emit({ sourceLanguage: 'fr', state: 'error', progress: null });
  mock.emit({ sourceLanguage: 'ko', state: 'downloading', progress: 67.4 });
  assert.equal(progressTrack.classList.contains('is-indeterminate'), false);
  assert.equal(progressTrack.getAttribute('aria-valuenow'), '67');
  assert.equal(progressTrack.style.getPropertyValue('--progress'), '67%');
  assert.equal(progressText.textContent, '67%');

  // Error state allows synchronous retry download.
  mock.emit({ sourceLanguage: 'ko', state: 'error', progress: null });
  assert.equal(badge.textContent, '下载失败');
  assert.equal(badge.getAttribute('data-state'), 'error');
  assert.equal(btn.textContent, '重试下载');
  assert.equal(btn.disabled, false);
  assert.equal(feedback.textContent, '下载失败，请点击重试下载');
  assert.equal(feedback.classList.contains('is-error'), true);
  assert.equal(progressWrap.hidden, true);

  btn.dispatchEvent(new DomEvent('click', { bubbles: true }));
  assert.deepEqual(syncCalls, ['ko', 'ko']);
  assert.equal(feedback.classList.contains('is-error'), false);

  // Check remaining preset languages (de, es, ru) including unsupported & unavailable.
  setSelectValue(select, 'de');
  select.dispatchEvent(new DomEvent('change', { bubbles: true }));
  gates.get('de')!.resolve({ sourceLanguage: 'de', state: 'unsupported', progress: null });
  await settle();
  assert.equal(badge.textContent, '暂不可用');
  assert.equal(btn.disabled, true);
  assert.equal(feedback.textContent, '当前浏览器不支持内置离线翻译');

  setSelectValue(select, 'es');
  select.dispatchEvent(new DomEvent('change', { bubbles: true }));
  gates.get('es')!.resolve({ sourceLanguage: 'es', state: 'unavailable', progress: null });
  await settle();
  assert.equal(badge.textContent, '暂不可用');
  assert.equal(btn.disabled, true);
  assert.equal(feedback.textContent, '列表外语种可在推文旁点「重试」下载');

  setSelectValue(select, 'ru');
  select.dispatchEvent(new DomEvent('change', { bubbles: true }));
  gates.get('ru')!.resolve({ sourceLanguage: 'ru', state: 'available', progress: 100 });
  await settle();
  assert.equal(badge.textContent, '已就绪');
  assert.equal(feedback.textContent, '该语种离线语言包已就绪');

  // Switching to fr immediately shows cached error snapshot before availability resolves.
  setSelectValue(select, 'fr');
  select.dispatchEvent(new DomEvent('change', { bubbles: true }));
  assert.equal(badge.textContent, '下载失败');

  handle.dispose();
});

test('standalone initPopup disposes local Translator pool on pagehide and keeps external controller intact', async (t) => {
  let destroyed = 0;
  const createGate = deferred<ChromeTranslator>();
  const fakeTranslator: ChromeTranslatorConstructor = {
    availability: async () => 'downloadable',
    create: () => createGate.promise,
  };

  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Translator');
  Object.defineProperty(globalThis, 'Translator', {
    value: fakeTranslator,
    configurable: true,
    writable: true,
  });
  t.after(() => {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, 'Translator', prevDescriptor);
    } else {
      delete (globalThis as { Translator?: unknown }).Translator;
    }
  });

  const { doc, DomEvent } = createFakeDoc(popupHtml);
  const winTarget = new EventTarget();
  const { area, rows } = createMemoryStorage({ [STORAGE_KEYS.ENABLED]: true, [STORAGE_KEYS.BATCH_SIZE]: 20 });

  await initPopup({
    doc,
    win: winTarget as unknown as Window,
    sendMessage: (message) => handleMessage(message, area),
  });
  await settle();

  const toggle = findEl<HTMLInputElement>(doc, '#master-toggle');
  const batchInput = findEl<HTMLInputElement>(doc, '#batch-size-input');
  const btn = findEl<HTMLButtonElement>(doc, '#offline-download-btn');
  const feedback = findEl(doc, '#offline-pack-feedback');

  // Toggle and batch size interactions remain intact in standalone window mode.
  batchInput.value = '16';
  batchInput.dispatchEvent(new DomEvent('input', { bubbles: true }));
  toggle.checked = false;
  toggle.dispatchEvent(new DomEvent('change', { bubbles: true }));
  await settle();
  assert.equal(rows.get(STORAGE_KEYS.BATCH_SIZE), 16);
  assert.equal(rows.get(STORAGE_KEYS.ENABLED), false);

  // Start offline download in standalone window mode -> window-specific notice.
  btn.dispatchEvent(new DomEvent('click', { bubbles: true }));
  assert.equal(feedback.textContent, '下载期间请保持此窗口打开');

  createGate.resolve({
    translate: async (input) => input,
    destroy: () => {
      destroyed += 1;
    },
  });
  await settle();
  assert.equal(destroyed, 0);

  // pagehide must release the local Translator pool.
  winTarget.dispatchEvent(new Event('pagehide'));
  assert.equal(destroyed, 1);

  // External offlinePacks must NOT have stop() called on pagehide.
  let externalStopped = 0;
  const externalAdapter = createChromeOfflineAdapter({ getTranslatorCtor: () => fakeTranslator });
  const externalWrapped: OfflinePackController & { stop(): void } = {
    getAvailability: (lang) => externalAdapter.getAvailability(lang),
    startDownload: (lang) => externalAdapter.startDownload(lang),
    getSnapshot: (lang) => externalAdapter.getSnapshot(lang),
    subscribe: (listener) => externalAdapter.subscribe(listener),
    stop() {
      externalStopped += 1;
      externalAdapter.stop();
    },
  };
  const externalDom = createFakeDoc(popupHtml);
  const externalWin = new EventTarget();
  await initPopup({
    doc: externalDom.doc,
    win: externalWin as unknown as Window,
    offlinePacks: externalWrapped,
    sendMessage: (message) => handleMessage(message, area),
  });
  externalWin.dispatchEvent(new Event('pagehide'));
  assert.equal(externalStopped, 0);
  externalAdapter.stop();
});

test('createContentController default modal wiring toggles via TOGGLE_SETTINGS_PANEL and survives stop()', async () => {
  const { doc, DomEvent } = createFakeDoc();
  const win = new EventTarget();
  const received: ContentCommandResponse[] = [];
  type RuntimeListener = Parameters<NonNullable<ContentControllerDeps['addRuntimeMessageListener']>>[0];
  const listeners: RuntimeListener[] = [];
  const adapter = createChromeOfflineAdapter({ getTranslatorCtor: () => null });
  const freeTierTranslator = createFreeTierTranslator({ offlineAdapter: adapter });

  const controller = createContentController({
    doc,
    win,
    getRouteKey: () => '/home',
    persistentCache: null,
    freeTierTranslator,
    readEnabledFn: async () => true,
    readBatchSizeFn: async () => 20,
    addStorageChangeListener: () => {},
    addRuntimeMessageListener: (listener) => listeners.push(listener),
    createIntersectionObserver: () => ({
      root: null,
      rootMargin: '',
      thresholds: [],
      observe() {},
      unobserve() {},
      disconnect() {},
      takeRecords: () => [],
    }),
    createMutationObserver: () => ({ observe() {}, disconnect() {}, takeRecords: () => [] }),
    scheduleFrame: (cb) => cb(),
    warn: () => {},
  });

  await controller.bootstrap();
  assert.equal(listeners.length, 1);
  assert.equal(doc.documentElement.querySelector(`#${SETTINGS_HOST_ID}`), null);

  const sendToggle = () => {
    listeners[0]({ type: 'TOGGLE_SETTINGS_PANEL' }, {}, (response) => received.push(response));
  };

  sendToggle();
  await settle();
  const host = doc.documentElement.querySelector<HTMLElement>(`#${SETTINGS_HOST_ID}`);
  assert.ok(host);
  const dialog = findEl<HTMLDialogElement>(getModalRoot(host), 'dialog.xat-modal-dialog');
  assert.equal(dialog.hasAttribute('open'), true);
  assert.equal(findEl(getModalRoot(host), '#offline-pack-status').textContent, '暂不可用');

  // Stopping translation (master switch off) MUST NOT unmount the modal or disable toggle control.
  controller.stop();
  assert.equal(host.isConnected, true);
  assert.equal(dialog.hasAttribute('open'), true);

  const toggle = findEl<HTMLInputElement>(getModalRoot(host), '#master-toggle');
  assert.equal(toggle.disabled, false);
  toggle.checked = false;
  toggle.dispatchEvent(new DomEvent('change', { bubbles: true }));
  await settle();
  assert.equal(toggle.disabled, false);

  sendToggle();
  assert.equal(dialog.hasAttribute('open'), false);
  assert.equal(host.isConnected, true);

  sendToggle();
  assert.equal(dialog.hasAttribute('open'), true);

  assert.deepEqual(received, [
    { ok: true, open: true },
    { ok: true, open: false },
    { ok: true, open: true },
  ]);
});
