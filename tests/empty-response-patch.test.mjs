import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectBundle, patchBundle, MARKER } from '../scripts/patch-empty-response-retry.mjs';
import { isEmptyResponseFailure, emptyResponseDelayMs } from '../lib/empty-response-retry.mjs';

const SAMPLE = [
  'var jpi,jxc;',
  'jpi=[5e3,1e4,15e3,2e4,25e3];',
  'function __zcodeAutoResumePendingAdmission(e){return e&&e.code==="X"}',
  'function $pi(e){if(!(e.turnNumber<=0)&&(__zcodeAutoResumePendingAdmission(e.error)||Fxc.has(e.providerId)&&hWe(e.error)))return jpi[e.state.streamRecoveryRetryCount]}',
  'async function gWe(){}',
].join('');

test('原始 bundle 被打上 10 档续跑补丁且幂等', () => {
  assert.equal(inspectBundle(SAMPLE, '0.18.4').state, 'original');
  const first = patchBundle(SAMPLE, '0.18.4');
  assert.equal(first.changes, 2);
  assert.equal(inspectBundle(first.text, '0.18.4').state, 'patched');
  assert.ok(first.text.includes(MARKER));
  assert.ok(first.text.includes('jpi=[5e3,1e4,15e3,2e4,25e3,3e4,35e3,4e4,45e3,5e4]'));
  assert.ok(first.text.includes('__zcodeAutoResumeIsEmptyResponse(e.error)'));
  assert.equal(first.text.includes('jpi=[5e3,1e4,15e3,2e4,25e3];'), false);
  const second = patchBundle(first.text, '0.18.4');
  assert.equal(second.changes, 0);
  assert.equal(second.text, first.text);
});

test('锚点不唯一或版本不支持时拒绝修改', () => {
  assert.equal(inspectBundle(SAMPLE.replace('$pi(e)', '$pj(e)'), '0.18.4').state, 'original');
  assert.throws(() => inspectBundle(SAMPLE + SAMPLE, '0.18.4'), /唯一/);
  assert.throws(() => inspectBundle(SAMPLE, '0.18.3'), /不支持/);
  const broken = SAMPLE.replace('e.turnNumber<=0', 'e.turnCount<=0');
  assert.throws(() => patchBundle(broken, '0.18.4'), /唯一/);
});

test('空响应判定覆盖 context.reason、message 与嵌套 cause', () => {
  assert.equal(isEmptyResponseFailure({ context: { reason: 'empty_model_response' } }), true);
  assert.equal(isEmptyResponseFailure({ message: 'Model returned no text, no tool calls, and no usage before completing the turn.' }), true);
  assert.equal(isEmptyResponseFailure({ cause: { context: { reason: 'empty_model_response' } } }), true);
  assert.equal(isEmptyResponseFailure({ context: { reason: 'rate_limited' }, message: 'too many requests' }), false);
  assert.equal(isEmptyResponseFailure(null), false);
  assert.equal(isEmptyResponseFailure(undefined), false);
});

test('空响应退避为 5..50 秒线性', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => emptyResponseDelayMs(n) / 1000), [5, 10, 15, 20, 25, 30, 35, 40, 45, 50]);
  assert.equal(emptyResponseDelayMs(99), 50000);
});
