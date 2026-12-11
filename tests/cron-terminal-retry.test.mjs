import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isRetryableCronTerminalFailure, proveCronRunToolFree, runCronTerminalRetry,
} from '../lib/cron-terminal-retry.mjs';

const emptyTrajectory = (traceId) => ({
  available: true, complete: true, truncated: false, sourceFiles: ['trajectory.jsonl'],
  records: [{ traceId, response: { toolCalls: [], toolCallsComplete: true } }],
});

for (const message of [
  'Upstream request failed',
  'Upstream response stream was interrupted',
  'Unable to forward upstream stream',
  'Too many pending requests, please retry later',
  'Service temporarily unavailable',
]) {
  test(`Cron retry classifies transient failure: ${message}`, () => {
    assert.equal(isRetryableCronTerminalFailure(new Error(message)), true);
  });
}

for (const error of [
  { message: 'Upstream request failed', cancelled: true },
  { message: 'Upstream request failed', retryable: false },
  new Error('401 authentication failed'),
  new Error('permission denied'),
  new Error('context length exceeded'),
  new Error('insufficient quota'),
  { statusCode: 403, message: 'Upstream request failed' },
]) {
  test(`Cron retry vetoes permanent or cancelled error: ${error.message ?? error.statusCode}`, () => {
    assert.equal(isRetryableCronTerminalFailure(error), false);
  });
}

test('tool-free proof requires complete run-specific trajectory and rejects any tool call', () => {
  assert.equal(proveCronRunToolFree(emptyTrajectory('run-1'), 'run-1'), true);
  assert.equal(proveCronRunToolFree({ available: true, complete: true, truncated: false, records: [
    { traceId: 'run-1', response: { toolCalls: [], toolCallsComplete: true } }, { traceId: 'run-1', error: { message: 'Upstream request failed' } },
  ] }, 'run-1'), true);
  assert.equal(proveCronRunToolFree({ available: true, complete: true, truncated: false, records: [
    { traceId: 'run-1', response: { toolCalls: [] } },
  ] }, 'run-1'), false);
  assert.equal(proveCronRunToolFree({ available: true, complete: true, truncated: false, records: [
    { traceId: 'run-1', error: { message: 'Upstream request failed' } },
  ] }, 'run-1'), false);
  assert.equal(proveCronRunToolFree(emptyTrajectory('other-run'), 'run-1'), false);
  assert.equal(proveCronRunToolFree({ ...emptyTrajectory('run-1'), complete: false }, 'run-1'), false);
  assert.equal(proveCronRunToolFree({ ...emptyTrajectory('run-1'), truncated: true }, 'run-1'), false);
  assert.equal(proveCronRunToolFree({ available: false, truncated: false, records: [] }, 'run-1'), false);
  assert.equal(proveCronRunToolFree({ available: true, complete: true, truncated: false, records: [] }, 'run-1'), false);
  assert.equal(proveCronRunToolFree({
    available: true, truncated: false,
    records: [{ traceId: 'run-1', response: { toolCalls: [{ name: 'write_file' }] } }],
  }, 'run-1'), false);
});

function retryOptions(overrides = {}) {
  const events = [];
  const delays = [];
  const automation = { enabled: true, lifecycleStatus: 'active' };
  let id = 0;
  return {
    attempt: 0, trigger: 'schedule', scheduledAt: 1_800_000_000_000,
    automationId: 'automation-1', workspaceKey: 'workspace-1', runId: 'automation-1:1800000000000',
    taskId: 'task-1', modelSelection: { providerId: 'provider', modelId: 'model' },
    payload: { automationId: 'automation-1', prompt: 'original schedule prompt', taskId: 'task-1' },
    error: new Error('Upstream request failed'),
    sendPrompt: async () => { throw new Error('Upstream request failed'); },
    getTrajectory: async ({ taskId, runId, limit }) => {
      assert.equal(taskId, 'task-1');
      assert.equal(limit, 1000);
      return emptyTrajectory(runId ?? options.runId);
    },
    getAutomation: async () => automation,
    markOutcome: async event => events.push(['outcome', event.outcome, event.error?.message]),
    claimAutomation: async () => { events.push(['claim']); return true; },
    touchAutomationClaim: async () => true,
    releaseAutomationClaim: async () => events.push(['release']),
    dispose: async () => events.push(['dispose']),
    getRun: async () => null,
    createRun: async run => events.push(['create', run]),
    fixRunModelSelection: async (runId, selection) => events.push(['selection', runId, selection]),
    markRunDispatched: async run => events.push(['mark-dispatched', run]),
    isTaskBusy: async () => false,
    createId: () => `uuid-${++id}`,
    sleep: async ms => delays.push(ms),
    dispatch: async payload => { events.push(['dispatch', payload]); return { taskId: 'task-1', sessionId: 'task-1' }; },
    events, delays, automation,
    ...overrides,
  };
}

