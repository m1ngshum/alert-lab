import assert from 'node:assert/strict';
import test from 'node:test';
import {benchmarkCases, requestOnce, verifyCompleted} from '../scripts/benchmark-cpu.mjs';

test('CPU benchmark exercises successful ping, representative calls and both 100-step calls', async () => {
  const scenarios = benchmarkCases();
  assert.deepEqual(scenarios.map(({name, steps}) => [name, steps]), [
    ['ping', 0], ['replay', 1], ['comparison', 2], ['replay-100', 100], ['comparison-100', 100]
  ]);
  for (const scenario of scenarios) verifyCompleted(scenario, await requestOnce(scenario));
});

test('CPU benchmark rejects HTTP errors, tool errors and incorrect reports', async () => {
  const scenario = benchmarkCases().find(item => item.name === 'replay');
  const response = await requestOnce(scenario);
  assert.throws(() => verifyCompleted(scenario, {...response, status: 422}));
  const message = JSON.parse(response.body.split('\n')[1].slice('data: '.length));
  const malformed = () => ({...response, body: `event: message\ndata: ${JSON.stringify(message)}\n\n`});
  message.result.isError = true;
  assert.throws(() => verifyCompleted(scenario, malformed()));
  delete message.result.isError;
  message.result.structuredContent.report.totals.passed = 0;
  assert.throws(() => verifyCompleted(scenario, malformed()));
  message.result.content[0].text = JSON.stringify(message.result.structuredContent);
  assert.throws(() => verifyCompleted(scenario, malformed()));
});
