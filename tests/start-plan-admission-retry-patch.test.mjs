import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DELAYS, inspectAdmissionRetry, patchAdmissionRetry, revertAdmissionRetry,
} from '../scripts/patch-start-plan-admission-retry.mjs';

const patcher = fileURLToPath(new URL('../scripts/patch-start-plan-admission-retry.mjs', import.meta.url));
const BUSY = 'Start Plan is busy and automatic model stream recovery reached the maximum retry count.';

// 0.18.3 的脱敏最小形状：主回合准入延迟表，加上取延迟、记次数两个函数，不含真实 bundle。
function fixture({ delays = '1e3,2e3', table = 'jai', message = BUSY, extra = '' } = {}) {
  return `
if(typeof process!=="undefined"&&process.argv.includes("--version"))console.log("0.18.3");
const Fai=new Set(["3008","3009","3010"]),Lai=10,rgc=new Set(["account:bigmodel-start-plan","account:zai-start-plan"]),${table}=[${delays}],ogc="${message}";
function m9e(e){return /3008/.test(String(e.code))}
function zai(e){return e.streamRecoveryRetryCount+=1,{retryNumber:e.streamRecoveryRetryCount,maxRetries:${table}.length}}
function $ai(e){if(!(e.turnNumber<=0)&&rgc.has(e.providerId)&&m9e(e.error))return ${table}[e.state.streamRecoveryRetryCount]}
globalThis.admission={delay:$ai,begin:zai};
${extra}
`;
}

function admission(source) {
  const context = vm.createContext({ process: { argv: [] }, Set, console });
  vm.runInContext(source, context);
  return vm.runInContext('admission', context);
}

// 按客户端的真实控制流取延迟：取到就记一次重试，取不到即耗尽。
function schedule(api, turnNumber = 1) {
  const state = { streamRecoveryRetryCount: 0 };
  const waits = [];
  let maxRetries;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const delay = api.delay({ turnNumber, providerId: 'account:zai-start-plan', state, error: { code: '3008' } });
    if (delay === undefined) break;
    waits.push(delay);
    maxRetries = api.begin(state).maxRetries;
  }
  return { waits, maxRetries };
}

function withClient(t, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-resume-admission-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'zcode.cjs');
  fs.writeFileSync(file, source);
  const run = (...args) => {
    const result = spawnSync(process.execPath, [patcher, ...args], {
      encoding: 'utf8', timeout: 20000, env: { ...process.env, ZCODE_CJS_PATH: file },
    });
    return { code: result.status, out: result.stdout, err: result.stderr };
  };
  return { dir, file, run };
}

test('the native table allows two admission retries one and two seconds apart', () => {
  const status = inspectAdmissionRetry(fixture());
  assert.deepEqual({ state: status.state, table: status.table, delays: status.delays, retries: status.retries },
    { state: 'original', table: 'jai', delays: [1000, 2000], retries: 2 });
  assert.deepEqual(schedule(admission(fixture())), { waits: [1000, 2000], maxRetries: 2 });
});

test('patch widens only the delay list to five waits and the retry budget follows', () => {
  const source = fixture();
  const { text: patched, changes } = patchAdmissionRetry(source);
  assert.equal(changes, 1);
  assert.equal(patched.split('[5e3,1e4,15e3,2e4,25e3]').length, 2, 'the target literal appears exactly once');
  assert.equal(patched.replace('[5e3,1e4,15e3,2e4,25e3]', '[1e3,2e3]'), source, 'nothing but the delay list changed');
  assert.doesNotThrow(() => new vm.Script(patched), 'patched bundle must still compile');
  const status = inspectAdmissionRetry(patched);
  assert.deepEqual({ state: status.state, delays: status.delays, retries: status.retries },
    { state: 'patched', delays: DELAYS, retries: 5 });
  assert.deepEqual(schedule(admission(patched)), { waits: [5000, 10000, 15000, 20000, 25000], maxRetries: 5 });
});