test('Cron retry creates a new run ID, reuses the same task, and checks state after backoff', async () => {
  const options = retryOptions();
  const result = await runCronTerminalRetry(options);
  assert.deepEqual(result, { taskId: 'task-1', sessionId: 'task-1' });
  assert.deepEqual(options.delays, [5000]);
  assert.deepEqual(options.events.map(event => event[0]), ['outcome', 'claim', 'dispose', 'create', 'selection', 'dispatch', 'mark-dispatched']);
  const created = options.events.find(event => event[0] === 'create')[1];
  assert.equal(created.runId, 'automation-1:1800000000000:retry:1');
  assert.equal(created.trigger, 'schedule');
  const dispatched = options.events.find(event => event[0] === 'dispatch')[1];
  assert.equal(dispatched.runId, created.runId);
  assert.equal(dispatched.targetTaskId, 'task-1');
  assert.equal(dispatched.automationId, 'automation-1');
  assert.equal(dispatched.terminalRetryAttempt, 1);
  assert.match(dispatched.prompt, /检查已有输出/);
  assert.match(dispatched.prompt, /不要重复写入/);
  assert.notEqual(dispatched.prompt, 'original schedule prompt');
});

test('Cron retry refuses incomplete trajectory or any tool call before dispatch', async () => {
  for (const trajectory of [
    { available: false, truncated: false, records: [] },
    { available: true, truncated: true, records: [{ traceId: 'automation-1:1800000000000', response: { toolCalls: [] } }] },
    { available: true, truncated: false, records: [{ traceId: 'automation-1:1800000000000', response: { toolCalls: [{ name: 'write_file' }] } }] },
  ]) {
    const error = new Error('Upstream request failed');
    const options = retryOptions({ getTrajectory: async () => trajectory });
    await assert.rejects(runCronTerminalRetry(options), candidate => candidate === error || candidate.message === error.message);
    assert.deepEqual(options.delays, []);
    assert.equal(options.events.some(event => event[0] === 'dispatch'), false);
    assert.equal(options.events.some(event => event[0] === 'create'), false);
  }
});

test('Cron retry does not start after automation is disabled during backoff', async () => {
  const options = retryOptions({ sleep: async ms => { options.delays.push(ms); options.automation.enabled = false; } });
  await assert.rejects(runCronTerminalRetry(options), /Upstream request failed/);
  assert.deepEqual(options.delays, [5000]);
  assert.equal(options.events.some(event => event[0] === 'create'), false);
});

test('Cron retries are limited to ten increasing waits and stop after the eleventh failed run', async () => {
  const options = retryOptions();
  options.sendPrompt = async () => { throw new Error('Upstream request failed'); };
  options.getTrajectory = async () => emptyTrajectory(options.runId);
  options.dispatch = async payload => {
    options.events.push(['dispatch', payload]);
    options.attempt = payload.terminalRetryAttempt;
    options.runId = payload.runId;
    return runCronTerminalRetry(options);
  };
  await assert.rejects(runCronTerminalRetry(options), /Upstream request failed/);
  assert.deepEqual(options.delays, [5000, 10000, 15000, 20000, 25000, 30000, 35000, 40000, 45000, 50000]);
  assert.equal(options.events.filter(event => event[0] === 'create').length, 10);
  assert.equal(options.events.filter(event => event[0] === 'dispatch').length, 10);
});

test('Cron retry is restricted to scheduled runs with stable scheduler metadata', async () => {
  for (const overrides of [
    { trigger: 'manual' },
    { scheduledAt: undefined },
    { taskId: undefined },
    { attempt: 10 },
  ]) {
    const options = retryOptions(overrides);
    await assert.rejects(runCronTerminalRetry(options), /Upstream request failed/);
    assert.equal(options.events.some(event => event[0] === 'create'), false);
  }
});
