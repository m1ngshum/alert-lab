import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {access, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {constants as fsConstants} from 'node:fs';
import {createServer as createHttpServer} from 'node:http';
import {createServer as createNetServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {build as esbuild, stop as stopEsbuild} from 'esbuild';
import {policyDocument} from '../src/evidence.js';
import worker from '../src/worker.js';
import {
  MAX_CONSECUTIVE_FAILURES,
  REHEARSAL_SCENARIOS,
  TARGET_NAMES,
  createFakeAlertSink,
  parseCliArgs,
  rehearseFailureNotification,
  runMonitor,
  validateAlertRecord,
  validateStatusRecord,
} from '../scripts/monitor.mjs';

const mcpRoot = fileURLToPath(new URL('..', import.meta.url));
const monitorScript = fileURLToPath(new URL('../scripts/monitor.mjs', import.meta.url));
const workerdBin = fileURLToPath(new URL('../node_modules/.bin/workerd', import.meta.url));
const capnpTemplatePath = fileURLToPath(new URL('./retained-workerd.capnp', import.meta.url));

const SAFE_PROBE_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EADDRINUSE',
  'EACCES',
  'EPERM',
  'ETIMEDOUT',
]);

function workerFetch({
  allowedHosts = '127.0.0.1:8788',
  limiter = {limit: async () => ({success: true})},
  delayMs = 0,
  onGet = null,
  onPost = null,
} = {}) {
  const env = limiter ? {ALLOWED_HOSTS: allowedHosts, RATE_LIMITER: limiter} : {ALLOWED_HOSTS: allowedHosts};
  return async (input, init = {}) => {
    if (delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    const req = new Request(input, init);
    req.headers.set('host', allowedHosts.split(',')[0]);
    const method = req.method.toUpperCase();
    if (method === 'GET' && onGet) return onGet(req);
    if (method === 'POST' && onPost) {
      const bodyText = await req.clone().text();
      let rpc = null;
      try { rpc = JSON.parse(bodyText); } catch {}
      const intercepted = await onPost(req, rpc, () => worker.fetch(req, env, {waitUntil() {}}));
      if (intercepted) return intercepted;
    }
    return worker.fetch(req, env, {waitUntil() {}});
  };
}

function spawnAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {...options, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', chunk => { stdout += chunk; });
    proc.stderr.on('data', chunk => { stderr += chunk; });
    proc.once('error', reject);
    proc.once('close', status => resolve({status, stdout, stderr}));
  });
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

function sanitizeProbeErrorCode(error) {
  const raw = error?.cause?.code ?? error?.code;
  return typeof raw === 'string' && SAFE_PROBE_ERROR_CODES.has(raw) ? raw : 'unavailable';
}

