import {readFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {presets} from '../../web/policy.js';
import {
  compareReplays,
  compareSchema,
  countSteps,
  maxInputBytes,
  maxOutputBytes,
  maxSteps,
  policyDocument,
  replayEvidence,
  replaySchema,
} from '../src/evidence.js';
import {toolResult} from '../src/server.js';
import worker from '../src/worker.js';

export const TOOL_REPLY_MAX_BYTES = maxOutputBytes - 1024;
export const DEFAULT_SCENARIO_TIMEOUT_MS = 5_000;
export const SIMULATED_RATE_LIMIT = Object.freeze({limit: 30, periodMs: 60_000});

const SCENARIO_SPECS = Object.freeze([
  {id: 'mcp_smoke_and_example_replay', simulation: 'in_memory_worker', expectedOutcome: 'semantic_ok', combinedSteps: 4, shared: true},
  {id: 'representative_compare', simulation: 'in_memory_worker', expectedOutcome: 'semantic_ok', combinedSteps: 8, shared: true},
  {id: 'max_steps_replay_100', simulation: 'in_memory_worker', expectedOutcome: 'semantic_ok', combinedSteps: 100, shared: true},
  {id: 'max_steps_compare_100', simulation: 'in_memory_worker', expectedOutcome: 'semantic_ok', combinedSteps: 100, shared: true},
  {id: 'max_steps_compare_asymmetric_100', simulation: 'in_memory_worker', expectedOutcome: 'semantic_ok', combinedSteps: 100, shared: true},
  {id: 'over_limit_steps_101', simulation: 'in_memory_worker', expectedOutcome: 'mcp_tool_error', combinedSteps: 101, shared: true},
  {id: 'invalid_schema_and_http_fixtures', simulation: 'in_memory_worker', expectedOutcome: 'mixed_refusals_verified', combinedSteps: 2, shared: true},
  {id: 'input_bytes_exact_1mib', simulation: 'in_memory_worker', expectedOutcome: 'semantic_ok', combinedSteps: 1, shared: false},
  {id: 'input_bytes_over_1mib', simulation: 'in_memory_worker', expectedOutcome: 'http_rejected', combinedSteps: 1, shared: false},
  {id: 'output_cap_tool_reply_budget', simulation: 'in_memory_worker', expectedOutcome: 'mcp_tool_error', combinedSteps: 100, shared: true},
  {id: 'output_cap_worker_envelope_422', simulation: 'in_memory_worker', expectedOutcome: 'http_rejected', combinedSteps: 88, shared: false},
  {id: 'simulated_shared_client_limiter', simulation: 'simulated_rate_limiter', expectedOutcome: 'simulated_limiter_enforced', combinedSteps: 2, shared: false},
]);

export const SCENARIO_IDS = Object.freeze(SCENARIO_SPECS.map(spec => spec.id));

const DEFAULT_EXAMPLE_URL = new URL('../../examples/http400/replay.json', import.meta.url);
const defaultSmokeLoader = () => import('./smoke.mjs');

const ALLOWED_SCENARIOS = new Set(SCENARIO_IDS);
const ALLOWED_SIMULATIONS = new Set(['in_memory_worker', 'simulated_rate_limiter']);
const ALLOWED_OUTCOMES = new Set([
  'semantic_ok',
  'mcp_tool_error',
  'http_rejected',
  'mixed_refusals_verified',
  'simulated_limiter_enforced',
  'unexpected_accept',
  'unexpected_status',
  'transport_contract_error',
  'semantic_mismatch',
  'partial_data_leaked',
  'egress_blocked',
  'timeout',
  'prerequisite_failed',
  'execution_error',
]);
const ALLOWED_REPORT_STATUSES = new Set(['ok', 'failed', 'invalid_args']);
const ALLOWED_FAILURE_CODES = new Set([
  'invalid_args',
  'invalid_config',
  'fixture_error',
  'timeout',
  'egress_blocked',
  'scenario_mismatch',
  'execution_error',
]);
const TOP_LEVEL_EMPTY_FAILURE_CODES = new Set([
  'invalid_args',
  'invalid_config',
  'fixture_error',
  'timeout',
  'execution_error',
]);
const ALLOWED_POST_RPC_METHODS = new Set(['tools/list', 'resources/list', 'resources/read', 'tools/call']);

const LIMITS_KEYS = Object.freeze(['inputBytes', 'toolReplyBytes', 'workerOutputBytes', 'combinedSteps', 'simulatedRateLimitPerMinute']);
const SCENARIO_KEYS = Object.freeze([
  'scenario', 'simulation', 'passed', 'expectedOutcome', 'observedOutcome',
  'httpStatuses', 'requests', 'combinedSteps', 'inputBytes', 'outputBytes', 'elapsedMs', 'cpuMicros',
]);
const REPORT_KEYS = Object.freeze([
  'schema', 'kind', 'mode', 'status', 'failureCode', 'networkEgress', 'timingGate',
  'configuredLimits', 'scenariosPassed', 'scenariosTotal', 'totalRequests',
  'totalInputBytes', 'totalOutputBytes', 'elapsedMs', 'cpuMicros', 'scenarios',
]);

const PRESET_EXPECTED_KINDS = Object.freeze(['observe', 'review', 'page', 'security', 'review']);
const EXPECTED_HTTP400_TUPLES = Object.freeze([
  ['A', 0, 'observe', 'observe', true],
  ['B', 0, 'page', 'page', true],
  ['C', 0, 'review', 'review', true],
  ['D', 0, 'security', 'security', true],
]);
const SMOKE_POSITIVE_TUPLES = Object.freeze([
  [['sanitized-window', 0, 'observe', 'observe', true]],
  [['sanitized-window', 0, 'page', null, null]],
  [['incomplete-window', 0, 'review', null, null]],
  [['sanitized-window', 0, 'security', null, null]],
  [['sanitized-window', 0, 'changed', 'observe', 'page']],
]);
const SMOKE_NEGATIVE_EXACT_MESSAGES = Object.freeze([
  'Input validation error: Invalid arguments for tool replay_evidence: suite.cases.0.steps.0.evidence: Unrecognized key: "credentials"',
  'Input validation error: Invalid arguments for tool replay_evidence: suite.cases.0.steps.0.evidence.cpu: Too big: expected number to be <=100',
]);
const PARTIAL_DATA_MARKERS = Object.freeze([
  '"report"', '"changes"', '"beforeTotals"', '"afterTotals"', '"structuredContent"', '"_meta"', '# Alert Lab replay',
]);
const TOOL_OUTPUT_LIMIT_TEXT =
  'Evidence rejected or report exceeds the hosted output limit. Use the policy schema and a smaller sanitized suite.';
const WORKER_OUTPUT_LIMIT_ERROR = 'Report exceeds 512 KiB. Use a smaller suite.';
const WORKER_INPUT_LIMIT_ERROR = 'Request exceeds 1 MiB.';
const STATELESS_POST_ERROR = 'Use stateless MCP POST requests.';

const encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', {fatal: true});

class OutcomeError extends Error {
  constructor(outcome) {
    super(outcome);
    this.outcome = outcome;
  }
}

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isNonNegativeInt = (value, max = Number.MAX_SAFE_INTEGER) =>
  Number.isInteger(value) && value >= 0 && value <= max;

function hasExactKeys(record, expectedKeys) {
  if (!isPlainObject(record)) return false;
  const keys = Object.keys(record);
  return keys.length === expectedKeys.length && expectedKeys.every(key => Object.hasOwn(record, key));
}

function freezeAllowlistedRecord(record, expectedKeys, label) {
  if (!hasExactKeys(record, expectedKeys)) throw new Error(`Unexpected ${label} field set.`);
  const copy = {};
  for (const key of expectedKeys) copy[key] = record[key];
  return Object.freeze(copy);
}

function defaultConfiguredLimits() {
  return {
    inputBytes: maxInputBytes,
    toolReplyBytes: TOOL_REPLY_MAX_BYTES,
    workerOutputBytes: maxOutputBytes,
    combinedSteps: maxSteps,
    simulatedRateLimitPerMinute: SIMULATED_RATE_LIMIT.limit,
  };
}

function validateConfiguredLimits(limits) {
  const frozen = freezeAllowlistedRecord(limits, LIMITS_KEYS, 'limits');
  if (!isDeepStrictEqual({...frozen}, defaultConfiguredLimits())) {
    throw new Error('Invalid configured limits record.');
  }
  return frozen;
}

export function validateScenarioRecord(record) {
  const frozen = freezeAllowlistedRecord(record, SCENARIO_KEYS, 'scenario');
  if (!ALLOWED_SCENARIOS.has(frozen.scenario)
      || !ALLOWED_SIMULATIONS.has(frozen.simulation)
      || typeof frozen.passed !== 'boolean'
      || !ALLOWED_OUTCOMES.has(frozen.expectedOutcome)
      || !ALLOWED_OUTCOMES.has(frozen.observedOutcome)
      || (frozen.passed !== (frozen.expectedOutcome === frozen.observedOutcome))
      || !Array.isArray(frozen.httpStatuses)
      || frozen.httpStatuses.length > 16
      || !isNonNegativeInt(frozen.requests, 10_000)
      || !isNonNegativeInt(frozen.combinedSteps, 10_000)
      || !isNonNegativeInt(frozen.inputBytes)
      || !isNonNegativeInt(frozen.outputBytes)
      || !isNonNegativeInt(frozen.elapsedMs)
      || !isNonNegativeInt(frozen.cpuMicros)) {
    throw new Error('Invalid scenario record.');
  }
  for (let i = 0; i < frozen.httpStatuses.length; i += 1) {
    const code = frozen.httpStatuses[i];
    if (!Number.isInteger(code) || code < 100 || code > 599 || (i > 0 && code <= frozen.httpStatuses[i - 1])) {
      throw new Error('Invalid scenario HTTP status list.');
    }
  }
  return Object.freeze({...frozen, httpStatuses: Object.freeze([...frozen.httpStatuses])});
}

export function validateOfflineReport(report) {
  const frozen = freezeAllowlistedRecord(report, REPORT_KEYS, 'report');
  const limits = validateConfiguredLimits(frozen.configuredLimits);
  if (frozen.schema !== 1
      || frozen.kind !== 'mcp_m3_offline_validation'
      || frozen.mode !== 'offline_in_memory'
      || !ALLOWED_REPORT_STATUSES.has(frozen.status)
      || !(frozen.failureCode === null ? frozen.status === 'ok' : ALLOWED_FAILURE_CODES.has(frozen.failureCode))
      || (frozen.status === 'invalid_args' && frozen.failureCode !== 'invalid_args')
      || (frozen.status === 'failed' && frozen.failureCode === 'invalid_args')
      || frozen.networkEgress !== 'blocked'
      || frozen.timingGate !== 'advisory_only'
      || !Array.isArray(frozen.scenarios)
      || !isNonNegativeInt(frozen.elapsedMs)
      || !isNonNegativeInt(frozen.cpuMicros)) {
    throw new Error('Invalid offline validation report.');
  }

  const validatedScenarios = Object.freeze(frozen.scenarios.map(validateScenarioRecord));
  if (validatedScenarios.length === 0) {
    if (!TOP_LEVEL_EMPTY_FAILURE_CODES.has(frozen.failureCode)
        || frozen.scenariosPassed !== 0
        || frozen.scenariosTotal !== 0
        || frozen.totalRequests !== 0
        || frozen.totalInputBytes !== 0
        || frozen.totalOutputBytes !== 0) {
      throw new Error('Invalid empty-scenario report.');
    }
  } else {
    if (frozen.status === 'invalid_args' || validatedScenarios.length !== SCENARIO_IDS.length) {
      throw new Error('Unexpected scenario count.');
    }
    let passedCount = 0;
    let requestsSum = 0;
    let inputBytesSum = 0;
    let outputBytesSum = 0;
    for (let i = 0; i < SCENARIO_IDS.length; i += 1) {
      const item = validatedScenarios[i];
      if (item.scenario !== SCENARIO_IDS[i]) throw new Error('Scenario order mismatch.');
      if (item.passed) passedCount += 1;
      requestsSum += item.requests;
      inputBytesSum += item.inputBytes;
      outputBytesSum += item.outputBytes;
    }
    if (frozen.scenariosTotal !== SCENARIO_IDS.length
        || frozen.scenariosPassed !== passedCount
        || frozen.totalRequests !== requestsSum
        || frozen.totalInputBytes !== inputBytesSum
        || frozen.totalOutputBytes !== outputBytesSum
        || (frozen.status === 'ok' && passedCount !== SCENARIO_IDS.length)
        || (frozen.status === 'failed' && passedCount === SCENARIO_IDS.length)) {
      throw new Error('Inconsistent aggregate totals.');
    }
  }

  return Object.freeze({...frozen, configuredLimits: limits, scenarios: validatedScenarios});
}

function buildEmptyReport(status, failureCode, elapsedMs = 0, cpuMicros = 0) {
  return validateOfflineReport({
    schema: 1,
    kind: 'mcp_m3_offline_validation',
    mode: 'offline_in_memory',
    status,
    failureCode,
    networkEgress: 'blocked',
    timingGate: 'advisory_only',
    configuredLimits: defaultConfiguredLimits(),
    scenariosPassed: 0,
    scenariosTotal: 0,
    totalRequests: 0,
    totalInputBytes: 0,
    totalOutputBytes: 0,
    elapsedMs,
    cpuMicros,
    scenarios: [],
  });
}

export function buildInvalidArgsReport() {
  return buildEmptyReport('invalid_args', 'invalid_args');
}

function assertExplicitLimiterKey(key) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('Simulated rate limiter requires an explicit non-empty string key.');
  }
  return key;
}

