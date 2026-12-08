import assert from 'node:assert/strict';
import test from 'node:test';
import { handleMessage, initializeDefaultState, registerBackgroundListeners } from '../src/background/index.ts';
import type { BackgroundDeps, HandleMessageDeps } from '../src/background/index.ts';
import { listOpenAIModels, testOpenAIConnection, translateWithOpenAI } from '../src/background/openai-client.ts';
import type { OpenAIErrorCode } from '../src/shared/errors.ts';
import type { ExtensionMessage, ExtensionResponse } from '../src/shared/messages.ts';
import {
  EMPTY_OPENAI_MODELS_STORE,
  MAX_OPENAI_LISTED_MODELS,
  MAX_OPENAI_MODEL_PROFILES,
  OPENAI_PRESET_ENDPOINTS,
  OPENAI_REASONING_MODES,
  buildReasoningRequestFields,
  getActiveOpenAIConfig,
  isDeepSeekTarget,
  isLikelyChatModelId,
  isOpenAIModelsStorePayload,
  parseReasoningMode,
  parseStoredOpenAIConfig,
  parseStoredOpenAIModelsStore,
  readOpenAIModelsStore,
  toModelsUrl,
  validateOpenAIConfigForListModels,
  validateOpenAIConfigForSave,
  validateOpenAIConfigForTest,
  validateOpenAIModelsStoreForSave,
  writeOpenAIModelsStore,
} from '../src/shared/openai-config.ts';
import type { OpenAIModelProfile, OpenAIModelsStore, OpenAIReasoningMode } from '../src/shared/openai-config.ts';
import { PANEL_THEMES, STORAGE_KEYS, parsePanelTheme, readPanelTheme } from '../src/shared/storage.ts';
import type { StorageAreaLike } from '../src/shared/storage.ts';

const secret = 'test-key-never-log';
const legacy = { baseUrl: 'https://provider.test:8443/custom', apiKey: secret, model: 'model-one' };
const profile: OpenAIModelProfile = { ...legacy, id: 'primary', name: '主模型', reasoning: 'high' };
const modelsStore: OpenAIModelsStore = { version: 2, activeId: profile.id, profiles: [profile] };
const listRequest = { type: 'LIST_OPENAI_MODELS', baseUrl: legacy.baseUrl, apiKey: legacy.apiKey } as const;
const probeRequest = { type: 'TEST_OPENAI_CONNECTION', config: legacy } as const;
const fetchChat: typeof fetch = async () => Response.json({ choices: [{ message: { content: '译文' } }] });
const manualRetry = '未覆盖已保存模型，请在新打开的独立窗口中重新打开对应配置并点击按钮完成一次性域名授权';
const manualRetryWithoutWindow = '未覆盖已保存模型，且未能自动打开独立窗口，请切换到非 X 标签页后点击扩展图标完成一次性域名授权后重试';

function makeStorage(initial: Record<string, unknown> = {}) {
  const values = structuredClone(initial);
  const reads: Array<string | string[]> = [];
  const writes: Array<Record<string, unknown>> = [];
  const area: StorageAreaLike = {
    async get(keys) {
      reads.push(keys);
      return Object.fromEntries((typeof keys === 'string' ? [keys] : keys).map((key) => [key, structuredClone(values[key])]));
    },
    async set(items) {
      writes.push(structuredClone(items));
      Object.assign(values, structuredClone(items));
    },
  };
  return { area, reads, writes, values };
}

function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function expectOpenAIError(response: ExtensionResponse, code: OpenAIErrorCode) {
  assert.equal(response.ok, false);
  assert.equal(response.error, code);
  assert.equal(response.openaiError?.code, code);
  assert.doesNotMatch(JSON.stringify(response), /test-key-never-log/);
  return response.openaiError;
}

test('V1 config retains its three-key shape and accepts only the six new reasoning modes', () => {
  const raw = { baseUrl: ' HTTPS://PROVIDER.test:8443/custom/ ', apiKey: ' ' + secret + ' ', model: ' model-one ' };
  assert.deepEqual(validateOpenAIConfigForSave(raw), { ok: true, config: legacy });
  const verified = validateOpenAIConfigForTest(raw);
  assert.ok(verified.ok);
  assert.deepEqual(verified.config, legacy);
  assert.deepEqual(parseStoredOpenAIConfig(raw), legacy);
  for (const reasoning of OPENAI_REASONING_MODES) {
    const config = { ...raw, reasoning };
    assert.equal(parseReasoningMode(reasoning), reasoning);
    assert.deepEqual(validateOpenAIConfigForSave(config), { ok: true, config: { ...legacy, reasoning } });
    const result = validateOpenAIConfigForTest(config);
    assert.ok(result.ok);
    assert.deepEqual(result.config, { ...legacy, reasoning });
    assert.deepEqual(parseStoredOpenAIConfig(config), { ...legacy, reasoning });
  }
  for (const reasoning of ['none', ' default ', null, undefined]) {
    assert.equal(parseReasoningMode(reasoning), null);
    for (const validate of [validateOpenAIConfigForSave, validateOpenAIConfigForTest]) {
      const result = validate({ ...raw, reasoning });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'OPENAI_BAD_REQUEST');
    }
    assert.deepEqual(parseStoredOpenAIConfig({ ...raw, reasoning }), legacy);
  }
});

