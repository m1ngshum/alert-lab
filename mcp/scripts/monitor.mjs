import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {runSmoke} from './smoke.mjs';

export const TARGET_NAMES = Object.freeze(['local', 'staging', 'production']);
export const DEFAULTS = Object.freeze({
  port: 8788,
  maxLatencyMs: 5000,
  timeoutMs: 10000,
  failureThreshold: 2,
  sinkTimeoutMs: 2000,
  checksExpected: 7,
});

const ENDPOINTS = Object.freeze({
  local: 'http://127.0.0.1:8788/mcp',
  staging: 'https://alert-evidence-staging.m1ngshum.com/mcp',
  production: 'https://alert-evidence.m1ngshum.com/mcp',
});

const ALLOWED_TARGETS = new Set(TARGET_NAMES);
const ALLOWED_STATUSES = new Set(['ok', 'failed', 'disabled']);
const ALLOWED_FAILURE_CODES = new Set([
  'disabled',
  'invalid_config',
  'timeout',
  'latency_exceeded',
  'redirect_blocked',
  'rate_limited',
  'http_error',
  'identity_mismatch',
  'contract_mismatch',
  'transport_error',
]);
const ALLOWED_STAGES = new Set([
  'config',
  'initialize',
  'discover_tools',
  'discover_resources',
  'read_policy',
  'call_tool',
  'complete',
]);
const ALLOWED_ALERT_STATUSES = new Set([
  'not_needed',
  'disabled',
  'suppressed',
  'delivered',
  'failed',
]);
const ALLOWED_SEVERITIES = new Set(['high', 'critical']);
const IMMEDIATE_ALERT_CODES = new Set([
  'identity_mismatch',
  'contract_mismatch',
  'redirect_blocked',
]);
export const REHEARSAL_SCENARIOS = Object.freeze([
  'timeout',
  'http_error',
  'rate_limited',
  'identity_mismatch',
  'sink_failure',
]);
const ALLOWED_REHEARSAL_SCENARIOS = new Set(REHEARSAL_SCENARIOS);

const STATUS_KEYS = Object.freeze([
  'schema',
  'kind',
  'target',
  'status',
  'failureCode',
  'stage',
  'httpStatus',
  'httpRequests',
  'checksPassed',
  'checksExpected',
  'identityVerified',
  'consecutiveFailures',
  'failureThreshold',
  'elapsedMs',
  'maxLatencyMs',
  'timeoutMs',
  'alertStatus',
]);

const ALERT_KEYS = Object.freeze([
  'schema',
  'kind',
  'service',
  'target',
  'severity',
  'failureCode',
  'stage',
  'httpStatus',
  'httpRequests',
  'checksPassed',
  'checksExpected',
  'consecutiveFailures',
  'failureThreshold',
  'elapsedMs',
  'maxLatencyMs',
  'timeoutMs',
]);

function isNonNegativeInt(value, max = Number.MAX_SAFE_INTEGER) {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

function isValidHttpStatus(value) {
  return value === null || (Number.isInteger(value) && value >= 100 && value <= 599);
}

function assertExactKeys(record, expectedKeys, label) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error(`Invalid ${label} record.`);
  }
  const actualKeys = Object.keys(record);
  if (actualKeys.length !== expectedKeys.length || expectedKeys.some(key => !Object.hasOwn(record, key))) {
    throw new Error(`Unexpected ${label} field set.`);
  }
}

