import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeFallbackHeight,
  handleMessage,
  initializeDefaultState,
  registerBackgroundListeners,
} from '../src/background/index.ts';
import type { BackgroundDeps } from '../src/background/index.ts';
import {
  OPENAI_MAX_ERROR_BODY_BYTES,
  OPENAI_MAX_SUCCESS_BODY_BYTES,
  OPENAI_TEST_TIMEOUT_MS,
  requestOpenAIChatCompletion,
  testOpenAIConnection,
} from '../src/background/openai-client.ts';
import { createPersistentTranslationCache, makeCacheKey } from '../src/shared/cache.ts';
import type { BaseUrlErrorDetail, OpenAIErrorCode } from '../src/shared/errors.ts';
import type { ExtensionMessage, ExtensionResponse } from '../src/shared/messages.ts';
import {
  EMPTY_OPENAI_CONFIG,
  OPENAI_BASE_URL_PLACEHOLDER,
  isOpenAIConfigComplete,
  isOpenAIConfigPayload,
  parseStoredOpenAIConfig,
  readOpenAIConfig,
  toChatCompletionsUrl,
  toHostPermissionOrigin,
  validateAndNormalizeApiKey,
  validateAndNormalizeBaseUrl,
  validateOpenAIConfigForSave,
  validateOpenAIConfigForTest,
  writeOpenAIConfig,
} from '../src/shared/openai-config.ts';
import { STORAGE_KEYS } from '../src/shared/storage.ts';

const config = { baseUrl: 'https://example.test:8443/custom', apiKey: 'UNIT_TEST_SECRET', model: 'test-model' };
const rawConfig = { baseUrl: ' HTTPS://EXAMPLE.TEST:8443/custom/ ', apiKey: ' UNIT_TEST_SECRET ', model: ' test-model ' };
const configKey = STORAGE_KEYS.OPENAI_CONFIG;
const origins = { origins: ['https://example.test/*'] };

function held<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

function settle(): Promise<void> {
  return new Promise((done) => setImmediate(done));
}

function createStorage(initial: Record<string, unknown> = {}) {
  const data = { ...initial };
  const reads: Array<string | string[] | null> = [];
  const writes: Record<string, unknown>[] = [];
  const removals: string[] = [];
  return {
    data, reads, writes, removals,
    area: {
      async get(keys: string | string[] | null = null): Promise<Record<string, unknown>> {
        reads.push(keys);
        if (keys === null) return { ...data };
        return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, data[key]]));
      },
      async set(items: Record<string, unknown>): Promise<void> {
        writes.push(items);
        Object.assign(data, items);
      },
      async remove(keys: string | string[]): Promise<void> {
        for (const key of Array.isArray(keys) ? keys : [keys]) {
          removals.push(key);
          delete data[key];
        }
      },
    },
  };
}

function testMessage(requestPermission?: boolean): ExtensionMessage {
  return { type: 'TEST_OPENAI_CONNECTION', config: rawConfig, requestPermission };
}

function assertOpenAIResponseError(response: ExtensionResponse, code: OpenAIErrorCode) {
  assert.equal(response.ok, false);
  if (response.ok) assert.fail('Expected a failed response');
  assert.equal(response.error, code);
  assert.equal(response.openaiError?.code, code);
  return response.openaiError;
}

function successBody(content: unknown = 'OK') {
  return { choices: [{ message: { content } }] };
}

const fetchOk: typeof fetch = async () => Response.json(successBody());
const unexpectedFetch: typeof fetch = async () => assert.fail('A request must not start');

test('Base URL normalization preserves the endpoint port and path while narrowing the permission to the host', () => {
  assert.equal(OPENAI_BASE_URL_PLACEHOLDER, 'https://api.openai.com/v1');
  assert.deepEqual(validateAndNormalizeBaseUrl(' HTTPS://EXAMPLE.TEST:8443/custom/// '), {
    ok: true, normalized: config.baseUrl,
  });
  assert.equal(toHostPermissionOrigin(config.baseUrl), 'https://example.test/*');
  assert.equal(toChatCompletionsUrl(config.baseUrl), 'https://example.test:8443/custom/chat/completions');
  assert.equal(toChatCompletionsUrl('https://example.test/chat/completions///'), 'https://example.test/chat/completions');
  assert.equal(toChatCompletionsUrl('https://example.test'), 'https://example.test/chat/completions');
  assert.equal(toChatCompletionsUrl('https://example.test/@provider'), 'https://example.test/@provider/chat/completions');
  assert.equal(toChatCompletionsUrl(OPENAI_BASE_URL_PLACEHOLDER), 'https://api.openai.com/v1/chat/completions');
  for (const host of ['localhost', '127.0.0.1']) {
    const baseUrl = 'http://' + host + ':11434';
    assert.equal(toHostPermissionOrigin(baseUrl), 'http://' + host + '/*');
    assert.equal(toChatCompletionsUrl(baseUrl), baseUrl + '/chat/completions');
  }
});

test('long runs of slashes within a Base URL preserve the path and trim only its tail in milliseconds', () => {
  const prefix = 'https://example.com/' + '/'.repeat(50_000) + 'a';
  const raw = prefix + '///';
  const start = performance.now();
  const normalized = validateAndNormalizeBaseUrl(raw);
  const endpoint = toChatCompletionsUrl(raw);
  const elapsedMs = performance.now() - start;

  assert.deepEqual(normalized, { ok: true, normalized: prefix });
  assert.equal(endpoint, prefix + '/chat/completions');
  assert.ok(elapsedMs < 500, 'Long path normalization took ' + elapsedMs + ' ms');
});

test('Base URL validation rejects unsafe forms before permission or endpoint derivation', () => {
  const cases: Array<[string, BaseUrlErrorDetail]> = [
    ['https://host\n?', 'control_chars'],
    ['https://host\t/v1', 'control_chars'],
    ['https://host\u007f', 'control_chars'],
    [' ', 'malformed'],
    ['https://host?', 'query_or_hash'],
    ['https://host#', 'query_or_hash'],
    ['https://host/v1?a=1', 'query_or_hash'],
    ['https:@example.com', 'malformed'],
    ['https:/@example.com', 'malformed'],
    ['https:example.com/v1', 'malformed'],
    ['https:///example.com', 'malformed'],
    ['https:///@example.com', 'malformed'],
    ['https://\\example.com', 'malformed'],
    ['ftp://[::1]', 'malformed'],
    ['https://', 'malformed'],
    ['https://@host', 'credentials'],
    ['https://user:pass@host/v1', 'credentials'],
    ['http://[::1]:11434', 'ipv6_loopback'],
    ['https://[2001:db8::1]/v1', 'ipv6_loopback'],
    ['https://*/v1', 'malformed'],
    ['https://%2a/v1', 'malformed'],
    ['https://*.example.com/v1', 'malformed'],
    ['http://localhost.', 'trailing_dot'],
    ['https://api.openai.com.', 'trailing_dot'],
    ['http://example.test', 'http_non_loopback'],
    ['http://127.0.0.2', 'http_non_loopback'],
  ];
  for (const [value, detail] of cases) {
    const result = validateAndNormalizeBaseUrl(value);
    if (result.ok) assert.fail('Expected invalid Base URL: ' + JSON.stringify(value));
    assert.equal(result.code, 'OPENAI_INVALID_BASE_URL');
    assert.equal(result.detail, detail, value);
    assert.equal(toHostPermissionOrigin(value), null);
    assert.equal(toChatCompletionsUrl(value), null);
    if (detail === 'ipv6_loopback') assert.match(result.message, /127\.0\.0\.1.*localhost/u);
  }
});

test('API Key requires a trimmed ISO-8859-1 value and rejects ASCII controls before trim', () => {
  assert.deepEqual(validateAndNormalizeApiKey(' key\u0085\u00ff '), { ok: true, normalized: 'key\u0085\u00ff' });
  assert.deepEqual(validateAndNormalizeApiKey(' '), { ok: true, normalized: '' });
  for (const value of ['key\r\n', '\tkey', '\n', 'key\u0000', 'key\u007f', 'key\u0100', 'key中文', 'key🙂']) {
    const result = validateAndNormalizeApiKey(value);
    if (result.ok) assert.fail('Expected invalid API Key');
    assert.equal(result.code, 'OPENAI_INVALID_API_KEY');
  }
});

test('configuration requires a plain payload and reports missing test fields in display order', () => {
  const invalid = Object.assign(new Date(), config);
  for (const raw of [null, undefined, [], invalid, { ...config, model: 42 }]) {
    assert.equal(isOpenAIConfigPayload(raw), false);
    const save = validateOpenAIConfigForSave(raw);
    if (save.ok) assert.fail('Expected malformed save payload');
    assert.equal(save.error.code, 'OPENAI_BAD_REQUEST');
    const probe = validateOpenAIConfigForTest(raw);
    if (probe.ok) assert.fail('Expected malformed test payload');
    assert.deepEqual(probe.error.missingFields, ['baseUrl', 'apiKey', 'model']);
  }
  assert.equal(isOpenAIConfigPayload(rawConfig), true);
  assert.equal(isOpenAIConfigComplete(rawConfig), true);
  assert.equal(isOpenAIConfigComplete(null), false);
  assert.equal(isOpenAIConfigComplete({ ...config, model: '\n' }), false);
  assert.deepEqual(validateOpenAIConfigForSave(rawConfig), { ok: true, config });
  assert.deepEqual(validateOpenAIConfigForSave({ baseUrl: ' ', apiKey: ' ', model: '\n' }), {
    ok: true, config: EMPTY_OPENAI_CONFIG,
  });
  assert.deepEqual(validateOpenAIConfigForTest(rawConfig), {
    ok: true, config, originPattern: origins.origins[0],
    endpointUrl: 'https://example.test:8443/custom/chat/completions',
  });
  const missing = validateOpenAIConfigForTest({ baseUrl: ' ', apiKey: ' ', model: '\n' });
  assert.deepEqual(missing, {
    ok: false,
    error: {
      code: 'OPENAI_NOT_CONFIGURED', missingFields: ['baseUrl', 'apiKey', 'model'],
      message: '请先填写：接口地址、密钥、模型名',
    },
  });
  for (const [field, code] of [['baseUrl', 'OPENAI_INVALID_BASE_URL'], ['apiKey', 'OPENAI_INVALID_API_KEY']] as const) {
    for (const validate of [validateOpenAIConfigForTest, validateOpenAIConfigForSave]) {
      const result = validate({ ...config, [field]: '\n' });
      if (result.ok) assert.fail('Expected validation failure for ' + field);
      assert.equal(result.error.code, code);
      assert.equal(result.error.missingFields, undefined);
    }
  }
});

test('storage repairs invalid fields independently, persists clear via set, and rejects missing write storage', async () => {
  assert.equal(configKey, 'xat_openai_config');
  const empty = await readOpenAIConfig();
  assert.deepEqual(empty, EMPTY_OPENAI_CONFIG);
  assert.notStrictEqual(empty, EMPTY_OPENAI_CONFIG);
  assert.deepEqual(parseStoredOpenAIConfig([]), EMPTY_OPENAI_CONFIG);
  const { area, data, reads, writes, removals } = createStorage({
    [configKey]: { ...rawConfig, apiKey: 'key\r' },
  });
  assert.deepEqual(await readOpenAIConfig(area), { ...config, apiKey: '' });
  assert.deepEqual(reads, [configKey]);
  assert.deepEqual(parseStoredOpenAIConfig({ ...rawConfig, baseUrl: 3, model: false }), {
    baseUrl: '', apiKey: config.apiKey, model: '',
  });
  await assert.rejects(writeOpenAIConfig({ ...config, baseUrl: '\t' }, area), RangeError);
  await assert.rejects(writeOpenAIConfig({ ...config, apiKey: '\r' }, null), RangeError);
  await assert.rejects(writeOpenAIConfig(config, null), { message: 'Storage area unavailable' });
  assert.deepEqual(writes, []);
  assert.deepEqual(await writeOpenAIConfig(rawConfig, area), config);
  assert.deepEqual(await writeOpenAIConfig(EMPTY_OPENAI_CONFIG, area), EMPTY_OPENAI_CONFIG);
  assert.deepEqual(writes, [{ [configKey]: config }, { [configKey]: EMPTY_OPENAI_CONFIG }]);
  assert.deepEqual(removals, []);
  assert.deepEqual(data[configKey], EMPTY_OPENAI_CONFIG);
});

test('cache cleanup excludes OpenAI config and startup reads and initializes only existing default keys', async () => {
  const cacheKey = makeCacheKey('100');
  const { area, data, removals } = createStorage({ [configKey]: config, [cacheKey]: 'invalid cache record' });
  const cache = createPersistentTranslationCache({ area });
  assert.deepEqual(await cache.cleanupExpiredAndEvict(), { removedExpired: 0, removedInvalid: 1, removedEvicted: 0 });
  assert.deepEqual(removals, [cacheKey]);
  assert.deepEqual(data[configKey], config);

  const startup = createStorage();
  await initializeDefaultState(startup.area);
  assert.deepEqual(startup.reads, [[STORAGE_KEYS.ENABLED, STORAGE_KEYS.BATCH_SIZE]]);
  assert.deepEqual(startup.writes, [{ [STORAGE_KEYS.ENABLED]: true, [STORAGE_KEYS.BATCH_SIZE]: 20 }]);
  assert.equal(Object.hasOwn(startup.data, configKey), false);
});

test('connection probe makes one minimal Chat Completions request with redirects, cookies and caching disabled', async () => {
  assert.equal(OPENAI_TEST_TIMEOUT_MS, 15_000);
  const requests: Array<{ url: unknown; init: RequestInit | undefined }> = [];
  const result = await testOpenAIConnection(rawConfig, {
    fetchFn: async (url, init) => {
      requests.push({ url, init });
      return Response.json(successBody());
    },
  });
  assert.deepEqual(result, { ok: true, data: { connected: true, config } });
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.url, 'https://example.test:8443/custom/chat/completions');
  assert.ok(request.init?.signal instanceof AbortSignal);
  const { signal, ...init } = request.init;
  assert.equal(signal.aborted, false);
  assert.deepEqual(init, {
    method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.apiKey },
    body: JSON.stringify({ model: config.model, messages: [{ role: 'user', content: 'Reply with OK.' }] }),
  });
});

const statusCases: Array<[number, unknown, OpenAIErrorCode]> = [
  [401, {}, 'OPENAI_AUTH_FAILED'],
  [403, {}, 'OPENAI_AUTH_FAILED'],
  [402, {}, 'OPENAI_QUOTA_EXCEEDED'],
  [429, { error: { code: 'rate_limit_exceeded', message: 'insufficient_quota' } }, 'OPENAI_RATE_LIMITED'],
  [429, { error: { code: 'INSUFFICIENT_QUOTA' } }, 'OPENAI_QUOTA_EXCEEDED'],
  [429, { error: { type: 'insufficient_quota' } }, 'OPENAI_QUOTA_EXCEEDED'],
  [400, { error: { code: 'model_not_found' } }, 'OPENAI_MODEL_OR_ENDPOINT_NOT_FOUND'],
  [400, { error: { type: 'MODEL_NOT_FOUND' } }, 'OPENAI_MODEL_OR_ENDPOINT_NOT_FOUND'],
  [400, { error: { message: 'model_not_found' } }, 'OPENAI_BAD_REQUEST'],
  [404, { error: { code: 'model_not_found' } }, 'OPENAI_MODEL_OR_ENDPOINT_NOT_FOUND'],
  [404, {}, 'OPENAI_MODEL_OR_ENDPOINT_NOT_FOUND'],
  [408, {}, 'OPENAI_TIMEOUT'],
  [422, {}, 'OPENAI_BAD_REQUEST'],
  [500, {}, 'OPENAI_SERVER_ERROR'],
  [302, {}, 'OPENAI_REDIRECT_BLOCKED'],
  [204, null, 'OPENAI_INVALID_RESPONSE'],
];

for (const [status, body, code] of statusCases) {
  test('probe maps HTTP ' + status + ' ' + JSON.stringify(body) + ' to ' + code, async () => {
    const result = await testOpenAIConnection(config, {
      fetchFn: async () => body === null ? new Response(null, { status }) : Response.json(body, { status }),
    });
    if (result.ok) assert.fail('Expected a structured HTTP failure');
    assert.equal(result.error.code, code);
    assert.equal(result.error.httpStatus, status);
  });
}

