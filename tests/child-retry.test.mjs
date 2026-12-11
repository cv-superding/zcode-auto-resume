import test from 'node:test';
import assert from 'node:assert/strict';
import { childSettings, buildChildPolicy, reduceChildEvent } from '../lib/child-retry.mjs';

const NOW = 10_000;
const DEFAULTS = Object.freeze({
  enabled: true,
  baseMs: 5_000,
  maxAttempts: 10,
  maxAgeMs: Infinity,
  resetToken: 0,
});

function childEvent(kind, eventId, extra = {}) {
  return { kind, eventId, agentId: 'agent-17', toolName: 'Agent', ...extra };
}

function failure(previous = null, eventId = 'failed-1', settings = DEFAULTS, now = NOW) {
  return reduceChildEvent(previous, childEvent('failed', eventId), settings, now);
}

test('settings default to ten retries with a five-second base and no age limit', () => {
  assert.deepEqual(childSettings({}, {}, NOW), DEFAULTS);
  assert.deepEqual(childSettings(), DEFAULTS);
});

test('each explicit false flag independently vetoes retries', () => {
  for (const [config, state] of [
    [{ enabled: false }, {}],
    [{}, { enabled: false }],
    [{ childRetryEnabled: false }, {}],
    [{}, { childRetryEnabled: false }],
    [{ enabled: false }, { enabled: true, childRetryEnabled: true }],
  ]) {
    assert.equal(childSettings(config, state, NOW).enabled, false);
  }
  assert.equal(childSettings({ enabled: 0 }, { childRetryEnabled: null }, NOW).enabled, true);
});

test('pause expires exactly at the supplied clock time', () => {
  assert.equal(childSettings({}, { pausedUntil: NOW + 1 }, NOW).enabled, false);
  assert.equal(childSettings({}, { pausedUntil: NOW }, NOW).enabled, true);
  assert.equal(childSettings({}, { pausedUntil: NOW - 1 }, NOW).enabled, true);
});

test('delay settings clamp to 0.1 through 60 seconds and zero falls back to five', () => {
  for (const [value, want] of [
    [0, 5_000], ['0', 5_000], [-2, 100], [0.01, 100], [0.1, 100],
    [1.25, 1_250], ['2.5', 2_500], [60, 60_000], [90, 60_000],
    ['invalid', 5_000], [NaN, 5_000], [Infinity, 5_000],
  ]) {
    assert.equal(childSettings({ childRetryDelaySec: value }, {}, NOW).baseMs, want, String(value));
  }
});

test('retry budgets clamp to integer counts from zero to ten', () => {
  for (const [value, want] of [
    [0, 0], [-1, 0], [2.9, 2], ['3', 3], [5, 5], [10, 10], [99, 10],
    [undefined, 10], [null, 10], ['invalid', 10], [Infinity, 10],
  ]) {
    assert.equal(childSettings({ childRetryMaxAttempts: value }, {}, NOW).maxAttempts, want);
  }
});

test('chain age limits require an explicit positive number of seconds', () => {
  for (const [value, want] of [
    [undefined, Infinity], [null, Infinity], [0, Infinity], [-1, Infinity],
    ['invalid', Infinity], [Infinity, Infinity], [0.25, 250], ['60', 60_000],
  ]) {
    assert.equal(childSettings({ childRetryMaxAgeSec: value }, {}, NOW).maxAgeMs, want);
  }
});

test('settings carry the terminal reset token without mutating caller inputs', () => {
  const config = Object.freeze({ childRetryDelaySec: 2 });
  const state = Object.freeze({ terminalRetryResetAt: 123, pausedUntil: 0 });
  assert.deepEqual(childSettings(config, state, NOW), { ...DEFAULTS, baseMs: 2_000, resetToken: 123 });
  assert.equal(childSettings({}, { terminalRetryResetAt: null }, NOW).resetToken, 0);
});

