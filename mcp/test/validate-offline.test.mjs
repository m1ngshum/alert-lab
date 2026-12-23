import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {maxInputBytes, maxOutputBytes, maxSteps} from '../src/evidence.js';
import worker from '../src/worker.js';
import {
  SCENARIO_IDS,
  SIMULATED_RATE_LIMIT,
  TOOL_REPLY_MAX_BYTES,
  buildInvalidArgsReport,
  createSimulatedRateLimiter,
  runOfflineValidation,
  validateOfflineReport,
  validateScenarioRecord,
} from '../scripts/validate-offline.mjs';

const validateScript = fileURLToPath(new URL('../scripts/validate-offline.mjs', import.meta.url));
const packageJsonPath = fileURLToPath(new URL('../package.json', import.meta.url));
const realExamplePath = fileURLToPath(new URL('../../examples/http400/replay.json', import.meta.url));

function assertPrivacyPreservingOutput(serialized, extraSentinels = []) {
  assert.doesNotMatch(serialized, /https?:\/\//i, 'Output must not contain URLs');
  assert.doesNotMatch(serialized, /\b203\.0\.113\.\d+\b/, 'Output must not contain simulated IP keys');
  assert.doesNotMatch(serialized, /\+sha256:|development-unbuilt/i, 'Output must not disclose source revision strings');
  assert.doesNotMatch(serialized, /\bat\s+\S+\s+\(/i, 'Output must not contain stack frames');
  for (const forbidden of [
    'case-01',
    'v000---',
    'sanitized-window',
    'incomplete-window',
    'SENTINEL_',
    'm1ngshum.com',
    ...extraSentinels,
  ]) {
    assert.ok(!serialized.includes(forbidden), `Output leaked forbidden value: ${forbidden}`);
  }
}

function parseJsonOrSse(rawText) {
  const dataLine = rawText.split(/\r?\n/).find(line => line.startsWith('data:'));
  return JSON.parse(dataLine ? dataLine.slice(5).trimStart() : rawText);
}

function createCountingFaultWorker({before = null, after = null} = {}) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    worker: {
      async fetch(req, env, ctx) {
        calls += 1;
        const callIndex = calls;
        const method = req.method.toUpperCase();
        const clientIp = req.headers.get('cf-connecting-ip');
        if (before) {
          const pre = await before({req, env, ctx, callIndex, method, clientIp});
          if (pre !== undefined) return pre;
        }
        const real = await worker.fetch(req, env, ctx);
        if (after) {
          const post = await after({req, env, real, callIndex, method, clientIp});
          if (post !== undefined) return post;
        }
        return real;
      },
    },
  };
}