test('migration reads V1 without writing and keeps partially valid legacy profiles saveable', async () => {
  const { area, reads, writes } = makeStorage({ [STORAGE_KEYS.OPENAI_CONFIG]: legacy });
  const migrated = await readOpenAIModelsStore(area);
  assert.deepEqual(reads, [[STORAGE_KEYS.OPENAI_MODELS, STORAGE_KEYS.OPENAI_CONFIG]]);
  assert.deepEqual(writes, []);
  assert.deepEqual(migrated, {
    version: 2, activeId: 'migrated-v1',
    profiles: [{ ...legacy, id: 'migrated-v1', name: 'model-one', reasoning: 'default' }],
  });
  const legacyWithReasoning = parseStoredOpenAIModelsStore(null, { ...legacy, reasoning: 'low' });
  assert.equal(getActiveOpenAIConfig(legacyWithReasoning).reasoning, 'low');
  assert.deepEqual(await handleMessage({ type: 'GET_OPENAI_MODELS' }, area), { ok: true, openaiModels: migrated });
  for (const field of ['baseUrl', 'apiKey', 'model'] as const) {
    const partial = parseStoredOpenAIModelsStore(null, { [field]: legacy[field] });
    assert.equal(partial.activeId, 'migrated-v1');
    assert.equal(partial.profiles[0][field], legacy[field]);
    assert.equal(partial.profiles[0].name, field === 'model' ? legacy.model : '默认模型');
    const updated = { ...partial, activeId: profile.id, profiles: [...partial.profiles, profile] };
    assert.deepEqual(validateOpenAIModelsStoreForSave(updated), { ok: true, store: updated });
  }
});

test('stored models skip damaged or duplicate rows and retain an intentionally empty V2 library', async () => {
  const damaged = {
    ...modelsStore,
    activeId: 'broken',
    profiles: [
      null, { ...profile, id: 'broken', apiKey: '\n' }, { ...profile, id: 'bad-mode', reasoning: 'none' },
      profile, { ...profile, id: ' primary ', name: 'duplicate' }, { ...profile, id: 'second', name: ' ' },
    ],
  };
  assert.deepEqual(parseStoredOpenAIModelsStore(damaged, legacy), {
    ...modelsStore, profiles: [profile, { ...profile, id: 'second', name: profile.model }],
  });
  const empty = parseStoredOpenAIModelsStore({ version: 2, activeId: 'primary', profiles: [] }, legacy);
  assert.deepEqual(empty, EMPTY_OPENAI_MODELS_STORE);
  assert.deepEqual(getActiveOpenAIConfig(empty), { baseUrl: '', apiKey: '', model: '' });
  const first = await readOpenAIModelsStore(null);
  const second = parseStoredOpenAIModelsStore(undefined);
  assert.deepEqual(first, EMPTY_OPENAI_MODELS_STORE);
  assert.deepEqual(first, second);
  assert.notEqual(first.profiles, second.profiles);
  assert.notEqual(first.profiles, EMPTY_OPENAI_MODELS_STORE.profiles);
});

test('profile saves normalize names, IDs and active selection, with a strict maximum of 20 rows', () => {
  const drafts = Array.from({ length: MAX_OPENAI_MODEL_PROFILES }, (_, i) => ({
    ...profile, id: ' id-' + i + ' ', name: ' ', model: i === 0 ? ' ' : ' model-one ',
  }));
  const raw = { version: 2, activeId: 'unknown', profiles: drafts };
  assert.ok(isOpenAIModelsStorePayload(raw));
  const result = validateOpenAIModelsStoreForSave(raw);
  assert.ok(result.ok);
  assert.equal(result.store.activeId, 'id-0');
  assert.equal(result.store.profiles[0].name, '默认模型');
  assert.equal(result.store.profiles[1].name, 'model-one');
  assert.equal(result.store.profiles.length, 20);
  for (const bad of [
    { ...raw, version: 1 }, { ...raw, profiles: [...drafts, profile] }, { ...raw, profiles: {} },
    { ...raw, profiles: [profile, { ...profile, id: ' primary ' }] },
    ...[{ id: '' }, { id: ' ' }, { id: 'id\n' }, { name: '\t' }, { name: 'name\u007f' }, { reasoning: 'none' }].map(
      (change) => ({ ...modelsStore, profiles: [{ ...profile, ...change }] }),
    ),
  ]) {
    const rejected = validateOpenAIModelsStoreForSave(bad);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, 'OPENAI_BAD_REQUEST');
  }
  assert.equal(isOpenAIModelsStorePayload({ ...modelsStore, profiles: [{ ...profile, reasoning: 'none' }] }), false);
  for (const [field, value, expected] of [
    ['baseUrl', 'http://provider.test', 'OPENAI_INVALID_BASE_URL'],
    ['apiKey', '\n', 'OPENAI_INVALID_API_KEY'],
  ]) {
    const rejected = validateOpenAIModelsStoreForSave({ ...modelsStore, profiles: [{ ...profile, [field]: value }] });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, expected);
  }
});

test('model saves write V2 and the active V1 mirror together, including clearing the last profile', async () => {
  const { area, reads, writes, values } = makeStorage();
  assert.deepEqual(await writeOpenAIModelsStore(modelsStore, area), modelsStore);
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, [{
    [STORAGE_KEYS.OPENAI_MODELS]: modelsStore,
    [STORAGE_KEYS.OPENAI_CONFIG]: { ...legacy, reasoning: 'high' },
  }]);
  const saved = await writeOpenAIModelsStore({ version: 2, activeId: 'obsolete', profiles: [] }, area);
  assert.deepEqual(saved, EMPTY_OPENAI_MODELS_STORE);
  assert.equal(writes.length, 2);
  assert.deepEqual(values, {
    [STORAGE_KEYS.OPENAI_MODELS]: saved,
    [STORAGE_KEYS.OPENAI_CONFIG]: { baseUrl: '', apiKey: '', model: '' },
  });
  await assert.rejects(writeOpenAIModelsStore(modelsStore, null), { message: 'Storage area unavailable' });
});

