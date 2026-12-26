import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {evaluateAggregates} from '../scripts/check-aggregates.mjs';

const complete = {
  workerInvocations: 200,
  workerErrors: 0,
  workerOutcomeErrors: 0,
  workerCpuP99Us: 6999,
  cpuLimitErrors: 0,
  workerMemoryP99MiB: 95,
  workerLatencyP99Ms15m: 999,
  accountWorkerRequestsUtcDay: 49999,
  accountQuotaErrorsUtcDay: 0,
  httpRequests15m: 500,
  http5xx15m: 4,
  mcpRequests15m: 300,
  mcp429s15m: 29,
};

test('each numeric threshold is inclusive and one unit below remains below', () => {
  for (const [field, at, signal, expected, below] of [
    ['workerErrors', 1, 'worker_errors', 'threshold_met', 'below_threshold'],
    ['workerOutcomeErrors', 1, 'worker_error_outcomes', 'threshold_met', 'below_threshold'],
    ['workerCpuP99Us', 7000, 'cpu_time', 'warning', 'below_threshold'],
    ['workerCpuP99Us', 9000, 'cpu_time', 'critical', 'warning'],
    ['cpuLimitErrors', 1, 'cpu_limit_errors', 'critical', 'below_threshold'],
    ['workerMemoryP99MiB', 96, 'memory', 'warning', 'below_threshold'],
    ['workerLatencyP99Ms15m', 1000, 'latency', 'threshold_met', 'below_threshold'],
    ['accountWorkerRequestsUtcDay', 50000, 'account_quota_usage', 'warning', 'below_threshold'],
    ['accountWorkerRequestsUtcDay', 80000, 'account_quota_usage', 'critical', 'warning'],
    ['accountQuotaErrorsUtcDay', 1, 'account_quota_errors', 'critical', 'below_threshold'],
  ]) {
    const result = evaluateAggregates({[field]: at});
    assert.equal(result.exitCode, 1, field);
    assert.equal(result.summary.signals[signal], expected, field);
    assert.equal(evaluateAggregates({[field]: at - 1}).summary.signals[signal], below, field);
  }
});

test('HTTP rates require both sufficient events and the matched denominator', () => {
  for (const [events, requests, signal, minimum, total] of [
    ['http5xx15m', 'httpRequests15m', 'http_5xx', 5, 500],
    ['mcp429s15m', 'mcpRequests15m', 'mcp_429', 30, 300],
  ]) {
    assert.equal(evaluateAggregates({[events]: minimum, [requests]: total}).summary.signals[signal], 'threshold_met');
    assert.equal(evaluateAggregates({[events]: minimum - 1, [requests]: total / 2}).summary.signals[signal], 'below_threshold');
    assert.equal(evaluateAggregates({[events]: minimum, [requests]: total + 1}).summary.signals[signal], 'below_threshold');
    assert.equal(evaluateAggregates({[events]: 0, [requests]: total}).summary.signals[signal], 'below_threshold');
    assert.equal(evaluateAggregates({[requests]: total}).summary.signals[signal], 'insufficient_data');
    assert.equal(evaluateAggregates({[events]: 0, [requests]: 0}).summary.signals[signal], 'insufficient_data');
  }
  const result = evaluateAggregates({httpRequests15m: 10, mcp429s15m: 30, accountWorkerRequestsUtcDay: 300});
  assert.equal(result.summary.signals.mcp_429, 'insufficient_data');
  assert.equal(evaluateAggregates({mcpRequests15m: 300, http5xx15m: 5}).summary.signals.http_5xx, 'insufficient_data');
});

test('empty or partial observations stay incomplete and never imply sustained zero traffic', () => {
  assert.equal(evaluateAggregates({}).exitCode, 3);
  assert.equal(evaluateAggregates({workerInvocations: 0}).summary.signals.traffic, 'insufficient_data');
  assert.equal(evaluateAggregates({workerInvocations: 0, sustainedZeroTraffic: false}).exitCode, 3);
  assert.equal(evaluateAggregates({sustainedZeroTraffic: true}).exitCode, 3);
  const sustained = evaluateAggregates({workerInvocations: 0, sustainedZeroTraffic: true});
  assert.equal(sustained.exitCode, 1);
  assert.equal(sustained.summary.signals.traffic, 'threshold_met');
  assert.equal(sustained.summary.signals.worker_errors, 'insufficient_data');
  assert.equal(evaluateAggregates({workerErrors: 0}).summary.signals.worker_errors, 'below_threshold');
  assert.equal(evaluateAggregates(complete).exitCode, 0);
  assert.ok(Object.values(evaluateAggregates(complete).summary.signals).every((status) => status === 'below_threshold'));
});

