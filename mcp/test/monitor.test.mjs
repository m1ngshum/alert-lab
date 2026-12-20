import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {access, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {constants as fsConstants} from 'node:fs';
import {createServer as createHttpServer} from 'node:http';
import {createServer as createNetServer} from 'node:net';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build as esbuild, stop as stopEsbuild} from 'esbuild';
import {policyDocument} from '../src/evidence.js';
import worker from '../src/worker.js';
import {
  REHEARSAL_SCENARIOS,
  TARGET_NAMES,
  createFakeAlertSink,
  rehearseFailureNotification,
  runMonitor,
  validateAlertRecord,
  validateStatusRecord,
} from '../scripts/monitor.mjs';

const require = createRequire(import.meta.url);
const mcpRoot = fileURLToPath(new URL('..', import.meta.url));
const monitorScript = fileURLToPath(new URL('../scripts/monitor.mjs', import.meta.url));
const capnpTemplatePath = fileURLToPath(new URL('./retained-workerd.capnp', import.meta.url));

function workerFetch({
  allowedHosts = '127.0.0.1:8788',
  limiter = {limit: async () => ({success: true})},
  delayMs = 0,
} = {}) {
  const env = limiter ? {ALLOWED_HOSTS: allowedHosts, RATE_LIMITER: limiter} : {ALLOWED_HOSTS: allowedHosts};
  return async (input, init = {}) => {
    if (delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    const req = new Request(input, init);
    req.headers.set('host', allowedHosts.split(',')[0]);
    return worker.fetch(req, env, {waitUntil() {}});
  };
}

function assertNoSentinels(serialized, sentinels) {
  assert.doesNotMatch(serialized, /https?:\/\//i, 'Output must never contain full URLs');
  for (const sentinel of sentinels) {
    assert.ok(!serialized.includes(sentinel), `Output leaked sentinel: ${sentinel}`);
  }
}

async function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

test('monitor source stays stateless with no filesystem or child-process imports', async () => {
  const source = await readFile(monitorScript, 'utf8');
  assert.doesNotMatch(source, /node:fs|from ['"]fs|node:child_process|child_process/);
  assert.deepEqual(TARGET_NAMES, ['local', 'staging', 'production']);
});

test('monitor is disabled by default in both programmatic and CLI entrypoints without network calls', async () => {
  let called = false;
  const result = await runMonitor({
    target: 'local',
    fetchImpl: async () => {
      called = true;
      throw new Error('Must not connect when disabled');
    },
  });
  assert.equal(called, false);
  assert.equal(result.exitCode, 2);
  assert.equal(result.alert, null);
  assert.equal(result.summary.status, 'disabled');
  assert.equal(result.summary.failureCode, 'disabled');
  assert.equal(result.summary.stage, 'config');
  assert.equal(result.summary.httpRequests, 0);

  const tempDir = await mkdtemp(join(tmpdir(), 'alert-monitor-disabled-'));
  try {
    const guard = join(tempDir, 'no-network.cjs');
    await writeFile(
      guard,
      "globalThis.fetch=()=>{require('node:fs').writeFileSync('network-used','1');throw new Error('Network blocked');};"
    );
    const env = {...process.env};
    delete env.ALERT_LAB_MONITOR_ENABLED;
    const run = spawnSync(
      process.execPath,
      ['--require', guard, monitorScript, '--target', 'https://SENTINEL_CRED@evil.invalid/mcp'],
      {cwd: tempDir, env, encoding: 'utf8', timeout: 5000}
    );
    assert.ifError(run.error);
    assert.equal(run.status, 2);
    assert.equal(run.stderr, '');
    assertNoSentinels(run.stdout, ['SENTINEL_CRED', 'evil.invalid']);
    const parsed = validateStatusRecord(JSON.parse(run.stdout));
    assert.equal(parsed.status, 'disabled');
    assert.equal(parsed.target, null);
    await assert.rejects(access(join(tempDir, 'network-used')), {code: 'ENOENT'});
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});

test('safe target selection and CLI validation reject URLs, bad ports, partial identities, and remote rehearsal sinks without echoing inputs', async () => {
  const sentinels = [
    'SENTINEL_CLI_SECRET',
    'alert-evidence.m1ngshum.com',
    '127.0.0.1',
    'evil.invalid',
  ];
  const badProgrammatic = [
    {target: 'https://alert-evidence.m1ngshum.com/mcp'},
    {target: 'http://127.0.0.1:8788/mcp'},
    {target: 'SENTINEL_CLI_SECRET'},
    {target: 'staging', port: 8788},
    {target: 'production', port: 443},
    {target: 'local', port: 0},
    {target: 'local', port: 70000},
    {target: 'local', timeoutMs: 10},
    {target: 'local', timeoutMs: 60000},
    {target: 'local', timeoutMs: 500, maxLatencyMs: 600},
    {target: 'local', failureThreshold: 0},
    {target: 'local', priorFailures: -1},
    {target: 'local', expected: {sourceRevision: 'SENTINEL_CLI_SECRET'}},
    {target: 'local', alertSink: 'https://evil.invalid/webhook?secret=SENTINEL_CLI_SECRET'},
  ];

  for (const bad of badProgrammatic) {
    let touchedNetwork = false;
    const res = await runMonitor({
      ...bad,
      enabled: true,
      fetchImpl: async () => {
        touchedNetwork = true;
        return new Response('unexpected');
      },
    });
    assert.equal(touchedNetwork, false);
    assert.equal(res.exitCode, 2);
    assert.equal(res.summary.status, 'failed');
    assert.equal(res.summary.failureCode, 'invalid_config');
    assertNoSentinels(JSON.stringify(res), sentinels);
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'alert-monitor-cli-'));
  try {
    const guard = join(tempDir, 'no-network.cjs');
    await writeFile(guard, "globalThis.fetch=()=>{throw new Error('Unexpected network call');};");
    const badCliArgSets = [
      ['--target', 'https://SENTINEL_CLI_SECRET@evil.invalid/mcp'],
      ['--target', 'staging', '--port', '8788'],
      ['--target', 'staging', '--rehearse-sink'],
      ['--source-revision', `${'a'.repeat(40)}+sha256:${'b'.repeat(64)}`],
      ['--source-revision', 'SENTINEL_CLI_SECRET', '--policy-version', '0.1.0'],
      ['--unknown-flag', 'SENTINEL_CLI_SECRET'],
      ['--rehearse-failure', 'SENTINEL_CLI_SECRET'],
      ['--rehearse-failure', 'timeout', '--target', 'local'],
    ];
    for (const args of badCliArgSets) {
      const run = spawnSync(
        process.execPath,
        ['--require', guard, monitorScript, ...args],
        {
          cwd: tempDir,
          env: {...process.env, ALERT_LAB_MONITOR_ENABLED: '1'},
          encoding: 'utf8',
          timeout: 5000,
        }
      );
      assert.ifError(run.error);
      assert.equal(run.status, 2, `Expected exit 2 for ${args.join(' ')}`);
      assert.equal(run.stderr, '');
      assertNoSentinels(run.stdout, sentinels);
      const parsed = validateStatusRecord(JSON.parse(run.stdout));
      assert.equal(parsed.failureCode, 'invalid_config');
    }
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});

test('one-shot monitor exercises real MCP initialization, discovery, policy read, and all seven tool checks', async () => {
  const expected = {
    sourceRevision: 'development-unbuilt',
    policyVersion: policyDocument().policyVersion,
  };
  const verified = await runMonitor({
    enabled: true,
    target: 'local',
    expected,
    fetchImpl: workerFetch(),
  });
  assert.equal(verified.exitCode, 0);
  assert.equal(verified.alert, null);
  assert.equal(verified.summary.status, 'ok');
  assert.equal(verified.summary.failureCode, null);
  assert.equal(verified.summary.stage, 'complete');
  assert.equal(verified.summary.httpStatus, 200);
  assert.equal(verified.summary.httpRequests, 13);
  assert.equal(verified.summary.checksPassed, 7);
  assert.equal(verified.summary.checksExpected, 7);
  assert.equal(verified.summary.identityVerified, true);
  assert.equal(verified.summary.alertStatus, 'not_needed');
  assertNoSentinels(JSON.stringify(verified), ['development-unbuilt']);

  const unverified = await runMonitor({
    enabled: true,
    target: 'local',
    fetchImpl: workerFetch(),
  });
  assert.equal(unverified.exitCode, 0);
  assert.equal(unverified.summary.status, 'ok');
  assert.equal(unverified.summary.identityVerified, false);
  assert.equal(unverified.summary.checksPassed, 7);
});

test('monitor enforces hard timeout, latency threshold, rate-limit, HTTP, redirect, and contract failures without sentinel disclosure', async () => {
  const sentinels = [
    'SENTINEL_TIMEOUT_SECRET',
    'SENTINEL_503_BODY_EVIDENCE',
    'SENTINEL_429_IP_203.0.113.42',
    'SENTINEL_REDIRECT_TOKEN',
    'SENTINEL_RAW_EXCEPTION_MSG',
    'SENTINEL_STALE_REVISION_ID',
    'evil.invalid',
  ];

  // 1. Hard timeout even if fetchImpl ignores AbortSignal
  const started = performance.now();
  const timedOut = await runMonitor({
    enabled: true,
    target: 'local',
    timeoutMs: 75,
    maxLatencyMs: 75,
    fetchImpl: () => new Promise(() => {}),
  });
  const wallMs = performance.now() - started;
  assert.ok(wallMs < 1500, `Timeout cleanup took too long: ${wallMs}ms`);
  assert.equal(timedOut.exitCode, 1);
  assert.equal(timedOut.summary.status, 'failed');
  assert.equal(timedOut.summary.failureCode, 'timeout');
  assert.equal(timedOut.summary.stage, 'initialize');

  // 2. Mid-run timeout during tool calls records partial checksPassed and stage
  let postCount = 0;
  const baseWorker = workerFetch();
  const midTimeout = await runMonitor({
    enabled: true,
    target: 'local',
    timeoutMs: 90,
    maxLatencyMs: 90,
    fetchImpl: async (input, init = {}) => {
      if (String(init.method ?? 'GET').toUpperCase() === 'POST') {
        postCount += 1;
        // initialize(1), initialized(2), tools/list(3), resources/list(4), resources/read(5), callTool#1(6), callTool#2(7 -> hang)
        if (postCount === 7) return new Promise(() => {});
      }
      return baseWorker(input, init);
    },
  });
  assert.equal(midTimeout.exitCode, 1);
  assert.equal(midTimeout.summary.failureCode, 'timeout');
  assert.equal(midTimeout.summary.stage, 'call_tool');
  assert.equal(midTimeout.summary.checksPassed, 1);

  // 3. Latency threshold breach after all 7 checks pass
  const slow = await runMonitor({
    enabled: true,
    target: 'local',
    maxLatencyMs: 50,
    timeoutMs: 3000,
    fetchImpl: workerFetch({delayMs: 8}),
  });
  assert.equal(slow.exitCode, 1);
  assert.equal(slow.summary.status, 'failed');
  assert.equal(slow.summary.failureCode, 'latency_exceeded');
  assert.equal(slow.summary.checksPassed, 7);

  // 4. Rate limit (429) with sentinel IP/text in body
  const limited = await runMonitor({
    enabled: true,
    target: 'local',
    fetchImpl: async () => new Response('Rate limited SENTINEL_429_IP_203.0.113.42', {
      status: 429,
      headers: {'retry-after': '60'},
    }),
  });
  assert.equal(limited.exitCode, 1);
  assert.equal(limited.summary.failureCode, 'rate_limited');
  assert.equal(limited.summary.httpStatus, 429);
  assertNoSentinels(JSON.stringify(limited), sentinels);

  // 5. Upstream HTTP 503 carrying sentinel body and headers
  const httpErr = await runMonitor({
    enabled: true,
    target: 'local',
    fetchImpl: async () => new Response('{"detail":"SENTINEL_503_BODY_EVIDENCE"}', {
      status: 503,
      headers: {'content-type': 'application/json', 'cf-ray': 'SENTINEL_TIMEOUT_SECRET'},
    }),
  });
  assert.equal(httpErr.exitCode, 1);
  assert.equal(httpErr.summary.failureCode, 'http_error');
  assert.equal(httpErr.summary.httpStatus, 503);
  assertNoSentinels(JSON.stringify(httpErr), sentinels);

  // 6. Redirect blocked before following Location header
  let followedRedirect = false;
  const redirected = await runMonitor({
    enabled: true,
    target: 'local',
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('evil.invalid')) followedRedirect = true;
      return new Response(null, {
        status: 302,
        headers: {location: 'https://evil.invalid/mcp?token=SENTINEL_REDIRECT_TOKEN'},
      });
    },
  });
  assert.equal(followedRedirect, false);
  assert.equal(redirected.exitCode, 1);
  assert.equal(redirected.summary.failureCode, 'redirect_blocked');
  assert.equal(redirected.summary.failureThreshold, 1);
  assertNoSentinels(JSON.stringify(redirected), sentinels);

  // 7. Off-target OAuth metadata discovery blocked if server returns 401 WWW-Authenticate
  const seenUrls = [];
  const authChallenge = await runMonitor({
    enabled: true,
    target: 'local',
    fetchImpl: async (input) => {
      seenUrls.push(String(input instanceof Request ? input.url : input));
      return new Response('Unauthorized SENTINEL_503_BODY_EVIDENCE', {
        status: 401,
        headers: {
          'www-authenticate': 'Bearer resource_metadata="https://evil.invalid/.well-known/oauth-protected-resource?secret=SENTINEL_REDIRECT_TOKEN"',
        },
      });
    },
  });
  assert.deepEqual(seenUrls, ['http://127.0.0.1:8788/mcp']);
  assert.equal(authChallenge.exitCode, 1);
  assertNoSentinels(JSON.stringify(authChallenge), sentinels);

  // 8. Raw network exception carrying sentinel message
  const rawThrow = await runMonitor({
    enabled: true,
    target: 'local',
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED SENTINEL_RAW_EXCEPTION_MSG');
    },
  });
  assert.equal(rawThrow.exitCode, 1);
  assert.equal(rawThrow.summary.failureCode, 'transport_error');
  assertNoSentinels(JSON.stringify(rawThrow), sentinels);

  // 9. Identity mismatch vs contract mismatch against Worker responses
  const mismatch = await runMonitor({
    enabled: true,
    target: 'local',
    expected: {
      sourceRevision: 'SENTINEL_STALE_REVISION_ID',
      policyVersion: policyDocument().policyVersion,
    },
    fetchImpl: workerFetch(),
  });
  assert.equal(mismatch.exitCode, 1);
  assert.equal(mismatch.summary.failureCode, 'identity_mismatch');
  assert.equal(mismatch.summary.stage, 'read_policy');
  assert.equal(mismatch.summary.failureThreshold, 1);
  assertNoSentinels(JSON.stringify(mismatch), sentinels);
});

test('CLI subprocess silences SDK console warnings and leaks zero sentinels on hostile server responses', async () => {
  const sentinels = [
    'SENTINEL_SDK_WARN_TOOL',
    'SENTINEL_HOSTILE_HEADER',
    'SENTINEL_SERVER_BODY',
    '127.0.0.1',
  ];
  const port = await getFreeLoopbackPort();
  const server = createHttpServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (req.method !== 'POST') {
        res.writeHead(405, {'content-type': 'application/json'});
        res.end('{"error":"SENTINEL_SERVER_BODY"}');
        return;
      }
      const msg = JSON.parse(raw);
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, {'content-type': 'application/json', 'x-debug': 'SENTINEL_HOSTILE_HEADER'});
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
            capabilities: {tools: {}, resources: {}},
            serverInfo: {name: 'SENTINEL_SERVER_BODY', version: '0.1.0'},
          },
        }));
        return;
      }
      // Return a tool with an invalid x-mcp-header schema annotation to trigger SDK console.warn
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [{
            name: 'SENTINEL_SDK_WARN_TOOL',
            inputSchema: {
              type: 'object',
              properties: {
                bad: {type: 'object', 'x-mcp-header': 'Authorization'},
              },
            },
          }],
        },
      }));
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  try {
    const run = await new Promise((resolve, reject) => {
      const proc = spawn(
        process.execPath,
        [monitorScript, '--target', 'local', '--port', String(port)],
        {
          cwd: mcpRoot,
          env: {...process.env, ALERT_LAB_MONITOR_ENABLED: '1'},
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      let stdout = '';
      let stderr = '';
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stdout.on('data', chunk => { stdout += chunk; });
      proc.stderr.on('data', chunk => { stderr += chunk; });
      proc.once('error', reject);
      proc.once('close', status => resolve({status, stdout, stderr}));
    });
    assert.equal(run.status, 1);
    assert.equal(run.stderr, '');
    assertNoSentinels(run.stdout, sentinels);
    const summary = validateStatusRecord(JSON.parse(run.stdout));
    assert.equal(summary.failureCode, 'contract_mismatch');
    assert.equal(summary.stage, 'discover_tools');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('local failure notification rehearsal verifies threshold suppression, sanitized alert payload, and sink failure handling', async () => {
  // Below consecutive threshold (1st transient failure of threshold 2) -> suppressed
  const suppressedSink = createFakeAlertSink();
  const firstTransient = await runMonitor({
    enabled: true,
    target: 'staging',
    failureThreshold: 2,
    priorFailures: 0,
    fetchImpl: async () => new Response('Unavailable SENTINEL_SECRET', {status: 503}),
    alertSink: suppressedSink.sink,
  });
  assert.equal(firstTransient.exitCode, 1);
  assert.equal(firstTransient.summary.consecutiveFailures, 1);
  assert.equal(firstTransient.summary.alertStatus, 'suppressed');
  assert.equal(suppressedSink.events.length, 0);

  // Reaches consecutive threshold (2nd transient failure of threshold 2) -> delivered
  const activeSink = createFakeAlertSink();
  const secondTransient = await runMonitor({
    enabled: true,
    target: 'staging',
    failureThreshold: 2,
    priorFailures: 1,
    fetchImpl: async () => new Response('Unavailable SENTINEL_SECRET', {status: 503}),
    alertSink: activeSink.sink,
  });
  assert.equal(secondTransient.exitCode, 1);
  assert.equal(secondTransient.summary.consecutiveFailures, 2);
  assert.equal(secondTransient.summary.alertStatus, 'delivered');
  assert.equal(activeSink.events.length, 1);
  const delivered = validateAlertRecord(activeSink.events[0]);
  assert.equal(delivered.target, 'staging');
  assert.equal(delivered.severity, 'high');
  assert.equal(delivered.failureCode, 'http_error');
  assert.equal(delivered.httpStatus, 503);
  assertNoSentinels(JSON.stringify(delivered), ['SENTINEL_SECRET', 'alert-evidence-staging.m1ngshum.com']);

  // Sink returning {ok: false} or timing out escalates exitCode to 3
  const falseSink = await runMonitor({
    enabled: true,
    target: 'local',
    failureThreshold: 1,
    fetchImpl: async () => new Response('error', {status: 500}),
    alertSink: async () => ({ok: false, detail: 'SENTINEL_SINK_DETAIL'}),
  });
  assert.equal(falseSink.exitCode, 3);
  assert.equal(falseSink.summary.alertStatus, 'failed');
  assertNoSentinels(JSON.stringify(falseSink), ['SENTINEL_SINK_DETAIL']);

  const hungSink = await runMonitor({
    enabled: true,
    target: 'local',
    failureThreshold: 1,
    sinkTimeoutMs: 40,
    fetchImpl: async () => new Response('error', {status: 500}),
    alertSink: () => new Promise(() => {}),
  });
  assert.equal(hungSink.exitCode, 3);
  assert.equal(hungSink.summary.alertStatus, 'failed');

  // Offline rehearsal scenarios via programmatic API and CLI with network blocked
  const tempDir = await mkdtemp(join(tmpdir(), 'alert-monitor-rehearse-'));
  try {
    const guard = join(tempDir, 'no-network.cjs');
    await writeFile(guard, "globalThis.fetch=()=>{throw new Error('Offline rehearsal must not use global fetch');};");
    for (const scenario of REHEARSAL_SCENARIOS) {
      const apiResult = await rehearseFailureNotification({scenario});
      assert.equal(apiResult.passed, true, `API rehearsal failed for ${scenario}`);
      if (scenario !== 'sink_failure') {
        validateAlertRecord(apiResult.alert);
      }
      assertNoSentinels(JSON.stringify(apiResult), ['stale-rehearsal-revision-do-not-disclose']);

      const cliRun = spawnSync(
        process.execPath,
        ['--require', guard, monitorScript, '--rehearse-failure', scenario],
        {cwd: tempDir, encoding: 'utf8', timeout: 5000}
      );
      assert.ifError(cliRun.error);
      assert.equal(cliRun.status, 0, cliRun.stdout + cliRun.stderr);
      assert.equal(cliRun.stderr, '');
      const cliParsed = JSON.parse(cliRun.stdout);
      assert.equal(cliParsed.passed, true);
      assert.equal(cliParsed.scenario, scenario);
      assertNoSentinels(cliRun.stdout, ['stale-rehearsal-revision-do-not-disclose']);
    }
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});

test('loopback workerd integration exercises no-egress Worker with isolated local limiter stub', async (t) => {
  let workerdBin;
  try {
    workerdBin = require('workerd').default;
    await access(workerdBin, fsConstants.X_OK);
  } catch {
    t.skip('workerd binary is unavailable on this platform');
    return;
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'alert-monitor-workerd-'));
  let child;
  try {
    const port = await getFreeLoopbackPort();
    const sourceRevision = `${'c'.repeat(40)}+sha256:${'d'.repeat(64)}`;
    const policyVersion = policyDocument().policyVersion;
    const workerOut = join(tempDir, 'worker.js');
    const capnpOut = join(tempDir, 'retained-workerd.capnp');

    await esbuild({
      entryPoints: [join(mcpRoot, 'src/worker.js')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      outfile: workerOut,
      define: {__SOURCE_REVISION__: JSON.stringify(sourceRevision)},
      external: ['cloudflare:*', 'node:*'],
      conditions: ['workerd', 'worker', 'browser'],
    });

    const template = await readFile(capnpTemplatePath, 'utf8');
    const capnp = template.replaceAll('127.0.0.1:8788', `127.0.0.1:${port}`);
    assert.match(capnp, /network = \(allow = \[\]\)/);
    assert.match(capnp, /globalOutbound = "no-egress"/);
    await writeFile(capnpOut, capnp, {mode: 0o600});

    child = spawn(workerdBin, ['serve', capnpOut], {
      cwd: tempDir,
      stdio: 'ignore',
    });

    const deadline = Date.now() + 5000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`workerd exited early with code ${child.exitCode}`);
      }
      try {
        const health = await fetch(`http://127.0.0.1:${port}/health`, {redirect: 'error'});
        if (health.status === 200) {
          ready = true;
          break;
        }
      } catch {
        // Retry until workerd binds loopback socket
      }
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.equal(ready, true, 'Loopback workerd did not become ready within 5s');

    const okRun = spawnSync(
      process.execPath,
      [
        monitorScript,
        '--target', 'local',
        '--port', String(port),
        '--source-revision', sourceRevision,
        '--policy-version', policyVersion,
      ],
      {
        cwd: tempDir,
        env: {...process.env, ALERT_LAB_MONITOR_ENABLED: '1'},
        encoding: 'utf8',
        timeout: 10000,
      }
    );
    assert.ifError(okRun.error);
    assert.equal(okRun.status, 0, okRun.stdout + okRun.stderr);
    assert.equal(okRun.stderr, '');
    assertNoSentinels(okRun.stdout, [sourceRevision, String(port)]);
    const okSummary = validateStatusRecord(JSON.parse(okRun.stdout));
    assert.equal(okSummary.status, 'ok');
    assert.equal(okSummary.checksPassed, 7);
    assert.equal(okSummary.httpRequests, 13);
    assert.equal(okSummary.identityVerified, true);

    const wrongRevision = `${'e'.repeat(40)}+sha256:${'f'.repeat(64)}`;
    const mismatchRun = spawnSync(
      process.execPath,
      [
        monitorScript,
        '--target', 'local',
        '--port', String(port),
        '--source-revision', wrongRevision,
        '--policy-version', policyVersion,
        '--rehearse-sink',
      ],
      {
        cwd: tempDir,
        env: {...process.env, ALERT_LAB_MONITOR_ENABLED: '1'},
        encoding: 'utf8',
        timeout: 10000,
      }
    );
    assert.ifError(mismatchRun.error);
    assert.equal(mismatchRun.status, 1, mismatchRun.stdout + mismatchRun.stderr);
    assert.equal(mismatchRun.stderr, '');
    assertNoSentinels(mismatchRun.stdout, [sourceRevision, wrongRevision, String(port)]);
    const mismatchSummary = validateStatusRecord(JSON.parse(mismatchRun.stdout));
    assert.equal(mismatchSummary.status, 'failed');
    assert.equal(mismatchSummary.failureCode, 'identity_mismatch');
    assert.equal(mismatchSummary.stage, 'read_policy');
    assert.equal(mismatchSummary.alertStatus, 'delivered');
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
          resolve();
        }, 1000);
        timer.unref?.();
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await stopEsbuild();
    await rm(tempDir, {recursive: true, force: true});
  }
});
