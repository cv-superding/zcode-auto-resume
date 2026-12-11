import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('../hooks/auto-continue.mjs', import.meta.url));
const registration = JSON.parse(fs.readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8'));

function fixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-resume-hook-child-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = {
    cooldownBaseSec: 0, cooldownMaxSec: 0, scanTranscript: false,
    maxRetries: 2, loopGuardRepeats: 99, childRetryDelaySec: 0.1, ...overrides,
  };
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  write('config.json', config);
  const options = {
    cwd: dir, env: { ...process.env, ZCODE_PLUGIN_DATA: dir }, encoding: 'utf8', timeout: 10000,
  };
  const run = (input, args = []) => {
    const result = spawnSync(process.execPath, [hook, ...args], {
      ...options, input: JSON.stringify(input),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const start = (input) => {
    const child = spawn(process.execPath, [hook], options);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.end(JSON.stringify(input));
    const done = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => {
        try { assert.equal(code, 0, stderr); resolve(stdout.trim()); }
        catch (error) { reject(error); }
      });
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    return { done };
  };
  const command = (text) => JSON.parse(run({
    hookEventName: 'UserPromptSubmit', sessionId: 'parent-one', prompt: `/auto-continue ${text}`,
  })).reason;
  return { dir, config, write, run, start, command };
}

function context(output, event) {
  const parsed = JSON.parse(output);
  assert.deepEqual(Object.keys(parsed), ['hookSpecificOutput']);
  assert.deepEqual(Object.keys(parsed.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName']);
  assert.equal(parsed.hookSpecificOutput.hookEventName, event);
  assert.equal(typeof parsed.hookSpecificOutput.additionalContext, 'string');
  return parsed.hookSpecificOutput.additionalContext;
}

function failure(id = 'call-failure-1', extra = {}) {
  return {
    hookEventName: 'PostToolUseFailure', sessionId: 'parent-one',
    toolName: 'SendMessage', toolCallId: id,
    toolInput: { to: 'agent-child-one', message: 'private request not for persistence' },
    error: { message: 'Unknown provider failure PRIVATE_ERROR' }, ...extra,
  };
}

function result(id, status) {
  return {
    hookEventName: 'PostToolUse', sessionId: 'parent-one', toolName: 'SendMessage', toolCallId: id,
    toolInput: { to: 'agent-child-one', message: 'Continue' },
    toolResponse: { status, agentId: 'agent-child-one' },
  };
}

test('child hooks register only supported events with bounded-tool matchers and sufficient waits', () => {
  const events = Object.keys(registration.hooks).sort();
  assert.deepEqual(events, ['PostToolUse', 'PostToolUseFailure', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  for (const event of ['PostToolUse', 'PostToolUseFailure']) {
    const entries = registration.hooks[event];
    assert.ok(entries.length > 0);
    for (const entry of entries) {
      const matcher = new RegExp(entry.matcher);
      for (const name of ['Agent', 'Task', 'SendMessage', 'functions.Agent', 'functions.SendMessage']) {
        assert.ok(matcher.test(name), name);
      }
      for (const name of ['Bash', 'Edit', 'NotAgent', 'AgentExtra']) assert.equal(matcher.test(name), false, name);
      for (const process of entry.hooks) {
        assert.equal(process.type, 'process');
        assert.equal(process.command, 'node');
        assert.ok(process.timeoutMs >= 310000);
      }
    }
  }
});

for (const event of ['SessionStart', 'UserPromptSubmit']) {
  test(`${event} injects the model-mediated policy using exact additionalContext schema`, (t) => {
    const f = fixture(t, { childRetryDelaySec: 5 });
    const text = context(f.run({ hookEventName: event, sessionId: 'parent-one', prompt: 'Continue work' }), event);
    assert.match(text, /\[zcode-auto-resume:child\]/);
    assert.match(text, /5\/10\/15\/20\/25/);
    assert.match(text, /不含初次/);
    assert.match(text, /已接受不等于|接受不等于/);
    assert.match(text, /父代理|提示协议/);
  });
}

test('child CLI commands work without a model and report independent controls', (t) => {
  const f = fixture(t, { childRetryDelaySec: 5 });
  const status = f.command('child-status');
  assert.match(status, /5\/10\/15\/20\/25/);
  assert.match(status, /原生|提示协议/);
  assert.doesNotMatch(status, /未知子命令/);
  assert.doesNotMatch(f.run({}, ['child', 'off']), /未知子命令/);
  assert.equal(f.run({ hookEventName: 'SessionStart', sessionId: 'parent-one' }), '');
  f.command('child on');
  assert.ok(f.run({ hookEventName: 'SessionStart', sessionId: 'parent-one' }));
  assert.doesNotMatch(f.command('child-reset'), /未知子命令/);
});

test('surfaced failures wait once, preserve identity, and emit an instruction rather than claim resubmission', (t) => {
  const f = fixture(t);
  const started = Date.now();
  const text = context(f.run(failure()), 'PostToolUseFailure');
  assert.ok(Date.now() - started >= 90);
  assert.match(text, /agent-child-one/);
  assert.match(text, /第\s*1\s*次/);
  assert.match(text, /已等待|已完成.*等待/);
  assert.match(text, /父代理|父模型/);
  assert.equal(f.run(failure()), '', 'duplicate must not emit a second instruction');
});

test('native launch and delivery payloads preserve one retry chain through hook subprocesses', (t) => {
  const f = fixture(t, { childRetryMaxAttempts: 2 });
  const input = { description: 'Inspect', prompt: 'PRIVATE_NATIVE_PROMPT', subagent_type: 'general-purpose' };
  assert.match(context(f.run(failure('native-launch-fail', { toolName: 'Agent', toolInput: input })), 'PostToolUseFailure'), /第\s*1\s*次/);
  const launch = {
    hookEventName: 'PostToolUse', sessionId: 'parent-one', toolName: 'Agent', toolCallId: 'native-launch-ok', toolInput: input,
    toolResponse: { status: 'async_launched', isAsync: true, agentId: 'agent-child-one', agentType: 'general-purpose',
      description: input.description, prompt: input.prompt, childSessionId: 'native-child-session',
      backgroundTaskId: 'native-background', outputFile: 'PRIVATE_OUTPUT_FILE', canReadOutputFile: false },
  };
  assert.match(context(f.run(launch), 'PostToolUse'), /接受.*不等于.*成功/);
  const delivered = { ...result('native-delivered', 'success'),
    toolResponse: { status: 'success', messageId: 'native-message', agentId: 'agent-child-one', delivery: 'resumed_background' } };
  assert.match(context(f.run(delivered), 'PostToolUse'), /接受.*不等于.*成功/);
  assert.match(context(f.run(failure('native-message-fail')), 'PostToolUseFailure'), /第\s*2\s*次/);
  assert.match(f.command('child-status'), /可见链数[：:]1/);
  context(f.run({ hookEventName: 'UserPromptSubmit', sessionId: 'parent-one', prompt: 'New work' }), 'UserPromptSubmit');
  assert.equal(f.run(failure('native-launch-ok', { toolName: 'Agent', toolInput: input })), '');
  assert.equal(f.run(failure('native-delivered')), '', 'cancelled native delivery cannot revive after new input');
});

test('accepted operations do not replenish a budget; completed operations end the chain', (t) => {
  const f = fixture(t, { childRetryMaxAttempts: 2 });
  assert.match(context(f.run(failure('fail-one')), 'PostToolUseFailure'), /第\s*1\s*次/);
  const accepted = context(f.run(result('accepted-one', 'accepted')), 'PostToolUse');
  assert.match(accepted, /不等于|非.*成功/);
  assert.match(context(f.run(failure('fail-two')), 'PostToolUseFailure'), /第\s*2\s*次/);
  const exhausted = f.run(failure('fail-three'));
  assert.match(context(exhausted, 'PostToolUseFailure'), /耗尽|上限/);
  f.run(result('complete-one', 'completed'));
  assert.match(context(f.run(failure('fail-four')), 'PostToolUseFailure'), /第\s*1\s*次/);
});

for (const veto of [
  { isInterrupt: true },
  { error: { message: 'User denied tool permission', type: 'PermissionDenied' } },
]) {
  test(`interrupt or explicit permission veto emits no retry (${JSON.stringify(veto)})`, (t) => {
    const f = fixture(t);
    assert.equal(f.run(failure('veto-one', veto)), '');
    assert.equal(f.run(failure('veto-two')), '', 'cancelled chain remains cancelled');
  });
}

for (const name of ['config.json', 'state.json']) {
  for (const root of [null, [], 'bad']) {
    test(`malformed ${name} root fails closed (${JSON.stringify(root)})`, (t) => {
      const f = fixture(t);
      f.write(name, root);
      assert.equal(f.run({ hookEventName: 'SessionStart', sessionId: 'parent-one' }), '');
      assert.equal(f.run(failure()), '');
    });
  }
}

test('camel and snake payload names use the same supported hook contract', (t) => {
  const f = fixture(t);
  const text = context(f.run({
    hook_event_name: 'PostToolUseFailure', session_id: 'parent-one',
    tool_name: 'functions.SendMessage', tool_call_id: 'snake-call',
    tool_input: { to: 'agent-child-one', message: 'Continue' },
    error: { message: 'Provider unavailable' },
  }), 'PostToolUseFailure');
  assert.match(text, /第\s*1\s*次/);
});

test('debug tool events never dump child prompts, tool inputs or raw errors', (t) => {
  const f = fixture(t, { debug: true });
  context(f.run(failure('private-tool-event')), 'PostToolUseFailure');
  assert.equal(fs.existsSync(path.join(f.dir, 'last-input.json')), false);
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(target) : [target];
  });
  for (const file of walk(f.dir)) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private request not for persistence|PRIVATE_ERROR/);
  }
});

test('ordinary unrelated tool failures never create retry context', (t) => {
  const f = fixture(t);
  assert.equal(f.run(failure('unrelated', { toolName: 'Bash' })), '');
});

async function waitForPending(f, count = 1) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const status = f.run({}, ['child-status']);
    if (status.includes('pending=true') && (count === 1 || status.includes(`排程=${count}`))) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail('never observed a real pending child wait');
}

for (const command of ['off', 'pause 30s', 'reset', 'child off', 'child-reset']) {
  test(`${command} cancels a pending child wait`, async (t) => {
    const f = fixture(t, { childRetryDelaySec: 1.5 });
    const pending = f.start(failure('pending-one'));
    await waitForPending(f);
    f.command(command);
    assert.equal(await pending.done, '');
  });
}

test('new user input cancels only that parent session and does not touch Stop independence', async (t) => {
  const f = fixture(t, { childRetryDelaySec: 1.5 });
  const pending = f.start(failure('pending-input'));
  const other = f.start(failure('pending-other', { sessionId: 'parent-two' }));
  await waitForPending(f, 2);
  context(f.run({
    hookEventName: 'UserPromptSubmit', sessionId: 'parent-one', prompt: 'Change the requested work',
  }), 'UserPromptSubmit');
  assert.equal(await pending.done, '');
  assert.match(context(await other.done, 'PostToolUseFailure'), /第\s*1\s*次/);
  const stop = f.run({ hookEventName: 'Stop', sessionId: 'parent-one', responseText: 'Service unavailable' });
  assert.equal(JSON.parse(stop).decision, 'block');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8')).sessions['parent-one'].count, 1);
});

test('a visible completion cancels an older pending instruction before it can be emitted', async (t) => {
  const f = fixture(t, { childRetryDelaySec: 1.5 });
  const pending = f.start(failure('pending-complete'));
  await waitForPending(f);
  f.run(result('complete-during-wait', 'completed'));
  assert.equal(await pending.done, '');
  f.write('config.json', { ...f.config, childRetryDelaySec: 0.1 });
  assert.match(context(f.run(failure('after-completion')), 'PostToolUseFailure'), /第\s*1\s*次/);
});

test('concurrent delivery of the same event emits exactly one retry instruction', async (t) => {
  const f = fixture(t, { childRetryDelaySec: 0.5 });
  const first = f.start(failure('same-concurrent-event'));
  const second = f.start(failure('same-concurrent-event'));
  await waitForPending(f);
  const outputs = await Promise.all([first.done, second.done]);
  assert.equal(outputs.filter(Boolean).length, 1);
  assert.match(context(outputs.find(Boolean), 'PostToolUseFailure'), /第\s*1\s*次/);
});

for (const action of ['new-input', 'off', 'pause 30s', 'reset', 'child off', 'child-reset']) {
  test(`${action} invalidates late failure of an already accepted call without blocking fresh work`, (t) => {
    const f = fixture(t);
    context(f.run(result('old-accepted-call', 'accepted')), 'PostToolUse');
    if (action === 'new-input') {
      context(f.run({ hookEventName: 'UserPromptSubmit', sessionId: 'parent-one', prompt: 'Different work' }), 'UserPromptSubmit');
    } else {
      f.command(action);
      if (action === 'off' || action.startsWith('pause')) f.command('resume');
      if (action === 'child off') f.command('child on');
    }
    assert.equal(f.run(failure('old-accepted-call')), '', 'late old work must not enter the new generation');
    assert.match(context(f.run(failure('fresh-after-control')), 'PostToolUseFailure'), /第\s*1\s*次/);
  });
}

test('identical launch arguments do not let a different agent completion cancel the original wait', async (t) => {
  const f = fixture(t, { childRetryDelaySec: 1.5 });
  const launch = {
    hookEventName: 'PostToolUse', sessionId: 'parent-one', toolName: 'Agent',
    toolInput: { description: 'Same description', prompt: 'Same target', subagent_type: 'general-purpose' },
  };
  f.run({ ...launch, toolCallId: 'launch-a', toolResponse: { status: 'accepted', agentId: 'agent-child-one' } });
  f.run({ ...launch, toolCallId: 'launch-b', toolResponse: { status: 'accepted', agentId: 'agent-child-two' } });
  const pending = f.start(failure('original-agent-wait'));
  await waitForPending(f);
  f.run({ ...result('other-agent-success', 'completed'), toolInput: { to: 'agent-child-two', message: 'Inspect' },
    toolResponse: { status: 'completed', agentId: 'agent-child-two' } });
  assert.match(context(await pending.done, 'PostToolUseFailure'), /agent-child-one/);
  f.write('config.json', { ...f.config, childRetryDelaySec: 0.1 });
  assert.match(context(f.run(failure('original-agent-next')), 'PostToolUseFailure'), /第\s*2\s*次/);
});

test('ten surfaced retry instructions exhaust without an eleventh and keep the exact linear waits', (t) => {
  const f = fixture(t);
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const started = Date.now();
    const text = context(f.run(failure(`linear-${attempt}`)), 'PostToolUseFailure');
    assert.match(text, new RegExp(`第\\s*${attempt}\\s*次`));
    assert.equal(Number(text.match(/已等待\s*([\d.]+)\s*秒/)?.[1]), attempt / 10);
    assert.ok(Date.now() - started >= attempt * 100 - 15);
  }
  assert.match(context(f.run(failure('linear-eleven')), 'PostToolUseFailure'), /耗尽|上限/);
});