test('list URL derivation preserves custom paths, ports and the permission origin', () => {
  for (const [url, expected] of [
    ['https://api.deepseek.com', 'https://api.deepseek.com/models'],
    [' HTTPS://PROVIDER.test:8443/team/v9/chat/completions/// ', 'https://provider.test:8443/team/v9/models'],
    ['https://provider.test/chat/completions/custom', 'https://provider.test/chat/completions/custom/models'],
    ['http://localhost:8080/api/models//', 'http://localhost:8080/api/models'],
    ['https://chat/completions', 'https://chat/completions/models'],
    ['https://models', 'https://models/models'],
    ['http://provider.test', null],
    ['https://provider.test/v1?key=redacted', null],
  ] as const) {
    assert.equal(toModelsUrl(url), expected, url);
  }
  assert.deepEqual(validateOpenAIConfigForListModels(listRequest), {
    ok: true, baseUrl: legacy.baseUrl, apiKey: legacy.apiKey,
    originPattern: 'https://provider.test/*', modelsUrl: legacy.baseUrl + '/models',
  });
  for (const [input, code] of [
    [Object.create(listRequest), 'OPENAI_BAD_REQUEST'],
    [{ ...listRequest, baseUrl: '\n' }, 'OPENAI_INVALID_BASE_URL'],
    [{ ...listRequest, apiKey: '\n' }, 'OPENAI_INVALID_API_KEY'],
    [{ ...listRequest, baseUrl: '\n', apiKey: '' }, 'OPENAI_INVALID_BASE_URL'],
    [{ ...listRequest, baseUrl: '', apiKey: '\n' }, 'OPENAI_INVALID_API_KEY'],
    [{ ...listRequest, apiKey: '中文' }, 'OPENAI_INVALID_API_KEY'],
    [{ baseUrl: ' ', apiKey: '' }, 'OPENAI_NOT_CONFIGURED'],
  ] as const) {
    const result = validateOpenAIConfigForListModels(input);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code);
  }
  const missing = validateOpenAIConfigForListModels({ baseUrl: '', apiKey: '' });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.error.missingFields, ['baseUrl', 'apiKey']);
});

test('model ID filtering recognizes delimited capabilities without matching words that merely contain them', () => {
  for (const id of [
    'text-embedding-3', 'vendor:Whisper.1', 'tts', 'vendor/dall-e-3', 'gpt-image-1', 'chatgpt-image',
    'omni-moderation', 'chat:transcribe', 'gpt-realtime', 'gpt.audio', 'sora_2', 'babbage-002', 'davinci',
  ]) assert.equal(isLikelyChatModelId(id), false, id);
  for (const id of [
    'gpt-5.2', 'deepseek-flash', 'vendor/imagegenius', 'vendor/soraya', 'embeddingless-chat', 'ttsplus',
  ]) assert.equal(isLikelyChatModelId(id), true, id);
});

test('reasoning emits at most one field in both connection tests and translations', async () => {
  assert.equal(isDeepSeekTarget('https://deepseek.com', 'chat'), true);
  assert.equal(isDeepSeekTarget('https://api.deepseek.com:8443/v1', 'chat'), true);
  assert.equal(isDeepSeekTarget(legacy.baseUrl, ' vendor/DeepSeek-V3 '), true);
  assert.equal(isDeepSeekTarget('https://deepseek.com.other.test', 'chat'), false);
  assert.equal(isDeepSeekTarget('not a URL', 'chat'), false);
  assert.deepEqual(OPENAI_PRESET_ENDPOINTS.map(({ id, defaultModel, defaultReasoning }) => [id, defaultModel, defaultReasoning]),
    [['deepseek', 'deepseek-flash', 'off'], ['openai', 'gpt-5.2', 'off']]);

  const cases: Array<[string, OpenAIReasoningMode | undefined, Record<string, unknown>]> = [
    [legacy.baseUrl, undefined, {}],
    [legacy.baseUrl, 'default', {}],
    [legacy.baseUrl, 'off', { reasoning_effort: 'none' }],
    ['https://api.deepseek.com', 'off', { thinking: { type: 'disabled' } }],
  ];
  for (const mode of ['minimal', 'low', 'medium', 'high'] as const) {
    cases.push(['https://api.deepseek.com', mode, { reasoning_effort: mode }]);
  }
  for (const [baseUrl, reasoning, expected] of cases) {
    assert.deepEqual(buildReasoningRequestFields(baseUrl, legacy.model, reasoning), expected);
    const config = { ...legacy, baseUrl, ...(reasoning === undefined ? {} : { reasoning }) };
    const bodies: Array<Record<string, unknown>> = [];
    const fetchFn: typeof fetch = async (input, options) => {
      assert.equal(String(input), baseUrl + '/chat/completions');
      assert.equal(options?.method, 'POST');
      assert.equal(typeof options.body, 'string');
      bodies.push(JSON.parse(String(options.body)));
      return fetchChat(input, options);
    };
    assert.ok((await testOpenAIConnection(config, { fetchFn })).ok);
    assert.ok((await translateWithOpenAI(config, 'source', { fetchFn })).ok);
    assert.equal(bodies.length, 2);
    for (const { model, messages, ...optional } of bodies) {
      assert.equal(model, legacy.model);
      assert.ok(Array.isArray(messages));
      assert.deepEqual(optional, expected);
    }
  }
});

