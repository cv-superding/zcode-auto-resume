import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('../hooks/auto-continue.mjs', import.meta.url));

function fixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-resume-hook-terminal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  write('config.json', {
    cooldownBaseSec: 0, cooldownMaxSec: 0, scanTranscript: false,
    maxRetries: 2, loopGuardRepeats: 99, childRetryEnabled: false, ...overrides,
  });
  const run = (input, args = []) => {
    const result = spawnSync(process.execPath, [hook, ...args], {
      cwd: dir,
      env: { ...process.env, ZCODE_PLUGIN_DATA: dir },
      input: JSON.stringify(input || {}), encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const start = (input, args = []) => {
    const child = spawn(process.execPath, [hook, ...args], {
      cwd: dir, env: { ...process.env, ZCODE_PLUGIN_DATA: dir }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.end(JSON.stringify(input || {}));
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error('hook child timeout')); }, 10000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error(stderr || `hook child exited ${code}`));
        else resolve({ stdout: stdout.trim(), stderr });
      });
    });
    return { child, done };
  };
  const prompt = (text, extra = {}) => run({
    hookEventName: 'UserPromptSubmit', sessionId: 'foreground-session', prompt: text, ...extra,
  });
  const leaseFiles = () => {
    try { return fs.readdirSync(path.join(dir, 'stop-pending')).filter(name => name.endsWith('.json') && !name.endsWith('.epoch.json')); }
    catch { return []; }
  };
  return {
    dir, write, run, start, prompt, leaseFiles,
    command: (text) => JSON.parse(prompt(`/auto-continue ${text}`)).reason,
    state: () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')),
    stop: () => run({
      hookEventName: 'Stop', sessionId: 'foreground-session', responseText: 'Service unavailable',
    }),
  };
}

for (const message of [
  'Upstream response stream was interrupted',
  'Unable to forward upstream stream',
  'Upstream request failed, please try again later',
]) {
  test(`Stop retries surfaced upstream failures: ${message}`, (t) => {
    const f = fixture(t);
    const output = f.run({ hookEventName: 'Stop', sessionId: 'foreground-session', responseText: message });
    assert.notEqual(output, '', 'surfaced upstream failure must request continuation');
    assert.equal(JSON.parse(output).decision, 'block');
    assert.equal(f.state().sessions['foreground-session'].count, 1);
  });
}

for (const message of [
  'Upstream response stream was interrupted',
  'Unable to forward upstream stream',
]) {
  for (const format of ['plain', 'nested', 'blocks']) {
    test(`Stop ignores normal discussion of upstream stream failures (${format}): ${message}`, (t) => {
      const f = fixture(t);
      const prompt = `${message} 是什么意思？`;
      const entry = format === 'plain' ? { role: 'user', content: prompt }
        : { message: { role: 'user', content: format === 'nested' ? prompt : [{ type: 'text', text: prompt }] } };
      f.write('transcript.jsonl', entry);
      const output = f.run({
        hookEventName: 'Stop', sessionId: 'foreground-session',
        transcriptPath: path.join(f.dir, 'transcript.jsonl'),
        responseText: `“${message}”表示上游流转发失败。`,
      });
      assert.equal(output, '', 'explaining a quoted error is not a failed request');
      const saved = fs.existsSync(path.join(f.dir, 'state.json')) ? f.state().sessions['foreground-session'] : undefined;
      assert.equal(saved?.count ?? 0, 0, 'discussion must not consume a retry');
    });
  }

  test(`Stop still retries an upstream stream banner after an ordinary prompt: ${message}`, (t) => {
    const f = fixture(t);
    f.write('transcript.jsonl', { role: 'user', content: 'Inspect the next item.' });
    const output = f.run({
      hookEventName: 'Stop', sessionId: 'foreground-session',
      transcriptPath: path.join(f.dir, 'transcript.jsonl'), responseText: message,
    });
    assert.notEqual(output, '', 'ordinary work followed by a failure must still request continuation');
    assert.equal(JSON.parse(output).decision, 'block');
    assert.equal(f.state().sessions['foreground-session'].count, 1);
  });
}