test('policy communicates a bounded, honest pure-plugin parent retry protocol', () => {
  const policy = buildChildPolicy(DEFAULTS);
  assert.match(policy, /\[zcode-auto-resume:child\]/);
  assert.match(policy, /5\/10\/15\/20\/25\/30\/35\/40\/45\/50秒/);
  assert.match(policy, /最多10次重试/);
  assert.match(policy, /RETRIES/);
  assert.match(policy, /不含初次尝试/);
  for (const tool of ['Agent', 'Task', 'SendMessage']) assert.ok(policy.includes(tool));
  assert.match(policy, /同一模型/);
  assert.match(policy, /同一代理/);
  assert.match(policy, /SendMessage.*现有.*ID/);
  assert.match(policy, /异步后台.*FAILED.*父代理.*重试/);
  assert.match(policy, /接受.*不等于.*成功/);
  assert.match(policy, /成功.*停止/);
  for (const veto of ['人工停止', '权限拒绝', '关闭', '暂停', '重置', '新输入']) {
    assert.ok(policy.includes(veto), veto);
  }
  assert.match(policy, /盲目.*副作用/);
  assert.match(policy, /提示协议/);
  assert.match(policy, /不承诺.*原生控制/);
});

test('policy reflects configured delays, budgets, disabled state, and opt-in age limits', () => {
  const policy = buildChildPolicy({ ...DEFAULTS, baseMs: 250, maxAttempts: 2, maxAgeMs: 30_000 });
  assert.match(policy, /0\.25\/0\.5秒/);
  assert.match(policy, /最多2次重试/);
  assert.match(policy, /30秒/);
  assert.match(buildChildPolicy({ ...DEFAULTS, enabled: false }), /不发起重试/);
  assert.match(buildChildPolicy({ ...DEFAULTS, maxAttempts: 0 }), /不发起重试/);
});

test('ten visible failures schedule linear delays and later failures stay exhausted', () => {
  let record = null;
  const events = [
    ['failed-1', 'scheduled', 5_000, 1],
    ['failed-2', 'scheduled', 10_000, 2],
    ['failed-3', 'scheduled', 15_000, 3],
    ['failed-4', 'scheduled', 20_000, 4],
    ['failed-5', 'scheduled', 25_000, 5],
    ['failed-6', 'scheduled', 30_000, 6],
    ['failed-7', 'scheduled', 35_000, 7],
    ['failed-8', 'scheduled', 40_000, 8],
    ['failed-9', 'scheduled', 45_000, 9],
    ['failed-10', 'scheduled', 50_000, 10],
    ['failed-11', 'exhausted', 0, 10],
    ['failed-12', 'exhausted', 0, 10],
  ];
  for (const [eventId, kind, delayMs, attempts] of events) {
    const result = failure(record, eventId);
    assert.equal(result.kind, kind);
    assert.equal(result.delayMs, delayMs);
    assert.equal(result.record.attempts, attempts);
    assert.ok(result.context.includes('[zcode-auto-resume:child]'));
    record = result.record;
  }
});

test('configured lower budgets exhaust without incrementing beyond their limit', () => {
  const settings = { ...DEFAULTS, baseMs: 100, maxAttempts: 1 };
  const first = failure(null, 'f-1', settings);
  assert.equal(first.delayMs, 100);
  const exhausted = failure(first.record, 'f-2', settings);
  assert.equal(exhausted.kind, 'exhausted');
  assert.equal(exhausted.record.attempts, 1);
  assert.equal(exhausted.delayMs, 0);
  const disabledBudget = failure(null, 'zero', { ...DEFAULTS, maxAttempts: 0 });
  assert.equal(disabledBudget.kind, 'exhausted');
  assert.equal(disabledBudget.record.attempts, 0);
});

test('scheduled context gives the parent a delay and reuses an existing agent ID', () => {
  const result = failure();
  assert.match(result.context, /第1.*5/);
  assert.match(result.context, /等待5秒/);
  assert.match(result.context, /SendMessage.*agent-17/);
  assert.match(result.context, /同一模型/);
  assert.equal(result.record.agentId, 'agent-17');
  assert.equal(result.record.toolName, 'Agent');
});

test('accepted launches never reset the consumed retry budget', () => {
  const first = failure();
  const accepted = reduceChildEvent(first.record, childEvent('accepted', 'accepted-1'), DEFAULTS, NOW + 1);
  assert.equal(accepted.kind, 'accepted');
  assert.equal(accepted.delayMs, 0);
  assert.equal(accepted.record.attempts, 1);
  assert.match(accepted.context, /接受.*不等于.*成功/);
  assert.match(accepted.context, /FAILED/);
  const backgroundFailed = failure(accepted.record, 'background-failed', DEFAULTS, NOW + 2);
  assert.equal(backgroundFailed.kind, 'scheduled');
  assert.equal(backgroundFailed.record.attempts, 2);
  assert.equal(backgroundFailed.delayMs, 10_000);
});