export function validateStatusRecord(record) {
  assertExactKeys(record, STATUS_KEYS, 'status');
  if (record.schema !== 1 || record.kind !== 'mcp_synthetic_status') {
    throw new Error('Invalid status header.');
  }
  if (!(record.target === null || ALLOWED_TARGETS.has(record.target))) {
    throw new Error('Invalid status target.');
  }
  if (!ALLOWED_STATUSES.has(record.status)) {
    throw new Error('Invalid status value.');
  }
  if (!(record.failureCode === null ? record.status === 'ok' : ALLOWED_FAILURE_CODES.has(record.failureCode))) {
    throw new Error('Invalid status failureCode.');
  }
  if (!ALLOWED_STAGES.has(record.stage)) {
    throw new Error('Invalid status stage.');
  }
  if (!isValidHttpStatus(record.httpStatus)) {
    throw new Error('Invalid status httpStatus.');
  }
  if (!isNonNegativeInt(record.httpRequests, 1000)
      || !isNonNegativeInt(record.checksPassed, DEFAULTS.checksExpected)
      || record.checksExpected !== DEFAULTS.checksExpected
      || typeof record.identityVerified !== 'boolean'
      || !isNonNegativeInt(record.consecutiveFailures, 1000)
      || !isNonNegativeInt(record.failureThreshold, 10)
      || !isNonNegativeInt(record.elapsedMs, 600000)
      || !isNonNegativeInt(record.maxLatencyMs, 30000)
      || !isNonNegativeInt(record.timeoutMs, 30000)
      || !ALLOWED_ALERT_STATUSES.has(record.alertStatus)) {
    throw new Error('Invalid status metrics.');
  }
  const copy = {};
  for (const key of STATUS_KEYS) copy[key] = record[key];
  return Object.freeze(copy);
}

export function validateAlertRecord(record) {
  assertExactKeys(record, ALERT_KEYS, 'alert');
  if (record.schema !== 1
      || record.kind !== 'mcp_synthetic_alert'
      || record.service !== 'alert-evidence-review'
      || !ALLOWED_TARGETS.has(record.target)
      || !ALLOWED_SEVERITIES.has(record.severity)
      || !ALLOWED_FAILURE_CODES.has(record.failureCode)
      || record.failureCode === 'disabled'
      || record.failureCode === 'invalid_config'
      || !ALLOWED_STAGES.has(record.stage)
      || !isValidHttpStatus(record.httpStatus)
      || !isNonNegativeInt(record.httpRequests, 1000)
      || !isNonNegativeInt(record.checksPassed, DEFAULTS.checksExpected)
      || record.checksExpected !== DEFAULTS.checksExpected
      || !isNonNegativeInt(record.consecutiveFailures, 1000)
      || record.consecutiveFailures < 1
      || !isNonNegativeInt(record.failureThreshold, 10)
      || record.failureThreshold < 1
      || !isNonNegativeInt(record.elapsedMs, 600000)
      || !isNonNegativeInt(record.maxLatencyMs, 30000)
      || !isNonNegativeInt(record.timeoutMs, 30000)) {
    throw new Error('Invalid alert record.');
  }
  const copy = {};
  for (const key of ALERT_KEYS) copy[key] = record[key];
  return Object.freeze(copy);
}

export function createFakeAlertSink({fail = false} = {}) {
  const events = [];
  return Object.freeze({
    events,
    async sink(payload) {
      const validated = validateAlertRecord(payload);
      if (fail) throw new Error('Fake alert sink rejected notification.');
      events.push(validated);
      return {ok: true};
    },
  });
}

function raceAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, {once: true});
    promise.then(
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

function withBoundedTimeout(promiseFactory, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Operation timed out.'));
      }
    }, timeoutMs);
    timer.unref?.();
    Promise.resolve()
      .then(promiseFactory)
      .then(
        value => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(value);
          }
        },
        error => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(error);
          }
        }
      );
  });
}

function normalizeOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return {valid: false, safeTarget: null};
  }
  const target = options.target ?? 'local';
  const safeTarget = typeof target === 'string' && ALLOWED_TARGETS.has(target) ? target : null;
  if (!safeTarget) return {valid: false, safeTarget: null};

  if (options.port !== undefined) {
    if (safeTarget !== 'local' || !Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
      return {valid: false, safeTarget};
    }
  }
  const port = options.port ?? DEFAULTS.port;
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 30000) {
    return {valid: false, safeTarget};
  }
  const maxLatencyMs = options.maxLatencyMs ?? Math.min(DEFAULTS.maxLatencyMs, timeoutMs);
  if (!Number.isInteger(maxLatencyMs) || maxLatencyMs < 50 || maxLatencyMs > timeoutMs) {
    return {valid: false, safeTarget};
  }
  const failureThreshold = options.failureThreshold ?? DEFAULTS.failureThreshold;
  if (!Number.isInteger(failureThreshold) || failureThreshold < 1 || failureThreshold > 5) {
    return {valid: false, safeTarget};
  }
  const priorFailures = options.priorFailures ?? 0;
  if (!Number.isInteger(priorFailures) || priorFailures < 0 || priorFailures > 100) {
    return {valid: false, safeTarget};
  }
  const sinkTimeoutMs = options.sinkTimeoutMs ?? DEFAULTS.sinkTimeoutMs;
  if (!Number.isInteger(sinkTimeoutMs) || sinkTimeoutMs < 20 || sinkTimeoutMs > 10000) {
    return {valid: false, safeTarget};
  }

  let expected;
  if (options.expected !== undefined && options.expected !== null) {
    if (typeof options.expected !== 'object' || Array.isArray(options.expected)) {
      return {valid: false, safeTarget};
    }
    const {sourceRevision, policyVersion, ...rest} = options.expected;
    if (Object.keys(rest).length > 0
        || typeof sourceRevision !== 'string'
        || typeof policyVersion !== 'string'
        || !/^\S{1,200}$/.test(sourceRevision)
        || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(policyVersion)) {
      return {valid: false, safeTarget};
    }
    expected = Object.freeze({sourceRevision, policyVersion});
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return {valid: false, safeTarget};
  }

  const alertSink = options.alertSink ?? null;
  if (alertSink !== null && typeof alertSink !== 'function') {
    return {valid: false, safeTarget};
  }

  const endpointUrl = safeTarget === 'local'
    ? new URL(`http://127.0.0.1:${port}/mcp`)
    : new URL(ENDPOINTS[safeTarget]);

  return {
    valid: true,
    safeTarget,
    endpointUrl,
    timeoutMs,
    maxLatencyMs,
    failureThreshold,
    priorFailures,
    sinkTimeoutMs,
    expected,
    fetchImpl,
    alertSink,
  };
}

function isIdentityAssertionError(error) {
  if (error?.name !== 'AssertionError' || typeof error.message !== 'string') return false;
  return error.message.includes(': sourceRevision mismatch')
    || error.message.includes(': policyVersion mismatch');
}

