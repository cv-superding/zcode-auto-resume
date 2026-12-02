import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import vm from 'node:vm';

// No client, account or network is used. Every process gets isolated plugin data.
const root = fileURLToPath(new URL('../', import.meta.url));
const engine = path.join(root, 'hooks', 'auto-continue.mjs');
const scratch = fs.mkdtempSync(path.join(process.env.ZCODE_TEST_TMPDIR || os.tmpdir(), 'zcode-auto-resume-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
let fixtureCount = 0;
function fixture(config = {}) {
  const data = path.join(scratch, String(++fixtureCount));
  fs.mkdirSync(data);
  writeConfig(data, config);
  return data;
}
function writeConfig(data, config) {
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ cooldownBaseSec: 0, ...config }));
}
function run(data, input = {}, args = []) {
  const result = spawnSync(process.execPath, [engine, ...args], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, ZCODE_PLUGIN_DATA: data },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result;
}
function stop(text, extra = {}) {
  return { hook_event_name: 'Stop', session_id: 'offline', last_assistant_message: text, ...extra };
}
function prompt(data, text) {
  return run(data, { hookEventName: 'UserPromptSubmit', sessionId: 'offline', prompt: text });
}
function status(data) { return run(data, {}, ['status']).stdout; }
function transcript(data, entries) {
  const file = path.join(data, 'transcript.jsonl');
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n'));
  return file;
}
function assertContinue(result) {
  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output).sort(), ['decision', 'reason']);
  assert.equal(output.decision, 'block');
  assert.equal(typeof output.reason, 'string');
  assert.doesNotMatch(result.stderr, /\[error\]/);
  return output.reason;
}

test('complete documented configuration example matches every source default', () => {
  const source = fs.readFileSync(engine, 'utf8');
  const declaration = 'const DEFAULT_CONFIG = ';
  const start = source.indexOf(declaration) + declaration.length;
  const end = source.indexOf('\n};', start) + 2;
  const defaults = JSON.parse(JSON.stringify(vm.runInNewContext(`(${source.slice(start, end)})`)));
  const example = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'config.example.json'), 'utf8'));
  assert.equal(Object.keys(defaults).length, 27);
  assert.deepEqual(example, defaults);
});