test('probe rejects opaque redirects and classifies redirect exceptions without leaking their cause', async () => {
  const warnings: unknown[] = [];
  const opaque = new Response(null);
  Object.defineProperty(opaque, 'type', { value: 'opaqueredirect' });
  const blocked = await testOpenAIConnection(config, { fetchFn: async () => opaque });
  if (blocked.ok) assert.fail('Expected opaque redirect to fail');
  assert.equal(blocked.error.code, 'OPENAI_REDIRECT_BLOCKED');

  const result = await testOpenAIConnection(config, {
    fetchFn: async () => {
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect ' + config.apiKey) });
    },
    warn: (message, context) => warnings.push({ message, context }),
  });
  if (result.ok) assert.fail('Expected redirect exception to fail');
  assert.equal(result.error.code, 'OPENAI_REDIRECT_BLOCKED');
  assert.deepEqual(warnings, [{
    message: '[x-auto-translate] openai request failed',
    context: { operation: 'openai_request', code: 'OPENAI_REDIRECT_BLOCKED' },
  }]);
  assert.equal(JSON.stringify({ result, warnings }).includes(config.apiKey), false);
});

test('HTTP 200 must contain usable assistant content in a valid Chat Completions response', async () => {
  const fakeSuccesses = [
    new Response('<html>OK</html>', { headers: { 'Content-Type': 'text/html' } }),
    new Response(JSON.stringify(successBody()), { headers: { 'Content-Type': 'text/html' } }),
    new Response('<html>OK</html>', { headers: { 'Content-Type': 'application/json' } }),
    new Response(null, { status: 200 }),
    Response.json([]),
    Response.json({}),
    Response.json({ ...successBody(), error: { message: config.apiKey } }),
    Response.json({ ...successBody(), error: 0 }),
    Response.json(successBody('')),
    Response.json(successBody(' \n ')),
    Response.json(successBody([{ type: 'text', text: ' ' }, { type: 'reasoning', text: 'OK' }])),
    Response.json({ choices: [{ message: { reasoning_content: 'OK', reasoning: 'OK' } }] }),
    Response.json({ choices: [null, { message: { content: 'OK' } }] }),
  ];
  for (const response of fakeSuccesses) {
    const result = await testOpenAIConnection(config, { fetchFn: async () => response });
    if (result.ok) assert.fail('A non-completion must not pass the probe');
    assert.equal(result.error.code, 'OPENAI_INVALID_RESPONSE');
    assert.equal(JSON.stringify(result).includes(config.apiKey), false);
  }
  for (const error of [null, false]) {
    assert.equal((await testOpenAIConnection(config, {
      fetchFn: async () => Response.json({ ...successBody(), error }),
    })).ok, true);
  }
});

test('streaming decoder preserves split UTF-8 and concatenates only text content parts', async () => {
  const text = JSON.stringify(successBody([
    { type: 'text', text: ' 中文' },
    { type: 'image_url', text: 'ignored' },
    { type: 'text', text: ' 🙂 ' },
  ]));
  const encoded = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of encoded) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const result = await requestOpenAIChatCompletion({
    config, messages: [{ role: 'user', content: 'test' }],
    fetchFn: async () => new Response(body),
  });
  assert.deepEqual(result, { ok: true, data: { content: ' 中文 🙂 ', httpStatus: 200 } });
  assert.equal(body.locked, false);
});

function openResponse(status: number, contentType = 'application/json', chunks: Uint8Array[] = []) {
  let cancellations = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
    },
    cancel() { cancellations += 1; },
  });
  const response = new Response(body, { status, headers: { 'Content-Type': contentType } });
  return { body, response, get cancellations() { return cancellations; } };
}

test('statuses with no usable body and non-JSON responses cancel without reading', async () => {
  const cases: Array<[number, string, OpenAIErrorCode]> = [
    [302, 'application/json', 'OPENAI_REDIRECT_BLOCKED'],
    [401, 'application/json', 'OPENAI_AUTH_FAILED'],
    [403, 'application/json', 'OPENAI_AUTH_FAILED'],
    [500, 'application/json', 'OPENAI_SERVER_ERROR'],
    [408, 'application/json', 'OPENAI_TIMEOUT'],
    [405, 'application/json', 'OPENAI_BAD_REQUEST'],
    [429, 'text/html', 'OPENAI_RATE_LIMITED'],
    [200, 'text/html', 'OPENAI_INVALID_RESPONSE'],
  ];
  for (const [status, contentType, code] of cases) {
    const open = openResponse(status, contentType);
    const result = await testOpenAIConnection(config, { fetchFn: async () => open.response, timeoutMs: 50 });
    if (result.ok) assert.fail('Expected a status failure');
    assert.equal(result.error.code, code);
    assert.equal(result.error.httpStatus, status);
    assert.equal(open.cancellations, 1);
    assert.equal(open.body.locked, false);
  }
});

test('error and success bodies enforce inclusive byte caps and cancel an open stream immediately on overflow', async () => {
  assert.equal(OPENAI_MAX_ERROR_BODY_BYTES, 16 * 1024);
  assert.equal(OPENAI_MAX_SUCCESS_BODY_BYTES, 512 * 1024);
  const encoder = new TextEncoder();
  const cases: Array<[number, number, unknown, OpenAIErrorCode]> = [
    [429, OPENAI_MAX_ERROR_BODY_BYTES, { error: { code: 'insufficient_quota' } }, 'OPENAI_RATE_LIMITED'],
    [200, OPENAI_MAX_SUCCESS_BODY_BYTES, successBody(), 'OPENAI_INVALID_RESPONSE'],
  ];
  for (const [status, maxBytes, body, code] of cases) {
    const prefix = JSON.stringify(body).padEnd(maxBytes);
    const exact = await testOpenAIConnection(config, {
      fetchFn: async () => new Response(prefix, { status, headers: { 'Content-Type': 'application/json' } }),
    });
    if (status === 200) {
      assert.equal(exact.ok, true);
    } else {
      if (exact.ok) assert.fail('Expected HTTP 429');
      assert.equal(exact.error.code, 'OPENAI_QUOTA_EXCEEDED');
    }
    const open = openResponse(status, 'application/json', [encoder.encode(prefix), encoder.encode(' ')]);
    const oversized = await testOpenAIConnection(config, { fetchFn: async () => open.response, timeoutMs: 100 });
    if (oversized.ok) assert.fail('Expected oversized body to fail');
    assert.equal(oversized.error.code, code);
    assert.equal(open.cancellations, 1);
    assert.equal(open.body.locked, false);
  }
});

test('bodyless response fallback measures UTF-8 bytes rather than JavaScript string length', async () => {
  const text = JSON.stringify(successBody('中'.repeat(OPENAI_MAX_SUCCESS_BODY_BYTES / 2)));
  assert.ok(text.length < OPENAI_MAX_SUCCESS_BODY_BYTES);
  const response = new Response(null);
  Object.defineProperty(response, 'text', { value: async () => text });
  const result = await testOpenAIConnection(config, { fetchFn: async () => response });
  if (result.ok) assert.fail('Expected UTF-8 byte limit to reject the response');
  assert.equal(result.error.code, 'OPENAI_INVALID_RESPONSE');
});

test('pre-aborted probe starts neither a request nor a timer and invalid config starts no request', async (t) => {
  const timerSpy = t.mock.method(globalThis, 'setTimeout');
  const fetchSpy = t.mock.fn(unexpectedFetch);
  const aborted = await testOpenAIConnection(config, { fetchFn: fetchSpy, signal: AbortSignal.abort() });
  if (aborted.ok) assert.fail('Expected pre-abort failure');
  assert.equal(aborted.error.code, 'OPENAI_CANCELLED');
  const invalid = await testOpenAIConnection({ ...config, apiKey: 'key\r\n' }, { fetchFn: fetchSpy });
  if (invalid.ok) assert.fail('Expected bad key to fail validation');
  assert.equal(invalid.error.code, 'OPENAI_INVALID_API_KEY');
  assert.equal(fetchSpy.mock.callCount(), 0);
  assert.equal(timerSpy.mock.callCount(), 0);
});

test('deadline also applies when fetch ignores abort and rejects after the response was returned', async () => {
  const fetchResult = held<Response>();
  const warnings: Array<Record<string, unknown>> = [];
  let signal: AbortSignal | null | undefined;
  const result = await testOpenAIConnection(config, {
    timeoutMs: 20,
    warn: (_message, context) => warnings.push(context),
    fetchFn: (_url, init) => {
      signal = init?.signal;
      return fetchResult.promise;
    },
  });
  if (result.ok) assert.fail('Expected a fetch timeout');
  assert.equal(result.error.code, 'OPENAI_TIMEOUT');
  assert.equal(result.error.httpStatus, undefined);
  assert.deepEqual(warnings, [{ operation: 'openai_request', code: 'OPENAI_TIMEOUT' }]);
  assert.equal(signal?.aborted, true);
  fetchResult.reject(new Error('late network rejection'));
  await settle();
});

test('timeout during the success or error body preserves the HTTP status and cancels and releases the reader', async () => {
  for (const status of [200, 429]) {
    const open = openResponse(status);
    const warnings: Array<Record<string, unknown>> = [];
    const result = await testOpenAIConnection(config, {
      fetchFn: async () => open.response,
      timeoutMs: 20,
      warn: (_message, context) => warnings.push(context),
    });
    if (result.ok) assert.fail('Expected a body timeout');
    assert.equal(result.error.code, 'OPENAI_TIMEOUT');
    assert.equal(result.error.httpStatus, status);
    assert.deepEqual(warnings, [{ operation: 'openai_request', code: 'OPENAI_TIMEOUT', httpStatus: status }]);
    assert.equal(open.cancellations, 1);
    assert.equal(open.body.locked, false);
  }
});

test('external abort during body reading preserves the HTTP status and cancels and releases the reader', async () => {
  const controller = new AbortController();
  const open = openResponse(200);
  const warnings: Array<Record<string, unknown>> = [];
  const pending = testOpenAIConnection(config, {
    signal: controller.signal,
    fetchFn: async () => open.response,
    warn: (_message, context) => warnings.push(context),
  });
  await settle();
  assert.equal(open.body.locked, true);
  controller.abort(new Error(config.apiKey));
  const result = await pending;
  if (result.ok) assert.fail('Expected a cancelled response');
  assert.equal(result.error.code, 'OPENAI_CANCELLED');
  assert.equal(result.error.httpStatus, 200);
  assert.deepEqual(warnings, [{ operation: 'openai_request', code: 'OPENAI_CANCELLED', httpStatus: 200 }]);
  assert.equal(open.cancellations, 1);
  assert.equal(open.body.locked, false);
  assert.equal(JSON.stringify(result).includes(config.apiKey), false);
});

test('body stream failure preserves the received HTTP status without exposing the exception', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.error(new Error(config.apiKey)); },
  });
  const warnings: Array<Record<string, unknown>> = [];
  const result = await testOpenAIConnection(config, {
    fetchFn: async () => new Response(body, { status: 429, headers: { 'Content-Type': 'application/json' } }),
    warn: (_message, context) => warnings.push(context),
  });
  if (result.ok) assert.fail('Expected a body stream failure');
  assert.equal(result.error.code, 'OPENAI_NETWORK_ERROR');
  assert.equal(result.error.httpStatus, 429);
  assert.deepEqual(warnings, [{ operation: 'openai_request', code: 'OPENAI_NETWORK_ERROR', httpStatus: 429 }]);
  assert.equal(body.locked, false);
  assert.equal(JSON.stringify(result).includes(config.apiKey), false);
});

test('network and HTTP warning details contain only fixed context and numeric status', async () => {
  const warnings: unknown[] = [];
  const warn: NonNullable<BackgroundDeps['warn']> = (_message, context) => warnings.push(context);
  const result = await testOpenAIConnection(config, {
    fetchFn: async () => { throw new Error('Authorization: ' + config.apiKey + ' from ' + config.baseUrl); },
    warn,
  });
  const http = await testOpenAIConnection(config, {
    fetchFn: async () => Response.json({ error: { message: config.apiKey } }, { status: 429 }),
    warn,
  });
  if (result.ok || http.ok) assert.fail('Expected network and HTTP failures');
  assert.equal(result.error.code, 'OPENAI_NETWORK_ERROR');
  assert.equal(http.error.code, 'OPENAI_RATE_LIMITED');
  assert.deepEqual(warnings, [
    { operation: 'openai_request', code: 'OPENAI_NETWORK_ERROR' },
    { operation: 'openai_request', code: 'OPENAI_RATE_LIMITED', httpStatus: 429 },
  ]);
  const output = JSON.stringify({ warnings, result, http });
  for (const secret of [config.apiKey, config.baseUrl, 'Authorization']) assert.equal(output.includes(secret), false);
});

test('GET and SET round trip normalized config and reject invalid changes before storage writes', async () => {
  const { area, data, writes } = createStorage();
  assert.deepEqual(await handleMessage({ type: 'GET_OPENAI_CONFIG' }), { ok: true, openaiConfig: EMPTY_OPENAI_CONFIG });
  assert.deepEqual(await handleMessage({ type: 'SET_OPENAI_CONFIG', config: rawConfig }, area), {
    ok: true, openaiConfig: config,
  });
  assert.deepEqual(await handleMessage({ type: 'GET_OPENAI_CONFIG' }, area), { ok: true, openaiConfig: config });
  assertOpenAIResponseError(await handleMessage({ type: 'SET_OPENAI_CONFIG' }, area), 'OPENAI_BAD_REQUEST');
  assertOpenAIResponseError(await handleMessage({
    type: 'SET_OPENAI_CONFIG', config: { ...config, baseUrl: 'http://remote.test' },
  }, area), 'OPENAI_INVALID_BASE_URL');
  assertOpenAIResponseError(await handleMessage({
    type: 'SET_OPENAI_CONFIG', config: { ...config, apiKey: 'key\n' },
  }, area), 'OPENAI_INVALID_API_KEY');
  assert.deepEqual(writes, [{ [configKey]: config }]);
  assert.deepEqual(data[configKey], config);
  assert.deepEqual(await handleMessage({ type: 'SET_OPENAI_CONFIG', config }), { ok: false, error: 'Error' });
});

type MessageListener = Parameters<NonNullable<BackgroundDeps['runtime']>['onMessage']['addListener']>[0];

function captureListeners(deps: BackgroundDeps) {
  const listeners: MessageListener[] = [];
  const clicks: Array<(tab: { id?: number; url?: string }) => void> = [];
  registerBackgroundListeners({
    runtime: {
      onInstalled: { addListener() {} },
      onMessage: { addListener: (listener) => listeners.push(listener) },
      getURL: (path) => 'chrome-extension://test/' + path,
    },
    action: { onClicked: { addListener: (listener) => clicks.push(listener) } },
    ...deps,
  });
  assert.equal(listeners.length, 1);
  assert.equal(clicks.length, 1);
  return {
    send(message: ExtensionMessage) {
      const reply = held<ExtensionResponse>();
      const returnValue = listeners[0](message, undefined, reply.resolve);
      assert.equal(returnValue, true, 'The listener must keep the response port open synchronously');
      return reply.promise;
    },
    click: clicks[0],
  };
}

test('registered message listener requests dynamic permission in the first synchronous tick', async () => {
  const { area, writes } = createStorage();
  const permission = held<boolean>();
  const calls: string[] = [];
  const listener = captureListeners({
    storageArea: area,
    permissions: {
      request(input) {
        calls.push('request');
        assert.deepEqual(input, origins);
        return permission.promise;
      },
      async contains() { calls.push('contains'); return false; },
    },
    fetchFn: async () => { calls.push('fetch'); return Response.json(successBody()); },
  });
  const pending = listener.send(testMessage(true));
  assert.deepEqual(calls, ['request']);
  assert.deepEqual(writes, []);
  permission.resolve(true);
  assert.deepEqual(await pending, {
    ok: true, openaiTest: { connected: true, baseUrl: config.baseUrl, model: config.model },
  });
  assert.deepEqual(calls, ['request', 'fetch']);
  assert.deepEqual(writes, [{ [configKey]: config }]);
});

