import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyTerminalFailure, createTerminalRetryController } from '../lib/terminal-retry.mjs';

const unavailable = () => new Error('Upstream service temporarily unavailable');
function harness(overrides = {}) {
  let time = 0;
  let next = 0;
  let idle = true;
  const timers = new Map();
  const calls = [];
  const events = [];
  const config = { enabled: true, terminalRetryDelaySec: 5, terminalRetryMaxAttempts: 5 };
  const controller = createTerminalRetryController({
    readSettings: () => config,
    isIdle: () => idle,
    now: () => time,
    setTimer: (callback, delay) => { const id = ++next; timers.set(id, { at: time + delay, callback }); return id; },
    clearTimer: id => timers.delete(id),
    submit: async (text, options) => { calls.push({ text, options }); return { kind: 'started', turnId: 'retry-' + calls.length, completion: new Promise(() => {}) }; },
    report: event => events.push(event),
    ...overrides,
  });
  async function advance(ms) {
    const end = time + ms;
    for (let count = 0; count < 10000; count++) {
      const due = [...timers.entries()].filter(([, value]) => value.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      time = due[1].at;
      timers.delete(due[0]);
      due[1].callback();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    }
    time = end;
    for (let i = 0; i < 8; i++) await Promise.resolve();
  }
  return { controller, config, calls, timers, events, advance, busy: () => { idle = false; } };
}

test('all terminal errors are retry candidates regardless of provider classification', () => {
  for (const error of [
    unavailable(), new Error('Upstream request failed'), new Error('unknown'), new Error('openai_error'), new Error('Model unavailable'),
    new Error('model not found'), { statusCode: 401 }, { statusCode: 403 }, { statusCode: 429 }, { statusCode: 503 },
    { type: 'authentication_error' }, { code: 'insufficient_quota' }, { type: 'MODEL_NOT_FOUND' },
    { retryable: false, message: 'Generation did not complete' }, { name: 'AbortError', message: 'request timeout' },
    new Error('context length exceeded'), new Error('content filter'), undefined, null, 'unexpected failure',
  ]) assert.equal(classifyTerminalFailure(error).retryable, true, String(error));
});

test('explicit cancellation and permission refusal still veto recovery even inside nested errors', () => {
  for (const error of [
    new Error('TurnCancelled'), { name: 'UserStop' }, { aborted: true, statusCode: 503 },
    { cancelled: true }, { code: 'MANUAL_STOP' }, { code: 'TOOL_PERMISSION_DENIED' },
    { code: 'APPROVAL_REJECTED' }, new Error('User denied tool permission'),
  ]) assert.equal(classifyTerminalFailure({ message: 'Turn execution failed', cause: error }).retryable, false);
});

test('screenshot error Upstream request failed enters the five-second terminal retry path', async () => {
  const h = harness();
  assert.equal(h.controller.failed({ turnId: 'screenshot-upstream-failure', error: new Error('Upstream request failed') }), true);
  assert.equal(h.controller.status().reason, 'terminal-failure');
  await h.advance(4999);
  assert.equal(h.calls.length, 0);
  await h.advance(1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].options.inputSource, 'auto-resume-terminal');
});

test('fresh continuation waits exactly five seconds and never replays original content', async () => {
  const h = harness();
  assert.equal(h.controller.failed({ turnId: 'first', error: unavailable() }), true);
  await h.advance(4999);
  assert.equal(h.calls.length, 0);
  await h.advance(1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].options.requireIdle, true);
  assert.equal(h.calls[0].options.inputSource, 'auto-resume-terminal');
  assert.match(h.calls[0].text, /先核对已有输出和工具执行状态/);
  assert.match(h.calls[0].text, /不要盲目重发/);
  assert.equal(h.controller.status().attempts, 1);
});

test('five failed continuations exhaust one chain without resetting its budget', async () => {
  let count = 0;
  const h = harness({ submit: async () => ({ kind: 'started', turnId: 'auto-' + ++count, completion: Promise.reject(unavailable()) }) });
  h.controller.failed({ turnId: 'first', error: unavailable() });
  for (const [index, delay] of [5000, 10000, 15000, 20000, 25000].entries()) {
    await h.advance(delay - 1);
    assert.equal(count, index);
    await h.advance(1);
    assert.equal(count, index + 1);
  }
  await h.advance(60000);
  assert.equal(count, 5);
  assert.equal(h.controller.status().attempts, 5);
  assert.equal(h.timers.size, 0);
  assert.equal(h.controller.failed({ turnId: 'sixth', error: unavailable() }), false);
});