export function createSimulatedRateLimiter({
  limit = SIMULATED_RATE_LIMIT.limit,
  periodMs = SIMULATED_RATE_LIMIT.periodMs,
  now = () => 0,
} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(periodMs) || periodMs < 1 || typeof now !== 'function') {
    throw new Error('Invalid simulated rate limiter configuration.');
  }
  const buckets = new Map();
  return Object.freeze({
    mode: 'simulated',
    limitValue: limit,
    periodMs,
    async limit(arg) {
      if (!isPlainObject(arg)) {
        throw new Error('Simulated rate limiter requires an options object with an explicit key.');
      }
      const bucketKey = assertExplicitLimiterKey(arg.key);
      const currentMs = now();
      const active = buckets.get(bucketKey);
      if (!active || currentMs - active.windowStartMs >= periodMs) {
        buckets.set(bucketKey, {windowStartMs: currentMs, count: 1});
        return {success: true};
      }
      active.count += 1;
      return {success: active.count <= limit};
    },
    inspectCount(key) {
      const bucketKey = assertExplicitLimiterKey(key);
      const active = buckets.get(bucketKey);
      if (!active || now() - active.windowStartMs >= periodMs) return 0;
      return active.count;
    },
  });
}

function createMetricsCollector() {
  const statuses = new Set();
  let requests = 0;
  let inputBytes = 0;
  let outputBytes = 0;
  return {
    reset() {
      statuses.clear();
      requests = 0;
      inputBytes = 0;
      outputBytes = 0;
    },
    recordAttempt(inBytes) {
      requests += 1;
      inputBytes += inBytes;
    },
    recordStatus(status) {
      if (Number.isInteger(status) && status >= 100 && status <= 599) statuses.add(status);
    },
    recordOutputBytes(outBytes) {
      outputBytes += outBytes;
    },
    snapshot() {
      return {
        httpStatuses: [...statuses].sort((a, b) => a - b),
        requests,
        inputBytes,
        outputBytes,
      };
    },
  };
}

function raceAbort(promise, signal) {
  const abortError = () => (signal.reason instanceof OutcomeError ? signal.reason : new OutcomeError('timeout'));
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, {once: true});
    Promise.resolve(promise).then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

async function withReferencedTimeout(factory, timeoutMs) {
  const controller = new AbortController();
  let settled = false;
  // Keep timer referenced so stalled promises never hang or exit 13 on unsettled top-level await.
  const timer = setTimeout(() => {
    if (!settled) controller.abort(new OutcomeError('timeout'));
  }, timeoutMs);
  try {
    return await raceAbort(Promise.resolve().then(() => factory(controller.signal)), controller.signal);
  } finally {
    settled = true;
    clearTimeout(timer);
    if (!controller.signal.aborted) controller.abort(new OutcomeError('timeout'));
  }
}

