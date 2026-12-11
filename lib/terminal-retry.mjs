// Kept self-contained so the checked client patch can embed these functions.
export function classifyTerminalFailure(error) {
  const queue = [error];
  const seen = new Set();
  while (queue.length && seen.size < 32) {
    const value = queue.shift();
    if (typeof value === 'string') {
      if (/cancel|user.?stop|turn.?cancelled|manual.?stop|主动停止/i.test(value)) return { retryable: false, reason: 'cancelled' };
      if (/user.{0,30}(?:denied|rejected).{0,30}(?:permission|approval)|用户.{0,15}拒绝.{0,15}(?:权限|授权|执行)/i.test(value)) return { retryable: false, reason: 'permission-denied' };
      continue;
    }
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    const type = String(value.type ?? value.name ?? '').toLowerCase();
    const code = String(value.code ?? value.providerCode ?? '').toLowerCase();
    if (value.cancelled === true || value.aborted === true || /cancel|user.?stop|turn.?cancelled|manual.?stop/.test(`${type} ${code}`)) {
      return { retryable: false, reason: 'cancelled' };
    }
    if (/(?:permission|approval).?(?:denied|rejected)|(?:denied|rejected).?(?:permission|approval)/.test(`${type} ${code}`)) {
      return { retryable: false, reason: 'permission-denied' };
    }
    for (const key of ['message', 'reason', 'statusMessage']) {
      if (typeof value[key] === 'string') queue.push(value[key].slice(0, 4096));
    }
    for (const key of ['cause', 'context', 'error', 'details', 'attribution', 'adapterError']) {
      if (value[key] && (typeof value[key] === 'object' || typeof value[key] === 'string')) queue.push(value[key]);
    }
  }
  return { retryable: true, reason: 'terminal-failure' };
}

export function createTerminalRetryController({ readSettings, isCurrent = () => true, isIdle = () => true, submit, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, report = () => {} }) {
  let attempts = 0;
  let startedAt = null;
  let failedTurnId = null;
  let pendingAt = null;
  let timer = null;
  let epoch = 0;
  let resetToken;
  let active = false;
  let lastReason = 'idle';
  const seen = new Set();
  const prompt = '[zcode-auto-resume:terminal] 上一轮执行失败。请从现有会话继续完成任务，不要重做已完成的工作。先核对已有输出和工具执行状态；操作结果未知时先查询确认，不要盲目重发写入、提交、付款、删除等可能已执行的操作。';
  function settings() {
    try {
      const value = readSettings();
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { enabled: false, resetToken: 0 };
      const enabled = value.enabled !== false && value.terminalRetryEnabled !== false && !(Number(value.pausedUntil) > now());
      return {
        enabled,
        delay: Math.max(100, Math.min(60000, Number(value.terminalRetryDelaySec ?? 5) * 1000 || 5000)),
        max: Math.max(0, Math.min(20, Math.floor(Number(value.terminalRetryMaxAttempts ?? 10) || 0))),
        maxAge: Number(value.terminalRetryMaxAgeSec ?? 0) > 0
          ? Math.max(5000, Math.min(3600000, Number(value.terminalRetryMaxAgeSec) * 1000)) : Infinity,
        resetToken: value.terminalRetryResetAt ?? 0,
      };
    } catch { return { enabled: false, resetToken: 0 }; }
  }
  function notify(event) { try { report({ event, ...status() }); } catch { /* Reporting must never affect a turn. */ } }
  function stopTimer() { if (timer !== null) clearTimer(timer); timer = null; pendingAt = null; }
  function invalidate(reason = 'invalidated') {
    epoch += 1;
    stopTimer();
    active = false;
    attempts = 0;
    startedAt = null;
    failedTurnId = null;
    seen.clear();
    lastReason = reason;
    notify('cancelled');
  }
  function status() { return { attempts, startedAt, failedTurnId, pendingAt, active, reason: lastReason }; }
  function eligible(config) {
    if (!config.enabled || config.resetToken !== resetToken || !isCurrent()) return false;
    return startedAt !== null && now() - startedAt < config.maxAge && attempts < config.max;
  }
  function arm(token) {
    const remaining = Math.max(0, pendingAt - now());
    timer = setTimer(() => { timer = null; tick(token).catch(() => invalidate('scheduler-error')); }, Math.min(250, remaining));
    timer?.unref?.();
  }
  async function tick(token) {
    if (token !== epoch) return;
    const config = settings();
    if (!eligible(config)) { invalidate(config.enabled ? 'expired-or-reset' : 'disabled-or-paused'); return; }
    if (now() < pendingAt) { arm(token); return; }
    if (!isIdle()) { invalidate('superseded-or-busy'); return; }
    pendingAt = null;
    active = true;
    attempts += 1;
    lastReason = 'submitting';
    notify('attempt');
    let admission;
    try {
      admission = await submit(prompt, { requireIdle: true, inputSource: 'auto-resume-terminal', inputVisibility: 'model-only' });
    } catch (error) {
      if (token !== epoch) return;
      active = false;
      failed({ turnId: 'admission-' + epoch + '-' + attempts, error });
      return;
    }
    if (token !== epoch) return;
    if (!admission || admission.kind !== 'started' || !admission.completion || !admission.turnId) {
      invalidate('admission-rejected');
      return;
    }
    lastReason = 'running';
    notify('started');
    Promise.resolve(admission.completion).then(
      () => { if (token === epoch) succeeded(); },
      error => { if (token === epoch) { active = false; failed({ turnId: String(admission.turnId), error }); } },
    ).catch(() => invalidate('completion-observer-error'));
  }
  function failed({ turnId, error }) {
    const id = String(turnId ?? '');
    if (!id || seen.has(id)) return false;
    const verdict = classifyTerminalFailure(error);
    if (!verdict.retryable) { invalidate(verdict.reason); return false; }
    if (!isCurrent()) { invalidate('superseded-or-busy'); return false; }
    const config = settings();
    if (startedAt === null) { startedAt = now(); resetToken = config.resetToken; }
    if (!eligible(config)) { stopTimer(); active = false; lastReason = 'limit-or-disabled'; notify('exhausted'); return false; }
    if (seen.size >= 100) { invalidate('event-limit'); return false; }
    seen.add(id);
    stopTimer();
    active = false;
    failedTurnId = id;
    pendingAt = now() + config.delay * (attempts + 1);
    lastReason = verdict.reason;
    notify('scheduled');
    arm(epoch);
    return true;
  }
  function succeeded() { invalidate('succeeded'); }
  return { failed, succeeded, invalidate, status };
}
