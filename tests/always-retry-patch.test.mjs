import assert from 'node:assert/strict';
import vm from 'node:vm';
import test from 'node:test';
import { MARKER, inspectBundle, patchBundle } from '../scripts/patch-always-retry.mjs';
import { alwaysRetryFailure, linearRetryDelayMs, shouldForceRetry } from '../lib/model-retry-policy.mjs';

// 与 0.18.4 真实 bundle 同构的最小夹具：函数名可以不同，结构必须一致。
function hostFixture() {
  return [
    'function EM(e){return e.context||{}}',
    'function MOa(e){return!1}',
    'function Wvt(e,t,n){return t<n}',
    'function pSt(e,t,n,o){return e.retryable}',
    'function OOa(e){let t=EM(e.error).providerErrorCode;return e.emittedRetryBoundaryEvent||!Wvt(e.retryBudget,e.attempt,e.maxAttempts)||e.failure.reason==="cancelled"?!1:e.preserveProviderStreamBoundaries===!0&&MOa(e.error)===!0?!0:pSt(e.failure,e.retryBudget,t,e.unrecognizedCodeStreak)?e.preserveProviderStreamBoundaries!==!0||e.streamFailurePhase!=="response_body":!1}',
    'function _le(e,t,n){let o=e.baseDelayMs*e.backoffFactor**Math.max(0,t-1),i=Math.min(o,e.maxDelayMs);return zPa(n,o)?n:i}',
    'function zPa(e,t){return typeof e==="number"&&e>0&&e<t}',
    'function caller(){return OOa({})}',
  ].join('\n');
}

function load(text) {
  const context = vm.createContext({ Math, Number, Set, RegExp, Array, String, Object });
  new vm.Script(text, { filename: 'fixture.js' }).runInContext(context);
  return context;
}

function decision(state) {
  return {
    attempt: state.attempt ?? 1,
    maxAttempts: state.maxAttempts ?? 11,
    emittedRetryBoundaryEvent: state.boundary ?? false,
    error: { context: {} },
    failure: state.failure ?? {},
  };
}

test('always-retry renames the native decision and wraps it with a forced branch', () => {
  const patched = patchBundle(hostFixture(), '0.18.4');
  assert.equal(patched.changes, 2);
  assert.ok(patched.text.includes(MARKER));
  assert.match(patched.text, /function OOa\(e\)\{return __zcodeAutoResumeNativeRetryDecision\(e\)\|\|__zcodeAutoResumeForcedRetry\(e\)\}/);
  assert.match(patched.text, /function __zcodeAutoResumeNativeRetryDecision\(e\)\{let t=EM\(e\.error\)/);
  assert.equal(inspectBundle(patched.text, '0.18.4').state, 'patched');
  assert.equal(patchBundle(patched.text, '0.18.4').changes, 0);
});

test('forced retry accepts upstream noise that the native classifier rejects', () => {
  const context = load(patchBundle(hostFixture(), '0.18.4').text);
  const loopDetected = decision({
    failure: { reason: 'invalid_request', retryable: false, statusCode: 400, message: '星驰 Xingchi: loop detected: request looped back from upstream ext-channel-local.ext-channel-local' },
  });
  assert.equal(context.OOa(loopDetected), true);
  const upstream = decision({
    failure: { reason: 'unknown', retryable: false, code: 'model_request_failed', message: 'Upstream request failed, please try again later' },
  });
  assert.equal(context.OOa(upstream), true);
  const protocol = decision({ failure: { reason: 'unknown', retryable: false, message: 'invalid model response' } });
  assert.equal(context.OOa(protocol), true);
});

test('forced retry never overrides cancellation, context, auth, quota, or model-not-found', () => {
  const context = load(patchBundle(hostFixture(), '0.18.4').text);
  const cases = [
    { reason: 'cancelled', message: 'Turn cancelled' },
    { reason: 'context_exceeded', message: 'Model request exceeded the provider context window.' },
    { reason: 'auth_failed', message: 'Provider authentication failed.' },
    { reason: 'provider_not_configured', message: 'Provider is not configured.' },
    { reason: 'invalid_request', message: 'API 调用失败：402 insufficient balance，请充值后重试。' },
    { reason: 'invalid_request', message: 'quota exceeded for this billing period' },
    { reason: 'invalid_request', message: '模型不存在或当前账号无权限' },
    { reason: 'invalid_request', message: 'prompt is too long: maximum context length 200000 tokens' },
  ];
  for (const failure of cases) {
    assert.equal(context.OOa(decision({ failure: { ...failure, retryable: false } })), false, failure.message);
  }
  assert.equal(context.OOa(decision({ failure: { reason: 'invalid_request' }, boundary: true })), false);
});

test('forced retry stops at the native attempt ceiling so the outer loop can fail cleanly', () => {
  const context = load(patchBundle(hostFixture(), '0.18.4').text);
  const failure = { reason: 'unknown', message: 'Upstream request failed' };
  assert.equal(context.OOa(decision({ failure, attempt: 10, maxAttempts: 11 })), true);
  assert.equal(context.OOa(decision({ failure, attempt: 11, maxAttempts: 11 })), false);
  assert.equal(context.OOa(decision({ failure, attempt: 1, maxAttempts: 1 })), false);
});

test('backoff becomes linear 5/10/…/50 seconds and still honours provider retry-after', () => {
  const context = load(patchBundle(hostFixture(), '0.18.4').text);
  const retry = { baseDelayMs: 2000, backoffFactor: 2, maxDelayMs: 60000 };
  const delays = [];
  for (let attempt = 1; attempt <= 10; attempt += 1) delays.push(context._le(retry, attempt, undefined));
  assert.deepEqual(delays, [5000, 10000, 15000, 20000, 25000, 30000, 35000, 40000, 45000, 50000]);
  assert.equal(context._le(retry, 3, 12000), 12000);
  assert.deepEqual([linearRetryDelayMs(0), linearRetryDelayMs(99)], [5000, 60000]);
});

test('policy helpers stay in sync with the embedded copies', () => {
  assert.equal(alwaysRetryFailure({ reason: 'server_error', message: 'Provider returned a server error.' }), true);
  assert.equal(alwaysRetryFailure({ reason: 'cancelled' }), false);
  assert.equal(shouldForceRetry({ attempt: 12, maxAttempts: 11, failure: { reason: 'server_error' } }), false);
  assert.equal(shouldForceRetry({ attempt: 1, maxAttempts: 11, failure: { reason: 'server_error' } }), true);
});

test('symbols renamed by a client rebuild do not break the structural anchors', () => {
  const renamed = hostFixture()
    .replaceAll('OOa', 's2a').replaceAll('_le', 'Mle').replaceAll('zPa', 'hMa')
    .replaceAll('Wvt', 'Bbt').replaceAll('pSt', 'awt').replaceAll('EM', 'UM');
  const patched = patchBundle(renamed, '0.18.4');
  assert.equal(patched.changes, 2);
  assert.match(patched.text, /function s2a\(e\)\{return __zcodeAutoResumeNativeRetryDecision\(e\)/);
  assert.match(patched.text, /function Mle\(e,t,n\)\{let __zcodeAutoResumeDelay=__zcodeAutoResumeLinearDelay\(t\)/);
});

test('patcher refuses unknown versions and half-applied markers', () => {
  assert.throws(() => inspectBundle(hostFixture(), '0.18.3'), /不支持/);
  assert.throws(() => inspectBundle(`${hostFixture()}\n${MARKER}`, '0.18.4'), /残缺/);
});