async function readBoundedStream(stream, signal, limit) {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const {done, value} = await raceAbort(reader.read(), signal);
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        reader.cancel().catch(() => {});
        throw new OutcomeError('partial_data_leaked');
      }
      chunks.push(value);
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function measureBodyBytes(body) {
  if (body == null) return 0;
  if (typeof body === 'string') return encoder.encode(body).byteLength;
  if (body instanceof Uint8Array || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength;
  return null;
}

function assertLocalMcpUrl(rawUrl, requireMcpPath = false) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new OutcomeError('egress_blocked');
  }
  if (parsed.origin !== 'https://localhost'
      || parsed.username
      || parsed.password
      || (requireMcpPath && (parsed.pathname !== '/mcp' || parsed.search !== ''))) {
    throw new OutcomeError('egress_blocked');
  }
  return parsed;
}

async function invokeBoundedWorker(
  workerImpl,
  env,
  collector,
  signal,
  input,
  init = {},
  knownInputBytes = null,
  requireMcpPath = false
) {
  const rawUrl = input instanceof Request ? input.url : String(input);
  assertLocalMcpUrl(rawUrl, requireMcpPath);

  let measuredIn = knownInputBytes;
  if (measuredIn === null) {
    if (init.body !== undefined) {
      measuredIn = measureBodyBytes(init.body);
    } else if (input instanceof Request) {
      measuredIn = (await raceAbort(input.clone().arrayBuffer(), signal)).byteLength;
    } else {
      measuredIn = 0;
    }
  }
  if (measuredIn === null) throw new OutcomeError('execution_error');

  const req = input instanceof Request && Object.keys(init).length === 0 ? input : new Request(input, init);
  if (!req.headers.has('host')) req.headers.set('host', 'localhost');

  collector.recordAttempt(measuredIn);
  const response = await raceAbort(
    Promise.resolve().then(() => workerImpl.fetch(req, env, {waitUntil() {}})),
    signal
  );
  if (!response || typeof response.status !== 'number') {
    throw new OutcomeError('transport_contract_error');
  }
  collector.recordStatus(response.status);

  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    response.body?.cancel?.().catch(() => {});
    throw new OutcomeError('egress_blocked');
  }

  // Enforce exact Worker maxOutputBytes (512 KiB) so any 524,289+ byte response fails closed.
  const outBytes = await readBoundedStream(response.body, signal, maxOutputBytes);
  collector.recordOutputBytes(outBytes.byteLength);
  return {
    response: new Response(outBytes.byteLength ? outBytes : null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
    outBytes,
  };
}

function parseOutgoingRpc(body) {
  try {
    const text = typeof body === 'string'
      ? body
      : body instanceof Uint8Array || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
        ? utf8Decoder.decode(body)
        : null;
    if (typeof text !== 'string') return null;
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) && parsed.jsonrpc === '2.0' ? parsed : null;
  } catch {
    return null;
  }
}

function parseRpcPayload(contentType, text) {
  const lower = String(contentType ?? '').toLowerCase();
  if (lower.includes('application/json')) return JSON.parse(text);
  if (lower.includes('text/event-stream')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart());
    if (dataLines.length !== 1) throw new OutcomeError('transport_contract_error');
    return JSON.parse(dataLines[0]);
  }
  throw new OutcomeError('transport_contract_error');
}

function hasPartialDataLeak(serialized, forbiddenStrings = []) {
  return PARTIAL_DATA_MARKERS.some(marker => serialized.includes(marker))
    || forbiddenStrings.some(forbidden => Boolean(forbidden) && serialized.includes(forbidden));
}

function classifyHttpRefusal(response, bodyText, {expectedStatus, expectedError = null, rawText = null, forbiddenStrings = []}) {
  const status = response.status;
  if (status >= 200 && status < 300) return 'unexpected_accept';
  if (status !== expectedStatus) return 'unexpected_status';
  if (String(response.headers.get('cache-control') ?? '') !== 'no-store') return 'transport_contract_error';
  if (hasPartialDataLeak(bodyText, forbiddenStrings)) return 'partial_data_leaked';

  if (rawText !== null) {
    if (bodyText === rawText) return 'http_rejected';
    return bodyText.includes(rawText) ? 'partial_data_leaked' : 'semantic_mismatch';
  }
  if (expectedError !== null) {
    if (!String(response.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      return 'transport_contract_error';
    }
    let parsed;
    try { parsed = JSON.parse(bodyText); } catch { return 'semantic_mismatch'; }
    if (!isPlainObject(parsed)) return 'semantic_mismatch';
    if (!hasExactKeys(parsed, ['error'])) return 'partial_data_leaked';
    if (parsed.error !== expectedError) {
      return typeof parsed.error === 'string' && parsed.error.includes(expectedError)
        ? 'partial_data_leaked'
        : 'semantic_mismatch';
    }
    if (bodyText !== JSON.stringify({error: expectedError})) return 'partial_data_leaked';
  }
  return 'http_rejected';
}

function classifyMcpToolRefusal(toolResponse, expectedExactText, forbiddenStrings = []) {
  if (!isPlainObject(toolResponse) || toolResponse.isError !== true) return 'unexpected_accept';
  if (!hasExactKeys(toolResponse, ['content', 'isError'])) return 'partial_data_leaked';
  if (!Array.isArray(toolResponse.content) || toolResponse.content.length !== 1) return 'partial_data_leaked';
  const part = toolResponse.content[0];
  if (!hasExactKeys(part, ['type', 'text']) || part.type !== 'text' || typeof part.text !== 'string') {
    return 'partial_data_leaked';
  }
  if (hasPartialDataLeak(part.text, forbiddenStrings)) return 'partial_data_leaked';
  if (part.text !== expectedExactText) {
    return part.text.includes(expectedExactText) ? 'partial_data_leaked' : 'semantic_mismatch';
  }
  return 'mcp_tool_error';
}

function validateWireRpcSuccessEnvelope(payload, expectedId) {
  if (!hasExactKeys(payload, ['jsonrpc', 'id', 'result'])) {
    return isPlainObject(payload) && Object.hasOwn(payload, 'result') ? 'partial_data_leaked' : 'transport_contract_error';
  }
  if (payload.jsonrpc !== '2.0' || payload.id !== expectedId || !isPlainObject(payload.result)) {
    return 'transport_contract_error';
  }
  if (payload.result.isError === true) {
    if (!hasExactKeys(payload.result, ['content', 'isError'])
        || !Array.isArray(payload.result.content)
        || payload.result.content.length !== 1
        || !hasExactKeys(payload.result.content[0], ['type', 'text'])) {
      return 'partial_data_leaked';
    }
  }
  return null;
}

async function createBoundedMcpSession({workerImpl, env, collector, signal, extraHeaders = {}}) {
  const sessionAbort = new AbortController();
  let activeCollector = collector;
  let activeSignal = signal;
  let postCount = 0;
  let getCount = 0;
  let initialized202 = false;
  let completedGet405 = false;
  let fatalOutcome = null;
  const getTasks = [];

  const failSession = outcome => {
    if (!fatalOutcome) fatalOutcome = outcome;
    if (!sessionAbort.signal.aborted) sessionAbort.abort(new OutcomeError(fatalOutcome));
    return new OutcomeError(fatalOutcome);
  };
  const mapErrorOutcome = error =>
    error instanceof OutcomeError && ALLOWED_OUTCOMES.has(error.outcome) ? error.outcome : 'transport_contract_error';

  const localFetch = (input, init = {}) => {
    const combinedSignal = AbortSignal.any([activeSignal, sessionAbort.signal]);
    if (fatalOutcome) return Promise.reject(new OutcomeError(fatalOutcome));

    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init.headers) {
      for (const [k, v] of new Headers(init.headers).entries()) headers.set(k, v);
    }
    for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);

    const method = String(init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method === 'GET') {
      if (!initialized202 || getCount !== 0 || init.body != null) {
        failSession('transport_contract_error');
        return Promise.resolve(new Response(null, {status: 405}));
      }
      getCount += 1;
      const getTask = (async () => {
        let invoked;
        try {
          invoked = await invokeBoundedWorker(workerImpl, env, activeCollector, combinedSignal, input, {...init, headers}, 0, true);
        } catch (error) {
          failSession(mapErrorOutcome(error));
          return new Response(null, {status: 405});
        }
        const verdict = classifyHttpRefusal(invoked.response, utf8Decoder.decode(invoked.outBytes), {
          expectedStatus: 405,
          expectedError: STATELESS_POST_ERROR,
        });
        if (verdict !== 'http_rejected') {
          failSession(verdict === 'unexpected_accept' ? 'transport_contract_error' : verdict);
          return new Response(null, {status: 405});
        }
        completedGet405 = true;
        return invoked.response;
      })();
      getTasks.push(getTask);
      return getTask;
    }

    if (method !== 'POST') return Promise.reject(failSession('transport_contract_error'));

    const rpc = parseOutgoingRpc(init.body);
    const postIndex = postCount;
    postCount += 1;
    const validOutgoing = Boolean(rpc)
      && rpc.params?.cursor === undefined
      && (postIndex === 0
        ? rpc.method === 'initialize' && rpc.id !== undefined
        : postIndex === 1
          ? rpc.method === 'notifications/initialized' && rpc.id === undefined
          : initialized202 && rpc.id !== undefined && ALLOWED_POST_RPC_METHODS.has(rpc.method));
    if (!validOutgoing) return Promise.reject(failSession('transport_contract_error'));

    return (async () => {
      let invoked;
      try {
        invoked = await invokeBoundedWorker(workerImpl, env, activeCollector, combinedSignal, input, {...init, headers}, null, true);
      } catch (error) {
        throw failSession(mapErrorOutcome(error));
      }
      const {response, outBytes} = invoked;
      if (rpc.method === 'notifications/initialized') {
        if (response.status !== 202) {
          throw failSession(response.status >= 200 && response.status < 300 ? 'transport_contract_error' : 'unexpected_status');
        }
        if (outBytes.byteLength !== 0) throw failSession('transport_contract_error');
        initialized202 = true;
        return response;
      }
      if (response.status !== 200) {
        throw failSession(response.status >= 200 && response.status < 300 ? 'transport_contract_error' : 'unexpected_status');
      }
      let payload;
      try {
        payload = parseRpcPayload(response.headers.get('content-type'), utf8Decoder.decode(outBytes));
      } catch {
        throw failSession('transport_contract_error');
      }
      const envelopeError = validateWireRpcSuccessEnvelope(payload, rpc.id);
      if (envelopeError) throw failSession(envelopeError);
      return response;
    })();
  };

  const client = new Client(
    {name: 'alert-evidence-review-offline-validator', version: '0.1.0'},
    {enforceStrictCapabilities: true, listMaxPages: 1, versionNegotiation: {mode: 'legacy'}}
  );
  const transport = new StreamableHTTPClientTransport(new URL('https://localhost/mcp'), {
    fetch: localFetch,
    requestInit: {redirect: 'manual'},
    reconnectionOptions: {maxReconnectionDelay: 1000, initialReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1, maxRetries: 0},
  });

  const settleGetAndAssert = async () => {
    const combinedSignal = AbortSignal.any([activeSignal, sessionAbort.signal]);
    if (initialized202 && getTasks.length === 0) {
      await raceAbort(new Promise(resolve => setImmediate(resolve)), combinedSignal);
    }
    if (getTasks.length > 0) await raceAbort(Promise.all(getTasks), combinedSignal);
    if (fatalOutcome) throw new OutcomeError(fatalOutcome);
    if (!initialized202 || getCount !== 1 || !completedGet405 || postCount < 2) {
      throw failSession('transport_contract_error');
    }
  };

  const close = async (cleanupBudgetMs = 250) => {
    sessionAbort.abort(new OutcomeError(fatalOutcome ?? 'timeout'));
    await withReferencedTimeout(
      () => Promise.allSettled([...getTasks, client.close(), transport.close()]),
      cleanupBudgetMs
    ).catch(() => {});
  };

  try {
    await raceAbort(client.connect(transport), AbortSignal.any([activeSignal, sessionAbort.signal]));
    await settleGetAndAssert();
  } catch (error) {
    const mapped = fatalOutcome ?? mapErrorOutcome(error);
    await close();
    throw new OutcomeError(mapped);
  }

  return {
    client,
    bindContext(nextCollector, nextSignal) {
      activeCollector = nextCollector;
      activeSignal = nextSignal;
    },
    get fatalOutcome() {
      return fatalOutcome;
    },
    assertHealthy: settleGetAndAssert,
    close,
  };
}

