#!/usr/bin/env node
/**
 * zcode-auto-resume — 纯插件 Stop 恢复与 child 可见失败提示协议
 *
 * Stop 事件：检查回合结束原因。
 *   - 临时性错误（系统繁忙 / 限流 / 5xx / 超时 / 网络错误）→ 按自适应退避等待后
 *     输出 {"decision":"block","reason":"继续指令"} 让 Zcode 自动继续一轮；
 *   - 输出截断（未闭合代码块 / 尾部省略号 / 悬空标点）或空响应 → 用对应的恢复文本继续；
 *   - 永久性错误（认证 / 余额 / 模型不存在 / 上下文超限）与正常完成不干预。
 * UserPromptSubmit 事件：
 *   - 拦截 /auto-continue 直连命令（on/off/status/msg/pause/reset），不经过模型、零 token；
 *   - terminal 合成继续保留预算；其余新输入重置 Stop 计数并撤销本会话旧 child 等待。
 * SessionStart / UserPromptSubmit：注入 child 策略，由父模型执行重试，不直接重发工具。
 * PostToolUse / PostToolUseFailure：独立 child 记账、可中止等待和 additionalContext 输出。
 *
 * 输入字段同时兼容 ZCode 驼峰（sessionId / responseText / stopHookActive…）
 * 与 Claude Code 风格下划线（session_id / last_assistant_message / stop_hook_active…）。
 *
 * 状态与配置保存在数据目录（$ZCODE_PLUGIN_DATA，缺省 ~/.zcode/auto-resume/）：
 *   config.json — 可覆盖任意默认配置（见 DEFAULT_CONFIG）
 *   state.json  — 开关 / 暂停期限 / 自定义继续消息 / 每会话重试计数
 *   child/ — 独立 child 控制与重试状态（不存正文）；具体格式见 lib/child-hook.mjs
 *   auto-continue.log — 运行日志；last-input.json — debug 非工具事件原始输入
 *
 * 手动 CLI（与 /auto-continue 命令等价）：
 *   node auto-continue.mjs status
 *   node auto-continue.mjs on | off [时长] | pause [时长] | resume
 *   node auto-continue.mjs msg <文本> | msg clear
 *   node auto-continue.mjs reset
 *   时长格式：45s / 30m / 2h / 1d，纯数字按分钟。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { childPolicyContext, handleChildTool, controlChild, describeChildStatus } from '../lib/child-hook.mjs';

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

const UPSTREAM_STREAM_PATTERNS = [
  'stream (?:was )?interrupted',
  'unable to forward upstream stream',
];

const DEFAULT_CONFIG = {
  /** 总开关（/auto-continue off 可在运行时覆盖，见 state.enabled）。 */
  enabled: true,
  /** 纯插件子任务提示协议，预算独立于 Stop；不是原生工具重提 API。 */
  childRetryEnabled: true,
  childRetryDelaySec: 5,
  childRetryMaxAttempts: 10,
  childRetryMaxAgeSec: 0,
  /** 历史兼容设置，当前纯插件不安装客户端补丁；仅精确 0.18.3 客户端补丁支持：terminal 抛出的失败均可发起新的继续回合，仍受取消与安全守卫限制。 */
  terminalRetryEnabled: true,
  /** 线性退避基础步长（秒）：第 n 次等待 n 倍，默认 5/10/15/…/50 秒，最多 10 次。 */
  terminalRetryDelaySec: 5,
  terminalRetryMaxAttempts: 10,
  /** 续跑链龄上限（秒）：0 表示不按链龄过期；显式正值启用上限。 */
  terminalRetryMaxAgeSec: 0,
  /** 同一会话最多自动继续次数（用户新输入后重置）。 */
  maxRetries: 10,
  /** 未显式配置时跟随 maxRetries；显式值可更严格地限制重复错误。 */
  loopGuardRepeats: 10,
  /** 首次重试前冷却秒数，之后按 cooldownFactor 递增。 */
  cooldownBaseSec: 10,
  cooldownFactor: 2,
  /** 冷却上限秒数（须小于 hooks.json 的 timeoutMs/1000）。 */
  cooldownMaxSec: 60,
  /** 临时性错误的继续指令。可用占位符：{count} {maxRetries} {remaining} {message} */
  continueText:
    '上一轮回复因系统繁忙或网络错误中断（这是临时性故障，不是用户主动停止）。' +
    '请从中断处继续完成任务，不要重复已完成的工作；如上一步操作结果未知，先确认状态再继续。',
  /** 输出截断的恢复指令。 */
  truncationContinueText:
    '上一条回复疑似在输出中途被截断。请接着已生成的内容继续输出，' +
    '从中断处往下写，不要重复任何已经生成的内容。',
  /** 空响应的恢复指令。 */
  emptyContinueText:
    '上一轮回复内容为空（可能是服务临时异常）。请继续完成任务并给出正常回复。',
  /** 仅当最后一条消息短于该长度时才做完整错误匹配（错误横幅都很短）。 */
  maxErrorLength: 500,
  /** 消息不长于该值时视为纯错误横幅，命中关键词即可判定。 */
  bannerMaxLength: 80,
  /** 更长的消息要求错误关键词覆盖率达到该比例才判定为故障，
   *  正常回答里顺带提到「系统繁忙」时覆盖率极低，不会误触发。 */
  minErrorCoverage: 0.2,
  /** 输出截断判定的最小消息长度（过短的回复即使有未闭合代码块也多半是完整的）。 */
  minTruncationLength: 300,
  /** 是否启用输出截断 / 悬空结尾恢复。 */
  truncationGuard: true,
  /** 是否启用空响应重试。 */
  emptyResponseRetry: true,
  /** 是否扫描 transcript 中最后一条 assistant 消息作为兜底。 */
  scanTranscript: true,
  /** debug: 把钩子原始输入 dump 到数据目录 last-input.json。 */
  debug: false,
  /** 永久性错误关键词（正则，优先于临时性判定）。 */
  permanentPatterns: [
    // 400 多为上游网关抖动（loop detected / 请求被回环转发），按临时故障重试。
    '\\b40[13]\\b',
    'unauthorized', 'unauthorised', 'forbidden', 'authentication', 'authenticat',
    'invalid[_ -]?api[_ -]?key', 'api[_ -]?key', 'apikey', 'credential', '鉴权', '认证失败', '凭证', '无效的密钥',
    'insufficient (balance|funds|quota)', 'insufficient_quota', '余额不足', '欠费', '余额已不足',
    'billing', 'payment required', 'quota exceeded', 'quota has been exceeded',
    '配额(不足|已用|用尽)', '免费额度',
    'model not found', 'unknown model', 'model[_ -]?not[_ -]?exist', 'no such model', '模型不存在',
    '无可用模型', 'access denied', 'permission denied',
    'context[_ -]length', 'prompt (is )?too long', 'maximum context',
    '上下文(超|过|长度)', '输入过长', 'token limit', 'too many tokens',
  ],
  /** 临时性错误关键词（正则，命中则自动继续）。 */
  transientPatterns: [
    '当前系统繁忙', '系统繁忙', '服务器繁忙', '服务繁忙', '稍后再试', '请切换模型', '过载', '繁忙，请',
    'overloaded', 'over capacity', 'temporar', 'try again later', 'please retry', 'please try again',
    'rate[- _]?limit', 'too many requests', '\\b429\\b', '限流', '请求过于频繁',
    '\\b50[0234]\\b', 'bad gateway', 'service unavailable', 'gateway timeout',
    'internal server error', 'upstream error',
    // 上游网关把请求回环转发 / 上游渠道抖动：不是用户可修的错误，必须重试。
    'loop detected', 'looped back', 'request loop', 'ext-channel', 'channel (unavailable|error)',
    'upstream request failed', 'upstream (connection|timeout)', 'proxy error',
    'time[- _]?out', 'timed ?out', '超时',
    'econnreset', 'econnrefused', 'econnaborted', 'etimedout', 'enotfound', 'ehostunreach', 'enetunreach',
    'socket hang up', 'fetch failed',
    'network error', 'connection (error|reset|closed|interrupted)', '网络错误', '网络异常', '网络连接',
    '连接中断', '连接失败', '请求失败',
    'stream (error|ended unexpectedly|closed)', ...UPSTREAM_STREAM_PATTERNS,
    'sse error', 'request failed',
  ],
};

