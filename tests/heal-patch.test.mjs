import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MARKER as ALWAYS_MARKER } from '../scripts/patch-always-retry.mjs';
import { MARKER as EMPTY_MARKER } from '../scripts/patch-empty-response-retry.mjs';

const hook = fileURLToPath(new URL('../hooks/heal-patch.mjs', import.meta.url));

// 一个能同时被两个补丁识别的假 bundle：会自己回答 --version。
function fixture() {
  return [
    'if(process.argv[2]==="--version"){console.log("0.18.4");process.exit(0)}',
    'function UM(e){return e.context||{}}',
    'function Bbt(e,t,n){return t<n}',
    'function awt(e,t,n,o){return e.retryable}',
    'function s2a(e){let t=UM(e.error).providerErrorCode;return e.emittedRetryBoundaryEvent||!Bbt(e.retryBudget,e.attempt,e.maxAttempts)||e.failure.reason===_s.Cancelled?!1:awt(e.failure,e.retryBudget,t,e.unrecognizedCodeStreak)?!0:!1}',
    'function Mle(e,t,n){let o=e.baseDelayMs*e.backoffFactor**Math.max(0,t-1),i=Math.min(o,e.maxDelayMs);return hMa(n,o)?n:i}',
    'function hMa(e,t){return typeof e==="number"&&e>0&&e<t}',
    'var ihi,wEc;',
    'ihi=[1e3,2e3];',
    'function lhi(e){if(!(e.turnNumber<=0)&&wEc.has(e.providerId)&&cVe(e.error))return ihi[e.state.streamRecoveryRetryCount]}',
    'async function carryOn(){}',
  ].join('\n');
}

function heal(file, extraEnv = {}) {
  const env = { ...process.env, ZCODE_CJS_PATH: file, ...extraEnv };
  delete env.ZCODE_AUTO_RESUME_NO_PATCH_HEAL;
  Object.assign(env, extraEnv);
  const result = spawnSync(process.execPath, [hook], { encoding: 'utf8', env, timeout: 60000 });
  return { stdout: result.stdout.trim(), status: result.status };
}

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-heal-'));
  const file = path.join(dir, 'zcode.cjs');
  fs.writeFileSync(file, fixture());
  return { dir, file };
}

test('补丁被冲掉时自愈重打，并提示重启客户端', () => {
  const { dir, file } = sandbox();
  try {
    assert.equal(fs.readFileSync(file, 'utf8').includes(ALWAYS_MARKER), false);
    const first = heal(file);
    assert.equal(first.status, 0);
    assert.match(first.stdout, /已自动重打/);
    const patched = fs.readFileSync(file, 'utf8');
    assert.ok(patched.includes(ALWAYS_MARKER));
    assert.ok(patched.includes(EMPTY_MARKER));
    assert.ok(patched.includes('ihi=[5e3,1e4,15e3,2e4,25e3,3e4,35e3,4e4,45e3,5e4]'));

    const second = heal(file);
    assert.equal(second.status, 0);
    assert.equal(second.stdout, '');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('关闭开关与不可识别的构建都不会破坏会话', () => {
  const { dir, file } = sandbox();
  try {
    const off = heal(file, { ZCODE_AUTO_RESUME_NO_PATCH_HEAL: '1' });
    assert.equal(off.status, 0);
    assert.equal(off.stdout, '');
    assert.equal(fs.readFileSync(file, 'utf8').includes(ALWAYS_MARKER), false);

    const broken = fixture().replace('e.baseDelayMs', 'e.baseDelay');
    fs.writeFileSync(file, broken);
    const result = heal(file);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /无法自动重打/);
    assert.equal(fs.readFileSync(file, 'utf8').includes(ALWAYS_MARKER), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});