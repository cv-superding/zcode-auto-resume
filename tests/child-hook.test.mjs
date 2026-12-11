import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { childPolicyContext, handleChildTool, controlChild, describeChildStatus } from '../lib/child-hook.mjs';

const moduleUrl = new URL('../lib/child-hook.mjs', import.meta.url).href;

async function fixture(t, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'child-hook-controller-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = { childRetryDelaySec: 0.1, ...overrides };
  const write = async (name, value) => fs.writeFile(path.join(dir, name), JSON.stringify(value));
  await write('config.json', config);
  return { dir, config, write };
}

function failure(id = 'call-private-1', extra = {}) {
  return {
    hookEventName: 'PostToolUseFailure', sessionId: 'session-private-one',
    toolName: 'SendMessage', toolCallId: id,
    toolInput: { to: 'agent-private-one', message: 'PRIVATE_INPUT_PROMPT' },
    error: { message: 'Unknown provider failure PRIVATE_ERROR' }, ...extra,
  };
}

function result(id, status, extra = {}) {
  return failure(id, {
    hookEventName: 'PostToolUse', error: undefined,
    toolResponse: { status, agentId: 'agent-private-one' }, ...extra,
  });
}

async function files(dir) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return (await Promise.all(entries.map(async (entry) => {
    const name = path.join(dir, entry.name);
    return entry.isDirectory() ? files(name) : [name];
  }))).flat();
}

async function records(dir) {
  const names = (await files(path.join(dir, 'child'))).filter((name) => name.endsWith('.json'));
  return Promise.all(names.map(async (name) => ({ name, value: JSON.parse(await fs.readFile(name, 'utf8')) })));
}

async function scheduled(dir, count = 1) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const status = await describeChildStatus(dir);
    if (new RegExp(`排程=${count}(?:\\D|$)`).test(status)) return;
    await sleep(5);
  }
  assert.fail('pending schedule was not observed');
}