test('inconsistent aggregates and unsafe numeric inputs are rejected', () => {
  for (const input of [
    null, [], {workerInvocations: 1, workerErrors: 2}, {workerInvocations: 1, sustainedZeroTraffic: true},
    {httpRequests15m: 0, http5xx15m: 1}, {mcpRequests15m: 29, mcp429s15m: 30},
    {workerErrors: 1.5}, {workerErrors: Number.MAX_SAFE_INTEGER + 1}, {workerErrors: -1},
    {workerCpuP99Us: Infinity}, {workerMemoryP99MiB: NaN}, {workerMemoryP99MiB: '96'},
    {workerLatencyP99Ms15m: null}, {sustainedZeroTraffic: 1}, {syntheticElapsedMs: 10000},
  ]) assert.equal(evaluateAggregates(input).exitCode, 2);
});

const script = fileURLToPath(new URL('../scripts/check-aggregates.mjs', import.meta.url));
function run(input, args = []) {
  const result = spawnSync(process.execPath, [script, ...args], {input, encoding: 'utf8', timeout: 5000});
  assert.ifError(result.error);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trimEnd().split('\n').length, 1);
  return {exitCode: result.status, summary: JSON.parse(result.stdout)};
}

for (const field of ['workerErrors', 'workerOutcomeErrors', 'cpuLimitErrors']) {
  test(`stdin CLI rejects ${field} above supplied invocations`, () => {
    for (const workerInvocations of [0, 1]) {
      const input = {workerInvocations, sustainedZeroTraffic: workerInvocations === 0, [field]: workerInvocations + 1};
      assert.deepEqual(run(JSON.stringify(input)),
        {exitCode: 2, summary: {type: 'mcp_aggregate_status', status: 'invalid_input'}});
    }
    assert.equal(run(JSON.stringify({[field]: 1})).exitCode, 1);
  });
}

test('stdin CLI accepts overlapping Worker error counts, observed zeros and independent account quota errors', () => {
  const counts = {workerInvocations: 1, workerErrors: 1, workerOutcomeErrors: 1, cpuLimitErrors: 1};
  assert.equal(run(JSON.stringify(counts)).exitCode, 1);
  const zero = run('{"workerInvocations":0,"workerErrors":0,"workerOutcomeErrors":0,"cpuLimitErrors":0}');
  assert.equal(zero.exitCode, 3);
  assert.equal(zero.summary.signals.worker_error_outcomes, 'below_threshold');
  assert.equal(zero.summary.signals.cpu_limit_errors, 'below_threshold');
  const quota = run('{"workerInvocations":0,"accountQuotaErrorsUtcDay":1}');
  assert.equal(quota.exitCode, 1);
  assert.equal(quota.summary.signals.account_quota_errors, 'critical');
});

test('stdin CLI rejects a fractional count that rounds up to the HTTP threshold', () => {
  assert.deepEqual(run('{"httpRequests15m":500,"http5xx15m":4.9999999999999999}'),
    {exitCode: 2, summary: {type: 'mcp_aggregate_status', status: 'invalid_input'}});
});

test('stdin CLI rejects a nonzero count that rounds down to an observed zero', () => {
  const input = JSON.stringify(complete).replace('"workerErrors":0', '"workerErrors":1e-999');
  assert.deepEqual(run(input), {exitCode: 2, summary: {type: 'mcp_aggregate_status', status: 'invalid_input'}});
});

test('stdin CLI obeys the byte bound and emits one redacted result with the documented exit code', () => {
  assert.deepEqual(run(JSON.stringify(complete)), evaluateAggregates(complete));
  assert.deepEqual(run('{"workerErrors":1}'), evaluateAggregates({workerErrors: 1}));
  assert.deepEqual(run('{"accountWorkerRequestsUtcDay":9007199254740991,"workerCpuP99Us":6999.5}'),
    evaluateAggregates({accountWorkerRequestsUtcDay: Number.MAX_SAFE_INTEGER, workerCpuP99Us: 6999.5}));
  assert.deepEqual(run('{}' + ' '.repeat(4094)), evaluateAggregates({}));
  for (const input of [
    '', '{} {}', '{SYNTHETIC_SENTINEL}', '{"SYNTHETIC_SENTINEL":1}', '{"workerErrors":"SYNTHETIC_SENTINEL"}',
    '{"workerErrors":1,"workerErrors":0}', '{"workerErrors":"SYNTHETIC_SENTINEL","workerErrors":0}',
    '{"__proto__":{"SYNTHETIC_SENTINEL":true}}', '{"workerErrors":1e999}',
    '{"workerErrors":-1e-999}', '{"workerErrors":5.0}', '{"workerErrors":5e0}', '{}' + ' '.repeat(4095),
    '{}' + ' '.repeat(4090) + 'SYNTHETIC_SENTINEL', Buffer.from([0xff]),
  ]) assert.deepEqual(run(input), {exitCode: 2, summary: {type: 'mcp_aggregate_status', status: 'invalid_input'}});
  assert.deepEqual(run('{}', ['SYNTHETIC_SENTINEL']),
    {exitCode: 2, summary: {type: 'mcp_aggregate_status', status: 'invalid_input'}});
});