test('400 and opted-in 422 errors are mapped with fixed Chinese messages and do not mislabel other parameters', async () => {
  const secretUpstream = 'UPSTREAM_RAW_PAYLOAD';
  for (const [status, reasoning, error, code, message] of [
    [400, 'off', { message: 'thinking cannot be disabled ' + secretUpstream }, 'OPENAI_UNSUPPORTED_THINKING_OFF',
      '当前模型不支持关闭思考，建议改选「极低」「低」或「默认」'],
    [422, 'high', { param: 'reasoning_effort', type: 'extra_forbidden' }, 'OPENAI_UNSUPPORTED_REASONING',
      '当前模型不支持所选推理强度，建议改选其他档位或「默认」'],
    [400, 'medium', { message: 'invalid thinking', param: 'model' }, 'OPENAI_BAD_REQUEST'],
    [422, 'high', { message: 'invalid reasoning_effort', param: 'messages[0]' }, 'OPENAI_BAD_REQUEST'],
    [400, 'high', { message: 'invalid reasoning_effort', param: ' ' }, 'OPENAI_BAD_REQUEST'],
    [400, 'off', { message: 'unsupported feature', param: '' }, 'OPENAI_BAD_REQUEST'],
    [400, 'off', { message: 'unknown thinking', code: 'model_not_found' }, 'OPENAI_MODEL_OR_ENDPOINT_NOT_FOUND'],
    [404, 'off', { message: 'unknown thinking' }, 'OPENAI_MODEL_OR_ENDPOINT_NOT_FOUND'],
    [400, 'default', { message: 'unknown thinking' }, 'OPENAI_BAD_REQUEST'],
  ] as const) {
    const warnings: unknown[] = [];
    const result = await testOpenAIConnection({ ...legacy, reasoning }, {
      fetchFn: async () => Response.json({ error: { ...error, untrusted: secretUpstream, apiKey: secret } }, { status }),
      warn: (_, context) => warnings.push(context),
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code);
    assert.equal(result.error.httpStatus, status);
    if (message !== undefined) assert.equal(result.error.message, message);
    assert.doesNotMatch(result.error.message, /thinking|reasoning_effort|none/i);
    assert.doesNotMatch(JSON.stringify({ result, warnings }), /UPSTREAM_RAW_PAYLOAD|test-key-never-log/);
    assert.deepEqual(warnings, [{ operation: 'openai_request', code, httpStatus: status }]);
  }
});

test('422 without reasoning cancels unread and 422 with reasoning stops at 16 KB', async (t) => {
  for (const reasoning of [undefined, 'default', 'high'] as const) {
    let cancelled = 0;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(16 * 1024 + 1)); },
      cancel() { cancelled += 1; },
    }), { status: 422, headers: { 'Content-Type': 'application/json' } });
    assert.ok(response.body);
    const reader = t.mock.method(response.body, 'getReader');
    const result = await testOpenAIConnection({ ...legacy, ...(reasoning === undefined ? {} : { reasoning }) }, {
      fetchFn: async () => response,
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'OPENAI_BAD_REQUEST');
    assert.equal(reader.mock.callCount(), reasoning === 'high' ? 1 : 0);
    assert.equal(cancelled, 1);
  }
});

test('model listing uses a credential-safe GET and deduplicates valid IDs while retaining filter metadata', async () => {
  let calls = 0;
  const result = await listOpenAIModels({ baseUrl: legacy.baseUrl + '/chat/completions/', apiKey: secret }, {
    fetchFn: async (url, options) => {
      calls += 1;
      assert.equal(url, legacy.baseUrl + '/models');
      assert.ok(options);
      const { signal, ...request } = options;
      assert.ok(signal instanceof AbortSignal);
      assert.deepEqual(request, {
        method: 'GET', headers: { Authorization: 'Bearer ' + secret },
        redirect: 'error', credentials: 'omit', cache: 'no-store',
      });
      return Response.json({
        data: [
          { id: ' gpt-5.2 ' }, { id: 'gpt-5.2' }, { id: 'text-embedding-3' }, { id: 'gpt-audio' },
          { id: ' ' }, { id: '\tgpt-bad' }, { id: 'gpt-bad\u007f' }, { id: 42 }, null, {},
        ],
      });
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { ok: true, data: { models: [
    { id: 'gpt-5.2', chat: true }, { id: 'text-embedding-3', chat: false }, { id: 'gpt-audio', chat: false },
  ] } });
});

test('model listing reaches the exact cap and flags only additional valid unique models', async () => {
  const entries = Array.from({ length: MAX_OPENAI_LISTED_MODELS }, (_, i) => ({ id: 'model-' + i }));
  const list = (data: unknown[]) => listOpenAIModels(legacy, {
    fetchFn: async () => Response.json({ data }),
  });
  const expected = entries.map(({ id }) => ({ id, chat: true }));
  assert.equal(expected.length, 1000);
  assert.deepEqual(await list([]), { ok: true, data: { models: [] } });
  assert.deepEqual(await list([...entries, entries[0], { id: '\n' }]), { ok: true, data: { models: expected } });
  assert.deepEqual(await list([...entries, entries[0], { id: 'model-extra' }]),
    { ok: true, data: { models: expected, truncated: true } });
});

test('model listing accepts exactly 512 KB and cancels an oversized response stream', async () => {
  const maxBytes = 512 * 1024;
  const json = JSON.stringify({ data: [{ id: '中文模型' }] });
  const exact = json.padEnd(maxBytes - (Buffer.byteLength(json) - json.length));
  assert.equal(Buffer.byteLength(exact), maxBytes);
  const accepted = await listOpenAIModels(legacy, {
    fetchFn: async () => new Response(exact, { headers: { 'Content-Type': 'application/json' } }),
  });
  assert.deepEqual(accepted, { ok: true, data: { models: [{ id: '中文模型', chat: true }] } });

  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(exact));
      controller.enqueue(Uint8Array.of(32));
    },
    cancel() { cancelled = true; },
  });
  const refused = await listOpenAIModels(legacy, {
    fetchFn: async () => new Response(body, { headers: { 'Content-Type': 'application/json' } }),
  });
  assert.equal(cancelled, true);
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'OPENAI_INVALID_RESPONSE');
  assert.equal(refused.error.message, '接口未返回有效的模型列表（或列表过大），可直接手动输入模型名');
});