function verifyPositiveToolEnvelope(toolResponse) {
  if (!isPlainObject(toolResponse) || toolResponse.isError === true) return 'unexpected_status';
  if (!hasExactKeys(toolResponse, ['content', 'structuredContent'])) return 'partial_data_leaked';
  if (!Array.isArray(toolResponse.content) || toolResponse.content.length !== 1) return 'partial_data_leaked';
  const part = toolResponse.content[0];
  if (!hasExactKeys(part, ['type', 'text']) || part.type !== 'text' || typeof part.text !== 'string') {
    return 'partial_data_leaked';
  }
  let parsedText;
  try { parsedText = JSON.parse(part.text); } catch { return 'semantic_mismatch'; }
  return isDeepStrictEqual(parsedText, toolResponse.structuredContent) ? null : 'semantic_mismatch';
}

function extractObservedReplayTuples(report) {
  const tuples = [];
  for (const item of report?.cases ?? []) {
    (item?.steps ?? []).forEach((step, idx) => {
      tuples.push([item.id, idx, step?.decision?.kind, step?.expectedKind, step?.passed]);
    });
  }
  return tuples;
}

function extractObservedCompareTuples(changes) {
  return (changes ?? []).map(change => [
    change?.id,
    change?.stepIndex,
    change?.kind,
    change?.kind === 'changed' ? change?.beforeDecision?.kind : change?.before?.decision?.kind ?? null,
    change?.kind === 'changed' ? change?.afterDecision?.kind : change?.after?.decision?.kind ?? null,
  ]);
}

function verifyReplaySemantics(toolResponse, inputSuite, expectedIdentity, expectedTuples) {
  const envelopeErr = verifyPositiveToolEnvelope(toolResponse);
  if (envelopeErr) return envelopeErr;
  const data = toolResponse.structuredContent;
  const expected = replayEvidence({suite: inputSuite});
  if (data?.sourceRevision !== expectedIdentity.sourceRevision
      || data?.policyVersion !== expectedIdentity.policyVersion
      || !isDeepStrictEqual(data, expected)
      || !isDeepStrictEqual(extractObservedReplayTuples(data.report), expectedTuples)) {
    return 'semantic_mismatch';
  }
  return 'semantic_ok';
}

function verifyCompareSemantics(toolResponse, beforeSuite, afterSuite, expectedIdentity, expectedTuples) {
  const envelopeErr = verifyPositiveToolEnvelope(toolResponse);
  if (envelopeErr) return envelopeErr;
  const data = toolResponse.structuredContent;
  const expected = compareReplays({before: beforeSuite, after: afterSuite});
  if (data?.sourceRevision !== expectedIdentity.sourceRevision
      || data?.policyVersion !== expectedIdentity.policyVersion
      || !isDeepStrictEqual(data, expected)
      || !isDeepStrictEqual(extractObservedCompareTuples(data.changes), expectedTuples)) {
    return 'semantic_mismatch';
  }
  return 'semantic_ok';
}

function verifySmokeReceiptSemantics(receipt, expectedIdentity) {
  if (!Array.isArray(receipt?.checks) || receipt.checks.length !== 7) return 'semantic_mismatch';
  for (let i = 0; i < 5; i += 1) {
    const check = receipt.checks[i];
    const verdict = check.input?.suite
      ? verifyReplaySemantics(check.response, check.input.suite, expectedIdentity, SMOKE_POSITIVE_TUPLES[i])
      : verifyCompareSemantics(check.response, check.input.before, check.input.after, expectedIdentity, SMOKE_POSITIVE_TUPLES[i]);
    if (verdict !== 'semantic_ok') return verdict;
  }
  for (let i = 0; i < 2; i += 1) {
    const refusalVerdict = classifyMcpToolRefusal(receipt.checks[5 + i].response, SMOKE_NEGATIVE_EXACT_MESSAGES[i]);
    if (refusalVerdict !== 'mcp_tool_error') return refusalVerdict;
  }
  return 'semantic_ok';
}

function verifyDirectReplayWireResponse(response, outBytes, expectedRpcId, inputSuite, expectedIdentity, expectedTuples) {
  if (response.status !== 200) return 'unexpected_status';
  let payload;
  try {
    payload = parseRpcPayload(response.headers.get('content-type'), utf8Decoder.decode(outBytes));
  } catch {
    return 'transport_contract_error';
  }
  const envelopeErr = validateWireRpcSuccessEnvelope(payload, expectedRpcId);
  if (envelopeErr) return envelopeErr;
  return verifyReplaySemantics(payload.result, inputSuite, expectedIdentity, expectedTuples);
}

