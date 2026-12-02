const DEFAULT_DELAY_SEC = 5;
const MIN_DELAY_SEC = 0.1;
const MAX_DELAY_SEC = 60;
const DEFAULT_MAX_ATTEMPTS = 5;
const MAX_SEEN_EVENT_IDS = 64;
const EVENT_KINDS = new Set(['failed', 'accepted', 'succeeded', 'cancelled']);
function finiteNumber(value) {
  const number = typeof value === 'number' || typeof value === 'string' && value.trim() !== ''
    ? Number(value)
    : NaN;
  return Number.isFinite(number) ? number : null;
}

function boundedInteger(value, fallback, maximum) {
  const number = typeof value === 'number' || typeof value === 'string' && value.trim() !== ''
    ? Number(value)
    : NaN;
  return Number.isFinite(number)
    ? Math.floor(Math.min(maximum, Math.max(0, number)))
    : fallback;
}

export function childSettings(config = {}, state = {}, now = Date.now()) {
  const enabled = config.enabled !== false
    && state.enabled !== false
    && config.childRetryEnabled !== false
    && state.childRetryEnabled !== false
    && Number(state.pausedUntil ?? 0) <= now;

  const delaySec = finiteNumber(config.childRetryDelaySec);
  const maxAgeSec = finiteNumber(config.childRetryMaxAgeSec);

  return {
    enabled,
    baseMs: delaySec === null || delaySec === 0
      ? DEFAULT_DELAY_SEC * 1_000
      : Math.min(MAX_DELAY_SEC, Math.max(MIN_DELAY_SEC, delaySec)) * 1_000,
    maxAttempts: boundedInteger(config.childRetryMaxAttempts, DEFAULT_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS),
    maxAgeMs: maxAgeSec === null || maxAgeSec <= 0 ? Infinity : maxAgeSec * 1_000,
    resetToken: state.terminalRetryResetAt ?? 0,
  };
}

function delayLabel(baseMs, attempts) {
  return Array.from({ length: attempts }, (_, index) => {
    const seconds = baseMs * (index + 1) / 1_000;
    return Number.isInteger(seconds) ? String(seconds) : String(Number(seconds.toFixed(3)));
  }).join('/');
}

export function buildChildPolicy(settings) {
  const { enabled, baseMs, maxAttempts, maxAgeMs } = settings;
  const delays = delayLabel(baseMs, maxAttempts);
  const budget = `最多${maxAttempts}次重试（RETRIES），不含初次尝试`;
  const age = Number.isFinite(maxAgeMs) ? `；仅本链最多持续${maxAgeMs / 1_000}秒` : '';
  const disabled = enabled && maxAttempts > 0 ? '' : '当前关闭或重试次数为零，不发起重试；';

  return [
    '[zcode-auto-resume:child]',
    `${disabled}仅对 Agent、Task、SendMessage 可见失败事件生效；异步后台 FAILED 通知也触发父代理重试，工具返回已接受不等于子代理成功，收到真实成功事件立即停止。`,
    '平台限制（unusual activity、账号受限或封禁）优先否决，包括后台 FAILED；停止重试并按服务提示处理或联系官方支持，不轮换账号、模型或身份来规避限制。',
    `每条失败链线性等待 ${delays || '无'}秒（${budget}）${age}；人工停止、权限拒绝、关闭、暂停、重置或新输入一律否决，不能盲目重放副作用。`,
    '这是注入上下文后由父代理遵循的提示协议，不承诺原生控制或原生重提 API；若能 SendMessage 到现有子代理 ID，必须沿用同一模型和同一代理，不创建不同身份来续跑。',
  ].join('\n');
}

function emptyRecord(settings, event) {
  return {
    attempts: 0,
    startedAt: null,
    agentId: typeof event.agentId === 'string' && event.agentId.length > 0
      ? event.agentId
      : null,
    toolName: typeof event.toolName === 'string' && event.toolName.length > 0
      ? event.toolName
      : null,
    cancelled: false,
    resetToken: settings.resetToken ?? 0,
    seenEventIds: [],
  };
}

