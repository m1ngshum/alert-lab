import {readFile} from 'node:fs/promises';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {presets} from '../../web/policy.js';
import {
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
import {runSmoke} from './smoke.mjs';

export const TOOL_REPLY_MAX_BYTES = maxOutputBytes - 1024;
export const SIMULATED_RATE_LIMIT = Object.freeze({
  limit: 30,
  periodMs: 60_000,
});

export const SCENARIO_IDS = Object.freeze([
  'mcp_smoke_and_example_replay',
  'representative_compare',
  'max_steps_replay_100',
  'max_steps_compare_100',
  'over_limit_steps_101',
  'invalid_schema_and_http_fixtures',
  'input_bytes_exact_1mib',
  'input_bytes_over_1mib',
  'output_cap_tool_reply_budget',
  'output_cap_worker_envelope_422',
  'simulated_shared_client_limiter',
]);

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
  'semantic_mismatch',
  'partial_data_leaked',
  'egress_blocked',
  'execution_error',
]);
const ALLOWED_REPORT_STATUSES = new Set(['ok', 'failed', 'invalid_args']);
const ALLOWED_FAILURE_CODES = new Set(['invalid_args', 'scenario_mismatch', 'egress_blocked']);

const LIMITS_KEYS = Object.freeze([
  'inputBytes',
  'toolReplyBytes',
  'workerOutputBytes',
  'combinedSteps',
  'simulatedRateLimitPerMinute',
]);
const SCENARIO_KEYS = Object.freeze([
  'scenario',
  'simulation',
  'passed',
  'expectedOutcome',
  'observedOutcome',
  'httpStatuses',
  'requests',
  'combinedSteps',
  'inputBytes',
  'outputBytes',
  'elapsedMs',
  'cpuMicros',
]);
const REPORT_KEYS = Object.freeze([
  'schema',
  'kind',
  'mode',
  'status',
  'failureCode',
  'networkEgress',
  'timingGate',
  'configuredLimits',
  'scenariosPassed',
  'scenariosTotal',
  'totalRequests',
  'totalInputBytes',
  'totalOutputBytes',
  'elapsedMs',
  'cpuMicros',
  'scenarios',
]);

const PRESET_EXPECTED_KINDS = Object.freeze(['observe', 'review', 'page', 'security', 'review']);
const PARTIAL_DATA_MARKERS = Object.freeze([
  '"report"',
  '"changes"',
  '"beforeTotals"',
  '"afterTotals"',
  '"structuredContent"',
  '# Alert Lab replay',
]);
const TOOL_OUTPUT_LIMIT_TEXT =
  'Evidence rejected or report exceeds the hosted output limit. Use the policy schema and a smaller sanitized suite.';
const WORKER_OUTPUT_LIMIT_ERROR = 'Report exceeds 512 KiB. Use a smaller suite.';
const WORKER_INPUT_LIMIT_ERROR = 'Request exceeds 1 MiB.';

const encoder = new TextEncoder();

class EgressBlockedError extends Error {
  constructor() {
    super('Offline validation forbids network egress.');
    this.egressBlocked = true;
  }
}

const isNonNegativeInt = (value, max = Number.MAX_SAFE_INTEGER) =>
  Number.isInteger(value) && value >= 0 && value <= max;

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