function buildCompactSuite(caseCount, stepsPerCase, presetOffset = 0, includeExpectation = true) {
  const tuples = [];
  const cases = Array.from({length: caseCount}, (_, c) => {
    const id = `case-${String(c + 1).padStart(2, '0')}`;
    const steps = Array.from({length: stepsPerCase}, (_, s) => {
      const index = (c + s + presetOffset) % presets.length;
      const kind = PRESET_EXPECTED_KINDS[index];
      tuples.push([id, s, kind, includeExpectation ? kind : null, includeExpectation ? true : null]);
      return includeExpectation
        ? {evidence: structuredClone(presets[index].data), expectedKind: kind}
        : {evidence: structuredClone(presets[index].data)};
    });
    return {id, steps};
  });
  return {suite: {schemaVersion: 1, cases}, tuples};
}

function buildVerboseSuite(caseCount) {
  const noisyEvidence = {
    rate: 55, success: 98.2, latency: 900, cpu: 82, memory: 81,
    rejection: 'unknown', downstream: 'unknown', security: 'suspicious',
    classifier: 'uncertain', consistency: 'conflicting',
    samples: false, logs: false, metrics: true, journeys: true, rechecks: 3,
  };
  return {
    schemaVersion: 1,
    cases: Array.from({length: caseCount}, (_, i) => ({
      id: `v${String(i).padStart(3, '0')}${'-'.repeat(196)}`,
      steps: [{evidence: noisyEvidence, expectedKind: 'observe'}],
    })),
  };
}

const makeDirectRpcBytes = rpcObject => encoder.encode(JSON.stringify(rpcObject));
const postJsonRequest = (body, headers = {}) =>
  new Request('https://localhost/mcp', {
    method: 'POST',
    headers: {host: 'localhost', 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers},
    body,
  });

async function loadFixturesAndSmoke({exampleUrl, smokeLoader, timeoutMs}) {
  return withReferencedTimeout(async signal => {
    let smokeMod;
    try {
      smokeMod = await raceAbort(Promise.resolve().then(() => smokeLoader()), signal);
    } catch (error) {
      throw error instanceof OutcomeError && error.outcome === 'timeout' ? error : new OutcomeError('fixture_error');
    }
    if (typeof smokeMod?.runSmoke !== 'function') throw new OutcomeError('fixture_error');

    let raw;
    try {
      raw = await raceAbort(readFile(exampleUrl, 'utf8'), signal);
    } catch (error) {
      throw error instanceof OutcomeError && error.outcome === 'timeout' ? error : new OutcomeError('fixture_error');
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new OutcomeError('fixture_error'); }
    if (!replaySchema.safeParse({suite: parsed}).success) throw new OutcomeError('fixture_error');
    const actualTuples = extractObservedReplayTuples(replayEvidence({suite: parsed}).report);
    if (!isDeepStrictEqual(actualTuples, EXPECTED_HTTP400_TUPLES)) throw new OutcomeError('fixture_error');
    return {http400Example: parsed, runSmoke: smokeMod.runSmoke};
  }, timeoutMs);
}

function parseValidatorOptions(options) {
  if (!isPlainObject(options)) return null;
  const allowedKeys = new Set(['workerImpl', 'exampleUrl', 'smokeLoader', 'scenarioTimeoutMs']);
  if (Object.keys(options).some(key => !allowedKeys.has(key))) return null;

  const workerImpl = options.workerImpl === undefined ? worker : options.workerImpl;
  if (!workerImpl || typeof workerImpl.fetch !== 'function') return null;

  const exampleUrl = options.exampleUrl === undefined ? DEFAULT_EXAMPLE_URL : options.exampleUrl;
  if (!(exampleUrl instanceof URL || (typeof exampleUrl === 'string' && exampleUrl.length > 0))) return null;

  const smokeLoader = options.smokeLoader === undefined ? defaultSmokeLoader : options.smokeLoader;
  if (typeof smokeLoader !== 'function') return null;

  const scenarioTimeoutMs = options.scenarioTimeoutMs === undefined ? DEFAULT_SCENARIO_TIMEOUT_MS : options.scenarioTimeoutMs;
  if (!Number.isInteger(scenarioTimeoutMs) || scenarioTimeoutMs < 20 || scenarioTimeoutMs > 30_000) return null;

  return {workerImpl, exampleUrl, smokeLoader, scenarioTimeoutMs};
}

function safeTimings(wallStart, cpuStart) {
  let elapsedMs = 0;
  let cpuMicros = 0;
  try { elapsedMs = Math.max(0, Math.round(performance.now() - wallStart)); } catch {}
  try {
    const cpu = process.cpuUsage(cpuStart);
    cpuMicros = Math.max(0, cpu.user + cpu.system);
  } catch {}
  return {elapsedMs, cpuMicros};
}

function finalizeScenarioReport(scenarios, forcedFailureCode = null, totalWallStart = 0, totalCpuStart = undefined) {
  const {elapsedMs, cpuMicros} = safeTimings(totalWallStart, totalCpuStart);
  const scenariosPassed = scenarios.filter(item => item.passed).length;
  const allPassed = forcedFailureCode === null && scenariosPassed === SCENARIO_IDS.length;
  const hasEgress = scenarios.some(item => item.observedOutcome === 'egress_blocked');
  const hasTimeout = scenarios.some(item => item.observedOutcome === 'timeout');
  const failureCode = allPassed
    ? null
    : hasEgress
      ? 'egress_blocked'
      : hasTimeout
        ? 'timeout'
        : forcedFailureCode ?? 'scenario_mismatch';

  const report = validateOfflineReport({
    schema: 1,
    kind: 'mcp_m3_offline_validation',
    mode: 'offline_in_memory',
    status: allPassed ? 'ok' : 'failed',
    failureCode,
    networkEgress: 'blocked',
    timingGate: 'advisory_only',
    configuredLimits: defaultConfiguredLimits(),
    scenariosPassed,
    scenariosTotal: SCENARIO_IDS.length,
    totalRequests: scenarios.reduce((sum, item) => sum + item.requests, 0),
    totalInputBytes: scenarios.reduce((sum, item) => sum + item.inputBytes, 0),
    totalOutputBytes: scenarios.reduce((sum, item) => sum + item.outputBytes, 0),
    elapsedMs,
    cpuMicros,
    scenarios,
  });
  return Object.freeze({report, exitCode: allPassed ? 0 : 1});
}

