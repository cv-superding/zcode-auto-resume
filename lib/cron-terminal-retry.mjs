const RETRYABLE = [
  /\bupstream request failed\b/i,
  /\bupstream response stream (?:was )?interrupted\b/i,
  /\bunable to forward upstream stream\b/i,
  /\btoo many pending requests, please retry later\b/i,
  /\b(?:connection reset|connection closed|socket hang up|fetch failed|network error)\b/i,
  /\b(?:gateway timeout|bad gateway|service unavailable|temporarily unavailable)\b/i,
];
const VETO = /cancel|abort|user.?stop|manual.?stop|permission|approval|denied|rejected|unauthor|authentication|invalid.{0,12}api.?key|context.{0,12}(?:length|window|exceed)|quota|insufficient.?balance|model.?not.?found|invalid.?request/i;
const TERMINAL_PROMPT = '上一轮自动化执行遇到上游请求错误后中断。请从当前任务状态继续：先检查已有输出、当前工作区和近期工具调用结果；有工具调用但结果不明时先查询确认，不要重复写入、提交、付款、删除或执行其他可能已成功的副作用。只完成尚未完成的部分，并简要报告。';

export function isRetryableCronTerminalFailure(error) {
  const queue = [{ value: error, depth: 0 }];
  const seen = new Set();
  const messages = [];
  let transientStatus = false;
  for (let i = 0; i < queue.length && i < 32; i += 1) {
    const { value, depth } = queue[i];
    if (depth > 5 || value == null) continue;
    if (typeof value === 'string') {
      if (value.length <= 4096) messages.push(value);
      continue;
    }
    if (typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (value.retryable === false || value.isRetryable === false || value.cancelled === true
      || value.aborted === true || value.isInterrupt === true) return false;
    for (const key of ['message', 'reason', 'code', 'name', 'type', 'statusMessage']) {
      if (typeof value[key] === 'string') messages.push(value[key].slice(0, 4096));
    }
    const status = Number(value.statusCode ?? value.status ?? value.responseStatus);
    if ([400, 401, 403, 404, 413, 422].includes(status)) return false;
    if (status >= 500 && status <= 599) transientStatus = true;
    for (const key of ['cause', 'context', 'error', 'details', 'response', 'data']) {
      if (value[key] !== undefined) queue.push({ value: value[key], depth: depth + 1 });
    }
  }
  if (messages.some(message => VETO.test(message))) return false;
  return RETRYABLE.some(pattern => pattern.test(messages.join('\n'))) || transientStatus;
}

function hasToolActivity(record) {
  return Array.isArray(record?.response?.toolCalls) && record.response.toolCalls.length > 0;
}

export function proveCronRunToolFree(trajectory, runId) {
  if (!trajectory || trajectory.available !== true || trajectory.complete !== true
    || trajectory.truncated !== false || !Array.isArray(trajectory.records)) return false;
  const records = trajectory.records.filter(record => record?.traceId === runId);
  if (records.length === 0) return false;
  // A run with no response record at all proves nothing: an error-only trace may
  // still have executed tools whose result never made it back into the trajectory.
  const responses = records.filter(record => record?.response && typeof record.response === 'object');
  if (responses.length === 0) return false;
  if (!responses.every(record => record.response.toolCallsComplete === true
    && Array.isArray(record.response.toolCalls) && !hasToolActivity(record))) return false;
  if (records.length === responses.length) return true;
  // Only one trailing error record may follow the verified responses.
  const errorOnly = records.filter(record => !(record?.response && typeof record.response === 'object'));
  if (errorOnly.length !== 1) return false;
  const tail = records.at(-1);
  return tail === errorOnly[0] && Boolean(tail?.error);
}

export function createCronTerminalRetryRuntime() {
  const activeRuns = new Set();
  const ownedAutomationClaims = new Map();
  function holdClaim(context) {
    const current = ownedAutomationClaims.get(context.automationId);
    if (current) { current.lastContext = context; return; }
    const record = { lastContext: context, timer: null };
    record.timer = setInterval(() => {
      Promise.resolve(record.lastContext.touchAutomationClaim()).catch(() => {});
    }, 30_000);
    record.timer?.unref?.();
    ownedAutomationClaims.set(context.automationId, record);
  }
  async function releaseClaim(automationId, context) {
    const record = ownedAutomationClaims.get(automationId);
    if (!record) return;
    clearInterval(record.timer);
    ownedAutomationClaims.delete(automationId);
    await context.releaseAutomationClaim();
  }
  return async function retryCronTerminalFailure(context, terminalOutcome) {
    const error = terminalOutcome?.error;
    const attempt = Number.isInteger(context.attempt) && context.attempt >= 0 ? context.attempt : 0;
    const key = `${context.taskId || ''}\0${context.runId || ''}`;
    const claimed = ownedAutomationClaims.has(context.automationId);
    if (activeRuns.has(key)) return false;
    activeRuns.add(key);
    let keepClaim = false;
    try {
      await context.markOutcome(terminalOutcome);
      if (terminalOutcome?.outcome !== 'failed' || context.trigger !== 'schedule'
        || !Number.isSafeInteger(context.scheduledAt) || context.scheduledAt <= 0
        || attempt >= 10 || !context.taskId || !context.automationId || !context.runId
        || !isRetryableCronTerminalFailure(error)) return false;
      // A restarted host cannot infer ownership of a prior retry claim; stop rather than duplicate it.
      if (attempt > 0 && !claimed) return false;

      let trajectory;
      try { trajectory = await context.getTrajectory({ taskId: context.taskId, runId: context.runId, limit: 1000 }); }
      catch { return false; }
      if (!proveCronRunToolFree(trajectory, context.runId)) return false;

      const failureObservedAt = Date.now();
      if (!claimed) {
        if (!await context.claimAutomation()) return false;
      }
      holdClaim(context);
      await context.dispose?.();
      const delayMs = 5000 * (attempt + 1);
      await (context.sleep ? context.sleep(delayMs) : new Promise(resolve => setTimeout(resolve, delayMs)));
      const automation = await context.getAutomation(context.automationId, context.workspaceKey);
      if (!automation || automation.enabled !== true || automation.lifecycleStatus !== 'active') return false;
      if (!await context.touchAutomationClaim()) return false;
      const afterWait = await context.getTrajectory({ taskId: context.taskId, runId: context.runId, limit: 1000 }).catch(() => null);
      if (!proveCronRunToolFree(afterWait, context.runId)) return false;
      if (afterWait.records.some(record => Date.parse(record?.startedAt || '') > failureObservedAt)) return false;
      if (context.isTaskBusy && await context.isTaskBusy(context.taskId)) return false;

      const nextAttempt = attempt + 1;
      const nextRunId = `${context.automationId}:${context.scheduledAt}:retry:${nextAttempt}`;
      if (await context.getRun(nextRunId)) return false;
      await context.createRun({ runId: nextRunId, automationId: context.automationId, workspaceKey: context.workspaceKey,
        scheduledAt: context.scheduledAt, trigger: 'schedule', modelSelection: context.modelSelection });
      await context.fixRunModelSelection(nextRunId, context.modelSelection);
      const result = await context.dispatch({ ...context.payload, runId: nextRunId, targetTaskId: context.taskId,
        modelSelection: context.modelSelection, prompt: TERMINAL_PROMPT, terminalRetryAttempt: nextAttempt });
      await context.markRunDispatched({ runId: nextRunId, sessionId: context.taskId });
      keepClaim = true;
      return { retried: true, result };
    } finally {
      activeRuns.delete(key);
      if (ownedAutomationClaims.has(context.automationId) && !keepClaim) await releaseClaim(context.automationId, context);
    }
  };
}

export const retryCronTerminalFailure = createCronTerminalRetryRuntime();
export async function runCronTerminalRetry(options) {
  try { return await options.sendPrompt(); }
  catch (error) {
    const retried = await retryCronTerminalFailure(options, { outcome: 'failed', error });
    if (!retried?.retried) throw error;
    return retried.result;
  }
}
