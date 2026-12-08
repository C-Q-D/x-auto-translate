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
  assert.equal(computeFallbackHeight(undefined), 740);
  assert.equal(computeFallbackHeight(Infinity), 740);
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
    left: -628, top: -90, width: 556, height: 500, focused: true,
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

// --- Step 3B: OpenAI V2 multi-model section UI, modal & standalone window regression tests ---

async function loadUiModules() {
  const [{ readFileSync }, { resolve }, { parseHTML }, modalMod, popupMod, panelUiMod, stylesMod, openaiConfigMod] =
    await Promise.all([
      import('node:fs'),
      import('node:path'),
      import('linkedom'),
      import('../src/content/settings-modal.ts'),
      import('../src/popup/index.ts'),
      import('../src/popup/panel-ui.ts'),
      import('../src/popup/panel-styles.ts'),
      import('../src/shared/openai-config.ts'),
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
    setSelectValue: panelUiMod.setSelectValue,
    SETTINGS_PANEL_CSS: stylesMod.SETTINGS_PANEL_CSS,
    EMPTY_OPENAI_MODELS_STORE: openaiConfigMod.EMPTY_OPENAI_MODELS_STORE,
  };
}

function findUiEl<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  assert.ok(el, `Expected element matching ${selector}`);
  return el;
}

function getEditorElements(root: ParentNode) {
  const card = findUiEl<HTMLElement>(root, '.editor-card');
  return {
    card,
    nameInput: findUiEl<HTMLInputElement>(card, 'input[name="model-display-name"]'),
    baseUrlInput: findUiEl<HTMLInputElement>(card, 'input[name="model-base-url"]'),
    apiKeyInput: findUiEl<HTMLInputElement>(card, 'input[data-xat-secret-input="true"]'),
    apiKeyToggleBtn: findUiEl<HTMLButtonElement>(card, 'button[data-xat-secret-toggle="true"]'),
    modelInput: findUiEl<HTMLInputElement>(card, 'input[name="model-id"]'),
    reasoningSelect: findUiEl<HTMLSelectElement>(card, 'select[name="model-reasoning"]'),
    fetchBtn: findUiEl<HTMLButtonElement>(card, 'button[data-action="fetch-models"]'),
    testBtn: findUiEl<HTMLButtonElement>(card, 'button[data-action="test-model"]'),
    cancelBtn: findUiEl<HTMLButtonElement>(card, 'button[data-action="cancel-model"]'),
    saveBtn: findUiEl<HTMLButtonElement>(card, 'button[data-action="save-model"]'),
    feedback: findUiEl<HTMLElement>(card, '.editor-feedback'),
  };
}