/** transcript 讨论判定 / 长消息尾部判定共用的严格标记。 */
const STRICT_PATTERNS = [
  '当前系统繁忙', '系统繁忙', 'api error', 'internal server error', 'overloaded',
  'rate limit', 'service unavailable', 'bad gateway', 'network error',
  'loop detected', 'looped back', 'upstream request failed',
];

// ---------------------------------------------------------------------------
// 数据目录 / 配置 / 状态
// ---------------------------------------------------------------------------

function dataDir() {
  if (process.env.ZCODE_PLUGIN_DATA) return process.env.ZCODE_PLUGIN_DATA;
  return path.join(os.homedir(), '.zcode', 'auto-resume');
}

function loadConfig() {
  const config = { ...DEFAULT_CONFIG };
  let user = {};
  try {
    const file = path.join(dataDir(), 'config.json');
    if (fs.existsSync(file)) user = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!user || typeof user !== 'object' || Array.isArray(user)) user = {};
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (user[key] !== undefined) config[key] = user[key];
    }
  } catch {
    // 配置损坏时退回默认值
  }
  if (user.loopGuardRepeats === undefined) config.loopGuardRepeats = config.maxRetries;
  return config;
}

function loadState() {
  try {
    const file = path.join(dataDir(), 'state.json');
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // 状态损坏时重新开始
  }
  return { sessions: {}, pausedUntil: 0, enabled: null, customMessage: '' };
}

function saveState(state) {
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  // 只保留最近 24h 活跃、至多 50 个会话，防止状态文件无限增长
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const entries = Object.entries(state.sessions || {})
    .filter(([, v]) => (v.updatedAt || 0) >= cutoff)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, 50);
  state.sessions = Object.fromEntries(entries);
  const file = path.join(dir, 'state.json');
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function stopPendingDir() {
  return path.join(dataDir(), 'stop-pending');
}

function stopKey(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function stopLeasePath(sessionId) {
  return path.join(stopPendingDir(), `${stopKey(sessionId)}.json`);
}

function stopEpochPath(scope) {
  return path.join(stopPendingDir(), `${scope === 'global' ? 'global' : stopKey(scope)}.epoch.json`);
}

function readStopLease(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && Number.isInteger(value.pid) && typeof value.token === 'string' ? value : null;
  } catch { return null; }
}