test('same-session concurrent Stop hooks use one pending retry lease', async (t) => {
  const f = fixture(t, { cooldownBaseSec: 1, cooldownFactor: 1, cooldownMaxSec: 1, maxRetries: 3 });
  const input = { hookEventName: 'Stop', sessionId: 'foreground-session', responseText: 'Service unavailable' };
  const first = f.start(input);
  const deadline = Date.now() + 3000;
  while (f.leaseFiles().length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(f.leaseFiles().length, 1, 'first Stop should hold a lease during cooldown');
  assert.equal(f.run(input), '', 'second Stop must be deduplicated while the lease is live');
  const firstResult = await first.done;
  assert.equal(JSON.parse(firstResult.stdout).decision, 'block');
  assert.equal(f.state().sessions['foreground-session'].count, 1);
  assert.equal(f.leaseFiles().length, 0, 'completed retry releases its lease');
});

for (const cancel of [
  ['new user input', f => f.prompt('Do something else.')],
  ['/auto-continue off', f => f.prompt('/auto-continue off')],
  ['/auto-continue pause', f => f.prompt('/auto-continue pause 2m')],
  ['/auto-continue reset', f => f.prompt('/auto-continue reset')],
]) {
  test(`pending Stop retry is invalidated by ${cancel[0]}`, async (t) => {
    const f = fixture(t, { cooldownBaseSec: 1, cooldownFactor: 1, cooldownMaxSec: 1, maxRetries: 3 });
    const first = f.start({ hookEventName: 'Stop', sessionId: 'foreground-session', responseText: 'Service unavailable' });
    const deadline = Date.now() + 3000;
    while (f.leaseFiles().length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(f.leaseFiles().length, 1, 'Stop should hold a lease before cancellation');
    cancel[1](f);
    const firstResult = await first.done;
    assert.equal(firstResult.stdout, '', 'invalidated Stop must not emit a continuation');
    assert.equal(f.leaseFiles().length, 0, 'cancellation removes the lease');
  });
}

test('default identical-error guard does not undercut the configured retry budget', (t) => {
  const f = fixture(t, { cooldownBaseSec: 0, cooldownMaxSec: 0, maxRetries: 4, loopGuardRepeats: undefined });
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const output = f.run({ hookEventName: 'Stop', sessionId: 'foreground-session', responseText: 'Service unavailable' });
    assert.notEqual(output, '', `identical error attempt ${attempt} should continue within maxRetries`);
    assert.equal(JSON.parse(output).decision, 'block');
  }
  assert.equal(f.state().sessions['foreground-session'].count, 4);
});

test('explicit identical-error guard can still be stricter than maxRetries', (t) => {
  const f = fixture(t, { cooldownBaseSec: 0, cooldownMaxSec: 0, maxRetries: 6, loopGuardRepeats: 2 });
  assert.notEqual(f.stop(), '');
  assert.notEqual(f.stop(), '');
  assert.equal(f.stop(), '');
  assert.equal(f.state().sessions['foreground-session'].count, 2);
});

test('status exposes ten escalating terminal waits without age expiry, separately from Stop counts', (t) => {
  const f = fixture(t);
  assert.equal(JSON.parse(f.stop()).decision, 'block');
  const status = f.command('status');
  for (const setting of [
    'terminalRetryEnabled=true', 'terminalRetryDelaySec=5',
    'terminalRetryMaxAttempts=10', 'terminalRetryMaxAgeSec=0',
  ]) assert.ok(status.includes(setting), setting);
  assert.match(status, /Terminal retry 策略: 最多 10 次 \/ 等待 5\/10\/15\/20\/25\/30\/35\/40\/45\/50s \/ 链龄不限（0） \/ 成功即结束/);
  assert.match(status, /仍受取消与安全守卫限制/);
  assert.match(status, /Stop.*1/);
  assert.match(status, /Terminal retry.*0 条/);
  assert.match(status, /不代表已安装/);
});

test('status reports configured terminal settings rather than hard-coded defaults', (t) => {
  const f = fixture(t, {
    terminalRetryEnabled: false, terminalRetryDelaySec: 7,
    terminalRetryMaxAttempts: 3, terminalRetryMaxAgeSec: 90,
  });
  const status = f.run(null, ['status']);
  for (const setting of [
    'terminalRetryEnabled=false', 'terminalRetryDelaySec=7',
    'terminalRetryMaxAttempts=3', 'terminalRetryMaxAgeSec=90',
  ]) assert.ok(status.includes(setting), setting);
  assert.match(status, /Terminal retry 策略: 最多 3 次 \/ 等待 7\/14\/21s \/ 链龄上限 90s \/ 成功即结束/);
  assert.doesNotMatch(status, /5\/10\/15\/20\/25s|链龄不限/);
});

for (const [delay, attempts, waits] of [
  [0, 3, '5/10/15s'],
  [999, 2, '60/120s'],
  [2.5, 2, '2.5/5s'],
  [9, 1, '9s'],
]) {
  test(`status derives ${attempts} waits from a ${delay}-second terminal base step`, (t) => {
    const f = fixture(t, { terminalRetryDelaySec: delay, terminalRetryMaxAttempts: attempts });
    const status = f.command('status');
    assert.ok(status.includes(`Terminal retry 策略: 最多 ${attempts} 次 / 等待 ${waits} / 链龄不限（0）`));
    assert.match(status, /成功即结束/);
  });
}

test('terminal defaults do not change Stop classification or its separate retry budget', (t) => {
  const f = fixture(t);
  for (const responseText of [
    'Unknown provider failure', '401 Unauthorized',
    'Insufficient quota', 'Model not found',
  ]) {
    assert.equal(f.run({
      hookEventName: 'Stop', sessionId: 'foreground-session', responseText,
    }), '', responseText);
  }
  for (let count = 1; count <= 2; count += 1) {
    assert.equal(JSON.parse(f.stop()).decision, 'block');
    assert.equal(f.state().sessions['foreground-session'].count, count);
  }
  assert.equal(f.stop(), '', 'terminal attempt defaults must not replace the Stop budget');
});

test('status reads only valid fresh terminal-status JSON files and includes runtime evidence', (t) => {
  const f = fixture(t);
  const statusDir = path.join(f.dir, 'terminal-status');
  fs.mkdirSync(statusDir);
  const now = Date.now();
  const record = {
    sessionId: 'native-session', pid: 4321, updatedAt: now,
    attempts: 3, startedAt: now - 15000, failedTurnId: 'failed-turn-42',
    pendingAt: now + 5000, active: true, reason: 'transient-unavailable',
  };
  const recordFile = (name, value) => fs.writeFileSync(path.join(statusDir, name), JSON.stringify(value));
  recordFile('native-session.json', record);
  recordFile('completed-session.json', { ...record, sessionId: 'completed-session', active: false, attempts: 5, failedTurnId: null, pendingAt: null, reason: 'max-attempts' });
  recordFile('stale.json', { ...record, sessionId: 'stale-session', updatedAt: now - 3600001 });
  recordFile('future.json', { ...record, sessionId: 'future-session', updatedAt: now + 3600000 });
  recordFile('missing-time.json', { sessionId: 'missing-time' });
  recordFile('invalid-record.json', { ...record, sessionId: 'invalid-record', attempts: 'three' });
  recordFile('not-json.txt', { ...record, sessionId: 'wrong-extension' });
  fs.writeFileSync(path.join(statusDir, 'broken.json'), '{');
  fs.mkdirSync(path.join(statusDir, 'directory.json'));
  const status = f.command('status');
  assert.match(status, /Terminal retry.*2 条/);
  for (const evidence of [
    'native-session', 'pid=4321', 'attempts=3', 'active=true',
    `updatedAt=${record.updatedAt}`, `startedAt=${record.startedAt}`,
    `pendingAt=${record.pendingAt}`, 'failedTurnId=failed-turn-42',
    'reason=transient-unavailable', 'completed-session', 'active=false', 'reason=max-attempts',
    'failedTurnId=null', 'pendingAt=null',
  ]) assert.ok(status.includes(evidence), evidence);
  assert.doesNotMatch(status, /stale-session|future-session|missing-time|wrong-extension/);
  assert.match(status, /不代表已安装/);
});

test('off and timed pause share persisted controls with terminal runtime and block Stop continuation', (t) => {
  const f = fixture(t);
  const beforeOff = Date.now();
  f.command('off');
  assert.equal(f.state().enabled, false);
  const offResetAt = f.state().terminalRetryResetAt;
  assert.ok(offResetAt >= beforeOff);
  assert.equal(f.stop(), '');
  f.command('on');
  assert.equal(f.state().enabled, true);
  assert.equal(f.state().pausedUntil, 0);
  assert.equal(f.state().terminalRetryResetAt, offResetAt);
  const beforePause = Date.now();
  f.command('pause 30s');
  assert.equal(f.state().enabled, true);
  assert.ok(f.state().terminalRetryResetAt > offResetAt);
  assert.ok(f.state().pausedUntil >= beforePause + 30000);
  assert.equal(f.stop(), '');
  f.command('resume');
  assert.equal(f.state().pausedUntil, 0);
  assert.equal(JSON.parse(f.stop()).decision, 'block');
});

test('direct and CLI reset clear Stop counters and advance the terminal cancellation timestamp monotonically', (t) => {
  const f = fixture(t);
  const previous = Date.now() + 60000;
  f.write('state.json', {
    sessions: { 'foreground-session': { count: 2, repeats: 2, updatedAt: Date.now() } },
    enabled: false, pausedUntil: 0, customMessage: 'keep this message', terminalRetryResetAt: previous,
  });
  const reply = f.command('reset');
  assert.match(reply, /清零/);
  const first = f.state();
  assert.deepEqual(first.sessions, {});
  assert.equal(first.terminalRetryResetAt, previous + 1);
  assert.equal(first.enabled, false);
  assert.equal(first.customMessage, 'keep this message');
  f.run(null, ['reset']);
  const second = f.state();
  assert.deepEqual(second.sessions, {});
  assert.equal(second.terminalRetryResetAt, previous + 2);
});

for (const [label, text, fields] of [
  ['prompt prefix', '[zcode-auto-resume:terminal] Continue from the interrupted work.', {}],
  ['inputSource', 'Continue from the interrupted work.', { inputSource: 'auto-resume-terminal' }],
  ['input_source alias', 'Continue from the interrupted work.', { input_source: 'auto-resume-terminal' }],
]) {
  test(`synthetic ${label} preserves the Stop retry budget; real input resets it`, (t) => {
    const f = fixture(t);
    for (const expectedCount of [1, 2]) {
      assert.equal(JSON.parse(f.stop()).decision, 'block');
      const before = f.state();
      assert.equal(f.prompt(text, fields), '');
      assert.deepEqual(f.state(), before);
      assert.equal(f.state().sessions['foreground-session'].count, expectedCount);
    }
    assert.equal(f.stop(), '', 'synthetic input must not replenish an exhausted budget');
    assert.equal(f.prompt('Please continue with my new instructions.'), '');
    assert.equal(f.state().sessions['foreground-session'].count, 0);
    assert.equal(f.state().sessions['foreground-session'].repeats, 0);
    assert.equal(JSON.parse(f.stop()).decision, 'block');
  });
}
