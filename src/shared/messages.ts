export type ExtensionMessage =
  | { type: 'GET_ENABLED' }
  | { type: 'SET_ENABLED'; enabled: boolean };

export type ExtensionResponse =
  | { ok: true; enabled: boolean }
  | { ok: false; error: string };