export async function runOfflineValidation(options = {}) {
  const totalWallStart = performance.now();
  let totalCpuStart;
  try { totalCpuStart = process.cpuUsage(); } catch {}

  const collector = createMetricsCollector();
  const scenarios = [];
  let activeSpec = null;

  try {
    const parsedOptions = parseValidatorOptions(options);
    if (!parsedOptions) {
      const {elapsedMs, cpuMicros} = safeTimings(totalWallStart, totalCpuStart);
      return Object.freeze({report: buildEmptyReport('failed', 'invalid_config', elapsedMs, cpuMicros), exitCode: 1});
    }

    const {workerImpl, exampleUrl, smokeLoader, scenarioTimeoutMs} = parsedOptions;
    let http400Example;
    let runSmoke;
    try {
      ({http400Example, runSmoke} = await loadFixturesAndSmoke({exampleUrl, smokeLoader, timeoutMs: scenarioTimeoutMs}));
    } catch (error) {
      const code = error instanceof OutcomeError && error.outcome === 'timeout' ? 'timeout' : 'fixture_error';
      const {elapsedMs, cpuMicros} = safeTimings(totalWallStart, totalCpuStart);
      return Object.freeze({report: buildEmptyReport('failed', code, elapsedMs, cpuMicros), exitCode: 1});
    }

    const policyMeta = policyDocument();
    const expectedIdentity = {sourceRevision: policyMeta.sourceRevision, policyVersion: policyMeta.policyVersion};
    const baseEnv = {ALLOWED_HOSTS: 'localhost', RATE_LIMITER: {limit: async () => ({success: true})}};

    let sharedSession = null;
    let sharedHandshakeFailures = 0;
    let sharedTransportBlocked = false;
    let globalHalted = false;

    const closeSharedSession = async () => {
      if (!sharedSession) return;
      const current = sharedSession;
      sharedSession = null;
      await current.close(Math.min(250, scenarioTimeoutMs));
    };

    const acquireSharedClient = async signal => {
      if (sharedTransportBlocked || globalHalted) throw new OutcomeError('prerequisite_failed');
      if (sharedSession) {
        sharedSession.bindContext(collector, signal);
        return sharedSession;
      }
      try {
        sharedSession = await createBoundedMcpSession({workerImpl, env: baseEnv, collector, signal});
        return sharedSession;
      } catch (error) {
        sharedHandshakeFailures += 1;
        const code = error instanceof OutcomeError ? error.outcome : 'transport_contract_error';
        if (code === 'timeout' || code === 'egress_blocked') {
          sharedTransportBlocked = true;
          globalHalted = true;
        } else if (sharedHandshakeFailures >= 2) {
          sharedTransportBlocked = true;
        }
        throw error;
      }
    };

    const callSharedTool = async (signal, name, args) => {
      const session = await acquireSharedClient(signal);
      try {
        const res = await raceAbort(session.client.callTool({name, arguments: args}), signal);
        await session.assertHealthy();
        return res;
      } catch (error) {
        const fatal = session.fatalOutcome;
        await closeSharedSession();
        const code = fatal ?? (error instanceof OutcomeError ? error.outcome : 'transport_contract_error');
        if (code === 'timeout' || code === 'egress_blocked') {
          sharedTransportBlocked = true;
          globalHalted = true;
        }
        throw new OutcomeError(code);
      }
    };

    const runSpec = async (index, run) => {
      const spec = SCENARIO_SPECS[index];
      activeSpec = spec;
      collector.reset();
      const wallStart = performance.now();
      let cpuStart;
      try { cpuStart = process.cpuUsage(); } catch {}

      let observedOutcome = 'execution_error';
      if (globalHalted || (spec.shared && sharedTransportBlocked)) {
        observedOutcome = 'prerequisite_failed';
      } else {
        try {
          observedOutcome = await withReferencedTimeout(signal => run(signal), scenarioTimeoutMs);
        } catch (error) {
          observedOutcome = error instanceof OutcomeError && ALLOWED_OUTCOMES.has(error.outcome)
            ? error.outcome
            : 'execution_error';
          if (observedOutcome === 'timeout' || observedOutcome === 'egress_blocked') {
            globalHalted = true;
            sharedTransportBlocked = true;
            await closeSharedSession();
          }
        }
      }

      const {elapsedMs, cpuMicros} = safeTimings(wallStart, cpuStart);
      const metrics = collector.snapshot();
      scenarios.push(validateScenarioRecord({
        scenario: spec.id,
        simulation: spec.simulation,
        passed: observedOutcome === spec.expectedOutcome,
        expectedOutcome: spec.expectedOutcome,
        observedOutcome,
        httpStatuses: metrics.httpStatuses,
        requests: metrics.requests,
        combinedSteps: spec.combinedSteps,
        inputBytes: metrics.inputBytes,
        outputBytes: metrics.outputBytes,
        elapsedMs,
        cpuMicros,
      }));
      activeSpec = null;
    };

    const afterExample = structuredClone(http400Example);
    afterExample.cases[0].steps[0].evidence.rate = 1.5;
    afterExample.cases[0].steps[0].expectedKind = 'resolved';
    afterExample.cases[2].steps[0].evidence.journeys = true;
    afterExample.cases[2].steps[0].expectedKind = 'observe';
    afterExample.cases[3].steps[0].evidence.security = 'confirmed';
    afterExample.cases[3].steps[0].expectedKind = 'page';

    const compact100 = buildCompactSuite(10, 10, 0, true);
    const compareBefore50 = buildCompactSuite(10, 5, 0, true);
    const compareAfter50 = buildCompactSuite(10, 5, 1, true);
    const asymmetric99 = buildCompactSuite(99, 1, 0, true);
    const asymmetric1 = buildCompactSuite(1, 1, 1, true);
    const oneStep = buildCompactSuite(1, 1, 0, true);
    const verbose100 = buildVerboseSuite(100);
    const verbose88 = buildVerboseSuite(88);

    try {
      await runSpec(0, async signal => {
        const session = await acquireSharedClient(signal);
        const scratchReceipt = {checks: []};
        try {
          await raceAbort(runSmoke(session.client, scratchReceipt, expectedIdentity), signal);
          await session.assertHealthy();
        } catch (error) {
          const fatal = session.fatalOutcome;
          if (fatal) {
            await closeSharedSession();
            if (fatal === 'timeout' || fatal === 'egress_blocked') {
              sharedTransportBlocked = true;
              globalHalted = true;
            }
            return fatal;
          }
          if (error instanceof OutcomeError) throw error;
          return 'semantic_mismatch';
        }
        const smokeVerdict = verifySmokeReceiptSemantics(scratchReceipt, expectedIdentity);
        if (smokeVerdict !== 'semantic_ok') return smokeVerdict;

        const exampleReply = await callSharedTool(signal, 'replay_evidence', {suite: http400Example});
        const replayVerdict = verifyReplaySemantics(exampleReply, http400Example, expectedIdentity, EXPECTED_HTTP400_TUPLES);
        if (replayVerdict !== 'semantic_ok') return replayVerdict;
        return collector.snapshot().requests === 14 ? 'semantic_ok' : 'transport_contract_error';
      });

      await runSpec(1, async signal => {
        const result = await callSharedTool(signal, 'compare_replays', {before: http400Example, after: afterExample});
        return verifyCompareSemantics(result, http400Example, afterExample, expectedIdentity, [
          ['A', 0, 'changed', 'observe', 'resolved'],
          ['C', 0, 'changed', 'review', 'observe'],
          ['D', 0, 'changed', 'security', 'page'],
        ]);
      });

      await runSpec(2, async signal => {
        if (countSteps(compact100.suite) !== maxSteps || !replaySchema.safeParse({suite: compact100.suite}).success) {
          return 'semantic_mismatch';
        }
        const result = await callSharedTool(signal, 'replay_evidence', {suite: compact100.suite});
        return verifyReplaySemantics(result, compact100.suite, expectedIdentity, compact100.tuples);
      });

      await runSpec(3, async signal => {
        if (countSteps(compareBefore50.suite) + countSteps(compareAfter50.suite) !== maxSteps
            || !compareSchema.safeParse({before: compareBefore50.suite, after: compareAfter50.suite}).success) {
          return 'semantic_mismatch';
        }
        const expected50Tuples = compareBefore50.tuples.map((beforeTuple, idx) => [
          beforeTuple[0],
          beforeTuple[1],
          'changed',
          beforeTuple[2],
          compareAfter50.tuples[idx][2],
        ]);
        const result = await callSharedTool(signal, 'compare_replays', {
          before: compareBefore50.suite,
          after: compareAfter50.suite,
        });
        return verifyCompareSemantics(result, compareBefore50.suite, compareAfter50.suite, expectedIdentity, expected50Tuples);
      });

      await runSpec(4, async signal => {
        if (countSteps(asymmetric99.suite) + countSteps(asymmetric1.suite) !== maxSteps
            || !compareSchema.safeParse({before: asymmetric99.suite, after: asymmetric1.suite}).success) {
          return 'semantic_mismatch';
        }
        const expectedAsymTuples = [
          ['case-01', 0, 'changed', 'observe', 'review'],
          ...asymmetric99.tuples.slice(1).map(tuple => [tuple[0], 0, 'removed', tuple[2], null]),
        ];
        const result = await callSharedTool(signal, 'compare_replays', {
          before: asymmetric99.suite,
          after: asymmetric1.suite,
        });
        return verifyCompareSemantics(result, asymmetric99.suite, asymmetric1.suite, expectedIdentity, expectedAsymTuples);
      });

      await runSpec(5, async signal => {
        const replay101 = structuredClone(compact100.suite);
        replay101.cases[9].steps.push({evidence: structuredClone(presets[0].data), expectedKind: 'observe'});
        const compareBefore51 = structuredClone(compareBefore50.suite);
        compareBefore51.cases[9].steps.push({evidence: structuredClone(presets[0].data), expectedKind: 'observe'});
        if (countSteps(replay101) !== maxSteps + 1
            || countSteps(compareBefore51) + countSteps(compareAfter50.suite) !== maxSteps + 1
            || replaySchema.safeParse({suite: replay101}).success
            || compareSchema.safeParse({before: compareBefore51, after: compareAfter50.suite}).success) {
          return 'unexpected_accept';
        }
        const replayRes = await callSharedTool(signal, 'replay_evidence', {suite: replay101});
        const replayCheck = classifyMcpToolRefusal(
          replayRes,
          'Input validation error: Invalid arguments for tool replay_evidence: suite: Hosted calls support at most 100 combined steps.',
          ['case-01', 'case-10']
        );
        if (replayCheck !== 'mcp_tool_error') return replayCheck;

        const compareRes = await callSharedTool(signal, 'compare_replays', {
          before: compareBefore51,
          after: compareAfter50.suite,
        });
        return classifyMcpToolRefusal(
          compareRes,
          'Input validation error: Invalid arguments for tool compare_replays: Hosted calls support at most 100 combined steps.',
          ['case-01', 'case-10']
        );
      });

      await runSpec(6, async signal => {
        const sentinel = 'SENTINEL_OFFLINE_DO_NOT_ECHO';
        const withSecretKey = structuredClone(oneStep.suite);
        withSecretKey.cases[0].steps[0].evidence.apiKey = sentinel;
        const badRange = structuredClone(oneStep.suite);
        badRange.cases[0].steps[0].evidence.latency = 10_001;
        const duplicateIds = buildCompactSuite(2, 1, 0, true).suite;
        duplicateIds.cases[1].id = duplicateIds.cases[0].id;
        const unsafeUrlId = structuredClone(oneStep.suite);
        unsafeUrlId.cases[0].id = `https://example.invalid/${sentinel}`;

        for (const [invalidSuite, exactErrorText] of [
          [withSecretKey, 'Input validation error: Invalid arguments for tool replay_evidence: suite.cases.0.steps.0.evidence: Unrecognized key: "apiKey"'],
          [badRange, 'Input validation error: Invalid arguments for tool replay_evidence: suite.cases.0.steps.0.evidence.latency: Too big: expected number to be <=10000'],
          [duplicateIds, 'Input validation error: Invalid arguments for tool replay_evidence: suite: Case IDs must be unique.'],
          [unsafeUrlId, 'Input validation error: Invalid arguments for tool replay_evidence: suite.cases.0.id: Invalid string: must match pattern /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,199}$/'],
        ]) {
          if (replaySchema.safeParse({suite: invalidSuite}).success) return 'unexpected_accept';
          const toolRes = await callSharedTool(signal, 'replay_evidence', {suite: invalidSuite});
          const verdict = classifyMcpToolRefusal(toolRes, exactErrorText, [sentinel, 'case-01']);
          if (verdict !== 'mcp_tool_error') return verdict;
        }

        for (const [req, reqEnv, expectedStatus, expectedError] of [
          [postJsonRequest('{}'), {...baseEnv, ALLOWED_HOSTS: 'other.invalid'}, 403, 'Host not allowed.'],
          [postJsonRequest('{}', {origin: 'https://evil.invalid'}), baseEnv, 403, 'Origin not allowed.'],
          [new Request('https://localhost/mcp', {method: 'PUT', headers: {host: 'localhost'}}), baseEnv, 405, STATELESS_POST_ERROR],
          [postJsonRequest('{}', {'content-encoding': 'gzip'}), baseEnv, 415, 'Compressed bodies are unsupported.'],
          [new Request('https://localhost/mcp', {method: 'POST', headers: {host: 'localhost', 'content-type': 'text/plain'}, body: sentinel}), baseEnv, 415, 'JSON content type required.'],
          [postJsonRequest(`{"malformed":"${sentinel}`), baseEnv, 400, 'Malformed JSON.'],
          [postJsonRequest('[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]'), baseEnv, 400, 'JSON-RPC batches are unsupported.'],
          [postJsonRequest('{}'), {ALLOWED_HOSTS: 'localhost'}, 503, 'Rate limiter unavailable.'],
        ]) {
          const {response, outBytes} = await invokeBoundedWorker(workerImpl, reqEnv, collector, signal, req);
          const verdict = classifyHttpRefusal(response, utf8Decoder.decode(outBytes), {
            expectedStatus,
            expectedError,
            forbiddenStrings: [sentinel],
          });
          if (verdict !== 'http_rejected') return verdict;
        }
        return 'mixed_refusals_verified';
      });

      await runSpec(7, async signal => {
        const multibyteId = '€'.repeat(100_000);
        const prefix = JSON.stringify({
          jsonrpc: '2.0',
          id: multibyteId,
          method: 'tools/call',
          params: {name: 'replay_evidence', arguments: {suite: oneStep.suite}},
        });
        const exactText = prefix + ' '.repeat(maxInputBytes - encoder.encode(prefix).byteLength);
        const exactBytes = encoder.encode(exactText);
        if (exactBytes.byteLength !== maxInputBytes || exactText.length >= maxInputBytes) return 'semantic_mismatch';

        const {response, outBytes} = await invokeBoundedWorker(
          workerImpl, baseEnv, collector, signal, postJsonRequest(exactBytes), {}, exactBytes.byteLength
        );
        return verifyDirectReplayWireResponse(response, outBytes, multibyteId, oneStep.suite, expectedIdentity, oneStep.tuples);
      });

      await runSpec(8, async signal => {
        const baseObj = {
          jsonrpc: '2.0',
          id: '',
          method: 'tools/call',
          params: {name: 'replay_evidence', arguments: {suite: oneStep.suite}},
        };
        const needed = maxInputBytes + 1 - encoder.encode(JSON.stringify(baseObj)).byteLength;
        const euros = Math.floor(needed / 3);
        baseObj.id = '€'.repeat(euros) + 'a'.repeat(needed - euros * 3);
        const overText = JSON.stringify(baseObj);
        const overBytes = encoder.encode(overText);
        if (overBytes.byteLength !== maxInputBytes + 1 || overText.length >= maxInputBytes) return 'semantic_mismatch';

        let pullCount = 0;
        let cancelAtPull = -1;
        const midpoint = 524_288;
        const chunks = [overBytes.subarray(0, midpoint), overBytes.subarray(midpoint), encoder.encode(' '.repeat(64))];
        const stream = new ReadableStream({
          pull(controller) {
            const nextChunk = chunks[pullCount];
            pullCount += 1;
            if (nextChunk) controller.enqueue(nextChunk);
            else controller.close();
          },
          cancel() {
            cancelAtPull = pullCount;
          },
        }, {highWaterMark: 0});

        const streamReq = new Request('https://localhost/mcp', {
          method: 'POST',
          headers: {host: 'localhost', 'content-type': 'application/json', accept: 'application/json, text/event-stream'},
          body: stream,
          duplex: 'half',
        });
        const streamed = await invokeBoundedWorker(workerImpl, baseEnv, collector, signal, streamReq, {}, overBytes.byteLength);
        const streamVerdict = classifyHttpRefusal(streamed.response, utf8Decoder.decode(streamed.outBytes), {
          expectedStatus: 413,
          expectedError: WORKER_INPUT_LIMIT_ERROR,
          forbiddenStrings: ['case-01'],
        });
        if (streamVerdict !== 'http_rejected') return streamVerdict;
        if (pullCount !== 2 || cancelAtPull !== 2) return 'semantic_mismatch';

        const header = await invokeBoundedWorker(
          workerImpl, baseEnv, collector, signal, postJsonRequest('{}', {'content-length': String(maxInputBytes + 1)}), {}, 2
        );
        return classifyHttpRefusal(header.response, utf8Decoder.decode(header.outBytes), {
          expectedStatus: 413,
          expectedError: WORKER_INPUT_LIMIT_ERROR,
        });
      });

      await runSpec(9, async signal => {
        if (countSteps(verbose100) !== maxSteps || !replaySchema.safeParse({suite: verbose100}).success) {
          return 'semantic_mismatch';
        }
        const rawData = replayEvidence({suite: verbose100});
        const rawReplyBytes = encoder.encode(
          JSON.stringify({content: [{type: 'text', text: JSON.stringify(rawData)}], structuredContent: rawData})
        ).byteLength;
        if (rawReplyBytes <= TOOL_REPLY_MAX_BYTES) return 'semantic_mismatch';

        const directCheck = classifyMcpToolRefusal(toolResult(replayEvidence, {suite: verbose100}), TOOL_OUTPUT_LIMIT_TEXT, ['v000---']);
        if (directCheck !== 'mcp_tool_error') return directCheck;

        const mcpRes = await callSharedTool(signal, 'replay_evidence', {suite: verbose100});
        return classifyMcpToolRefusal(mcpRes, TOOL_OUTPUT_LIMIT_TEXT, ['v000---']);
      });

      await runSpec(10, async signal => {
        const directTool = toolResult(replayEvidence, {suite: verbose88});
        if (directTool.isError || encoder.encode(JSON.stringify(directTool)).byteLength > TOOL_REPLY_MAX_BYTES) {
          return 'semantic_mismatch';
        }
        const envelopeRpcBytes = makeDirectRpcBytes({
          jsonrpc: '2.0',
          id: `rpc-${'0'.repeat(3000)}`,
          method: 'tools/call',
          params: {name: 'replay_evidence', arguments: {suite: verbose88}},
        });
        const {response, outBytes} = await invokeBoundedWorker(
          workerImpl, baseEnv, collector, signal, postJsonRequest(envelopeRpcBytes), {}, envelopeRpcBytes.byteLength
        );
        return classifyHttpRefusal(response, utf8Decoder.decode(outBytes), {
          expectedStatus: 422,
          expectedError: WORKER_OUTPUT_LIMIT_ERROR,
          forbiddenStrings: ['v000---', 'rpc-0000'],
        });
      });

      await runSpec(11, async signal => {
        let nowMs = 1_000_000;
        const limiter = createSimulatedRateLimiter({
          limit: SIMULATED_RATE_LIMIT.limit,
          periodMs: SIMULATED_RATE_LIMIT.periodMs,
          now: () => nowMs,
        });
        if (limiter.mode !== 'simulated') return 'semantic_mismatch';
        const limiterEnv = {ALLOWED_HOSTS: 'localhost', RATE_LIMITER: limiter};
        const sharedKey = '203.0.113.10';
        const otherKey = '203.0.113.77';

        for (let runIndex = 0; runIndex < 2; runIndex += 1) {
          const session = await createBoundedMcpSession({
            workerImpl, env: limiterEnv, collector, signal, extraHeaders: {'cf-connecting-ip': sharedKey},
          });
          try {
            const receipt = {checks: []};
            try {
              await raceAbort(runSmoke(session.client, receipt, expectedIdentity), signal);
              await session.assertHealthy();
            } catch (error) {
              if (session.fatalOutcome) return session.fatalOutcome;
              if (error instanceof OutcomeError) throw error;
              return 'semantic_mismatch';
            }
            const smokeVerdict = verifySmokeReceiptSemantics(receipt, expectedIdentity);
            if (smokeVerdict !== 'semantic_ok') return smokeVerdict;
          } finally {
            await session.close(Math.min(250, scenarioTimeoutMs));
          }
        }
        if (limiter.inspectCount(sharedKey) !== 26) return 'semantic_mismatch';

        const singleCallBytes = makeDirectRpcBytes({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {name: 'replay_evidence', arguments: {suite: oneStep.suite}},
        });
        const sendReplay = headers => invokeBoundedWorker(
          workerImpl, limiterEnv, collector, signal, postJsonRequest(singleCallBytes, headers), {}, singleCallBytes.byteLength
        );

        for (let n = 27; n <= 30; n += 1) {
          const okCall = await sendReplay({'cf-connecting-ip': sharedKey});
          const verdict = verifyDirectReplayWireResponse(
            okCall.response, okCall.outBytes, 1, oneStep.suite, expectedIdentity, oneStep.tuples
          );
          if (verdict !== 'semantic_ok') return verdict;
        }

        const throttled = await sendReplay({'cf-connecting-ip': sharedKey});
        const throttledVerdict = classifyHttpRefusal(throttled.response, utf8Decoder.decode(throttled.outBytes), {
          expectedStatus: 429,
          rawText: 'Request limit exceeded.',
          forbiddenStrings: [sharedKey, 'case-01'],
        });
        if (throttledVerdict !== 'http_rejected') return throttledVerdict;
        if (throttled.response.headers.get('retry-after') !== '60') return 'semantic_mismatch';

        const independent = await sendReplay({'cf-connecting-ip': otherKey});
        const independentVerdict = verifyDirectReplayWireResponse(
          independent.response, independent.outBytes, 1, oneStep.suite, expectedIdentity, oneStep.tuples
        );
        if (independentVerdict !== 'semantic_ok') return independentVerdict;
        if (limiter.inspectCount(otherKey) !== 1) return 'semantic_mismatch';

        const unidentified = await sendReplay({});
        const unidentifiedVerdict = verifyDirectReplayWireResponse(
          unidentified.response, unidentified.outBytes, 1, oneStep.suite, expectedIdentity, oneStep.tuples
        );
        if (unidentifiedVerdict !== 'semantic_ok') return unidentifiedVerdict;
        if (limiter.inspectCount('unidentified') !== 1) return 'semantic_mismatch';

        nowMs += 59_999;
        const stillThrottled = await sendReplay({'cf-connecting-ip': sharedKey});
        const stillVerdict = classifyHttpRefusal(stillThrottled.response, utf8Decoder.decode(stillThrottled.outBytes), {
          expectedStatus: 429, rawText: 'Request limit exceeded.', forbiddenStrings: [sharedKey, 'case-01'],
        });
        if (stillVerdict !== 'http_rejected') return stillVerdict;

        nowMs += 1;
        const recovered = await sendReplay({'cf-connecting-ip': sharedKey});
        const recoveredVerdict = verifyDirectReplayWireResponse(
          recovered.response, recovered.outBytes, 1, oneStep.suite, expectedIdentity, oneStep.tuples
        );
        if (recoveredVerdict !== 'semantic_ok') return recoveredVerdict;
        if (limiter.inspectCount(sharedKey) !== 1) return 'semantic_mismatch';
        return 'simulated_limiter_enforced';
      });
    } finally {
      await closeSharedSession();
    }

    return finalizeScenarioReport(scenarios, null, totalWallStart, totalCpuStart);
  } catch (error) {
    const code = error instanceof OutcomeError && ALLOWED_FAILURE_CODES.has(error.outcome)
      ? error.outcome
      : 'execution_error';
    const pendingSnap = collector.snapshot();
    if (scenarios.length > 0 || activeSpec !== null || pendingSnap.requests > 0) {
      if (activeSpec !== null && scenarios.length < SCENARIO_SPECS.length) {
        scenarios.push(validateScenarioRecord({
          scenario: activeSpec.id,
          simulation: activeSpec.simulation,
          passed: false,
          expectedOutcome: activeSpec.expectedOutcome,
          observedOutcome: 'execution_error',
          httpStatuses: pendingSnap.httpStatuses,
          requests: pendingSnap.requests,
          combinedSteps: activeSpec.combinedSteps,
          inputBytes: pendingSnap.inputBytes,
          outputBytes: pendingSnap.outputBytes,
          elapsedMs: 0,
          cpuMicros: 0,
        }));
        activeSpec = null;
      }
      while (scenarios.length < SCENARIO_SPECS.length) {
        const restSpec = SCENARIO_SPECS[scenarios.length];
        scenarios.push(validateScenarioRecord({
          scenario: restSpec.id,
          simulation: restSpec.simulation,
          passed: false,
          expectedOutcome: restSpec.expectedOutcome,
          observedOutcome: 'prerequisite_failed',
          httpStatuses: [],
          requests: 0,
          combinedSteps: restSpec.combinedSteps,
          inputBytes: 0,
          outputBytes: 0,
          elapsedMs: 0,
          cpuMicros: 0,
        }));
      }
      return finalizeScenarioReport(scenarios, code, totalWallStart, totalCpuStart);
    }
    const {elapsedMs, cpuMicros} = safeTimings(totalWallStart, totalCpuStart);
    return Object.freeze({report: buildEmptyReport('failed', code, elapsedMs, cpuMicros), exitCode: 1});
  }
}

function flushStdoutAndExit(record, exitCode) {
  process.exitCode = exitCode;
  process.stdout.write(`${JSON.stringify(record)}\n`, () => {
    process.exit(exitCode);
  });
}

async function main() {
  const noop = () => {};
  console.log = noop;
  console.info = noop;
  console.debug = noop;
  console.warn = noop;
  console.error = noop;

  globalThis.fetch = async () => {
    throw new OutcomeError('egress_blocked');
  };

  try {
    if (process.argv.length > 2) {
      flushStdoutAndExit(buildInvalidArgsReport(), 2);
      return;
    }
    const {report, exitCode} = await runOfflineValidation();
    flushStdoutAndExit(report, exitCode);
  } catch {
    flushStdoutAndExit(buildEmptyReport('failed', 'execution_error'), 1);
  }
}

if (import.meta.main) await main();