export async function runMonitor(options = {}) {
  const parsed = normalizeOptions(options);
  const fallbackThreshold = Number.isInteger(options?.failureThreshold)
    && options.failureThreshold >= 1
    && options.failureThreshold <= 5
    ? options.failureThreshold
    : DEFAULTS.failureThreshold;
  const fallbackTimeout = Number.isInteger(options?.timeoutMs)
    && options.timeoutMs >= 50
    && options.timeoutMs <= 30000
    ? options.timeoutMs
    : DEFAULTS.timeoutMs;
  const fallbackLatency = Number.isInteger(options?.maxLatencyMs)
    && options.maxLatencyMs >= 50
    && options.maxLatencyMs <= fallbackTimeout
    ? options.maxLatencyMs
    : Math.min(DEFAULTS.maxLatencyMs, fallbackTimeout);

  if (options?.enabled !== true) {
    const summary = validateStatusRecord({
      schema: 1,
      kind: 'mcp_synthetic_status',
      target: parsed.safeTarget,
      status: 'disabled',
      failureCode: 'disabled',
      stage: 'config',
      httpStatus: null,
      httpRequests: 0,
      checksPassed: 0,
      checksExpected: DEFAULTS.checksExpected,
      identityVerified: false,
      consecutiveFailures: 0,
      failureThreshold: fallbackThreshold,
      elapsedMs: 0,
      maxLatencyMs: fallbackLatency,
      timeoutMs: fallbackTimeout,
      alertStatus: 'disabled',
    });
    return Object.freeze({summary, alert: null, exitCode: 2});
  }

  if (!parsed.valid) {
    const summary = validateStatusRecord({
      schema: 1,
      kind: 'mcp_synthetic_status',
      target: parsed.safeTarget,
      status: 'failed',
      failureCode: 'invalid_config',
      stage: 'config',
      httpStatus: null,
      httpRequests: 0,
      checksPassed: 0,
      checksExpected: DEFAULTS.checksExpected,
      identityVerified: false,
      consecutiveFailures: 0,
      failureThreshold: fallbackThreshold,
      elapsedMs: 0,
      maxLatencyMs: fallbackLatency,
      timeoutMs: fallbackTimeout,
      alertStatus: 'disabled',
    });
    return Object.freeze({summary, alert: null, exitCode: 2});
  }

  const {
    safeTarget,
    endpointUrl,
    timeoutMs,
    maxLatencyMs,
    failureThreshold,
    priorFailures,
    sinkTimeoutMs,
    expected,
    fetchImpl,
    alertSink,
  } = parsed;

  const started = performance.now();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('Monitor timeout', 'AbortError'));
  }, timeoutMs);
  timer.unref?.();

  let stage = 'initialize';
  let httpRequests = 0;
  let lastPostStatus = null;
  let errorHttpStatus = null;
  let redirectBlocked = false;
  let checksPassed = 0;
  let identityVerified = false;
  let failureCode = null;

  const safeFetch = async (input, init = {}) => {
    if (controller.signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    let requestUrl;
    try {
      requestUrl = new URL(input instanceof Request ? input.url : String(input));
    } catch {
      redirectBlocked = true;
      throw new Error('Blocked invalid request target.');
    }
    if (requestUrl.href !== endpointUrl.href || requestUrl.username || requestUrl.password) {
      redirectBlocked = true;
      throw new Error('Blocked off-target request.');
    }
    const method = String(init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const signal = init.signal
      ? AbortSignal.any([controller.signal, init.signal])
      : controller.signal;
    httpRequests += 1;
    const response = await raceAbort(
      Promise.resolve().then(() => fetchImpl(input, {...init, redirect: 'manual', signal})),
      controller.signal
    );
    if (!response || typeof response.status !== 'number') {
      throw new Error('Invalid transport response.');
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      redirectBlocked = true;
      await response.body?.cancel?.().catch(() => {});
      throw new Error('Redirect refused.');
    }
    if (method === 'POST' && response.status >= 100 && response.status <= 599) {
      lastPostStatus = response.status;
    }
    if (response.status >= 400 && !(method === 'GET' && response.status === 405)) {
      errorHttpStatus = response.status;
    }
    return response;
  };

  const client = new Client({name: 'alert-evidence-review-monitor', version: '0.1.0'});
  const transport = new StreamableHTTPClientTransport(endpointUrl, {
    fetch: safeFetch,
    requestInit: {redirect: 'manual'},
    reconnectionOptions: {
      maxReconnectionDelay: 1000,
      initialReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
      maxRetries: 0,
    },
  });

  const stagedClient = {
    listTools: (...args) => {
      stage = 'discover_tools';
      return client.listTools(...args);
    },
    listResources: (...args) => {
      stage = 'discover_resources';
      return client.listResources(...args);
    },
    readResource: (...args) => {
      stage = 'read_policy';
      return client.readResource(...args);
    },
    callTool: (...args) => {
      stage = 'call_tool';
      return client.callTool(...args);
    },
  };

  const scratchReceipt = {checks: []};
  try {
    await raceAbort(
      (async () => {
        await client.connect(transport);
        await runSmoke(stagedClient, scratchReceipt, expected);
      })(),
      controller.signal
    );
    checksPassed = Math.min(DEFAULTS.checksExpected, scratchReceipt.checks.length);
    stage = 'complete';
    identityVerified = Boolean(expected);
  } catch (error) {
    checksPassed = Math.min(DEFAULTS.checksExpected, scratchReceipt.checks.length);
    if (timedOut) failureCode = 'timeout';
    else if (redirectBlocked) failureCode = 'redirect_blocked';
    else if (errorHttpStatus === 429) failureCode = 'rate_limited';
    else if (errorHttpStatus !== null) failureCode = 'http_error';
    else if (expected && isIdentityAssertionError(error)) failureCode = 'identity_mismatch';
    else if (error?.name === 'AssertionError') failureCode = 'contract_mismatch';
    else failureCode = 'transport_error';
  } finally {
    clearTimeout(timer);
    controller.abort();
    scratchReceipt.checks.length = 0;
    delete scratchReceipt.policy;
    await withBoundedTimeout(
      () => Promise.allSettled([client.close(), transport.close()]),
      250
    ).catch(() => {});
  }

  const elapsedMs = Math.max(0, Math.round(performance.now() - started));
  if (failureCode === null) {
    if (checksPassed !== DEFAULTS.checksExpected) {
      failureCode = 'contract_mismatch';
      identityVerified = false;
    } else if (elapsedMs > maxLatencyMs) {
      failureCode = 'latency_exceeded';
    }
  }

  const status = failureCode === null ? 'ok' : 'failed';
  const httpStatus = errorHttpStatus ?? lastPostStatus;
  const effectiveThreshold = failureCode !== null && IMMEDIATE_ALERT_CODES.has(failureCode)
    ? 1
    : failureThreshold;

  let consecutiveFailures = 0;
  let alertStatus = 'not_needed';
  let alertRecord = null;

  if (status === 'failed') {
    consecutiveFailures = priorFailures + 1;
    if (consecutiveFailures < effectiveThreshold) {
      alertStatus = 'suppressed';
    } else if (!alertSink) {
      alertStatus = 'disabled';
    } else {
      alertRecord = validateAlertRecord({
        schema: 1,
        kind: 'mcp_synthetic_alert',
        service: 'alert-evidence-review',
        target: safeTarget,
        severity: IMMEDIATE_ALERT_CODES.has(failureCode) ? 'critical' : 'high',
        failureCode,
        stage,
        httpStatus,
        httpRequests,
        checksPassed,
        checksExpected: DEFAULTS.checksExpected,
        consecutiveFailures,
        failureThreshold: effectiveThreshold,
        elapsedMs,
        maxLatencyMs,
        timeoutMs,
      });
      try {
        const delivery = await withBoundedTimeout(() => alertSink(alertRecord), sinkTimeoutMs);
        alertStatus = delivery && typeof delivery === 'object' && delivery.ok === false
          ? 'failed'
          : 'delivered';
      } catch {
        alertStatus = 'failed';
      }
    }
  }

  const summary = validateStatusRecord({
    schema: 1,
    kind: 'mcp_synthetic_status',
    target: safeTarget,
    status,
    failureCode,
    stage,
    httpStatus,
    httpRequests,
    checksPassed,
    checksExpected: DEFAULTS.checksExpected,
    identityVerified,
    consecutiveFailures,
    failureThreshold: effectiveThreshold,
    elapsedMs,
    maxLatencyMs,
    timeoutMs,
    alertStatus,
  });

  const exitCode = alertStatus === 'failed' ? 3 : status === 'failed' ? 1 : 0;
  return Object.freeze({summary, alert: alertRecord, exitCode});
}

function createIdentityMismatchStubFetch() {
  return async (_input, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    if (method !== 'POST') {
      return new Response('{"error":"Use stateless MCP POST requests."}', {
        status: 405,
        headers: {'content-type': 'application/json'},
      });
    }
    const body = JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body));
    if (body.method === 'notifications/initialized') {
      return new Response(null, {status: 202});
    }
    let result;
    if (body.method === 'initialize') {
      result = {
        protocolVersion: body.params?.protocolVersion ?? '2025-03-26',
        capabilities: {tools: {}, resources: {}},
        serverInfo: {name: 'alert-evidence-review', version: '0.1.0'},
      };
    } else if (body.method === 'tools/list') {
      result = {tools: [{name: 'compare_replays', inputSchema: {type: 'object'}}, {name: 'replay_evidence', inputSchema: {type: 'object'}}]};
    } else if (body.method === 'resources/list') {
      result = {resources: [{name: 'current_policy', uri: 'alert-lab://policy/current', mimeType: 'application/json'}]};
    } else if (body.method === 'resources/read') {
      result = {
        contents: [{
          uri: 'alert-lab://policy/current',
          mimeType: 'application/json',
          text: JSON.stringify({
            sourceRevision: 'stale-rehearsal-revision-do-not-disclose',
            policyVersion: '0.1.0',
          }),
        }],
      };
    } else {
      result = {};
    }
    return new Response(JSON.stringify({jsonrpc: '2.0', id: body.id, result}), {
      status: 200,
      headers: {'content-type': 'application/json'},
    });
  };
}

