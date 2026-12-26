const maxInputBytes = 4096;
const insufficient = 'insufficient_data';
const below = 'below_threshold';
const met = 'threshold_met';
const invalidInput = () => ({exitCode: 2, summary: {type: 'mcp_aggregate_status', status: 'invalid_input'}});

const measurement = (value) => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER && !Object.is(value, -0);
const count = (value) => Number.isSafeInteger(value) && measurement(value);
const fields = {
  workerInvocations: count,
  sustainedZeroTraffic: (value) => typeof value === 'boolean',
  workerErrors: count,
  workerOutcomeErrors: count,
  workerCpuP99Us: measurement,
  cpuLimitErrors: count,
  workerMemoryP99MiB: measurement,
  workerLatencyP99Ms15m: measurement,
  accountWorkerRequestsUtcDay: count,
  accountQuotaErrorsUtcDay: count,
  httpRequests15m: count,
  http5xx15m: count,
  mcpRequests15m: count,
  mcp429s15m: count,
};

function threshold(value, minimum, status = met) {
  if (value === undefined) return insufficient;
  return value >= minimum ? status : below;
}

function tier(value, warning, critical) {
  return value >= critical ? 'critical' : threshold(value, warning, 'warning');
}

function rate(events, requests, minimum, requestsPerEvent) {
  if (events === undefined || !requests) return insufficient;
  // Keep the comparison exact across the safe integer range.
  return events >= minimum && BigInt(events) * requestsPerEvent >= BigInt(requests) ? met : below;
}

export function evaluateAggregates(input) {
  if (input === null || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype ||
      Object.entries(input).some(([key, value]) => !Object.hasOwn(fields, key) || !fields[key](value))) return invalidInput();

  const {
    workerInvocations, sustainedZeroTraffic, workerErrors, workerOutcomeErrors,
    workerCpuP99Us, cpuLimitErrors, workerMemoryP99MiB, workerLatencyP99Ms15m,
    accountWorkerRequestsUtcDay, accountQuotaErrorsUtcDay,
    httpRequests15m, http5xx15m, mcpRequests15m, mcp429s15m,
  } = input;

  if (workerErrors > workerInvocations || workerOutcomeErrors > workerInvocations || cpuLimitErrors > workerInvocations ||
      http5xx15m > httpRequests15m || mcp429s15m > mcpRequests15m ||
      (sustainedZeroTraffic && workerInvocations > 0)) return invalidInput();

  let traffic = insufficient;
  if (workerInvocations > 0) traffic = below;
  if (workerInvocations === 0 && sustainedZeroTraffic === true) traffic = met;

  const signals = {
    traffic,
    worker_errors: threshold(workerErrors, 1),
    worker_error_outcomes: threshold(workerOutcomeErrors, 1),
    cpu_time: tier(workerCpuP99Us, 7000, 9000),
    cpu_limit_errors: threshold(cpuLimitErrors, 1, 'critical'),
    memory: threshold(workerMemoryP99MiB, 96, 'warning'),
    latency: threshold(workerLatencyP99Ms15m, 1000),
    account_quota_usage: tier(accountWorkerRequestsUtcDay, 50000, 80000),
    account_quota_errors: threshold(accountQuotaErrorsUtcDay, 1, 'critical'),
    http_5xx: rate(http5xx15m, httpRequests15m, 5, 100n),
    mcp_429: rate(mcp429s15m, mcpRequests15m, 30, 10n),
  };
  const statuses = Object.values(signals);
  const status = statuses.some((value) => value !== insufficient && value !== below) ? met
    : statuses.includes(insufficient) ? insufficient : below;
  const exitCode = status === met ? 1 : status === insufficient ? 3 : 0;
  return {exitCode, summary: {type: 'mcp_aggregate_status', status, signals}};
}

async function readStdin() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > maxInputBytes) return invalidInput();
    chunks.push(chunk);
  }
  const json = new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks, bytes));
  const input = JSON.parse(json, (key, value, context) => {
    // Keep invalid counts present so validation cannot treat them as missing.
    if (fields[key] === count && !/^[0-9]+$/.test(context.source)) return null;
    return value;
  });
  const result = evaluateAggregates(input);
  // Each allowed scalar field contributes one colon. Extra colons reveal overwritten keys.
  if (result.exitCode !== 2 && (json.match(/:/g) ?? []).length !== Object.keys(input).length) return invalidInput();
  return result;
}

if (import.meta.main) {
  let result = invalidInput();
  try {
    if (process.argv.length === 2) result = await readStdin();
  } catch {
    // Suppress parser and stream diagnostics, which may include input.
  }
  process.exitCode = result.exitCode;
  process.stdout.write(`${JSON.stringify(result.summary)}\n`);
}