test('incomplete or invalid probe config exits before permissions, storage and fetch', async (t) => {
  const { area, reads, writes } = createStorage();
  const request = t.mock.fn(async () => true);
  const contains = t.mock.fn(async () => true);
  const fetchFn = t.mock.fn(unexpectedFetch);
  const deps = { permissions: { request, contains }, fetchFn };
  const missing = assertOpenAIResponseError(await handleMessage({
    ...testMessage(true), config: { ...config, model: '\n' },
  }, area, undefined, deps), 'OPENAI_NOT_CONFIGURED');
  assert.deepEqual(missing?.missingFields, ['model']);
  assert.equal(missing?.message, '请先填写：模型名');
  for (const apiKey of ['key中', 'key\r\n']) {
    assertOpenAIResponseError(await handleMessage({
      ...testMessage(true), config: { ...config, apiKey },
    }, area, undefined, deps), 'OPENAI_INVALID_API_KEY');
  }
  assert.equal(request.mock.callCount(), 0);
  assert.equal(contains.mock.callCount(), 0);
  assert.equal(fetchFn.mock.callCount(), 0);
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
});

test('permission denial and non-gesture exceptions start neither probe nor fallback', async (t) => {
  const { area, writes } = createStorage();
  const warnings: unknown[] = [];
  const secretError = new Error(config.apiKey);
  secretError.name = config.apiKey;
  const noPermission = async () => false;
  const syncFailure = () => { throw new TypeError('Authorization: ' + config.apiKey); };
  const asyncFailure = async () => { throw secretError; };
  const contains = t.mock.fn(async () => true);
  const fetchFn = t.mock.fn(unexpectedFetch);
  const openFallback = t.mock.fn(async () => {});
  const warn: NonNullable<BackgroundDeps['warn']> = (_message, context) => warnings.push(context);
  for (const request of [noPermission, syncFailure, asyncFailure]) {
    const response = await handleMessage(testMessage(true), area, warn, { permissions: { request, contains }, fetchFn, openFallback });
    assertOpenAIResponseError(response, 'OPENAI_PERMISSION_DENIED');
    assert.equal(JSON.stringify(response).includes(config.apiKey), false);
  }
  assertOpenAIResponseError(await handleMessage(testMessage(true), area, warn, {
    permissions: null, fetchFn, openFallback,
  }), 'OPENAI_PERMISSION_DENIED');
  assert.equal(contains.mock.callCount(), 0);
  assert.equal(fetchFn.mock.callCount(), 0);
  assert.equal(openFallback.mock.callCount(), 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(warnings, [
    { operation: 'openai_permission_request', errorName: 'TypeError' },
    { operation: 'openai_permission_request', errorName: 'UnknownError' },
  ]);
});

test('gesture-related sync throw and async rejection recheck permissions and reuse an existing grant', async (t) => {
  const { area, writes } = createStorage();
  const requests = [
    () => { throw new DOMException('permission denied', 'NotAllowedError'); },
    async () => { throw { message: 'This function must be called during a user gesture.' }; },
  ];
  const contains = t.mock.fn(async (input: { origins: string[] }) => {
    assert.deepEqual(input, origins);
    return true;
  });
  const fetchFn = t.mock.fn(fetchOk);
  const openFallback = t.mock.fn(async () => {});
  for (const request of requests) {
    assert.deepEqual(await handleMessage(testMessage(true), area, undefined, {
      permissions: { request, contains }, fetchFn, openFallback,
    }), { ok: true, openaiTest: { connected: true, baseUrl: config.baseUrl, model: config.model } });
  }
  assert.equal(contains.mock.callCount(), 2);
  assert.equal(fetchFn.mock.callCount(), 2);
  assert.equal(openFallback.mock.callCount(), 0);
  assert.deepEqual(writes, [{ [configKey]: config }, { [configKey]: config }]);
});

test('worker checks permission before probing a window request and handles contains errors on both paths', async (t) => {
  const { area, writes } = createStorage();
  const fetchFn = t.mock.fn(fetchOk);
  const openFallback = t.mock.fn(async () => {});
  const warnings: unknown[] = [];
  const warn: NonNullable<BackgroundDeps['warn']> = (_message, context) => warnings.push(context);
  const request = t.mock.fn((): Promise<boolean> => { throw new Error('missing user gesture'); });
  const contains = t.mock.fn(async (input: { origins: string[] }) => {
    assert.deepEqual(input, origins);
    throw new TypeError(config.apiKey);
  });
  const deps = { permissions: { request, contains }, fetchFn, openFallback };
  for (const requestPermission of [false, true]) {
    assertOpenAIResponseError(await handleMessage(testMessage(requestPermission), area, warn, deps), 'OPENAI_PERMISSION_DENIED');
  }
  assertOpenAIResponseError(await handleMessage(testMessage(), area, warn, {
    ...deps, permissions: { request, contains: async () => false },
  }), 'OPENAI_PERMISSION_DENIED');
  assert.equal(request.mock.callCount(), 1);
  assert.equal(contains.mock.callCount(), 2);
  assert.equal(fetchFn.mock.callCount(), 0);
  assert.equal(openFallback.mock.callCount(), 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(warnings, Array(2).fill({ operation: 'openai_permission_contains', errorName: 'TypeError' }));

  assert.deepEqual(await handleMessage(testMessage(), area, warn, {
    ...deps, permissions: { request, contains: async () => true },
  }), { ok: true, openaiTest: { connected: true, baseUrl: config.baseUrl, model: config.model } });
  assert.equal(request.mock.callCount(), 1);
  assert.equal(fetchFn.mock.callCount(), 1);
});

test('missing gesture saves normalized config before opening fallback and performs no fetch', async (t) => {
  const storage = createStorage();
  const writeStarted = held<void>();
  const writeReady = held<void>();
  const area = {
    ...storage.area,
    async set(items: Record<string, unknown>) {
      writeStarted.resolve();
      await writeReady.promise;
      await storage.area.set(items);
    },
  };
  const savedWhenOpening: unknown[] = [];
  const openFallback = t.mock.fn(async () => { savedWhenOpening.push(storage.data[configKey]); });
  const fetchFn = t.mock.fn(unexpectedFetch);
  const pending = handleMessage(testMessage(true), area, undefined, {
    permissions: {
      request() { throw new Error('A user gesture is required'); },
      async contains(input) { assert.deepEqual(input, origins); return false; },
    },
    fetchFn,
    openFallback,
  });
  await writeStarted.promise;
  assert.equal(openFallback.mock.callCount(), 0);
  assert.deepEqual(storage.data, {});
  writeReady.resolve();
  const response = await pending;
  const error = assertOpenAIResponseError(response, 'OPENAI_PERMISSION_NEEDS_GESTURE');
  assert.equal(error?.configSaved, true);
  assert.equal(error?.fallbackOpened, true);
  assert.equal(error?.message, '已保存配置，请在新打开的独立窗口中再次点击「测试连接」完成一次性域名授权');
  assert.equal(openFallback.mock.callCount(), 1);
  assert.deepEqual(savedWhenOpening, [config]);
  assert.equal(fetchFn.mock.callCount(), 0);
  assert.equal(JSON.stringify(response).includes(config.apiKey), false);
});

test('gesture fallback reports save failure accurately and sanitizes both storage and popup errors', async (t) => {
  const { area } = createStorage();
  const warnings: unknown[] = [];
  const fetchFn = t.mock.fn(unexpectedFetch);
  const openFallback = t.mock.fn(async () => { throw new TypeError(config.baseUrl); });
  const reply = await handleMessage(testMessage(true), {
    ...area,
    async set() { throw new RangeError(config.apiKey); },
  }, (_message, context) => warnings.push(context), {
    permissions: {
      async request() { throw new Error('user gesture required'); },
      async contains() { return false; },
    },
    fetchFn,
    openFallback,
  });
  const error = assertOpenAIResponseError(reply, 'OPENAI_PERMISSION_NEEDS_GESTURE');
  assert.equal(error?.configSaved, false);
  assert.equal(Object.hasOwn(error ?? {}, 'configSuperseded'), false);
  assert.equal(error?.fallbackOpened, false);
  assert.equal(error?.message, '配置自动保存失败且未能自动打开独立窗口，请切换到非 X 标签页后点击扩展图标，重新核对并点击「测试连接」完成一次性域名授权');
  assert.equal(openFallback.mock.callCount(), 1);
  assert.equal(fetchFn.mock.callCount(), 0);
  assert.deepEqual(warnings, [
    { operation: 'save_openai_config_before_fallback', errorName: 'RangeError' },
    { operation: 'open_settings_window', errorName: 'TypeError' },
  ]);
  assert.equal(JSON.stringify({ reply, warnings }).includes(config.apiKey), false);
});

test('gesture fallback without an opener confirms the save and explains how to open settings', async (t) => {
  const { area, writes } = createStorage();
  const fetchFn = t.mock.fn(unexpectedFetch);
  const permissions = {
    async request() { throw new Error('user gesture required'); },
    async contains() { return false; },
  };
  const reply = await handleMessage(testMessage(true), area, undefined, {
    permissions,
    fetchFn,
  });
  const error = assertOpenAIResponseError(reply, 'OPENAI_PERMISSION_NEEDS_GESTURE');
  assert.equal(error?.configSaved, true);
  assert.equal(error?.fallbackOpened, false);
  assert.equal(error?.message, '已保存配置，但未能自动打开独立窗口，请切换到非 X 标签页后点击扩展图标，再次点击「测试连接」完成一次性域名授权');
  assert.deepEqual(writes, [{ [configKey]: config }]);

  const registeredStorage = createStorage();
  const listener = captureListeners({ storageArea: registeredStorage.area, permissions, fetchFn, warn: () => {} });
  assert.deepEqual(await listener.send(testMessage(true)), reply);
  assert.deepEqual(registeredStorage.writes, [{ [configKey]: config }]);
  assert.equal(fetchFn.mock.callCount(), 0);
});

test('gesture fallback leaves newer config intact even when the newer save was still queued', async (t) => {
  const storage = createStorage();
  const permission = held<boolean>();
  const saveStarted = held<void>();
  const allowSave = held<void>();
  const fetched = t.mock.fn(unexpectedFetch);
  const newest = { ...config, model: 'latest' };
  const area = {
    ...storage.area,
    async set(items: Record<string, unknown>) {
      saveStarted.resolve();
      await allowSave.promise;
      await storage.area.set(items);
    },
  };
  const configAtOpen: unknown[] = [];
  const testResult = handleMessage(testMessage(true), area, undefined, {
    permissions: {
      async request() { throw new Error('user gesture required'); },
      contains: () => permission.promise,
    },
    fetchFn: fetched,
    openFallback: async () => { configAtOpen.push(storage.data[configKey]); },
  });
  const saveResult = handleMessage({ type: 'SET_OPENAI_CONFIG', config: newest }, area);
  await saveStarted.promise;
  permission.resolve(false);
  await settle();
  assert.deepEqual(configAtOpen, []);
  allowSave.resolve();

  assert.deepEqual(await saveResult, { ok: true, openaiConfig: newest });
  const error = assertOpenAIResponseError(await testResult, 'OPENAI_PERMISSION_NEEDS_GESTURE');
  assert.equal(error?.configSaved, false);
  assert.equal(error?.configSuperseded, true);
  assert.equal(error?.fallbackOpened, true);
  assert.equal(error?.message, '检测到期间已有更新的配置并已保留，请在新打开的独立窗口中核对后点击「测试连接」完成一次性域名授权');
  assert.deepEqual(configAtOpen, [newest]);
  assert.deepEqual(storage.writes, [{ [configKey]: newest }]);
  assert.equal(fetched.mock.callCount(), 0);
});

test('gesture fallback with a newer saved config and no opener explains both outcomes', async () => {
  const { area, writes } = createStorage();
  const permission = held<boolean>();
  const testResult = handleMessage(testMessage(true), area, undefined, {
    permissions: {
      async request() { throw new Error('user gesture required'); },
      contains: () => permission.promise,
    },
    fetchFn: unexpectedFetch,
  });
  const newest = { ...config, model: 'latest' };
  assert.deepEqual(await handleMessage({ type: 'SET_OPENAI_CONFIG', config: newest }, area), {
    ok: true, openaiConfig: newest,
  });
  permission.resolve(false);
  const error = assertOpenAIResponseError(await testResult, 'OPENAI_PERMISSION_NEEDS_GESTURE');
  assert.equal(error?.configSaved, false);
  assert.equal(error?.configSuperseded, true);
  assert.equal(error?.fallbackOpened, false);
  assert.equal(error?.message, '检测到期间已有更新的配置并已保留，但未能自动打开独立窗口，请切换到非 X 标签页后点击扩展图标核对并点击「测试连接」完成一次性域名授权');
  assert.deepEqual(writes, [{ [configKey]: newest }]);
});

test('toolbar and permission fallback share a single popup opening with an exact URL and clamped height', async () => {
  assert.equal(computeFallbackHeight(undefined), 700);
  assert.equal(computeFallbackHeight(Infinity), 700);
  assert.equal(computeFallbackHeight(410), 500);
  assert.equal(computeFallbackHeight(650.9), 586);
  const popup = held<{ id: number }>();
  const { area, writes } = createStorage();
  const created: unknown[] = [];
  const listener = captureListeners({
    storageArea: area,
    permissions: {
      request() { throw new Error('A user gesture is required'); },
      async contains() { return false; },
    },
    fetchFn: unexpectedFetch,
    windows: {
      async getCurrent() { return { left: -700, top: -100, width: 700, height: 520 }; },
      create(options) { created.push(options); return popup.promise; },
      async update() { assert.fail('Popup must not be opened or focused a second time'); },
    },
  });
  const pending = listener.send(testMessage(true));
  listener.click({ url: 'https://not-x.test/' });
  await settle();
  assert.deepEqual(writes, [{ [configKey]: config }]);
  assert.deepEqual(created, [{
    url: 'chrome-extension://test/popup/popup.html', type: 'popup',
    left: -544, top: -90, width: 388, height: 500, focused: true,
  }]);
  popup.resolve({ id: 17 });
  assertOpenAIResponseError(await pending, 'OPENAI_PERMISSION_NEEDS_GESTURE');
});

test('serial config writes retain arrival order, report rejection and continue the queue', async () => {
  const storage = createStorage();
  const firstStarted = held<void>();
  const releaseFirst = held<void>();
  const attempted: unknown[] = [];
  const area = {
    ...storage.area,
    async set(items: Record<string, unknown>) {
      attempted.push(items[configKey]);
      if (attempted.length === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      if (attempted.length === 2) throw new RangeError('intermediate write failed');
      await storage.area.set(items);
    },
  };
  const save = (model: string) => handleMessage({ type: 'SET_OPENAI_CONFIG', config: { ...config, model } }, area);
  const replies = [save('first'), save('bad write'), save('last')];
  await firstStarted.promise;
  assert.deepEqual(attempted, [{ ...config, model: 'first' }]);
  releaseFirst.resolve();
  assert.deepEqual(await Promise.all(replies), [
    { ok: true, openaiConfig: { ...config, model: 'first' } },
    { ok: false, error: 'RangeError' },
    { ok: true, openaiConfig: { ...config, model: 'last' } },
  ]);
  assert.deepEqual(attempted, ['first', 'bad write', 'last'].map((model) => ({ ...config, model })));
  assert.deepEqual(storage.data[configKey], { ...config, model: 'last' });
});

test('permission and fetch waits leave the write queue free and an older probe preserves newer config', async () => {
  const storage = createStorage();
  const permission = held<boolean>();
  const headers = held<Response>();
  const startedFetch = held<void>();
  const probe = handleMessage(testMessage(true), storage.area, undefined, {
    permissions: { request: () => permission.promise, contains: async () => false },
    fetchFn: () => { startedFetch.resolve(); return headers.promise; },
  });
  const save = (model: string) => handleMessage({ type: 'SET_OPENAI_CONFIG', config: { ...config, model } }, storage.area);
  assert.deepEqual(await save('waiting for permission'), {
    ok: true, openaiConfig: { ...config, model: 'waiting for permission' },
  });
  permission.resolve(true);
  await startedFetch.promise;
  assert.deepEqual(await save('waiting for fetch'), {
    ok: true, openaiConfig: { ...config, model: 'waiting for fetch' },
  });
  headers.resolve(Response.json(successBody()));
  assert.deepEqual(await probe, {
    ok: true, openaiTest: { connected: true, baseUrl: config.baseUrl, model: config.model, configSaved: false },
  });
  assert.deepEqual(storage.data[configKey], { ...config, model: 'waiting for fetch' });
  assert.deepEqual(storage.writes, ['waiting for permission', 'waiting for fetch'].map((model) => ({
    [configKey]: { ...config, model },
  })));
});

test('an older SET finishing after a newer probe arrives does not stop the newer probe from saving', async () => {
  const storage = createStorage();
  const oldSaveStarted = held<void>();
  const releaseOldSave = held<void>();
  const probeStarted = held<void>();
  const old = { ...config, model: 'old' };
  const newest = { ...config, model: 'new' };
  const area = {
    ...storage.area,
    async set(items: Record<string, unknown>) {
      if (storage.writes.length === 0) {
        oldSaveStarted.resolve();
        await releaseOldSave.promise;
      }
      await storage.area.set(items);
    },
  };
  const oldSave = handleMessage({ type: 'SET_OPENAI_CONFIG', config: old }, area);
  await oldSaveStarted.promise;
  const probe = handleMessage({ type: 'TEST_OPENAI_CONNECTION', config: newest }, area, undefined, {
    permissions: { request: async () => true, contains: async () => true },
    async fetchFn() {
      probeStarted.resolve();
      return Response.json(successBody());
    },
  });
  await probeStarted.promise;
  assert.deepEqual(storage.writes, []);
  releaseOldSave.resolve();

  assert.deepEqual(await oldSave, { ok: true, openaiConfig: old });
  assert.deepEqual(await probe, {
    ok: true, openaiTest: { connected: true, baseUrl: newest.baseUrl, model: newest.model },
  });
  assert.deepEqual(storage.writes, [{ [configKey]: old }, { [configKey]: newest }]);
  assert.deepEqual(storage.data[configKey], newest);
});

for (const newerFinishesFirst of [false, true]) {
  const description = newerFinishesFirst ? 'the newer probe finishes first' : 'the older probe finishes first';
  test('concurrent probes preserve the newer configuration when ' + description, async () => {
    const { area, data, writes } = createStorage({ [configKey]: config });
    const olderHeaders = held<Response>();
    const newerHeaders = held<Response>();
    const olderStarted = held<void>();
    const newerStarted = held<void>();
    const permissions = { request: async () => true, contains: async () => true };
    const newest = { ...config, model: 'new' };
    const older = handleMessage({ type: 'TEST_OPENAI_CONNECTION', config }, area, undefined, {
      permissions,
      fetchFn: () => { olderStarted.resolve(); return olderHeaders.promise; },
    });
    const newer = handleMessage({ type: 'TEST_OPENAI_CONNECTION', config: newest }, area, undefined, {
      permissions,
      fetchFn: () => { newerStarted.resolve(); return newerHeaders.promise; },
    });
    await Promise.all([olderStarted.promise, newerStarted.promise]);

    const olderResult = { connected: true, baseUrl: config.baseUrl, model: config.model };
    const newerResult = { connected: true, baseUrl: newest.baseUrl, model: newest.model };
    if (newerFinishesFirst) {
      newerHeaders.resolve(Response.json(successBody()));
      assert.deepEqual(await newer, { ok: true, openaiTest: newerResult });
      olderHeaders.resolve(Response.json(successBody()));
      assert.deepEqual(await older, { ok: true, openaiTest: { ...olderResult, configSaved: false } });
      assert.deepEqual(writes, [{ [configKey]: newest }]);
    } else {
      olderHeaders.resolve(Response.json(successBody()));
      const olderReply = await older;
      newerHeaders.resolve(Response.json(successBody()));
      assert.deepEqual(olderReply, { ok: true, openaiTest: olderResult });
      assert.deepEqual(await newer, { ok: true, openaiTest: newerResult });
      assert.deepEqual(writes, [{ [configKey]: config }, { [configKey]: newest }]);
    }
    assert.deepEqual(data[configKey], newest);
  });
}

test('a probe without newer config waits for its save before returning the compatible success payload', async () => {
  const storage = createStorage();
  const testWrite = held<void>();
  const startedTestWrite = held<void>();
  const area = {
    ...storage.area,
    async set(items: Record<string, unknown>) {
      startedTestWrite.resolve();
      await testWrite.promise;
      await storage.area.set(items);
    },
  };
  const probe = handleMessage(testMessage(), area, undefined, {
    permissions: { request: async () => true, contains: async () => true },
    fetchFn: fetchOk,
  });
  let probeFinished = false;
  void probe.then(() => { probeFinished = true; });
  await startedTestWrite.promise;
  await settle();
  assert.equal(probeFinished, false);
  assert.deepEqual(storage.data, {});
  testWrite.resolve();
  assert.deepEqual(await probe, {
    ok: true, openaiTest: { connected: true, baseUrl: config.baseUrl, model: config.model },
  });
  assert.deepEqual(storage.data[configKey], config);
});

test('GET and SET storage failures log separate operations with sanitized error names', async () => {
  const warnings: unknown[] = [];
  const warn: NonNullable<BackgroundDeps['warn']> = (_message, context) => warnings.push(context);
  const readFailure = new Error('Authorization: ' + config.apiKey);
  readFailure.name = config.apiKey;
  const area = {
    async get(): Promise<Record<string, unknown>> { throw readFailure; },
    async set(): Promise<void> { throw new RangeError(config.apiKey); },
  };
  const read = await handleMessage({ type: 'GET_OPENAI_CONFIG' }, area, warn);
  const write = await handleMessage({ type: 'SET_OPENAI_CONFIG', config }, area, warn);
  assert.deepEqual(read, { ok: false, error: 'UnknownError' });
  assert.deepEqual(write, { ok: false, error: 'RangeError' });
  assert.deepEqual(warnings, [
    { operation: 'get_openai_config', errorName: 'UnknownError' },
    { operation: 'set_openai_config', errorName: 'RangeError' },
  ]);
  assert.equal(JSON.stringify({ read, write, warnings }).includes(config.apiKey), false);
});

test('probe failures never persist config and storage failure after valid probe cannot report success', async () => {
  const storage = createStorage();
  const warnings: unknown[] = [];
  const warn: NonNullable<BackgroundDeps['warn']> = (_message, context) => warnings.push(context);
  const permissions = { request: async () => true, contains: async () => true };
  const rejected = await handleMessage(testMessage(), storage.area, warn, {
    permissions, fetchFn: async () => new Response(null, { status: 401 }),
  });
  assertOpenAIResponseError(rejected, 'OPENAI_AUTH_FAILED');
  assert.deepEqual(storage.writes, []);

  const result = await handleMessage(testMessage(), {
    ...storage.area,
    async set() { throw new TypeError(config.apiKey); },
  }, warn, { permissions, fetchFn: fetchOk });
  assert.deepEqual(result, { ok: false, error: 'TypeError' });
  assert.equal(JSON.stringify({ result, warnings }).includes(config.apiKey), false);
  assert.deepEqual(warnings, [
    { operation: 'openai_request', code: 'OPENAI_AUTH_FAILED', httpStatus: 401 },
    { operation: 'save_openai_config_after_test', errorName: 'TypeError' },
  ]);
});

// --- Step 3B: OpenAI section UI, modal & standalone window regression tests ---

async function loadUiModules() {
  const [{ readFileSync }, { resolve }, { parseHTML }, modalMod, popupMod, panelUiMod, stylesMod, openaiUiMod] =
    await Promise.all([
      import('node:fs'),
      import('node:path'),
      import('linkedom'),
      import('../src/content/settings-modal.ts'),
      import('../src/popup/index.ts'),
      import('../src/popup/panel-ui.ts'),
      import('../src/popup/panel-styles.ts'),
      import('../src/popup/openai-section.ts'),
    ]);
  const rootDir = resolve(import.meta.dirname, '..');
  const popupHtml = readFileSync(resolve(rootDir, 'src/popup/popup.html'), 'utf8');
  const popupCss = readFileSync(resolve(rootDir, 'src/popup/popup.css'), 'utf8');
  return {
    parseHTML,
    popupHtml,
    popupCss,
    createSettingsModal: modalMod.createSettingsModal,
    initPopup: popupMod.initPopup,
    bindSettingsPanel: panelUiMod.bindSettingsPanel,
    buildSettingsPanelElement: panelUiMod.buildSettingsPanelElement,
    SETTINGS_PANEL_CSS: stylesMod.SETTINGS_PANEL_CSS,
    OPENAI_SAVE_DEBOUNCE_MS: openaiUiMod.OPENAI_SAVE_DEBOUNCE_MS,
  };
}

function findUiEl<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  assert.ok(el, `Expected element matching ${selector}`);
  return el;
}

function getUiOpenAIElements(root: ParentNode) {
  return {
    toggle: findUiEl<HTMLInputElement>(root, '#master-toggle'),
    batchInput: findUiEl<HTMLInputElement>(root, '#batch-size-input'),
    baseUrlInput: findUiEl<HTMLInputElement>(root, '#openai-base-url-input'),
    apiKeyInput: findUiEl<HTMLInputElement>(root, '#openai-api-key-input'),
    apiKeyToggleBtn: findUiEl<HTMLButtonElement>(root, '#openai-api-key-toggle'),
    modelInput: findUiEl<HTMLInputElement>(root, '#openai-model-input'),
    testBtn: findUiEl<HTMLButtonElement>(root, '#openai-test-btn'),
    feedback: findUiEl<HTMLElement>(root, '#openai-config-feedback'),
  };
}

function createUiOfflineStub() {
  return {
    async getAvailability(sourceLanguage: string) {
      return { sourceLanguage, state: 'downloadable' as const, progress: null };
    },
    startDownload(sourceLanguage: string) {
      return { sourceLanguage, state: 'downloading' as const, progress: null };
    },
    getSnapshot() {
      return null;
    },
    subscribe() {
      return () => {};
    },
  };
}

function uiEmitInput(
  DomEvent: typeof Event,
  input: HTMLInputElement,
  value: string,
  options?: { isComposing?: boolean },
): void {
  input.value = value;
  const event = new DomEvent('input', { bubbles: true });
  if (options?.isComposing) {
    Object.defineProperty(event, 'isComposing', { value: true });
  }
  input.dispatchEvent(event);
}

function uiEmitCompositionEnd(DomEvent: typeof Event, input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new DomEvent('compositionend', { bubbles: true }));
}

function uiEmitBlur(DomEvent: typeof Event, input: HTMLInputElement, relatedTarget?: EventTarget | null): void {
  const event = new DomEvent('blur', { bubbles: false });
  if (relatedTarget !== undefined) {
    Object.defineProperty(event, 'relatedTarget', { value: relatedTarget });
  }
  input.dispatchEvent(event);
}

function uiWaitMs(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

test('section 4 DOM parity between popup.html and buildSettingsPanelElement, plus LF CSS and theme tokens', async () => {
  const { parseHTML, popupHtml, popupCss, buildSettingsPanelElement, SETTINGS_PANEL_CSS, OPENAI_SAVE_DEBOUNCE_MS } =
    await loadUiModules();
  assert.equal(OPENAI_SAVE_DEBOUNCE_MS, 300);
  assert.equal(popupCss.includes('\r'), false, 'src/popup/popup.css must use LF line endings');
  assert.equal(popupCss.replace(/\r\n/g, '\n').trim(), SETTINGS_PANEL_CSS.replace(/\r\n/g, '\n').trim());

  const lightSuccessMatches = popupCss.match(/--lumno-color-success-text:\s*#15803d;/g) ?? [];
  const darkSuccessMatches = popupCss.match(/--lumno-color-success-text:\s*#86efac;/g) ?? [];
  assert.equal(lightSuccessMatches.length, 2);
  assert.equal(darkSuccessMatches.length, 2);
  assert.match(popupCss, /body\s*\{[^}]*overflow-y:\s*auto;\s*overflow-x:\s*auto;/s);
  assert.match(
    popupCss,
    /\.text-input:focus-visible:not\(:disabled\)\s*\{\s*outline:\s*1\.5px solid var\(--lumno-color-focus-ring\);\s*outline-offset:\s*1px;\s*\}/,
  );
  assert.doesNotMatch(popupCss, /\.offline-pack-section\s*\{[^}]*padding-bottom:\s*2px;/s);
  assert.match(popupCss, /\.openai-section\s*\{[^}]*padding-bottom:\s*2px;/s);

  const htmlDoc = parseHTML(popupHtml).document as unknown as Document;
  const blankDoc = parseHTML('<!doctype html><html><body></body></html>').document as unknown as Document;
  const builtMain = buildSettingsPanelElement(blankDoc, { mode: 'modal' });
  const htmlMain = findUiEl(htmlDoc, 'main.popup');

  assert.equal(htmlMain.children.length, 5);
  assert.equal(builtMain.children.length, 5);

  const htmlSection = htmlMain.children[4];
  const builtSection = builtMain.children[4];
  assert.equal(htmlSection.className, builtSection.className);
  assert.equal(htmlSection.getAttribute('aria-labelledby'), 'openai-config-title');
  assert.equal(builtSection.getAttribute('aria-labelledby'), 'openai-config-title');

  const htmlIds = [...htmlSection.querySelectorAll('[id]')].map((el) => el.id);
  const builtIds = [...builtSection.querySelectorAll('[id]')].map((el) => el.id);
  assert.deepEqual(htmlIds, [
    'openai-config-title',
    'openai-base-url-input',
    'openai-api-key-input',
    'openai-api-key-toggle',
    'openai-model-input',
    'openai-test-btn',
    'openai-config-feedback',
  ]);
  assert.deepEqual(builtIds, htmlIds);

  for (const root of [htmlSection, builtSection]) {
    const baseInput = findUiEl<HTMLInputElement>(root, '#openai-base-url-input');
    const keyInput = findUiEl<HTMLInputElement>(root, '#openai-api-key-input');
    const keyToggle = findUiEl<HTMLButtonElement>(root, '#openai-api-key-toggle');
    const modelInput = findUiEl<HTMLInputElement>(root, '#openai-model-input');
    const testBtn = findUiEl<HTMLButtonElement>(root, '#openai-test-btn');
    const feedback = findUiEl<HTMLElement>(root, '#openai-config-feedback');

    assert.equal(baseInput.getAttribute('inputmode'), 'url');
    assert.equal(baseInput.getAttribute('placeholder'), OPENAI_BASE_URL_PLACEHOLDER);
    assert.equal(baseInput.getAttribute('aria-invalid'), 'false');
    assert.equal(keyInput.getAttribute('type'), 'password');
    assert.equal(keyInput.getAttribute('autocomplete'), 'new-password');
    assert.equal(keyToggle.getAttribute('aria-label'), '显示密钥');
    assert.equal(keyToggle.getAttribute('aria-pressed'), 'false');
    assert.equal(keyToggle.getAttribute('title'), '显示密钥');
    assert.equal(modelInput.getAttribute('placeholder'), '例如 gpt-4o-mini / deepseek-chat');
    assert.equal(testBtn.querySelector('.btn-label')?.textContent, '测试连接');
    assert.equal(feedback.getAttribute('role'), 'status');
    assert.equal(feedback.getAttribute('aria-live'), 'polite');
  }

  const htmlSvg = findUiEl(htmlSection, '#openai-api-key-toggle svg');
  assert.equal(htmlSvg.hasAttribute('xmlns'), false, 'popup.html HTML5 svg must omit xmlns');
});

test('OpenAI initial load is non-blocking, validates payload shape, and draftSeq protects 300ms debounce and IME edits', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const openAIGate = held<ExtensionResponse>();
  const savedConfigs: unknown[] = [];
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 40,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return openAIGate.promise;
      if (message.type === 'SET_OPENAI_CONFIG') {
        savedConfigs.push(message.config);
        return Promise.resolve({ ok: true, openaiConfig: message.config });
      }
      return Promise.resolve(null);
    },
  });

  const els = getUiOpenAIElements(doc);
  assert.equal(els.toggle.disabled, false);
  assert.equal(els.batchInput.disabled, false);

  // IME composing input must not bump draftSeq or schedule save before compositionend.
  uiEmitInput(DomEvent, els.modelInput, 'composing-draft', { isComposing: true });
  await uiWaitMs(60);
  assert.deepEqual(savedConfigs, []);

  // Finalize IME edit inside the pending GET_OPENAI_CONFIG window.
  uiEmitCompositionEnd(DomEvent, els.modelInput, 'fresh-model');

  // Even if debounce fires before initial baseline arrives, partial edits wait without wiping unloaded fields.
  await uiWaitMs(60);
  assert.deepEqual(savedConfigs, []);

  // Late GET_OPENAI_CONFIG merges unedited fields into inputs and triggers deferred flush preserving baseUrl/apiKey.
  openAIGate.resolve({ ok: true, openaiConfig: config });
  await settle();
  await settle();
  assert.equal(els.modelInput.value, 'fresh-model');
  assert.equal(els.baseUrlInput.value, config.baseUrl);
  assert.equal(els.apiKeyInput.value, config.apiKey);
  assert.deepEqual(savedConfigs, [{ baseUrl: config.baseUrl, apiKey: config.apiKey, model: 'fresh-model' }]);
  handle.dispose();

  // Malformed GET_OPENAI_CONFIG payload must fall back to readOpenAIConfigFn.
  const parsed2 = parseHTML(popupHtml);
  const doc2 = parsed2.document as unknown as Document;
  let fallbackReadCount = 0;
  const handle2 = await bindSettingsPanel(doc2, {
    mode: 'window',
    offlinePacks: null,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') {
        return Promise.resolve({ ok: true, batchSize: 20 });
      }
      return Promise.resolve(null);
    },
    async readOpenAIConfigFn() {
      fallbackReadCount += 1;
      return config;
    },
  });
  await settle();
  const els2 = getUiOpenAIElements(doc2);
  assert.equal(fallbackReadCount, 1);
  assert.equal(els2.baseUrlInput.value, config.baseUrl);
  assert.equal(els2.apiKeyInput.value, config.apiKey);
  assert.equal(els2.modelInput.value, config.model);
  handle2.dispose();
});

