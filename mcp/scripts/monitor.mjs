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
export const REHEARSAL_SCENARIOS = Object.freeze([
  'timeout',
  'http_error',
  'rate_limited',
  'identity_mismatch',
  'sink_failure',
]);

const MAX_RESPONSE_BYTES = 1024 * 1024;
export const MAX_CONSECUTIVE_FAILURES = 100;
const EXPECTED_POST_METHODS = Object.freeze([
  'initialize',
  'notifications/initialized',
  'tools/list',
  'resources/list',
  'resources/read',
  'tools/call',
  'tools/call',
  'tools/call',
  'tools/call',
  'tools/call',
  'tools/call',
  'tools/call',
]);
const EXPECTED_TOTAL_REQUESTS = EXPECTED_POST_METHODS.length + 1;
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
const ALLOWED_ALERT_STATUSES = new Set(['not_needed', 'disabled', 'suppressed', 'delivered', 'failed']);
const ALLOWED_SEVERITIES = new Set(['high', 'critical']);
const IMMEDIATE_ALERT_CODES = new Set(['identity_mismatch', 'contract_mismatch', 'redirect_blocked']);
const ALLOWED_REHEARSAL_SCENARIOS = new Set(REHEARSAL_SCENARIOS);

const COMMON_METRIC_KEYS = [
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
];
const STATUS_KEYS = Object.freeze([
  'schema',
  'kind',
  'target',
  'status',
  'failureCode',
  ...COMMON_METRIC_KEYS.slice(0, 5),
  'identityVerified',
  ...COMMON_METRIC_KEYS.slice(5),
  'alertStatus',
]);
const ALERT_KEYS = Object.freeze([
  'schema',
  'kind',
  'service',
  'target',
  'severity',
  'failureCode',
  ...COMMON_METRIC_KEYS,
]);

const isIntInRange = (value, min, max = Number.MAX_SAFE_INTEGER) =>
  Number.isInteger(value) && value >= min && value <= max;

const isValidHttpStatus = value =>
  value === null || isIntInRange(value, 100, 599);

function freezeAllowlistedRecord(record, expectedKeys, label) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error(`Invalid ${label} record.`);
  }
  const actualKeys = Object.keys(record);
  if (actualKeys.length !== expectedKeys.length || expectedKeys.some(key => !Object.hasOwn(record, key))) {
    throw new Error(`Unexpected ${label} field set.`);
  }
  const copy = {};
  for (const key of expectedKeys) copy[key] = record[key];
  return Object.freeze(copy);
}

function hasValidCommonMetrics(record, minFailures = 0) {
  return ALLOWED_STAGES.has(record.stage)
    && isValidHttpStatus(record.httpStatus)
    && isIntInRange(record.httpRequests, 0, 1000)
    && isIntInRange(record.checksPassed, 0, DEFAULTS.checksExpected)
    && record.checksExpected === DEFAULTS.checksExpected
    && isIntInRange(record.consecutiveFailures, minFailures, MAX_CONSECUTIVE_FAILURES)
    && isIntInRange(record.failureThreshold, 1, 10)
    && isIntInRange(record.elapsedMs, 0)
    && isIntInRange(record.maxLatencyMs, 50, 30000)
    && isIntInRange(record.timeoutMs, 50, 30000);
}

export function validateStatusRecord(record) {
  const frozen = freezeAllowlistedRecord(record, STATUS_KEYS, 'status');
  if (frozen.schema !== 1
      || frozen.kind !== 'mcp_synthetic_status'
      || !(frozen.target === null || ALLOWED_TARGETS.has(frozen.target))
      || !ALLOWED_STATUSES.has(frozen.status)
      || !(frozen.failureCode === null ? frozen.status === 'ok' : ALLOWED_FAILURE_CODES.has(frozen.failureCode))
      || typeof frozen.identityVerified !== 'boolean'
      || !ALLOWED_ALERT_STATUSES.has(frozen.alertStatus)
      || !hasValidCommonMetrics(frozen, 0)) {
    throw new Error('Invalid status record.');
  }
  return frozen;
}