function openNewUiEditor(root: ParentNode) {
  findUiEl<HTMLButtonElement>(root, '#tab-models').click();
  const emptyAdd = root.querySelector<HTMLButtonElement>('#empty-add-btn');
  const emptyWrap = root.querySelector<HTMLElement>('#models-empty');
  if (emptyAdd && emptyWrap && !emptyWrap.hidden && !emptyWrap.hasAttribute('hidden')) {
    emptyAdd.click();
  } else {
    findUiEl<HTMLButtonElement>(root, '#add-model-btn').click();
  }
  return getEditorElements(root);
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

const sampleV2Profile = {
  id: 'm-sample',
  name: 'Sample Model',
  baseUrl: config.baseUrl,
  apiKey: config.apiKey,
  model: config.model,
  reasoning: 'default' as const,
};

const sampleV2Store = {
  version: 2 as const,
  activeId: sampleV2Profile.id,
  profiles: [sampleV2Profile],
};

test('V2 DOM parity between popup.html and buildSettingsPanelElement, plus normalized CSS parity and theme tokens', async () => {
  const { parseHTML, popupHtml, popupCss, buildSettingsPanelElement, SETTINGS_PANEL_CSS } =
    await loadUiModules();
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

  const htmlDoc = parseHTML(popupHtml).document as unknown as Document;
  const blankDoc = parseHTML('<!doctype html><html><body></body></html>').document as unknown as Document;
  const builtWindowShell = buildSettingsPanelElement(blankDoc, { mode: 'window' });
  const builtModalShell = buildSettingsPanelElement(blankDoc, { mode: 'modal' });
  const htmlShell = findUiEl(htmlDoc, 'section#ext-shell');

  const htmlIds = [...htmlShell.querySelectorAll('[id]')].map((el) => el.id);
  const builtWindowIds = [...builtWindowShell.querySelectorAll('[id]')].map((el) => el.id);
  const builtModalIds = [...builtModalShell.querySelectorAll('[id]')].map((el) => el.id);
  assert.deepEqual(builtWindowIds, htmlIds);
  assert.deepEqual(
    builtModalIds.filter((id) => id !== 'modal-close-btn'),
    htmlIds,
  );
  assert.equal(builtModalIds.includes('modal-close-btn'), true);

  for (const svg of [...htmlDoc.querySelectorAll('svg')]) {
    assert.equal(svg.hasAttribute('xmlns'), false, 'popup.html HTML5 svg must omit xmlns');
  }

  for (const root of [htmlShell, builtModalShell]) {
    const openaiSection = findUiEl(root, '#openai-section');
    assert.equal(openaiSection.getAttribute('aria-labelledby'), 'openai-config-title');
    assert.equal(
      openaiSection.querySelector('.section-sub')?.textContent,
      '仅在手动触发大模型翻译时调用，日常刷推绝不消耗额度',
    );
  }
});

test('OpenAI V2 initial load is non-blocking, gates add while loading, validates payload shape, falls back safely and keeps new editor draft', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel, EMPTY_OPENAI_MODELS_STORE } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const modelsGate = held<ExtensionResponse>();
  let getModelsCount = 0;
  const savedStores: unknown[] = [];
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') {
        getModelsCount += 1;
        return getModelsCount === 1
          ? modelsGate.promise
          : Promise.resolve({ ok: true, openaiModels: sampleV2Store });
      }
      if (message.type === 'SET_OPENAI_MODELS') {
        savedStores.push(message.store);
        return Promise.resolve({ ok: true, openaiModels: message.store });
      }
      return Promise.resolve(null);
    },
  });

  assert.equal(findUiEl<HTMLInputElement>(doc, '#master-toggle').disabled, false);
  assert.equal(findUiEl<HTMLInputElement>(doc, '#batch-size-input').disabled, false);

  // While GET_OPENAI_MODELS is still pending (!loaded), add-model is disabled and blocked.
  const addBtn = findUiEl<HTMLButtonElement>(doc, '#add-model-btn');
  assert.equal(addBtn.disabled, true);
  addBtn.click();
  assert.equal(doc.querySelector('.editor-card'), null);

  modelsGate.resolve({ ok: true, openaiModels: EMPTY_OPENAI_MODELS_STORE });
  await settle();
  assert.equal(addBtn.disabled, false);

  // Opening the new-model editor and refreshing with preserveDraft keeps live DOM input connected.
  const editor = openNewUiEditor(doc);
  uiEmitInput(DomEvent, editor.modelInput, 'composing-draft', { isComposing: true });
  uiEmitCompositionEnd(DomEvent, editor.modelInput, 'fresh-model');
  assert.deepEqual(savedStores, []);

  await handle.refresh({ preserveDraft: true });
  await settle();
  const liveModelInput = findUiEl<HTMLInputElement>(doc, '.editor-card input[name="model-id"]');
  assert.equal(liveModelInput.isConnected, true);
  assert.equal(liveModelInput.value, 'fresh-model');
  assert.equal(findUiEl(doc, '#models-count-badge').textContent, '1');
  assert.deepEqual(savedStores, []);
  handle.dispose();

  // Malformed GET_OPENAI_MODELS payload falls back to readOpenAIModelsStoreFn.
  const doc2 = parseHTML(popupHtml).document as unknown as Document;
  let fallbackReadCount = 0;
  const handle2 = await bindSettingsPanel(doc2, {
    mode: 'window',
    offlinePacks: null,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') {
        return Promise.resolve({ ok: true, batchSize: 20 });
      }
      return Promise.resolve(null);
    },
    async readOpenAIModelsStoreFn() {
      fallbackReadCount += 1;
      return sampleV2Store;
    },
  });
  await settle();
  assert.equal(fallbackReadCount, 1);
  assert.equal(findUiEl(doc2, '#summary-model-name').textContent, sampleV2Profile.name);
  assert.equal(doc2.querySelectorAll('.model-item').length, 1);
  handle2.dispose();
});