test('invalid baseUrl and apiKey preserve lastValid values while other valid edits flush without overwriting error text', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const { area, data, writes } = createStorage({
    [STORAGE_KEYS.ENABLED]: true,
    [STORAGE_KEYS.BATCH_SIZE]: 20,
    [configKey]: config,
  });

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    sendMessage: (message) => handleMessage(message, area),
  });
  await settle();
  const els = getUiOpenAIElements(doc);
  assert.equal(els.baseUrlInput.value, config.baseUrl);

  // Invalid baseUrl alone does not write and highlights input.
  uiEmitInput(DomEvent, els.baseUrlInput, 'http://remote.example/v1');
  uiEmitBlur(DomEvent, els.baseUrlInput);
  await settle();
  assert.equal(els.baseUrlInput.getAttribute('aria-invalid'), 'true');
  assert.equal(els.baseUrlInput.classList.contains('is-invalid'), true);
  assert.equal(els.feedback.classList.contains('is-error'), true);
  const baseUrlErr = els.feedback.textContent;
  assert.match(baseUrlErr ?? '', /https:\/\//u);
  assert.deepEqual(writes, []);

  // Editing model while baseUrl is invalid preserves lastValidBaseUrl and keeps error message.
  uiEmitInput(DomEvent, els.modelInput, 'deepseek-chat');
  uiEmitBlur(DomEvent, els.modelInput);
  await settle();
  assert.deepEqual(data[configKey], {
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: 'deepseek-chat',
  });
  assert.equal(els.feedback.textContent, baseUrlErr);
  assert.equal(els.feedback.classList.contains('is-error'), true);

  // Fix baseUrl with trailing slash -> clears error and normalizes in storage.
  uiEmitInput(DomEvent, els.baseUrlInput, 'https://fixed.example/v1/');
  uiEmitBlur(DomEvent, els.baseUrlInput);
  await settle();
  assert.equal(els.baseUrlInput.getAttribute('aria-invalid'), 'false');
  assert.equal(els.feedback.classList.contains('is-error'), false);
  assert.deepEqual(data[configKey], {
    baseUrl: 'https://fixed.example/v1',
    apiKey: config.apiKey,
    model: 'deepseek-chat',
  });

  // Invalid apiKey while clearing baseUrl preserves lastValidApiKey and persists baseUrl: ''.
  uiEmitInput(DomEvent, els.apiKeyInput, 'bad-key\n');
  const keyErr = els.feedback.textContent;
  assert.equal(els.apiKeyInput.getAttribute('aria-invalid'), 'true');
  assert.match(keyErr ?? '', /密钥包含不支持的字符/u);
  uiEmitInput(DomEvent, els.baseUrlInput, '   ');
  uiEmitBlur(DomEvent, els.baseUrlInput);
  await settle();
  assert.deepEqual(data[configKey], {
    baseUrl: '',
    apiKey: config.apiKey,
    model: 'deepseek-chat',
  });
  assert.equal(els.feedback.textContent, keyErr);

  // Clearing apiKey and model to empty saves all-empty config cleanly.
  uiEmitInput(DomEvent, els.apiKeyInput, '');
  uiEmitInput(DomEvent, els.modelInput, '');
  uiEmitBlur(DomEvent, els.modelInput);
  await settle();
  assert.deepEqual(data[configKey], EMPTY_OPENAI_CONFIG);

  const countBeforeNoop = writes.length;
  uiEmitInput(DomEvent, els.modelInput, '   ');
  uiEmitBlur(DomEvent, els.modelInput);
  await settle();
  assert.equal(writes.length, countBeforeNoop);
  handle.dispose();
});

