import type { OpenAIError } from './errors.ts';
import type { OpenAIConfig, OpenAIModelListItem, OpenAIModelsStore } from './openai-config.ts';
import type { PanelTheme } from './storage.ts';

export type ExtensionMessage =
  | { type: 'GET_ENABLED' }
  | { type: 'SET_ENABLED'; enabled: boolean }
  | { type: 'GET_BATCH_SIZE' }
  | { type: 'SET_BATCH_SIZE'; batchSize: number }
  | { type: 'GET_THEME' }
  | { type: 'SET_THEME'; theme: PanelTheme }
  | { type: 'GET_OPENAI_CONFIG' }
  | { type: 'SET_OPENAI_CONFIG'; config: OpenAIConfig }
  | { type: 'GET_OPENAI_MODELS' }
  | { type: 'SET_OPENAI_MODELS'; store: OpenAIModelsStore }
  | { type: 'LIST_OPENAI_MODELS'; baseUrl: string; apiKey: string; requestPermission?: boolean }
  | { type: 'TEST_OPENAI_CONNECTION'; config: OpenAIConfig; requestPermission?: boolean; skipSave?: boolean }
  | { type: 'TRANSLATE_WITH_OPENAI'; requestId: string; tweetId: string; encodedText: string }
  | { type: 'CANCEL_OPENAI_REQUEST'; requestId: string };

export type ExtensionResponse =
  | { ok: true; enabled: boolean }
  | { ok: true; batchSize: number }
  | { ok: true; theme: PanelTheme }
  | { ok: true; openaiConfig: OpenAIConfig }
  | { ok: true; openaiModels: OpenAIModelsStore }
  | { ok: true; openaiModelList: { models: OpenAIModelListItem[]; truncated?: boolean } }
  | { ok: true; openaiTest: { connected: true; baseUrl: string; model: string; configSaved?: boolean } }
  | { ok: true; openaiTranslation: { tweetId: string; content: string } }
  | { ok: true; cancelled: boolean }
  | { ok: false; error: string; openaiError?: OpenAIError };

export type ContentCommandMessage = { type: 'TOGGLE_SETTINGS_PANEL' };
export type ContentCommandResponse = { ok: true; open: boolean } | { ok: false; error: string };
