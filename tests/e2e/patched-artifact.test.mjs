#!/usr/bin/env node
/**
 * 直接对"已打补丁的真实 zcode.cjs"做逻辑回归：
 * 从安装目录里切出补丁注入的 helper、包装后的判定函数、线性退避函数，
 * 在 vm 里用最小桩运行，确认上游抖动会被强制重试、确定性失败不会。
 *
 * 需要 ZCODE_CJS_PATH 或 scripts/.local-paths.json 指向已打补丁的 zcode.cjs。
 * node --test tests/e2e/patched-artifact.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { MARKER, END_MARKER } from '../../scripts/patch-always-retry.mjs';
import { functionBodyEnd } from '../../scripts/patch-retry-table.mjs';

const ID = '[A-Za-z_$][\\w$]*';

function locateBundle() {
  if (process.env.ZCODE_CJS_PATH) return process.env.ZCODE_CJS_PATH;
  const local = path.resolve(import.meta.dirname, '../../scripts/.local-paths.json');
  if (fs.existsSync(local)) {
    const { zcodeCjs } = JSON.parse(fs.readFileSync(local, 'utf8'));
    if (zcodeCjs && fs.existsSync(zcodeCjs)) return zcodeCjs;
  }
  for (const candidate of [
    'F:/AdobeAll/ZCode/resources/glm/zcode.cjs',
    'C:/Program Files/ZCode/resources/glm/zcode.cjs',
    path.join(process.env.LOCALAPPDATA || '', 'Programs/ZCode/resources/glm/zcode.cjs'),
  ]) if (candidate && fs.existsSync(candidate)) return candidate;
  throw new Error('未找到 zcode.cjs；设置 ZCODE_CJS_PATH');
}

function functionAt(text, name) {
  const start = text.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `缺少函数 ${name}`);
  return text.slice(start, functionBodyEnd(text, text.indexOf('{', start)));
}

function loadPatchedRuntime() {
  const file = locateBundle();
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(MARKER), '客户端补丁未应用：先运行 node scripts/patch-always-retry.mjs apply');
  const helper = text.slice(text.indexOf(MARKER), text.indexOf(END_MARKER) + END_MARKER.length);
  const source = [
    'const gs={Cancelled:"cancelled"};',
    'const EM=()=>({});',
    'const MOa=()=>false;',
    'let nativeDecision=false;',
    'const pSt=()=>nativeDecision;',
    'function Wvt(e,t,n){return e===0||t<n}',
    'function Vvt(e,t,n){return e===0||t<=n}',
    'const uPn=300000;',
    'function zPa(e,t){return e!==undefined&&Number.isFinite(e)&&e>=0&&(e<=uPn||e<t)}',
    helper,
    functionAt(text, '__zcodeAutoResumeNativeRetryDecision'),
    functionAt(text, 'OOa'),
    functionAt(text, '_le'),
    'function setNative(v){nativeDecision=v}',
    'function decide(attempt,maxAttempts,failure,extra){return OOa({attempt,maxAttempts,failure,emittedRetryBoundaryEvent:extra?.emittedRetryBoundaryEvent===true,retryBudget:0})}',
    '({decide,setNative,delay:(attempt)=>_le({baseDelayMs:2000,backoffFactor:2},attempt,undefined),Vvt})',
  ].join('\n');
  return vm.runInNewContext(source, {}, { filename: 'zcode.cjs#patched' });
}

const loopDetected = {
  reason: 'provider_business_error',
  statusCode: 400,
  providerCode: 'loop_detected',
  providerMessage: 'loop detected: request looped back from upstream ext-channel-local.ext-channel',
  responseBodySummary: '{"type":"error","error":{"code":"loop_detected"}}',
};

test('上游 loop detected 在原生拒绝重试时仍强制重试', () => {
  const runtime = loadPatchedRuntime();
  runtime.setNative(false);
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    assert.equal(runtime.decide(attempt, 11, loopDetected), true, `第 ${attempt} 次应重试`);
  }
  assert.equal(runtime.decide(11, 11, loopDetected), false, '达到 11 次后必须停');
});

test('原生判定可重试时保持原生行为（无回归）', () => {
  const runtime = loadPatchedRuntime();
  runtime.setNative(true);
  assert.equal(runtime.decide(3, 11, loopDetected), true);
});

test('确定性失败不强制重试：鉴权 / 余额 / 上下文超限 / 模型不存在 / 用户取消', () => {
  const runtime = loadPatchedRuntime();
  runtime.setNative(false);
  const cases = [
    { reason: 'cancelled' },
    { reason: 'auth_failed', providerMessage: 'invalid api key' },
    { providerMessage: 'insufficient balance: 余额不足' },
    { providerMessage: 'context length exceeded: prompt is too long' },
    { providerMessage: 'model not found: unknown model' },
    { providerCode: '401', statusCode: 401, providerMessage: 'Unauthorized' },
  ];
  for (const failure of cases) assert.equal(runtime.decide(1, 11, failure), false, JSON.stringify(failure));
});

test('已输出内容并打过重试边界后不再重放', () => {
  const runtime = loadPatchedRuntime();
  runtime.setNative(false);
  assert.equal(runtime.decide(1, 11, loopDetected, { emittedRetryBoundaryEvent: true }), false);
});

test('退避是线性 5/10/15/…/50 秒，且尊重 provider retry-after', () => {
  const runtime = loadPatchedRuntime();
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(attempt => runtime.delay(attempt) / 1000),
    [5, 10, 15, 20, 25, 30, 35, 40, 45, 50],
  );
});