export async function rehearseFailureNotification({scenario = 'timeout', sinkFail = false} = {}) {
  if (typeof scenario !== 'string' || !ALLOWED_REHEARSAL_SCENARIOS.has(scenario)) {
    throw new Error('Unsupported rehearsal scenario.');
  }
  const effectiveSinkFail = sinkFail || scenario === 'sink_failure';
  const fake = createFakeAlertSink({fail: effectiveSinkFail});
  const approvedSource = `${'a'.repeat(40)}+sha256:${'b'.repeat(64)}`;

  let fetchImpl;
  let expected;
  let priorFailures = 1;
  if (scenario === 'timeout') {
    fetchImpl = () => new Promise(() => {});
  } else if (scenario === 'rate_limited') {
    fetchImpl = async () => new Response('Request limit exceeded.', {
      status: 429,
      headers: {'retry-after': '60'},
    });
  } else if (scenario === 'identity_mismatch') {
    fetchImpl = createIdentityMismatchStubFetch();
    expected = {sourceRevision: approvedSource, policyVersion: '0.1.0'};
    priorFailures = 0;
  } else {
    fetchImpl = async () => new Response('{"error":"Evidence service unavailable."}', {
      status: 503,
      headers: {'content-type': 'application/json'},
    });
  }

  const result = await runMonitor({
    enabled: true,
    target: 'local',
    timeoutMs: 80,
    maxLatencyMs: 80,
    failureThreshold: 2,
    priorFailures,
    expected,
    fetchImpl,
    alertSink: fake.sink,
  });

  const expectedFailureCode = scenario === 'sink_failure' ? 'http_error' : scenario;
  const expectedAlertStatus = effectiveSinkFail ? 'failed' : 'delivered';
  const expectedExitCode = effectiveSinkFail ? 3 : 1;
  const passed = result.summary.status === 'failed'
    && result.summary.failureCode === expectedFailureCode
    && result.summary.alertStatus === expectedAlertStatus
    && result.exitCode === expectedExitCode
    && (effectiveSinkFail ? fake.events.length === 0 : fake.events.length === 1);

  return Object.freeze({
    schema: 1,
    kind: 'mcp_alert_rehearsal',
    scenario,
    passed,
    probeExitCode: result.exitCode,
    alertsDelivered: fake.events.length,
    summary: result.summary,
    alert: fake.events[0] ?? result.alert,
  });
}