test('offline installation layout: matching manifests, command and process hook targets', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.zcode-plugin', 'plugin.json')));
  const market = JSON.parse(fs.readFileSync(path.join(root, 'marketplace.json')));
  assert.equal(market.plugins[0].name, manifest.name);
  assert.equal(market.plugins[0].version, manifest.version);
  assert.equal(market.plugins[0].source.source, 'directory');
  assert.equal(path.resolve(root, market.plugins[0].source.path), path.resolve(root));
  const command = fs.readFileSync(path.join(root, manifest.commands, 'auto-continue.md'), 'utf8');
  assert.match(command, /AUTOCONTINUE_DIRECT: \$ARGUMENTS/);
  const hooks = JSON.parse(fs.readFileSync(path.join(root, manifest.hooks, 'hooks.json'))).hooks;
  assert.deepEqual(Object.keys(hooks).sort(), ['PostToolUse', 'PostToolUseFailure', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  for (const matchers of Object.values(hooks)) {
    for (const matcher of matchers) {
      for (const hook of matcher.hooks) {
        assert.equal(hook.type, 'process');
        assert.equal(hook.command, 'node');
        assert.equal(hook.args.length, 1);
        assert.equal(path.resolve(hook.args[0].replace('${ZCODE_PLUGIN_ROOT}', root)), engine);
        assert.ok(hook.timeoutMs > 0);
      }
    }
  }
});

test('offline staged copy loads process hooks from a path with spaces and Unicode', () => {
  const data = fixture();
  const staged = path.join(data, '插件 cache with spaces');
  for (const relative of ['.zcode-plugin/plugin.json', 'marketplace.json', 'commands/auto-continue.md', 'hooks/hooks.json', 'hooks/auto-continue.mjs', 'lib/child-hook.mjs', 'lib/child-retry.mjs', 'lib/restrictions.mjs']) {
    const destination = path.join(staged, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(root, relative), destination);
  }
  const hooks = JSON.parse(fs.readFileSync(path.join(staged, 'hooks', 'hooks.json'))).hooks;
  for (const [event, input] of [
    ['Stop', stop('系统繁忙')],
    ['UserPromptSubmit', { hookEventName: 'UserPromptSubmit', sessionId: 'offline', prompt: '/auto-continue status' }],
  ]) {
    const hook = hooks[event][0].hooks[0];
    const result = spawnSync(process.execPath, hook.args.map((arg) => arg.replace('${ZCODE_PLUGIN_ROOT}', staged)), {
      input: JSON.stringify(input), encoding: 'utf8', timeout: 5000,
      env: { ...process.env, ZCODE_PLUGIN_DATA: data, ZCODE_PLUGIN_ROOT: staged },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    if (event === 'Stop') assertContinue(result);
    else {
      const output = JSON.parse(result.stdout);
      assert.equal(output.continue, false);
      assert.match(output.reason, /auto-continue 状态/);
    }
  }
});

for (const text of [
  'Model request failed. Your request has been blocked due to unusual activity.',
  'Your account has been suspended. Please try again later.',
  'Account is restricted. Please retry.',
  '账号已封禁，请稍后再试。',
  '账户已被限制，请稍后再试。',
  `${'Diagnostic detail. '.repeat(40)}Unusual activity. 系统繁忙，请稍后再试。`,
]) {
  test(`platform restriction wins over permissive custom retry patterns: ${text.slice(0, 65)}`, () => {
    const data = fixture({ permanentPatterns: [], transientPatterns: ['.*'] });
    assert.equal(run(data, stop(text)).stdout, '');
    assert.match(status(data), /最近停止: 平台限制/);
    assert.match(run(data, {}, ['on']).stdout, /不会解除服务限制/);
    assert.equal(run(data, stop('系统繁忙')).stdout, '', 'on must not restart a restricted session');
  });
}

test('long permanent error takes priority over a busy-error suffix', () => {
  const data = fixture();
  assert.equal(run(data, stop(`${'Diagnostic detail. '.repeat(40)}HTTP 403 Forbidden. 系统繁忙`)).stdout, '');
  assert.match(status(data), /不可重试错误/);
});

test('latest transcript restriction overrides a transient or truncated preview', () => {
  for (const preview of ['', '系统繁忙', `${'内容'.repeat(160)}\n\x60\x60\x60js\nconst x = 1;`]) {
    const data = fixture();
    const file = transcript(data, [{ message: { role: 'assistant', content: [
      { type: 'text', text: 'Request blocked due to unusual activity. Please retry.' },
    ] } }]);
    assert.equal(run(data, stop(preview, { transcript_path: file })).stdout, '');
    assert.match(status(data), /平台限制/);
  }
});

test('transcript ignores older restrictions when the latest assistant is transient', () => {
  const data = fixture();
  const file = transcript(data, [
    { role: 'assistant', content: 'Unusual activity.' },
    { role: 'assistant', content: '系统繁忙' },
  ]);
  assertContinue(run(data, stop('', { transcript_path: file })));
});

test('ordinary user input clears old stop feedback but restrictions are checked again', () => {
  const data = fixture();
  const text = 'Request blocked due to unusual activity.';
  run(data, stop(text));
  assert.match(status(data), /最近停止: 平台限制/);
  prompt(data, 'New task');
  assert.doesNotMatch(status(data), /最近停止: 平台限制/);
  assert.equal(run(data, stop(text)).stdout, '');
  assert.match(status(data), /最近停止: 平台限制/);
});

test('both hook field styles retain exact continuation protocol', () => {
  for (const input of [stop('系统繁忙'), { hookEventName: 'Stop', sessionId: 'offline', responseText: '系统繁忙' }]) {
    assertContinue(run(fixture(), input));
  }
});

test('normal response and discussion of errors do not trigger recovery', () => {
  const data = fixture();
  assert.equal(run(data, stop('任务已完成。')).stdout, '');
  assert.equal(run(data, stop(`系统繁忙是临时错误的例子。${'正常回答。'.repeat(120)}任务已完成。`)).stdout, '');
  const file = transcript(data, [{ role: 'user', content: '为什么提示系统繁忙？' }]);
  assert.equal(run(data, stop('系统繁忙是暂时过载。', { transcript_path: file })).stdout, '');
});

test('truncation and empty transcript recovery remain available', () => {
  const data = fixture();
  assert.match(assertContinue(run(data, stop(`${'输出内容。'.repeat(65)}\n\x60\x60\x60js\nconst x = 1;`))), /截断/);
  const file = transcript(data, [{ message: { role: 'assistant', content: [] } }]);
  assert.match(assertContinue(run(data, stop('', { transcript_path: file }))), /为空/);
});

test('malformed stdin fails open without a continuation', () => {
  const result = run(fixture(), '{');
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /不是合法 JSON/);
});

test('status and on report config.enabled=false accurately', () => {
  const data = fixture({ enabled: false });
  assert.match(status(data), /配置已关闭/);
  assert.match(run(data, {}, ['on']).stdout, /config.json 配置已关闭/);
  assert.equal(run(data, stop('系统繁忙')).stdout, '');
});

test('direct controls retain exact prompt protocol and custom message templates', () => {
  const data = fixture();
  const off = JSON.parse(prompt(data, '/auto-continue off').stdout);
  assert.deepEqual(Object.keys(off).sort(), ['continue', 'reason']);
  assert.equal(off.continue, false);
  assert.equal(run(data, stop('系统繁忙')).stdout, '');
  assert.equal(JSON.parse(prompt(data, 'AUTOCONTINUE_DIRECT: on').stdout).continue, false);
  prompt(data, '/auto-continue msg 自定义 {count}/{maxRetries}/{remaining}: {message}');
  assert.equal(assertContinue(run(data, stop('系统繁忙'))), '自定义 1/8/7: 系统繁忙');
  prompt(data, '/auto-continue msg clear');
  assert.match(status(data), /默认消息/);
});

test('retry budget and loop guard remain bounded with visible stop reasons', () => {
  const budget = fixture({ maxRetries: 1 });
  assertContinue(run(budget, stop('系统繁忙')));
  assert.equal(run(budget, stop('系统繁忙')).stdout, '');
  assert.match(status(budget), /已达到重试上限/);
  const loop = fixture({ loopGuardRepeats: 1 });
  assertContinue(run(loop, stop('系统繁忙')));
  assert.equal(run(loop, stop('系统繁忙')).stdout, '');
  assert.match(status(loop), /相同错误反复出现/);
});

test('timed pause suppresses retries until its expiry', () => {
  const data = fixture();
  run(data, {}, ['off', '1m']);
  assert.match(status(data), /已暂停/);
  assert.equal(run(data, stop('系统繁忙')).stdout, '');
  const file = path.join(data, 'state.json');
  const state = JSON.parse(fs.readFileSync(file));
  state.pausedUntil = Date.now() - 1;
  fs.writeFileSync(file, JSON.stringify(state));
  assertContinue(run(data, stop('系统繁忙')));
});

// Wait for the engine's queue signal, not a timing guess. A watchdog kills only
// this test's own child if the engine regresses and never exits.
async function duringCooldown(change) {
  const data = fixture({ cooldownBaseSec: 1 });
  const child = spawn(process.execPath, [engine], {
    env: { ...process.env, ZCODE_PLUGIN_DATA: data }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let changed = false;
  let callbackError;
  let timedOut = false;
  const watchdog = setTimeout(() => { timedOut = true; child.kill(); }, 8000);
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
    if (!changed && stderr.includes('[continue]')) {
      changed = true;
      try { change(data); } catch (error) { callbackError = error; child.kill(); }
    }
  });
  try {
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    child.stdin.end(JSON.stringify(stop('系统繁忙')));
    const code = await closed;
    assert.ifError(callbackError);
    assert.equal(timedOut, false, 'engine exceeded test watchdog');
    assert.equal(code, 0, stderr);
    assert.ok(changed, 'engine did not queue a retry');
    return { data, stdout, stderr };
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}
for (const [name, change] of [
  ['off', (data) => run(data, {}, ['off'])],
  ['off then immediate on', (data) => { run(data, {}, ['off']); run(data, {}, ['on']); }],
  ['pause', (data) => run(data, {}, ['pause', '1m'])],
  ['pause then immediate resume', (data) => { run(data, {}, ['pause', '1m']); run(data, {}, ['resume']); }],
  ['ordinary prompt', (data) => prompt(data, 'New task')],
  ['reset', (data) => run(data, {}, ['reset'])],
  ['config disabled', (data) => writeConfig(data, { enabled: false })],
  ['retry budget lowered', (data) => writeConfig(data, { maxRetries: 0 })],
]) {
  test(`pending continuation is cancelled after ${name}`, async () => {
    const result = await duringCooldown(change);
    assert.equal(result.stdout, '', result.stderr);
    assert.match(result.stderr, /\[cancel\]/);
    if (name === 'off') assert.match(status(result.data), /已关闭/);
  });
}

test('cooldown uses latest custom continuation without overwriting user changes', async () => {
  const result = await duringCooldown((data) => run(data, {}, ['msg', '新的继续指令']));
  assert.equal(assertContinue(result), '新的继续指令');
  assert.match(status(result.data), /新的继续指令/);
});

test('a newer Stop owns the unique retry token and cancels the earlier queue', async () => {
  let latest;
  const earlier = await duringCooldown((data) => {
    writeConfig(data, { continueText: 'latest {count}/{remaining}' });
    latest = run(data, stop('Network error'));
  });
  assert.equal(earlier.stdout, '');
  assert.equal(assertContinue(latest), 'latest 2/6');
});

test('a restriction received during cooldown cancels the pending Stop', async () => {
  const result = await duringCooldown((data) => {
    assert.equal(run(data, stop('Unusual activity. Please retry.')).stdout, '');
  });
  assert.equal(result.stdout, '');
  assert.match(status(result.data), /最近停止: 平台限制/);
});

test('synthetic terminal input cannot clear a Stop restriction', () => {
  const data = fixture();
  run(data, stop('Unusual activity.'));
  run(data, { hookEventName: 'UserPromptSubmit', sessionId: 'offline', prompt: '继续', inputSource: 'auto-resume-terminal' });
  assert.equal(run(data, stop('系统繁忙')).stdout, '');
  assert.match(status(data), /最近停止: 平台限制/);
});
