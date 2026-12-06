export type ExtensionMessage =
  | { type: 'GET_ENABLED' }
  | { type: 'SET_ENABLED'; enabled: boolean }
  | { type: 'GET_BATCH_SIZE' }
  | { type: 'SET_BATCH_SIZE'; batchSize: number };

export type ExtensionResponse =
  | { ok: true; enabled: boolean }
  | { ok: true; batchSize: number }
  | { ok: false; error: string };

export type ContentCommandMessage = { type: 'TOGGLE_SETTINGS_PANEL' };
export type ContentCommandResponse = { ok: true; open: boolean } | { ok: false; error: string };