async function stopProcessGroup(child) {
  if (!child || child.exitCode !== null) return;
  const signalChild = sig => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch {}
  };
  signalChild('SIGTERM');
  await new Promise(resolve => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) signalChild('SIGKILL');
      resolve();
    }, 1000);
    timer.unref?.();
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test('monitor source stays stateless with no filesystem or child-process imports and accepts large elapsedMs', async () => {
  const source = await readFile(monitorScript, 'utf8');
  assert.doesNotMatch(source, /node:fs|from ['"]fs|node:child_process|child_process/);
  assert.deepEqual(TARGET_NAMES, ['local', 'staging', 'production']);

  const longStatus = validateStatusRecord({
    schema: 1,
    kind: 'mcp_synthetic_status',
    target: 'local',
    status: 'failed',
    failureCode: 'timeout',
    stage: 'initialize',
    httpStatus: null,
    httpRequests: 1,
    checksPassed: 0,
    checksExpected: 7,
    identityVerified: false,
    consecutiveFailures: 2,
    failureThreshold: 2,
    elapsedMs: 86_400_000,
    maxLatencyMs: 5000,
    timeoutMs: 10000,
    alertStatus: 'delivered',
  });
  assert.equal(longStatus.elapsedMs, 86_400_000);

  const longAlert = validateAlertRecord({
    schema: 1,
    kind: 'mcp_synthetic_alert',
    service: 'alert-evidence-review',
    target: 'local',
    severity: 'high',
    failureCode: 'timeout',
    stage: 'initialize',
    httpStatus: null,
    httpRequests: 1,
    checksPassed: 0,
    checksExpected: 7,
    consecutiveFailures: 2,
    failureThreshold: 2,
    elapsedMs: 86_400_000,
    maxLatencyMs: 5000,
    timeoutMs: 10000,
  });
  assert.equal(longAlert.elapsedMs, 86_400_000);
});

test('monitor is disabled by default and distinguishes omitted target from explicit null and invalid targetless inputs', async () => {
  let called = false;
  const unexpectedFetch = async () => {
    called = true;
    throw new Error('Must not connect');
  };

  // Omitted target when disabled defaults to 'local'
  const omittedDisabled = await runMonitor({fetchImpl: unexpectedFetch});
  assert.equal(omittedDisabled.exitCode, 2);
  assert.equal(omittedDisabled.summary.status, 'disabled');
  assert.equal(omittedDisabled.summary.target, 'local');

  // Explicit target: null when disabled preserves null
  const nullDisabled = await runMonitor({target: null, fetchImpl: unexpectedFetch});
  assert.equal(nullDisabled.exitCode, 2);
  assert.equal(nullDisabled.summary.status, 'disabled');
  assert.equal(nullDisabled.summary.target, null);

  // Explicit target: null when enabled is rejected before any fetch
  const nullEnabled = await runMonitor({enabled: true, target: null, fetchImpl: unexpectedFetch});
  assert.equal(called, false);
  assert.equal(nullEnabled.exitCode, 2);
  assert.equal(nullEnabled.summary.status, 'failed');
  assert.equal(nullEnabled.summary.failureCode, 'invalid_config');
  assert.equal(nullEnabled.summary.target, null);
  assert.equal(nullEnabled.summary.httpRequests, 0);

  // Targetless invalid programmatic options report target: null
  const targetlessInvalid = await runMonitor({enabled: true, timeoutMs: 10, fetchImpl: unexpectedFetch});
  assert.equal(called, false);
  assert.equal(targetlessInvalid.exitCode, 2);
  assert.equal(targetlessInvalid.summary.failureCode, 'invalid_config');
  assert.equal(targetlessInvalid.summary.target, null);

  const sentinels = ['SENTINEL_CLI_SECRET', 'alert-evidence.m1ngshum.com', '127.0.0.1', 'evil.invalid'];
  const badProgrammatic = [
    {target: 'https://alert-evidence.m1ngshum.com/mcp', expectedTarget: null},
    {target: 'http://127.0.0.1:8788/mcp', expectedTarget: null},
    {target: 'SENTINEL_CLI_SECRET', expectedTarget: null},
    {target: 'staging', port: 8788, expectedTarget: 'staging'},
    {target: 'production', port: 443, expectedTarget: 'production'},
    {target: 'local', port: 0, expectedTarget: 'local'},
    {port: 70000, expectedTarget: null},
    {timeoutMs: 60000, expectedTarget: null},
    {target: 'local', timeoutMs: 500, maxLatencyMs: 600, expectedTarget: 'local'},
    {failureThreshold: 0, expectedTarget: null},
    {priorFailures: -1, expectedTarget: null},
    {expected: {sourceRevision: 'SENTINEL_CLI_SECRET'}, expectedTarget: null},
    {alertSink: 'https://evil.invalid/webhook?secret=SENTINEL_CLI_SECRET', expectedTarget: null},
  ];
  for (const {expectedTarget, ...bad} of badProgrammatic) {
    const res = await runMonitor({...bad, enabled: true, fetchImpl: unexpectedFetch});
    assert.equal(called, false);
    assert.equal(res.exitCode, 2);
    assert.equal(res.summary.failureCode, 'invalid_config');
    assert.equal(res.summary.target, expectedTarget);
    assertNoSentinels(JSON.stringify(res), sentinels);
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'alert-monitor-cli-'));
  try {
    const guard = join(tempDir, 'no-network.cjs');
    await writeFile(guard, "globalThis.fetch=()=>{throw new Error('Unexpected network call');};");

    // Disabled CLI with valid explicit target
    const envDisabled = {...process.env};
    delete envDisabled.ALERT_LAB_MONITOR_ENABLED;
    const disabledCli = spawnSync(
      process.execPath,
      ['--require', guard, monitorScript, '--target', 'staging'],
      {cwd: tempDir, env: envDisabled, encoding: 'utf8', timeout: 5000}
    );
    assert.ifError(disabledCli.error);
    assert.equal(disabledCli.status, 2);
    assert.equal(disabledCli.stderr, '');
    const disabledParsed = validateStatusRecord(JSON.parse(disabledCli.stdout));
    assert.equal(disabledParsed.status, 'disabled');
    assert.equal(disabledParsed.target, 'staging');

    // Invalid CLI/rehearsal inputs report invalid_config and expected target (null when targetless)
    const badCliCases = [
      {args: ['--target', 'https://SENTINEL_CLI_SECRET@evil.invalid/mcp'], expectedTarget: null},
      {args: ['--unknown-flag', 'SENTINEL_CLI_SECRET'], expectedTarget: null},
      {args: ['--port', '99999'], expectedTarget: null},
      {args: ['--source-revision', `${'a'.repeat(40)}+sha256:${'b'.repeat(64)}`], expectedTarget: null},
      {args: ['--source-revision', 'SENTINEL_CLI_SECRET', '--policy-version', '0.1.0'], expectedTarget: null},
      {args: ['--rehearse-failure', 'SENTINEL_CLI_SECRET'], expectedTarget: null},
      {args: ['--rehearse-failure', 'timeout', '--target', 'local'], expectedTarget: null},
      {args: ['--target', 'local', '--target', 'staging'], expectedTarget: 'local'},
      {args: ['--target', 'staging', '--port', '8788'], expectedTarget: 'staging'},
      {args: ['--target', 'staging', '--rehearse-sink'], expectedTarget: 'staging'},
    ];
    for (const {args, expectedTarget} of badCliCases) {
      const cli = parseCliArgs(args);
      assert.equal(cli.invalid, true, `Expected invalid for ${args.join(' ')}`);
      assert.equal(cli.validTarget, expectedTarget);
      assertNoSentinels(JSON.stringify(cli), sentinels);
    }

    for (const [args, env] of [
      [['--unknown-flag', 'SENTINEL_CLI_SECRET'], envDisabled],
      [['--target', 'https://SENTINEL_CLI_SECRET@evil.invalid/mcp'], {...envDisabled, ALERT_LAB_MONITOR_ENABLED: '1'}],
      [['--rehearse-failure', 'SENTINEL_CLI_SECRET'], envDisabled],
    ]) {
      const run = spawnSync(
        process.execPath,
        ['--require', guard, monitorScript, ...args],
        {cwd: tempDir, env, encoding: 'utf8', timeout: 5000}
      );
      assert.ifError(run.error);
      assert.equal(run.status, 2);
      assert.equal(run.stderr, '');
      assertNoSentinels(run.stdout, sentinels);
      const parsed = validateStatusRecord(JSON.parse(run.stdout));
      assert.equal(parsed.failureCode, 'invalid_config');
      assert.equal(parsed.target, null);
    }
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});

test('one-shot monitor exercises real MCP initialization, discovery, policy read, seven tool checks, and expected GET 405', async () => {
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
  assert.equal(verified.summary.identityVerified, true);
  assert.equal(verified.summary.alertStatus, 'not_needed');
  assertNoSentinels(JSON.stringify(verified), ['development-unbuilt']);

  // Delayed GET 405 (slower than all POSTs) still succeeds within deadline with exact 13 requests
  const delayed405 = await runMonitor({
    enabled: true,
    target: 'local',
    expected,
    fetchImpl: workerFetch({
      onGet: async () => {
        await new Promise(resolve => setTimeout(resolve, 160));
        return new Response('{"error":"Use stateless MCP POST requests."}', {
          status: 405,
          headers: {'content-type': 'application/json'},
        });
      },
    }),
  });
  assert.equal(delayed405.exitCode, 0);
  assert.equal(delayed405.summary.status, 'ok');
  assert.equal(delayed405.summary.httpStatus, 200);
  assert.equal(delayed405.summary.httpRequests, 13);
  assert.equal(delayed405.summary.identityVerified, true);
});

test('background GET probe fails closed on immediate and delayed redirect, 429, 5xx, 2xx, network rejection, and hang', async () => {
  const expected = {
    sourceRevision: 'development-unbuilt',
    policyVersion: policyDocument().policyVersion,
  };
  const sentinels = ['SENTINEL_GET_REDIRECT', 'SENTINEL_GET_BODY', '127.0.0.1'];

  // 1. Immediate GET 302 (same-origin Location must not trigger extra redirect requests or stale POST 200)
  const get302 = await runMonitor({
    enabled: true,
    target: 'local',
    expected,
    fetchImpl: workerFetch({
      onGet: async () => new Response(null, {
        status: 302,
        headers: {location: 'http://127.0.0.1:8788/mcp?token=SENTINEL_GET_REDIRECT'},
      }),
    }),
  });
  assert.equal(get302.exitCode, 1);
  assert.equal(get302.summary.status, 'failed');
  assert.equal(get302.summary.failureCode, 'redirect_blocked');
  assert.equal(get302.summary.httpStatus, 302);
  assert.equal(get302.summary.stage, 'initialize');
  assert.equal(get302.summary.identityVerified, false);
  assert.equal(get302.summary.failureThreshold, 1);
  assert.ok(get302.summary.httpRequests <= 4, `Expected fast abort without extra requests, got ${get302.summary.httpRequests}`);
  assertNoSentinels(JSON.stringify(get302), sentinels);

  // 2. Delayed opaque redirect on GET reports httpStatus: null, never stale POST 200
  const opaqueGet = await runMonitor({
    enabled: true,
    target: 'local',
    expected,
    fetchImpl: workerFetch({
      onGet: async () => {
        await new Promise(resolve => setTimeout(resolve, 140));
        return {status: 0, type: 'opaqueredirect', body: null};
      },
    }),
  });
  assert.equal(opaqueGet.exitCode, 1);
  assert.equal(opaqueGet.summary.failureCode, 'redirect_blocked');
  assert.equal(opaqueGet.summary.httpStatus, null);
  assert.equal(opaqueGet.summary.identityVerified, false);
  assert.equal(opaqueGet.summary.httpRequests, 13);

  // 3. Immediate and 160ms delayed GET 429
  for (const delay of [0, 160]) {
    const get429 = await runMonitor({
      enabled: true,
      target: 'local',
      expected,
      fetchImpl: workerFetch({
        onGet: async () => {
          if (delay) await new Promise(resolve => setTimeout(resolve, delay));
          return new Response('Rate limited SENTINEL_GET_BODY', {status: 429});
        },
      }),
    });
    assert.equal(get429.exitCode, 1);
    assert.equal(get429.summary.status, 'failed');
    assert.equal(get429.summary.failureCode, 'rate_limited');
    assert.equal(get429.summary.httpStatus, 429);
    assert.equal(get429.summary.stage, 'initialize');
    assert.equal(get429.summary.identityVerified, false);
    if (delay === 0) assert.ok(get429.summary.httpRequests <= 4);
    else assert.equal(get429.summary.httpRequests, 13);
    assertNoSentinels(JSON.stringify(get429), sentinels);
  }

  // 4. Immediate and delayed GET 500
  for (const delay of [0, 140]) {
    const get500 = await runMonitor({
      enabled: true,
      target: 'local',
      expected,
      fetchImpl: workerFetch({
        onGet: async () => {
          if (delay) await new Promise(resolve => setTimeout(resolve, delay));
          return new Response('Internal SENTINEL_GET_BODY', {status: 500});
        },
      }),
    });
    assert.equal(get500.exitCode, 1);
    assert.equal(get500.summary.failureCode, 'http_error');
    assert.equal(get500.summary.httpStatus, 500);
    assert.equal(get500.summary.stage, 'initialize');
    assert.equal(get500.summary.identityVerified, false);
    assertNoSentinels(JSON.stringify(get500), sentinels);
  }

  // 5. Unexpected GET 200 SSE stream fails closed as contract_mismatch without reconnecting
  const get200 = await runMonitor({
    enabled: true,
    target: 'local',
    expected,
    fetchImpl: workerFetch({
      onGet: async () => new Response('data: SENTINEL_GET_BODY\n\n', {
        status: 200,
        headers: {'content-type': 'text/event-stream'},
      }),
    }),
  });
  assert.equal(get200.exitCode, 1);
  assert.equal(get200.summary.failureCode, 'contract_mismatch');
  assert.equal(get200.summary.httpStatus, 200);
  assert.equal(get200.summary.identityVerified, false);

  // 6. Immediate and delayed GET network rejection reports transport_error and httpStatus: null
  for (const delay of [0, 140]) {
    const getNetErr = await runMonitor({
      enabled: true,
      target: 'local',
      expected,
      fetchImpl: workerFetch({
        onGet: async () => {
          if (delay) await new Promise(resolve => setTimeout(resolve, delay));
          throw new Error('socket reset SENTINEL_GET_BODY');
        },
      }),
    });
    assert.equal(getNetErr.exitCode, 1);
    assert.equal(getNetErr.summary.failureCode, 'transport_error');
    assert.equal(getNetErr.summary.httpStatus, null);
    assert.equal(getNetErr.summary.stage, 'initialize');
    assert.equal(getNetErr.summary.identityVerified, false);
    assertNoSentinels(JSON.stringify(getNetErr), sentinels);
  }

  // 7. Hanging GET aborts at single overall deadline with timeout and httpStatus: null
  const hungGet = await runMonitor({
    enabled: true,
    target: 'local',
    expected,
    timeoutMs: 180,
    maxLatencyMs: 180,
    fetchImpl: workerFetch({
      onGet: () => new Promise(() => {}),
    }),
  });
  assert.equal(hungGet.exitCode, 1);
  assert.equal(hungGet.summary.failureCode, 'timeout');
  assert.equal(hungGet.summary.httpStatus, null);
  assert.equal(hungGet.summary.stage, 'initialize');
  assert.equal(hungGet.summary.identityVerified, false);
  assert.equal(hungGet.summary.httpRequests, 13);

  // 8. CLI subprocess against loopback server with delayed GET 429 and hanging GET exits cleanly
  const port = await getFreeLoopbackPort();
  let getMode = 'delayed_429';
  const baseFetch = workerFetch({allowedHosts: `127.0.0.1:${port}`});
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      if (req.method === 'GET') {
        if (getMode === 'hang') return; // Leave hanging until client aborts
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(429, {'content-type': 'text/plain'});
            res.end('Delayed 429 SENTINEL_GET_BODY');
          }
        }, 160);
        return;
      }
      const body = Buffer.concat(chunks);
      const webRes = await baseFetch(`http://127.0.0.1:${port}${req.url}`, {
        method: req.method,
        headers: req.headers,
        body: body.length ? body : undefined,
      });
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
      const out = Buffer.from(await webRes.arrayBuffer());
      res.end(out);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  try {
    const delayedCli = await spawnAsync(
      process.execPath,
      [monitorScript, '--target', 'local', '--port', String(port)],
      {cwd: mcpRoot, env: {...process.env, ALERT_LAB_MONITOR_ENABLED: '1'}}
    );
    assert.equal(delayedCli.status, 1);
    assert.equal(delayedCli.stderr, '');
    assertNoSentinels(delayedCli.stdout, sentinels);
    const delayedSummary = validateStatusRecord(JSON.parse(delayedCli.stdout));
    assert.equal(delayedSummary.failureCode, 'rate_limited');
    assert.equal(delayedSummary.httpStatus, 429);

    getMode = 'hang';
    const hungCli = await spawnAsync(
      process.execPath,
      [monitorScript, '--target', 'local', '--port', String(port), '--timeout-ms', '200', '--max-latency-ms', '200'],
      {cwd: mcpRoot, env: {...process.env, ALERT_LAB_MONITOR_ENABLED: '1'}}
    );
    assert.equal(hungCli.status, 1);
    assert.equal(hungCli.stderr, '');
    const hungSummary = validateStatusRecord(JSON.parse(hungCli.stdout));
    assert.equal(hungSummary.failureCode, 'timeout');
    assert.equal(hungSummary.httpStatus, null);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('contract errors on HTTP 200 trigger immediate contract_mismatch while post-200 network errors stay transport_error', async () => {
  const sentinels = [
    'SENTINEL_BAD_POLICY_JSON',
    'SENTINEL_RPC_ERROR',
    'SENTINEL_HTML_PAGE',
    'SENTINEL_POST200_NET_ERR',
  ];

  // 1. Malformed policy JSON -> immediate contract_mismatch (threshold 1, delivered on first failure)
  const badPolicySink = createFakeAlertSink();
  const badPolicy = await runMonitor({
    enabled: true,
    target: 'local',
    priorFailures: 0,
    failureThreshold: 2,
    alertSink: badPolicySink.sink,
    fetchImpl: workerFetch({
      onPost: async (_req, rpc) => {
        if (rpc?.method !== 'resources/read') return null;
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            contents: [{uri: 'alert-lab://policy/current', mimeType: 'application/json', text: '{SENTINEL_BAD_POLICY_JSON'}],
          },
        }), {status: 200, headers: {'content-type': 'application/json'}});
      },
    }),
  });
  assert.equal(badPolicy.exitCode, 1);
  assert.equal(badPolicy.summary.failureCode, 'contract_mismatch');
  assert.equal(badPolicy.summary.stage, 'read_policy');
  assert.equal(badPolicy.summary.httpStatus, 200);
  assert.equal(badPolicy.summary.failureThreshold, 1);
  assert.equal(badPolicy.summary.alertStatus, 'delivered');
  assert.equal(badPolicySink.events.length, 1);
  assert.equal(badPolicySink.events[0].severity, 'critical');
  assertNoSentinels(JSON.stringify(badPolicy), sentinels);

  // 2. Missing positive structure on callTool -> immediate contract_mismatch
  const missingStructSink = createFakeAlertSink();
  const missingStruct = await runMonitor({
    enabled: true,
    target: 'local',
    priorFailures: 0,
    failureThreshold: 2,
    alertSink: missingStructSink.sink,
    fetchImpl: workerFetch({
      onPost: async (_req, rpc) => {
        if (rpc?.method !== 'tools/call') return null;
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {content: [{type: 'text', text: '{}'}], structuredContent: {}},
        }), {status: 200, headers: {'content-type': 'application/json'}});
      },
    }),
  });
  assert.equal(missingStruct.exitCode, 1);
  assert.equal(missingStruct.summary.failureCode, 'contract_mismatch');
  assert.equal(missingStruct.summary.stage, 'call_tool');
  assert.equal(missingStruct.summary.httpStatus, 200);
  assert.equal(missingStruct.summary.alertStatus, 'delivered');

  // 3. JSON-RPC error object or non-JSON content-type on HTTP 200 -> immediate contract_mismatch
  const rpcError = await runMonitor({
    enabled: true,
    target: 'local',
    priorFailures: 0,
    failureThreshold: 2,
    fetchImpl: workerFetch({
      onPost: async (_req, rpc) => {
        if (rpc?.method !== 'tools/list') return null;
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          error: {code: -32601, message: 'Method missing SENTINEL_RPC_ERROR'},
        }), {status: 200, headers: {'content-type': 'application/json'}});
      },
    }),
  });
  assert.equal(rpcError.exitCode, 1);
  assert.equal(rpcError.summary.failureCode, 'contract_mismatch');
  assert.equal(rpcError.summary.stage, 'discover_tools');
  assert.equal(rpcError.summary.httpStatus, 200);
  assert.equal(rpcError.summary.failureThreshold, 1);
  assertNoSentinels(JSON.stringify(rpcError), sentinels);

  const html200 = await runMonitor({
    enabled: true,
    target: 'local',
    fetchImpl: async () => new Response('<html>SENTINEL_HTML_PAGE</html>', {
      status: 200,
      headers: {'content-type': 'text/html'},
    }),
  });
  assert.equal(html200.exitCode, 1);
  assert.equal(html200.summary.failureCode, 'contract_mismatch');
  assert.equal(html200.summary.httpStatus, 200);
  assertNoSentinels(JSON.stringify(html200), sentinels);

  // 4. Genuine network rejection AFTER prior HTTP 200 responses stays transport_error (deferred threshold 2, httpStatus null)
  const transientSink = createFakeAlertSink();
  const post200NetErr = await runMonitor({
    enabled: true,
    target: 'local',
    priorFailures: 0,
    failureThreshold: 2,
    alertSink: transientSink.sink,
    fetchImpl: workerFetch({
      onPost: async (_req, rpc) => {
        if (rpc?.method === 'resources/read') {
          throw new TypeError('fetch failed SENTINEL_POST200_NET_ERR');
        }
        return null;
      },
    }),
  });
  assert.equal(post200NetErr.exitCode, 1);
  assert.equal(post200NetErr.summary.failureCode, 'transport_error');
  assert.equal(post200NetErr.summary.stage, 'read_policy');
  assert.equal(post200NetErr.summary.httpStatus, null);
  assert.equal(post200NetErr.summary.failureThreshold, 2);
  assert.equal(post200NetErr.summary.alertStatus, 'suppressed');
  assert.equal(transientSink.events.length, 0);
  assertNoSentinels(JSON.stringify(post200NetErr), sentinels);

  // 5. Mid-stream body failure on HTTP 200 also stays transport_error with httpStatus null
  const streamReset = await runMonitor({
    enabled: true,
    target: 'local',
    fetchImpl: workerFetch({
      onPost: async (_req, rpc) => {
        if (rpc?.method !== 'resources/read') return null;
        const broken = new ReadableStream({
          pull(controller) {
            controller.error(new Error('ECONNRESET SENTINEL_POST200_NET_ERR'));
          },
        });
        return new Response(broken, {status: 200, headers: {'content-type': 'application/json'}});
      },
    }),
  });
  assert.equal(streamReset.exitCode, 1);
  assert.equal(streamReset.summary.failureCode, 'transport_error');
  assert.equal(streamReset.summary.httpStatus, null);
  assertNoSentinels(JSON.stringify(streamReset), sentinels);

  // 6. Enforce exact one-shot initialized 202, immediate 202 rejection on other RPCs, and single-page listings
  const expected = {
    sourceRevision: 'development-unbuilt',
    policyVersion: policyDocument().policyVersion,
  };
  for (const [label, respond, expectedCode, expectedStatus] of [
    ['initialized 200 {}', () => new Response('{}', {status: 200, headers: {'content-type': 'application/json'}}), 'contract_mismatch', 200],
    ['initialized 204', () => new Response(null, {status: 204}), 'contract_mismatch', 204],
    ['initialized 302', () => new Response(null, {status: 302, headers: {location: 'https://evil.invalid/mcp'}}), 'redirect_blocked', 302],
    ['initialized 429', () => new Response('limit', {status: 429}), 'rate_limited', 429],
    ['initialized 503', () => new Response('down', {status: 503}), 'http_error', 503],
    ['initialized network error', () => { throw new TypeError('fetch failed SENTINEL_POST200_NET_ERR'); }, 'transport_error', null],
    ['initialized hang', () => new Promise(() => {}), 'timeout', null],
  ]) {
    const isHang = label === 'initialized hang';
    const res = await runMonitor({
      enabled: true,
      target: 'local',
      expected,
      timeoutMs: isHang ? 80 : 5000,
      maxLatencyMs: isHang ? 80 : 5000,
      fetchImpl: workerFetch({
        onPost: async (_req, rpc) => (rpc?.method === 'notifications/initialized' ? respond() : null),
      }),
    });
    assert.equal(res.exitCode, 1, label);
    assert.equal(res.summary.failureCode, expectedCode, label);
    assert.equal(res.summary.stage, 'initialize', label);
    assert.equal(res.summary.httpStatus, expectedStatus, label);
    assert.equal(res.summary.httpRequests, 2, label);
    assert.equal(res.summary.identityVerified, false, label);
    assertNoSentinels(JSON.stringify(res), sentinels);
  }

  for (const [targetMethod, expectedStage] of [
    ['initialize', 'initialize'],
    ['tools/list', 'discover_tools'],
    ['resources/list', 'discover_resources'],
    ['resources/read', 'read_policy'],
    ['tools/call', 'call_tool'],
  ]) {
    const startedAt = performance.now();
    const res = await runMonitor({
      enabled: true,
      target: 'local',
      expected,
      timeoutMs: 5000,
      maxLatencyMs: 5000,
      fetchImpl: workerFetch({
        onPost: async (_req, rpc) => (rpc?.method === targetMethod ? new Response(null, {status: 202}) : null),
      }),
    });
    assert.ok(performance.now() - startedAt < 1000, `Unexpected delayed timeout on ${targetMethod} 202`);
    assert.equal(res.exitCode, 1, targetMethod);
    assert.equal(res.summary.failureCode, 'contract_mismatch', targetMethod);
    assert.equal(res.summary.stage, expectedStage, targetMethod);
    assert.equal(res.summary.httpStatus, 202, targetMethod);
    assert.equal(res.summary.failureThreshold, 1, targetMethod);
    assert.equal(res.summary.identityVerified, false, targetMethod);
  }

  for (const [listMethod, key, emptyFirstPage, expectedStage, maxRequests] of [
    ['tools/list', 'tools', true, 'discover_tools', 4],
    ['tools/list', 'tools', false, 'discover_tools', 4],
    ['resources/list', 'resources', true, 'discover_resources', 5],
    ['resources/list', 'resources', false, 'discover_resources', 5],
  ]) {
    let listCalls = 0;
    const res = await runMonitor({
      enabled: true,
      target: 'local',
      expected,
      fetchImpl: workerFetch({
        onPost: async (_req, rpc, forward) => {
          if (rpc?.method !== listMethod) return null;
          listCalls += 1;
          const real = await (await forward()).text();
          const dataLine = real.split('\n').find(line => line.startsWith('data: '));
          const parsed = JSON.parse(dataLine ? dataLine.slice(6) : real);
          if (listCalls === 1) {
            return new Response(JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                [key]: emptyFirstPage ? [] : parsed.result[key],
                nextCursor: 'cursor-SENTINEL_RPC_ERROR',
              },
            }), {status: 200, headers: {'content-type': 'application/json'}});
          }
          return new Response(JSON.stringify(parsed), {status: 200, headers: {'content-type': 'application/json'}});
        },
      }),
    });
    assert.equal(listCalls, 1, `${listMethod} must not request page 2`);
    assert.ok(res.summary.httpRequests <= maxRequests, `${listMethod} exceeded request budget: ${res.summary.httpRequests}`);
    assert.equal(res.exitCode, 1, listMethod);
    assert.equal(res.summary.failureCode, 'contract_mismatch', listMethod);
    assert.equal(res.summary.stage, expectedStage, listMethod);
    assert.equal(res.summary.httpStatus, 200, listMethod);
    assert.equal(res.summary.identityVerified, false, listMethod);
    assertNoSentinels(JSON.stringify(res), sentinels);
  }
});

