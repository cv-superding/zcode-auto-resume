import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldRecoverTurnFailure } from '../lib/stream-recovery-policy.mjs';

test('上游 / 网络 / 流中断类失败都值得把这一轮重开', () => {
  const cases = [
    { name: 'ProviderBusinessError', message: 'Upstream request failed', code: 'PROVIDER_BUSINESS_ERROR' },
    new Error('Upstream request failed'),
    { message: 'network error' },
    { message: 'socket hang up' },
    { message: 'stream closed unexpectedly' },
    { cause: { message: 'ECONNRESET' } },
    new Error('fetch failed'),
    { context: { statusMessage: 'Upstream request failed' } },
    // 认不出来的模型请求失败也要重开，次数由 10 档延迟表封顶
    { message: 'boom' },
  ];
  for (const value of cases) assert.equal(shouldRecoverTurnFailure(value), true, JSON.stringify(value));
});

test('确定性失败与用户取消不重开', () => {
  const cases = [
    { reason: 'cancelled' },
    { message: 'Turn cancelled', context: { reason: 'cancelled' } },
    { message: 'invalid api key' },
    { message: 'insufficient balance: 余额不足' },
    { message: 'quota exceeded for this billing period' },
    { message: 'context length exceeded: prompt is too long' },
    { message: 'model not found: unknown model' },
    { message: '401 Unauthorized' },
  ];
  for (const value of cases) assert.equal(shouldRecoverTurnFailure(value), false, JSON.stringify(value));
  assert.equal(shouldRecoverTurnFailure(undefined), false);
  assert.equal(shouldRecoverTurnFailure(null), false);
});