test('model listing accepts null and false top-level error values with valid model data', async () => {
  for (const error of [null, false]) {
    const result = await listOpenAIModels(legacy, {
      fetchFn: async () => Response.json({ error, data: [{ id: 'gpt-5.2' }] }),
    });
    assert.deepEqual(result, { ok: true, data: { models: [{ id: 'gpt-5.2', chat: true }] } });
  }
});

test('model listing rejects malformed data and uses fixed list-specific HTTP messages', async () => {
  const invalidMessage = '接口未返回有效的模型列表（或列表过大），可直接手动输入模型名';
  const cases: Array<[Response, OpenAIErrorCode, string]> = [
    [Response.json({ error: { message: secret }, data: [] }), 'OPENAI_INVALID_RESPONSE', invalidMessage],
    [Response.json({ error: true, data: [] }), 'OPENAI_INVALID_RESPONSE', invalidMessage],
    [Response.json({ error: '', data: [] }), 'OPENAI_INVALID_RESPONSE', invalidMessage],
    [Response.json({ error: 0, data: [] }), 'OPENAI_INVALID_RESPONSE', invalidMessage],
    [Response.json({ data: { id: secret } }), 'OPENAI_INVALID_RESPONSE', invalidMessage],
    [new Response('<html>' + secret, { headers: { 'Content-Type': 'text/html' } }), 'OPENAI_INVALID_RESPONSE', invalidMessage],
    [Response.json({ error: { message: secret } }, { status: 404 }), 'OPENAI_MODEL_OR_ENDPOINT_NOT_FOUND',
      '模型列表接口不可用，请核对接口地址，也可直接手动输入模型名'],
    [Response.json({ error: { message: secret } }, { status: 400 }), 'OPENAI_BAD_REQUEST',
      '获取模型列表请求被拒绝，请核对接口地址，也可直接手动输入模型名'],
  ];
  const warnings: unknown[] = [];
  for (const [response, code, message] of cases) {
    const result = await listOpenAIModels(legacy, {
      fetchFn: async () => response,
      warn: (_, context) => warnings.push(context),
    });
    assert.deepEqual(result, { ok: false, error: { code, message, action: 'list_models', httpStatus: response.status } });
  }
  assert.deepEqual(warnings, cases.map(([response, code]) => ({
    operation: 'list_openai_models', code, httpStatus: response.status,
  })));
  assert.doesNotMatch(JSON.stringify(warnings), /test-key-never-log/);
});

test('model listing shares its deadline between waiting for fetch and reading a stalled stream', { timeout: 2000 }, async () => {
  let fetchSignal: AbortSignal | null | undefined;
  const neverResponds = await listOpenAIModels(legacy, {
    timeoutMs: 20,
    fetchFn: (_input, options) => {
      fetchSignal = options?.signal;
      return new Promise<Response>(() => {});
    },
  });
  assert.equal(neverResponds.ok, false);
  assert.equal(neverResponds.error.code, 'OPENAI_TIMEOUT');
  assert.equal(fetchSignal?.aborted, true);
  let cancelled = false;
  const partial = await listOpenAIModels(legacy, {
    timeoutMs: 20,
    fetchFn: async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"data":')); },
      cancel() { cancelled = true; },
    }), { headers: { 'Content-Type': 'application/json' } }),
  });
  assert.equal(partial.ok, false);
  assert.equal(partial.error.code, 'OPENAI_TIMEOUT');
  assert.equal(partial.error.httpStatus, 200);
  assert.equal(cancelled, true);
});

test('theme messages default to system, persist all three modes in arrival order, and reject invalid values', async () => {
  const { area, writes, values, reads } = makeStorage({ [STORAGE_KEYS.THEME]: 'invalid' });
  assert.deepEqual(await handleMessage({ type: 'GET_THEME' }, area), { ok: true, theme: 'system' });
  assert.equal(parsePanelTheme('Dark'), null);
  assert.equal(parsePanelTheme(' dark '), null);
  assert.equal(await readPanelTheme(), 'system');

  const modes = ['dark', 'light', 'system'] as const;
  const firstWrite = held<void>();
  const attempts: unknown[] = [];
  const set = area.set;
  area.set = async (items) => {
    attempts.push(items[STORAGE_KEYS.THEME]);
    if (attempts.length === 1) await firstWrite.promise;
    await set(items);
  };
  const pending = Promise.all(modes.map((theme) => handleMessage({ type: 'SET_THEME', theme }, area)));
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(attempts, ['dark']);
    assert.deepEqual(writes, []);
  } finally {
    firstWrite.resolve();
  }
  assert.deepEqual(await pending, modes.map((theme) => ({ ok: true, theme })));
  assert.deepEqual(writes, modes.map((theme) => ({ [STORAGE_KEYS.THEME]: theme })));
  assert.deepEqual(PANEL_THEMES, ['system', 'light', 'dark']);
  assert.deepEqual(await handleMessage({ type: 'SET_THEME', theme: 'sepia' }, area),
    { ok: false, error: 'INVALID_THEME' });
  assert.equal(writes.length, modes.length);
  assert.equal(values[STORAGE_KEYS.THEME], 'system');

  await initializeDefaultState(area);
  assert.deepEqual(reads, [STORAGE_KEYS.THEME, [STORAGE_KEYS.ENABLED, STORAGE_KEYS.BATCH_SIZE]]);
  assert.deepEqual(Object.keys(writes.at(-1) ?? {}), [STORAGE_KEYS.ENABLED, STORAGE_KEYS.BATCH_SIZE]);
  for (const key of [STORAGE_KEYS.OPENAI_CONFIG, STORAGE_KEYS.OPENAI_MODELS, STORAGE_KEYS.THEME]) {
    assert.equal(key.startsWith('xat_cache:'), false);
  }
});