test('monitor enforces hard timeout, CI-safe mid-call timeout, latency threshold, HTTP errors, OAuth guard, and identity mismatch', async () => {
  const sentinels = [
    'SENTINEL_503_BODY_EVIDENCE',
    'SENTINEL_REDIRECT_TOKEN',
    'SENTINEL_STALE_REVISION_ID',
    'evil.invalid',
  ];

  // 1. Hard timeout even if fetchImpl ignores AbortSignal
  const timedOut = await runMonitor({
    enabled: true,
    target: 'local',
    timeoutMs: 80,
    maxLatencyMs: 80,
    fetchImpl: () => new Promise(() => {}),
  });
  assert.equal(timedOut.exitCode, 1);
  assert.equal(timedOut.summary.failureCode, 'timeout');
  assert.equal(timedOut.summary.httpStatus, null);

  // 2. CI-safe mid-run timeout during tool calls (generous 500ms budget before intentional hang on 2nd tool call)
  let toolCalls = 0;
  const midTimeout = await runMonitor({
    enabled: true,
    target: 'local',
    timeoutMs: 500,
    maxLatencyMs: 500,
    fetchImpl: workerFetch({
      onPost: async (_req, rpc) => {
        if (rpc?.method === 'tools/call' && ++toolCalls === 2) {
          return new Promise(() => {});
        }
        return null;
      },
    }),
  });
  assert.equal(midTimeout.exitCode, 1);
  assert.equal(midTimeout.summary.failureCode, 'timeout');
  assert.equal(midTimeout.summary.stage, 'call_tool');
  assert.equal(midTimeout.summary.checksPassed, 1);
  assert.equal(midTimeout.summary.httpStatus, null);

  // 3. CI-safe latency threshold breach after all 13 requests complete
  const slow = await runMonitor({
    enabled: true,
    target: 'local',
    maxLatencyMs: 50,
    timeoutMs: 10000,
    fetchImpl: workerFetch({delayMs: 10}),
  });
  assert.equal(slow.exitCode, 1);
  assert.equal(slow.summary.failureCode, 'latency_exceeded');
  assert.equal(slow.summary.stage, 'complete');
  assert.equal(slow.summary.checksPassed, 7);
  assert.equal(slow.summary.httpStatus, 200);

  // 4. Off-target OAuth metadata discovery blocked if server returns 401 WWW-Authenticate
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
  assert.equal(authChallenge.summary.httpStatus, 401);
  assertNoSentinels(JSON.stringify(authChallenge), sentinels);

  // 5. Identity mismatch against Worker responses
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
  assert.equal(mismatch.summary.httpStatus, 200);
  assert.equal(mismatch.summary.failureThreshold, 1);
  assertNoSentinels(JSON.stringify(mismatch), sentinels);
});

