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
import type { PanelStorageChangeListener } from '../src/popup/panel-ui.ts';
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
const openaiSectionSource = readFileSync(resolve(rootDir, 'src/popup/openai-section.ts'), 'utf8');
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
  assert.equal(popupCss.replace(/\r\n/g, '\n').trim(), SETTINGS_PANEL_CSS.replace(/\r\n/g, '\n').trim());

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

  // panel-ui.ts and openai-section.ts may only contain the fixed W3C SVG XML namespace identifier for createElementNS.
  for (const [name, content] of [
    ['panel-ui.ts', panelUiSource],
    ['openai-section.ts', openaiSectionSource],
  ] as const) {
    const urls = content.match(/https?:\/\/[^\s'"`)]+/gi) ?? [];
    assert.deepEqual(
      urls.filter((uri) => uri !== 'http://www.w3.org/2000/svg'),
      [],
      `${name} must not contain external http(s):// URLs`,
    );
  }

  for (const [name, content] of [
    ['popup.html', popupHtml],
    ['popup.css', popupCss],
    ['panel-styles.ts', panelStylesSource],
    ['index.ts', popupIndexSource],
    ['settings-modal.ts', settingsModalSource],
    ['panel-ui.ts', panelUiSource],
    ['openai-section.ts', openaiSectionSource],
  ] as const) {
    assert.equal(/\binnerHTML\b/.test(content), false, `${name} must not use innerHTML`);
  }

  const forbiddenPattern =
    /清空缓存|缓存时长|翻译源|双语|目标语言|提示词|黑白名单|费用|设置页|options_page|大模型重翻/i;
  assert.equal(forbiddenPattern.test(popupHtml), false);
  assert.equal(forbiddenPattern.test(panelUiSource), false);
  assert.equal(forbiddenPattern.test(openaiSectionSource), false);
  assert.equal(/保存/.test(popupHtml.replace('仅保存在本机', '')), false);
  assert.match(openaiSectionSource, /保存模型/);
  assert.equal(/<script(?![^>]*\bsrc="\.\/index\.js")/i.test(popupHtml), false, 'popup.html must not contain inline scripts');
  assert.equal(/light-dark\s*\(/i.test(SETTINGS_PANEL_CSS), false, 'CSS must not use light-dark()');
  assert.equal(/:root:has\s*\(/i.test(SETTINGS_PANEL_CSS), false, 'CSS must not use :root:has()');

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
  assert.match(
    SETTINGS_PANEL_CSS,
    /\.stepper-input\.is-invalid:focus-visible[^{]*,\s*\.stepper-input\[aria-invalid="true"\]:focus-visible[^{]*\{\s*outline:\s*1\.5px solid var\(--lumno-color-error\);\s*outline-offset:\s*1px;\s*\}/,
  );

  assert.match(settingsModalSource, /setAttribute\('closedby',\s*'any'\)/);
  assert.match(settingsModalSource, /'closedBy'\s+in\s+dialogCtor\.prototype/);
  assert.match(settingsModalSource, /if\s*\(!supportsClosedBy\)/);
  assert.match(settingsModalSource, /attachShadow\(\{\s*mode:\s*'closed'\s*\}\)/);
  assert.match(settingsModalSource, /showModal/);
  assert.equal(/catch\s*\{\s*(?:\/\/[^\n]*\s*)*\}/.test(settingsModalSource), false);
});

test('createSettingsModal mounts lazily on documentElement, supports backdrop light-dismiss fallback and theme detection', async () => {
  const { doc, DomEvent } = createFakeDoc();
  const bodyBefore = doc.body.children.length;
  const mock = createMockOfflineController();
  let bodyBg = 'rgb(21, 32, 43)';
  let prefersDark = false;
  let throwComputedStyle = false;
  let throwMatchMedia = false;
  let shadowAttached = false;
  let mountedRoot: ParentNode | null = null;

  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = ((tagName: string) => {
    const el = origCreateElement(tagName);
    if (tagName.toLowerCase() === 'div') {
      const hostEl = el as HTMLElement & {
        attachShadow?: (init: ShadowRootInit) => ShadowRoot;
      };
      hostEl.attachShadow = (init: ShadowRootInit) => {
        assert.equal(init.mode, 'closed');
        shadowAttached = true;
        const shadowContainer = origCreateElement('div') as unknown as ShadowRoot;
        Object.defineProperty(hostEl, 'shadowRoot', { value: null, configurable: true });
        return shadowContainer;
      };
    }
    return el;
  }) as Document['createElement'];

  const { area } = createMemoryStorage({ [STORAGE_KEYS.ENABLED]: true, [STORAGE_KEYS.BATCH_SIZE]: 15 });
  const modal = createSettingsModal(mock.controller, {
    doc,
    win: {
      getComputedStyle: () => {
        if (throwComputedStyle) throw new Error('style unavailable');
        return { backgroundColor: bodyBg };
      },
      matchMedia: () => {
        if (throwMatchMedia) throw new Error('matchMedia unavailable');
        return { matches: prefersDark };
      },
    },
    onMountRoot: (root) => {
      mountedRoot = root;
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
  assert.equal(host.shadowRoot, null);
  assert.ok(mountedRoot);
  assert.notEqual(mountedRoot, host);
  assert.equal(host.getAttribute('data-xat-ui'), 'true');
  assert.equal(host.parentElement, doc.documentElement);

  const root = mountedRoot;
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
  findEl(root, '#xat-panel-title').dispatchEvent(childClick);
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

  // Throwing getComputedStyle / matchMedia safely fall back to light theme (G18/G19).
  throwComputedStyle = true;
  modal.open();
  assert.equal(dialog.getAttribute('data-theme'), 'dark');
  throwMatchMedia = true;
  modal.open();
  assert.equal(dialog.getAttribute('data-theme'), 'light');
  throwComputedStyle = false;
  throwMatchMedia = false;

  // When closedBy IS natively supported, fallback backdrop click listener is not attached.
  const nativeDoc = createFakeDoc();
  class NativeDialog {
    get closedBy(): string {
      return 'any';
    }
  }
  let nativeRoot: ParentNode | null = null;
  const nativeModal = createSettingsModal(mock.controller, {
    doc: nativeDoc.doc,
    win: { HTMLDialogElement: NativeDialog },
    onMountRoot: (nextRoot) => {
      nativeRoot = nextRoot;
    },
    sendMessage: (message) => handleMessage(message, area),
  });
  nativeModal.open();
  const nativeHost = findEl(nativeDoc.doc.documentElement, `#${SETTINGS_HOST_ID}`);
  assert.equal(nativeHost.shadowRoot, null);
  assert.ok(nativeRoot);
  const nativeDialog = findEl<HTMLDialogElement>(nativeRoot, 'dialog.xat-modal-dialog');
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
  let mountedRoot: ParentNode | null = null;
  const modal = createSettingsModal(adapter, {
    doc,
    win: null,
    onMountRoot: (nextRoot) => {
      mountedRoot = nextRoot;
    },
    sendMessage: (message) => handleMessage(message, area),
  });

  modal.open();
  await settle();

  const host = findEl(doc.documentElement, `#${SETTINGS_HOST_ID}`);
  assert.equal(host.shadowRoot, null);
  assert.ok(mountedRoot);
  const root: ParentNode = mountedRoot;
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
  const switchTrack = findEl(panel, '.switch-track');
  assert.equal(toggle.disabled, false);
  assert.equal(batchInput.disabled, false);
  assert.equal(switchTrack.classList.contains('is-initializing'), true);
  for (const frame of frames) frame();
  assert.equal(switchTrack.classList.contains('is-initializing'), false);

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
  let capturedShadowRoot: ShadowRoot | null = null;
  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = ((tagName: string) => {
    const el = origCreateElement(tagName);
    if (tagName.toLowerCase() === 'div' && typeof el.attachShadow === 'function') {
      const origAttachShadow = el.attachShadow.bind(el);
      el.attachShadow = (init: ShadowRootInit) => {
        assert.equal(init.mode, 'closed');
        capturedShadowRoot = origAttachShadow(init);
        return capturedShadowRoot;
      };
    }
    return el;
  }) as Document['createElement'];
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
  assert.equal(host.shadowRoot, null);
  const modalRoot: ParentNode = capturedShadowRoot ?? host;
  const dialog = findEl<HTMLDialogElement>(modalRoot, 'dialog.xat-modal-dialog');
  assert.equal(dialog.hasAttribute('open'), true);
  assert.equal(findEl(modalRoot, '#offline-pack-status').textContent, '暂不可用');

  // Stopping translation (master switch off) MUST NOT unmount the modal or disable toggle control.
  controller.stop();
  assert.equal(host.isConnected, true);
  assert.equal(dialog.hasAttribute('open'), true);

  const toggle = findEl<HTMLInputElement>(modalRoot, '#master-toggle');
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

test('syncOfflinePack still queries getAvailability when cached snapshot is downloading (G22)', async () => {
  const { doc } = createFakeDoc();
  const panel = buildSettingsPanelElement(doc, { mode: 'modal' });
  doc.body.append(panel);

  const availabilityCalls: string[] = [];
  const gates: Array<ReturnType<typeof deferred<OfflinePackSnapshot>>> = [];
  const mock = createMockOfflineController({
    getAvailability(lang) {
      availabilityCalls.push(lang);
      const gate = deferred<OfflinePackSnapshot>();
      gates.push(gate);
      return gate.promise;
    },
  });
  mock.snapshots.set('en', { sourceLanguage: 'en', state: 'downloading', progress: 55 });

  const handle = await bindSettingsPanel(panel, {
    mode: 'modal',
    offlinePacks: mock.controller,
    sendMessage: async (message) =>
      message.type === 'GET_ENABLED' ? { ok: true, enabled: true } : { ok: true, batchSize: 20 },
  });

  const badge = findEl(panel, '#offline-pack-status');
  const progressText = findEl(panel, '#offline-pack-progress-text');

  // Immediately displays cached 55% downloading state without flicker while checking live availability.
  assert.equal(badge.textContent, '下载中…');
  assert.equal(progressText.textContent, '55%');
  assert.deepEqual(availabilityCalls, ['en']);

  // Live availability confirms cross-tab download completed.
  gates[0].resolve({ sourceLanguage: 'en', state: 'available', progress: 100 });
  await settle();
  assert.equal(badge.textContent, '已就绪');

  // Re-check downloading snapshot where a live subscribe event supersedes a slow stale getAvailability.
  mock.snapshots.set('en', { sourceLanguage: 'en', state: 'downloading', progress: 20 });
  const refreshing = handle.refresh();
  assert.deepEqual(availabilityCalls, ['en', 'en']);
  assert.equal(progressText.textContent, '20%');

  mock.emit({ sourceLanguage: 'en', state: 'downloading', progress: 80 });
  gates[1].resolve({ sourceLanguage: 'en', state: 'downloadable', progress: null });
  await refreshing;
  assert.equal(badge.textContent, '下载中…');
  assert.equal(progressText.textContent, '80%');

  handle.dispose();
});

test('standalone initPopup refreshes settings and offline pack on window focus and unbinds on pagehide (G02/G21)', async () => {
  const { doc } = createFakeDoc(popupHtml);
  const winTarget = new EventTarget();
  const { area } = createMemoryStorage({ [STORAGE_KEYS.ENABLED]: true, [STORAGE_KEYS.BATCH_SIZE]: 20 });
  let availabilityChecks = 0;
  let currentPackState: OfflinePackSnapshot = { sourceLanguage: 'en', state: 'downloading', progress: 30 };

  const mock = createMockOfflineController({
    async getAvailability(sourceLanguage) {
      availabilityChecks += 1;
      return { ...currentPackState, sourceLanguage };
    },
  });
  mock.snapshots.set('en', currentPackState);

  let readMessages = 0;
  await initPopup({
    doc,
    win: winTarget as unknown as Window,
    offlinePacks: mock.controller,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED' || message.type === 'GET_BATCH_SIZE') {
        readMessages += 1;
      }
      return handleMessage(message, area);
    },
  });
  await settle();

  const toggle = findEl<HTMLInputElement>(doc, '#master-toggle');
  const batchInput = findEl<HTMLInputElement>(doc, '#batch-size-input');
  const badge = findEl(doc, '#offline-pack-status');
  assert.equal(toggle.checked, true);
  assert.equal(batchInput.value, '20');
  assert.equal(badge.textContent, '下载中…');
  assert.equal(availabilityChecks, 1);

  await area.set({ [STORAGE_KEYS.ENABLED]: false, [STORAGE_KEYS.BATCH_SIZE]: 45 });
  currentPackState = { sourceLanguage: 'en', state: 'available', progress: 100 };

  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(toggle.checked, false);
  assert.equal(batchInput.value, '45');
  assert.equal(badge.textContent, '已就绪');
  assert.equal(availabilityChecks, 2);

  const readsBeforeHide = readMessages;
  winTarget.dispatchEvent(new Event('pagehide'));
  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(readMessages, readsBeforeHide);
  assert.equal(availabilityChecks, 2);
});

test('panel syncs cross-panel storage.onChanged and dispatches SET_BATCH_SIZE when reverting to old value (G23)', async () => {
  const { doc, DomEvent } = createFakeDoc(popupHtml);
  const { area, rows } = createMemoryStorage({ [STORAGE_KEYS.ENABLED]: true, [STORAGE_KEYS.BATCH_SIZE]: 20 });
  const storageListeners = new Set<PanelStorageChangeListener>();
  const sentBatchSizes: number[] = [];

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    addStorageChangeListener: (listener) => {
      storageListeners.add(listener);
    },
    removeStorageChangeListener: (listener) => {
      storageListeners.delete(listener);
    },
    sendMessage(message) {
      if (message.type === 'SET_BATCH_SIZE') {
        sentBatchSizes.push(message.batchSize);
      }
      return handleMessage(message, area);
    },
  });

  assert.equal(storageListeners.size, 1);
  const emitStorage = (changes: Record<string, { newValue?: unknown }>, areaName = 'local') => {
    for (const listener of storageListeners) {
      listener(changes, areaName);
    }
  };

  const toggle = findEl<HTMLInputElement>(doc, '#master-toggle');
  const status = findEl(doc, '#status-text');
  const batchInput = findEl<HTMLInputElement>(doc, '#batch-size-input');
  const batchFeedback = findEl(doc, '#batch-size-feedback');

  // Non-local area and invalid batch sizes are ignored.
  emitStorage({ [STORAGE_KEYS.ENABLED]: { newValue: false }, [STORAGE_KEYS.BATCH_SIZE]: { newValue: 50 } }, 'sync');
  emitStorage({ [STORAGE_KEYS.BATCH_SIZE]: { newValue: 0 } }, 'local');
  assert.equal(toggle.checked, true);
  assert.equal(batchInput.value, '20');

  // Cross-panel update in idle state updates toggle and batch input.
  await area.set({ [STORAGE_KEYS.ENABLED]: false, [STORAGE_KEYS.BATCH_SIZE]: 35 });
  emitStorage({ [STORAGE_KEYS.ENABLED]: { newValue: false }, [STORAGE_KEYS.BATCH_SIZE]: { newValue: 35 } });
  assert.equal(toggle.checked, false);
  assert.equal(status.textContent, '已暂停（页面已还原原文）');
  assert.equal(batchInput.value, '35');
  assert.equal(batchFeedback.textContent, '当前生效：每批最多 35 条（对后续新批次生效）');

  // Typing old value 20 must NOT be skipped as unchanged.
  batchInput.value = '20';
  batchInput.dispatchEvent(new DomEvent('input', { bubbles: true }));
  await settle();
  assert.deepEqual(sentBatchSizes, [20]);
  assert.equal(rows.get(STORAGE_KEYS.BATCH_SIZE), 20);
  assert.equal(batchFeedback.textContent, '已保存：每批最多 20 条（对后续新批次生效）');

  // During active invalid input, cross-panel update keeps typed value but refreshes lastValidBatchSize & suffix.
  batchInput.value = '0';
  batchInput.dispatchEvent(new DomEvent('input', { bubbles: true }));
  await area.set({ [STORAGE_KEYS.BATCH_SIZE]: 35 });
  emitStorage({ [STORAGE_KEYS.BATCH_SIZE]: { newValue: 35 } });
  assert.equal(batchInput.value, '0');
  assert.equal(batchInput.getAttribute('aria-invalid'), 'true');
  assert.match(String(batchFeedback.textContent), /当前仍沿用 35 条/);

  batchInput.value = '20';
  batchInput.dispatchEvent(new DomEvent('input', { bubbles: true }));
  await settle();
  assert.deepEqual(sentBatchSizes, [20, 20]);
  assert.equal(rows.get(STORAGE_KEYS.BATCH_SIZE), 20);

  handle.dispose();
  assert.equal(storageListeners.size, 0);
});

test('bindSettingsPanel repairs drifted offline language options against PRESET_OFFLINE_LANGUAGES (G25)', async () => {
  // Preserves valid selection ('ja') when options are truncated / drifted.
  const first = createFakeDoc(popupHtml);
  const firstSelect = findEl<HTMLSelectElement>(first.doc, '#offline-lang-select');
  while (firstSelect.firstChild) firstSelect.firstChild.remove();
  for (const [code, text] of [['en', 'Old English'], ['ja', 'Old Japanese']] as const) {
    const opt = first.doc.createElement('option');
    opt.value = code;
    opt.textContent = text;
    firstSelect.append(opt);
  }
  setSelectValue(firstSelect, 'ja');

  const firstHandle = await bindSettingsPanel(first.doc, {
    mode: 'window',
    offlinePacks: null,
    sendMessage: async (message) =>
      message.type === 'GET_ENABLED' ? { ok: true, enabled: true } : { ok: true, batchSize: 20 },
  });
  assert.deepEqual(
    Array.from(firstSelect.options).map((o) => o.value),
    PRESET_OFFLINE_LANGUAGES.map((l) => l.code),
  );
  assert.equal(firstSelect.options[0].textContent, '英语 (en) → 简中');
  assert.equal(getSelectValue(firstSelect), 'ja');
  firstHandle.dispose();

  // Falls back unknown selection ('it') to 'en'.
  const second = createFakeDoc(popupHtml);
  const secondSelect = findEl<HTMLSelectElement>(second.doc, '#offline-lang-select');
  while (secondSelect.firstChild) secondSelect.firstChild.remove();
  const unknownOpt = second.doc.createElement('option');
  unknownOpt.value = 'it';
  unknownOpt.textContent = '意大利语 (it) → 简中';
  unknownOpt.selected = true;
  secondSelect.append(unknownOpt);

  const secondHandle = await bindSettingsPanel(second.doc, {
    mode: 'window',
    offlinePacks: null,
    sendMessage: async (message) =>
      message.type === 'GET_ENABLED' ? { ok: true, enabled: true } : { ok: true, batchSize: 20 },
  });
  assert.deepEqual(
    Array.from(secondSelect.options).map((o) => o.value),
    PRESET_OFFLINE_LANGUAGES.map((l) => l.code),
  );
  assert.equal(getSelectValue(secondSelect), 'en');
  secondHandle.dispose();
});

test('stale loadSettings and refresh reads do not overwrite newer storage.onChanged values (G11)', async () => {
  const { doc } = createFakeDoc(popupHtml);
  const storageListeners = new Set<PanelStorageChangeListener>();
  const enabledGates: Array<ReturnType<typeof deferred<{ ok: true; enabled: boolean }>>> = [];
  const batchGates: Array<ReturnType<typeof deferred<{ ok: true; batchSize: number }>>> = [];

  const bindPromise = bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    addStorageChangeListener: (listener) => {
      storageListeners.add(listener);
    },
    removeStorageChangeListener: (listener) => {
      storageListeners.delete(listener);
    },
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') {
        const gate = deferred<{ ok: true; enabled: boolean }>();
        enabledGates.push(gate);
        return gate.promise;
      }
      if (message.type === 'GET_BATCH_SIZE') {
        const gate = deferred<{ ok: true; batchSize: number }>();
        batchGates.push(gate);
        return gate.promise;
      }
      return Promise.resolve({ ok: true, enabled: true });
    },
  });

  assert.equal(storageListeners.size, 1);
  assert.equal(enabledGates.length, 1);
  assert.equal(batchGates.length, 1);

  const emitStorage = (changes: Record<string, { newValue?: unknown }>) => {
    for (const listener of storageListeners) {
      listener(changes, 'local');
    }
  };

  // Emit newer storage.onChanged while initial reads are still pending.
  emitStorage({
    [STORAGE_KEYS.ENABLED]: { newValue: false },
    [STORAGE_KEYS.BATCH_SIZE]: { newValue: 48 },
  });

  // Late initial reads settle with stale values and must NOT overwrite UI.
  enabledGates[0].resolve({ ok: true, enabled: true });
  batchGates[0].resolve({ ok: true, batchSize: 12 });
  const handle = await bindPromise;

  const toggle = findEl<HTMLInputElement>(doc, '#master-toggle');
  const status = findEl(doc, '#status-text');
  const batchInput = findEl<HTMLInputElement>(doc, '#batch-size-input');
  const batchFeedback = findEl(doc, '#batch-size-feedback');
  assert.equal(toggle.checked, false);
  assert.equal(status.textContent, '已暂停（页面已还原原文）');
  assert.equal(batchInput.value, '48');
  assert.equal(batchFeedback.textContent, '当前生效：每批最多 48 条（对后续新批次生效）');

  // Same race during refresh(): storage.onChanged arrives before delayed refresh reads settle.
  const refreshPromise = handle.refresh();
  assert.equal(enabledGates.length, 2);
  assert.equal(batchGates.length, 2);

  emitStorage({
    [STORAGE_KEYS.ENABLED]: { newValue: true },
    [STORAGE_KEYS.BATCH_SIZE]: { newValue: 64 },
  });

  enabledGates[1].resolve({ ok: true, enabled: false });
  batchGates[1].resolve({ ok: true, batchSize: 20 });
  await refreshPromise;

  assert.equal(toggle.checked, true);
  assert.equal(status.textContent, '已开启（自动翻译外语推文）');
  assert.equal(batchInput.value, '64');
  assert.equal(batchFeedback.textContent, '当前生效：每批最多 64 条（对后续新批次生效）');

  handle.dispose();
});

test('standalone initPopup preserves offline download error on focus while availability stays downloadable (G10-1)', async () => {
  const { doc, DomEvent } = createFakeDoc(popupHtml);
  const winTarget = new EventTarget();
  const { area } = createMemoryStorage({ [STORAGE_KEYS.ENABLED]: true, [STORAGE_KEYS.BATCH_SIZE]: 20 });
  let nextAvailability: OfflinePackSnapshot = { sourceLanguage: 'en', state: 'downloadable', progress: null };
  let publishDuringAvailability = false;

  const mock = createMockOfflineController({
    async getAvailability(sourceLanguage) {
      const result: OfflinePackSnapshot = { ...nextAvailability, sourceLanguage };
      if (publishDuringAvailability) {
        mock.emit(result);
      }
      return result;
    },
  });

  await initPopup({
    doc,
    win: winTarget as unknown as Window,
    offlinePacks: mock.controller,
    sendMessage: (message) => handleMessage(message, area),
  });
  await settle();

  const badge = findEl(doc, '#offline-pack-status');
  const btn = findEl<HTMLButtonElement>(doc, '#offline-download-btn');
  const feedback = findEl(doc, '#offline-pack-feedback');

  btn.dispatchEvent(new DomEvent('click', { bubbles: true }));
  mock.emit({ sourceLanguage: 'en', state: 'error', progress: null });
  assert.equal(badge.textContent, '下载失败');
  assert.equal(badge.getAttribute('data-state'), 'error');
  assert.equal(btn.textContent, '重试下载');
  assert.equal(btn.disabled, false);
  assert.equal(feedback.textContent, '下载失败，请点击重试下载');
  assert.equal(feedback.classList.contains('is-error'), true);

  // Focus refresh returning 'downloadable' must keep error state and retry button.
  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(badge.textContent, '下载失败');
  assert.equal(badge.getAttribute('data-state'), 'error');
  assert.equal(btn.textContent, '重试下载');
  assert.equal(btn.disabled, false);
  assert.equal(feedback.textContent, '下载失败，请点击重试下载');
  assert.equal(feedback.classList.contains('is-error'), true);

  // Even when a controller publishes 'downloadable' mid-availability check, repeat focus stays in error state.
  publishDuringAvailability = true;
  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(badge.textContent, '下载失败');
  assert.equal(btn.textContent, '重试下载');

  // Once availability advances to 'available', focus refresh transitions to ready.
  publishDuringAvailability = false;
  nextAvailability = { sourceLanguage: 'en', state: 'available', progress: 100 };
  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(badge.textContent, '已就绪');
  assert.equal(badge.getAttribute('data-state'), 'available');
  assert.equal(btn.textContent, '已就绪');
  assert.equal(btn.disabled, true);
  assert.equal(feedback.textContent, '该语种离线语言包已就绪');
  assert.equal(feedback.classList.contains('is-error'), false);

  winTarget.dispatchEvent(new Event('pagehide'));
});

test('standalone initPopup preserves invalid batch draft and save failure on focus while refreshing saved value (G10-2/G10-3)', async () => {
  const { doc, DomEvent } = createFakeDoc(popupHtml);
  const winTarget = new EventTarget();
  const { area } = createMemoryStorage({ [STORAGE_KEYS.ENABLED]: true, [STORAGE_KEYS.BATCH_SIZE]: 20 });
  let failBatchRead = false;
  let failBatchWrite = false;

  await initPopup({
    doc,
    win: winTarget as unknown as Window,
    offlinePacks: createMockOfflineController().controller,
    readBatchSizeFn: async () => {
      if (failBatchRead) throw new Error('READ_DOWN');
      const stored = await area.get(STORAGE_KEYS.BATCH_SIZE);
      return Number(stored[STORAGE_KEYS.BATCH_SIZE] ?? 20);
    },
    sendMessage(message) {
      if (message.type === 'GET_BATCH_SIZE' && failBatchRead) {
        return Promise.resolve({ ok: false, error: 'READ_DOWN' });
      }
      if (message.type === 'SET_BATCH_SIZE' && failBatchWrite) {
        return Promise.resolve({ ok: false, error: 'WRITE_DOWN' });
      }
      return handleMessage(message, area);
    },
  });
  await settle();

  const batchInput = findEl<HTMLInputElement>(doc, '#batch-size-input');
  const batchFeedback = findEl(doc, '#batch-size-feedback');

  // Invalid draft '30.0' survives focus and updates the referenced saved value from 20 -> 42.
  batchInput.value = '30.0';
  batchInput.dispatchEvent(new DomEvent('input', { bubbles: true }));
  assert.equal(batchInput.getAttribute('aria-invalid'), 'true');
  assert.match(String(batchFeedback.textContent), /当前仍沿用 20 条/);

  await area.set({ [STORAGE_KEYS.BATCH_SIZE]: 42 });
  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(batchInput.value, '30.0');
  assert.equal(batchInput.getAttribute('aria-invalid'), 'true');
  assert.equal(batchInput.classList.contains('is-invalid'), true);
  assert.equal(batchFeedback.classList.contains('is-error'), true);
  assert.match(String(batchFeedback.textContent), /当前仍沿用 42 条/);

  // Failed read on focus must NOT clear invalid draft '0' or wipe its error message.
  batchInput.value = '0';
  batchInput.dispatchEvent(new DomEvent('input', { bubbles: true }));
  const errBeforeReadFailure = batchFeedback.textContent;
  failBatchRead = true;
  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(batchInput.value, '0');
  assert.equal(batchInput.getAttribute('aria-invalid'), 'true');
  assert.equal(batchFeedback.textContent, errBeforeReadFailure);

  // Save failure draft '88' survives focus and updates referenced saved value from 42 -> 55.
  failBatchRead = false;
  failBatchWrite = true;
  batchInput.value = '88';
  batchInput.dispatchEvent(new DomEvent('input', { bubbles: true }));
  await settle();
  assert.equal(batchFeedback.textContent, '保存失败，当前仍沿用 42 条');

  await area.set({ [STORAGE_KEYS.BATCH_SIZE]: 55 });
  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(batchInput.value, '88');
  assert.equal(batchInput.getAttribute('aria-invalid'), 'true');
  assert.equal(batchFeedback.textContent, '保存失败，当前仍沿用 55 条');

  winTarget.dispatchEvent(new Event('pagehide'));

  // Default refresh() without preserveDraft keeps modal-reopen reset semantics.
  const modalDom = createFakeDoc(popupHtml);
  const modalHandle = await bindSettingsPanel(modalDom.doc, {
    mode: 'modal',
    offlinePacks: null,
    sendMessage: (message) => handleMessage(message, area),
  });
  const modalInput = findEl<HTMLInputElement>(modalDom.doc, '#batch-size-input');
  modalInput.value = '0';
  modalInput.dispatchEvent(new modalDom.DomEvent('input', { bubbles: true }));
  assert.equal(modalInput.getAttribute('aria-invalid'), 'true');
  await modalHandle.refresh();
  assert.equal(modalInput.value, '55');
  assert.equal(modalInput.getAttribute('aria-invalid'), 'false');
  modalHandle.dispose();
});