test('explicit save validates fields, never auto-saves on input/cancel, and allows incomplete migrated-v1 coexistence', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const { area, data, writes } = createStorage({
    [STORAGE_KEYS.ENABLED]: true,
    [STORAGE_KEYS.BATCH_SIZE]: 20,
    [configKey]: { baseUrl: 'https://legacy.example/v1', apiKey: '', model: 'legacy-half' },
  });

  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    generateProfileId: () => 'm-new-1',
    sendMessage: (message) => handleMessage(message, area),
  });
  await settle();

  const editor = openNewUiEditor(doc);
  assert.equal(editor.baseUrlInput.getAttribute('placeholder'), OPENAI_BASE_URL_PLACEHOLDER);

  // Invalid baseUrl reports error immediately with zero writes.
  uiEmitInput(DomEvent, editor.baseUrlInput, 'http://remote.example/v1');
  assert.equal(editor.baseUrlInput.getAttribute('aria-invalid'), 'true');
  assert.equal(editor.feedback.classList.contains('is-error'), true);
  assert.match(editor.feedback.textContent ?? '', /https:\/\//u);
  editor.saveBtn.click();
  await settle();
  assert.deepEqual(writes, []);

  // Invalid apiKey with newline rejected before saving.
  uiEmitInput(DomEvent, editor.baseUrlInput, 'https://fixed.example/v1/');
  uiEmitInput(DomEvent, editor.apiKeyInput, 'bad-key\n');
  uiEmitInput(DomEvent, editor.modelInput, 'deepseek-chat');
  assert.equal(editor.apiKeyInput.getAttribute('aria-invalid'), 'true');
  assert.match(editor.feedback.textContent ?? '', /密钥包含不支持的字符/u);
  editor.saveBtn.click();
  await settle();
  assert.deepEqual(writes, []);

  // Control characters in display name rejected.
  uiEmitInput(DomEvent, editor.apiKeyInput, 'VALID_KEY');
  uiEmitInput(DomEvent, editor.nameInput, 'bad\nname');
  editor.saveBtn.click();
  await settle();
  assert.equal(editor.nameInput.getAttribute('aria-invalid'), 'true');
  assert.deepEqual(writes, []);

  // Valid new model saves alongside half-complete migrated-v1 and normalizes trailing slash.
  uiEmitInput(DomEvent, editor.nameInput, '新模型');
  editor.saveBtn.click();
  await settle();
  const persisted = data[STORAGE_KEYS.OPENAI_MODELS] as {
    version: number;
    activeId: string;
    profiles: Array<{ id: string; name: string; baseUrl: string; model: string }>;
  };
  assert.equal(persisted.version, 2);
  assert.equal(persisted.profiles.length, 2);
  assert.equal(persisted.profiles[0].id, 'migrated-v1');
  assert.equal(persisted.profiles[1].id, 'm-new-1');
  assert.equal(persisted.profiles[1].baseUrl, 'https://fixed.example/v1');
  assert.equal(doc.querySelector('.editor-card'), null);

  // Opening edit and clicking cancel never writes to storage.
  const writeCount = writes.length;
  const editBtns = [...doc.querySelectorAll<HTMLButtonElement>('button[data-action="edit-model"]')];
  editBtns[1].click();
  const editEls = getEditorElements(doc);
  uiEmitInput(DomEvent, editEls.modelInput, 'cancelled-draft');
  editEls.cancelBtn.click();
  await settle();
  assert.equal(writes.length, writeCount);
  handle.dispose();
});

