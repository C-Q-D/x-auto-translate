import type { OpenAIError } from './errors.ts';
import type { OpenAIConfig } from './openai-config.ts';

export type ExtensionMessage =
  | { type: 'GET_ENABLED' }
  | { type: 'SET_ENABLED'; enabled: boolean }
  | { type: 'GET_BATCH_SIZE' }
  | { type: 'SET_BATCH_SIZE'; batchSize: number }
  | { type: 'GET_OPENAI_CONFIG' }
  | { type: 'SET_OPENAI_CONFIG'; config: OpenAIConfig }
  | { type: 'TEST_OPENAI_CONNECTION'; config: OpenAIConfig; requestPermission?: boolean }
  | { type: 'TRANSLATE_WITH_OPENAI'; requestId: string; tweetId: string; encodedText: string }
  | { type: 'CANCEL_OPENAI_REQUEST'; requestId: string };

export type ExtensionResponse =
  | { ok: true; enabled: boolean }
  | { ok: true; batchSize: number }
  | { ok: true; openaiConfig: OpenAIConfig }
  | { ok: true; openaiTest: { connected: true; baseUrl: string; model: string; configSaved?: boolean } }
  | { ok: true; openaiTranslation: { tweetId: string; content: string } }
  | { ok: true; cancelled: boolean }
  | { ok: false; error: string; openaiError?: OpenAIError };

export type ContentCommandMessage = { type: 'TOGGLE_SETTINGS_PANEL' };
export type ContentCommandResponse = { ok: true; open: boolean } | { ok: false; error: string };