export function validateAlertRecord(record) {
  const frozen = freezeAllowlistedRecord(record, ALERT_KEYS, 'alert');
  if (frozen.schema !== 1
      || frozen.kind !== 'mcp_synthetic_alert'
      || frozen.service !== 'alert-evidence-review'
      || !ALLOWED_TARGETS.has(frozen.target)
      || !ALLOWED_SEVERITIES.has(frozen.severity)
      || !ALLOWED_FAILURE_CODES.has(frozen.failureCode)
      || frozen.failureCode === 'disabled'
      || frozen.failureCode === 'invalid_config'
      || !hasValidCommonMetrics(frozen, 1)) {
    throw new Error('Invalid alert record.');
  }
  return frozen;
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
    // Keep timer referenced so standalone CLI failure/sink handling cannot exit early.
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Operation timed out.'));
      }
    }, timeoutMs);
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

async function readBoundedBytes(stream, signal, limit) {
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
        await reader.cancel().catch(() => {});
        const oversized = new Error('Response exceeds limit.');
        oversized.oversized = true;
        throw oversized;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function normalizeOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return {valid: false, safeTarget: null, explicitTarget: null};
  }
  const explicitTarget = typeof options.target === 'string' && ALLOWED_TARGETS.has(options.target)
    ? options.target
    : null;
  const rawTarget = options.target === undefined ? 'local' : options.target;
  const safeTarget = typeof rawTarget === 'string' && ALLOWED_TARGETS.has(rawTarget) ? rawTarget : null;
  if (!safeTarget) return {valid: false, safeTarget: null, explicitTarget: null};

  const invalid = () => ({valid: false, safeTarget: explicitTarget, explicitTarget});

  if (options.port !== undefined && (safeTarget !== 'local' || !isIntInRange(options.port, 1, 65535))) {
    return invalid();
  }
  const port = options.port ?? DEFAULTS.port;
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  if (!isIntInRange(timeoutMs, 50, 30000)) return invalid();
  const maxLatencyMs = options.maxLatencyMs ?? Math.min(DEFAULTS.maxLatencyMs, timeoutMs);
  if (!isIntInRange(maxLatencyMs, 50, timeoutMs)) return invalid();
  const failureThreshold = options.failureThreshold ?? DEFAULTS.failureThreshold;
  if (!isIntInRange(failureThreshold, 1, 5)) return invalid();
  const priorFailures = options.priorFailures ?? 0;
  if (!isIntInRange(priorFailures, 0, MAX_CONSECUTIVE_FAILURES)) return invalid();
  const sinkTimeoutMs = options.sinkTimeoutMs ?? DEFAULTS.sinkTimeoutMs;
  if (!isIntInRange(sinkTimeoutMs, 20, 10000)) return invalid();

  let expected;
  if (options.expected !== undefined) {
    if (!options.expected || typeof options.expected !== 'object' || Array.isArray(options.expected)) {
      return invalid();
    }
    const {sourceRevision, policyVersion, ...rest} = options.expected;
    if (Object.keys(rest).length > 0
        || typeof sourceRevision !== 'string'
        || typeof policyVersion !== 'string'
        || !/^\S{1,200}$/.test(sourceRevision)
        || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(policyVersion)) {
      return invalid();
    }
    expected = Object.freeze({sourceRevision, policyVersion});
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const alertSink = options.alertSink ?? null;
  if (typeof fetchImpl !== 'function' || (alertSink !== null && typeof alertSink !== 'function')) {
    return invalid();
  }

  const endpointUrl = safeTarget === 'local'
    ? new URL(`http://127.0.0.1:${port}/mcp`)
    : new URL(ENDPOINTS[safeTarget]);

  return {
    valid: true,
    safeTarget,
    explicitTarget,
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

function configResult(options, target, status, failureCode) {
  const timeoutMs = isIntInRange(options?.timeoutMs, 50, 30000) ? options.timeoutMs : DEFAULTS.timeoutMs;
  const maxLatencyMs = isIntInRange(options?.maxLatencyMs, 50, timeoutMs)
    ? options.maxLatencyMs
    : Math.min(DEFAULTS.maxLatencyMs, timeoutMs);
  const failureThreshold = isIntInRange(options?.failureThreshold, 1, 5)
    ? options.failureThreshold
    : DEFAULTS.failureThreshold;
  const summary = validateStatusRecord({
    schema: 1,
    kind: 'mcp_synthetic_status',
    target,
    status,
    failureCode,
    stage: 'config',
    httpStatus: null,
    httpRequests: 0,
    checksPassed: 0,
    checksExpected: DEFAULTS.checksExpected,
    identityVerified: false,
    consecutiveFailures: 0,
    failureThreshold,
    elapsedMs: 0,
    maxLatencyMs,
    timeoutMs,
    alertStatus: 'disabled',
  });
  return Object.freeze({summary, alert: null, exitCode: 2});
}

function isIdentityAssertionError(error) {
  return error?.name === 'AssertionError'
    && typeof error.message === 'string'
    && (error.message.includes(': sourceRevision mismatch')
      || error.message.includes(': policyVersion mismatch'));
}

function parseOutgoingRpc(body) {
  try {
    const text = typeof body === 'string'
      ? body
      : body instanceof Uint8Array || body instanceof ArrayBuffer
        ? new TextDecoder('utf-8', {fatal: true}).decode(body)
        : null;
    if (typeof text !== 'string') return null;
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.jsonrpc === '2.0'
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export async function runMonitor(options = {}) {
  const parsed = normalizeOptions(options);
  if (options?.enabled !== true) {
    return configResult(options, parsed.safeTarget, 'disabled', 'disabled');
  }
  if (!parsed.valid) {
    return configResult(options, parsed.safeTarget, 'failed', 'invalid_config');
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
  const deadlineAbort = new AbortController();
  const failFastAbort = new AbortController();
  const probeSignal = AbortSignal.any([deadlineAbort.signal, failFastAbort.signal]);
  let timedOut = false;
  // Keep deadline timer referenced so standalone timeouts and sink handling complete reliably.
  const timer = setTimeout(() => {
    timedOut = true;
    deadlineAbort.abort(new DOMException('Monitor timeout', 'AbortError'));
  }, timeoutMs);

  let stage = 'initialize';
  let httpRequests = 0;
  let postAttemptCount = 0;
  let getAttemptCount = 0;
  let initialized202Count = 0;
  let completedGet405Count = 0;
  let lastPostStatus = null;
  const getTasks = [];
  let fatalFailure = null;
  let smokeCompleted = false;
  let checksPassed = 0;

  const failTransport = (failureCode, httpStatus, stageOverride) => {
    if (!fatalFailure) {
      fatalFailure = {failureCode, httpStatus, stage: stageOverride};
    }
    failFastAbort.abort();
  };

  const safeFetch = (input, init = {}) => {
    if (probeSignal.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    let requestUrl;
    try {
      requestUrl = new URL(input instanceof Request ? input.url : String(input));
    } catch {
      failTransport('redirect_blocked', null);
      return Promise.reject(new Error('Blocked invalid request target.'));
    }
    if (requestUrl.href !== endpointUrl.href || requestUrl.username || requestUrl.password) {
      failTransport('redirect_blocked', null);
      return Promise.reject(new Error('Blocked off-target request.'));
    }

    const method = String(init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let rpcMethod = null;
    if (method === 'GET') {
      if (initialized202Count !== 1 || getAttemptCount !== 0 || init.body != null) {
        failTransport('contract_mismatch', lastPostStatus, 'initialize');
        return Promise.reject(new Error('Unexpected GET probe.'));
      }
      getAttemptCount += 1;
    } else if (method === 'POST') {
      const rpc = parseOutgoingRpc(init.body);
      const expectedMethod = EXPECTED_POST_METHODS[postAttemptCount];
      const isInitNotification = expectedMethod === 'notifications/initialized';
      if (!rpc
          || !expectedMethod
          || rpc.method !== expectedMethod
          || (isInitNotification ? rpc.id !== undefined : rpc.id === undefined)
          || rpc.params?.cursor !== undefined
          || (postAttemptCount >= 2 && initialized202Count !== 1)) {
        failTransport('contract_mismatch', lastPostStatus);
        return Promise.reject(new Error('Unexpected outgoing MCP request.'));
      }
      rpcMethod = rpc.method;
      postAttemptCount += 1;
    } else {
      failTransport('contract_mismatch', lastPostStatus);
      return Promise.reject(new Error('Unsupported HTTP method.'));
    }

    const stageOverride = method === 'GET' ? 'initialize' : undefined;
    const signal = init.signal ? AbortSignal.any([probeSignal, init.signal]) : probeSignal;
    httpRequests += 1;

    const task = (async () => {
      let response;
      try {
        response = await raceAbort(
          Promise.resolve().then(() => fetchImpl(input, {...init, redirect: 'manual', signal})),
          probeSignal
        );
      } catch (error) {
        if (!probeSignal.aborted) failTransport('transport_error', null, stageOverride);
        throw error;
      }

      if (!response || typeof response.status !== 'number') {
        failTransport('transport_error', null, stageOverride);
        throw new Error('Invalid transport response.');
      }

      const status = response.status;
      if (response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
        const redirectStatus = status >= 300 && status < 400 ? status : null;
        failTransport('redirect_blocked', redirectStatus, stageOverride);
        await response.body?.cancel?.().catch(() => {});
        throw new Error('Redirect refused.');
      }

      if (method === 'GET') {
        if (status === 405) {
          let bytes;
          try {
            bytes = await readBoundedBytes(response.body, probeSignal, MAX_RESPONSE_BYTES);
          } catch (error) {
            if (!probeSignal.aborted) {
              failTransport(error?.oversized ? 'contract_mismatch' : 'transport_error', error?.oversized ? 405 : null, 'initialize');
            }
            throw error;
          }
          completedGet405Count += 1;
          return new Response(bytes.byteLength ? bytes : null, {
            status: 405,
            statusText: response.statusText,
            headers: response.headers,
          });
        }
        const getFailure = status === 429 ? 'rate_limited' : status >= 400 ? 'http_error' : 'contract_mismatch';
        failTransport(getFailure, status, 'initialize');
        await response.body?.cancel?.().catch(() => {});
        throw new Error('Unexpected GET status.');
      }

      if (status === 429) {
        failTransport('rate_limited', 429);
        await response.body?.cancel?.().catch(() => {});
        throw new Error('Rate limited.');
      }
      if (status >= 400) {
        failTransport('http_error', status);
        await response.body?.cancel?.().catch(() => {});
        throw new Error('HTTP error.');
      }
      if (rpcMethod === 'notifications/initialized') {
        if (status !== 202) {
          failTransport('contract_mismatch', status);
          await response.body?.cancel?.().catch(() => {});
          throw new Error('Expected 202 for notifications/initialized.');
        }
        initialized202Count += 1;
        lastPostStatus = 202;
        await response.body?.cancel?.().catch(() => {});
        return new Response(null, {status: 202, statusText: response.statusText, headers: response.headers});
      }
      const contentType = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
      if (status !== 200 || !(contentType.includes('application/json') || contentType.includes('text/event-stream'))) {
        failTransport('contract_mismatch', status);
        await response.body?.cancel?.().catch(() => {});
        throw new Error('Unexpected POST response.');
      }

      let bytes;
      try {
        bytes = await readBoundedBytes(response.body, probeSignal, MAX_RESPONSE_BYTES);
      } catch (error) {
        if (!probeSignal.aborted) {
          failTransport(error?.oversized ? 'contract_mismatch' : 'transport_error', error?.oversized ? 200 : null);
        }
        throw error;
      }
      lastPostStatus = 200;
      return new Response(bytes, {status: 200, statusText: response.statusText, headers: response.headers});
    })();

    if (method === 'GET') {
      getTasks.push(task);
      task.catch(() => {});
    }
    return task;
  };

  const client = new Client(
    {name: 'alert-evidence-review-monitor', version: '0.1.0'},
    {
      enforceStrictCapabilities: true,
      listMaxPages: 1,
      versionNegotiation: {mode: 'legacy'},
    }
  );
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
    listTools: (...args) => { stage = 'discover_tools'; return client.listTools(...args); },
    listResources: (...args) => { stage = 'discover_resources'; return client.listResources(...args); },
    readResource: (...args) => { stage = 'read_policy'; return client.readResource(...args); },
    callTool: (...args) => { stage = 'call_tool'; return client.callTool(...args); },
  };

  const scratchReceipt = {checks: []};
  let failureCode = null;
  let httpStatus = null;

  try {
    await raceAbort(
      (async () => {
        await client.connect(transport);
        await runSmoke(stagedClient, scratchReceipt, expected);
        smokeCompleted = true;
        if (initialized202Count === 1 && getTasks.length === 0) {
          await new Promise(resolve => setImmediate(resolve));
        }
        if (getTasks.length > 0) {
          await Promise.all(getTasks);
        }
        if (initialized202Count !== 1
            || getAttemptCount !== 1
            || completedGet405Count !== 1
            || postAttemptCount !== EXPECTED_POST_METHODS.length
            || httpRequests !== EXPECTED_TOTAL_REQUESTS) {
          const missingGet = getAttemptCount !== 1 || completedGet405Count !== 1;
          failTransport('contract_mismatch', lastPostStatus, missingGet ? 'initialize' : undefined);
          throw new Error('Incomplete MCP protocol sequence.');
        }
      })(),
      deadlineAbort.signal
    );
    checksPassed = Math.min(DEFAULTS.checksExpected, scratchReceipt.checks.length);
    httpStatus = lastPostStatus;
  } catch (error) {
    checksPassed = Math.min(DEFAULTS.checksExpected, scratchReceipt.checks.length);
    if (timedOut) {
      failureCode = 'timeout';
      httpStatus = null;
      if (smokeCompleted && getTasks.length > 0) stage = 'initialize';
    } else if (fatalFailure) {
      failureCode = fatalFailure.failureCode;
      httpStatus = fatalFailure.httpStatus;
      if (fatalFailure.stage) stage = fatalFailure.stage;
    } else if (expected && isIdentityAssertionError(error)) {
      failureCode = 'identity_mismatch';
      httpStatus = lastPostStatus;
    } else {
      failureCode = 'contract_mismatch';
      httpStatus = lastPostStatus;
    }
  } finally {
    clearTimeout(timer);
    deadlineAbort.abort();
    failFastAbort.abort();
    scratchReceipt.checks.length = 0;
    delete scratchReceipt.policy;
    await withBoundedTimeout(
      () => Promise.allSettled([
        client.close(),
        transport.close(),
        ...getTasks,
      ]),
      250
    ).catch(() => {});
  }

  const elapsedMs = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(performance.now() - started)));
  if (failureCode === null) {
    if (checksPassed !== DEFAULTS.checksExpected) {
      failureCode = 'contract_mismatch';
    } else {
      stage = 'complete';
      if (elapsedMs > maxLatencyMs) failureCode = 'latency_exceeded';
    }
  }

  const status = failureCode === null ? 'ok' : 'failed';
  const identityVerified = status === 'ok' && Boolean(expected);
  const effectiveThreshold = failureCode !== null && IMMEDIATE_ALERT_CODES.has(failureCode)
    ? 1
    : failureThreshold;

  let consecutiveFailures = 0;
  let alertStatus = 'not_needed';
  let alertRecord = null;

  if (status === 'failed') {
    consecutiveFailures = Math.min(MAX_CONSECUTIVE_FAILURES, priorFailures + 1);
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
        alertStatus = delivery !== null && typeof delivery === 'object' && delivery.ok === true
          ? 'delivered'
          : 'failed';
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
  const responses = {
    initialize: params => ({
      protocolVersion: params?.protocolVersion ?? '2025-03-26',
      capabilities: {tools: {}, resources: {}},
      serverInfo: {name: 'alert-evidence-review', version: '0.1.0'},
    }),
    'tools/list': () => ({
      tools: [
        {name: 'compare_replays', inputSchema: {type: 'object'}},
        {name: 'replay_evidence', inputSchema: {type: 'object'}},
      ],
    }),
    'resources/list': () => ({
      resources: [{name: 'current_policy', uri: 'alert-lab://policy/current', mimeType: 'application/json'}],
    }),
    'resources/read': () => ({
      contents: [{
        uri: 'alert-lab://policy/current',
        mimeType: 'application/json',
        text: JSON.stringify({sourceRevision: 'stale-rehearsal-revision-do-not-disclose', policyVersion: '0.1.0'}),
      }],
    }),
  };
  return async (_input, init = {}) => {
    if (String(init.method ?? 'GET').toUpperCase() !== 'POST') {
      return new Response('{"error":"Use stateless MCP POST requests."}', {
        status: 405,
        headers: {'content-type': 'application/json'},
      });
    }
    const body = JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body));
    if (body.method === 'notifications/initialized') return new Response(null, {status: 202});
    const result = responses[body.method]?.(body.params) ?? {};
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
  const isTimeout = scenario === 'timeout';

  let fetchImpl;
  let expected;
  let priorFailures = 1;
  if (isTimeout) {
    fetchImpl = () => new Promise(() => {});
  } else if (scenario === 'rate_limited') {
    fetchImpl = async () => new Response('Request limit exceeded.', {status: 429, headers: {'retry-after': '60'}});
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

  const budgetMs = isTimeout ? 80 : DEFAULTS.maxLatencyMs;
  const result = await runMonitor({
    enabled: true,
    target: 'local',
    timeoutMs: budgetMs,
    maxLatencyMs: budgetMs,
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

const parseStrictInt = raw => (typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : Number.NaN);

const INT_FLAG_KEYS = Object.freeze({
  '--port': 'port',
  '--max-latency-ms': 'maxLatencyMs',
  '--timeout-ms': 'timeoutMs',
  '--failure-threshold': 'failureThreshold',
  '--prior-failures': 'priorFailures',
});

export function parseCliArgs(argv) {
  const options = {};
  const seen = new Set();
  let rehearseScenario = null;
  let rehearseSink = false;
  let sourceRevision;
  let policyVersion;
  let validTarget = null;

  const invalid = () => ({invalid: true, validTarget});

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (seen.has(arg)) return invalid();
    seen.add(arg);

    if (arg === '--rehearse-sink') {
      rehearseSink = true;
      continue;
    }
    if (arg === '--rehearse-failure') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        rehearseScenario = next;
        i += 1;
      } else {
        rehearseScenario = 'timeout';
      }
      continue;
    }

    const value = argv[i + 1];
    if (typeof value !== 'string' || value.startsWith('--')) return invalid();
    i += 1;

    if (arg === '--target') {
      options.target = value;
      validTarget = ALLOWED_TARGETS.has(value) ? value : null;
    } else if (arg === '--source-revision') {
      sourceRevision = value;
    } else if (arg === '--policy-version') {
      policyVersion = value;
    } else if (Object.hasOwn(INT_FLAG_KEYS, arg)) {
      options[INT_FLAG_KEYS[arg]] = parseStrictInt(value);
    } else {
      return invalid();
    }
  }

  if (rehearseScenario !== null) {
    return seen.size === 1 && ALLOWED_REHEARSAL_SCENARIOS.has(rehearseScenario)
      ? {rehearseScenario}
      : {invalid: true, validTarget: null};
  }
  if ((sourceRevision !== undefined) !== (policyVersion !== undefined)) return invalid();
  if (sourceRevision !== undefined) {
    if (!/^[a-f0-9]{40}\+sha256:[a-f0-9]{64}$/.test(sourceRevision)
        || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(policyVersion)) {
      return invalid();
    }
    options.expected = {sourceRevision, policyVersion};
  }
  if (rehearseSink) {
    if ((options.target ?? 'local') !== 'local') return invalid();
    options.alertSink = createFakeAlertSink().sink;
  }
  if (!normalizeOptions(options).valid) return invalid();

  return {options, validTarget: validTarget ?? 'local'};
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
  if (cli.invalid) {
    const failed = configResult(null, cli.validTarget, 'failed', 'invalid_config');
    process.stdout.write(`${JSON.stringify(failed.summary)}\n`);
    process.exitCode = failed.exitCode;
    return;
  }

  const enabled = process.env.ALERT_LAB_MONITOR_ENABLED === '1';
  const result = await runMonitor({...cli.options, enabled});
  process.stdout.write(`${JSON.stringify(result.summary)}\n`);
  process.exitCode = result.exitCode;
}

if (import.meta.main) await main();