function readStopEpoch(scope) {
  try {
    const value = JSON.parse(fs.readFileSync(stopEpochPath(scope), 'utf8'));
    return typeof value?.token === 'string' ? value.token : '';
  } catch { return ''; }
}

function writeStopEpoch(scope) {
  const file = stopEpochPath(scope);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ token: randomUUID() }), { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function stopLockDir(key) {
  return path.join(stopPendingDir(), `${stopKey(key)}.lock`);
}

function tryReapStopLock(directory) {
  let stat;
  try { stat = fs.statSync(directory); } catch (error) { return error.code === 'ENOENT'; }
  if (Date.now() - stat.mtimeMs < 30_000) return false;
  let owner;
  try { owner = JSON.parse(fs.readFileSync(path.join(directory, 'owner.json'), 'utf8')); } catch { owner = null; }
  if (owner && Date.now() - Number(owner.createdAt || 0) < 30_000 && pidAlive(owner.pid)) return false;
  const stale = `${directory}.stale.${randomUUID()}`;
  try { fs.renameSync(directory, stale); } catch { return false; }
  fs.rmSync(stale, { recursive: true, force: true });
  return true;
}

function withStopLocks(keys, action) {
  const ordered = [...new Set(keys)].sort();
  const release = [];
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  try {
    for (const key of ordered) {
      const directory = stopLockDir(key);
      fs.mkdirSync(path.dirname(directory), { recursive: true });
      const token = randomUUID();
      const deadline = Date.now() + 5000;
      while (true) {
        try {
          fs.mkdirSync(directory);
          fs.writeFileSync(path.join(directory, 'owner.json'), JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), { flag: 'wx' });
          release.push({ directory, token });
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          tryReapStopLock(directory);
          if (Date.now() >= deadline) throw new Error('Stop 状态锁超时；按 fail-closed 忽略本次续跑');
          Atomics.wait(sleeper, 0, 0, 8);
        }
      }
    }
    return action();
  } finally {
    for (const item of release.reverse()) {
      try {
        const owner = JSON.parse(fs.readFileSync(path.join(item.directory, 'owner.json'), 'utf8'));
        if (owner.token === item.token) fs.rmSync(item.directory, { recursive: true, force: true });
      } catch { /* Stale-lock recovery handles an incomplete owner record. */ }
    }
  }
}

function stopGeneration(sessionId) {
  return { global: readStopEpoch('global'), session: readStopEpoch(`session:${sessionId}`) };
}

function sameStopGeneration(left, right) {
  return left.global === right.global && left.session === right.session;
}

function currentStopLeaseLocked(sessionId) {
  const file = stopLeasePath(sessionId);
  const lease = readStopLease(file);
  if (!lease) return null;
  if (lease.expiresAt > Date.now() && pidAlive(lease.pid)) return { file, ...lease };
  try { fs.unlinkSync(file); } catch {}
  return null;
}

function createStopLeaseLocked(sessionId, ttlMs) {
  if (currentStopLeaseLocked(sessionId)) return null;
  const file = stopLeasePath(sessionId);
  const lease = { pid: process.pid, token: randomUUID(), createdAt: Date.now(), expiresAt: Date.now() + ttlMs };
  const fd = fs.openSync(file, 'wx');
  try { fs.writeFileSync(fd, JSON.stringify(lease)); } finally { fs.closeSync(fd); }
  return { file, ...lease };
}

function releaseStopLeaseLocked(lease) {
  try { if (readStopLease(lease.file)?.token === lease.token) fs.unlinkSync(lease.file); } catch {}
}