function processEvent(dir, event) {
  const code = `import {handleChildTool} from ${JSON.stringify(moduleUrl)};
    process.stdout.write(await handleChildTool(JSON.parse(process.argv[2]),process.argv[1]));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, dir, JSON.stringify(event)], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    let output = '';
    let error = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { error += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      try { assert.equal(code, 0, error); resolve(output); }
      catch (reason) { reject(reason); }
    });
  });
}

test('missing files use defaults and policy is honest about ten non-native retries', async (t) => {
  const f = await fixture(t);
  await fs.unlink(path.join(f.dir, 'config.json'));
  const policy = await childPolicyContext(f.dir);
  assert.match(policy, /5\/10\/15\/20\/25\/30\/35\/40\/45\/50秒/);
  assert.match(policy, /最多10次.*不含初次/);
  assert.match(policy, /提示协议.*原生/);
  assert.match(await describeChildStatus(f.dir), /可见链数[：:]0/);
});

test('ten failures wait n times the base; exhaustion never produces another retry instruction', async (t) => {
  const f = await fixture(t);
  for (let n = 1; n <= 10; n += 1) {
    const start = Date.now();
    const text = await handleChildTool(failure(`budget-${n}`), f.dir);
    assert.match(text, new RegExp(`第${n}次重试`));
    assert.match(text, /已等待.*父代理/);
    assert.equal(Number(text.match(/已等待([\d.]+)秒/)[1]), n * 100 / 1000);
    assert.match(text, /无需.*等待|不需.*等待/);
    assert.match(text, /未执行.*Agent|未.*执行.*工具/);
    assert.ok(Date.now() - start >= n * 100 - 8);
  }
  const text = await handleChildTool(failure('budget-exhausted'), f.dir);
  assert.match(text, /耗尽|上限/);
  assert.doesNotMatch(text, /请父代理.*执行第/);
  assert.match(await describeChildStatus(f.dir), /attempts=10/);
});

for (const status of ['accepted', 'queued', 'running', 'started']) {
  test(`${status} and success:true do not reset consumed retry budgets`, async (t) => {
    const f = await fixture(t, { childRetryMaxAttempts: 2 });
    await handleChildTool(failure('first'), f.dir);
    assert.match(await handleChildTool(result('accepted', status), f.dir), /接受.*不等于.*成功/);
    assert.equal(await handleChildTool(result('generic-success', undefined, {
      toolResponse: { success: true, agentId: 'agent-private-one' },
    }), f.dir), '');
    assert.match(await handleChildTool(failure('second'), f.dir), /第2次/);
    await handleChildTool(result('complete', 'completed'), f.dir);
    assert.match(await handleChildTool(failure('fresh'), f.dir), /第1次/);
  });
}

test('Agent and Task launch fingerprints link returned agent IDs to SendMessage budgets', async (t) => {
  for (const toolName of ['Agent', 'Task', 'functions.Agent']) {
    const f = await fixture(t);
    const input = { prompt: 'PRIVATE_LAUNCH_PROMPT', model: 'same-model' };
    await handleChildTool(failure('launch-failed', { toolName, toolInput: input }), f.dir);
    await handleChildTool(result('launch-accepted', 'accepted', { toolName, toolInput: input }), f.dir);
    assert.match(await handleChildTool(failure('message-failed'), f.dir), /第2次/);
  }
});

test('accepted child calls cancelled by any generation change ignore late phases but allow new call IDs', async (t) => {
  for (const action of ['cancel-session', 'cancel-all', 'reset', 'off', 'shared-reset']) {
    const f = await fixture(t);
    const launch = result('stale-call', 'accepted');
    assert.match(await handleChildTool(launch, f.dir), /接受.*不等于/);
    if (action === 'off') {
      await controlChild(f.dir, 'off');
      await controlChild(f.dir, 'on');
    } else if (action === 'shared-reset') await f.write('state.json', { terminalRetryResetAt: 12345 });
    else await controlChild(f.dir, action, 'session-private-one');
    assert.equal(await handleChildTool(failure('stale-call'), f.dir), '', `${action}: late failure`);
    assert.equal(await handleChildTool(result('stale-call', 'accepted'), f.dir), '', `${action}: late acceptance`);
    assert.match(await handleChildTool(failure(`fresh-${action}`), f.dir), /第1次/,
      `${action}: a distinct new call can start a retry for the same agent`);
    assert.equal(await handleChildTool(failure('stale-call'), f.dir), '', `${action}: old call stays stale after fresh chain sync`);
    assert.equal(await handleChildTool(result('stale-call', 'succeeded'), f.dir), '', `${action}: old completion cannot reset new budget`);
    assert.match(await handleChildTool(failure(`fresh-second-${action}`), f.dir), /第2次/);
  }
});

test('identical launch fingerprints returning different agent IDs stay isolated', async (t) => {
  for (const toolName of ['Agent', 'Task']) {
    const f = await fixture(t, { childRetryMaxAttempts: 3 });
    const input = { prompt: 'PRIVATE_SAME_PROMPT', model: 'same-model' };
    const launch = (call, agentId, status = 'accepted') => result(call, status, {
      toolName, toolInput: input, toolResponse: { status, agentId },
    });
    await handleChildTool(launch('launch-a', 'agent-A'), f.dir);
    const pendingA = handleChildTool(failure('a-fail-1', { toolInput: { to: 'agent-A' } }), f.dir);
    await scheduled(f.dir);
    assert.equal(await handleChildTool(launch('launch-b', 'agent-B'), f.dir), '',
      'different agent cannot be merged onto A fingerprint chain');
    assert.equal(await handleChildTool(launch('complete-b', 'agent-B', 'completed'), f.dir), '',
      'B launch completion cannot reset A budget');
    await handleChildTool(result('message-b-complete', 'completed', {
      toolInput: { to: 'agent-B' }, toolResponse: { status: 'completed', agentId: 'agent-B' },
    }), f.dir);
    assert.match(await pendingA, /第1次/, 'SendMessage B completion does not cancel A pending token');
    assert.match(await handleChildTool(failure('a-fail-2', {
      toolInput: { to: 'agent-A' },
    }), f.dir), /第2次/);
  }
});

test('real textual async launch response associates safe IDs without claiming task completion', async (t) => {
  const f = await fixture(t);
  const event = result('launch-text', undefined, {
    toolName: 'Agent', toolInput: { prompt: 'PRIVATE_PROMPT' },
    toolResponse: 'Async agent launched successfully. agentId: agent_12345678-1234-1234-1234-123456789abc',
  });
  assert.match(await handleChildTool(event, f.dir), /接受.*不等于.*成功/);
  assert.match(await handleChildTool(failure('text-child-fail', {
    toolInput: { to: 'agent_12345678-1234-1234-1234-123456789abc' },
  }), f.dir), /第1次/);
  assert.match(await describeChildStatus(f.dir), /可见链数[：:]1/);
});

test('native async_launched results link Agent and Task retries to the same child budget', async (t) => {
  for (const toolName of ['Agent', 'Task', 'functions.Agent', 'functions.Task']) {
    const f = await fixture(t, { childRetryMaxAttempts: 2 });
    const input = { description: 'Inspect retry state', prompt: 'PRIVATE_NATIVE_PROMPT', subagent_type: 'general-purpose' };
    assert.match(await handleChildTool(failure('native-launch-failed', { toolName, toolInput: input }), f.dir), /第1次/);
    const accepted = await handleChildTool(result('native-launch-accepted', undefined, {
      toolName, toolInput: input,
      toolResponse: {
        status: 'async_launched', isAsync: true, agentId: 'agent-private-one', agentType: 'general-purpose',
        description: input.description, prompt: input.prompt, childSessionId: 'child-session-one',
        backgroundTaskId: 'background-one', outputFile: 'PRIVATE_OUTPUT_FILE', canReadOutputFile: false,
      },
    }), f.dir);
    assert.match(accepted, /接受.*不等于.*成功/);
    assert.match(await handleChildTool(failure('native-child-failed'), f.dir), /第2次/);
    assert.match(await describeChildStatus(f.dir), /可见链数[：:]1/);
    for (const record of await records(f.dir)) {
      assert.doesNotMatch(JSON.stringify(record.value), /PRIVATE_NATIVE_PROMPT|PRIVATE_OUTPUT_FILE/);
    }
  }
});

for (const delivery of [undefined, 'queued', 'steered', 'resumed_background']) {
  test(`native SendMessage success is delivery acceptance without replenishing budget (${delivery ?? 'unspecified'})`, async (t) => {
    const f = await fixture(t, { childRetryMaxAttempts: 2 });
    await handleChildTool(failure('native-message-first'), f.dir);
    const response = { status: 'success', messageId: 'message-one', agentId: 'agent-private-one',
      ...(delivery === undefined ? {} : { delivery }) };
    assert.match(await handleChildTool(result('native-message-delivered', undefined, { toolResponse: response }), f.dir),
      /接受.*不等于.*成功/);
    assert.equal(await handleChildTool(result('native-message-delivered', undefined, { toolResponse: response }), f.dir), '',
      'duplicate delivery cannot emit twice');
    assert.match(await handleChildTool(failure('native-message-second'), f.dir), /第2次/);
    assert.match(await handleChildTool(failure('native-message-exhausted'), f.dir), /耗尽|上限/);
    await handleChildTool(result('native-message-completed', 'completed'), f.dir);
    assert.match(await handleChildTool(failure('native-message-fresh'), f.dir), /第1次/);
  });
}

test('native status mappings remain specific to launch and message tools', async (t) => {
  const f = await fixture(t);
  assert.equal(await handleChildTool(result('wrong-launch-success', 'success', {
    toolName: 'Agent', toolInput: { prompt: 'PRIVATE_PROMPT' },
  }), f.dir), '');
  assert.equal(await handleChildTool(result('wrong-message-launch', 'async_launched'), f.dir), '');
});

test('snake aliases, nested result, and functions.SendMessage are supported conservatively', async (t) => {
  const f = await fixture(t);
  assert.match(await handleChildTool({
    hook_event_name: 'PostToolUseFailure', session_id: 'snake-session',
    tool_name: 'functions.SendMessage', tool_call_id: 'snake-failure',
    tool_input: { to: 'snake-agent' }, error: { message: 'Authentication quota exhausted' },
  }, f.dir), /第1次/);
  await handleChildTool({
    hook_event_name: 'PostToolUse', session_id: 'snake-session',
    tool_name: 'functions.SendMessage', tool_call_id: 'snake-completed',
    tool_input: { to: 'snake-agent' }, tool_response: { result: { status: 'succeeded', agent_id: 'snake-agent' } },
  }, f.dir);
  assert.match(await handleChildTool({
    hook_event_name: 'PostToolUseFailure', session_id: 'snake-session', tool_name: 'SendMessage',
    tool_call_id: 'snake-new', tool_input: { to: 'snake-agent' }, error: 'Network interrupted',
  }, f.dir), /第1次/);
});

for (const error of [
  { message: 'Unknown provider failure' }, { message: 'insufficient quota' },
  { message: '401 authentication failed' }, { message: 'Connection interrupted' },
  { message: 'Network request cancelled by upstream' },
]) {
  test(`actual tool failure retries without a transient allowlist: ${error.message}`, async (t) => {
    const f = await fixture(t);
    assert.match(await handleChildTool(failure('provider-failure', { error }), f.dir), /第1次/);
  });
}

for (const veto of [
  { isInterrupt: true }, { error: { isInterrupt: true } },
  { error: { type: 'PermissionDenied', message: 'PRIVATE_ERROR' } },
  { error: { message: 'User denied tool permission' } },
  { error: { message: 'Cancelled by user' } },
  { error: { code: 'AgentBusy' } }, { toolResponse: { status: 'busy' } },
]) {
  test(`explicit interrupt/permission/user cancellation/busy veto persists: ${JSON.stringify(veto)}`, async (t) => {
    const f = await fixture(t);
    assert.equal(await handleChildTool(failure('veto', veto), f.dir), '');
    assert.equal(await handleChildTool(failure('after-veto'), f.dir), '');
    assert.match(await describeChildStatus(f.dir), /取消原因=/);
  });
}

test('unrelated tools, missing IDs and unsafe identifiers never retry', async (t) => {
  const f = await fixture(t);
  for (const extra of [
    { toolName: 'NotAgent' }, { toolName: 'AgentExtra' }, { toolName: 'functions.Bash' },
    { hookEventName: 'Stop' }, { sessionId: undefined }, { toolCallId: undefined },
    { sessionId: '../private/session' }, { toolCallId: 'x\nINJECT' },
    { toolInput: { to: 'agent\nINJECT' } }, { toolInput: { to: 'x'.repeat(129) } },
  ]) assert.equal(await handleChildTool(failure('invalid', extra), f.dir), '');
  assert.match(await describeChildStatus(f.dir), /可见链数[：:]0/);
});

test('parallel duplicate events wait and emit only once, including across processes', async (t) => {
  const f = await fixture(t);
  const outputs = await Promise.all(Array.from({ length: 5 }, () => processEvent(f.dir, failure('duplicate'))));
  assert.equal(outputs.filter(Boolean).length, 1);
  assert.match(outputs.find(Boolean), /第1次/);
  assert.match(await describeChildStatus(f.dir), /attempts=1/);
  assert.equal(await handleChildTool(failure('duplicate'), f.dir), '');
});

test('parallel unique events serialize counters and claim distinct once-only scheduled tokens', async (t) => {
  const f = await fixture(t);
  const outputs = await Promise.all(Array.from({ length: 4 }, (_, n) => processEvent(f.dir, failure(`parallel-${n}`))));
  assert.deepEqual(outputs.map((text) => Number(text.match(/第(\d)次/)[1])).sort(), [1, 2, 3, 4]);
  assert.match(await describeChildStatus(f.dir), /attempts=4/);
  assert.match(await describeChildStatus(f.dir), /已发提示=4/);
});

for (const action of ['off', 'reset', 'cancel-all', 'cancel-session']) {
  test(`${action} cancels pending waits and never mutates shared state.json`, async (t) => {
    const f = await fixture(t);
    await f.write('state.json', { enabled: true, arbitrary: 'PRIVATE_SHARED_STATE' });
    const before = await fs.readFile(path.join(f.dir, 'state.json'), 'utf8');
    const pending = handleChildTool(failure('pending'), f.dir);
    await scheduled(f.dir);
    await controlChild(f.dir, action, 'session-private-one');
    if (action === 'off') await controlChild(f.dir, 'on');
    assert.equal(await pending, '');
    assert.equal(await fs.readFile(path.join(f.dir, 'state.json'), 'utf8'), before);
    if (action === 'reset') assert.match(await handleChildTool(failure('fresh-after-reset'), f.dir), /第1次/);
  });
}

test('new input cancellation is scoped to the parent session, not another pending session', async (t) => {
  const f = await fixture(t);
  const own = handleChildTool(failure('own'), f.dir);
  const other = handleChildTool(failure('other', { sessionId: 'other-parent' }), f.dir);
  await scheduled(f.dir, 2);
  await controlChild(f.dir, 'cancel-session', 'session-private-one');
  assert.equal(await own, '');
  assert.match(await other, /第1次/);
});

test('explicit child completion cancels pending tokens; duplicate completion cannot reset newer attempts', async (t) => {
  const f = await fixture(t);
  const pending = handleChildTool(failure('old-fail'), f.dir);
  await scheduled(f.dir);
  await handleChildTool(result('done', 'completed'), f.dir);
  assert.equal(await pending, '');
  assert.match(await handleChildTool(failure('new-fail'), f.dir), /第1次/);
  await handleChildTool(result('done', 'completed'), f.dir);
  assert.match(await handleChildTool(failure('newer-fail'), f.dir), /第2次/);
});

for (const change of [
  ['config.json', { enabled: false }], ['state.json', { enabled: false }],
  ['state.json', { pausedUntil: Date.now() + 60000 }],
  ['state.json', { terminalRetryResetAt: 12345 }],
]) {
  test(`revalidating ${JSON.stringify(change)} cancels an already scheduled wait`, async (t) => {
    const f = await fixture(t);
    const pending = handleChildTool(failure('changed'), f.dir);
    await scheduled(f.dir);
    await f.write(...change);
    assert.equal(await pending, '');
  });
}

test('explicit cancellation arriving during a pending wait invalidates its token', async (t) => {
  const f = await fixture(t);
  const pending = handleChildTool(failure('before-cancel'), f.dir);
  await scheduled(f.dir);
  assert.equal(await handleChildTool(failure('cancel-event', { error: { isInterrupt: true } }), f.dir), '');
  assert.equal(await pending, '');
  assert.match(await describeChildStatus(f.dir), /取消原因=interrupt/);
});

test('configuration corruption during a wait cancels it even if subsequently repaired', async (t) => {
  const f = await fixture(t);
  const pending = handleChildTool(failure('before-corruption'), f.dir);
  await scheduled(f.dir);
  await fs.writeFile(path.join(f.dir, 'config.json'), '{"PRIVATE_ERROR":');
  assert.equal(await pending, '');
  await f.write('config.json', f.config);
  assert.equal(await handleChildTool(failure('before-corruption'), f.dir), '');
  assert.match(await describeChildStatus(f.dir), /pending=false/);
});

test('maxAge is checked after the actual wait, not only before scheduling', async (t) => {
  const f = await fixture(t, { childRetryMaxAgeSec: 0.05 });
  const start = Date.now();
  assert.equal(await handleChildTool(failure('deadline'), f.dir), '');
  assert.ok(Date.now() - start >= 90);
  assert.match(await describeChildStatus(f.dir), /期限|过期/);
});

for (const name of ['config.json', 'state.json']) {
  test(`malformed, nonobject and unreadable ${name} fail closed without leaking contents`, async (t) => {
    const f = await fixture(t);
    for (const text of ['{"PRIVATE_ERROR":', 'null', '[]', '"PRIVATE_INPUT"']) {
      await fs.writeFile(path.join(f.dir, name), text);
      assert.equal(await childPolicyContext(f.dir), '');
      assert.equal(await handleChildTool(failure('invalid-config'), f.dir), '');
      const status = await describeChildStatus(f.dir);
      assert.match(status, /禁用|关闭/);
      assert.doesNotMatch(status, /PRIVATE/);
    }
    await fs.unlink(path.join(f.dir, name));
    await fs.mkdir(path.join(f.dir, name));
    assert.equal(await childPolicyContext(f.dir), '');
    assert.equal(await handleChildTool(failure('unreadable-config'), f.dir), '');
  });
}

test('child-specific off/on is independent and on cannot override global off or pause', async (t) => {
  const f = await fixture(t);
  await controlChild(f.dir, 'off');
  assert.equal(await childPolicyContext(f.dir), '');
  await controlChild(f.dir, 'on');
  assert.ok(await childPolicyContext(f.dir));
  await f.write('state.json', { enabled: false });
  await controlChild(f.dir, 'on');
  assert.equal(await childPolicyContext(f.dir), '');
  await f.write('state.json', { pausedUntil: Date.now() + 60000 });
  assert.equal(await childPolicyContext(f.dir), '');
});

test('persisted child metadata contains only hashes, bounded identifiers and bookkeeping', async (t) => {
  const f = await fixture(t);
  await handleChildTool(failure(), f.dir);
  const contents = await Promise.all((await files(path.join(f.dir, 'child'))).map(async (name) => name + await fs.readFile(name, 'utf8')));
  for (const secret of ['PRIVATE_INPUT_PROMPT', 'PRIVATE_ERROR', 'agent-private-one', 'session-private-one', 'call-private-1']) {
    assert.ok(!contents.join('\n').includes(secret), secret);
  }
  assert.equal((await files(path.join(f.dir, 'child'))).filter((name) => /\.tmp/.test(name)).length, 0);
  assert.deepEqual((await fs.readdir(f.dir)).sort(), ['child', 'config.json']);
});

test('deduplication keeps 64 event IDs and old terminal duplicates cannot change a newer budget', async (t) => {
  const f = await fixture(t);
  for (let n = 0; n < 70; n += 1) await handleChildTool(result(`accept-${n}`, 'accepted'), f.dir);
  const stored = await records(f.dir);
  const chain = stored.find(({ value }) => value.retry)?.value;
  assert.equal(chain.retry.seenEventIds.length, 64);
  const session = stored.find(({ value }) => value.chainIds)?.value;
  assert.equal(session.seenEventIds.length, 64);
  assert.equal(Object.keys(session.callGenerations).length, 64);
  for (const [call, generation] of Object.entries(session.callGenerations)) {
    assert.match(call, /^[a-f0-9]{64}$/);
    assert.match(generation, /^[a-f0-9]{64}$/);
  }
  assert.equal(await handleChildTool(result('accept-69', 'accepted'), f.dir), '');
});

test('call generations and fingerprint bindings reject corrupt or unbounded schemas', async (t) => {
  const f = await fixture(t);
  await handleChildTool(result('accepted-schema', 'accepted', {
    toolName: 'Agent', toolInput: { prompt: 'PRIVATE_SCHEMA_PROMPT' },
  }), f.dir);
  const stored = (await records(f.dir)).find(({ value }) => value.chainIds);
  const valid = stored.value;
  assert.equal(Object.keys(valid.fingerprintAgents).length, 1);
  const hashKey = 'a'.repeat(64);
  const tooMany = Object.fromEntries(Array.from({ length: 65 }, (_, n) => [String(n).padStart(64, '0'), hashKey]));
  for (const patch of [
    { callGenerations: null }, { callGenerations: [] },
    { callGenerations: { [hashKey]: [hashKey] } }, { callGenerations: tooMany },
    { fingerprintAgents: null }, { fingerprintAgents: [] },
    { fingerprintAgents: { [hashKey]: [hashKey] } }, { fingerprintAgents: tooMany },
  ]) {
    await fs.writeFile(stored.name, JSON.stringify({ ...valid, ...patch }));
    assert.equal(await handleChildTool(failure('corrupt-registry'), f.dir), '');
    assert.match(await describeChildStatus(f.dir), /禁用/);
  }
});

test('session and chain storage caps fail closed rather than evicting active retry budgets', async (t) => {
  const f = await fixture(t);
  for (let n = 0; n < 66; n += 1) {
    await handleChildTool(result(`session-${n}`, 'accepted', { sessionId: `bounded-session-${n}` }), f.dir);
  }
  let stored = await records(f.dir);
  assert.ok(stored.filter(({ value }) => Array.isArray(value.chainIds)).length <= 64);
  for (let n = 0; n < 66; n += 1) {
    await handleChildTool(result(`chain-${n}`, 'accepted', {
      sessionId: 'bounded-session-0', toolInput: { to: `bounded-agent-${n}` },
      toolResponse: { status: 'accepted', agentId: `bounded-agent-${n}` },
    }), f.dir);
  }
  stored = await records(f.dir);
  assert.ok(stored.filter(({ value }) => value.retry).length <= 127);
  assert.equal(await handleChildTool(failure('overflow', { sessionId: 'bounded-session-overflow' }), f.dir), '');
});

test('one toolCallId can progress accepted to failed to succeeded; terminal wins over late phases', async (t) => {
  const f = await fixture(t);
  assert.match(await handleChildTool(result('one-call', 'accepted'), f.dir), /接受.*不等于/);
  assert.match(await handleChildTool(failure('one-call'), f.dir), /第1次/);
  assert.equal(await handleChildTool(result('one-call', 'failed'), f.dir), '', 'same failed phase across hooks is deduplicated');
  await handleChildTool(result('one-call', 'succeeded'), f.dir);
  assert.equal(await handleChildTool(failure('one-call'), f.dir), '');
  assert.equal(await handleChildTool(result('one-call', 'accepted'), f.dir), '');
  await handleChildTool(result('success-first', 'completed'), f.dir);
  assert.equal(await handleChildTool(failure('success-first'), f.dir), '', 'late failure of a completed call cannot resurrect it');
  assert.match(await handleChildTool(failure('new-call'), f.dir), /第1次/);
});

test('mixed completion envelopes with an active child remain accepted, never replenish budgets', async (t) => {
  const f = await fixture(t);
  await handleChildTool(failure('first'), f.dir);
  assert.match(await handleChildTool(result('mixed', undefined, {
    toolResponse: { status: 'completed', result: { status: 'running', agentId: 'agent-private-one' } },
  }), f.dir), /接受.*不等于/);
  assert.match(await handleChildTool(failure('second'), f.dir), /第2次/);
});

test('losing the child registry fails closed instead of losing cross-tool budget identity', async (t) => {
  const f = await fixture(t);
  await handleChildTool(failure('existing-budget'), f.dir);
  await fs.unlink(path.join(f.dir, 'child', 'controls.json'));
  assert.equal(await childPolicyContext(f.dir), '');
  assert.equal(await handleChildTool(failure('missing-registry'), f.dir), '');
  assert.match(await describeChildStatus(f.dir), /禁用/);
});

test('partial atomic commits leave a fail-closed transaction marker and release their lock', async (t) => {
  const f = await fixture(t);
  const original = fs.rename;
  const mocked = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path.join(f.dir, 'child', 'controls.json')) throw Object.assign(new Error('PRIVATE_ERROR'), { code: 'EIO' });
    return original(from, to);
  });
  assert.equal(await handleChildTool(failure('partial-commit'), f.dir), '');
  mocked.mock.restore();
  await assert.rejects(fs.stat(path.join(f.dir, 'child', '.lock')), { code: 'ENOENT' });
  assert.ok(await fs.stat(path.join(f.dir, 'child', '.transaction.json')));
  assert.equal(await childPolicyContext(f.dir), '');
  assert.equal(await handleChildTool(failure('after-partial'), f.dir), '');
  assert.doesNotMatch(await describeChildStatus(f.dir), /PRIVATE_ERROR/);
});

test('a base above sixty seconds clamps every delay to sixty seconds without performing a long wait', async (t) => {
  const f = await fixture(t, { childRetryDelaySec: 900 });
  assert.match(await childPolicyContext(f.dir), /60\/120\/180\/240\/300\/360\/420\/480\/540\/600秒/);
});

test('held cross-process lock has a bounded wait and fails closed; exceptions release owned locks', async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.dir, 'child', '.lock'), { recursive: true });
  const start = Date.now();
  assert.equal(await handleChildTool(failure('blocked'), f.dir), '');
  assert.ok(Date.now() - start < 2000);
  await fs.rmdir(path.join(f.dir, 'child', '.lock'));
  await controlChild(f.dir, 'on');
  const controls = path.join(f.dir, 'child', 'controls.json');
  await fs.writeFile(controls, '{"PRIVATE_ERROR":');
  assert.equal(await handleChildTool(failure('corrupt-controls'), f.dir), '');
  await assert.rejects(fs.stat(path.join(f.dir, 'child', '.lock')), { code: 'ENOENT' });
  assert.match(await describeChildStatus(f.dir), /禁用|关闭/);
  assert.equal(await childPolicyContext(f.dir), '');
});