test('initial acceptance starts no failure budget and a later background failure schedules a retry', () => {
  const accepted = reduceChildEvent(null, childEvent('accepted', 'launch'), DEFAULTS, NOW);
  assert.equal(accepted.kind, 'accepted');
  assert.equal(accepted.record.attempts, 0);
  const failed = failure(accepted.record, 'background-failure', DEFAULTS, NOW + 1_000);
  assert.equal(failed.kind, 'scheduled');
  assert.equal(failed.delayMs, 5_000);
});

test('acceptance cannot resurrect an exhausted chain', () => {
  let record = null;
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']) record = failure(record, id).record;
  const accepted = reduceChildEvent(record, childEvent('accepted', 'late-launch'), DEFAULTS, NOW);
  assert.equal(accepted.record.attempts, 10);
  assert.equal(failure(accepted.record, 'late-failure').kind, 'exhausted');
});

test('success stops retrying, resets attempts, and gives the next chain a fresh age', () => {
  const first = failure(null, 'first', { ...DEFAULTS, maxAgeMs: 100 });
  const success = reduceChildEvent(first.record, childEvent('succeeded', 'success'), DEFAULTS, NOW + 50);
  assert.equal(success.kind, 'succeeded');
  assert.equal(success.delayMs, 0);
  assert.equal(success.record.attempts, 0);
  assert.equal(success.record.startedAt, null);
  const next = failure(success.record, 'next', { ...DEFAULTS, maxAgeMs: 100 }, NOW + 10_000);
  assert.equal(next.kind, 'scheduled');
  assert.equal(next.delayMs, 5_000);
});

test('cancellation vetoes later failures and accepted events until reset', () => {
  const first = failure();
  const cancelled = reduceChildEvent(first.record, childEvent('cancelled', 'stop'), DEFAULTS, NOW + 1);
  assert.equal(cancelled.kind, 'cancelled');
  assert.equal(cancelled.delayMs, 0);
  assert.equal(cancelled.record.attempts, 1);
  const accepted = reduceChildEvent(cancelled.record, childEvent('accepted', 'late-accept'), DEFAULTS, NOW + 2);
  assert.equal(accepted.kind, 'cancelled');
  const lateFailure = failure(accepted.record, 'late-failure');
  assert.equal(lateFailure.kind, 'cancelled');
  assert.equal(lateFailure.delayMs, 0);
  assert.equal(lateFailure.record.attempts, 1);
});

test('cancellation before the first failure also blocks retries', () => {
  const cancelled = reduceChildEvent(null, childEvent('cancelled', 'stop'), DEFAULTS, NOW);
  assert.equal(failure(cancelled.record, 'late').kind, 'cancelled');
  assert.equal(cancelled.record.attempts, 0);
});

test('a late success resets attempts without lifting an explicit cancellation veto', () => {
  const first = failure();
  const cancelled = reduceChildEvent(first.record, childEvent('cancelled', 'stop'), DEFAULTS, NOW);
  const lateSuccess = reduceChildEvent(cancelled.record, childEvent('succeeded', 'late-success'), DEFAULTS, NOW + 1);
  assert.equal(lateSuccess.kind, 'succeeded');
  assert.equal(lateSuccess.record.attempts, 0);
  assert.equal(failure(lateSuccess.record, 'late-failure').kind, 'cancelled');
});

test('off and pause settings veto events without silently clearing the budget', () => {
  const first = failure();
  const paused = failure(first.record, 'paused-failure', { ...DEFAULTS, enabled: false });
  assert.equal(paused.kind, 'ignored');
  assert.equal(paused.delayMs, 0);
  assert.equal(paused.context, '');
  assert.equal(paused.record.attempts, 1);
  assert.equal(failure(paused.record, 'paused-failure').kind, 'ignored');
  const resumed = failure(paused.record, 'new-failure');
  assert.equal(resumed.record.attempts, 2);
  assert.equal(resumed.delayMs, 10_000);
});

test('success and cancellation still update terminal state while retries are disabled', () => {
  const first = failure();
  const settings = { ...DEFAULTS, enabled: false };
  const success = reduceChildEvent(first.record, childEvent('succeeded', 'done'), settings, NOW);
  assert.equal(success.kind, 'succeeded');
  assert.equal(success.record.attempts, 0);
  const cancelled = reduceChildEvent(first.record, childEvent('cancelled', 'stop'), settings, NOW);
  assert.equal(cancelled.kind, 'cancelled');
  assert.equal(failure(cancelled.record, 'late').kind, 'cancelled');
});

