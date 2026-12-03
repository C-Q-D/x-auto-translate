import type { ExtensionMessage, ExtensionResponse } from '../shared/messages.ts';
import { readEnabled, writeEnabled } from '../shared/storage.ts';

function getElements(): { toggle: HTMLInputElement; status: HTMLElement } {
  const toggle = document.getElementById('master-toggle') as HTMLInputElement | null;
  const status = document.getElementById('status-text');
  if (!toggle || !status) {
    throw new Error('Popup elements missing');
  }
  return { toggle, status };
}

function renderState(toggle: HTMLInputElement, status: HTMLElement, enabled: boolean): void {
  toggle.checked = enabled;
  status.textContent = enabled ? '已开启（自动翻译外语推文）' : '已暂停（页面已还原原文）';
}

async function sendToBackground(message: ExtensionMessage): Promise<ExtensionResponse | null> {
  try {
    return (await chrome.runtime.sendMessage(message)) as ExtensionResponse;
  } catch {
    return null;
  }
}

async function initPopup(): Promise<void> {
  const { toggle, status } = getElements();
  const response = await sendToBackground({ type: 'GET_ENABLED' });
  const enabled = response && response.ok ? response.enabled : await readEnabled();
  renderState(toggle, status, enabled);

  toggle.addEventListener('change', () => {
    void (async () => {
      const nextEnabled = toggle.checked;
      toggle.disabled = true;
      try {
        const updateResp = await sendToBackground({ type: 'SET_ENABLED', enabled: nextEnabled });
        if (!updateResp || !updateResp.ok) {
          await writeEnabled(nextEnabled);
        }
        renderState(toggle, status, nextEnabled);
      } finally {
        toggle.disabled = false;
      }
    })();
  });
}

void initPopup();