test('list and skip-save probe both request synchronously and never pre-read or write the saved models', async () => {
  const { area, reads, writes, values } = makeStorage({ [STORAGE_KEYS.OPENAI_MODELS]: modelsStore });
  const events: string[] = [];
  const deps: HandleMessageDeps = {
    permissions: {
      request: async ({ origins }) => {
        events.push('request');
        assert.deepEqual(origins, ['https://provider.test/*']);
        return true;
      },
      contains: async () => { events.push('contains'); return true; },
    },
    fetchFn: async (url, options) => {
      events.push(String(options?.method));
      if (options?.method === 'GET') {
        assert.equal(url, legacy.baseUrl + '/models');
        return Response.json({ data: [{ id: 'gpt-5.2' }] });
      }
      return fetchChat(url, options);
    },
  };
  const listing = handleMessage({ ...listRequest, requestPermission: true }, area, undefined, deps);
  assert.deepEqual(events, ['request']);
  assert.deepEqual(await listing, { ok: true, openaiModelList: { models: [{ id: 'gpt-5.2', chat: true }] } });
  const probe = handleMessage({ ...probeRequest, requestPermission: true, skipSave: true }, area, undefined, deps);
  assert.deepEqual(events, ['request', 'GET', 'request']);
  assert.deepEqual(await probe, {
    ok: true, openaiTest: { connected: true, baseUrl: legacy.baseUrl, model: legacy.model },
  });
  assert.deepEqual(events, ['request', 'GET', 'request', 'POST']);
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
  assert.deepEqual(values[STORAGE_KEYS.OPENAI_MODELS], modelsStore);
});

test('non-gesture rejection, denial, invalid input and failed permission recheck do not fetch or open a fallback', async () => {
  const { area, writes } = makeStorage();
  for (const message of [listRequest, { ...probeRequest, skipSave: true }] as const) {
    let fallbacks = 0;
    let networkCalls = 0;
    const deps: HandleMessageDeps = {
      fetchFn: async () => { networkCalls += 1; return Response.json({ data: [] }); },
      openFallback: async () => { fallbacks += 1; },
    };
    for (const request of [
      async () => false,
      () => { throw new TypeError(secret); },
      async () => { throw new TypeError(secret); },
    ]) {
      let containsCalls = 0;
      const warnings: unknown[] = [];
      const response = await handleMessage({ ...message, requestPermission: true }, area, (_, fields) => warnings.push(fields), {
        ...deps, permissions: { request, contains: async () => { containsCalls += 1; return true; } },
      });
      expectOpenAIError(response, 'OPENAI_PERMISSION_DENIED');
      assert.equal(containsCalls, 0);
      assert.doesNotMatch(JSON.stringify(warnings), /test-key-never-log/);
    }
    let requests = 0;
    expectOpenAIError(await handleMessage(message, area, undefined, {
      ...deps, permissions: { request: async () => { requests += 1; return true; }, contains: async () => false },
    }), 'OPENAI_PERMISSION_DENIED');
    assert.equal(requests, 0);
    expectOpenAIError(await handleMessage({ ...message, requestPermission: true }, area, undefined, {
      ...deps,
      permissions: {
        request: () => { throw new Error('Requires user gesture'); },
        contains: async () => { throw new Error(secret); },
      },
    }), 'OPENAI_PERMISSION_DENIED');
    assert.equal(networkCalls, 0);
    assert.equal(fallbacks, 0);
  }

  let permissionCalls = 0;
  let networkCalls = 0;
  expectOpenAIError(await handleMessage({ ...listRequest, apiKey: '\n', requestPermission: true }, area, undefined, {
    permissions: {
      request: async () => { permissionCalls += 1; return true; },
      contains: async () => { permissionCalls += 1; return true; },
    },
    fetchFn: async () => { networkCalls += 1; return Response.json({ data: [] }); },
  }), 'OPENAI_INVALID_API_KEY');
  assert.equal(permissionCalls, 0);
  assert.equal(networkCalls, 0);
  assert.deepEqual(writes, []);
});

test('list and skip-save probe recover an existing grant after sync and async gesture errors', async () => {
  const { area, writes } = makeStorage();
  for (const message of [listRequest, { ...probeRequest, skipSave: true }] as const) {
    for (const request of [
      () => { throw new Error('Requires user gesture'); },
      async () => { throw new Error('Requires user gesture'); },
    ]) {
      let checked = false;
      let fallbacks = 0;
      const response = await handleMessage({ ...message, requestPermission: true }, area, undefined, {
        permissions: {
          request,
          contains: async ({ origins }) => {
            assert.deepEqual(origins, ['https://provider.test/*']);
            checked = true;
            return true;
          },
        },
        fetchFn: async (input, options) => {
          assert.equal(checked, true);
          return message.type === 'LIST_OPENAI_MODELS' ? Response.json({ data: [] }) : fetchChat(input, options);
        },
        openFallback: async () => { fallbacks += 1; },
      });
      assert.ok(response.ok);
      assert.equal(fallbacks, 0);
    }
  }
  assert.deepEqual(writes, []);
});

