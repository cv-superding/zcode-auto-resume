/**
 * 空响应判定。
 *
 * 上游（尤其是转发的网关）有时会"正常结束"但一个字节内容都不给：
 * finishReason=other、text=0、toolCalls=0、usage=0。客户端会抛
 * MODEL_ERROR / reason=empty_model_response，但这条错误是在流结束后
 * 才校验出来的，不在模型请求的重试循环里，所以默认只试一次就整轮失败。
 *
 * 这里只做一个纯判定：错误链里是否有空响应标记。
 * 自包含：会被原样注入 zcode.cjs，不能引用模块作用域。
 */
export function isEmptyResponseFailure(error) {
  const queue = [error];
  const seen = new Set();
  let depth = 0;
  while (queue.length > 0 && depth < 12) {
    const value = queue.shift();
    depth += 1;
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    const reason = value.context?.reason ?? value.reason;
    if (reason === 'empty_model_response') return true;
    const message = typeof value.message === 'string' ? value.message : '';
    if (/returned no text|no text,? no tool calls|empty (?:model )?response/i.test(message)) return true;
    for (const next of [value.cause, value.context, value.error, value.response?.error]) {
      if (next !== undefined && next !== null) queue.push(next);
    }
  }
  return false;
}

/** 空响应允许的续跑次数（与请求层 10 次保持一致）。 */
export const EMPTY_RESPONSE_MAX_RETRIES = 10;

/** 线性退避：第 n 次 5n 秒，上限 50 秒。 */
export function emptyResponseDelayMs(retryNumber) {
  const value = Number.isFinite(retryNumber) ? Math.max(1, Math.floor(retryNumber)) : 1;
  return Math.min(5000 * value, 50000);
}