test('concurrent saveSeq prevents stale fallback overwrites and explicit ok:false never falls back or leaks raw error', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;

  const threeStore = {
    version: 2 as const,
    activeId: 'm-1',
    profiles: [
      { ...sampleV2Profile, id: 'm-1', name: 'Model 1', model: 'model-1' },
      { ...sampleV2Profile, id: 'm-2', name: 'Model 2', model: 'model-2' },
      { ...sampleV2Profile, id: 'm-3', name: 'Model 3', model: 'model-3' },
    ],
  };

  const sendGates: Array<ReturnType<typeof held<ExtensionResponse | null>>> = [];
  const fallbackWrites: Array<{ activeId: string | null }> = [];
  const handle = await bindSettingsPanel(doc, {
    mode: 'window',
    offlinePacks: null,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') return Promise.resolve({ ok: true, openaiModels: threeStore });
      if (message.type === 'SET_OPENAI_MODELS') {
        const gate = held<ExtensionResponse | null>();
        sendGates.push(gate);
        return gate.promise;
      }
      return Promise.resolve(null);
    },
    async writeOpenAIModelsStoreFn(next) {
      fallbackWrites.push({ activeId: next.activeId });
      return next;
    },
  });
  await settle();

  const selectAreas = [...doc.querySelectorAll<HTMLElement>('.model-select-area')];
  selectAreas[1].click();
  // While the first activation write is in flight (pendingWriteCount > 0), overlapping clicks are blocked.
  selectAreas[2].click();
  assert.equal(sendGates.length, 1);

  // First activation resolves null -> writes m-2 via fallback chain.
  sendGates[0].resolve(null);
  await settle();
  assert.deepEqual(fallbackWrites, [{ activeId: 'm-2' }]);

  // Once settled, next click proceeds and falls back cleanly to write m-3.
  selectAreas[2].click();
  assert.equal(sendGates.length, 2);
  sendGates[1].resolve(null);
  await settle();
  assert.deepEqual(fallbackWrites, [{ activeId: 'm-2' }, { activeId: 'm-3' }]);

  // Explicit { ok: false } never falls back, never renders raw error text, and rolls back to committed activeId (m-3).
  selectAreas[0].click();
  assert.equal(sendGates.length, 3);
  sendGates[2].resolve({ ok: false, error: 'RAW_INTERNAL_KEY_LEAK' });
  await settle();
  assert.equal(fallbackWrites.length, 2);
  assert.equal(doc.querySelector('.model-item[data-model-id="m-3"]')?.getAttribute('data-active'), 'true');
  assert.equal(doc.querySelector('.model-item[data-model-id="m-1"]')?.getAttribute('data-active'), 'false');
  const feedback = findUiEl(doc, '#models-status-feedback');
  assert.equal(feedback.classList.contains('is-error'), true);
  assert.equal(feedback.textContent, '切换启用模型失败，请稍后重试');
  assert.doesNotMatch(feedback.textContent ?? '', /RAW_INTERNAL_KEY_LEAK/);
  handle.dispose();
});