test('patch is idempotent and revert restores the exact original text', () => {
  const source = fixture({ table: 'zz9' });
  const { text: patched } = patchAdmissionRetry(source);
  assert.deepEqual(patchAdmissionRetry(patched), { text: patched, changes: 0, status: inspectAdmissionRetry(patched) });
  assert.deepEqual(revertAdmissionRetry(patched), { text: source, changes: 1, status: inspectAdmissionRetry(source) });
  assert.deepEqual(revertAdmissionRetry(source), { text: source, changes: 0, status: inspectAdmissionRetry(source) });
});

test('a missing, duplicated or misused table anchor is refused', () => {
  assert.throws(() => inspectAdmissionRetry(fixture({ message: 'some other message' })), /匹配数量异常（0 处）；未做修改/);
  const duplicated = fixture({ extra: `const other=[1e3,2e3],note="${BUSY}";` });
  assert.throws(() => inspectAdmissionRetry(duplicated), /匹配数量异常（2 处）；未做修改/);
  const misused = fixture().replace('return jai[e.state.streamRecoveryRetryCount]', 'return void 0');
  assert.throws(() => inspectAdmissionRetry(misused), /不是主回合.*未做修改/);
});

test('a table this patch does not know is reported as foreign and never rewritten', () => {
  const source = fixture({ delays: '3e3,6e3' });
  assert.equal(inspectAdmissionRetry(source).state, 'foreign');
  assert.throws(() => patchAdmissionRetry(source), /不是已知的原始值.*未做修改/);
  assert.throws(() => revertAdmissionRetry(source), /不是本补丁的状态.*未做修改/);
});

test('the native guard that skips admission retries for turn 0 is left alone', () => {
  const native = schedule(admission(fixture()), 0);
  const patched = schedule(admission(patchAdmissionRetry(fixture()).text), 0);
  assert.deepEqual(native, { waits: [], maxRetries: undefined });
  assert.deepEqual(patched, native);
});

test('apply changes one table with a verified backup and revert restores the exact bytes', (t) => {
  const source = fixture();
  const client = withClient(t, source);
  const before = JSON.parse(client.run('status', '--json').out);
  assert.deepEqual([before.version, before.state, before.retries, before.delays], ['0.18.3', 'original', 2, [1000, 2000]]);
  const applied = client.run('apply');
  assert.equal(applied.code, 0, applied.err);
  assert.equal(fs.readFileSync(client.file, 'utf8'), patchAdmissionRetry(source).text);
  const backup = fs.readdirSync(client.dir).find((name) => name.endsWith('.bak'));
  assert.ok(backup, 'backup is written next to the client');
  assert.equal(fs.readFileSync(path.join(client.dir, backup), 'utf8'), source);
  const after = JSON.parse(client.run('status', '--json').out);
  assert.deepEqual([after.state, after.retries, after.delays], ['patched', 5, [5000, 10000, 15000, 20000, 25000]]);
  assert.equal(client.run('apply').code, 0, 'applying twice is harmless');
  assert.equal(fs.readFileSync(client.file, 'utf8'), patchAdmissionRetry(source).text);
  const reverted = client.run('revert');
  assert.equal(reverted.code, 0, reverted.err);
  assert.equal(fs.readFileSync(client.file, 'utf8'), source);
});

test('apply refuses a foreign table and leaves the file, backup and manifest untouched', (t) => {
  const source = fixture({ delays: '3e3,6e3' });
  const client = withClient(t, source);
  const result = client.run('apply');
  assert.equal(result.code, 1);
  assert.match(result.err, /未做修改/);
  assert.equal(fs.readFileSync(client.file, 'utf8'), source);
  assert.deepEqual(fs.readdirSync(client.dir).filter((name) => /\.bak$|\.json$|\.lock$/.test(name)), []);
});

test('revert refuses once the client changed after apply', (t) => {
  const client = withClient(t, fixture());
  assert.equal(client.run('apply').code, 0);
  fs.appendFileSync(client.file, '\n// replaced by an upgrade\n');
  const result = client.run('revert');
  assert.equal(result.code, 1);
  assert.match(result.err, /拒绝用过期备份还原/);
  assert.ok(fs.readFileSync(client.file, 'utf8').endsWith('// replaced by an upgrade\n'));
  assert.equal(fs.existsSync(`${client.file}.auto-resume.lock`), false, 'the lock is released on failure');
});