test('concurrent saveSeq prevents stale fallback overwrites and explicit ok:false never falls back or leaks raw error', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const sendGates: Array<ReturnType<typeof held<ExtensionResponse | null>>> = [];
  const fallbackWrites: unknown[] = [];
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: EMPTY_OPENAI_CONFIG });
      if (message.type === 'SET_OPENAI_CONFIG') {
        const gate = held<ExtensionResponse | null>();
        sendGates.push(gate);
        return gate.promise;
      }
      return Promise.resolve(null);
    },
    async writeOpenAIConfigFn(next) {
      fallbackWrites.push(next);
      return next;
    },
  });
  await settle();
  const els = getUiOpenAIElements(doc);

  uiEmitInput(DomEvent, els.modelInput, 'model-1');
  uiEmitBlur(DomEvent, els.modelInput);
  uiEmitInput(DomEvent, els.modelInput, 'model-2');
  uiEmitBlur(DomEvent, els.modelInput);
  assert.equal(sendGates.length, 2);

  // Older seq=1 disconnects (null) first -> must NOT write stale model-1 because latestValidSaveSeq is 2.
  sendGates[0].resolve(null);
  await settle();
  assert.deepEqual(fallbackWrites, []);

  // Newer seq=2 disconnects (null) -> writes model-2 via fallback chain.
  sendGates[1].resolve(null);
  await settle();
  assert.deepEqual(fallbackWrites, [{ baseUrl: '', apiKey: '', model: 'model-2' }]);

  // Explicit { ok: false } must NEVER fall back and must NOT display raw error text.
  uiEmitInput(DomEvent, els.modelInput, 'model-3');
  uiEmitBlur(DomEvent, els.modelInput);
  assert.equal(sendGates.length, 3);
  sendGates[2].resolve({ ok: false, error: 'RAW_INTERNAL_KEY_LEAK' });
  await settle();
  assert.equal(fallbackWrites.length, 1);
  assert.equal(els.feedback.classList.contains('is-error'), true);
  assert.equal(els.feedback.textContent, '配置保存失败，请稍后重试');
  assert.doesNotMatch(els.feedback.textContent ?? '', /RAW_INTERNAL_KEY_LEAK/);

  handle.dispose();
});

test('API key mask toggles and resets on close button, dialog close event, pre-ready close, and refresh', async () => {
  const { parseHTML, createSettingsModal, bindSettingsPanel, popupHtml } = await loadUiModules();
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const { area, data } = createStorage({
    [STORAGE_KEYS.ENABLED]: true,
    [STORAGE_KEYS.BATCH_SIZE]: 20,
    [configKey]: config,
  });

  // 1. Pre-ready close resets visibility immediately and flushes once bindSettingsPanel resolves.
  const initGate = held<ExtensionResponse>();
  let mountedRoot: ParentNode | null = null;
  const modal = createSettingsModal(createUiOfflineStub(), {
    doc,
    win: {},
    openaiSaveDebounceMs: 500,
    onMountRoot(root) {
      mountedRoot = root;
    },
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return initGate.promise;
      return handleMessage(message, area);
    },
  });

  modal.open();
  assert.ok(mountedRoot);
  const els = getUiOpenAIElements(mountedRoot);
  els.apiKeyToggleBtn.click();
  assert.equal(els.apiKeyInput.getAttribute('type'), 'text');
  assert.equal(els.apiKeyToggleBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(els.apiKeyToggleBtn.getAttribute('aria-label'), '隐藏密钥');
  assert.equal(els.apiKeyToggleBtn.getAttribute('title'), '隐藏密钥');
  uiEmitInput(DomEvent, els.modelInput, 'pre-ready-model');

  modal.close();
  assert.equal(els.apiKeyInput.getAttribute('type'), 'password');
  assert.equal(els.apiKeyToggleBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(els.apiKeyToggleBtn.getAttribute('aria-label'), '显示密钥');
  assert.equal(els.apiKeyToggleBtn.getAttribute('title'), '显示密钥');

  initGate.resolve({ ok: true, enabled: true });
  await settle();
  await settle();
  assert.equal((data[configKey] as { model: string }).model, 'pre-ready-model');

  // 2. Reopen, reveal key, edit model, close via close button -> mask resets & draft flushes.
  modal.open();
  await settle();
  els.apiKeyToggleBtn.click();
  assert.equal(els.apiKeyInput.getAttribute('type'), 'text');
  uiEmitInput(DomEvent, els.modelInput, 'via-close-btn');
  findUiEl<HTMLButtonElement>(mountedRoot, '.close-btn').click();
  await settle();
  assert.equal(els.apiKeyInput.getAttribute('type'), 'password');
  assert.equal(els.apiKeyToggleBtn.getAttribute('aria-pressed'), 'false');
  assert.equal((data[configKey] as { model: string }).model, 'via-close-btn');

  // 3. Reopen, reveal key, edit model, close via native <dialog> close event (Esc / light-dismiss).
  const dialog = findUiEl<HTMLDialogElement>(mountedRoot, 'dialog.xat-modal-dialog');
  modal.open();
  await settle();
  els.apiKeyToggleBtn.click();
  uiEmitInput(DomEvent, els.modelInput, 'via-esc-close');
  dialog.removeAttribute('open');
  dialog.dispatchEvent(new DomEvent('close'));
  await settle();
  assert.equal(els.apiKeyInput.getAttribute('type'), 'password');
  assert.equal((data[configKey] as { model: string }).model, 'via-esc-close');

  // 4. Stale async close event arriving after rapid reopen MUST be ignored while dialog is open.
  modal.open();
  await settle();
  els.apiKeyToggleBtn.click();
  assert.equal(els.apiKeyInput.getAttribute('type'), 'text');
  dialog.dispatchEvent(new DomEvent('close'));
  await settle();
  assert.equal(els.apiKeyInput.getAttribute('type'), 'text');

  // 5. dispose() detaches dialog close listener.
  let setCallsAfterDispose = 0;
  const prevSet = area.set;
  area.set = async (items) => {
    setCallsAfterDispose += 1;
    await prevSet(items);
  };
  modal.dispose();
  dialog.removeAttribute('open');
  dialog.dispatchEvent(new DomEvent('close'));
  await settle();
  assert.equal(setCallsAfterDispose, 0);

  // 6. refresh() without preserveDraft resets API key visibility synchronously at entry.
  const winDoc = parseHTML(popupHtml).document as unknown as Document;
  const slowGet = held<ExtensionResponse>();
  let getCount = 0;
  const panelHandle = await bindSettingsPanel(winDoc, {
    mode: 'window',
    offlinePacks: null,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') {
        getCount += 1;
        return getCount === 1 ? Promise.resolve({ ok: true, openaiConfig: config }) : slowGet.promise;
      }
      return Promise.resolve(null);
    },
  });
  await settle();
  const winEls = getUiOpenAIElements(winDoc);
  winEls.apiKeyToggleBtn.click();
  assert.equal(winEls.apiKeyInput.getAttribute('type'), 'text');
  const refreshPromise = panelHandle.refresh();
  assert.equal(winEls.apiKeyInput.getAttribute('type'), 'password');
  assert.equal(winEls.apiKeyToggleBtn.getAttribute('aria-pressed'), 'false');
  slowGet.resolve({ ok: true, openaiConfig: config });
  await refreshPromise;
  panelHandle.dispose();
});

test('window mode requests host permission synchronously, preserves focus feedback/draft, and flushes on pagehide before dispose', async () => {
  const { parseHTML, popupHtml, initPopup } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;
  const winTarget = new EventTarget();

  const { area, data } = createStorage({
    [STORAGE_KEYS.ENABLED]: false, // Master toggle OFF: section 4 must remain editable & testable.
    [STORAGE_KEYS.BATCH_SIZE]: 20,
  });

  const events: string[] = [];
  const requestedOrigins: string[] = [];
  let permGate = held<boolean>();
  let probeGate = held<Response>();

  await initPopup({
    doc,
    win: winTarget as unknown as Window,
    offlinePacks: createUiOfflineStub(),
    openaiSaveDebounceMs: 500,
    requestHostPermissionFn(originPattern) {
      events.push('perm:' + originPattern);
      requestedOrigins.push(originPattern);
      return permGate.promise;
    },
    sendMessage(message) {
      events.push('msg:' + message.type);
      return handleMessage(message, area, undefined, {
        permissions: {
          async request() { assert.fail('window mode must not request permission in background'); },
          async contains() { return true; },
        },
        fetchFn() {
          events.push('fetch');
          return probeGate.promise;
        },
      });
    },
  });
  await settle();
  events.length = 0;

  const els = getUiOpenAIElements(doc);
  assert.equal(els.toggle.checked, false);
  assert.equal(els.baseUrlInput.disabled, false);
  assert.equal(els.apiKeyInput.disabled, false);
  assert.equal(els.modelInput.disabled, false);
  assert.equal(els.testBtn.disabled, false);

  uiEmitInput(DomEvent, els.baseUrlInput, rawConfig.baseUrl);
  uiEmitInput(DomEvent, els.apiKeyInput, rawConfig.apiKey);
  uiEmitInput(DomEvent, els.modelInput, rawConfig.model);

  // Clicking test in window mode MUST call requestHostPermissionFn synchronously before any sendMessage.
  els.testBtn.click();
  assert.deepEqual(events, ['perm:https://example.test/*']);
  assert.deepEqual(requestedOrigins, ['https://example.test/*']);
  assert.equal(els.testBtn.disabled, true);
  assert.equal(els.testBtn.getAttribute('aria-busy'), 'true');
  assert.equal(els.baseUrlInput.disabled, true);
  assert.equal(els.apiKeyInput.disabled, true);
  assert.equal(els.modelInput.disabled, true);
  assert.equal(els.feedback.textContent, '正在测试连接…');

  // Deny permission -> error shown, zero fetch, dirty draft silently flushed without clearing error banner.
  permGate.resolve(false);
  await settle();
  await settle();
  assert.equal(events.includes('fetch'), false);
  assert.equal(events.includes('msg:TEST_OPENAI_CONNECTION'), false);
  assert.equal(els.testBtn.disabled, false);
  assert.equal(els.testBtn.getAttribute('aria-busy'), 'false');
  assert.equal(els.baseUrlInput.disabled, false);
  assert.equal(els.feedback.textContent, '未授予该模型域名的访问权限，未发起请求');
  assert.equal(els.feedback.classList.contains('is-error'), true);
  assert.deepEqual(data[configKey], config);

  // Window regains focus after permission prompt dismissal -> preserves error feedback and dirty draft.
  uiEmitInput(DomEvent, els.modelInput, 'unsaved-focus-draft');
  // Re-trigger denial feedback to verify focus keeps both feedback and invalid draft.
  permGate = held<boolean>();
  els.testBtn.click();
  permGate.reject(new Error('dialog aborted'));
  await settle();
  await settle();
  assert.equal(els.feedback.textContent, '未授予该模型域名的访问权限，未发起请求');

  uiEmitInput(DomEvent, els.baseUrlInput, 'http://invalid-draft.example');
  const invalidFeedback = els.feedback.textContent;
  await area.set({ [configKey]: { ...config, baseUrl: 'https://remote-updated.example/v1' } });
  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  await settle();
  assert.equal(els.baseUrlInput.value, 'http://invalid-draft.example');
  assert.equal(els.feedback.textContent, invalidFeedback);

  // Grant permission -> background probe succeeds, normalizes baseUrl/model, renders .is-success.
  uiEmitInput(DomEvent, els.baseUrlInput, rawConfig.baseUrl);
  uiEmitInput(DomEvent, els.modelInput, rawConfig.model);
  permGate = held<boolean>();
  probeGate = held<Response>();
  els.testBtn.click();
  permGate.resolve(true);
  await settle();
  probeGate.resolve(Response.json(successBody()));
  await settle();
  await settle();
  assert.equal(els.baseUrlInput.value, config.baseUrl);
  assert.equal(els.modelInput.value, config.model);
  assert.equal(els.feedback.textContent, '连接成功，配置已保存');
  assert.equal(els.feedback.classList.contains('is-success'), true);
  assert.equal(els.feedback.classList.contains('is-error'), false);

  // Refocus keeps the success feedback intact as well.
  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(els.feedback.textContent, '连接成功，配置已保存');

  // pagehide triggers onPanelHide BEFORE dispose, flushing valid draft and resetting key mask.
  els.apiKeyToggleBtn.click();
  assert.equal(els.apiKeyInput.getAttribute('type'), 'text');
  uiEmitInput(DomEvent, els.modelInput, 'saved-on-pagehide');
  winTarget.dispatchEvent(new Event('pagehide'));
  assert.equal(els.apiKeyInput.getAttribute('type'), 'password');
  await settle();
  assert.equal((data[configKey] as { model: string }).model, 'saved-on-pagehide');

  // pagehide fallback write still completes even when sendMessage resolves null AFTER dispose().
  const parsed2 = parseHTML(popupHtml);
  const doc2 = parsed2.document as unknown as Document;
  const DomEvent2 = parsed2.Event as unknown as typeof Event;
  const win2 = new EventTarget();
  const delayedNull = held<null>();
  const fallbackSaved: unknown[] = [];
  await initPopup({
    doc: doc2,
    win: win2 as unknown as Window,
    offlinePacks: createUiOfflineStub(),
    openaiSaveDebounceMs: 500,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: EMPTY_OPENAI_CONFIG });
      if (message.type === 'SET_OPENAI_CONFIG') return delayedNull.promise;
      return Promise.resolve(null);
    },
    async writeOpenAIConfigFn(next) {
      fallbackSaved.push(next);
      return next;
    },
  });
  await settle();
  const els2 = getUiOpenAIElements(doc2);
  uiEmitInput(DomEvent2, els2.modelInput, 'fallback-after-dispose');
  win2.dispatchEvent(new Event('pagehide'));
  delayedNull.resolve(null);
  await settle();
  assert.deepEqual(fallbackSaved, [{ baseUrl: '', apiKey: '', model: 'fallback-after-dispose' }]);
});