function invalidateStopLease(sessionId) {
  return withStopLocks(['global', `session:${sessionId}`], () => {
    writeStopEpoch(`session:${sessionId}`);
    try { fs.unlinkSync(stopLeasePath(sessionId)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  });
}

function invalidateAllStopLeases() {
  return withStopLocks(['global'], () => {
    writeStopEpoch('global');
    try {
      for (const entry of fs.readdirSync(stopPendingDir(), { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.json') && !entry.name.endsWith('.epoch.json')) fs.unlinkSync(path.join(stopPendingDir(), entry.name));
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  });
}

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.appendFileSync(path.join(dataDir(), 'auto-continue.log'), line + '\n');
  } catch {
    // 日志失败不影响主流程
  }
  process.stderr.write(line + '\n');
}

// ---------------------------------------------------------------------------
// 输入归一化：同时兼容 ZCode 驼峰与 Claude Code 风格下划线字段
// ---------------------------------------------------------------------------

function normalizeInput(raw) {
  const pick = (...keys) => {
    for (const key of keys) {
      if (raw[key] !== undefined && raw[key] !== null) return raw[key];
    }
    return undefined;
  };
  return {
    event: String(pick('hook_event_name', 'hookEventName') || ''),
    sessionId: String(pick('session_id', 'sessionId', 'conversation_id', 'conversationId') || 'unknown'),
    transcriptPath: String(pick('transcript_path', 'transcriptPath') || ''),
    stopHookActive: Boolean(pick('stop_hook_active', 'stopHookActive')),
    // responseText / responsePreview 为部分 ZCode 版本的实测字段，responsePreview 可能被截断
    lastMessage: String(pick('last_assistant_message', 'lastAssistantMessage', 'responseText', 'responsePreview') ?? ''),
    prompt: String(pick('prompt', 'userPrompt', 'promptText') ?? ''),
    inputSource: String(pick('inputSource', 'input_source') ?? ''),
  };
}

// ---------------------------------------------------------------------------
// 错误分类
// ---------------------------------------------------------------------------

function compile(patterns) {
  return patterns.map((source) => {
    try {
      return new RegExp(source, 'i');
    } catch {
      return null; // 用户填写的正则无效时跳过
    }
  }).filter(Boolean);
}

function anyMatch(regexes, text) {
  return regexes.some((re) => re.test(text));
}

/** 所有命中片段去重后的总长度占消息长度的比例。 */
function matchRatio(patterns, message) {
  const spans = [];
  for (const re of patterns) {
    const global = new RegExp(re.source, 'gi');
    let match;
    while ((match = global.exec(message)) !== null) {
      spans.push([match.index, match.index + match[0].length]);
      if (match.index === global.lastIndex) global.lastIndex += 1;
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let lastEnd = -1;
  for (const [start, end] of spans) {
    if (start >= lastEnd) {
      covered += end - start;
      lastEnd = end;
    } else if (end > lastEnd) {
      covered += end - lastEnd;
      lastEnd = end;
    }
  }
  return covered / message.length;
}

/**
 * 文本错误分类。返回 'transient' | 'permanent' | null（null = 不是错误）。
 * 永久性判定优先：带强信号（401 / 配额 / 模型不存在等）的消息即使含
 * 「稍后再试」也不重试；其余含临时性关键词的视为可恢复错误。
 */
function classifyText(text, config) {
  const message = String(text || '').trim();
  if (!message) return null;

  if (message.length > config.maxErrorLength) {
    // 长消息只认「以严格错误横幅结尾」，避免把讨论错误的正常回答误判为失败
    const tail = message.slice(-120);
    return anyMatch(compile(STRICT_PATTERNS), tail) ? 'transient' : null;
  }

  if (anyMatch(compile(config.permanentPatterns), message)) return 'permanent';
  if (anyMatch(compile(config.transientPatterns), message)) {
    // 短消息视为纯错误横幅；较长消息要求关键词覆盖率达标，
    // 防止正常回答中引用/讨论错误关键词（如「系统繁忙」）被误判为故障
    if (message.length <= config.bannerMaxLength) return 'transient';
    if (matchRatio(compile(config.transientPatterns), message) >= config.minErrorCoverage) return 'transient';
  }
  return null;
}

/** 输出截断判定：未闭合代码块 / 尾部省略号 / 悬空开括号或冒号。 */
function classifyTruncation(text, config) {
  if (!config.truncationGuard) return null;
  const trimmed = String(text || '').trimEnd();
  if (trimmed.length < config.minTruncationLength) return null;
  const fences = (trimmed.match(/```/g) || []).length;
  if (fences % 2 === 1) return 'truncation';
  if (/(\.\.\.|…)\s*$/.test(trimmed)) return 'truncation';
  if (/[:：(\[{【]\s*$/.test(trimmed)) return 'truncation';
  return null;
}

/**
 * 兜底：取 transcript 中最后一条 assistant 条目。
 * 有文本 → 按同样规则分类；无文本 → 'empty'（配合空响应重试）。
 * 只看最后一条，不回溯更早回合，避免旧错误误触发。
 */
function inspectTranscript(transcriptPath, config) {
  if (!config.scanTranscript || !transcriptPath) return null;
  try {
    const lines = fs.readFileSync(transcriptPath, 'utf8').trimEnd().split('\n');
    let lastAssistantText = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      const message = entry.message || entry;
      const role = message.role || entry.type;
      if (role !== 'assistant') continue;
      const content = message.content;
      if (typeof content === 'string') lastAssistantText = content;
      else if (Array.isArray(content)) {
        lastAssistantText = content
          .filter((part) => part && part.type === 'text' && part.text)
          .map((part) => part.text)
          .join(' ');
      }
      break; // 只看最后一条 assistant 条目
    }
    if (lastAssistantText === null) return null; // transcript 里没有 assistant 条目，保守放行
    if (!lastAssistantText.trim()) return config.emptyResponseRetry ? 'empty' : null;
    return classifyText(lastAssistantText, config);
  } catch {
    return null; // transcript 不可读时保守放行
  }
}

/**
 * 误报防护：用户最近的提问若在讨论这类错误（如「为什么总报系统繁忙」），
 * 模型回答里出现关键词属于正常解释，不应自动继续。transcript 结构未知，
 * 解析失败时返回 false（放行继续判定）。
 */
function userDiscussingError(transcriptPath) {
  if (!transcriptPath) return false;
  try {
    const lines = fs.readFileSync(transcriptPath, 'utf8').trimEnd().split('\n');
    let lastUserText = '';
    for (const line of lines) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const message = entry.message || entry;
      const role = message.role || entry.type;
      if (role !== 'user') continue;
      const content = message.content;
      if (typeof content === 'string') lastUserText = content;
      else if (Array.isArray(content)) {
        lastUserText = content
          .filter((part) => part && part.type === 'text' && part.text)
          .map((part) => part.text)
          .join(' ');
      }
    }
    if (!lastUserText) return false;
    const discussionPatterns = [...STRICT_PATTERNS, ...UPSTREAM_STREAM_PATTERNS,
      '繁忙', '限流', '超时', '\\b429\\b', '重试', '稍后再试'];
    return anyMatch(compile(discussionPatterns), lastUserText);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 钩子输出
// ---------------------------------------------------------------------------

function stopContinue(reason) {
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}

function blockPrompt(reply) {
  // UserPromptSubmit 直连命令：不调用模型，直接把结果作为回合反馈
  process.stdout.write(JSON.stringify({ continue: false, reason: reply }));
}

// ---------------------------------------------------------------------------
// /auto-continue 直连命令
// ---------------------------------------------------------------------------

const COMMAND_PREFIXES = ['/auto-continue', 'AUTOCONTINUE_DIRECT:'];

function parseDurationMs(text) {
  if (text === undefined || text === null || String(text).trim() === '') return null;
  const match = /^(\d+)\s*([smhd]?)$/i.exec(String(text).trim());
  if (!match) return null;
  const value = Number(match[1]);
  const unit = (match[2] || 'm').toLowerCase();
  const scale = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }[unit];
  return Math.min(value * scale, 30 * 24 * 60 * 60 * 1000); // 上限 30 天
}

function formatDuration(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return `${Math.round(ms / 1000)} 秒`;
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ''}`;
  return `${Math.floor(hours / 24)} 天`;
}

function advanceTerminalRetryReset(state) {
  const previousResetAt = Number.isFinite(state.terminalRetryResetAt) ? state.terminalRetryResetAt : 0;
  state.terminalRetryResetAt = Math.max(Date.now(), previousResetAt + 1);
}

function stateEnabled(state, config) {
  if (state.enabled === false) return false;
  if ((state.pausedUntil || 0) > Date.now()) return false;
  return config.enabled !== false;
}

function freshTerminalStatuses() {
  const dir = path.join(dataDir(), 'terminal-status');
  const now = Date.now();
  const records = [];
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const record = JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf8'));
        if (typeof record?.sessionId !== 'string' || !record.sessionId || !Number.isFinite(record.updatedAt)) continue;
        if (!Number.isInteger(record.pid) || record.pid <= 0 || !Number.isInteger(record.attempts) || record.attempts < 0) continue;
        if (typeof record.active !== 'boolean') continue;
        if (record.updatedAt > now || now - record.updatedAt >= 60 * 60 * 1000) continue;
        records.push(record);
      } catch {
        // 单个损坏 / 正在替换的状态文件不影响其他记录。
      }
    }
  } catch {
    // 没有运行记录不代表客户端已安装或加载 terminal 补丁。
  }
  return records.sort((a, b) => b.updatedAt - a.updatedAt);
}

function describeStatus(state, config) {
  const lines = [];
  if (state.enabled === false) lines.push('已手动关闭（/auto-continue on 可重新开启）');
  else if ((state.pausedUntil || 0) > Date.now()) {
    lines.push(`已暂停，${new Date(state.pausedUntil).toLocaleString()} 自动恢复（还有 ${formatDuration(state.pausedUntil - Date.now())}）`);
  } else lines.push('运行中');
  lines.push(`自定义继续消息: ${state.customMessage ? `「${state.customMessage}」` : '未设置（使用默认）'}`);
  const sessions = Object.entries(state.sessions || {});
  lines.push(`Stop 钩子会话记录 ${sessions.length} 条:`);
  for (const [id, s] of sessions.slice(0, 10)) {
    lines.push(`  ${id.slice(0, 12)}…  Stop 连续继续 ${s.count} 次 / 重复错误 ${s.repeats} 次  (${new Date(s.updatedAt).toLocaleString()})`);
  }
  lines.push(`Terminal retry 设置: terminalRetryEnabled=${config.terminalRetryEnabled} / ` +
    `terminalRetryDelaySec=${config.terminalRetryDelaySec} / terminalRetryMaxAttempts=${config.terminalRetryMaxAttempts} / ` +
    `terminalRetryMaxAgeSec=${config.terminalRetryMaxAgeSec}`);
  const terminalRetryAttempts = Math.max(0, Math.min(20, Math.floor(Number(config.terminalRetryMaxAttempts) || 0)));
  const terminalRetryStep = Math.max(100, Math.min(60000, Number(config.terminalRetryDelaySec) * 1000 || 5000)) / 1000;
  const terminalRetryDelays = Array.from({ length: terminalRetryAttempts },
    (_, index) => terminalRetryStep * (index + 1)).join('/');
  const terminalRetryAge = Number(config.terminalRetryMaxAgeSec) > 0
    ? `上限 ${Math.max(5, Math.min(3600, Number(config.terminalRetryMaxAgeSec)))}s` : '不限（0）';
  lines.push(`Terminal retry 策略: 最多 ${terminalRetryAttempts} 次 / 等待 ${terminalRetryDelays}s / ` +
    `链龄${terminalRetryAge} / 成功即结束（仍受取消与安全守卫限制）`);
  const terminalStatuses = freshTerminalStatuses();
  lines.push(`Terminal retry 运行记录（最近 1 小时，不代表已安装或加载补丁）: ${terminalStatuses.length} 条`);
  for (const record of terminalStatuses) {
    lines.push(`  sessionId=${record.sessionId} pid=${record.pid} attempts=${record.attempts} active=${record.active} ` +
      `updatedAt=${record.updatedAt} startedAt=${record.startedAt} failedTurnId=${record.failedTurnId} ` +
      `pendingAt=${record.pendingAt} reason=${record.reason}`);
  }
  return lines.join('\n');
}

async function cancelChildAfterSharedSave(action) {
  try {
    await controlChild(dataDir(), action);
    return '';
  } catch {
    log('[child-control] child 存储不可用；共享取消信号已保存');
    return '；child 控制存储不可用，共享取消信号已保存，请查看 child-status';
  }
}

async function runCommand(argsText, state) {
  const tokens = String(argsText || '').trim().split(/\s+/).filter(Boolean);
  const [command, ...rest] = tokens;
  const subArgs = rest.join(' ');
  const usage =
    '用法: /auto-continue on | off [时长] | pause [时长] | resume | status | reset | msg <文本> | msg clear\n' +
    '子任务: child-status | child-reset | child on | child off\n' +
    '时长格式: 45s / 30m / 2h / 1d，纯数字按分钟';

  switch ((command || 'status').toLowerCase()) {
    case 'on':
    case 'resume':
    case 'start': {
      state.enabled = true;
      state.pausedUntil = 0;
      saveState(state);
      return 'auto-continue 已开启';
    }
    case 'off':
    case 'pause':
    case 'stop': {
      const durationMs = rest.length ? parseDurationMs(rest[0]) : null;
      if (rest.length && durationMs === null) return usage;
      if (durationMs !== null) {
        state.enabled = true;
        state.pausedUntil = Date.now() + durationMs;
        invalidateAllStopLeases();
        advanceTerminalRetryReset(state);
        saveState(state);
        const warning = await cancelChildAfterSharedSave('cancel-all');
        return `auto-continue 已暂停 ${formatDuration(durationMs)}，到期自动恢复${warning}`;
      }
      state.enabled = false;
      state.pausedUntil = 0;
      invalidateAllStopLeases();
      advanceTerminalRetryReset(state);
      saveState(state);
      const warning = await cancelChildAfterSharedSave('cancel-all');
      return 'auto-continue 已关闭（/auto-continue on 重新开启）' + warning;
    }
    case 'status': {
      const config = loadConfig();
      return (await describeChildStatus(dataDir())) + '\n\n' + describeStatus(state, config);
    }
    case 'child-status':
      return describeChildStatus(dataDir());
    case 'child-reset':
      await controlChild(dataDir(), 'reset');
      return '子任务重试预算已清零，待发重试提示已取消；Stop 计数不变';
    case 'child': {
      const action = subArgs.toLowerCase();
      if (action !== 'on' && action !== 'off') return usage;
      await controlChild(dataDir(), action);
      return action === 'on' ? '子任务重试协议已开启（不会复活旧等待）' : '子任务重试协议已关闭，待发重试提示已取消';
    }
    case 'reset': {
      state.sessions = {};
      invalidateAllStopLeases();
      advanceTerminalRetryReset(state);
      saveState(state);
      const warning = await cancelChildAfterSharedSave('reset');
      return (warning ? 'Stop 重试计数已清零；已保存子任务重置与取消信号' :
        '所有会话的 Stop 与子任务重试计数已清零；已发出待续链取消信号') + warning;
    }
    case 'msg':
    case 'message': {
      if (!subArgs) return '当前自定义继续消息: ' + (state.customMessage ? `「${state.customMessage}」` : '未设置（使用默认）') + '\n设置: /auto-continue msg <文本>；清除: /auto-continue msg clear';
      if (subArgs.toLowerCase() === 'clear') {
        state.customMessage = '';
        saveState(state);
        return '自定义继续消息已清除，恢复默认';
      }
      state.customMessage = subArgs;
      saveState(state);
      return `自定义继续消息已设置为「${subArgs}」`;
    }
    case 'help':
    case '-h':
    case '--help':
      return usage;
    default:
      return `未知子命令「${command}」。\n${usage}`;
  }
}

function isCommandPrompt(prompt) {
  const trimmed = String(prompt || '').trim();
  for (const prefix of COMMAND_PREFIXES) {
    if (trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
      return trimmed.slice(prefix.length).trim();
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Stop 主流程
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cooldownMs(count, config) {
  const secs = Math.min(
    config.cooldownBaseSec * Math.pow(config.cooldownFactor, count - 1),
    config.cooldownMaxSec,
  );
  return Math.round(secs * 1000);
}

function fillTemplate(template, { count, config, errorText }) {
  return template
    .replaceAll('{count}', String(count))
    .replaceAll('{maxRetries}', String(config.maxRetries))
    .replaceAll('{remaining}', String(Math.max(config.maxRetries - count, 0)))
    .replaceAll('{message}', (errorText || '').slice(0, 200));
}

async function handleStop(input, config, generationAtStart) {
  const sessionId = input.sessionId;
  const stopLocks = ['global', `session:${sessionId}`];
  const initial = withStopLocks(stopLocks, () => ({
    generation: generationAtStart || stopGeneration(sessionId),
    currentGeneration: stopGeneration(sessionId),
    pending: currentStopLeaseLocked(sessionId),
  }));
  if (!sameStopGeneration(initial.generation, initial.currentGeneration)) {
    log(`[cancel] session=${sessionId} Stop 事件已被更新输入或控制命令过期，忽略旧失败`);
    return;
  }
  if (initial.pending) {
    log(`[dedupe] session=${sessionId} 已有待发 Stop 续跑，跳过重复调度`);
    return;
  }

  // —— 分类：文本错误 → 截断 → transcript 兜底 ——
  const lastMessage = input.lastMessage;
  let verdict = classifyText(lastMessage, config);
  if (!verdict && lastMessage.trim()) verdict = classifyTruncation(lastMessage, config);
  if (!verdict) verdict = inspectTranscript(input.transcriptPath, config);

  if (!verdict) {
    withStopLocks(stopLocks, () => {
      writeStopEpoch(`session:${sessionId}`);
      try { fs.unlinkSync(stopLeasePath(sessionId)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const freshState = loadState();
      const freshSession = freshState.sessions?.[sessionId];
      if (freshSession && (freshSession.count > 0 || freshSession.repeats > 0)) {
        freshSession.count = 0;
        freshSession.repeats = 0;
        freshSession.lastHash = '';
        freshSession.updatedAt = Date.now();
        saveState(freshState);
        log(`[reset] session=${sessionId} 回合正常结束，重试计数清零`);
      }
    });
    return;
  }

  if (verdict === 'permanent') {
    withStopLocks(stopLocks, () => {
      writeStopEpoch(`session:${sessionId}`);
      try { fs.unlinkSync(stopLeasePath(sessionId)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const freshState = loadState();
      const freshSession = (freshState.sessions[sessionId] ||= { count: 0, repeats: 0, lastHash: '', updatedAt: 0 });
      freshSession.count = 0;
      freshSession.repeats = 0;
      freshSession.updatedAt = Date.now();
      saveState(freshState);
    });
    log(`[skip] session=${sessionId} 永久性错误，不自动继续：${lastMessage.slice(0, 120)}`);
    return;
  }

  // 讨论防护只适用于文本类错误（截断 / 空响应不需要）
  if (verdict === 'transient' && userDiscussingError(input.transcriptPath)) {
    log(`[skip] session=${sessionId} 用户正在讨论错误，回答关键词不是故障，不自动继续`);
    return;
  }

  const errorText = verdict === 'empty'
    ? '(assistant 回复为空)'
    : (lastMessage.trim() || '(assistant 消息为空，transcript 中检测到错误)');
  const hash = Buffer.from(errorText).toString('base64').slice(0, 64);
  const waitBase = config;
  let reservation;
  try {
    reservation = withStopLocks(stopLocks, () => {
      if (!sameStopGeneration(initial.generation, stopGeneration(sessionId))) return { reason: 'cancelled' };
      if (currentStopLeaseLocked(sessionId)) return { reason: 'duplicate' };
      const freshState = loadState();
      const freshConfig = loadConfig();
      if (!stateEnabled(freshState, freshConfig)) return { reason: 'disabled' };
      const freshSession = (freshState.sessions[sessionId] ||= { count: 0, repeats: 0, lastHash: '', updatedAt: 0 });
      if (freshSession.count >= freshConfig.maxRetries) return { reason: 'budget' };
      const repeats = hash === freshSession.lastHash ? freshSession.repeats + 1 : 1;
      if (repeats > freshConfig.loopGuardRepeats) return { reason: 'loop' };
      const nextCount = freshSession.count + 1;
      const wait = cooldownMs(nextCount, freshConfig);
      const lease = createStopLeaseLocked(sessionId, wait + 120_000);
      freshSession.count = nextCount;
      freshSession.repeats = repeats;
      freshSession.lastHash = hash;
      freshSession.updatedAt = Date.now();
      try { saveState(freshState); }
      catch (error) { releaseStopLeaseLocked(lease); throw error; }
      return { lease, count: nextCount, wait, config: freshConfig };
    });
  } catch (error) {
    log(`[skip] session=${sessionId} 无法安全登记 Stop 续跑，按 fail-closed 放弃：${error.message}`);
    return;
  }
  if (!reservation.lease) {
    const messages = {
      cancelled: '等待期间检测到新输入、暂停或重置',
      duplicate: '另一个 Stop 进程已取得续跑租约',
      disabled: 'auto-continue 已关闭或暂停',
      budget: '自动继续预算已耗尽',
      loop: '相同错误重复守卫已触发',
    };
    log(`[skip] session=${sessionId} ${messages[reservation.reason] || '未取得 Stop 续跑租约'}`);
    return;
  }

  const { lease, count, wait, config: scheduledConfig } = reservation;
  log(`[continue] session=${sessionId} 第 ${count}/${scheduledConfig.maxRetries} 次自动继续（${verdict}），` +
      `冷却 ${Math.round(wait / 1000)}s，内容：${errorText.slice(0, 120)}`);
  await sleep(wait);

  try {
    withStopLocks(stopLocks, () => {
      if (!sameStopGeneration(initial.generation, stopGeneration(sessionId))) {
        log(`[cancel] session=${sessionId} 等待期间收到新输入、关闭、暂停或重置，忽略旧 Stop 结果`);
        releaseStopLeaseLocked(lease);
        return;
      }
      const current = currentStopLeaseLocked(sessionId);
      if (!current || current.token !== lease.token) {
        log(`[cancel] session=${sessionId} 等待期间 Stop 租约已失效，忽略旧结果`);
        return;
      }
      const freshState = loadState();
      const freshConfig = loadConfig();
      if (!stateEnabled(freshState, freshConfig) || freshState.sessions?.[sessionId]?.count !== count
        || count > freshConfig.maxRetries) {
        log(`[cancel] session=${sessionId} 等待期间已关闭、暂停或重置，忽略旧 Stop 结果`);
        releaseStopLeaseLocked(lease);
        return;
      }
      const template = verdict === 'truncation' ? freshConfig.truncationContinueText
        : verdict === 'empty' ? freshConfig.emptyContinueText
        : (freshState.customMessage || freshConfig.continueText);
      stopContinue(fillTemplate(template, { count, config: freshConfig, errorText }));
      releaseStopLeaseLocked(lease);
    });
  } catch (error) {
    log(`[error] session=${sessionId} 发出 Stop 续跑失败：${error.message}`);
    try { withStopLocks(stopLocks, () => releaseStopLeaseLocked(lease)); } catch {}
  }
}

// ---------------------------------------------------------------------------
// 手动 CLI（与 /auto-continue 命令共用逻辑）
// ---------------------------------------------------------------------------

async function runCli(argv) {
  const commands = new Set(['status', 'on', 'resume', 'start', 'off', 'pause', 'stop',
    'msg', 'message', 'reset', 'child-status', 'child-reset', 'child', 'help']);
  if (!commands.has((argv[0] || '').toLowerCase())) return false;
  try {
    console.log(await runCommand(argv.join(' '), loadState()));
  } catch {
    console.error('控制命令未完成：状态保存失败或 child 控制存储不可用，请检查目录权限与 child-status。');
    process.exitCode = 1;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

async function main() {
  // 手动 CLI 模式：node auto-continue.mjs status|on|off|pause|resume|msg|reset
  const cliArgs = process.argv.slice(2).filter((a) => a && !a.startsWith('-'));
  if (cliArgs.length && await runCli(cliArgs)) return;

  const raw = readStdin();
  let rawInput = {};
  if (raw.trim()) {
    try {
      rawInput = JSON.parse(raw);
    } catch {
      log('[error] 钩子输入不是合法 JSON，忽略本次事件');
      return;
    }
  }
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return;
  const input = normalizeInput(rawInput);
  const stopGenerationAtStart = input.event === 'Stop'
    ? withStopLocks(['global', `session:${input.sessionId}`], () => stopGeneration(input.sessionId)) : null;
  const config = loadConfig();
  const state = loadState();

  // 工具事件不转储原始输入：child 状态仅保存有界标识和哈希，不落盘子任务正文/错误。
  const toolEvent = input.event === 'PostToolUse' || input.event === 'PostToolUseFailure';
  if (config.debug && !toolEvent) {
    try {
      fs.mkdirSync(dataDir(), { recursive: true });
      fs.writeFileSync(path.join(dataDir(), 'last-input.json'), JSON.stringify({ at: new Date().toISOString(), raw: rawInput }, null, 2));
    } catch {
      // dump 失败不影响主流程
    }
  }

  try {
    const injectContext = (text) => {
      if (!text) return;
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: input.event, additionalContext: text },
      }));
    };
    if (input.event === 'SessionStart') {
      injectContext(await childPolicyContext(dataDir()));
      return;
    }
    if (toolEvent) {
      injectContext(await handleChildTool(rawInput, dataDir()));
      return;
    }
    if (input.event === 'UserPromptSubmit') {
      const commandArgs = isCommandPrompt(input.prompt);
      if (commandArgs !== null) {
        log(`[command] /auto-continue ${commandArgs}`);
        try {
          blockPrompt(await runCommand(commandArgs, state));
        } catch {
          blockPrompt('控制命令未完成：状态保存失败或 child 控制存储不可用，请检查目录权限与 child-status；未发起任务重试。');
        }
        return;
      }
      // 历史 terminal 合成继续不是人工输入，不能补充自己的 Stop 重试预算。
      if (input.inputSource === 'auto-resume-terminal' || input.prompt.startsWith('[zcode-auto-resume:terminal]')) return;
      invalidateStopLease(input.sessionId);
      // Stop 计数独立处理，child 存储故障不能挡住旧路径的用户输入重置。
      const session = state?.sessions?.[input.sessionId];
      if (session && (session.count > 0 || session.repeats > 0)) {
        session.count = 0;
        session.repeats = 0;
        session.lastHash = '';
        session.updatedAt = Date.now();
        saveState(state);
        log(`[reset] session=${input.sessionId} 用户新输入，重试计数清零`);
      }
      try {
        await controlChild(dataDir(), 'cancel-session', input.sessionId);
      } catch {
        log(`[child-control] session=${input.sessionId} child 存储不可用，未能写入输入取消标记`);
        return;
      }
      injectContext(await childPolicyContext(dataDir()));
      return;
    }

    if (input.event === 'Stop') {
      if (!stateEnabled(state, config)) {
        log(`[skip] auto-continue 当前处于关闭/暂停状态`);
        return;
      }
      await handleStop(input, config, stopGenerationAtStart);
    }
  } catch (error) {
    log(`[error] 处理 ${input.event || '未知事件'} 失败：${error && error.stack || error}`);
    // 任何异常都放行，绝不阻塞会话
  }
}

main().catch(() => process.exit(0));
