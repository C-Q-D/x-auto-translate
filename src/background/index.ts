import type { ExtensionMessage, ExtensionResponse } from '../shared/messages.ts';
import { DEFAULT_ENABLED, STORAGE_KEYS, readEnabled, writeEnabled } from '../shared/storage.ts';

chrome.runtime.onInstalled.addListener(() => {
  void initializeDefaultState();
});

async function initializeDefaultState(): Promise<void> {
  const existing = await chrome.storage.local.get(STORAGE_KEYS.ENABLED);
  if (typeof existing[STORAGE_KEYS.ENABLED] !== 'boolean') {
    await writeEnabled(DEFAULT_ENABLED);
  }
}

async function handleMessage(message: ExtensionMessage): Promise<ExtensionResponse> {
  try {
    if (message.type === 'GET_ENABLED') {
      const enabled = await readEnabled();
      return { ok: true, enabled };
    }
    if (message.type === 'SET_ENABLED') {
      await writeEnabled(Boolean(message.enabled));
      return { ok: true, enabled: Boolean(message.enabled) };
    }
    return { ok: false, error: 'Unknown message type' };
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    return { ok: false, error: text };
  }
}

chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, sendResponse) => {
  void (async () => {
    const response = await handleMessage(message);
    sendResponse(response);
  })();
  return true;
});