test('modal mode validates before sending, dispatches requestPermission:true synchronously, handles NEEDS_GESTURE configSaved & sanitized errors', async () => {
  const { parseHTML, createSettingsModal } = await loadUiModules();
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  let mountedRoot: ParentNode | null = null;
  const sent: ExtensionMessage[] = [];
  let permCalls = 0;
  let nextTestResponse: ExtensionResponse | null = null;
  let storageListeners: Array<(changes: Record<string, { newValue?: unknown }>, areaName: string) => void> = [];

  const modal = createSettingsModal(createUiOfflineStub(), {
    doc,
    win: {},
    openaiSaveDebounceMs: 500,
    onMountRoot(root) {
      mountedRoot = root;
    },
    requestHostPermissionFn: async () => {
      permCalls += 1;
      return true;
    },
    addStorageChangeListener(listener) {
      storageListeners.push(listener);
    },
    removeStorageChangeListener(listener) {
      storageListeners = storageListeners.filter((item) => item !== listener);
    },
    sendMessage(message) {
      sent.push(message);
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: EMPTY_OPENAI_CONFIG });
      if (message.type === 'TEST_OPENAI_CONNECTION') return Promise.resolve(nextTestResponse);
      if (message.type === 'SET_OPENAI_CONFIG') {
        return Promise.resolve({ ok: true, openaiConfig: message.config });
      }
      return Promise.resolve(null);
    },
  });

  modal.open();
  await settle();
  assert.ok(mountedRoot);
  const els = getUiOpenAIElements(mountedRoot);
  const setConfigMessages = (): ExtensionMessage[] =>
    sent.filter((m) => m.type === 'SET_OPENAI_CONFIG');
  sent.length = 0;

  // Missing fields -> highlight inputs, clear Chinese text, zero sendMessage & zero permissions.request.
  els.testBtn.click();
  assert.deepEqual([...sent], []);
  assert.equal(permCalls, 0);
  assert.equal(els.baseUrlInput.getAttribute('aria-invalid'), 'true');
  assert.equal(els.apiKeyInput.getAttribute('aria-invalid'), 'true');
  assert.equal(els.modelInput.getAttribute('aria-invalid'), 'true');
  assert.equal(els.feedback.textContent, '请先填写：接口地址、密钥、模型名');

  // Fill complete config; blur pointing to testBtn should not send redundant SET_OPENAI_CONFIG.
  uiEmitInput(DomEvent, els.baseUrlInput, config.baseUrl);
  uiEmitInput(DomEvent, els.apiKeyInput, config.apiKey);
  uiEmitInput(DomEvent, els.modelInput, config.model);
  uiEmitBlur(DomEvent, els.modelInput, els.testBtn);
  assert.deepEqual([...sent], []);

  // NEEDS_GESTURE with configSaved: true clears dirty -> closing modal does not send extra SET_OPENAI_CONFIG.
  nextTestResponse = {
    ok: false,
    error: 'OPENAI_PERMISSION_NEEDS_GESTURE',
    openaiError: {
      code: 'OPENAI_PERMISSION_NEEDS_GESTURE',
      configSaved: true,
      message: '已保存配置，请在新打开的独立窗口中再次点击「测试连接」完成一次性域名授权',
    },
  };
  els.testBtn.click();
  assert.deepEqual([...sent], [
    { type: 'TEST_OPENAI_CONNECTION', config, requestPermission: true },
  ]);
  assert.equal(permCalls, 0);
  await settle();
  assert.match(els.feedback.textContent ?? '', /已保存配置/u);
  modal.close();
  await settle();
  assert.equal(setConfigMessages().length, 0);

  // NEEDS_GESTURE with configSaved: false keeps dirty -> closing modal flushes config.
  modal.open();
  await settle();
  sent.length = 0;
  uiEmitInput(DomEvent, els.baseUrlInput, config.baseUrl);
  uiEmitInput(DomEvent, els.apiKeyInput, config.apiKey);
  uiEmitInput(DomEvent, els.modelInput, 'retry-save-model');
  nextTestResponse = {
    ok: false,
    error: 'OPENAI_PERMISSION_NEEDS_GESTURE',
    openaiError: {
      code: 'OPENAI_PERMISSION_NEEDS_GESTURE',
      configSaved: false,
      message: '配置自动保存失败，请在新打开的独立窗口中重新核对后点击「测试连接」完成一次性域名授权',
    },
  };
  els.testBtn.click();
  await settle();
  assert.match(els.feedback.textContent ?? '', /配置自动保存失败/u);
  assert.equal(setConfigMessages().length, 0);
  modal.close();
  await settle();
  assert.deepEqual(
    setConfigMessages(),
    [{ type: 'SET_OPENAI_CONFIG', config: { ...config, model: 'retry-save-model' } }],
  );

  // Unstructured failure without openaiError displays fixed sanitized message (never raw res.error) and silently flushes dirty draft.
  modal.open();
  await settle();
  sent.length = 0;
  uiEmitInput(DomEvent, els.baseUrlInput, config.baseUrl);
  uiEmitInput(DomEvent, els.apiKeyInput, config.apiKey);
  uiEmitInput(DomEvent, els.modelInput, 'unstructured-err-model');
  nextTestResponse = { ok: false, error: 'SECRET_STACK_TRACE_LEAK' };
  els.testBtn.click();
  await settle();
  await settle();
  assert.equal(els.feedback.textContent, '连接测试失败或配置保存失败，请稍后重试');
  assert.doesNotMatch(els.feedback.textContent ?? '', /SECRET_STACK_TRACE_LEAK/);
  assert.equal(setConfigMessages().length, 1);

  // Cross-window storage.onChanged updates inputs when idle, preserves edited fields while syncing baseline when dirty, and clears on undefined.
  assert.equal(storageListeners.length, 1);
  storageListeners[0]({ [configKey]: { newValue: { ...config, model: 'synced-model' } } }, 'local');
  assert.equal(els.modelInput.value, 'synced-model');

  uiEmitInput(DomEvent, els.modelInput, 'local-dirty-draft');
  storageListeners[0]({ [configKey]: { newValue: { ...config, model: 'remote-should-not-overwrite' } } }, 'local');
  assert.equal(els.modelInput.value, 'local-dirty-draft');

  // Flush local draft, then clear via storage removal (newValue: undefined).
  uiEmitBlur(DomEvent, els.modelInput);
  await settle();
  storageListeners[0]({ [configKey]: { newValue: undefined } }, 'local');
  assert.equal(els.baseUrlInput.value, '');
  assert.equal(els.apiKeyInput.value, '');
  assert.equal(els.modelInput.value, '');

  modal.dispose();
  assert.equal(storageListeners.length, 0);
});

test('cross-window storage.onChanged prevents cross-provider input mixing while preserving rotated same-provider apiKey on invalid baseUrl', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const { area, data } = createStorage({
    [STORAGE_KEYS.ENABLED]: true,
    [STORAGE_KEYS.BATCH_SIZE]: 20,
    [configKey]: config,
  });
  let listener: ((changes: Record<string, { newValue?: unknown }>, areaName: string) => void) | null = null;

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    sendMessage: (message) => handleMessage(message, area),
    addStorageChangeListener(fn) {
      listener = fn;
    },
    removeStorageChangeListener() {
      listener = null;
    },
  });
  await settle();
  assert.ok(listener);

  const els = getUiOpenAIElements(doc);
  uiEmitInput(DomEvent, els.baseUrlInput, 'http://invalid-remote.example/v1');
  const invalidMsg = els.feedback.textContent;
  assert.equal(els.baseUrlInput.getAttribute('aria-invalid'), 'true');

  // Another window saves a rotated API key and updated baseUrl while local baseUrl draft is invalid.
  const remoteUpdated = {
    baseUrl: 'https://rotated.example/v1',
    apiKey: 'ROTATED_API_KEY',
    model: config.model,
  };
  await area.set({ [configKey]: remoteUpdated });
  (listener as (changes: Record<string, { newValue?: unknown }>, areaName: string) => void)(
    { [configKey]: { newValue: remoteUpdated } },
    'local',
  );

  // While baseUrl is edited, neither baseUrlInput nor apiKeyInput is overwritten (anti-cross-provider mixing).
  assert.equal(els.baseUrlInput.value, 'http://invalid-remote.example/v1');
  assert.equal(els.apiKeyInput.value, config.apiKey);
  assert.equal(els.feedback.textContent, invalidMsg);

  // Editing model while baseUrl is invalid falls back to remoteUpdated's baseUrl AND preserves same-provider ROTATED_API_KEY.
  uiEmitInput(DomEvent, els.modelInput, 'updated-model');
  uiEmitBlur(DomEvent, els.modelInput);
  await settle();
  assert.deepEqual(data[configKey], {
    baseUrl: 'https://rotated.example/v1',
    apiKey: 'ROTATED_API_KEY',
    model: 'updated-model',
  });
  assert.equal(els.feedback.textContent, invalidMsg);

  // Switching baseUrl to a different valid provider must NOT send the other window's ROTATED_API_KEY to the new provider.
  uiEmitInput(DomEvent, els.baseUrlInput, 'https://other-provider.example/v1');
  uiEmitBlur(DomEvent, els.baseUrlInput);
  await settle();
  assert.deepEqual(data[configKey], {
    baseUrl: 'https://other-provider.example/v1',
    apiKey: config.apiKey,
    model: 'updated-model',
  });
  handle.dispose();
});

test('probe success with configSaved:false displays kept-newer feedback and immediately resyncs latest saved config', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const initialConfig = {
    baseUrl: 'https://initial.example/v1',
    apiKey: 'INITIAL_KEY',
    model: 'initial-model',
  };
  const newerConfig = {
    baseUrl: 'https://newer.example/v1',
    apiKey: 'NEWER_KEY',
    model: 'newer-model',
  };
  let stored = { ...initialConfig };
  let getConfigCalls = 0;
  const blockedReloadGate = held<ExtensionResponse>();
  const savedPayloads: unknown[] = [];
  const probeGate = held<ExtensionResponse>();
  let storageListener: ((changes: Record<string, { newValue?: unknown }>, areaName: string) => void) | null = null;

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    requestHostPermissionFn: async () => true,
    addStorageChangeListener(fn) {
      storageListener = fn;
    },
    removeStorageChangeListener() {
      storageListener = null;
    },
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') {
        getConfigCalls += 1;
        return getConfigCalls === 1
          ? Promise.resolve({ ok: true, openaiConfig: stored })
          : blockedReloadGate.promise;
      }
      if (message.type === 'TEST_OPENAI_CONNECTION') return probeGate.promise;
      if (message.type === 'SET_OPENAI_CONFIG') {
        savedPayloads.push(message.config);
        stored = { ...message.config };
        return Promise.resolve({ ok: true, openaiConfig: stored });
      }
      return Promise.resolve(null);
    },
  });
  await settle();
  assert.ok(storageListener);

  const els = getUiOpenAIElements(doc);
  uiEmitInput(DomEvent, els.baseUrlInput, 'HTTPS://PROBED.EXAMPLE/v1/');
  uiEmitInput(DomEvent, els.apiKeyInput, 'PROBED_KEY');
  uiEmitInput(DomEvent, els.modelInput, ' probed-model ');

  els.testBtn.click();
  await settle();

  // While probe is in flight, another window writes newerConfig -> stashed via storage.onChanged.
  stored = { ...newerConfig };
  (storageListener as (changes: Record<string, { newValue?: unknown }>, areaName: string) => void)(
    { [configKey]: { newValue: newerConfig } },
    'local',
  );
  probeGate.resolve({
    ok: true,
    openaiTest: {
      connected: true,
      baseUrl: 'https://probed.example/v1',
      model: 'probed-model',
      configSaved: false,
    },
  });
  await settle();
  await settle();

  assert.equal(getConfigCalls, 1, 'stashed storage.onChanged sync must not wait on or trigger GET_OPENAI_CONFIG');
  assert.equal(els.feedback.textContent, '连接成功（检测到期间有更新的配置，已保留最新配置）');
  assert.equal(els.feedback.classList.contains('is-success'), true);
  assert.equal(els.feedback.classList.contains('is-error'), false);
  assert.equal(els.baseUrlInput.value, newerConfig.baseUrl);
  assert.equal(els.apiKeyInput.value, newerConfig.apiKey);
  assert.equal(els.modelInput.value, newerConfig.model);

  // Closing immediately after configSaved:false must not flush stale probe snapshot.
  await handle.onPanelHide();
  assert.deepEqual(savedPayloads, []);

  // Subsequent model-only edit preserves newerConfig's baseUrl and apiKey.
  uiEmitInput(DomEvent, els.modelInput, 'next-model');
  uiEmitBlur(DomEvent, els.modelInput);
  await settle();
  assert.deepEqual(savedPayloads, [
    {
      baseUrl: newerConfig.baseUrl,
      apiKey: newerConfig.apiKey,
      model: 'next-model',
    },
  ]);
  handle.dispose();

  // Without storage.onChanged during test, configSaved:false falls back to load({ preserveDraft: true }) preserving feedback.
  const parsed2 = parseHTML(popupHtml);
  const doc2 = parsed2.document as unknown as Document;
  const DomEvent2 = parsed2.Event as unknown as typeof Event;
  let stored2 = { ...initialConfig };
  const savedPayloads2: unknown[] = [];
  const handle2 = await bindSettingsPanel(doc2, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    requestHostPermissionFn: async () => true,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: stored2 });
      if (message.type === 'TEST_OPENAI_CONNECTION') {
        stored2 = { ...newerConfig };
        return Promise.resolve({
          ok: true,
          openaiTest: { connected: true, baseUrl: 'https://probed.example/v1', model: 'probed-model', configSaved: false },
        });
      }
      if (message.type === 'SET_OPENAI_CONFIG') {
        savedPayloads2.push(message.config);
        return Promise.resolve({ ok: true, openaiConfig: message.config });
      }
      return Promise.resolve(null);
    },
  });
  await settle();
  const els2 = getUiOpenAIElements(doc2);
  uiEmitInput(DomEvent2, els2.modelInput, 'probed-model');
  els2.testBtn.click();
  await settle();
  await settle();
  assert.equal(els2.feedback.textContent, '连接成功（检测到期间有更新的配置，已保留最新配置）');
  assert.equal(els2.baseUrlInput.value, newerConfig.baseUrl);
  assert.equal(els2.apiKeyInput.value, newerConfig.apiKey);
  assert.equal(els2.modelInput.value, newerConfig.model);
  uiEmitInput(DomEvent2, els2.modelInput, 'after-reload-model');
  uiEmitBlur(DomEvent2, els2.modelInput);
  await settle();
  assert.deepEqual(savedPayloads2, [{ ...newerConfig, model: 'after-reload-model' }]);
  handle2.dispose();
});

