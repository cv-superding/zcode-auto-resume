/**
 * 回合级恢复策略：模型流在「已经输出一部分内容之后」断掉时，
 * 请求层重试是被有意禁止的（再发一次会把半截正文/工具调用重复一遍），
 * 客户端为此准备了 streamRecovery 通道：丢弃这一轮的 assistant 消息、
 * 等一会儿、把同一轮重新跑一遍。
 *
 * 但原生只对「Start Plan 忙」这类供应商开放。这里把判定放宽到
 * 所有"上游/网络/流中断"型失败，仍然排除确定性失败。
 *
 * 自包含：这个函数会被原样注入客户端 bundle，不能引用模块作用域。
 */
export function shouldRecoverTurnFailure(error) {
  try {
    const deterministic = /insufficient|balance|quota|billing|payment|余额|欠费|配额|unauthor|forbidden|invalid.{0,24}api.?key|credential|鉴权|认证失败|凭证|context.{0,24}(?:length|limit|window|exceed)|maximum context|prompt.{0,12}too long|token limit|too many tokens|上下文.{0,12}(?:超|长|过)|(?:model|模型).{0,24}(?:not.{0,12}found|not.{0,12}exist|不存在)|unknown.{0,12}model/i;
    const queue = [error];
    const seen = new Set();
    let depth = 0;
    while (queue.length > 0 && depth < 12) {
      const value = queue.shift();
      depth += 1;
      if (value === null || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      const context = value.context ?? {};
      const reason = String(context.reason ?? value.reason ?? '');
      if (reason === 'cancelled' || context.cancelled === true || value.cancelled === true) return false;
      const parts = [];
      for (const candidate of [value.message, value.name, value.code, context.message, context.statusMessage, context.code, context.providerCode]) {
        if (typeof candidate === 'string' && candidate) parts.push(candidate);
      }
      const text = parts.join(' ');
      if (text && deterministic.test(text)) return false;
      for (const next of [value.cause, context.error, value.error, value.response?.error]) {
        if (next !== undefined && next !== null) queue.push(next);
      }
    }
    // 走到这里是"模型请求失败、但不是确定性失败"：一律重开这一轮，
    // 次数由调用方的 ihi 延迟表（10 档）封顶，不会无限循环。
    return error !== undefined && error !== null;
  } catch {
    return false;
  }
}