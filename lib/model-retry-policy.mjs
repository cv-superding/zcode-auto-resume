/**
 * 模型请求级重试策略。
 *
 * 客户端补丁把这两个函数原地注入 zcode.cjs，让模型请求在"原生分类器判定不可重试"
 * 时仍然继续重试（上游抖动、网关 loop detected、upstream request failed 等）。
 *
 * 只决定"要不要再试一次"：不切换 provider / model / 账号，不重放工具调用，
 * 不改变任何工具执行或权限逻辑。真正的尝试次数上限仍由客户端原生
 * retry.maxAttempts（默认 11，即首次 + 10 次重试）控制。
 *
 * 明确不重试（重试也不会成功的确定性失败）：
 *   - 用户取消 / 中止
 *   - 上下文超限
 *   - 鉴权失败 / provider 未配置
 *   - 余额、配额、计费
 *   - 模型不存在
 */

/** 对单个失败对象做"确定性失败"判定。返回 true 表示值得再试一次。
 *  自包含：这个函数会被原样注入客户端 bundle，不能引用模块作用域。 */
export function alwaysRetryFailure(failure) {
  const reasons = new Set(['cancelled', 'context_exceeded', 'auth_failed', 'provider_not_configured']);
  const patterns = [
    /insufficient|balance|quota|billing|payment|余额|欠费|配额/i,
    /unauthor|forbidden|invalid.{0,24}api.?key|credential|鉴权|认证失败|凭证|无效的密钥/i,
    /(?:model|模型).{0,24}(?:not.{0,12}found|not.{0,12}exist|不存在)|unknown.{0,12}model|no such model/i,
    /context.{0,24}(?:length|limit|window|exceed)|maximum context|prompt.{0,12}too long|token limit|too many tokens|上下文.{0,12}(?:超|长|过)|输入过长/i,
  ];
  try {
    if (!failure || typeof failure !== 'object') return false;
    if (failure.cancelled === true || failure.aborted === true) return false;
    const reason = String(failure.reason ?? '');
    if (reasons.has(reason)) return false;
    const parts = [];
    for (const key of ['message', 'providerMessage', 'responseBodySummary', 'statusMessage', 'code', 'providerCode']) {
      const value = failure[key];
      if (typeof value === 'string' && value) parts.push(value.slice(0, 2048));
    }
    const text = parts.join(' ');
    if (!text) return true;
    for (const pattern of patterns) if (pattern.test(text)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * 重试判定入口：在原生结果之外补充"强制再试一次"。
 * request 是客户端 N1o 的入参派生对象，只需 attempt / maxAttempts / failure
 * / emittedRetryBoundaryEvent 这几个字段。
 */
export function shouldForceRetry(request) {
  try {
    if (!request || typeof request !== 'object') return false;
    // 已经向用户输出过一段内容并打过重试边界：不再重放，交给 Stop 钩子续跑。
    if (request.emittedRetryBoundaryEvent) return false;
    const attempt = Number(request.attempt);
    const max = Number(request.maxAttempts);
    if (Number.isFinite(max) && Number.isFinite(attempt) && attempt >= max) return false;
    return alwaysRetryFailure(request.failure);
  } catch {
    return false;
  }
}

/** 线性退避：第 n 次重试等待 5n 秒，上限 60 秒（5/10/15/…/50）。 */
export function linearRetryDelayMs(attempt) {
  const value = Number.isFinite(attempt) ? Math.floor(attempt) : 1;
  return Math.min(5000 * Math.max(1, value), 60000);
}