test('missing-field test click silently flushes dirty partial draft and blocks stale save ack from overwriting error text', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const sentTypes: string[] = [];
  const saveCalls: Array<{ config: unknown; gate: ReturnType<typeof held<ExtensionResponse>> }> = [];
  let permCalls = 0;

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    requestHostPermissionFn: async () => {
      permCalls += 1;
      return true;
    },
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: EMPTY_OPENAI_CONFIG });
      sentTypes.push(message.type);
      if (message.type === 'SET_OPENAI_CONFIG') {
        const gate = held<ExtensionResponse>();
        saveCalls.push({ config: message.config, gate });
        return gate.promise;
      }
      return Promise.resolve(null);
    },
  });
  await settle();

  const els = getUiOpenAIElements(doc);
  // Start a non-silent save on blur that stays in flight.
  uiEmitInput(DomEvent, els.modelInput, 'first-model');
  uiEmitBlur(DomEvent, els.modelInput);
  assert.equal(saveCalls.length, 1);

  // Edit model again (dirty = true) while baseUrl/apiKey remain missing, then click test.
  uiEmitInput(DomEvent, els.modelInput, 'partial-model');
  els.testBtn.click();
  assert.equal(permCalls, 0);
  assert.equal(sentTypes.includes('TEST_OPENAI_CONNECTION'), false);
  assert.equal(els.baseUrlInput.getAttribute('aria-invalid'), 'true');
  assert.equal(els.apiKeyInput.getAttribute('aria-invalid'), 'true');
  assert.equal(els.feedback.classList.contains('is-error'), true);
  assert.equal(els.feedback.textContent, '请先填写：接口地址、密钥');
  assert.equal(saveCalls.length, 2);
  assert.deepEqual(saveCalls[1].config, { baseUrl: '', apiKey: '', model: 'partial-model' });

  // Both the earlier non-silent save ack and the silent partial flush resolve -> error text stays intact.
  saveCalls[0].gate.resolve({ ok: true, openaiConfig: { baseUrl: '', apiKey: '', model: 'first-model' } });
  saveCalls[1].gate.resolve({ ok: true, openaiConfig: { baseUrl: '', apiKey: '', model: 'partial-model' } });
  await settle();
  assert.equal(els.feedback.classList.contains('is-error'), true);
  assert.equal(els.feedback.textContent, '请先填写：接口地址、密钥');

  // Even when no new silent flush fires on click (clean blur already in flight), stale ack must not overwrite validation error.
  uiEmitInput(DomEvent, els.modelInput, 'clean-blur-model');
  uiEmitBlur(DomEvent, els.modelInput);
  assert.equal(saveCalls.length, 3);
  els.testBtn.click();
  assert.equal(saveCalls.length, 3);
  assert.equal(els.feedback.textContent, '请先填写：接口地址、密钥');
  saveCalls[2].gate.resolve({ ok: true, openaiConfig: { baseUrl: '', apiKey: '', model: 'clean-blur-model' } });
  await settle();
  assert.equal(els.feedback.classList.contains('is-error'), true);
  assert.equal(els.feedback.textContent, '请先填写：接口地址、密钥');

  handle.dispose();
});

test('silent save failure on modal close preserves unsaved draft, resets key mask and shows error on reopen', async () => {
  const { parseHTML, createSettingsModal } = await loadUiModules();
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  let mountedRoot: ParentNode | null = null;
  let stored = { ...config };
  let failSaves = true;

  const modal = createSettingsModal(createUiOfflineStub(), {
    doc,
    win: {},
    openaiSaveDebounceMs: 500,
    onMountRoot(root) {
      mountedRoot = root;
    },
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: stored });
      if (message.type === 'SET_OPENAI_CONFIG') {
        if (failSaves) {
          return Promise.resolve({ ok: false, error: 'QuotaExceededError' });
        }
        stored = { ...message.config };
        return Promise.resolve({ ok: true, openaiConfig: stored });
      }
      return Promise.resolve(null);
    },
  });

  modal.open();
  await settle();
  assert.ok(mountedRoot);
  const els = getUiOpenAIElements(mountedRoot);

  // Reveal API key and edit model; closing triggers silent flush that fails.
  els.apiKeyToggleBtn.click();
  assert.equal(els.apiKeyInput.getAttribute('type'), 'text');
  uiEmitInput(DomEvent, els.modelInput, 'unsaved-after-close-fail');
  modal.close();
  await settle();
  assert.equal(els.apiKeyInput.getAttribute('type'), 'password');

  // Meanwhile unedited baseUrl changes in storage before reopen.
  stored = { ...config, baseUrl: 'https://updated-while-closed.example/v1' };

  // Reopen triggers non-preserveDraft refresh: must keep edited model, merge unedited baseUrl, keep mask reset, and show error.
  modal.open();
  await settle();
  assert.equal(els.apiKeyInput.getAttribute('type'), 'password');
  assert.equal(els.apiKeyToggleBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(els.modelInput.value, 'unsaved-after-close-fail');
  assert.equal(els.baseUrlInput.value, 'https://updated-while-closed.example/v1');
  assert.equal(els.feedback.classList.contains('is-error'), true);
  assert.equal(els.feedback.textContent, '配置保存失败，请稍后重试');

  // Once saving recovers, closing saves merged config and subsequent reopen clears error.
  failSaves = false;
  modal.close();
  await settle();
  assert.deepEqual(stored, {
    baseUrl: 'https://updated-while-closed.example/v1',
    apiKey: config.apiKey,
    model: 'unsaved-after-close-fail',
  });

  modal.open();
  await settle();
  assert.equal(els.feedback.classList.contains('is-error'), false);
  assert.equal(els.feedback.textContent, '');
  modal.dispose();
});

test('modal mode stops paste/copy/cut propagation on apiKeyInput without calling preventDefault and unbinds on dispose', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const bubbled: string[] = [];
  const main = findUiEl(doc, 'main.popup');
  for (const type of ['paste', 'copy', 'cut']) {
    main.addEventListener(type, () => bubbled.push(type));
  }

  const handle = await bindSettingsPanel(doc, {
    mode: 'modal',
    offlinePacks: null,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: EMPTY_OPENAI_CONFIG });
      return Promise.resolve(null);
    },
  });
  await settle();

  const els = getUiOpenAIElements(doc);
  for (const type of ['paste', 'copy', 'cut']) {
    const event = new DomEvent(type, { bubbles: true, cancelable: true });
    els.apiKeyInput.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false, `${type} must not call preventDefault`);
  }
  assert.deepEqual(bubbled, []);

  // After dispose(), listeners are symmetrically removed so events bubble again.
  handle.dispose();
  const afterDisposePaste = new DomEvent('paste', { bubbles: true, cancelable: true });
  els.apiKeyInput.dispatchEvent(afterDisposePaste);
  assert.equal(afterDisposePaste.defaultPrevented, false);
  assert.deepEqual(bubbled, ['paste']);
});

test('valid baseUrl edited before initial load still updates lastValidBaseUrl from load when later turned invalid (2B-G08/G14/G17)', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const loadGate = held<ExtensionResponse>();
  const saved: unknown[] = [];
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return loadGate.promise;
      if (message.type === 'SET_OPENAI_CONFIG') {
        saved.push(message.config);
        return Promise.resolve({ ok: true, openaiConfig: message.config });
      }
      return Promise.resolve(null);
    },
  });

  const els = getUiOpenAIElements(doc);
  uiEmitInput(DomEvent, els.baseUrlInput, 'https://draft.example/v1');

  loadGate.resolve({ ok: true, openaiConfig: config });
  await settle();
  // Draft baseUrl kept, apiKey not mixed in because baseUrl is being edited.
  assert.equal(els.baseUrlInput.value, 'https://draft.example/v1');
  assert.equal(els.apiKeyInput.value, '');

  // Now turn baseUrl invalid and edit model -> flush must preserve stored config.baseUrl (not '').
  uiEmitInput(DomEvent, els.baseUrlInput, 'http://bad-host.example/v1');
  uiEmitInput(DomEvent, els.modelInput, 'after-invalid-model');
  uiEmitBlur(DomEvent, els.modelInput);
  await settle();
  assert.deepEqual(saved, [
    {
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      model: 'after-invalid-model',
    },
  ]);
  handle.dispose();
});

test('in-flight valid apiKey write is preserved when apiKey turns invalid and model is flushed (2A-G04)', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const writes: Array<{ config: unknown; gate: ReturnType<typeof held<ExtensionResponse>> }> = [];
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: config });
      if (message.type === 'SET_OPENAI_CONFIG') {
        const gate = held<ExtensionResponse>();
        writes.push({ config: message.config, gate });
        return gate.promise;
      }
      return Promise.resolve(null);
    },
  });
  await settle();

  const els = getUiOpenAIElements(doc);
  uiEmitInput(DomEvent, els.apiKeyInput, 'IN_FLIGHT_NEW_KEY');
  uiEmitBlur(DomEvent, els.apiKeyInput);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].config, { ...config, apiKey: 'IN_FLIGHT_NEW_KEY' });

  // While first save is still in flight, corrupt apiKey and update model -> second write must keep IN_FLIGHT_NEW_KEY.
  uiEmitInput(DomEvent, els.apiKeyInput, 'bad-key\n');
  uiEmitInput(DomEvent, els.modelInput, 'model-with-inflight-key');
  uiEmitBlur(DomEvent, els.modelInput);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].config, {
    baseUrl: config.baseUrl,
    apiKey: 'IN_FLIGHT_NEW_KEY',
    model: 'model-with-inflight-key',
  });

  writes[0].gate.resolve({ ok: true, openaiConfig: { ...config, apiKey: 'IN_FLIGHT_NEW_KEY' } });
  writes[1].gate.resolve({
    ok: true,
    openaiConfig: { baseUrl: config.baseUrl, apiKey: 'IN_FLIGHT_NEW_KEY', model: 'model-with-inflight-key' },
  });
  await settle();
  handle.dispose();
});

test('partial edit before initial load still dispatches merged SET_OPENAI_CONFIG and supports fallback after onPanelHide + dispose (2A-G03/2B-G11)', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const loadGate = held<ExtensionResponse>();
  const sentConfigs: unknown[] = [];
  const fallbackWrites: unknown[] = [];
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return loadGate.promise;
      if (message.type === 'SET_OPENAI_CONFIG') {
        sentConfigs.push(message.config);
        return Promise.resolve(null);
      }
      return Promise.resolve(null);
    },
    async writeOpenAIConfigFn(next) {
      fallbackWrites.push(next);
      return next;
    },
  });

  const els = getUiOpenAIElements(doc);
  uiEmitInput(DomEvent, els.modelInput, 'closed-during-load');
  const hidePromise = handle.onPanelHide();
  handle.dispose();
  assert.deepEqual(sentConfigs, []);

  loadGate.resolve({ ok: true, openaiConfig: config });
  await hidePromise;
  assert.deepEqual(sentConfigs, [{ ...config, model: 'closed-during-load' }]);
  await settle();
  assert.deepEqual(fallbackWrites, [{ ...config, model: 'closed-during-load' }]);
});

test('non-silent blur save failure preserves unsaved draft and error feedback across close before reject and reopen (2B-G12/G19/G14)', async () => {
  const { parseHTML, createSettingsModal } = await loadUiModules();
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  let mountedRoot: ParentNode | null = null;
  const saveGate = held<ExtensionResponse>();
  let saveCalls = 0;
  const modal = createSettingsModal(createUiOfflineStub(), {
    doc,
    win: {},
    openaiSaveDebounceMs: 500,
    onMountRoot(root) {
      mountedRoot = root;
    },
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: config });
      if (message.type === 'SET_OPENAI_CONFIG') {
        saveCalls += 1;
        return saveCalls === 1 ? saveGate.promise : Promise.resolve({ ok: false, error: 'IOError' });
      }
      return Promise.resolve(null);
    },
  });

  modal.open();
  await settle();
  assert.ok(mountedRoot);
  const els = getUiOpenAIElements(mountedRoot);

  // Start non-silent blur save, then close modal BEFORE it rejects (onPanelHide skips duplicate write because dirty=false).
  uiEmitInput(DomEvent, els.modelInput, 'blur-failed-draft');
  uiEmitBlur(DomEvent, els.modelInput);
  assert.equal(saveCalls, 1);

  modal.close();
  assert.equal(saveCalls, 1);

  // Now the in-flight non-silent blur save rejects after the modal has already closed.
  saveGate.reject(new Error('IOError'));
  await settle();

  // Reopening modal must still preserve the unsaved draft and show the failure banner.
  modal.open();
  await settle();
  assert.equal(els.modelInput.value, 'blur-failed-draft');
  assert.equal(els.feedback.textContent, '配置保存失败，请稍后重试');
  assert.equal(els.feedback.classList.contains('is-error'), true);
  modal.dispose();
});

test('deduplicated trailing-space edit during in-flight save still restores dirty and error on first save failure (2B-G13)', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const gates: Array<ReturnType<typeof held<ExtensionResponse>>> = [];
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: config });
      if (message.type === 'SET_OPENAI_CONFIG') {
        const gate = held<ExtensionResponse>();
        gates.push(gate);
        return gate.promise;
      }
      return Promise.resolve(null);
    },
  });
  await settle();

  const els = getUiOpenAIElements(doc);
  uiEmitInput(DomEvent, els.modelInput, 'trimmed-model');
  uiEmitBlur(DomEvent, els.modelInput);
  assert.equal(gates.length, 1);

  // Add trailing space while save is in flight -> deduplicated (no second SET_OPENAI_CONFIG).
  uiEmitInput(DomEvent, els.modelInput, 'trimmed-model ');
  uiEmitBlur(DomEvent, els.modelInput);
  assert.equal(gates.length, 1);

  // First save fails -> must restore dirty and show error feedback even though draftSeq bumped.
  gates[0].resolve({ ok: false, error: 'WriteError' });
  await settle();
  assert.equal(els.feedback.classList.contains('is-error'), true);
  assert.equal(els.feedback.textContent, '配置保存失败，请稍后重试');

  // Calling onPanelHide retries saving because dirty was restored.
  void handle.onPanelHide();
  assert.equal(gates.length, 2);
  gates[1].resolve({ ok: true, openaiConfig: { ...config, model: 'trimmed-model' } });
  await settle();
  handle.dispose();
});