function parseStrictInt(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return Number.NaN;
  return Number(raw);
}

export function parseCliArgs(argv) {
  const options = {};
  let rehearseScenario = null;
  let rehearseSink = false;
  let sourceRevision;
  let policyVersion;
  const seen = new Set();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--rehearse-sink') {
      if (seen.has(arg)) return {invalid: true};
      seen.add(arg);
      rehearseSink = true;
      continue;
    }
    if (arg === '--rehearse-failure') {
      if (seen.has(arg)) return {invalid: true};
      seen.add(arg);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        rehearseScenario = next;
        i += 1;
      } else {
        rehearseScenario = 'timeout';
      }
      continue;
    }
    const takesValue = new Set([
      '--target',
      '--port',
      '--source-revision',
      '--policy-version',
      '--max-latency-ms',
      '--timeout-ms',
      '--failure-threshold',
      '--prior-failures',
    ]);
    if (!takesValue.has(arg) || seen.has(arg) || i + 1 >= argv.length) {
      return {invalid: true, target: options.target};
    }
    seen.add(arg);
    const value = argv[i + 1];
    i += 1;
    if (typeof value !== 'string' || value.startsWith('--')) {
      return {invalid: true, target: options.target};
    }
    if (arg === '--target') options.target = value;
    else if (arg === '--port') options.port = parseStrictInt(value);
    else if (arg === '--source-revision') sourceRevision = value;
    else if (arg === '--policy-version') policyVersion = value;
    else if (arg === '--max-latency-ms') options.maxLatencyMs = parseStrictInt(value);
    else if (arg === '--timeout-ms') options.timeoutMs = parseStrictInt(value);
    else if (arg === '--failure-threshold') options.failureThreshold = parseStrictInt(value);
    else if (arg === '--prior-failures') options.priorFailures = parseStrictInt(value);
  }

  if (rehearseScenario !== null) {
    if (seen.size > 1 || !ALLOWED_REHEARSAL_SCENARIOS.has(rehearseScenario)) {
      return {invalid: true, invalidRehearsal: true, target: null};
    }
    return {rehearseScenario};
  }

  if ((sourceRevision !== undefined) !== (policyVersion !== undefined)) {
    return {invalid: true, target: options.target};
  }
  if (sourceRevision !== undefined) {
    if (!/^[a-f0-9]{40}\+sha256:[a-f0-9]{64}$/.test(sourceRevision)
        || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(policyVersion)) {
      return {invalid: true, target: options.target};
    }
    options.expected = {sourceRevision, policyVersion};
  }

  const effectiveTarget = options.target ?? 'local';
  if (rehearseSink) {
    if (effectiveTarget !== 'local') {
      return {invalid: true, target: options.target};
    }
    options.alertSink = createFakeAlertSink().sink;
  }

  return {options};
}

