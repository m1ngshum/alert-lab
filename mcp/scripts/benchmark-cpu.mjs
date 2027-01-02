import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cases} from '../review/cases.mjs';
import {markdown, replay} from '../../web/replay.js';
import {policyVersion} from '../../web/policy.js';
import {maxOutputBytes} from '../src/evidence.js';
import worker from '../src/worker.js';

const hostname = 'localhost';
const protocolVersion = '2025-03-26';
const headers = {
  host: hostname,
  'mcp-protocol-version': protocolVersion,
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream'
};
const env = {ALLOWED_HOSTS: hostname, RATE_LIMITER: {limit: async () => ({success: true})}};
const context = {waitUntil() {}};
const warmupRequests = 100;
const batches = 9;
const requestsPerBatch = 40;

function requestBody(id, method, params) {
  return JSON.stringify({jsonrpc: '2.0', id, method, params});
}

function repeatSteps(suite, count) {
  const [example] = suite.cases;
  return {
    ...suite,
    cases: [{...example, steps: Array.from({length: count}, () => example.steps[0])}]
  };
}

function replayCase(name, example, count) {
  const suite = repeatSteps(example.input.suite, count);
  const report = replay(suite);
  return {
    name,
    steps: count,
    body: requestBody(name, 'tools/call', {name: example.tool, arguments: {suite}}),
    verify(result) {
      assert.deepEqual(result.report, report);
      assert.equal(result.markdown, markdown(report));
      assert.ok(report.cases[0].steps.every(step => step.decision.kind === example.expectedKind));
    }
  };
}

function comparisonCase(name, example, count) {
  const before = repeatSteps(example.input.before, count);
  const after = repeatSteps(example.input.after, count);
  const beforeReport = replay(before);
  const afterReport = replay(after);
  return {
    name,
    steps: count * 2,
    body: requestBody(name, 'tools/call', {name: example.tool, arguments: {before, after}}),
    verify(result) {
      assert.deepEqual(result.beforeTotals, beforeReport.totals);
      assert.deepEqual(result.afterTotals, afterReport.totals);
      assert.equal(result.changes.length, count);
      for (const [stepIndex, change] of result.changes.entries()) {
        assert.equal(change.id, before.cases[0].id);
        assert.equal(change.stepIndex, stepIndex);
        assert.equal(change.kind, 'changed');
        assert.deepEqual(change.changedFields, [{field: 'cpu', before: 35, after: 94}]);
        assert.deepEqual(change.beforeDecision, beforeReport.cases[0].steps[stepIndex].decision);
        assert.deepEqual(change.afterDecision, afterReport.cases[0].steps[stepIndex].decision);
        assert.equal(change.afterDecision.kind, example.expectedKind);
      }
    }
  };
}

export function benchmarkCases() {
  const normal = cases.positive.find(item => item.expectedKind === 'observe');
  const sparse = cases.positive.find(item => item.expectedKind === 'review');
  const comparison = cases.positive.find(item => item.tool === 'compare_replays');
  return [
    {
      name: 'ping',
      steps: 0,
      body: requestBody('ping', 'ping'),
      verify: result => assert.deepEqual(result, {})
    },
    replayCase('replay', normal, 1),
    comparisonCase('comparison', comparison, 1),
    replayCase('replay-100', sparse, 100),
    comparisonCase('comparison-100', comparison, 50)
  ];
}

function makeRequest(scenario) {
  return new Request(`https://${hostname}/mcp`, {method: 'POST', headers, body: scenario.body});
}

async function complete(request) {
  const response = await worker.fetch(request, env, context);
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    body: await response.text()
  };
}

export function requestOnce(scenario) {
  return complete(makeRequest(scenario));
}

export function verifyCompleted(scenario, response) {
  assert.equal(response.status, 200, scenario.name);
  assert.match(response.contentType, /^text\/event-stream\b/i);
  assert.ok(Buffer.byteLength(response.body) <= maxOutputBytes);
  const event = /^event: message\r?\ndata: (.+)\r?\n\r?\n$/.exec(response.body);
  assert.ok(event, 'Expected one complete MCP message event');
  const message = JSON.parse(event[1]);
  assert.equal(message.jsonrpc, '2.0');
  assert.equal(message.id, scenario.name);
  assert.equal(message.error, undefined);
  if (scenario.steps === 0) {
    scenario.verify(message.result);
    return;
  }
  const {isError, content, structuredContent} = message.result;
  assert.equal(isError, undefined);
  assert.equal(content.length, 1);
  assert.equal(content[0].type, 'text');
  assert.equal(structuredContent.policyVersion, policyVersion);
  assert.deepEqual(JSON.parse(content[0].text), structuredContent);
  scenario.verify(structuredContent);
}

async function checkBatch(scenario, count, expected, timed) {
  const requests = Array.from({length: count}, () => makeRequest(scenario));
  const replies = [];
  const start = timed ? process.cpuUsage() : undefined;
  for (const request of requests) replies.push(await complete(request));
  const elapsed = timed ? process.cpuUsage(start) : undefined;
  for (const reply of replies) assert.deepEqual(reply, expected, scenario.name);
  if (elapsed) return (elapsed.user + elapsed.system) / count;
}

async function benchmark() {
  const runs = [];
  for (const scenario of benchmarkCases()) {
    const expected = await requestOnce(scenario);
    verifyCompleted(scenario, expected);
    await checkBatch(scenario, warmupRequests, expected, false);
    runs.push({scenario, expected, samples: []});
  }
  for (let batch = 0; batch < batches; batch++) {
    // Rotate case order so the same case does not always run first or last.
    for (let index = 0; index < runs.length; index++) {
      const {scenario, expected, samples} = runs[(batch + index) % runs.length];
      samples.push(await checkBatch(scenario, requestsPerBatch, expected, true));
    }
  }
  console.log(JSON.stringify({
    node: process.version,
    v8: process.versions.v8,
    platform: process.platform,
    arch: process.arch,
    protocolVersion,
    warmupRequests,
    batches,
    requestsPerBatch,
    unit: 'microseconds of process CPU per completed request',
    cases: runs.map(({scenario, expected, samples}) => ({
      name: scenario.name,
      steps: scenario.steps,
      requestBytes: Buffer.byteLength(scenario.body),
      responseBytes: Buffer.byteLength(expected.body),
      responseSha256: createHash('sha256').update(expected.body).digest('hex'),
      median: [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)],
      samples
    }))
  }, null, 2));
}

if (import.meta.main) {
  // The pinned SDK emits this fixed transport notice on every Worker request.
  const warn = console.warn;
  console.warn = (...args) => {
    if (!String(args[0]).startsWith("responseMode: 'json' drops mid-call notifications.")) warn(...args);
  };
  try {
    await benchmark();
  } finally {
    console.warn = warn;
  }
}