test('NEEDS_GESTURE with configSuperseded:true resyncs newer config and does not rewrite stale draft on close (2B-G02/G16)', async () => {
  const { parseHTML, createSettingsModal } = await loadUiModules();
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const newer = {
    baseUrl: 'https://newer-gesture.example/v1',
    apiKey: 'NEWER_GESTURE_KEY',
    model: 'newer-gesture-model',
  };
  let mountedRoot: ParentNode | null = null;
  const setCalls: unknown[] = [];
  let storageListener: ((changes: Record<string, { newValue?: unknown }>, areaName: string) => void) | null = null;
  const testGate = held<ExtensionResponse>();

  const modal = createSettingsModal(createUiOfflineStub(), {
    doc,
    win: {},
    openaiSaveDebounceMs: 500,
    onMountRoot(root) {
      mountedRoot = root;
    },
    addStorageChangeListener(fn) {
      storageListener = fn;
    },
    removeStorageChangeListener() {
      storageListener = null;
    },
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: config });
      if (message.type === 'TEST_OPENAI_CONNECTION') return testGate.promise;
      if (message.type === 'SET_OPENAI_CONFIG') {
        setCalls.push(message.config);
        return Promise.resolve({ ok: true, openaiConfig: message.config });
      }
      return Promise.resolve(null);
    },
  });

  modal.open();
  await settle();
  assert.ok(mountedRoot);
  assert.ok(storageListener);
  const els = getUiOpenAIElements(mountedRoot);

  uiEmitInput(DomEvent, els.modelInput, 'stale-gesture-draft');
  els.testBtn.click();
  (storageListener as (changes: Record<string, { newValue?: unknown }>, areaName: string) => void)(
    { [configKey]: { newValue: newer } },
    'local',
  );
  testGate.resolve({
    ok: false,
    error: 'OPENAI_PERMISSION_NEEDS_GESTURE',
    openaiError: {
      code: 'OPENAI_PERMISSION_NEEDS_GESTURE',
      configSaved: false,
      configSuperseded: true,
      message: '检测到期间有更新的配置，已保留最新配置，请在新窗口重新测试连接',
    },
  });
  await settle();

  assert.equal(els.feedback.classList.contains('is-error'), true);
  assert.match(els.feedback.textContent ?? '', /已保留最新配置/u);
  assert.equal(els.baseUrlInput.value, newer.baseUrl);
  assert.equal(els.apiKeyInput.value, newer.apiKey);
  assert.equal(els.modelInput.value, newer.model);

  modal.close();
  await settle();
  assert.deepEqual(setCalls, []);
  modal.dispose();
});

test('focus refresh preserves aria-invalid="true" on still-empty missing required fields (2B-G10)', async () => {
  const { parseHTML, popupHtml, initPopup } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;
  const winTarget = new EventTarget();

  let stored = { ...EMPTY_OPENAI_CONFIG };
  await initPopup({
    doc,
    win: winTarget as unknown as Window,
    offlinePacks: createUiOfflineStub(),
    openaiSaveDebounceMs: 500,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: stored });
      if (message.type === 'SET_OPENAI_CONFIG') return Promise.resolve({ ok: false, error: 'RetryLater' });
      return Promise.resolve(null);
    },
  });
  await settle();

  const els = getUiOpenAIElements(doc);
  // Dirty partial draft + silent save failure keeps dirty=true while baseUrl/apiKey remain empty missing fields.
  uiEmitInput(DomEvent, els.modelInput, 'only-model');
  els.testBtn.click();
  await settle();
  assert.equal(els.baseUrlInput.getAttribute('aria-invalid'), 'true');
  assert.equal(els.apiKeyInput.getAttribute('aria-invalid'), 'true');
  assert.equal(els.modelInput.getAttribute('aria-invalid'), 'false');
  assert.equal(els.feedback.textContent, '请先填写：接口地址、密钥');

  // Focus refresh returns still-empty baseUrl/apiKey -> aria-invalid="true" must stay.
  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(els.baseUrlInput.getAttribute('aria-invalid'), 'true');
  assert.equal(els.apiKeyInput.getAttribute('aria-invalid'), 'true');
  assert.equal(els.feedback.textContent, '请先填写：接口地址、密钥');

  // When storage actually fills baseUrl, only baseUrl clears aria-invalid while empty apiKey stays invalid.
  stored = { baseUrl: config.baseUrl, apiKey: '', model: '' };
  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(els.baseUrlInput.value, config.baseUrl);
  assert.equal(els.baseUrlInput.getAttribute('aria-invalid'), 'false');
  assert.equal(els.apiKeyInput.getAttribute('aria-invalid'), 'true');
  winTarget.dispatchEvent(new Event('pagehide'));
});

test('editing only baseUrl before initial load preserves stored apiKey without wiping it to empty (G02)', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const loadGate = held<ExtensionResponse>();
  const saved: unknown[] = [];
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return loadGate.promise;
      if (message.type === 'SET_OPENAI_CONFIG') {
        saved.push(message.config);
        return Promise.resolve({ ok: true, openaiConfig: message.config });
      }
      return Promise.resolve(null);
    },
  });

  const els = getUiOpenAIElements(doc);
  uiEmitInput(DomEvent, els.baseUrlInput, 'https://proxy.example/v1/');
  uiEmitBlur(DomEvent, els.baseUrlInput);
  assert.deepEqual(saved, []);

  loadGate.resolve({ ok: true, openaiConfig: config });
  await settle();
  await settle();
  assert.deepEqual(saved, [
    {
      baseUrl: 'https://proxy.example/v1',
      apiKey: config.apiKey,
      model: config.model,
    },
  ]);
  handle.dispose();
});

test('reverting baseUrl back to original after cross-window apiKey rotation syncs rotated apiKey into input (G01/G03/G05)', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  let storageListener: ((changes: Record<string, { newValue?: unknown }>, areaName: string) => void) | null = null;
  const saved: unknown[] = [];
  const testedConfigs: unknown[] = [];
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    requestHostPermissionFn: async () => true,
    addStorageChangeListener(fn) {
      storageListener = fn;
    },
    removeStorageChangeListener() {
      storageListener = null;
    },
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: config });
      if (message.type === 'SET_OPENAI_CONFIG') {
        saved.push(message.config);
        return Promise.resolve({ ok: true, openaiConfig: message.config });
      }
      if (message.type === 'TEST_OPENAI_CONNECTION') {
        testedConfigs.push(message.config);
        return Promise.resolve({
          ok: true,
          openaiTest: { connected: true, baseUrl: message.config.baseUrl, model: message.config.model },
        });
      }
      return Promise.resolve(null);
    },
  });
  await settle();
  assert.ok(storageListener);

  const els = getUiOpenAIElements(doc);
  uiEmitInput(DomEvent, els.baseUrlInput, 'https://temp-other.example/v1');

  // Another window rotates apiKey on the same baseUrl -> deferred while baseUrl is edited.
  const rotated = { ...config, apiKey: 'ROTATED_SAME_HOST_KEY' };
  (storageListener as (changes: Record<string, { newValue?: unknown }>, areaName: string) => void)(
    { [configKey]: { newValue: rotated } },
    'local',
  );
  assert.equal(els.apiKeyInput.value, config.apiKey);

  // User reverts baseUrl back to original and blurs -> no-diff early exit must sync rotated apiKey into input.
  uiEmitInput(DomEvent, els.baseUrlInput, config.baseUrl);
  uiEmitBlur(DomEvent, els.baseUrlInput);
  await settle();
  assert.deepEqual(saved, []);
  assert.equal(els.apiKeyInput.value, 'ROTATED_SAME_HOST_KEY');

  // Clicking test now sends the rotated key, not the stale one.
  els.testBtn.click();
  await settle();
  await settle();
  assert.deepEqual(testedConfigs, [rotated]);
  handle.dispose();
});

test('invalid local apiKey after cross-window provider switch falls back both baseUrl and apiKey together (G04/G11)', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const { area, data } = createStorage({
    [STORAGE_KEYS.ENABLED]: true,
    [STORAGE_KEYS.BATCH_SIZE]: 20,
    [configKey]: config,
  });
  let storageListener: ((changes: Record<string, { newValue?: unknown }>, areaName: string) => void) | null = null;
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    sendMessage: (message) => handleMessage(message, area),
    addStorageChangeListener(fn) {
      storageListener = fn;
    },
    removeStorageChangeListener() {
      storageListener = null;
    },
  });
  await settle();
  assert.ok(storageListener);

  const els = getUiOpenAIElements(doc);
  uiEmitInput(DomEvent, els.apiKeyInput, 'invalid-key\r\n');
  assert.equal(els.apiKeyInput.getAttribute('aria-invalid'), 'true');

  const switchedProvider = {
    baseUrl: 'https://provider-b.example/v1',
    apiKey: 'PROVIDER_B_KEY',
    model: config.model,
  };
  await area.set({ [configKey]: switchedProvider });
  (storageListener as (changes: Record<string, { newValue?: unknown }>, areaName: string) => void)(
    { [configKey]: { newValue: switchedProvider } },
    'local',
  );
  // Anti-mixing: old baseUrl input stays untouched while apiKey is being edited.
  assert.equal(els.baseUrlInput.value, config.baseUrl);

  // Editing model & flushing must fall back BOTH baseUrl and apiKey to provider B (never mix old baseUrl with PROVIDER_B_KEY).
  uiEmitInput(DomEvent, els.modelInput, 'provider-b-model');
  uiEmitBlur(DomEvent, els.modelInput);
  await settle();
  assert.deepEqual(data[configKey], {
    baseUrl: 'https://provider-b.example/v1',
    apiKey: 'PROVIDER_B_KEY',
    model: 'provider-b-model',
  });
  handle.dispose();
});

test('deduplicating an invalid baseUrl edit during an in-flight valid save does not clear baseUrlDraftEdited (G06/G07)', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const saveGate = held<ExtensionResponse>();
  let saveCalls = 0;
  let storageListener: ((changes: Record<string, { newValue?: unknown }>, areaName: string) => void) | null = null;
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    addStorageChangeListener(fn) {
      storageListener = fn;
    },
    removeStorageChangeListener() {
      storageListener = null;
    },
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: config });
      if (message.type === 'SET_OPENAI_CONFIG') {
        saveCalls += 1;
        return saveGate.promise;
      }
      return Promise.resolve(null);
    },
  });
  await settle();
  assert.ok(storageListener);

  const els = getUiOpenAIElements(doc);
  // Start valid save for new baseUrl.
  uiEmitInput(DomEvent, els.baseUrlInput, 'https://inflight.example/v1');
  uiEmitBlur(DomEvent, els.baseUrlInput);
  assert.equal(saveCalls, 1);

  // While save is in flight, corrupt baseUrl and blur -> payload matches lastDispatched and deduplicates.
  uiEmitInput(DomEvent, els.baseUrlInput, 'http://broken.example/v1');
  uiEmitBlur(DomEvent, els.baseUrlInput);
  assert.equal(saveCalls, 1);

  // In-flight valid save completes -> baseUrlDraftEdited must stay true because baseUrl is currently invalid.
  saveGate.resolve({ ok: true, openaiConfig: { ...config, baseUrl: 'https://inflight.example/v1' } });
  await settle();
  assert.equal(els.baseUrlInput.value, 'http://broken.example/v1');
  assert.equal(els.baseUrlInput.getAttribute('aria-invalid'), 'true');

  // Subsequent storage.onChanged must NOT overwrite the user's invalid baseUrlInput draft.
  (storageListener as (changes: Record<string, { newValue?: unknown }>, areaName: string) => void)(
    { [configKey]: { newValue: { ...config, baseUrl: 'https://remote-later.example/v1', apiKey: 'REMOTE_KEY' } } },
    'local',
  );
  assert.equal(els.baseUrlInput.value, 'http://broken.example/v1');
  assert.equal(els.apiKeyInput.value, config.apiKey);
  handle.dispose();
});

test('configSaved:false without stashedStorage suspends fast model edit until fallback reload merges newer baseline (G09)', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const reloadGate = held<ExtensionResponse>();
  let getCount = 0;
  const saved: unknown[] = [];
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    requestHostPermissionFn: async () => true,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') {
        getCount += 1;
        return getCount === 1 ? Promise.resolve({ ok: true, openaiConfig: config }) : reloadGate.promise;
      }
      if (message.type === 'TEST_OPENAI_CONNECTION') {
        return Promise.resolve({
          ok: true,
          openaiTest: { connected: true, baseUrl: config.baseUrl, model: config.model, configSaved: false },
        });
      }
      if (message.type === 'SET_OPENAI_CONFIG') {
        saved.push(message.config);
        return Promise.resolve({ ok: true, openaiConfig: message.config });
      }
      return Promise.resolve(null);
    },
  });
  await settle();

  const els = getUiOpenAIElements(doc);
  els.testBtn.click();
  await settle();
  await settle();
  assert.equal(getCount, 2);

  // User edits model and blurs BEFORE fallback reload resolves -> must wait rather than flushing stale baseline.
  uiEmitInput(DomEvent, els.modelInput, 'fast-edit-model');
  uiEmitBlur(DomEvent, els.modelInput);
  assert.deepEqual(saved, []);

  const newer = {
    baseUrl: 'https://fresh-reload.example/v1',
    apiKey: 'FRESH_RELOAD_KEY',
    model: 'fresh-reload-model',
  };
  reloadGate.resolve({ ok: true, openaiConfig: newer });
  await settle();
  await settle();

  assert.equal(els.baseUrlInput.value, newer.baseUrl);
  assert.equal(els.apiKeyInput.value, newer.apiKey);
  assert.equal(els.modelInput.value, 'fast-edit-model');
  assert.deepEqual(saved, [
    {
      baseUrl: newer.baseUrl,
      apiKey: newer.apiKey,
      model: 'fast-edit-model',
    },
  ]);
  handle.dispose();
});

test('probe failure after cross-window storage update keeps displayed inputs intact and skips silent overwrite (G10)', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const probeGate = held<ExtensionResponse>();
  const saved: unknown[] = [];
  let storageListener: ((changes: Record<string, { newValue?: unknown }>, areaName: string) => void) | null = null;
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    openaiSaveDebounceMs: 500,
    requestHostPermissionFn: async () => true,
    addStorageChangeListener(fn) {
      storageListener = fn;
    },
    removeStorageChangeListener() {
      storageListener = null;
    },
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_CONFIG') return Promise.resolve({ ok: true, openaiConfig: config });
      if (message.type === 'TEST_OPENAI_CONNECTION') return probeGate.promise;
      if (message.type === 'SET_OPENAI_CONFIG') {
        saved.push(message.config);
        return Promise.resolve({ ok: true, openaiConfig: message.config });
      }
      return Promise.resolve(null);
    },
  });
  await settle();
  assert.ok(storageListener);

  const els = getUiOpenAIElements(doc);
  uiEmitInput(DomEvent, els.modelInput, 'old-failing-model');
  els.testBtn.click();
  await settle();

  // Another window saves a valid rotated config while the old probe is running.
  const remoteNew = {
    baseUrl: 'https://valid-remote.example/v1',
    apiKey: 'VALID_REMOTE_KEY',
    model: 'valid-remote-model',
  };
  (storageListener as (changes: Record<string, { newValue?: unknown }>, areaName: string) => void)(
    { [configKey]: { newValue: remoteNew } },
    'local',
  );

  // Old probe fails with 401 -> must NOT swap remoteNew's key under old 401 error, and must NOT silently flush old draft.
  probeGate.resolve({
    ok: false,
    error: 'OPENAI_AUTH_FAILED',
    openaiError: {
      code: 'OPENAI_AUTH_FAILED',
      httpStatus: 401,
      message: '鉴权失败（密钥无效或无权限），请检查 API Key',
    },
  });
  await settle();
  await settle();

  assert.equal(els.feedback.classList.contains('is-error'), true);
  assert.match(els.feedback.textContent ?? '', /鉴权失败/u);
  assert.equal(els.baseUrlInput.value, config.baseUrl);
  assert.equal(els.apiKeyInput.value, config.apiKey);
  assert.equal(els.modelInput.value, 'old-failing-model');
  assert.deepEqual(saved, []);

  // Memory baseline WAS updated to remoteNew: a subsequent explicit model blur preserves remoteNew's baseUrl/apiKey.
  uiEmitBlur(DomEvent, els.modelInput);
  await settle();
  assert.deepEqual(saved, [
    {
      baseUrl: remoteNew.baseUrl,
      apiKey: remoteNew.apiKey,
      model: 'old-failing-model',
    },
  ]);
  handle.dispose();
});
