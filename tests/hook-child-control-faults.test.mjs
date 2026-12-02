import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('../hooks/auto-continue.mjs', import.meta.url));

for (const command of ['off', 'pause 30s', 'reset']) {
  test(`shared ${command} survives unavailable child controls and still intercepts the command`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-resume-control-fault-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'child', '.lock'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      sessions: { existing: { count: 2, repeats: 1, updatedAt: Date.now() } },
      enabled: true, pausedUntil: 0, customMessage: '',
    }));
    const started = Date.now();
    const result = spawnSync(process.execPath, [hook], {
      env: { ...process.env, ZCODE_PLUGIN_DATA: dir },
      input: JSON.stringify({ hookEventName: 'UserPromptSubmit', sessionId: 'parent-one', prompt: `/auto-continue ${command}` }),
      encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.continue, false);
    assert.match(output.reason, /child|子任务/i);
    assert.match(output.reason, /不可用|失败/);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.ok(state.terminalRetryResetAt >= started);
    if (command === 'off') assert.equal(state.enabled, false);
    if (command.startsWith('pause')) assert.ok(state.pausedUntil >= started + 30000);
    if (command === 'reset') assert.deepEqual(state.sessions, {});
  });
}

test('new user input still resets independent Stop counters when child controls are unavailable', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-resume-input-control-fault-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'child', '.lock'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    sessions: { 'parent-one': { count: 2, repeats: 1, lastHash: 'old', updatedAt: Date.now() } },
    enabled: true, pausedUntil: 0, customMessage: '',
  }));
  const result = spawnSync(process.execPath, [hook], {
    env: { ...process.env, ZCODE_PLUGIN_DATA: dir }, encoding: 'utf8', timeout: 10000,
    input: JSON.stringify({ hookEventName: 'UserPromptSubmit', sessionId: 'parent-one', prompt: 'A new task' }),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '');
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(state.sessions['parent-one'].count, 0);
  assert.equal(state.sessions['parent-one'].repeats, 0);
  assert.match(fs.readFileSync(path.join(dir, 'auto-continue.log'), 'utf8'), /\[child-control\]/);
});

test('child-only control failure is reported without sending the command to the model', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-resume-child-command-fault-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'child', '.lock'), { recursive: true });
  const result = spawnSync(process.execPath, [hook], {
    env: { ...process.env, ZCODE_PLUGIN_DATA: dir }, encoding: 'utf8', timeout: 10000,
    input: JSON.stringify({ hookEventName: 'UserPromptSubmit', sessionId: 'parent-one', prompt: '/auto-continue child off' }),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.continue, false);
  assert.match(output.reason, /未完成|失败|不可用/);
  assert.doesNotMatch(output.reason, /已关闭/);
  const cli = spawnSync(process.execPath, [hook, 'child', 'off'], {
    env: { ...process.env, ZCODE_PLUGIN_DATA: dir }, encoding: 'utf8', timeout: 10000,
  });
  assert.ifError(cli.error);
  assert.equal(cli.status, 1);
  assert.equal(cli.stdout, '');
  assert.match(cli.stderr, /控制命令未完成/);
});