test('CLI subprocess silences SDK console warnings and standalone timers keep process alive for timeout and hung sink', async () => {
  // 1. Standalone Node process with handleless hung fetch and hung sink stays alive until timers complete
  const standaloneHungSink = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import {runMonitor} from ${JSON.stringify(monitorScript)};
       const res = await runMonitor({
         enabled: true,
         target: 'local',
         timeoutMs: 120,
         maxLatencyMs: 120,
         failureThreshold: 1,
         sinkTimeoutMs: 120,
         fetchImpl: () => new Promise(() => {}),
         alertSink: () => new Promise(() => {}),
       });
       process.stdout.write(JSON.stringify(res.summary));
       process.exitCode = res.exitCode;`,
    ],
    {cwd: mcpRoot, encoding: 'utf8', timeout: 5000}
  );
  assert.ifError(standaloneHungSink.error);
  assert.equal(standaloneHungSink.status, 3, standaloneHungSink.stdout + standaloneHungSink.stderr);
  assert.equal(standaloneHungSink.stderr, '');
  const standaloneSummary = validateStatusRecord(JSON.parse(standaloneHungSink.stdout));
  assert.equal(standaloneSummary.failureCode, 'timeout');
  assert.equal(standaloneSummary.alertStatus, 'failed');

  // 2. Imported runMonitor prevents SDK console.debug/warn diagnostics without global console patching and preserves overlapping caller logs
  const makeDiagnosticStub = ({capabilities, badHeaderTool = false}) => async (_input, init = {}) => {
    if (String(init.method ?? 'GET').toUpperCase() !== 'POST') {
      return new Response('{}', {status: 405, headers: {'content-type': 'application/json'}});
    }
    const msg = JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body));
    if (msg.method === 'notifications/initialized') return new Response(null, {status: 202});
    if (msg.method === 'server/discover') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          resultType: 'complete',
          supportedVersions: ['2026-07-28'],
          capabilities,
          serverInfo: {name: 'synthetic-stub', version: '0.1.0'},
        },
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (msg.method === 'initialize') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
          capabilities,
          serverInfo: {name: 'synthetic-stub', version: '0.1.0'},
        },
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    return new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: badHeaderTool
        ? {
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            tools: [{
              name: 'SENTINEL_SDK_WARN_TOOL',
              inputSchema: {type: 'object', properties: {bad: {type: 'object', 'x-mcp-header': 'Authorization'}}},
            }],
          }
        : {tools: [], resources: []},
    }), {status: 200, headers: {'content-type': 'application/json'}});
  };

  const missingToolsFetch = makeDiagnosticStub({capabilities: {resources: {}}});
  const missingResourcesFetch = async (input, init = {}) => {
    if (String(init.method ?? 'GET').toUpperCase() === 'POST') {
      const msg = JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body));
      if (msg.method === 'tools/list') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {name: 'compare_replays', inputSchema: {type: 'object'}},
              {name: 'replay_evidence', inputSchema: {type: 'object'}},
            ],
          },
        }), {status: 200, headers: {'content-type': 'application/json'}});
      }
    }
    return makeDiagnosticStub({capabilities: {tools: {}}})(input, init);
  };
  const badHeaderFetch = makeDiagnosticStub({capabilities: {tools: {}, resources: {}}, badHeaderTool: true});

  const observedLogs = [];
  const originals = {
    log: console.log,
    info: console.info,
    debug: console.debug,
    warn: console.warn,
    error: console.error,
  };
  const spies = {};
  for (const level of Object.keys(originals)) {
    spies[level] = (...args) => { observedLogs.push(`${level}:${args.map(String).join(' ')}`); };
    console[level] = spies[level];
  }
  try {
    // Controlled verification that unconfigured SDK Client emits both debug and warn diagnostics on these exact stubs
    const debugClient = new Client({name: 'control-debug', version: '0.1.0'});
    await debugClient.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8788/mcp'), {fetch: missingToolsFetch}));
    await debugClient.listTools();
    await debugClient.close();

    const warnClient = new Client({name: 'control-warn', version: '0.1.0'}, {versionNegotiation: {mode: 'auto'}});
    await warnClient.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8788/mcp'), {fetch: badHeaderFetch}));
    await warnClient.listTools();
    await warnClient.close();

    assert.ok(observedLogs.some(entry => entry.startsWith('debug:Client.listTools()')));
    assert.ok(observedLogs.some(entry => entry.startsWith('warn:[mcp-sdk] excluding tool')));

    // Imported runMonitor concurrent runs emit zero SDK diagnostics while preserving overlapping caller logs
    observedLogs.length = 0;
    const p1 = runMonitor({enabled: true, target: 'local', fetchImpl: missingToolsFetch});
    console.debug('caller-overlap-debug');
    const p2 = runMonitor({enabled: true, target: 'local', fetchImpl: missingResourcesFetch});
    console.warn('caller-overlap-warn');
    const p3 = runMonitor({enabled: true, target: 'local', fetchImpl: badHeaderFetch});
    console.log('caller-overlap-log');
    for (const level of Object.keys(spies)) {
      assert.equal(console[level], spies[level], `runMonitor must not patch global console.${level}`);
    }
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    for (const level of Object.keys(spies)) {
      assert.equal(console[level], spies[level]);
    }
    assert.deepEqual(observedLogs, [
      'debug:caller-overlap-debug',
      'warn:caller-overlap-warn',
      'log:caller-overlap-log',
    ]);
    for (const [res, expectedStage] of [[r1, 'discover_tools'], [r2, 'discover_resources'], [r3, 'discover_tools']]) {
      assert.equal(res.exitCode, 1);
      assert.equal(res.summary.failureCode, 'contract_mismatch');
      assert.equal(res.summary.stage, expectedStage);
      assertNoSentinels(JSON.stringify(res), ['SENTINEL_SDK_WARN_TOOL']);
    }
  } finally {
    for (const [level, fn] of Object.entries(originals)) {
      console[level] = fn;
    }
  }

  // 3. CLI path also emits zero stderr diagnostics for both missing capability and invalid x-mcp-header responses
  const sentinels = ['SENTINEL_SDK_WARN_TOOL', 'SENTINEL_HOSTILE_HEADER', 'SENTINEL_SERVER_BODY', '127.0.0.1'];
  const port = await getFreeLoopbackPort();
  let serverMode = 'bad_header';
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
            capabilities: serverMode === 'missing_tools' ? {resources: {}} : {tools: {}, resources: {}},
            serverInfo: {name: 'SENTINEL_SERVER_BODY', version: '0.1.0'},
          },
        }));
        return;
      }
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [{
            name: 'SENTINEL_SDK_WARN_TOOL',
            inputSchema: {
              type: 'object',
              properties: {bad: {type: 'object', 'x-mcp-header': 'Authorization'}},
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
    for (const mode of ['bad_header', 'missing_tools']) {
      serverMode = mode;
      const run = await spawnAsync(
        process.execPath,
        [monitorScript, '--target', 'local', '--port', String(port)],
        {cwd: mcpRoot, env: {...process.env, ALERT_LAB_MONITOR_ENABLED: '1'}}
      );
      assert.equal(run.status, 1, mode);
      assert.equal(run.stderr, '', mode);
      assertNoSentinels(run.stdout, sentinels);
      const summary = validateStatusRecord(JSON.parse(run.stdout));
      assert.equal(summary.failureCode, 'contract_mismatch', mode);
      assert.equal(summary.stage, 'discover_tools', mode);
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('local failure notification rehearsal verifies threshold suppression, sanitized alert payload, and sink failure handling', async () => {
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
  assert.equal(firstTransient.summary.alertStatus, 'suppressed');
  assert.equal(suppressedSink.events.length, 0);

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
  assert.equal(secondTransient.summary.alertStatus, 'delivered');
  assert.equal(activeSink.events.length, 1);
  const delivered = validateAlertRecord(activeSink.events[0]);
  assert.equal(delivered.target, 'staging');
  assert.equal(delivered.failureCode, 'http_error');
  assert.equal(delivered.httpStatus, 503);
  assertNoSentinels(JSON.stringify(delivered), ['SENTINEL_SECRET', 'alert-evidence-staging.m1ngshum.com']);

  for (const [label, alertSink, expectedAlertStatus, expectedExit] of [
    ['positive {ok:true}', async () => ({ok: true, detail: 'SENTINEL_SINK_DETAIL'}), 'delivered', 1],
    ['undefined', async () => undefined, 'failed', 3],
    ['null', async () => null, 'failed', 3],
    ['false', async () => false, 'failed', 3],
    ['empty object', async () => ({}), 'failed', 3],
    ['{ok:0}', async () => ({ok: 0, detail: 'SENTINEL_SINK_DETAIL'}), 'failed', 3],
    ['{ok:false}', async () => ({ok: false, detail: 'SENTINEL_SINK_DETAIL'}), 'failed', 3],
    ['rejection', async () => { throw new Error('SENTINEL_SINK_DETAIL'); }, 'failed', 3],
    ['timeout', () => new Promise(() => {}), 'failed', 3],
  ]) {
    const res = await runMonitor({
      enabled: true,
      target: 'local',
      failureThreshold: 1,
      timeoutMs: 5000,
      sinkTimeoutMs: 40,
      fetchImpl: async () => new Response('error SENTINEL_SINK_DETAIL', {status: 500}),
      alertSink,
    });
    assert.equal(res.summary.alertStatus, expectedAlertStatus, label);
    assert.equal(res.exitCode, expectedExit, label);
    assertNoSentinels(JSON.stringify(res), ['SENTINEL_SINK_DETAIL']);
  }

  // Uniform 100 ceiling: saturate across failed runs (including failed delivery), reject >100 distinctly, reset on healthy run
  assert.equal(MAX_CONSECUTIVE_FAILURES, 100);
  assert.throws(() => validateStatusRecord({...secondTransient.summary, consecutiveFailures: 101}));
  assert.throws(() => validateAlertRecord({...delivered, consecutiveFailures: 101}));

  const overCeiling = await runMonitor({
    enabled: true,
    target: 'local',
    priorFailures: 101,
    fetchImpl: () => { throw new Error('must not fetch'); },
  });
  assert.equal(overCeiling.exitCode, 2);
  assert.equal(overCeiling.summary.status, 'failed');
  assert.equal(overCeiling.summary.failureCode, 'invalid_config');
  assert.equal(parseCliArgs(['--prior-failures', '101']).invalid, true);

  const failFetch = async () => new Response('Unavailable SENTINEL_SECRET', {status: 503});
  const ceilingSink = createFakeAlertSink();
  let carried = (await runMonitor({
    enabled: true,
    target: 'local',
    priorFailures: 99,
    fetchImpl: failFetch,
    alertSink: ceilingSink.sink,
  })).summary.consecutiveFailures;
  assert.equal(carried, 100);
  assert.equal(ceilingSink.events.at(-1).consecutiveFailures, 100);

  const saturatedDelivered = await runMonitor({
    enabled: true,
    target: 'local',
    priorFailures: carried,
    fetchImpl: failFetch,
    alertSink: ceilingSink.sink,
  });
  assert.equal(saturatedDelivered.exitCode, 1);
  assert.equal(saturatedDelivered.summary.consecutiveFailures, 100);
  assert.equal(saturatedDelivered.alert.consecutiveFailures, 100);

  const saturatedFailedDelivery = await runMonitor({
    enabled: true,
    target: 'local',
    priorFailures: saturatedDelivered.summary.consecutiveFailures,
    fetchImpl: failFetch,
    alertSink: async () => undefined,
  });
  assert.equal(saturatedFailedDelivery.exitCode, 3);
  assert.equal(saturatedFailedDelivery.summary.alertStatus, 'failed');
  assert.equal(saturatedFailedDelivery.summary.consecutiveFailures, 100);

  const healthyReset = await runMonitor({
    enabled: true,
    target: 'local',
    priorFailures: saturatedFailedDelivery.summary.consecutiveFailures,
    fetchImpl: workerFetch(),
    alertSink: ceilingSink.sink,
  });
  assert.equal(healthyReset.exitCode, 0);
  assert.equal(healthyReset.summary.status, 'ok');
  assert.equal(healthyReset.summary.failureCode, null);
  assert.equal(healthyReset.summary.consecutiveFailures, 0);
  assert.equal(healthyReset.summary.alertStatus, 'not_needed');

  const postResetTransient = await runMonitor({
    enabled: true,
    target: 'local',
    failureThreshold: 2,
    priorFailures: healthyReset.summary.consecutiveFailures,
    fetchImpl: failFetch,
    alertSink: ceilingSink.sink,
  });
  assert.equal(postResetTransient.exitCode, 1);
  assert.equal(postResetTransient.summary.consecutiveFailures, 1);
  assert.equal(postResetTransient.summary.alertStatus, 'suppressed');

  const tempDir = await mkdtemp(join(tmpdir(), 'alert-monitor-rehearse-'));
  try {
    const guard = join(tempDir, 'no-network.cjs');
    await writeFile(guard, "globalThis.fetch=()=>{throw new Error('Offline rehearsal must not use global fetch');};");
    for (const scenario of REHEARSAL_SCENARIOS) {
      const apiResult = await rehearseFailureNotification({scenario});
      assert.equal(apiResult.passed, true, `API rehearsal failed for ${scenario}`);
      if (scenario !== 'sink_failure') validateAlertRecord(apiResult.alert);
      assertNoSentinels(JSON.stringify(apiResult), ['stale-rehearsal-revision-do-not-disclose']);
    }
    // Verify CLI rehearsal entrypoint offline
    const cliRun = spawnSync(
      process.execPath,
      ['--require', guard, monitorScript, '--rehearse-failure', 'identity_mismatch'],
      {cwd: tempDir, encoding: 'utf8', timeout: 5000}
    );
    assert.ifError(cliRun.error);
    assert.equal(cliRun.status, 0);
    assert.equal(cliRun.stderr, '');
    assert.equal(JSON.parse(cliRun.stdout).passed, true);
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});

test('loopback workerd integration exercises repo-local workerd with no-egress and sanitized startup diagnostics', async (t) => {
  try {
    await access(workerdBin, fsConstants.X_OK);
  } catch {
    t.skip('repo-local node_modules/.bin/workerd binary is unavailable');
    return;
  }
  const probeVersion = spawnSync(workerdBin, ['--version'], {encoding: 'utf8', timeout: 5000});
  if (probeVersion.error || probeVersion.status !== 0) {
    t.skip('repo-local node_modules/.bin/workerd binary is not executable on this host');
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

    const startupStarted = performance.now();
    let stderrBytes = 0;
    let probeAttempts = 0;
    let lastHealthStatus = null;
    let lastProbeCode = null;

    child = spawn(workerdBin, ['serve', capnpOut], {
      cwd: tempDir,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.on('data', chunk => {
      stderrBytes += chunk.byteLength;
    });

    const startupDiagnostics = () => JSON.stringify({
      exitCode: child.exitCode,
      signalCode: child.signalCode,
      stderrBytes,
      probeAttempts,
      lastHealthStatus,
      lastProbeCode,
      elapsedMs: Math.round(performance.now() - startupStarted),
    });

    const deadline = Date.now() + 10000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        assert.fail(`workerd exited during startup: ${startupDiagnostics()}`);
      }
      probeAttempts += 1;
      try {
        const health = await fetch(`http://127.0.0.1:${port}/health`, {redirect: 'error'});
        lastHealthStatus = health.status;
        await health.body?.cancel?.().catch(() => {});
        if (health.status === 200) {
          ready = true;
          break;
        }
      } catch (err) {
        lastProbeCode = sanitizeProbeErrorCode(err);
      }
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.equal(ready, true, `workerd readiness timed out: ${startupDiagnostics()}`);

    const okRun = await spawnAsync(
      process.execPath,
      [
        monitorScript,
        '--target', 'local',
        '--port', String(port),
        '--source-revision', sourceRevision,
        '--policy-version', policyVersion,
      ],
      {cwd: tempDir, env: {...process.env, ALERT_LAB_MONITOR_ENABLED: '1'}}
    );
    assert.equal(okRun.status, 0, okRun.stdout);
    assert.equal(okRun.stderr, '');
    assertNoSentinels(okRun.stdout, [sourceRevision, String(port)]);
    const okSummary = validateStatusRecord(JSON.parse(okRun.stdout));
    assert.equal(okSummary.status, 'ok');
    assert.equal(okSummary.checksPassed, 7);
    assert.equal(okSummary.httpRequests, 13);
    assert.equal(okSummary.identityVerified, true);

    const wrongRevision = `${'e'.repeat(40)}+sha256:${'f'.repeat(64)}`;
    const mismatchRun = await spawnAsync(
      process.execPath,
      [
        monitorScript,
        '--target', 'local',
        '--port', String(port),
        '--source-revision', wrongRevision,
        '--policy-version', policyVersion,
        '--rehearse-sink',
      ],
      {cwd: tempDir, env: {...process.env, ALERT_LAB_MONITOR_ENABLED: '1'}}
    );
    assert.equal(mismatchRun.status, 1, mismatchRun.stdout);
    assert.equal(mismatchRun.stderr, '');
    assertNoSentinels(mismatchRun.stdout, [sourceRevision, wrongRevision, String(port)]);
    const mismatchSummary = validateStatusRecord(JSON.parse(mismatchRun.stdout));
    assert.equal(mismatchSummary.failureCode, 'identity_mismatch');
    assert.equal(mismatchSummary.stage, 'read_policy');
    assert.equal(mismatchSummary.alertStatus, 'delivered');
  } finally {
    child?.stderr?.destroy();
    await stopProcessGroup(child);
    await stopEsbuild();
    await rm(tempDir, {recursive: true, force: true});
  }
});