test('offline validation module has no server/network/write imports and defers smoke/fixture loading', async () => {
  const source = await readFile(validateScript, 'utf8');
  assert.doesNotMatch(
    source,
    /node:(?:http|https|net|tls|dns|dgram|child_process)|from ['"](?:http|https|net|tls|dns|dgram|child_process)['"]/
  );
  assert.doesNotMatch(source, /writeFile|appendFile|createWriteStream|mkdir|open\(|workerd/);
  assert.doesNotMatch(source, /import\s+[^;]*from\s+['"]\.\/smoke\.mjs['"]/);
  assert.doesNotMatch(source, /alert-evidence(?:-staging)?\.m1ngshum\.com/);

  const manifest = JSON.parse(await readFile(packageJsonPath, 'utf8'));
  assert.equal(manifest.name, 'alert-evidence-review');
  assert.equal(manifest.scripts['validate:offline'], 'node scripts/validate-offline.mjs');
});

test('simulated shared-client limiter requires explicit non-empty string keys and enforces window rollover', async () => {
  let clockMs = 5_000;
  const limiter = createSimulatedRateLimiter({limit: 3, periodMs: 60_000, now: () => clockMs});
  assert.equal(limiter.mode, 'simulated');
  assert.equal(limiter.inspectCount('shared-ip'), 0);

  // Missing, empty or non-string keys must throw rather than masquerading as 'unidentified'
  for (const badArg of [undefined, null, 'shared-ip', {}, {key: undefined}, {key: null}, {key: ''}, {key: 123}]) {
    await assert.rejects(() => limiter.limit(badArg));
  }
  for (const badKey of [undefined, null, '', 123, {}]) {
    assert.throws(() => limiter.inspectCount(badKey));
  }
  assert.equal(limiter.inspectCount('unidentified'), 0);

  for (let i = 1; i <= 3; i += 1) {
    assert.deepEqual(await limiter.limit({key: 'shared-ip'}), {success: true});
    assert.equal(limiter.inspectCount('shared-ip'), i);
  }
  assert.deepEqual(await limiter.limit({key: 'shared-ip'}), {success: false});
  assert.deepEqual(await limiter.limit({key: 'other-ip'}), {success: true});
  assert.deepEqual(await limiter.limit({key: 'unidentified'}), {success: true});
  assert.equal(limiter.inspectCount('unidentified'), 1);

  clockMs += 59_999;
  assert.deepEqual(await limiter.limit({key: 'shared-ip'}), {success: false});

  clockMs += 1;
  assert.equal(limiter.inspectCount('shared-ip'), 0);
  assert.deepEqual(await limiter.limit({key: 'shared-ip'}), {success: true});
  assert.equal(limiter.inspectCount('shared-ip'), 1);

  assert.throws(() => createSimulatedRateLimiter({limit: 0}));
  assert.throws(() => createSimulatedRateLimiter({periodMs: 0}));
  assert.throws(() => createSimulatedRateLimiter({now: null}));
});

test('offline validation passes all 12 scenarios without exiting or mutating caller console or fetch globals', async () => {
  const originalConsole = {
    log: console.log,
    info: console.info,
    debug: console.debug,
    warn: console.warn,
    error: console.error,
  };
  const originalFetch = globalThis.fetch;
  const originalExit = process.exit;
  let exitCalled = false;
  process.exit = () => {
    exitCalled = true;
    throw new Error('Imported runOfflineValidation must never call process.exit');
  };

  let report;
  let exitCode;
  try {
    ({report, exitCode} = await runOfflineValidation());
    const failedImportRun = await runOfflineValidation({
      scenarioTimeoutMs: 60,
      smokeLoader: () => new Promise(() => {}),
    });
    assert.equal(failedImportRun.exitCode, 1);
    assert.equal(failedImportRun.report.failureCode, 'timeout');
  } finally {
    process.exit = originalExit;
  }
  assert.equal(exitCalled, false);
  for (const [key, fn] of Object.entries(originalConsole)) {
    assert.equal(console[key], fn, `runOfflineValidation must not mutate console.${key}`);
  }
  assert.equal(globalThis.fetch, originalFetch, 'runOfflineValidation must not mutate globalThis.fetch');

  assert.equal(exitCode, 0);
  assert.equal(report.status, 'ok');
  assert.equal(report.failureCode, null);
  assert.equal(report.scenariosTotal, 12);
  assert.equal(report.scenariosPassed, 12);
  assert.deepEqual(report.configuredLimits, {
    inputBytes: maxInputBytes,
    toolReplyBytes: TOOL_REPLY_MAX_BYTES,
    workerOutputBytes: maxOutputBytes,
    combinedSteps: maxSteps,
    simulatedRateLimitPerMinute: SIMULATED_RATE_LIMIT.limit,
  });

  const byId = new Map(report.scenarios.map(item => [item.scenario, item]));
  assert.deepEqual([...byId.keys()], [...SCENARIO_IDS]);
  assert.deepEqual(byId.get('mcp_smoke_and_example_replay').httpStatuses, [200, 202, 405]);
  assert.equal(byId.get('mcp_smoke_and_example_replay').requests, 14);
  assert.equal(byId.get('max_steps_replay_100').combinedSteps, 100);
  assert.equal(byId.get('max_steps_compare_100').combinedSteps, 100);
  assert.equal(byId.get('max_steps_compare_asymmetric_100').combinedSteps, 100);
  assert.equal(byId.get('max_steps_compare_asymmetric_100').requests, 1);
  assert.equal(byId.get('over_limit_steps_101').combinedSteps, 101);
  assert.equal(byId.get('input_bytes_exact_1mib').inputBytes, maxInputBytes);
  assert.deepEqual(byId.get('input_bytes_over_1mib').httpStatuses, [413]);
  assert.equal(byId.get('output_cap_tool_reply_budget').observedOutcome, 'mcp_tool_error');
  assert.deepEqual(byId.get('output_cap_worker_envelope_422').httpStatuses, [422]);
  assert.equal(byId.get('simulated_shared_client_limiter').requests, 35);
  assertPrivacyPreservingOutput(JSON.stringify(report));

  const sample = report.scenarios[0];
  assert.throws(() => validateScenarioRecord({...sample, rawError: 'SENTINEL_STACK'}));
  assert.throws(() => validateScenarioRecord({...sample, httpStatuses: [405, 200]}));
  assert.throws(() => validateScenarioRecord({...sample, passed: false, observedOutcome: sample.expectedOutcome}));
  assert.throws(() => validateOfflineReport({...report, extra: 'SENTINEL_FIELD'}));
  assert.throws(() => validateOfflineReport({...report, totalRequests: report.totalRequests + 1}));
  for (const contradictoryCode of [
    'invalid_args',
    'invalid_config',
    'fixture_error',
    'timeout',
    'egress_blocked',
    'scenario_mismatch',
    'execution_error',
  ]) {
    assert.throws(
      () => validateOfflineReport({...report, failureCode: contradictoryCode}),
      `status "ok" must reject non-null failureCode ${contradictoryCode}`
    );
  }
  assert.throws(() => validateOfflineReport({...buildInvalidArgsReport(), status: 'failed', failureCode: null}));
  assert.throws(() => validateOfflineReport({...buildInvalidArgsReport(), status: 'ok', failureCode: null}));
  assert.equal(buildInvalidArgsReport().status, 'invalid_args');

  const delayed = createCountingFaultWorker({
    async before() {
      await new Promise(resolve => setTimeout(resolve, 1));
    },
  });
  const delayedRun = await runOfflineValidation({workerImpl: delayed.worker});
  assert.equal(delayedRun.exitCode, 0);
  assert.equal(delayedRun.report.totalRequests, delayed.calls);
});

test('table-driven SDK transport contract enforces GET 405, POST 200/202, reconnect accounting and referenced deadlines', async () => {
  const cases = [
    {
      name: 'first GET 500 fails closed',
      before: (() => {
        let seen = false;
        return ({method}) => {
          if (method === 'GET' && !seen) {
            seen = true;
            return new Response('SENTINEL_GET_500', {status: 500});
          }
        };
      })(),
      scenario: 'mcp_smoke_and_example_replay',
      outcome: 'unexpected_status',
      failureCode: 'scenario_mismatch',
    },
    {
      name: 'delayed GET 429 fails closed',
      before: (() => {
        let seen = false;
        return async ({method}) => {
          if (method === 'GET' && !seen) {
            seen = true;
            await new Promise(resolve => setTimeout(resolve, 25));
            return new Response('SENTINEL_GET_429', {status: 429});
          }
        };
      })(),
      scenario: 'mcp_smoke_and_example_replay',
      outcome: 'unexpected_status',
      failureCode: 'scenario_mismatch',
    },
    {
      name: 'first POST 201 rejected despite HTTP 2xx',
      after: ({callIndex, method, real}) => {
        if (callIndex === 1 && method === 'POST') {
          return new Response(real.body, {status: 201, headers: real.headers});
        }
      },
      scenario: 'mcp_smoke_and_example_replay',
      outcome: 'transport_contract_error',
      failureCode: 'scenario_mismatch',
    },
    {
      name: 'notifications/initialized returning 200 rejected',
      after: ({callIndex, method, real}) => {
        if (callIndex === 2 && method === 'POST' && real.status === 202) {
          return Response.json({});
        }
      },
      scenario: 'mcp_smoke_and_example_replay',
      outcome: 'transport_contract_error',
      failureCode: 'scenario_mismatch',
    },
    {
      name: 'first initialization 500 counts all reconnect calls and avoids false partial leak',
      before: ({callIndex}) => {
        if (callIndex === 1) {
          return new Response('{"error":"SENTINEL_INIT_500"}', {
            status: 500,
            headers: {'content-type': 'application/json', 'cache-control': 'no-store'},
          });
        }
      },
      scenario: 'mcp_smoke_and_example_replay',
      outcome: 'unexpected_status',
      failureCode: 'scenario_mismatch',
      extraAssert(report) {
        const compare = report.scenarios.find(s => s.scenario === 'representative_compare');
        assert.equal(compare.passed, true);
        assert.equal(compare.requests, 4);
        const toolCap = report.scenarios.find(s => s.scenario === 'output_cap_tool_reply_budget');
        assert.equal(toolCap.passed, true);
        assert.equal(toolCap.observedOutcome, 'mcp_tool_error');
      },
    },
    {
      name: 'persistent initialization 500 stops dependent shared-client tests with prerequisite_failed',
      before: ({callIndex, method, clientIp}) => {
        if (callIndex <= 2 && method === 'POST' && !clientIp) {
          return new Response('{"error":"SENTINEL_PERSISTENT_500"}', {
            status: 500,
            headers: {'content-type': 'application/json', 'cache-control': 'no-store'},
          });
        }
      },
      scenario: 'max_steps_replay_100',
      outcome: 'prerequisite_failed',
      failureCode: 'scenario_mismatch',
      expectedFailed: [
        'mcp_smoke_and_example_replay',
        'representative_compare',
        'max_steps_replay_100',
        'max_steps_compare_100',
        'max_steps_compare_asymmetric_100',
        'over_limit_steps_101',
        'invalid_schema_and_http_fixtures',
        'output_cap_tool_reply_budget',
      ],
    },
    {
      name: 'limiter background GET throw propagates failure',
      before: ({method, clientIp}) => {
        if (method === 'GET' && clientIp) throw new Error('SENTINEL_LIMITER_GET_THROW');
      },
      scenario: 'simulated_shared_client_limiter',
      outcome: 'transport_contract_error',
      failureCode: 'scenario_mismatch',
    },
    {
      name: 'limiter background GET redirect fails closed as egress_blocked',
      before: ({method, clientIp}) => {
        if (method === 'GET' && clientIp) {
          return new Response(null, {
            status: 302,
            headers: {location: 'https://evil.invalid/mcp?secret=SENTINEL_LIMITER_REDIRECT'},
          });
        }
      },
      scenario: 'simulated_shared_client_limiter',
      outcome: 'egress_blocked',
      failureCode: 'egress_blocked',
    },
    {
      name: 'stalled background GET times out cleanly via referenced timer',
      timeoutMs: 80,
      before: ({method}) => {
        if (method === 'GET') return new Promise(() => {});
      },
      scenario: 'mcp_smoke_and_example_replay',
      outcome: 'timeout',
      failureCode: 'timeout',
      extraAssert(report) {
        assert.ok(report.scenarios.slice(1).every(s => s.observedOutcome === 'prerequisite_failed' && s.requests === 0));
      },
    },
    {
      name: 'stalled POST response body stream times out cleanly',
      timeoutMs: 80,
      before: ({callIndex}) => {
        if (callIndex === 1) {
          return new Response(new ReadableStream({pull() {}}), {
            status: 200,
            headers: {'content-type': 'application/json'},
          });
        }
      },
      scenario: 'mcp_smoke_and_example_replay',
      outcome: 'timeout',
      failureCode: 'timeout',
    },
  ];

  for (const item of cases) {
    const fault = createCountingFaultWorker({before: item.before, after: item.after});
    const res = await runOfflineValidation({
      workerImpl: fault.worker,
      ...(item.timeoutMs ? {scenarioTimeoutMs: item.timeoutMs} : {}),
    });
    assert.equal(res.exitCode, 1, item.name);
    assert.equal(res.report.status, 'failed', item.name);
    assert.equal(res.report.failureCode, item.failureCode, item.name);
    assert.equal(res.report.totalRequests, fault.calls, `${item.name}: request count mismatch`);
    const expectedFailed = item.expectedFailed ?? (item.failureCode === 'timeout' ? [...SCENARIO_IDS] : [item.scenario]);
    assert.deepEqual(
      res.report.scenarios.filter(s => !s.passed).map(s => s.scenario),
      expectedFailed,
      `${item.name}: unexpected failed scenario set`
    );
    const target = res.report.scenarios.find(s => s.scenario === item.scenario);
    assert.equal(target.passed, false, item.name);
    assert.equal(target.observedOutcome, item.outcome, item.name);
    if (item.extraAssert) item.extraAssert(res.report);
    assertPrivacyPreservingOutput(JSON.stringify(res.report), ['evil.invalid']);
  }
});

test('table-driven semantic tuple, refusal shape, 524289-byte response cap, 2-pull cancel and explicit limiter key checks', async () => {
  const encoder = new TextEncoder();
  const mutateJsonRpcResult = async (real, predicate, mutatePayload) => {
    if (real.status !== 200) return undefined;
    const rawText = await real.text();
    let payload;
    try {
      payload = parseJsonOrSse(rawText);
    } catch {
      return new Response(rawText, {status: real.status, headers: real.headers});
    }
    if (!predicate(payload)) {
      return new Response(rawText, {status: real.status, headers: real.headers});
    }
    mutatePayload(payload);
    return Response.json(payload);
  };

  const cases = [
    {
      name: 'swapped 100-step replay decisions preserving aggregate totals',
      scenario: 'max_steps_replay_100',
      outcome: 'semantic_mismatch',
      after: ({real}) => mutateJsonRpcResult(
        real,
        p => p?.result?.structuredContent?.report?.totals?.steps === 100,
        p => {
          const steps = p.result.structuredContent.report.cases[0].steps;
          [steps[0].decision, steps[2].decision] = [steps[2].decision, steps[0].decision];
          [steps[0].expectedKind, steps[2].expectedKind] = [steps[2].expectedKind, steps[0].expectedKind];
          p.result.content[0].text = JSON.stringify(p.result.structuredContent);
        }
      ),
    },
    {
      name: 'wrong replay case ID with preserved decisions and totals',
      scenario: 'max_steps_replay_100',
      outcome: 'semantic_mismatch',
      after: ({real}) => mutateJsonRpcResult(
        real,
        p => p?.result?.structuredContent?.report?.totals?.steps === 100,
        p => {
          p.result.structuredContent.report.cases[9].id = 'case-99';
          p.result.content[0].text = JSON.stringify(p.result.structuredContent);
        }
      ),
    },
    {
      name: 'wrong stepIndex in balanced 50+50 compare changes',
      scenario: 'max_steps_compare_100',
      outcome: 'semantic_mismatch',
      after: ({real}) => mutateJsonRpcResult(
        real,
        p => p?.result?.structuredContent?.changes?.length === 50,
        p => {
          p.result.structuredContent.changes[0].stepIndex = 1;
          p.result.structuredContent.changes[1].stepIndex = 0;
          p.result.content[0].text = JSON.stringify(p.result.structuredContent);
        }
      ),
    },
    {
      name: 'corrupted removed tuple in asymmetric 99+1 compare',
      scenario: 'max_steps_compare_asymmetric_100',
      outcome: 'semantic_mismatch',
      after: ({real}) => mutateJsonRpcResult(
        real,
        p => p?.result?.structuredContent?.changes?.length === 99,
        p => {
          p.result.structuredContent.changes[98].id = 'case-00';
          p.result.content[0].text = JSON.stringify(p.result.structuredContent);
        }
      ),
    },
    {
      name: 'swallowed 101-step schema refusal returning HTTP 200 without isError',
      scenario: 'over_limit_steps_101',
      outcome: 'unexpected_accept',
      after: ({real}) => mutateJsonRpcResult(
        real,
        p => p?.result?.isError === true && String(p.result.content?.[0]?.text).includes('100 combined steps'),
        p => {
          delete p.result.isError;
          p.result.structuredContent = {accepted: true};
        }
      ),
    },
    {
      name: 'partial text appended to expected refusal message without report markers',
      scenario: 'output_cap_tool_reply_budget',
      outcome: 'partial_data_leaked',
      after: ({real}) => mutateJsonRpcResult(
        real,
        p => p?.result?.isError === true && String(p.result.content?.[0]?.text).includes('hosted output limit'),
        p => {
          p.result.content[0].text += ' trailing=SENTINEL_APPENDED_TEXT';
        }
      ),
    },
    {
      name: 'extra _meta.report on tool refusal without structuredContent',
      scenario: 'output_cap_tool_reply_budget',
      outcome: 'partial_data_leaked',
      after: ({real}) => mutateJsonRpcResult(
        real,
        p => p?.result?.isError === true && String(p.result.content?.[0]?.text).includes('hosted output limit'),
        p => {
          p.result._meta = {report: 'SENTINEL_META_LEAK'};
        }
      ),
    },
    {
      name: 'extra key on refusal content part',
      scenario: 'over_limit_steps_101',
      outcome: 'partial_data_leaked',
      after: ({real}) => mutateJsonRpcResult(
        real,
        p => p?.result?.isError === true && String(p.result.content?.[0]?.text).includes('100 combined steps'),
        p => {
          p.result.content[0]._meta = {leak: 'SENTINEL_PART_META'};
        }
      ),
    },
    {
      name: 'extra JSON field on HTTP 422 Worker envelope error',
      scenario: 'output_cap_worker_envelope_422',
      outcome: 'partial_data_leaked',
      after: ({real}) => {
        if (real.status === 422) {
          return new Response(
            JSON.stringify({error: 'Report exceeds 512 KiB. Use a smaller suite.', detail: 'SENTINEL_422_DETAIL'}),
            {status: 422, headers: {'content-type': 'application/json', 'cache-control': 'no-store'}}
          );
        }
      },
    },
    {
      name: 'valid JSON-RPC response padded to exactly 524,289 bytes (maxOutputBytes + 1) fails closed',
      scenario: 'input_bytes_exact_1mib',
      outcome: 'partial_data_leaked',
      after: async ({real}) => {
        if (real.status !== 200) return undefined;
        const rawBytes = new Uint8Array(await real.arrayBuffer());
        const rawText = new TextDecoder().decode(rawBytes);
        if (!rawText.includes('€€€')) {
          return new Response(rawBytes, {status: real.status, headers: real.headers});
        }
        const payload = parseJsonOrSse(rawText);
        const compactJson = JSON.stringify(payload);
        const compactLen = encoder.encode(compactJson).byteLength;
        const padded524289 = compactJson + ' '.repeat(maxOutputBytes + 1 - compactLen);
        assert.equal(encoder.encode(padded524289).byteLength, maxOutputBytes + 1);
        return new Response(padded524289, {
          status: 200,
          headers: {'content-type': 'application/json', 'cache-control': 'no-store'},
        });
      },
    },
    {
      name: 'streamed overflow rejecting after 1 pull instead of exact 2 pulls then cancel fails',
      scenario: 'input_bytes_over_1mib',
      outcome: 'semantic_mismatch',
      before: async ({req, method, callIndex}) => {
        if (callIndex === 34 && method === 'POST' && !req.headers.get('content-length')) {
          const reader = req.body.getReader();
          const first = await reader.read();
          assert.equal(first.value?.byteLength, 524_288);
          await reader.cancel();
          reader.releaseLock();
          return new Response(JSON.stringify({error: 'Request exceeds 1 MiB.'}), {
            status: 413,
            headers: {'content-type': 'application/json', 'cache-control': 'no-store'},
          });
        }
      },
    },
    {
      name: 'streamed overflow consuming 3rd chunk instead of cancelling at 2nd pull fails',
      scenario: 'input_bytes_over_1mib',
      outcome: 'semantic_mismatch',
      before: async ({req, method, callIndex}) => {
        if (callIndex === 34 && method === 'POST' && !req.headers.get('content-length')) {
          const text = await req.text();
          assert.equal(Buffer.byteLength(text, 'utf8'), maxInputBytes + 1 + 64);
          return new Response(JSON.stringify({error: 'Request exceeds 1 MiB.'}), {
            status: 413,
            headers: {'content-type': 'application/json', 'cache-control': 'no-store'},
          });
        }
      },
    },
    {
      name: 'UTF-16 string.length check instead of UTF-8 byte cap',
      scenario: 'input_bytes_over_1mib',
      outcome: 'unexpected_accept',
      before: async ({req, method, callIndex}) => {
        if (callIndex === 34 && method === 'POST' && !req.headers.get('content-length')) {
          const text = await req.text();
          if (Buffer.byteLength(text, 'utf8') > maxInputBytes && text.length <= maxInputBytes) {
            return Response.json({jsonrpc: '2.0', id: 1, result: {ok: true}});
          }
        }
      },
    },
    {
      name: 'shared-client limiter ignoring {success: false}',
      scenario: 'simulated_shared_client_limiter',
      outcome: 'unexpected_accept',
      before: ({req, env, ctx}) => {
        if (req.headers.get('cf-connecting-ip')) {
          const permissive = {
            async limit(arg) {
              await env.RATE_LIMITER.limit(arg);
              return {success: true};
            },
          };
          return worker.fetch(req, {...env, RATE_LIMITER: permissive}, ctx);
        }
      },
    },
    {
      name: 'Worker omitting fallback key ({key: undefined}) rejected by explicit-key simulated limiter',
      scenario: 'simulated_shared_client_limiter',
      outcome: 'unexpected_status',
      before: async ({req, env, ctx}) => {
        if (!req.headers.get('cf-connecting-ip') && env.RATE_LIMITER?.mode === 'simulated') {
          const missingFallbackLimiter = {
            limit: () => env.RATE_LIMITER.limit({key: req.headers.get('cf-connecting-ip') ?? undefined}),
          };
          return worker.fetch(req, {...env, RATE_LIMITER: missingFallbackLimiter}, ctx);
        }
      },
    },
  ];

  for (const item of cases) {
    const fault = createCountingFaultWorker({before: item.before, after: item.after});
    const res = await runOfflineValidation({workerImpl: fault.worker});
    assert.equal(res.exitCode, 1, item.name);
    assert.equal(res.report.status, 'failed', item.name);
    assert.equal(res.report.totalRequests, fault.calls, `${item.name}: request count mismatch`);
    assert.deepEqual(
      res.report.scenarios.filter(s => !s.passed).map(s => s.scenario),
      [item.scenario],
      `${item.name}: only the intended scenario must fail`
    );
    const target = res.report.scenarios.find(s => s.scenario === item.scenario);
    assert.equal(target.passed, false, item.name);
    assert.equal(target.observedOutcome, item.outcome, item.name);
    assertPrivacyPreservingOutput(JSON.stringify(res.report));
  }
});

test('fixture/smoke load faults, late error metric preservation, poisoned-network CLI and stuck-handle prompt exit', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'alert-m3-offline-isolated-'));
  try {
    const baseFixture = JSON.parse(await readFile(realExamplePath, 'utf8'));
    const malformedPath = join(tempDir, 'malformed.json');
    const badSchemaPath = join(tempDir, 'bad-schema.json');
    const wrongTuplePath = join(tempDir, 'wrong-tuple.json');
    await writeFile(malformedPath, '{"corrupt":"SENTINEL_CORRUPT_JSON');
    await writeFile(
      badSchemaPath,
      JSON.stringify({
        schemaVersion: 1,
        cases: [{id: 'A', steps: [{evidence: {rechecks: 0, token: 'SENTINEL_FIXTURE_TOKEN'}}]}],
      })
    );
    const mutatedFixture = structuredClone(baseFixture);
    mutatedFixture.cases[1].steps[0].expectedKind = 'observe';
    await writeFile(wrongTuplePath, JSON.stringify(mutatedFixture));

    for (const [label, opts, expectedFailureCode] of [
      ['missing example file', {exampleUrl: join(tempDir, 'missing.json')}, 'fixture_error'],
      ['malformed example JSON', {exampleUrl: malformedPath}, 'fixture_error'],
      ['schema-invalid example JSON', {exampleUrl: badSchemaPath}, 'fixture_error'],
      ['tampered example decision tuple', {exampleUrl: wrongTuplePath}, 'fixture_error'],
      ['malformed smoke/example.json loader error', {smokeLoader: async () => { throw new SyntaxError('SENTINEL_SMOKE_JSON'); }}, 'fixture_error'],
      ['invalid smoke module export', {smokeLoader: async () => ({})}, 'fixture_error'],
      ['stalled smoke/example.json loader timeout', {scenarioTimeoutMs: 60, smokeLoader: () => new Promise(() => {})}, 'timeout'],
      ['null options', null, 'invalid_config'],
      ['invalid workerImpl', {workerImpl: null}, 'invalid_config'],
      ['invalid scenarioTimeoutMs', {scenarioTimeoutMs: 0}, 'invalid_config'],
      ['unknown option key', {unknownFlag: 'SENTINEL_UNKNOWN_OPT'}, 'invalid_config'],
      ['throwing option getter', {get workerImpl() { throw new Error('SENTINEL_GETTER_THROW'); }}, 'execution_error'],
    ]) {
      const res = await runOfflineValidation(opts);
      assert.equal(res.exitCode, 1, label);
      assert.equal(res.report.status, 'failed', label);
      assert.equal(res.report.failureCode, expectedFailureCode, label);
      assert.deepEqual(res.report.scenarios, [], label);
      assertPrivacyPreservingOutput(JSON.stringify(res.report), [tempDir]);
    }

    // Late error after prior scenarios ran preserves prior per-scenario metrics and exact attempted request counts
    let fetchCalls = 0;
    const origNow = performance.now.bind(performance);
    performance.now = () => {
      if (fetchCalls >= 16) throw new Error('SENTINEL_LATE_PERF_ERROR');
      return origNow();
    };
    let lateResult;
    try {
      const countingWorker = {
        async fetch(req, env, ctx) {
          fetchCalls += 1;
          return worker.fetch(req, env, ctx);
        },
      };
      lateResult = await runOfflineValidation({workerImpl: countingWorker});
    } finally {
      performance.now = origNow;
    }
    assert.equal(lateResult.exitCode, 1);
    assert.equal(lateResult.report.status, 'failed');
    assert.equal(lateResult.report.failureCode, 'execution_error');
    assert.equal(lateResult.report.scenarios.length, 12);
    assert.equal(lateResult.report.totalRequests, fetchCalls);
    assert.equal(fetchCalls, 16);
    assert.equal(lateResult.report.scenarios[0].passed, true);
    assert.equal(lateResult.report.scenarios[0].requests, 14);
    assert.equal(lateResult.report.scenarios[1].passed, true);
    assert.equal(lateResult.report.scenarios[1].requests, 1);
    assert.equal(lateResult.report.scenarios[2].passed, true);
    assert.equal(lateResult.report.scenarios[2].requests, 1);
    assert.equal(lateResult.report.scenarios[3].observedOutcome, 'execution_error');
    assert.equal(lateResult.report.scenarios[3].requests, 0);
    assert.ok(lateResult.report.scenarios.slice(4).every(s => s.observedOutcome === 'prerequisite_failed' && s.requests === 0));
    assertPrivacyPreservingOutput(JSON.stringify(lateResult.report));

    // Mid-scenario exception after 5 requests inside invalid_schema_and_http_fixtures preserves those 5 attempted calls
    const midScenarioFault = createCountingFaultWorker({
      before: ({callIndex}) => {
        if (callIndex === 25) throw new Error('SENTINEL_MID_SCENARIO_CRASH');
      },
    });
    const midScenarioRes = await runOfflineValidation({workerImpl: midScenarioFault.worker});
    assert.equal(midScenarioRes.exitCode, 1);
    assert.equal(midScenarioRes.report.totalRequests, midScenarioFault.calls);
    const partialScenario = midScenarioRes.report.scenarios.find(s => s.scenario === 'invalid_schema_and_http_fixtures');
    assert.equal(partialScenario.observedOutcome, 'execution_error');
    assert.equal(partialScenario.requests, 5);
    assertPrivacyPreservingOutput(JSON.stringify(midScenarioRes.report));

    const guardPath = join(tempDir, 'poison-network.cjs');
    await writeFile(
      guardPath,
      [
        "const deny = name => () => { throw new Error('Forbidden network primitive: ' + name); };",
        "globalThis.fetch = deny('fetch');",
        "for (const modName of ['node:http', 'node:https', 'node:net', 'node:tls', 'node:dns', 'node:dgram']) {",
        "  const mod = require(modName);",
        "  for (const fn of ['request', 'get', 'createServer', 'connect', 'createConnection', 'lookup', 'resolve', 'createSocket']) {",
        "    if (typeof mod[fn] === 'function') mod[fn] = deny(modName + '.' + fn);",
        "  }",
        "}",
      ].join('\n')
    );

    const okCli = spawnSync(process.execPath, ['--require', guardPath, validateScript], {
      cwd: tempDir,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.ifError(okCli.error);
    assert.equal(okCli.status, 0, okCli.stdout + okCli.stderr);
    assert.equal(okCli.stderr, '');
    assert.equal(validateOfflineReport(JSON.parse(okCli.stdout)).scenariosPassed, 12);
    assertPrivacyPreservingOutput(okCli.stdout);

    for (const args of [
      ['--url', 'https://SENTINEL_URL_SECRET@evil.invalid/mcp'],
      ['--target', 'staging'],
      ['--concurrency', '16'],
      ['--repeat', '500'],
      ['--input', '/tmp/SENTINEL_ARBITRARY_INPUT.json'],
    ]) {
      const badCli = spawnSync(process.execPath, ['--require', guardPath, validateScript, ...args], {
        cwd: tempDir,
        encoding: 'utf8',
        timeout: 5_000,
      });
      assert.ifError(badCli.error);
      assert.equal(badCli.status, 2);
      assert.equal(badCli.stderr, '');
      assert.equal(validateOfflineReport(JSON.parse(badCli.stdout)).failureCode, 'invalid_args');
      assertPrivacyPreservingOutput(badCli.stdout, ['evil.invalid']);
    }

    // Parameterized CLI fixture/smoke faults: malformed & stalled replay.json AND references/example.json with a stuck 60s handle
    for (const [label, targetFile, mode, expectedCode] of [
      ['CLI malformed replay.json', 'replay.json', 'malformed', 'fixture_error'],
      ['CLI malformed references/example.json', 'example.json', 'malformed', 'fixture_error'],
      ['CLI stalled replay.json with stuck handle', 'replay.json', 'stalled', 'timeout'],
      ['CLI stalled references/example.json with stuck handle', 'example.json', 'stalled', 'timeout'],
    ]) {
      const preload = join(tempDir, `preload-${targetFile.replace('.', '-')}-${mode}.cjs`);
      await writeFile(
        preload,
        [
          "const origSetTimeout = globalThis.setTimeout;",
          "globalThis.setTimeout = (fn, ms, ...rest) => origSetTimeout(fn, Math.min(Number(ms) || 0, 60), ...rest);",
          "const fsPromises = require('node:fs/promises');",
          "const origReadFile = fsPromises.readFile;",
          "fsPromises.readFile = function(path, ...rest) {",
          `  if (String(path).endsWith(${JSON.stringify(targetFile)})) {`,
          mode === 'malformed'
            ? "    return Promise.resolve('{SENTINEL_CLI_FIXTURE_USER_STRING');"
            : "    setInterval(() => {}, 60000); return new Promise(() => {});",
          "  }",
          "  return origReadFile.call(this, path, ...rest);",
          "};",
        ].join('\n')
      );
      const cliRun = spawnSync(
        process.execPath,
        ['--require', guardPath, '--require', preload, validateScript],
        {cwd: tempDir, encoding: 'utf8', timeout: 3_000}
      );
      assert.ifError(cliRun.error, label);
      assert.equal(cliRun.status, 1, `${label}: ${cliRun.stdout}${cliRun.stderr}`);
      assert.equal(cliRun.stderr, '', label);
      const parsed = validateOfflineReport(JSON.parse(cliRun.stdout));
      assert.equal(parsed.status, 'failed', label);
      assert.equal(parsed.failureCode, expectedCode, label);
      assert.deepEqual(parsed.scenarios, [], label);
      assertPrivacyPreservingOutput(cliRun.stdout);
    }
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});