test('API key mask toggles and resets on pre-ready close, close button, dialog close event, tab switch, and refresh without writing draft', async () => {
  const { parseHTML, createSettingsModal, bindSettingsPanel, popupHtml } = await loadUiModules();
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const { area, writes } = createStorage({
    [STORAGE_KEYS.ENABLED]: true,
    [STORAGE_KEYS.BATCH_SIZE]: 20,
    [STORAGE_KEYS.OPENAI_MODELS]: sampleV2Store,
  });

  // 1. Pre-ready close resets visibility immediately via [data-xat-secret-input="true"] and writes nothing.
  const activeDialogCloseListeners = new Set<EventListenerOrEventListenerObject>();
  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = ((tagName: string, options?: ElementCreationOptions) => {
    const el = origCreateElement(tagName, options);
    if (tagName.toLowerCase() === 'dialog') {
      const origAdd = el.addEventListener.bind(el);
      const origRemove = el.removeEventListener.bind(el);
      el.addEventListener = ((
        type: string,
        listener: EventListenerOrEventListenerObject,
        opts?: boolean | AddEventListenerOptions,
      ) => {
        if (type === 'close') activeDialogCloseListeners.add(listener);
        return origAdd(type, listener, opts);
      }) as typeof el.addEventListener;
      el.removeEventListener = ((
        type: string,
        listener: EventListenerOrEventListenerObject,
        opts?: boolean | EventListenerOptions,
      ) => {
        if (type === 'close') activeDialogCloseListeners.delete(listener);
        return origRemove(type, listener, opts);
      }) as typeof el.removeEventListener;
    }
    return el;
  }) as typeof doc.createElement;

  const initGate = held<ExtensionResponse>();
  let mountedRoot: ParentNode | null = null;
  const modal = createSettingsModal(createUiOfflineStub(), {
    doc,
    win: {},
    onMountRoot(root) {
      mountedRoot = root;
    },
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return initGate.promise;
      return handleMessage(message, area);
    },
  });

  modal.open();
  await settle();
  assert.ok(mountedRoot);
  const preEditor = openNewUiEditor(mountedRoot);
  preEditor.apiKeyToggleBtn.click();
  assert.equal(preEditor.apiKeyInput.getAttribute('type'), 'text');
  assert.equal(preEditor.apiKeyToggleBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(preEditor.apiKeyToggleBtn.getAttribute('aria-label'), '隐藏密钥');
  assert.equal(preEditor.apiKeyToggleBtn.getAttribute('title'), '隐藏密钥');
  uiEmitInput(DomEvent, preEditor.modelInput, 'uncommitted-pre-ready');

  modal.close();
  assert.equal(preEditor.apiKeyInput.getAttribute('type'), 'password');
  assert.equal(preEditor.apiKeyToggleBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(preEditor.apiKeyToggleBtn.getAttribute('aria-label'), '显示密钥');
  assert.equal(preEditor.apiKeyToggleBtn.getAttribute('title'), '显示密钥');

  initGate.resolve({ ok: true, enabled: true });
  await settle();
  await settle();
  assert.deepEqual(writes, []);

  // 2. Reopen, edit model, reveal key, switch back to 常规 tab -> mask resets & draft preserved without saving.
  modal.open();
  await settle();
  findUiEl<HTMLButtonElement>(mountedRoot, 'button[data-action="edit-model"]').click();
  const editEls = getEditorElements(mountedRoot);
  editEls.apiKeyToggleBtn.click();
  assert.equal(editEls.apiKeyInput.getAttribute('type'), 'text');
  uiEmitInput(DomEvent, editEls.modelInput, 'unsaved-tab-draft');
  findUiEl<HTMLButtonElement>(mountedRoot, '#tab-general').click();
  assert.equal(editEls.apiKeyInput.getAttribute('type'), 'password');
  assert.equal(editEls.apiKeyToggleBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(editEls.modelInput.value, 'unsaved-tab-draft');
  assert.deepEqual(writes, []);

  // 3. Switch back to 模型, reveal key, close via close button -> mask resets & zero writes.
  findUiEl<HTMLButtonElement>(mountedRoot, '#tab-models').click();
  editEls.apiKeyToggleBtn.click();
  assert.equal(editEls.apiKeyInput.getAttribute('type'), 'text');
  findUiEl<HTMLButtonElement>(mountedRoot, '#modal-close-btn').click();
  await settle();
  assert.equal(editEls.apiKeyInput.getAttribute('type'), 'password');
  assert.deepEqual(writes, []);

  // 4. Native <dialog> close event (Esc / light-dismiss) resets mask; stale async close while open is ignored.
  const dialog = findUiEl<HTMLDialogElement>(mountedRoot, 'dialog.xat-modal-dialog');
  modal.open();
  await settle();
  findUiEl<HTMLButtonElement>(mountedRoot, 'button[data-action="edit-model"]').click();
  const escEls = getEditorElements(mountedRoot);
  escEls.apiKeyToggleBtn.click();
  assert.equal(escEls.apiKeyInput.getAttribute('type'), 'text');
  dialog.dispatchEvent(new DomEvent('close'));
  assert.equal(escEls.apiKeyInput.getAttribute('type'), 'text', 'stale close while dialog is still open must be ignored');

  dialog.removeAttribute('open');
  dialog.dispatchEvent(new DomEvent('close'));
  assert.equal(escEls.apiKeyInput.getAttribute('type'), 'password');
  assert.deepEqual(writes, []);

  // 5. dispose() detaches dialog close listener.
  assert.equal(activeDialogCloseListeners.size, 1);
  modal.dispose();
  assert.equal(activeDialogCloseListeners.size, 0);
  escEls.apiKeyInput.setAttribute('type', 'text');
  dialog.removeAttribute('open');
  dialog.dispatchEvent(new DomEvent('close'));
  await settle();
  assert.equal(escEls.apiKeyInput.getAttribute('type'), 'text');
  assert.deepEqual(writes, []);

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
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') {
        getCount += 1;
        return getCount === 1 ? Promise.resolve({ ok: true, openaiModels: sampleV2Store }) : slowGet.promise;
      }
      return Promise.resolve(null);
    },
  });
  await settle();
  findUiEl<HTMLButtonElement>(winDoc, 'button[data-action="edit-model"]').click();
  const winEditor = getEditorElements(winDoc);
  winEditor.apiKeyToggleBtn.click();
  assert.equal(winEditor.apiKeyInput.getAttribute('type'), 'text');
  const refreshPromise = panelHandle.refresh();
  assert.equal(winEditor.apiKeyInput.getAttribute('type'), 'password');
  assert.equal(winEditor.apiKeyToggleBtn.getAttribute('aria-pressed'), 'false');
  slowGet.resolve({ ok: true, openaiModels: sampleV2Store });
  await refreshPromise;
  panelHandle.dispose();
});