async function main() {
  const noop = () => {};
  console.log = noop;
  console.info = noop;
  console.debug = noop;
  console.warn = noop;
  console.error = noop;

  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.rehearseScenario) {
    const rehearsal = await rehearseFailureNotification({scenario: cli.rehearseScenario});
    process.stdout.write(`${JSON.stringify(rehearsal)}\n`);
    process.exitCode = rehearsal.passed ? 0 : 1;
    return;
  }

  if (cli.invalidRehearsal) {
    const invalid = await runMonitor({
      enabled: true,
      target: null,
      timeoutMs: -1,
    });
    process.stdout.write(`${JSON.stringify(invalid.summary)}\n`);
    process.exitCode = invalid.exitCode;
    return;
  }

  const enabled = process.env.ALERT_LAB_MONITOR_ENABLED === '1';
  if (!enabled) {
    const disabled = await runMonitor({
      enabled: false,
      target: cli.options?.target ?? cli.target ?? 'local',
    });
    process.stdout.write(`${JSON.stringify(disabled.summary)}\n`);
    process.exitCode = disabled.exitCode;
    return;
  }

  if (cli.invalid) {
    const invalid = await runMonitor({
      enabled: true,
      target: cli.target ?? null,
      timeoutMs: -1,
    });
    process.stdout.write(`${JSON.stringify(invalid.summary)}\n`);
    process.exitCode = invalid.exitCode;
    return;
  }

  const result = await runMonitor({...cli.options, enabled: true});
  process.stdout.write(`${JSON.stringify(result.summary)}\n`);
  process.exitCode = result.exitCode;
}

if (import.meta.main) await main();