test('a reset token change vetoes the pending event instead of replaying it as a new retry', () => {
  const first = failure();
  const settings = { ...DEFAULTS, resetToken: 42 };
  const reset = failure(first.record, 'stale-after-reset', settings);
  assert.equal(reset.kind, 'ignored');
  assert.equal(reset.delayMs, 0);
  assert.equal(reset.record.attempts, 0);
  assert.equal(reset.record.resetToken, 42);
  assert.equal(failure(reset.record, 'stale-after-reset', settings).kind, 'ignored');
  const fresh = failure(reset.record, 'fresh-after-reset', settings);
  assert.equal(fresh.kind, 'scheduled');
  assert.equal(fresh.record.attempts, 1);
});

test('an explicit reset releases an earlier cancellation only for a fresh event', () => {
  const cancelled = reduceChildEvent(null, childEvent('cancelled', 'stop'), DEFAULTS, NOW);
  const settings = { ...DEFAULTS, resetToken: 1 };
  const reset = failure(cancelled.record, 'stale', settings);
  assert.equal(reset.kind, 'ignored');
  assert.equal(failure(reset.record, 'fresh', settings).kind, 'scheduled');
});

test('chain age is unlimited by default even after a long elapsed time', () => {
  const first = failure(null, 'first', DEFAULTS, 0);
  const muchLater = failure(first.record, 'later', DEFAULTS, 1_000_000_000);
  assert.equal(muchLater.kind, 'scheduled');
  assert.equal(muchLater.record.attempts, 2);
});

test('an opt-in chain deadline expires at its boundary without resetting attempts', () => {
  const settings = { ...DEFAULTS, maxAgeMs: 100 };
  const first = failure(null, 'first', settings, 0);
  const beforeDeadline = failure(first.record, 'before', settings, 99);
  assert.equal(beforeDeadline.kind, 'scheduled');
  const expired = failure(beforeDeadline.record, 'at-deadline', settings, 100);
  assert.equal(expired.kind, 'exhausted');
  assert.equal(expired.delayMs, 0);
  assert.equal(expired.record.attempts, 2);
  assert.match(expired.context, /时间|年龄|期限/);
  const stillExpired = failure(expired.record, 'after-deadline', settings, 101);
  assert.equal(stillExpired.kind, 'exhausted');
  assert.equal(stillExpired.record.attempts, 2);
});

test('acceptance neither starts nor extends the age of a failure chain', () => {
  const settings = { ...DEFAULTS, maxAgeMs: 100 };
  const launch = reduceChildEvent(null, childEvent('accepted', 'launch'), settings, 0);
  const first = failure(launch.record, 'first', settings, 1_000);
  assert.equal(first.kind, 'scheduled');
  const accepted = reduceChildEvent(first.record, childEvent('accepted', 'retry-launch'), settings, 1_090);
  assert.equal(accepted.record.startedAt, 1_000);
  assert.equal(failure(accepted.record, 'late', settings, 1_100).kind, 'exhausted');
});

test('duplicate failure IDs neither consume a retry nor emit retry context', () => {
  const first = failure();
  const duplicate = failure(first.record);
  assert.equal(duplicate.kind, 'ignored');
  assert.equal(duplicate.delayMs, 0);
  assert.equal(duplicate.context, '');
  assert.deepEqual(duplicate.record, first.record);
});

test('duplicate terminal and accepted IDs cannot alter a newer retry chain', () => {
  const accepted = reduceChildEvent(null, childEvent('accepted', 'launch'), DEFAULTS, NOW);
  const first = failure(accepted.record, 'first');
  const success = reduceChildEvent(first.record, childEvent('succeeded', 'success'), DEFAULTS, NOW);
  const next = failure(success.record, 'next');
  const duplicateSuccess = reduceChildEvent(next.record, childEvent('succeeded', 'success'), DEFAULTS, NOW);
  assert.equal(duplicateSuccess.kind, 'ignored');
  assert.equal(duplicateSuccess.record.attempts, 1);
  const duplicateAccepted = reduceChildEvent(next.record, childEvent('accepted', 'launch'), DEFAULTS, NOW);
  assert.equal(duplicateAccepted.kind, 'ignored');
  assert.equal(duplicateAccepted.record.attempts, 1);
});

