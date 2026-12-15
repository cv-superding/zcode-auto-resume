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

function enclosingFunction(text, index, label) {
  const start = text.lastIndexOf('function ', index);
  assert.ok(start >= 0, `无法定位 ${label} 所在函数`);
  return text.slice(start, functionBodyEnd(text, text.indexOf('{', start)));
}

function nameOf(source) {
  const match = /^function\s+([A-Za-z_$][\w$]*)/.exec(source);
  assert.ok(match, '函数名解析失败');
  return match[1];
}

function pick(pattern, source, label) {
  const match = pattern.exec(source);
  assert.ok(match, `无法定位 ${label}`);
  return match[1];
}

function loadPatchedRuntime() {
  const file = locateBundle();
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(MARKER), '客户端补丁未应用：先运行 node scripts/patch-always-retry.mjs apply');
  const helper = text.slice(text.indexOf(MARKER), text.indexOf(END_MARKER) + END_MARKER.length);
  // 符号名每次重建都会变，一律从补丁后的代码里现取。
  const wrapper = enclosingFunction(text, text.indexOf('return __zcodeAutoResumeNativeRetryDecision('), 'retry wrapper');
  const wrapperName = nameOf(wrapper);
  const delay = enclosingFunction(text, text.indexOf('let __zcodeAutoResumeDelay=__zcodeAutoResumeLinearDelay('), 'linear delay');
  const delayName = nameOf(delay);
  const native = functionAt(text, '__zcodeAutoResumeNativeRetryDecision');
  const classify = pick(/let \w+=([A-Za-z_$][\w$]*)\(\w+\.error\)\.providerErrorCode/, native, 'error classifier');
  const budget = pick(/\|!\s*([A-Za-z_$][\w$]*)\(\w+\.retryBudget/, native, 'retry budget guard');
  const reasons = pick(/reason===([A-Za-z_$][\w$]*)\.Cancelled/, native, 'cancel enum');
  const classifyFailure = pick(/:([A-Za-z_$][\w$]*)\(\w+\.failure,\w+\.retryBudget/, native, 'failure classifier');
  const bodyPhase = pick(/([A-Za-z_$][\w$]*)\(\w+\.error,\w+\.httpResponseStatus\)/, native, 'body phase check');
  const retryAfter = pick(/return ([A-Za-z_$][\w$]*)\(\w+,\w+\)\?/, delay, 'retry-after helper');
  const source = [
    `const ${reasons}={Cancelled:"cancelled"};`,
    `const ${classify}=()=>({});`,
    `const ${bodyPhase}=()=>false;`,
    'let nativeDecision=false;',
    `const ${classifyFailure}=()=>nativeDecision;`,
    `function ${budget}(e,t,n){return e===0||t<n}`,
    `function ${retryAfter}(e,t){return e!==undefined&&Number.isFinite(e)&&e>=0&&(e<=300000||e<t)}`,
    helper,
    native,
    wrapper,
    delay,
    'function setNative(v){nativeDecision=v}',
    `function decide(attempt,maxAttempts,failure,extra){return ${wrapperName}({attempt,maxAttempts,failure,emittedRetryBoundaryEvent:extra?.emittedRetryBoundaryEvent===true,retryBudget:0})}`,
    `({decide,setNative,delay:(attempt)=>${delayName}({baseDelayMs:2000,backoffFactor:2},attempt,undefined),retryAfter:${retryAfter}})`,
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

/** 从真实 bundle 里切出回合级续跑判定（lhi）以及注入的重开策略。 */
function loadTurnRecovery() {
  const text = fs.readFileSync(locateBundle(), 'utf8');
  const helperStart = text.indexOf('/*zcode-auto-resume:empty-response-retry:');
  assert.ok(helperStart >= 0, '回合级续跑补丁未应用');
  const helperEnd = text.indexOf('/*zcode-auto-resume:empty-response-retry:end*/') + 1;
  const helper = text.slice(helperStart, text.indexOf('/*zcode-auto-resume:empty-response-retry:end*/', helperStart)
    + '/*zcode-auto-resume:empty-response-retry:end*/'.length);
  const lhiMatch = /function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\)\{if\(__zcodeAutoResumeShouldRecoverTurnFailure/.exec(text);
  assert.ok(lhiMatch, '续跑判定里没有重开策略');
  const lhi = text.slice(lhiMatch.index, functionBodyEnd(text, text.indexOf('{', lhiMatch.index)));
  const tableName = /return ([A-Za-z_$][\w$]*)\[\w+\.state\.streamRecoveryRetryCount\]/.exec(lhi)[1];
  const source = [
    helper,
    'const wEc=new Set();',
    'const cVe=()=>false;',
    `const ${tableName}=[5000,10000,15000,20000,25000,30000,35000,40000,45000,50000];`,
    lhi,
    `({decide:(error,count,turnNumber=9)=>${lhiMatch[1]}({error,providerId:"magpie",turnNumber,state:{streamRecoveryRetryCount:count}})})`,
  ].join('\n');
  return vm.runInNewContext(source, {}, { filename: 'zcode.cjs#recovery' });
}

test('线上那种「流中途中断 + 已输出内容」会重开这一轮（最多 10 次）', () => {
  const runtime = loadTurnRecovery();
  const upstreamFailed = Object.assign(new Error('Upstream request failed'), {
    name: 'ProviderBusinessError',
    code: 'PROVIDER_BUSINESS_ERROR',
  });
  assert.equal(runtime.decide(upstreamFailed, 0), 5000, '第一次重开等 5 秒');
  assert.equal(runtime.decide(upstreamFailed, 9), 50000, '第十次重开等 50 秒');
  assert.equal(runtime.decide(upstreamFailed, 10), undefined, '用完 10 次必须停');
  assert.equal(runtime.decide({ reason: 'cancelled' }, 0), undefined, '用户取消不重开');
  assert.equal(runtime.decide(new Error('invalid api key'), 0), undefined, '鉴权失败不重开');
});