test('duplicate failure events produce only one pending continuation', async () => {
  const h = harness();
  h.controller.failed({ turnId: 'same', error: unavailable() });
  assert.equal(h.controller.failed({ turnId: 'same', error: unavailable() }), false);
  await h.advance(5000);
  assert.equal(h.calls.length, 1);
});

for (const reason of ['manual-stop', 'real-input', 'session-closed']) {
  test(reason + ' invalidates a pending timer', async () => {
    const h = harness();
    h.controller.failed({ turnId: 'first', error: unavailable() });
    await h.advance(2000);
    h.controller.invalidate(reason);
    await h.advance(10000);
    assert.equal(h.calls.length, 0);
    assert.equal(h.timers.size, 0);
  });
}

test('live off, pause, and reset are observed during a pending wait', async () => {
  for (const edit of [config => { config.enabled = false; }, config => { config.pausedUntil = 20000; }, config => { config.terminalRetryResetAt = 123; }]) {
    const h = harness();
    h.controller.failed({ turnId: 'first', error: unavailable() });
    await h.advance(1000);
    edit(h.config);
    await h.advance(10000);
    assert.equal(h.calls.length, 0);
    assert.equal(h.timers.size, 0);
  }
});

test('busy admission and rejected admission never force or queue a retry', async () => {
  const h = harness();
  h.controller.failed({ turnId: 'first', error: unavailable() });
  h.busy();
  await h.advance(5000);
  assert.equal(h.calls.length, 0);
  const rejected = harness({ submit: async () => ({ kind: 'rejected', reason: 'busy' }) });
  rejected.controller.failed({ turnId: 'first', error: unavailable() });
  await rejected.advance(10000);
  assert.equal(rejected.timers.size, 0);
});

test('success clears a chain and a later auth failure starts a new chain', async () => {
  const h = harness({ submit: async () => ({ kind: 'started', turnId: 'auto', completion: Promise.resolve() }) });
  h.controller.failed({ turnId: 'first', error: unavailable() });
  await h.advance(5000);
  assert.equal(h.controller.status().reason, 'succeeded');
  assert.equal(h.controller.status().attempts, 0);
  assert.equal(h.controller.failed({ turnId: 'bad-key', error: new Error('invalid API key') }), true);
  await h.advance(4999);assert.equal(h.controller.status().attempts, 0);
  await h.advance(1);assert.equal(h.controller.status().reason, 'succeeded');
});

test('slow requests do not cut the default five-attempt chain short', async () => {
  let reject;
  let count = 0;
  const h = harness({ submit: async () => ({ kind: 'started', turnId: 'slow-' + ++count, completion: new Promise((_resolve, fail) => { reject = fail; }) }) });
  h.controller.failed({ turnId: 'first', error: unavailable() });
  for (const delay of [5000, 10000, 15000, 20000, 25000]) {
    await h.advance(delay);
    await h.advance(360000);
    reject(new Error('unknown'));
    await h.advance(0);
  }
  await h.advance(60000);
  assert.equal(count, 5);
  assert.equal(h.controller.status().attempts, 5);
  assert.equal(h.timers.size, 0);
});

test('invalid settings shapes disable terminal recovery', async () => {
  for (const value of [false,null,[],42,'enabled']) {
    const h = harness({ readSettings: () => value });
    assert.equal(h.controller.failed({ turnId: 'first', error: unavailable() }), false);
    await h.advance(10000);
    assert.equal(h.calls.length, 0);
  }
});

test('expired chain and failed settings reads fail closed', async () => {
  const h = harness();
  h.config.terminalRetryMaxAgeSec = 5;
  h.controller.failed({ turnId: 'first', error: unavailable() });
  await h.advance(6000);
  assert.equal(h.calls.length, 0);
  const broken = harness({ readSettings: () => { throw new Error('unreadable settings'); } });
  assert.equal(broken.controller.failed({ turnId: 'first', error: unavailable() }), false);
});