test('list and skip-save probe share one fallback window and preserve both storage keys', { timeout: 2000 }, async () => {
  const existing = { [STORAGE_KEYS.OPENAI_MODELS]: modelsStore, [STORAGE_KEYS.OPENAI_CONFIG]: legacy };
  const { area, reads, writes, values } = makeStorage(existing);
  type Listener = Parameters<NonNullable<BackgroundDeps['runtime']>['onMessage']['addListener']>[0];
  const listeners: Listener[] = [];
  const popupUrl = 'chrome-extension://xat-unit-test/popup/popup.html';
  const windowsCreated: unknown[] = [];
  let requests = 0;
  let contains = 0;
  let networkCalls = 0;
  registerBackgroundListeners({
    storageArea: area,
    runtime: {
      onInstalled: { addListener() {} },
      onMessage: { addListener: (listener) => listeners.push(listener) },
      getURL: (path) => 'chrome-extension://xat-unit-test/' + path,
    },
    permissions: {
      request() {
        requests += 1;
        if (requests === 1) throw new Error('Requires user gesture');
        return Promise.reject(new Error('Requires user gesture'));
      },
      async contains() { contains += 1; return false; },
    },
    windows: {
      create: async (options) => { windowsCreated.push(options); return { id: 15 }; },
      getCurrent: async () => ({ left: -900, top: 40, width: 800, height: 900 }),
      update: async () => { assert.fail('Should share the in-flight opening'); },
    },
    fetchFn: async () => { networkCalls += 1; return Response.json({ data: [] }); },
  });
  assert.equal(listeners.length, 1);
  function send(message: ExtensionMessage): Promise<ExtensionResponse> {
    return new Promise((resolve) => assert.equal(listeners[0](message, {}, resolve), true));
  }
  const listed = send({ ...listRequest, requestPermission: true });
  const tested = send({ ...probeRequest, skipSave: true, requestPermission: true });
  assert.equal(requests, 2);
  const listError = expectOpenAIError(await listed, 'OPENAI_PERMISSION_NEEDS_GESTURE');
  const testError = expectOpenAIError(await tested, 'OPENAI_PERMISSION_NEEDS_GESTURE');
  assert.deepEqual(listError, {
    code: 'OPENAI_PERMISSION_NEEDS_GESTURE', message: manualRetry, action: 'list_models', fallbackOpened: true,
  });
  assert.deepEqual(testError, {
    code: 'OPENAI_PERMISSION_NEEDS_GESTURE', message: manualRetry, skipSave: true, fallbackOpened: true,
  });
  assert.deepEqual(windowsCreated, [{
    url: popupUrl, type: 'popup', left: -778, top: 120, width: 556, height: 740, focused: true,
  }]);
  assert.equal(contains, 2);
  assert.equal(networkCalls, 0);
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
  assert.deepEqual(values, existing);
});

test('failure to open a fallback is sanitized for both non-saving actions', async () => {
  const { area, writes } = makeStorage();
  const warnings: unknown[] = [];
  let fetchCalls = 0;
  const deps: HandleMessageDeps = {
    permissions: {
      request: async () => { throw new Error('Requires user gesture'); },
      contains: async () => false,
    },
    openFallback: async () => { throw new TypeError(secret); },
    fetchFn: async () => { fetchCalls += 1; return Response.json({ data: [] }); },
  };
  for (const message of [listRequest, { ...probeRequest, skipSave: true }] as const) {
    const response = await handleMessage({ ...message, requestPermission: true }, area, (_, fields) => warnings.push(fields), deps);
    const error = expectOpenAIError(response, 'OPENAI_PERMISSION_NEEDS_GESTURE');
    assert.equal(error?.message, manualRetryWithoutWindow);
    assert.equal(error.fallbackOpened, false);
  }
  assert.deepEqual(warnings, Array(2).fill({ operation: 'open_settings_window', errorName: 'TypeError' }));
  assert.equal(fetchCalls, 0);
  assert.deepEqual(writes, []);
});

test('a committed V2 model save supersedes an older V1 connection test waiting on the network', { timeout: 2000 }, async () => {
  const { area, writes, values } = makeStorage();
  const started = held<void>();
  const network = held<Response>();
  const old = handleMessage(probeRequest, area, undefined, {
    permissions: { contains: async () => true, request: async () => true },
    fetchFn: () => { started.resolve(); return network.promise; },
  });
  await started.promise;
  const expectedMirror = { ...legacy, reasoning: 'high' };
  assert.deepEqual(await handleMessage({ type: 'SET_OPENAI_MODELS', store: modelsStore }, area),
    { ok: true, openaiModels: modelsStore });
  network.resolve(await fetchChat(legacy.baseUrl));
  assert.deepEqual(await old, {
    ok: true, openaiTest: { connected: true, baseUrl: legacy.baseUrl, model: legacy.model, configSaved: false },
  });
  assert.deepEqual(writes, [{ [STORAGE_KEYS.OPENAI_MODELS]: modelsStore, [STORAGE_KEYS.OPENAI_CONFIG]: expectedMirror }]);
  assert.deepEqual(values[STORAGE_KEYS.OPENAI_CONFIG], expectedMirror);
});