function cloneRecord(record, settings, event) {
  if (record === null || typeof record !== 'object') return emptyRecord(settings, event);
  return {
    attempts: boundedInteger(record.attempts, 0, DEFAULT_MAX_ATTEMPTS),
    startedAt: finiteNumber(record.startedAt),
    agentId: typeof record.agentId === 'string' && record.agentId.length > 0
      ? record.agentId
      : typeof event.agentId === 'string' && event.agentId.length > 0
        ? event.agentId
        : null,
    toolName: typeof record.toolName === 'string' && record.toolName.length > 0
      ? record.toolName
      : typeof event.toolName === 'string' && event.toolName.length > 0
        ? event.toolName
        : null,
    cancelled: record.cancelled === true,
    resetToken: record.resetToken ?? settings.resetToken ?? 0,
    seenEventIds: Array.isArray(record.seenEventIds)
      ? record.seenEventIds.slice(-MAX_SEEN_EVENT_IDS)
      : [],
  };
}

function result(record, kind, delayMs = 0, context = '') {
  return { record, kind, delayMs, context };
}

function contextFor(record, settings, kind, delayMs) {
  const identity = record.agentId === null
    ? '无现有子代理 ID：遵循原调用方提示，不猜测或创建 ID'
    : `SendMessage 到现有子代理 ID ${record.agentId}`;
  const budget = `最多${settings.maxAttempts}次重试，不含初次尝试`;
  const prefix = '[zcode-auto-resume:child]';
  const common = `${prefix} 同一模型、同一代理；${identity}；平台限制、人工停止、权限拒绝、关闭、暂停、重置或新输入优先否决，不盲目重放副作用。`;

  if (kind === 'accepted') {
    return `${common} 工具已接受不等于子代理成功；等待真实完成通知：成功立即停止，异步后台 FAILED 通知须触发父代理续跑。${budget}。`;
  }
  if (kind === 'exhausted') {
    return `${common} 重试耗尽，不自动再试。${budget}；若配置了期限，期限只适用于本失败链。`;
  }
  return `${prefix} 第${record.attempts}次重试，等待${delayMs / 1_000}秒；${common}。收到成功即停止；异步后台 FAILED 也触发父代理重试。${budget}。`;
}

export function reduceChildEvent(previous, event, settings, now = Date.now()) {
  if (event === null || typeof event !== 'object' || !EVENT_KINDS.has(event.kind)) {
    return result(previous, 'ignored');
  }
  if (typeof event.eventId !== 'string' || event.eventId.trim() === '') {
    return result(previous, 'ignored');
  }

  const record = cloneRecord(previous, settings, event);
  if (record.seenEventIds.includes(event.eventId)) return result(previous, 'ignored');

  const seenEventIds = [...record.seenEventIds, event.eventId].slice(-MAX_SEEN_EVENT_IDS);
  const next = { ...record, seenEventIds };
  const isReset = !Object.is(record.resetToken, settings.resetToken ?? 0);
  if (isReset) {
    next.attempts = 0;
    next.startedAt = null;
    next.cancelled = false;
    next.resetToken = settings.resetToken ?? 0;
    return result(next, 'ignored');
  }

  if (event.kind === 'cancelled') {
    next.cancelled = true;
    return result(next, 'cancelled');
  }
  if (event.kind === 'succeeded') {
    next.attempts = 0;
    next.startedAt = null;
    return result(next, 'succeeded');
  }
  if (next.cancelled) return result(next, 'cancelled');
  if (!settings.enabled) return result(next, 'ignored');

  if (event.kind === 'accepted') {
    return result(next, 'accepted', 0, contextFor(next, settings, 'accepted', 0));
  }

  if (next.startedAt === null) next.startedAt = now;
  if (next.attempts >= settings.maxAttempts) {
    return result(next, 'exhausted', 0, contextFor(next, settings, 'exhausted', 0));
  }
  if (Number.isFinite(settings.maxAgeMs) && now - next.startedAt >= settings.maxAgeMs) {
    return result(next, 'exhausted', 0, contextFor(next, settings, 'exhausted', 0));
  }

  next.attempts += 1;
  const delayMs = next.attempts * settings.baseMs;
  return result(next, 'scheduled', delayMs, contextFor(next, settings, 'scheduled', delayMs));
}