test('window mode requests host permission synchronously with skipSave:true, preserves focus draft, and never flushes on pagehide', async () => {
  const { parseHTML, popupHtml, initPopup } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;
  const winTarget = new EventTarget();

  const { area, writes } = createStorage({
    [STORAGE_KEYS.ENABLED]: false, // Master toggle OFF: 模型 tab must remain editable & testable.
    [STORAGE_KEYS.BATCH_SIZE]: 20,
  });

  const events: string[] = [];
  const testMessages: ExtensionMessage[] = [];
  let permGate = held<boolean>();
  let probeGate = held<Response>();

  await initPopup({
    doc,
    win: winTarget as unknown as Window,
    offlinePacks: createUiOfflineStub(),
    requestHostPermissionFn(originPattern) {
      events.push('perm:' + originPattern);
      return permGate.promise;
    },
    sendMessage(message) {
      events.push('msg:' + message.type);
      if (message.type === 'TEST_OPENAI_CONNECTION') {
        testMessages.push(message);
      }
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

  assert.equal(findUiEl<HTMLInputElement>(doc, '#master-toggle').checked, false);
  const editor = openNewUiEditor(doc);
  assert.equal(editor.baseUrlInput.disabled, false);
  assert.equal(editor.apiKeyInput.disabled, false);
  assert.equal(editor.modelInput.disabled, false);
  assert.equal(editor.testBtn.disabled, false);

  uiEmitInput(DomEvent, editor.baseUrlInput, rawConfig.baseUrl);
  uiEmitInput(DomEvent, editor.apiKeyInput, rawConfig.apiKey);
  uiEmitInput(DomEvent, editor.modelInput, rawConfig.model);

  // Clicking test in window mode calls requestHostPermissionFn synchronously before any sendMessage.
  editor.testBtn.click();
  assert.deepEqual(events, ['perm:https://example.test/*']);
  assert.equal(editor.testBtn.disabled, true);
  assert.equal(editor.testBtn.getAttribute('aria-busy'), 'true');
  assert.equal(editor.baseUrlInput.disabled, true);
  assert.equal(editor.feedback.textContent, '正在测试连接…');

  // Deny permission -> error shown, zero fetch, zero storage writes.
  permGate.resolve(false);
  await settle();
  await settle();
  assert.equal(events.includes('fetch'), false);
  assert.equal(events.includes('msg:TEST_OPENAI_CONNECTION'), false);
  assert.equal(editor.testBtn.disabled, false);
  assert.equal(editor.testBtn.getAttribute('aria-busy'), 'false');
  assert.equal(editor.feedback.textContent, '未授予该模型域名的访问权限，未发起请求');
  assert.equal(editor.feedback.classList.contains('is-error'), true);
  assert.deepEqual(writes, []);

  // Window refocus preserves unsaved draft & feedback.
  winTarget.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(editor.modelInput.value, rawConfig.model);
  assert.equal(editor.feedback.textContent, '未授予该模型域名的访问权限，未发起请求');

  // Grant permission -> sends skipSave:true and succeeds without overwriting storage.
  permGate = held<boolean>();
  probeGate = held<Response>();
  editor.testBtn.click();
  permGate.resolve(true);
  await settle();
  probeGate.resolve(Response.json(successBody()));
  await settle();
  await settle();
  assert.deepEqual(testMessages, [
    {
      type: 'TEST_OPENAI_CONNECTION',
      config: { ...config, reasoning: 'default' },
      requestPermission: false,
      skipSave: true,
    },
  ]);
  assert.equal(editor.feedback.classList.contains('is-success'), true);
  assert.match(editor.feedback.textContent ?? '', /连接成功/u);
  assert.deepEqual(writes, []);

  // pagehide resets API key mask without saving uncommitted draft.
  editor.apiKeyToggleBtn.click();
  assert.equal(editor.apiKeyInput.getAttribute('type'), 'text');
  winTarget.dispatchEvent(new Event('pagehide'));
  assert.equal(editor.apiKeyInput.getAttribute('type'), 'password');
  await settle();
  assert.deepEqual(writes, []);
});

test('modal mode sends requestPermission:true + skipSave:true synchronously, guards NEEDS_GESTURE, sanitizes errors and syncs storage', async () => {
  const { parseHTML, createSettingsModal, EMPTY_OPENAI_MODELS_STORE } = await loadUiModules();
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const rootBox: { current: ParentNode | null } = { current: null };
  const sent: ExtensionMessage[] = [];
  let permCalls = 0;
  let nextTestResponse: ExtensionResponse | null = null;
  let storageListeners: Array<(changes: Record<string, { newValue?: unknown }>, areaName: string) => void> = [];

  const modal = createSettingsModal(createUiOfflineStub(), {
    doc,
    win: {},
    onMountRoot(root) {
      rootBox.current = root;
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
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') return Promise.resolve({ ok: true, openaiModels: EMPTY_OPENAI_MODELS_STORE });
      if (message.type === 'TEST_OPENAI_CONNECTION') return Promise.resolve(nextTestResponse);
      return Promise.resolve(null);
    },
  });

  modal.open();
  await settle();
  assert.ok(rootBox.current);
  const root = rootBox.current;
  sent.length = 0;

  const editor = openNewUiEditor(root);
  editor.testBtn.click();
  assert.deepEqual([...sent], []);
  assert.equal(permCalls, 0);
  assert.equal(editor.baseUrlInput.getAttribute('aria-invalid'), 'true');
  assert.equal(editor.apiKeyInput.getAttribute('aria-invalid'), 'true');
  assert.equal(editor.modelInput.getAttribute('aria-invalid'), 'true');
  assert.equal(editor.feedback.textContent, '请先填写：接口地址、密钥、模型名');

  uiEmitInput(DomEvent, editor.baseUrlInput, config.baseUrl);
  uiEmitInput(DomEvent, editor.apiKeyInput, config.apiKey);
  uiEmitInput(DomEvent, editor.modelInput, config.model);

  nextTestResponse = {
    ok: false,
    error: 'OPENAI_PERMISSION_NEEDS_GESTURE',
    openaiError: {
      code: 'OPENAI_PERMISSION_NEEDS_GESTURE',
      skipSave: true,
      message: '未覆盖已保存模型，请在新打开的独立窗口中重新打开对应配置并点击按钮完成一次性域名授权',
    },
  };
  editor.testBtn.click();
  assert.deepEqual([...sent], [
    {
      type: 'TEST_OPENAI_CONNECTION',
      config: { ...config, reasoning: 'default' },
      requestPermission: true,
      skipSave: true,
    },
  ]);
  assert.equal(permCalls, 0);
  await settle();
  assert.match(editor.feedback.textContent ?? '', /未覆盖已保存模型/u);

  // Unstructured error shows fixed sanitized copy without leaking raw res.error.
  nextTestResponse = { ok: false, error: 'SECRET_STACK_TRACE_LEAK' };
  editor.testBtn.click();
  await settle();
  assert.equal(editor.feedback.textContent, '连接测试失败，请稍后重试');
  assert.doesNotMatch(editor.feedback.textContent ?? '', /SECRET_STACK_TRACE_LEAK/);

  // Cross-window storage.onChanged while editing does NOT wipe the active editor draft.
  assert.equal(storageListeners.length, 1);
  storageListeners[0]({ [STORAGE_KEYS.OPENAI_MODELS]: { newValue: sampleV2Store } }, 'local');
  const liveModelInput = findUiEl<HTMLInputElement>(root, '.editor-card input[name="model-id"]');
  assert.equal(liveModelInput.isConnected, true);
  assert.equal(liveModelInput.value, config.model);
  assert.equal(findUiEl(root, '#models-count-badge').textContent, '1');

  // Once editor is closed, storage.onChanged updates list live and clears on undefined.
  editor.cancelBtn.click();
  assert.equal(root.querySelectorAll('.model-item').length, 1);
  storageListeners[0]({ [STORAGE_KEYS.OPENAI_MODELS]: { newValue: undefined } }, 'local');
  assert.equal(root.querySelectorAll('.model-item').length, 0);
  assert.equal(findUiEl(root, '#models-empty').hidden, false);

  assert.equal(sent.some((m) => m.type === 'SET_OPENAI_MODELS'), false);
  modal.dispose();
  assert.equal(storageListeners.length, 0);
});

test('modal mode stops paste/copy/cut propagation on apiKeyInput without calling preventDefault and unbinds on dispose', async () => {
  const { parseHTML, popupHtml, bindSettingsPanel, EMPTY_OPENAI_MODELS_STORE } = await loadUiModules();
  const parsed = parseHTML(popupHtml);
  const doc = parsed.document as unknown as Document;
  const DomEvent = parsed.Event as unknown as typeof Event;

  const bubbled: string[] = [];
  const shell = findUiEl(doc, '#ext-shell');
  for (const type of ['paste', 'copy', 'cut']) {
    shell.addEventListener(type, () => bubbled.push(type));
  }

  const handle = await bindSettingsPanel(doc, {
    mode: 'modal',
    offlinePacks: null,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_THEME') return Promise.resolve({ ok: true, theme: 'system' });
      if (message.type === 'GET_OPENAI_MODELS') return Promise.resolve({ ok: true, openaiModels: EMPTY_OPENAI_MODELS_STORE });
      return Promise.resolve(null);
    },
  });
  await settle();

  const editor = openNewUiEditor(doc);
  for (const type of ['paste', 'copy', 'cut']) {
    const event = new DomEvent(type, { bubbles: true, cancelable: true });
    editor.apiKeyInput.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false, `${type} must not call preventDefault`);
  }
  assert.deepEqual(bubbled, []);

  // After dispose(), listeners are symmetrically removed so events bubble again.
  handle.dispose();
  const afterDisposePaste = new DomEvent('paste', { bubbles: true, cancelable: true });
  editor.apiKeyInput.dispatchEvent(afterDisposePaste);
  assert.equal(afterDisposePaste.defaultPrevented, false);
  assert.deepEqual(bubbled, ['paste']);
});