test('deduplication retains only the latest 64 unique event IDs', () => {
  let record = null;
  for (let index = 0; index < 70; index += 1) {
    record = reduceChildEvent(record, childEvent('accepted', `accepted-${index}`), DEFAULTS, NOW).record;
  }
  assert.equal(record.seenEventIds.length, 64);
  assert.equal(record.seenEventIds[0], 'accepted-6');
  assert.equal(record.seenEventIds[63], 'accepted-69');
  assert.equal(reduceChildEvent(record, childEvent('accepted', 'accepted-6'), DEFAULTS, NOW).kind, 'ignored');
  assert.equal(reduceChildEvent(record, childEvent('accepted', 'accepted-0'), DEFAULTS, NOW).kind, 'accepted');
});

test('missing or empty event IDs are ignored without creating or changing a chain', () => {
  for (const eventId of [undefined, null, '', '   ']) {
    const result = reduceChildEvent(null, childEvent('failed', eventId), DEFAULTS, NOW);
    assert.deepEqual(result, { record: null, kind: 'ignored', delayMs: 0, context: '' });
  }
  const first = failure();
  for (const kind of ['failed', 'accepted', 'succeeded', 'cancelled']) {
    const result = reduceChildEvent(first.record, childEvent(kind, undefined), DEFAULTS, NOW);
    assert.equal(result.kind, 'ignored');
    assert.deepEqual(result.record, first.record);
  }
});

test('unknown event kinds are ignored without consuming their ID or retry budget', () => {
  const result = reduceChildEvent(null, childEvent('unknown', 'event-1'), DEFAULTS, NOW);
  assert.equal(result.kind, 'ignored');
  assert.equal(result.record, null);
  assert.equal(failure(result.record, 'event-1').kind, 'scheduled');
});

test('Agent, Task, and SendMessage visible failures use the same retry protocol', () => {
  for (const toolName of ['Agent', 'Task', 'SendMessage']) {
    const result = reduceChildEvent(null, childEvent('failed', toolName, { toolName }), DEFAULTS, NOW);
    assert.equal(result.kind, 'scheduled');
    assert.equal(result.delayMs, 5_000);
    assert.equal(result.record.toolName, toolName);
  }
});

test('notifications without identity retain an existing ID and never invent a replacement', () => {
  const first = failure();
  const next = reduceChildEvent(first.record, { kind: 'failed', eventId: 'notification' }, DEFAULTS, NOW);
  assert.equal(next.record.agentId, 'agent-17');
  assert.equal(next.record.toolName, 'Agent');
  assert.match(next.context, /SendMessage.*agent-17/);
  const noIdentity = reduceChildEvent(null, { kind: 'failed', eventId: 'no-identity' }, DEFAULTS, NOW);
  assert.equal(noIdentity.kind, 'scheduled');
  assert.equal(noIdentity.record.agentId, null);
  assert.ok(!noIdentity.context.includes('agent-17'));
});

test('records retain only bounded bookkeeping and public identity, not private inputs', () => {
  const event = Object.freeze(childEvent('failed', 'failure', {
    text: 'PRIVATE_TEXT', prompt: 'PRIVATE_PROMPT',
    input: { secret: 'PRIVATE_INPUT' }, error: 'PRIVATE_ERROR',
  }));
  const result = reduceChildEvent(null, event, DEFAULTS, NOW);
  assert.deepEqual(Object.keys(result.record).sort(), [
    'agentId', 'attempts', 'cancelled', 'resetToken', 'seenEventIds', 'startedAt', 'toolName',
  ]);
  const serialized = JSON.stringify(result);
  for (const secret of ['PRIVATE_TEXT', 'PRIVATE_PROMPT', 'PRIVATE_INPUT', 'PRIVATE_ERROR']) {
    assert.ok(!serialized.includes(secret));
  }
});

test('reducing frozen inputs is deterministic and does not mutate earlier records', () => {
  const first = failure();
  Object.freeze(first.record.seenEventIds);
  Object.freeze(first.record);
  const event = Object.freeze(childEvent('failed', 'next'));
  const second = reduceChildEvent(first.record, event, DEFAULTS, NOW + 1);
  const repeated = reduceChildEvent(first.record, event, DEFAULTS, NOW + 1);
  assert.deepEqual(second, repeated);
  assert.equal(first.record.attempts, 1);
  assert.deepEqual(first.record.seenEventIds, ['failed-1']);
  assert.notEqual(second.record, first.record);
  assert.notEqual(second.record.seenEventIds, first.record.seenEventIds);
});
