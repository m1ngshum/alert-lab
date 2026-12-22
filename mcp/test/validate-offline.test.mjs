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

const mcpRoot = fileURLToPath(new URL('..', import.meta.url));
const validateScript = fileURLToPath(new URL('../scripts/validate-offline.mjs', import.meta.url));
const packageJsonPath = fileURLToPath(new URL('../package.json', import.meta.url));

function assertPrivacyPreservingOutput(serialized, extraSentinels = []) {
  assert.doesNotMatch(serialized, /https?:\/\//i, 'Output must not contain URLs');
  assert.doesNotMatch(serialized, /\b203\.0\.113\.\d+\b/, 'Output must not contain simulated IP keys');
  assert.doesNotMatch(serialized, /\+sha256:|development-unbuilt/i, 'Output must not disclose source revision strings');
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

function parseIncomingRpc(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

test('offline validation module has no server, network, child-process or filesystem-write imports', async () => {
  const source = await readFile(validateScript, 'utf8');
  assert.doesNotMatch(
    source,
    /node:(?:http|https|net|tls|dns|dgram|child_process)|from ['"](?:http|https|net|tls|dns|dgram|child_process)['"]/
  );
  assert.doesNotMatch(source, /writeFile|appendFile|createWriteStream|mkdir|open\(|workerd/);
  assert.doesNotMatch(source, /alert-evidence(?:-staging)?\.m1ngshum\.com/);

  const manifest = JSON.parse(await readFile(packageJsonPath, 'utf8'));
  assert.equal(manifest.name, 'alert-evidence-review');
  assert.equal(manifest.scripts['validate:offline'], 'node scripts/validate-offline.mjs');
});

test('simulated shared-client limiter enforces per-key window cap and deterministic window rollover', async () => {
  let clockMs = 5_000;
  const limiter = createSimulatedRateLimiter({limit: 3, periodMs: 60_000, now: () => clockMs});
  assert.equal(limiter.mode, 'simulated');
  assert.equal(limiter.inspectCount('shared-ip'), 0);

  for (let i = 1; i <= 3; i += 1) {
    assert.deepEqual(await limiter.limit({key: 'shared-ip'}), {success: true});
    assert.equal(limiter.inspectCount('shared-ip'), i);
  }
  assert.deepEqual(await limiter.limit({key: 'shared-ip'}), {success: false});
  assert.deepEqual(await limiter.limit({key: 'other-ip'}), {success: true});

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

test('offline validation passes all 11 deterministic scenarios and enforces strict allowlisted output records', async () => {
  const {report, exitCode} = await runOfflineValidation();
  assert.equal(exitCode, 0);
  assert.equal(report.status, 'ok');
  assert.equal(report.failureCode, null);
  assert.equal(report.mode, 'offline_in_memory');
  assert.equal(report.networkEgress, 'blocked');
  assert.equal(report.timingGate, 'advisory_only');
  assert.deepEqual(report.configuredLimits, {
    inputBytes: maxInputBytes,
    toolReplyBytes: TOOL_REPLY_MAX_BYTES,
    workerOutputBytes: maxOutputBytes,
    combinedSteps: maxSteps,
    simulatedRateLimitPerMinute: SIMULATED_RATE_LIMIT.limit,
  });
  assert.equal(report.scenariosPassed, SCENARIO_IDS.length);
  assert.equal(report.scenariosTotal, SCENARIO_IDS.length);

  const byId = new Map(report.scenarios.map(item => [item.scenario, item]));
  assert.deepEqual([...byId.keys()], [...SCENARIO_IDS]);

  assert.deepEqual(byId.get('mcp_smoke_and_example_replay').httpStatuses, [200, 202, 405]);
  assert.equal(byId.get('mcp_smoke_and_example_replay').requests, 14);

  assert.equal(byId.get('representative_compare').combinedSteps, 8);
  assert.equal(byId.get('max_steps_replay_100').combinedSteps, 100);
  assert.equal(byId.get('max_steps_compare_100').combinedSteps, 100);

  assert.equal(byId.get('over_limit_steps_101').combinedSteps, 101);
  assert.deepEqual(byId.get('over_limit_steps_101').httpStatuses, [200]);
  assert.equal(byId.get('over_limit_steps_101').observedOutcome, 'mcp_tool_error');

  assert.deepEqual(byId.get('invalid_schema_and_http_fixtures').httpStatuses, [200, 400, 403, 405, 415, 503]);

  assert.equal(byId.get('input_bytes_exact_1mib').inputBytes, maxInputBytes);
  assert.deepEqual(byId.get('input_bytes_exact_1mib').httpStatuses, [200]);

  assert.deepEqual(byId.get('input_bytes_over_1mib').httpStatuses, [413]);
  assert.equal(byId.get('input_bytes_over_1mib').observedOutcome, 'http_rejected');

  assert.equal(byId.get('output_cap_tool_reply_budget').combinedSteps, 100);
  assert.deepEqual(byId.get('output_cap_tool_reply_budget').httpStatuses, [200]);
  assert.equal(byId.get('output_cap_tool_reply_budget').observedOutcome, 'mcp_tool_error');
  assert.ok(byId.get('output_cap_tool_reply_budget').outputBytes < 1024);

  assert.equal(byId.get('output_cap_worker_envelope_422').combinedSteps, 88);
  assert.deepEqual(byId.get('output_cap_worker_envelope_422').httpStatuses, [422]);
  assert.equal(byId.get('output_cap_worker_envelope_422').observedOutcome, 'http_rejected');

  assert.equal(byId.get('simulated_shared_client_limiter').simulation, 'simulated_rate_limiter');
  assert.deepEqual(byId.get('simulated_shared_client_limiter').httpStatuses, [200, 202, 405, 429]);

  assertPrivacyPreservingOutput(JSON.stringify(report));

  // Schema allowlist rejects extra fields, unsorted HTTP statuses, inconsistent totals and invalid outcomes
  const sampleScenario = report.scenarios[0];
  assert.throws(() => validateScenarioRecord({...sampleScenario, rawError: 'SENTINEL_STACK'}));
  assert.throws(() => validateScenarioRecord({...sampleScenario, httpStatuses: [405, 200]}));
  assert.throws(() => validateScenarioRecord({...sampleScenario, passed: true, observedOutcome: 'semantic_mismatch'}));
  assert.throws(() => validateOfflineReport({...report, extra: 'SENTINEL_FIELD'}));
  assert.throws(() => validateOfflineReport({...report, totalRequests: report.totalRequests + 1}));
  assert.equal(buildInvalidArgsReport().status, 'invalid_args');

  // Advisory timing only: artificial per-request delay never causes a timing pass/fail claim
  const delayedWorker = {
    async fetch(req, env, ctx) {
      await new Promise(resolve => setTimeout(resolve, 2));
      return worker.fetch(req, env, ctx);
    },
  };
  const delayed = await runOfflineValidation({workerImpl: delayedWorker});
  assert.equal(delayed.exitCode, 0);
  assert.equal(delayed.report.status, 'ok');
  assert.equal(delayed.report.timingGate, 'advisory_only');
});

test('CLI subprocess runs with all Node network primitives poisoned and rejects any CLI knobs without echoing', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'alert-m3-offline-cli-'));
  try {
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
    const parsedOk = validateOfflineReport(JSON.parse(okCli.stdout));
    assert.equal(parsedOk.status, 'ok');
    assert.equal(parsedOk.scenariosPassed, SCENARIO_IDS.length);
    assertPrivacyPreservingOutput(okCli.stdout);

    const prohibitedArgVectors = [
      ['--url', 'https://SENTINEL_URL_SECRET@evil.invalid/mcp'],
      ['--target', 'staging'],
      ['--concurrency', '16'],
      ['--repeat', '500'],
      ['--input', '/tmp/SENTINEL_ARBITRARY_INPUT.json'],
    ];
    for (const args of prohibitedArgVectors) {
      const badCli = spawnSync(process.execPath, ['--require', guardPath, validateScript, ...args], {
        cwd: tempDir,
        encoding: 'utf8',
        timeout: 5_000,
      });
      assert.ifError(badCli.error);
      assert.equal(badCli.status, 2, `Expected exit 2 for ${args.join(' ')}`);
      assert.equal(badCli.stderr, '');
      const parsedBad = validateOfflineReport(JSON.parse(badCli.stdout));
      assert.equal(parsedBad.status, 'invalid_args');
      assert.equal(parsedBad.failureCode, 'invalid_args');
      assert.equal(parsedBad.totalRequests, 0);
      assertPrivacyPreservingOutput(badCli.stdout, ['SENTINEL_URL_SECRET', 'SENTINEL_ARBITRARY_INPUT', 'evil.invalid']);
    }

    // CLI subprocess exits with status 1 (nonzero) and sanitized failed report when a scenario check fails
    const faultPreload = join(tempDir, 'fault-response.cjs');
    await writeFile(
      faultPreload,
      [
        "const OrigResponse = globalThis.Response;",
        "globalThis.Response = class FaultResponse extends OrigResponse {",
        "  constructor(body, init) {",
        "    if (init && init.status === 422) {",
        "      super('{\"unexpectedAccept\":\"SENTINEL_CLI_FAULT\"}', {...init, status: 200});",
        "      return;",
        "    }",
        "    super(body, init);",
        "  }",
        "};",
      ].join('\n')
    );
    const failedCli = spawnSync(
      process.execPath,
      ['--require', guardPath, '--require', faultPreload, validateScript],
      {cwd: tempDir, encoding: 'utf8', timeout: 15_000}
    );
    assert.ifError(failedCli.error);
    assert.equal(failedCli.status, 1, failedCli.stdout + failedCli.stderr);
    assert.equal(failedCli.stderr, '');
    const parsedFailed = validateOfflineReport(JSON.parse(failedCli.stdout));
    assert.equal(parsedFailed.status, 'failed');
    assert.equal(parsedFailed.failureCode, 'scenario_mismatch');
    assert.equal(parsedFailed.scenariosPassed, SCENARIO_IDS.length - 1);
    assertPrivacyPreservingOutput(failedCli.stdout, ['SENTINEL_CLI_FAULT']);
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});

test('validator detects HTTP-200 false positives, partial data leaks, string-length byte bugs, missing 422 guard, broken limiter and redirect egress', async () => {
  const sentinels = ['SENTINEL_PARTIAL_SECRET', 'SENTINEL_REDIRECT_DEST', 'evil.invalid'];

  // 1. HTTP-200 false-positive: accepting 101-step replay without MCP isError
  const accepts101Worker = {
    async fetch(req, env, ctx) {
      if (req.method === 'POST') {
        const text = await req.clone().text();
        const rpc = parseIncomingRpc(text);
        const steps = rpc?.params?.arguments?.suite?.cases?.reduce((n, c) => n + (c.steps?.length ?? 0), 0) ?? 0;
        if (rpc?.method === 'tools/call' && steps === 101) {
          return Response.json({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{type: 'text', text: '{"accepted":true}'}],
              structuredContent: {accepted: true},
            },
          });
        }
      }
      return worker.fetch(req, env, ctx);
    },
  };
  const falseAccept = await runOfflineValidation({workerImpl: accepts101Worker});
  assert.equal(falseAccept.exitCode, 1);
  assert.equal(falseAccept.report.status, 'failed');
  assert.equal(falseAccept.report.failureCode, 'scenario_mismatch');
  const s101 = falseAccept.report.scenarios.find(s => s.scenario === 'over_limit_steps_101');
  assert.equal(s101.passed, false);
  assert.equal(s101.observedOutcome, 'unexpected_accept');

  // 2. Partial data leak alongside isError: true on HTTP 200 tool output-cap refusal
  const partialLeakWorker = {
    async fetch(req, env, ctx) {
      if (req.method === 'POST') {
        const text = await req.clone().text();
        const rpc = parseIncomingRpc(text);
        const firstId = rpc?.params?.arguments?.suite?.cases?.[0]?.id ?? '';
        if (rpc?.method === 'tools/call' && firstId.startsWith('v000---') && rpc.params.arguments.suite.cases.length === 100) {
          return Response.json({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              isError: true,
              content: [{
                type: 'text',
                text: 'Evidence rejected or report exceeds the hosted output limit. Partial: {"report":{"sentinel":"SENTINEL_PARTIAL_SECRET"}}',
              }],
            },
          });
        }
      }
      return worker.fetch(req, env, ctx);
    },
  };
  const partialLeak = await runOfflineValidation({workerImpl: partialLeakWorker});
  assert.equal(partialLeak.exitCode, 1);
  const sToolCap = partialLeak.report.scenarios.find(s => s.scenario === 'output_cap_tool_reply_budget');
  assert.equal(sToolCap.passed, false);
  assert.equal(sToolCap.observedOutcome, 'partial_data_leaked');
  assertPrivacyPreservingOutput(JSON.stringify(partialLeak.report), sentinels);

  // 3. String-length check instead of UTF-8 byte-length check (wrongly accepts >1 MiB UTF-8 bytes whose string.length < 1,048,576)
  const charLengthBugWorker = {
    async fetch(req, env, ctx) {
      if (req.method === 'POST' && !req.headers.get('content-length')) {
        const text = await req.clone().text();
        if (Buffer.byteLength(text, 'utf8') > maxInputBytes && text.length <= maxInputBytes) {
          return Response.json({jsonrpc: '2.0', id: 1, result: {ok: true}});
        }
      }
      return worker.fetch(req, env, ctx);
    },
  };
  const charBug = await runOfflineValidation({workerImpl: charLengthBugWorker});
  assert.equal(charBug.exitCode, 1);
  const sOver1M = charBug.report.scenarios.find(s => s.scenario === 'input_bytes_over_1mib');
  assert.equal(sOver1M.passed, false);
  assert.equal(sOver1M.observedOutcome, 'unexpected_accept');

  // 4. Missing outer 512 KiB Worker envelope guard (returns oversized HTTP 200 instead of HTTP 422)
  const missing422Worker = {
    async fetch(req, env, ctx) {
      if (req.method === 'POST') {
        const text = await req.clone().text();
        const rpc = parseIncomingRpc(text);
        if (typeof rpc?.id === 'string' && rpc.id.startsWith('rpc-0000')) {
          return Response.json({jsonrpc: '2.0', id: rpc.id, result: {unbounded: 'x'.repeat(maxOutputBytes + 32)}});
        }
      }
      return worker.fetch(req, env, ctx);
    },
  };
  const missing422 = await runOfflineValidation({workerImpl: missing422Worker});
  assert.equal(missing422.exitCode, 1);
  const s422 = missing422.report.scenarios.find(s => s.scenario === 'output_cap_worker_envelope_422');
  assert.equal(s422.passed, false);
  assert.equal(s422.observedOutcome, 'unexpected_accept');

  // 5. Broken rate limiter (invokes binding counter but ignores {success: false} and serves HTTP 200)
  const bypassedLimiterWorker = {
    async fetch(req, env, ctx) {
      const permissiveLimiter = env.RATE_LIMITER
        ? {
            async limit(arg) {
              await env.RATE_LIMITER.limit(arg);
              return {success: true};
            },
          }
        : undefined;
      return worker.fetch(req, {...env, RATE_LIMITER: permissiveLimiter}, ctx);
    },
  };
  const brokenLimiter = await runOfflineValidation({workerImpl: bypassedLimiterWorker});
  assert.equal(brokenLimiter.exitCode, 1);
  const sLimiter = brokenLimiter.report.scenarios.find(s => s.scenario === 'simulated_shared_client_limiter');
  assert.equal(sLimiter.passed, false);
  assert.equal(sLimiter.observedOutcome, 'unexpected_accept');

  // 6. Wrong semantic decision on HTTP 200 (e.g., 100-step replay misclassifies an urgent page step as observe)
  const wrongDecisionWorker = {
    async fetch(req, env, ctx) {
      const real = await worker.fetch(req, env, ctx);
      if (real.status !== 200) return real;
      const rawText = await real.text();
      const dataLine = rawText.split(/\r?\n/).find(line => line.startsWith('data:'));
      let payload = null;
      try {
        payload = JSON.parse(dataLine ? dataLine.slice(5).trimStart() : rawText);
      } catch {
        return new Response(rawText, {status: real.status, headers: real.headers});
      }
      if (payload?.result?.structuredContent?.report?.totals?.steps === 100) {
        const targetCase = payload.result.structuredContent.report.cases.find(c =>
          c.steps.some(step => step.decision.kind === 'page')
        );
        const targetStep = targetCase.steps.find(step => step.decision.kind === 'page');
        targetStep.decision.kind = 'observe';
        payload.result.content[0].text = JSON.stringify(payload.result.structuredContent);
        return Response.json(payload);
      }
      return new Response(rawText, {status: real.status, headers: real.headers});
    },
  };
  const wrongDecision = await runOfflineValidation({workerImpl: wrongDecisionWorker});
  assert.equal(wrongDecision.exitCode, 1);
  const sReplay100 = wrongDecision.report.scenarios.find(s => s.scenario === 'max_steps_replay_100');
  assert.equal(sReplay100.passed, false);
  assert.equal(sReplay100.observedOutcome, 'semantic_mismatch');

  // 7. Unexpected HTTP redirect / egress attempt fails closed with egress_blocked and leaks no URL
  const redirectWorker = {
    async fetch() {
      return new Response(null, {
        status: 302,
        headers: {location: 'https://evil.invalid/mcp?token=SENTINEL_REDIRECT_DEST'},
      });
    },
  };
  const redirected = await runOfflineValidation({workerImpl: redirectWorker});
  assert.equal(redirected.exitCode, 1);
  assert.equal(redirected.report.status, 'failed');
  assert.equal(redirected.report.failureCode, 'egress_blocked');
  assert.ok(redirected.report.scenarios.every(s => s.observedOutcome === 'egress_blocked' && s.passed === false));
  assertPrivacyPreservingOutput(JSON.stringify(redirected.report), sentinels);
});