test('V2 and legacy writes share the queue, keep arrival order and recover after a sanitized rejected write', { timeout: 2000 }, async () => {
  const { area, reads, writes, values } = makeStorage();
  const first = held<void>();
  const firstStarted = held<void>();
  const calls: Array<Record<string, unknown>> = [];
  const save = area.set;
  area.set = async (items) => {
    calls.push(items);
    if (calls.length === 1) {
      firstStarted.resolve();
      await first.promise;
      const error = new Error(secret);
      error.name = 'private-' + secret;
      throw error;
    }
    await save(items);
  };

  const warnings: unknown[] = [];
  const rejected = handleMessage({ type: 'SET_OPENAI_MODELS', store: modelsStore }, area, (_, fields) => warnings.push(fields));
  await firstStarted.promise;
  const oldSaved = handleMessage({ type: 'SET_OPENAI_CONFIG', config: legacy }, area);
  const nextStore: OpenAIModelsStore = { ...modelsStore, profiles: [{ ...profile, model: 'next', reasoning: 'low' }] };
  const newSaved = handleMessage({ type: 'SET_OPENAI_MODELS', store: nextStore }, area);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.deepEqual(reads, []);
  first.resolve();
  assert.deepEqual(await rejected, { ok: false, error: 'UnknownError' });
  assert.deepEqual(warnings, [{ operation: 'set_openai_models', errorName: 'UnknownError' }]);
  assert.deepEqual(await oldSaved, { ok: true, openaiConfig: legacy });
  assert.deepEqual(await newSaved, { ok: true, openaiModels: nextStore });
  assert.deepEqual(writes, [
    { [STORAGE_KEYS.OPENAI_CONFIG]: legacy },
    { [STORAGE_KEYS.OPENAI_MODELS]: nextStore, [STORAGE_KEYS.OPENAI_CONFIG]: { ...legacy, model: 'next', reasoning: 'low' } },
  ]);
  const invalid = { ...modelsStore, profiles: [{ ...profile, id: '\n' }] };
  expectOpenAIError(await handleMessage({ type: 'SET_OPENAI_MODELS', store: invalid }, area), 'OPENAI_BAD_REQUEST');
  assert.equal(calls.length, 3);
  assert.deepEqual(values[STORAGE_KEYS.OPENAI_MODELS], nextStore);
});

test('manual translation uses the V2 active profile and never calls the legacy mirror or requests permission', async () => {
  const active: OpenAIModelProfile = {
    ...profile, id: 'active', baseUrl: 'https://deepseek.com/team', apiKey: 'active-test-key', model: 'next', reasoning: 'off',
  };
  const v2: OpenAIModelsStore = { version: 2, activeId: active.id, profiles: [profile, active] };
  const { area, writes } = makeStorage({
    [STORAGE_KEYS.OPENAI_MODELS]: v2,
    [STORAGE_KEYS.OPENAI_CONFIG]: legacy,
  });
  let requests = 0;
  let fallbacks = 0;
  const checkedOrigins: string[][] = [];
  const queriedUrls: string[] = [];
  const message = { type: 'TRANSLATE_WITH_OPENAI', requestId: 'request-1', tweetId: 'post-1', encodedText: 'source' };
  const deps: HandleMessageDeps = {
    permissions: {
      request: async () => { requests += 1; return false; },
      contains: async ({ origins }) => { checkedOrigins.push(origins); return true; },
    },
    async openFallback() { fallbacks += 1; },
    fetchFn: async (input, options) => {
      queriedUrls.push(String(input));
      assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer ' + active.apiKey);
      const request: Record<string, unknown> = JSON.parse(String(options?.body));
      const { model, messages, ...optional } = request;
      assert.equal(model, active.model);
      assert.ok(Array.isArray(messages));
      assert.deepEqual(messages.at(-1), { role: 'user', content: 'source' });
      assert.deepEqual(optional, { thinking: { type: 'disabled' } });
      return fetchChat(input, options);
    },
  };
  assert.deepEqual(await handleMessage(message, area, undefined, deps),
    { ok: true, openaiTranslation: { tweetId: 'post-1', content: '译文' } });
  assert.deepEqual(checkedOrigins, [['https://deepseek.com/*']]);
  assert.deepEqual(queriedUrls, [active.baseUrl + '/chat/completions']);
  const empty = makeStorage({ [STORAGE_KEYS.OPENAI_MODELS]: EMPTY_OPENAI_MODELS_STORE, [STORAGE_KEYS.OPENAI_CONFIG]: legacy });
  expectOpenAIError(await handleMessage(message, empty.area, undefined, deps), 'OPENAI_NOT_CONFIGURED');
  assert.equal(checkedOrigins.length, 1);
  assert.equal(queriedUrls.length, 1);
  assert.equal(requests, 0);
  assert.equal(fallbacks, 0);
  assert.deepEqual(writes, []);
});

test('a failed V2 write does not invalidate an older connection test that can still save', { timeout: 2000 }, async () => {
  const { area, writes } = makeStorage();
  const push = area.set;
  area.set = async (items) => {
    if (STORAGE_KEYS.OPENAI_MODELS in items) throw new Error(secret);
    await push(items);
  };
  const started = held<void>();
  const network = held<Response>();
  const probe = handleMessage(probeRequest, area, undefined, {
    permissions: { contains: async () => true, request: async () => true },
    fetchFn: () => { started.resolve(); return network.promise; },
  });
  await started.promise;
  assert.deepEqual(await handleMessage({ type: 'SET_OPENAI_MODELS', store: modelsStore }, area),
    { ok: false, error: 'Error' });
  network.resolve(await fetchChat(legacy.baseUrl));
  assert.deepEqual(await probe, {
    ok: true, openaiTest: { connected: true, baseUrl: legacy.baseUrl, model: legacy.model },
  });
  assert.deepEqual(writes, [{ [STORAGE_KEYS.OPENAI_CONFIG]: legacy }]);
});