function validateConfiguredLimits(limits) {
  const frozen = freezeAllowlistedRecord(limits, LIMITS_KEYS, 'limits');
  if (frozen.inputBytes !== maxInputBytes
      || frozen.toolReplyBytes !== TOOL_REPLY_MAX_BYTES
      || frozen.workerOutputBytes !== maxOutputBytes
      || frozen.combinedSteps !== maxSteps
      || frozen.simulatedRateLimitPerMinute !== SIMULATED_RATE_LIMIT.limit) {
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
      || (frozen.passed && frozen.expectedOutcome !== frozen.observedOutcome)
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
      || frozen.networkEgress !== 'blocked'
      || frozen.timingGate !== 'advisory_only'
      || !Array.isArray(frozen.scenarios)
      || !isNonNegativeInt(frozen.elapsedMs)
      || !isNonNegativeInt(frozen.cpuMicros)) {
    throw new Error('Invalid offline validation report.');
  }

  const validatedScenarios = Object.freeze(frozen.scenarios.map(validateScenarioRecord));
  if (frozen.status === 'invalid_args') {
    if (frozen.failureCode !== 'invalid_args'
        || validatedScenarios.length !== 0
        || frozen.scenariosPassed !== 0
        || frozen.scenariosTotal !== 0
        || frozen.totalRequests !== 0
        || frozen.totalInputBytes !== 0
        || frozen.totalOutputBytes !== 0) {
      throw new Error('Invalid rejected-args report.');
    }
  } else {
    if (validatedScenarios.length !== SCENARIO_IDS.length) {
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

  return Object.freeze({
    ...frozen,
    configuredLimits: limits,
    scenarios: validatedScenarios,
  });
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
    async limit({key = 'unidentified'} = {}) {
      const bucketKey = String(key);
      const currentMs = now();
      const active = buckets.get(bucketKey);
      if (!active || currentMs - active.windowStartMs >= periodMs) {
        buckets.set(bucketKey, {windowStartMs: currentMs, count: 1});
        return {success: true};
      }
      active.count += 1;
      return {success: active.count <= limit};
    },
    inspectCount(key = 'unidentified') {
      const active = buckets.get(String(key));
      if (!active || now() - active.windowStartMs >= periodMs) return 0;
      return active.count;
    },
  });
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

export function buildInvalidArgsReport() {
  return validateOfflineReport({
    schema: 1,
    kind: 'mcp_m3_offline_validation',
    mode: 'offline_in_memory',
    status: 'invalid_args',
    failureCode: 'invalid_args',
    networkEgress: 'blocked',
    timingGate: 'advisory_only',
    configuredLimits: defaultConfiguredLimits(),
    scenariosPassed: 0,
    scenariosTotal: 0,
    totalRequests: 0,
    totalInputBytes: 0,
    totalOutputBytes: 0,
    elapsedMs: 0,
    cpuMicros: 0,
    scenarios: [],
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
    record(status, inBytes, outBytes) {
      requests += 1;
      inputBytes += inBytes;
      outputBytes += outBytes;
      if (Number.isInteger(status) && status >= 100 && status <= 599) {
        statuses.add(status);
      }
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

function measureBodyBytes(body) {
  if (body == null) return 0;
  if (typeof body === 'string') return encoder.encode(body).byteLength;
  if (body instanceof Uint8Array) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  return null;
}

function assertLocalUrlOnly(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new EgressBlockedError();
  }
  if (parsed.origin !== 'https://localhost' || parsed.username || parsed.password) {
    throw new EgressBlockedError();
  }
  return parsed;
}

async function invokeInMemoryWorker(workerImpl, env, collector, input, init = {}, knownInputBytes = null) {
  const rawUrl = input instanceof Request ? input.url : String(input);
  assertLocalUrlOnly(rawUrl);

  let measuredIn = knownInputBytes;
  if (measuredIn === null) {
    if (init.body !== undefined) {
      measuredIn = measureBodyBytes(init.body);
    } else if (input instanceof Request) {
      const clonedBytes = new Uint8Array(await input.clone().arrayBuffer());
      measuredIn = clonedBytes.byteLength;
    } else {
      measuredIn = 0;
    }
  }
  if (measuredIn === null) {
    throw new Error('Streaming request requires explicit byte count.');
  }

  const req = input instanceof Request && Object.keys(init).length === 0
    ? input
    : new Request(input, init);
  if (!req.headers.has('host')) req.headers.set('host', 'localhost');

  const response = await workerImpl.fetch(req, env, {waitUntil() {}});
  if (!response || typeof response.status !== 'number') {
    throw new Error('Invalid Worker response.');
  }
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel?.().catch(() => {});
    throw new EgressBlockedError();
  }

  const outBytes = new Uint8Array(await response.arrayBuffer());
  collector.record(response.status, measuredIn, outBytes.byteLength);
  return new Response(outBytes.byteLength ? outBytes : null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function connectInMemoryClient(workerImpl, env, collector, extraHeaders = {}) {
  const getTasks = [];
  const localFetch = (input, init = {}) => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init.headers) {
      for (const [k, v] of new Headers(init.headers).entries()) headers.set(k, v);
    }
    for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
    const method = String(init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const task = invokeInMemoryWorker(workerImpl, env, collector, input, {...init, headers});
    if (method === 'GET') {
      getTasks.push(task);
      task.catch(() => {});
    }
    return task;
  };

  const client = new Client(
    {name: 'alert-evidence-review-offline-validator', version: '0.1.0'},
    {
      enforceStrictCapabilities: true,
      listMaxPages: 1,
      versionNegotiation: {mode: 'legacy'},
    }
  );
  const transport = new StreamableHTTPClientTransport(new URL('https://localhost/mcp'), {
    fetch: localFetch,
    requestInit: {redirect: 'manual'},
    reconnectionOptions: {
      maxReconnectionDelay: 1000,
      initialReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
      maxRetries: 0,
    },
  });

  try {
    await client.connect(transport);
    if (getTasks.length === 0) {
      await new Promise(resolve => setImmediate(resolve));
    }
    if (getTasks.length > 0) {
      await Promise.allSettled(getTasks);
    }
  } catch (error) {
    await Promise.allSettled([...getTasks, client.close(), transport.close()]);
    throw error;
  }

  return {
    client,
    async settleAndClose() {
      await Promise.allSettled([...getTasks, client.close(), transport.close()]);
    },
  };
}

function hasPartialDataLeak(serialized, forbiddenStrings = []) {
  for (const marker of PARTIAL_DATA_MARKERS) {
    if (serialized.includes(marker)) return true;
  }
  for (const forbidden of forbiddenStrings) {
    if (forbidden && serialized.includes(forbidden)) return true;
  }
  return false;
}

function classifyMcpToolRefusal(toolResponse, {expectedSubstring, forbiddenStrings = []}) {
  if (!toolResponse || toolResponse.isError !== true) return 'unexpected_accept';
  if (toolResponse.structuredContent !== undefined) return 'partial_data_leaked';
  if (!Array.isArray(toolResponse.content)
      || toolResponse.content.length !== 1
      || toolResponse.content[0]?.type !== 'text'
      || typeof toolResponse.content[0]?.text !== 'string') {
    return 'partial_data_leaked';
  }
  const text = toolResponse.content[0].text;
  if (hasPartialDataLeak(text, forbiddenStrings)) return 'partial_data_leaked';
  if (expectedSubstring && !text.includes(expectedSubstring)) return 'semantic_mismatch';
  return 'mcp_tool_error';
}

function classifyHttpRefusal(status, bodyText, {expectedStatus, expectedError = null, rawText = null, forbiddenStrings = []}) {
  if (status >= 200 && status < 300) return 'unexpected_accept';
  if (status !== expectedStatus) return 'unexpected_status';
  if (hasPartialDataLeak(bodyText, forbiddenStrings)) return 'partial_data_leaked';
  if (rawText !== null) {
    return bodyText === rawText ? 'http_rejected' : 'semantic_mismatch';
  }
  if (expectedError !== null) {
    try {
      const parsed = JSON.parse(bodyText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length !== 1 || parsed.error !== expectedError) {
        return 'semantic_mismatch';
      }
    } catch {
      return 'semantic_mismatch';
    }
  }
  return 'http_rejected';
}

function parseRpcPayload(contentType, text) {
  const lower = String(contentType ?? '').toLowerCase();
  if (lower.includes('application/json')) return JSON.parse(text);
  if (lower.includes('text/event-stream')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart());
    if (dataLines.length !== 1) throw new Error('Expected single SSE JSON-RPC message.');
    return JSON.parse(dataLines[0]);
  }
  throw new Error('Unexpected MCP response content-type.');
}

function buildCompactSuite(caseCount, stepsPerCase, presetOffset = 0, includeExpectation = true) {
  return {
    schemaVersion: 1,
    cases: Array.from({length: caseCount}, (_, c) => ({
      id: `case-${String(c + 1).padStart(2, '0')}`,
      steps: Array.from({length: stepsPerCase}, (_, s) => {
        const index = (c + s + presetOffset) % presets.length;
        const step = {evidence: structuredClone(presets[index].data)};
        if (includeExpectation) step.expectedKind = PRESET_EXPECTED_KINDS[index];
        return step;
      }),
    })),
  };
}

function buildVerboseSuite(caseCount) {
  const noisyEvidence = {
    rate: 55,
    success: 98.2,
    latency: 900,
    cpu: 82,
    memory: 81,
    rejection: 'unknown',
    downstream: 'unknown',
    security: 'suspicious',
    classifier: 'uncertain',
    consistency: 'conflicting',
    samples: false,
    logs: false,
    metrics: true,
    journeys: true,
    rechecks: 3,
  };
  return {
    schemaVersion: 1,
    cases: Array.from({length: caseCount}, (_, i) => ({
      id: `v${String(i).padStart(3, '0')}${'-'.repeat(196)}`,
      steps: [{evidence: noisyEvidence, expectedKind: 'observe'}],
    })),
  };
}

function makeDirectRpcBytes(rpcObject) {
  return encoder.encode(JSON.stringify(rpcObject));
}

function postJsonRequest(body, headers = {}) {
  return new Request('https://localhost/mcp', {
    method: 'POST',
    headers: {
      host: 'localhost',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body,
  });
}

async function executeTimedScenario({
  scenario,
  simulation = 'in_memory_worker',
  expectedOutcome,
  combinedSteps,
  collector,
  run,
}) {
  collector.reset();
  const wallStart = performance.now();
  const cpuStart = process.cpuUsage();
  let observedOutcome = 'execution_error';
  try {
    observedOutcome = await run();
  } catch (error) {
    observedOutcome = error?.egressBlocked === true ? 'egress_blocked' : 'execution_error';
  }
  const cpu = process.cpuUsage(cpuStart);
  const elapsedMs = Math.max(0, Math.round(performance.now() - wallStart));
  const cpuMicros = Math.max(0, cpu.user + cpu.system);
  const metrics = collector.snapshot();
  return validateScenarioRecord({
    scenario,
    simulation,
    passed: observedOutcome === expectedOutcome,
    expectedOutcome,
    observedOutcome,
    httpStatuses: metrics.httpStatuses,
    requests: metrics.requests,
    combinedSteps,
    inputBytes: metrics.inputBytes,
    outputBytes: metrics.outputBytes,
    elapsedMs,
    cpuMicros,
  });
}

export async function runOfflineValidation({workerImpl = worker} = {}) {
  if (!workerImpl || typeof workerImpl.fetch !== 'function') {
    throw new Error('Invalid Worker implementation.');
  }

  const totalWallStart = performance.now();
  const totalCpuStart = process.cpuUsage();

  const http400Example = JSON.parse(
    await readFile(new URL('../../examples/http400/replay.json', import.meta.url), 'utf8')
  );
  const policyMeta = policyDocument();
  const expectedIdentity = {
    sourceRevision: policyMeta.sourceRevision,
    policyVersion: policyMeta.policyVersion,
  };
  const baseEnv = {
    ALLOWED_HOSTS: 'localhost',
    RATE_LIMITER: {limit: async () => ({success: true})},
  };

  const collector = createMetricsCollector();
  const scenarios = [];
  let sharedSession = null;

  try {
    // 1. Representative MCP discovery, policy read, 7 review cases (runSmoke), and examples/http400/replay.json
    scenarios.push(await executeTimedScenario({
      scenario: 'mcp_smoke_and_example_replay',
      expectedOutcome: 'semantic_ok',
      combinedSteps: countSteps(http400Example),
      collector,
      run: async () => {
        sharedSession = await connectInMemoryClient(workerImpl, baseEnv, collector);
        const scratchReceipt = {checks: []};
        try {
          await runSmoke(sharedSession.client, scratchReceipt, expectedIdentity);
        } catch {
          return 'semantic_mismatch';
        }
        if (scratchReceipt.checks.length !== 7) return 'semantic_mismatch';

        const exampleReply = await sharedSession.client.callTool({
          name: 'replay_evidence',
          arguments: {suite: http400Example},
        });
        if (exampleReply.isError) return 'unexpected_status';
        const structured = exampleReply.structuredContent;
        const totals = structured?.report?.totals;
        const kinds = structured?.report?.cases?.map(item => item.steps?.[0]?.decision?.kind);
        if (structured?.sourceRevision !== expectedIdentity.sourceRevision
            || structured?.policyVersion !== expectedIdentity.policyVersion
            || totals?.steps !== 4
            || totals?.passed !== 4
            || totals?.failed !== 0
            || totals?.unasserted !== 0
            || JSON.stringify(kinds) !== JSON.stringify(['observe', 'page', 'review', 'security'])
            || collector.snapshot().requests !== 14) {
          return 'semantic_mismatch';
        }
        return 'semantic_ok';
      },
    }));

    const ensureClient = async () => {
      if (!sharedSession) {
        const discard = createMetricsCollector();
        sharedSession = await connectInMemoryClient(workerImpl, baseEnv, discard);
      }
      return sharedSession.client;
    };

    // 2. Representative before/after comparison on examples/http400/replay.json (4 + 4 = 8 combined steps)
    const afterExample = structuredClone(http400Example);
    afterExample.cases[0].steps[0].evidence.rate = 1.5;
    afterExample.cases[0].steps[0].expectedKind = 'resolved';
    afterExample.cases[2].steps[0].evidence.journeys = true;
    afterExample.cases[2].steps[0].expectedKind = 'observe';
    afterExample.cases[3].steps[0].evidence.security = 'confirmed';
    afterExample.cases[3].steps[0].expectedKind = 'page';

    scenarios.push(await executeTimedScenario({
      scenario: 'representative_compare',
      expectedOutcome: 'semantic_ok',
      combinedSteps: countSteps(http400Example) + countSteps(afterExample),
      collector,
      run: async () => {
        const client = await ensureClient();
        const result = await client.callTool({
          name: 'compare_replays',
          arguments: {before: http400Example, after: afterExample},
        });
        if (result.isError) return 'unexpected_status';
        const data = result.structuredContent;
        const afterKinds = data?.changes?.map(item => item.afterDecision?.kind);
        if (data?.beforeTotals?.steps !== 4
            || data?.afterTotals?.steps !== 4
            || data?.afterTotals?.passed !== 4
            || data?.changes?.length !== 3
            || JSON.stringify(afterKinds) !== JSON.stringify(['resolved', 'observe', 'page'])
            || typeof data?.alignment !== 'string'
            || !data.alignment.includes('does not establish chronological equivalence')) {
          return 'semantic_mismatch';
        }
        return 'semantic_ok';
      },
    }));

    // 3. Maximum supported compact replay (100 combined steps === maxSteps)
    const compactReplay100 = buildCompactSuite(10, 10, 0, true);
    scenarios.push(await executeTimedScenario({
      scenario: 'max_steps_replay_100',
      expectedOutcome: 'semantic_ok',
      combinedSteps: countSteps(compactReplay100),
      collector,
      run: async () => {
        if (countSteps(compactReplay100) !== maxSteps || !replaySchema.safeParse({suite: compactReplay100}).success) {
          return 'semantic_mismatch';
        }
        const client = await ensureClient();
        const result = await client.callTool({
          name: 'replay_evidence',
          arguments: {suite: compactReplay100},
        });
        if (result.isError) return 'unexpected_status';
        const report = result.structuredContent?.report;
        if (report?.totals?.steps !== 100
            || report?.totals?.passed !== 100
            || report?.totals?.failed !== 0
            || report?.totals?.unasserted !== 0) {
          return 'semantic_mismatch';
        }
        const counts = {observe: 0, review: 0, page: 0, security: 0};
        for (const item of report.cases) {
          for (const step of item.steps) {
            if (!step.passed || !Object.hasOwn(counts, step.decision?.kind)) return 'semantic_mismatch';
            counts[step.decision.kind] += 1;
          }
        }
        if (counts.observe !== 20 || counts.review !== 40 || counts.page !== 20 || counts.security !== 20) {
          return 'semantic_mismatch';
        }
        return 'semantic_ok';
      },
    }));

    // 4. Maximum supported compact compare (50 + 50 = 100 combined steps === maxSteps, plus asymmetric 99 + 1 schema check)
    const compareBefore50 = buildCompactSuite(10, 5, 0, true);
    const compareAfter50 = buildCompactSuite(10, 5, 1, true);
    const asymmetric99 = buildCompactSuite(99, 1, 0, false);
    const asymmetric1 = buildCompactSuite(1, 1, 1, false);
    scenarios.push(await executeTimedScenario({
      scenario: 'max_steps_compare_100',
      expectedOutcome: 'semantic_ok',
      combinedSteps: countSteps(compareBefore50) + countSteps(compareAfter50),
      collector,
      run: async () => {
        if (countSteps(compareBefore50) + countSteps(compareAfter50) !== maxSteps
            || !compareSchema.safeParse({before: compareBefore50, after: compareAfter50}).success
            || !compareSchema.safeParse({before: asymmetric99, after: asymmetric1}).success) {
          return 'semantic_mismatch';
        }
        const client = await ensureClient();
        const result = await client.callTool({
          name: 'compare_replays',
          arguments: {before: compareBefore50, after: compareAfter50},
        });
        if (result.isError) return 'unexpected_status';
        const data = result.structuredContent;
        if (data?.beforeTotals?.steps !== 50
            || data?.afterTotals?.steps !== 50
            || data?.beforeTotals?.passed !== 50
            || data?.afterTotals?.passed !== 50
            || data?.changes?.length !== 50
            || !data.changes.every(change => change.kind === 'changed' && change.afterPassed === true)) {
          return 'semantic_mismatch';
        }
        return 'semantic_ok';
      },
    }));

    // 5. Just-over-limit 101 combined steps for both replay_evidence (101) and compare_replays (51 + 50)
    const replay101 = structuredClone(compactReplay100);
    replay101.cases[9].steps.push({evidence: structuredClone(presets[0].data), expectedKind: 'observe'});
    const compareBefore51 = structuredClone(compareBefore50);
    compareBefore51.cases[9].steps.push({evidence: structuredClone(presets[0].data), expectedKind: 'observe'});
    scenarios.push(await executeTimedScenario({
      scenario: 'over_limit_steps_101',
      expectedOutcome: 'mcp_tool_error',
      combinedSteps: countSteps(replay101),
      collector,
      run: async () => {
        if (countSteps(replay101) !== maxSteps + 1
            || countSteps(compareBefore51) + countSteps(compareAfter50) !== maxSteps + 1
            || replaySchema.safeParse({suite: replay101}).success
            || compareSchema.safeParse({before: compareBefore51, after: compareAfter50}).success) {
          return 'unexpected_accept';
        }
        const client = await ensureClient();
        const replayRes = await client.callTool({name: 'replay_evidence', arguments: {suite: replay101}});
        const replayCheck = classifyMcpToolRefusal(replayRes, {
          expectedSubstring: 'Hosted calls support at most 100 combined steps.',
          forbiddenStrings: ['case-01', 'case-10'],
        });
        if (replayCheck !== 'mcp_tool_error') return replayCheck;

        const compareRes = await client.callTool({
          name: 'compare_replays',
          arguments: {before: compareBefore51, after: compareAfter50},
        });
        const compareCheck = classifyMcpToolRefusal(compareRes, {
          expectedSubstring: 'Hosted calls support at most 100 combined steps.',
          forbiddenStrings: ['case-01', 'case-10'],
        });
        if (compareCheck !== 'mcp_tool_error') return compareCheck;
        if (!collector.snapshot().httpStatuses.every(code => code === 200)) return 'unexpected_status';
        return 'mcp_tool_error';
      },
    }));

    // 6. Invalid schema fixtures (HTTP 200 + MCP tool refusal, no partial data) and HTTP boundary rejections
    scenarios.push(await executeTimedScenario({
      scenario: 'invalid_schema_and_http_fixtures',
      expectedOutcome: 'mixed_refusals_verified',
      combinedSteps: 2,
      collector,
      run: async () => {
        const sentinel = 'SENTINEL_OFFLINE_DO_NOT_ECHO';
        const client = await ensureClient();
        const baseOne = buildCompactSuite(1, 1, 0, true);

        const withSecretKey = structuredClone(baseOne);
        withSecretKey.cases[0].steps[0].evidence.apiKey = sentinel;
        const badRange = structuredClone(baseOne);
        badRange.cases[0].steps[0].evidence.latency = 10_001;
        const duplicateIds = buildCompactSuite(2, 1, 0, true);
        duplicateIds.cases[1].id = duplicateIds.cases[0].id;
        const unsafeUrlId = structuredClone(baseOne);
        unsafeUrlId.cases[0].id = `https://example.invalid/${sentinel}`;

        for (const [invalidSuite, expectedSubstring] of [
          [withSecretKey, 'Unrecognized key: "apiKey"'],
          [badRange, '<=10000'],
          [duplicateIds, 'Case IDs must be unique.'],
          [unsafeUrlId, 'Invalid string'],
        ]) {
          if (replaySchema.safeParse({suite: invalidSuite}).success) return 'unexpected_accept';
          const toolRes = await client.callTool({name: 'replay_evidence', arguments: {suite: invalidSuite}});
          const verdict = classifyMcpToolRefusal(toolRes, {
            expectedSubstring,
            forbiddenStrings: [sentinel, 'case-01'],
          });
          if (verdict !== 'mcp_tool_error') return verdict;
        }

        const httpChecks = [
          [
            postJsonRequest('{}'),
            {...baseEnv, ALLOWED_HOSTS: 'other.invalid'},
            403,
            'Host not allowed.',
          ],
          [
            postJsonRequest('{}', {origin: `https://evil.invalid`}),
            baseEnv,
            403,
            'Origin not allowed.',
          ],
          [
            new Request('https://localhost/mcp', {method: 'PUT', headers: {host: 'localhost'}}),
            baseEnv,
            405,
            'Use stateless MCP POST requests.',
          ],
          [
            postJsonRequest('{}', {'content-encoding': 'gzip'}),
            baseEnv,
            415,
            'Compressed bodies are unsupported.',
          ],
          [
            new Request('https://localhost/mcp', {
              method: 'POST',
              headers: {host: 'localhost', 'content-type': 'text/plain'},
              body: sentinel,
            }),
            baseEnv,
            415,
            'JSON content type required.',
          ],
          [
            postJsonRequest(`{"malformed":"${sentinel}`),
            baseEnv,
            400,
            'Malformed JSON.',
          ],
          [
            postJsonRequest('[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]'),
            baseEnv,
            400,
            'JSON-RPC batches are unsupported.',
          ],
          [
            postJsonRequest('{}'),
            {ALLOWED_HOSTS: 'localhost'},
            503,
            'Rate limiter unavailable.',
          ],
        ];

        for (const [req, reqEnv, expectedStatus, expectedError] of httpChecks) {
          const res = await invokeInMemoryWorker(workerImpl, reqEnv, collector, req);
          const text = await res.text();
          const verdict = classifyHttpRefusal(res.status, text, {
            expectedStatus,
            expectedError,
            forbiddenStrings: [sentinel],
          });
          if (verdict !== 'http_rejected') return verdict;
        }
        return 'mixed_refusals_verified';
      },
    }));

    // 7. Exact 1 MiB (1,048,576 UTF-8 bytes) valid request using multibyte UTF-8 so string.length < maxInputBytes
    scenarios.push(await executeTimedScenario({
      scenario: 'input_bytes_exact_1mib',
      expectedOutcome: 'semantic_ok',
      combinedSteps: 1,
      collector,
      run: async () => {
        const multibyteId = '€'.repeat(100_000);
        const rpc = {
          jsonrpc: '2.0',
          id: multibyteId,
          method: 'tools/call',
          params: {
            name: 'replay_evidence',
            arguments: {suite: buildCompactSuite(1, 1, 0, true)},
          },
        };
        const prefix = JSON.stringify(rpc);
        const prefixBytes = encoder.encode(prefix).byteLength;
        const exactText = prefix + ' '.repeat(maxInputBytes - prefixBytes);
        const exactBytes = encoder.encode(exactText);
        if (exactBytes.byteLength !== maxInputBytes || exactText.length >= maxInputBytes) {
          return 'semantic_mismatch';
        }
        const res = await invokeInMemoryWorker(
          workerImpl,
          baseEnv,
          collector,
          postJsonRequest(exactBytes),
          {},
          exactBytes.byteLength
        );
        if (res.status !== 200) return 'unexpected_status';
        const parsed = parseRpcPayload(res.headers.get('content-type'), await res.text());
        const report = parsed?.result?.structuredContent?.report;
        if (parsed?.id !== multibyteId
            || parsed?.result?.isError
            || report?.totals?.steps !== 1
            || report?.totals?.passed !== 1
            || report?.cases?.[0]?.steps?.[0]?.decision?.kind !== 'observe') {
          return 'semantic_mismatch';
        }
        return 'semantic_ok';
      },
    }));

    // 8. Just-over-limit 1,048,577 UTF-8 bytes (multibyte UTF-8 where string.length === 349,827 < maxInputBytes) + Content-Length 413
    scenarios.push(await executeTimedScenario({
      scenario: 'input_bytes_over_1mib',
      expectedOutcome: 'http_rejected',
      combinedSteps: 1,
      collector,
      run: async () => {
        const baseObj = {
          jsonrpc: '2.0',
          id: '',
          method: 'tools/call',
          params: {
            name: 'replay_evidence',
            arguments: {suite: buildCompactSuite(1, 1, 0, true)},
          },
        };
        const emptyBytes = encoder.encode(JSON.stringify(baseObj)).byteLength;
        const needed = maxInputBytes + 1 - emptyBytes;
        const euros = Math.floor(needed / 3);
        const rem = needed - euros * 3;
        baseObj.id = '€'.repeat(euros) + 'a'.repeat(rem);
        const overText = JSON.stringify(baseObj);
        const overBytes = encoder.encode(overText);
        if (overBytes.byteLength !== maxInputBytes + 1 || overText.length >= maxInputBytes) {
          return 'semantic_mismatch';
        }

        // Streamed multibyte UTF-8 body without Content-Length header must cancel stream and reject at 1,048,577 UTF-8 bytes
        let streamCancelled = false;
        let pullCount = 0;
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
            streamCancelled = true;
          },
        }, {highWaterMark: 0});
        const streamReq = new Request('https://localhost/mcp', {
          method: 'POST',
          headers: {
            host: 'localhost',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: stream,
          duplex: 'half',
        });
        const streamRes = await invokeInMemoryWorker(
          workerImpl,
          baseEnv,
          collector,
          streamReq,
          {},
          overBytes.byteLength
        );
        const streamVerdict = classifyHttpRefusal(streamRes.status, await streamRes.text(), {
          expectedStatus: 413,
          expectedError: WORKER_INPUT_LIMIT_ERROR,
          forbiddenStrings: ['case-01'],
        });
        if (streamVerdict !== 'http_rejected') return streamVerdict;
        if (!streamCancelled || pullCount > 2) return 'semantic_mismatch';

        // Declared Content-Length: maxInputBytes + 1 must also reject with 413
        const headerReq = postJsonRequest('{}', {'content-length': String(maxInputBytes + 1)});
        const headerRes = await invokeInMemoryWorker(workerImpl, baseEnv, collector, headerReq, {}, 2);
        return classifyHttpRefusal(headerRes.status, await headerRes.text(), {
          expectedStatus: 413,
          expectedError: WORKER_INPUT_LIMIT_ERROR,
        });
      },
    }));

    // 9. Inner MCP toolResult reply budget (maxOutputBytes - 1024 = 523,264 bytes): schema-valid 100-step verbose suite rejected over HTTP 200
    const verbose100 = buildVerboseSuite(100);
    scenarios.push(await executeTimedScenario({
      scenario: 'output_cap_tool_reply_budget',
      expectedOutcome: 'mcp_tool_error',
      combinedSteps: countSteps(verbose100),
      collector,
      run: async () => {
        if (countSteps(verbose100) !== maxSteps || !replaySchema.safeParse({suite: verbose100}).success) {
          return 'semantic_mismatch';
        }
        const rawData = replayEvidence({suite: verbose100});
        const rawReplyBytes = encoder.encode(
          JSON.stringify({content: [{type: 'text', text: JSON.stringify(rawData)}], structuredContent: rawData})
        ).byteLength;
        if (rawReplyBytes <= TOOL_REPLY_MAX_BYTES) return 'semantic_mismatch';

        const directTool = toolResult(replayEvidence, {suite: verbose100});
        const directCheck = classifyMcpToolRefusal(directTool, {
          expectedSubstring: TOOL_OUTPUT_LIMIT_TEXT,
          forbiddenStrings: ['v000---'],
        });
        if (directCheck !== 'mcp_tool_error') return directCheck;

        const client = await ensureClient();
        const mcpRes = await client.callTool({name: 'replay_evidence', arguments: {suite: verbose100}});
        const mcpCheck = classifyMcpToolRefusal(mcpRes, {
          expectedSubstring: TOOL_OUTPUT_LIMIT_TEXT,
          forbiddenStrings: ['v000---'],
        });
        if (mcpCheck !== 'mcp_tool_error') return mcpCheck;
        const snap = collector.snapshot();
        if (snap.requests !== 1 || snap.httpStatuses[0] !== 200 || snap.outputBytes >= 1024) {
          return 'partial_data_leaked';
        }
        return 'mcp_tool_error';
      },
    }));

    // 10. Outer Worker 512 KiB HTTP envelope guard (maxOutputBytes = 524,288 bytes -> HTTP 422) when toolResult passes (<= 523,264 bytes)
    const verbose88 = buildVerboseSuite(88);
    scenarios.push(await executeTimedScenario({
      scenario: 'output_cap_worker_envelope_422',
      expectedOutcome: 'http_rejected',
      combinedSteps: countSteps(verbose88),
      collector,
      run: async () => {
        const directTool = toolResult(replayEvidence, {suite: verbose88});
        const directReplyBytes = encoder.encode(JSON.stringify(directTool)).byteLength;
        if (directTool.isError || directReplyBytes > TOOL_REPLY_MAX_BYTES) {
          return 'semantic_mismatch';
        }

        const envelopeRpcBytes = makeDirectRpcBytes({
          jsonrpc: '2.0',
          id: `rpc-${'0'.repeat(3000)}`,
          method: 'tools/call',
          params: {name: 'replay_evidence', arguments: {suite: verbose88}},
        });
        const res = await invokeInMemoryWorker(
          workerImpl,
          baseEnv,
          collector,
          postJsonRequest(envelopeRpcBytes),
          {},
          envelopeRpcBytes.byteLength
        );
        return classifyHttpRefusal(res.status, await res.text(), {
          expectedStatus: 422,
          expectedError: WORKER_OUTPUT_LIMIT_ERROR,
          forbiddenStrings: ['v000---', 'rpc-0000'],
        });
      },
    }));

    // 11. Simulated shared-client rate limiter (30 requests / 60s per client key; explicitly simulated single-bucket model)
    scenarios.push(await executeTimedScenario({
      scenario: 'simulated_shared_client_limiter',
      simulation: 'simulated_rate_limiter',
      expectedOutcome: 'simulated_limiter_enforced',
      combinedSteps: 2,
      collector,
      run: async () => {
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

        // Two full 13-request MCP smoke runs sharing one NAT IP consume 26 / 30 tokens
        for (let runIndex = 0; runIndex < 2; runIndex += 1) {
          const session = await connectInMemoryClient(workerImpl, limiterEnv, collector, {
            'cf-connecting-ip': sharedKey,
          });
          try {
            const receipt = {checks: []};
            await runSmoke(session.client, receipt, expectedIdentity);
            if (receipt.checks.length !== 7) return 'semantic_mismatch';
          } finally {
            await session.settleAndClose();
          }
        }
        if (limiter.inspectCount(sharedKey) !== 26) return 'semantic_mismatch';

        const singleCallBytes = makeDirectRpcBytes({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {name: 'replay_evidence', arguments: {suite: buildCompactSuite(1, 1, 0, true)}},
        });
        const sendReplayAs = async clientIp => invokeInMemoryWorker(
          workerImpl,
          limiterEnv,
          collector,
          postJsonRequest(singleCallBytes, {'cf-connecting-ip': clientIp}),
          {},
          singleCallBytes.byteLength
        );

        // Requests 27..30 on sharedKey succeed (HTTP 200)
        for (let n = 27; n <= 30; n += 1) {
          const okRes = await sendReplayAs(sharedKey);
          if (okRes.status !== 200) return 'unexpected_status';
          const parsed = parseRpcPayload(okRes.headers.get('content-type'), await okRes.text());
          if (parsed?.result?.isError || parsed?.result?.structuredContent?.report?.totals?.passed !== 1) {
            return 'semantic_mismatch';
          }
        }

        // Request 31 on sharedKey is throttled with HTTP 429 and Retry-After: 60
        const throttled = await sendReplayAs(sharedKey);
        const throttledVerdict = classifyHttpRefusal(throttled.status, await throttled.text(), {
          expectedStatus: 429,
          rawText: 'Request limit exceeded.',
          forbiddenStrings: [sharedKey, 'case-01'],
        });
        if (throttledVerdict !== 'http_rejected') return throttledVerdict;
        if (throttled.headers.get('retry-after') !== '60') return 'semantic_mismatch';

        // Independent client IP in the same window remains unaffected
        const independentRes = await sendReplayAs(otherKey);
        if (independentRes.status !== 200) return 'unexpected_status';
        const independentRpc = parseRpcPayload(independentRes.headers.get('content-type'), await independentRes.text());
        if (independentRpc?.result?.isError || independentRpc?.result?.structuredContent?.report?.totals?.passed !== 1) {
          return 'semantic_mismatch';
        }

        // At +59,999 ms sharedKey is still throttled; at +60,000 ms window resets and succeeds
        nowMs += 59_999;
        const stillThrottled = await sendReplayAs(sharedKey);
        if (stillThrottled.status !== 429) return 'unexpected_accept';

        nowMs += 1;
        const recoveredRes = await sendReplayAs(sharedKey);
        if (recoveredRes.status !== 200) return 'unexpected_status';
        const recoveredRpc = parseRpcPayload(recoveredRes.headers.get('content-type'), await recoveredRes.text());
        if (recoveredRpc?.result?.isError || recoveredRpc?.result?.structuredContent?.report?.totals?.passed !== 1) {
          return 'semantic_mismatch';
        }
        return 'simulated_limiter_enforced';
      },
    }));
  } finally {
    if (sharedSession) {
      await sharedSession.settleAndClose();
    }
  }

  const totalCpu = process.cpuUsage(totalCpuStart);
  const elapsedMs = Math.max(0, Math.round(performance.now() - totalWallStart));
  const cpuMicros = Math.max(0, totalCpu.user + totalCpu.system);

  const scenariosPassed = scenarios.filter(item => item.passed).length;
  const hasEgressFailure = scenarios.some(item => item.observedOutcome === 'egress_blocked');
  const allPassed = scenariosPassed === SCENARIO_IDS.length;
  const status = allPassed ? 'ok' : 'failed';
  const failureCode = allPassed ? null : hasEgressFailure ? 'egress_blocked' : 'scenario_mismatch';

  const report = validateOfflineReport({
    schema: 1,
    kind: 'mcp_m3_offline_validation',
    mode: 'offline_in_memory',
    status,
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

  return Object.freeze({
    report,
    exitCode: allPassed ? 0 : 1,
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
    throw new EgressBlockedError();
  };

  if (process.argv.length > 2) {
    const rejected = buildInvalidArgsReport();
    process.stdout.write(`${JSON.stringify(rejected)}\n`);
    process.exitCode = 2;
    return;
  }

  const {report, exitCode} = await runOfflineValidation();
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exitCode = exitCode;
}

if (import.meta.main) await main();
