import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { childSettings, buildChildPolicy, reduceChildEvent } from './child-retry.mjs';
import { isPlatformRestricted } from './restrictions.mjs';

// No input, prompt, error, raw identity, or helper context is persisted here.
const LIMIT = 64;
const MAX_CHAINS = 256;
const MAX_JSON_BYTES = 256 * 1024;
const LOCK_WAIT_MS = 750;
const POLL_MS = 50;
const HASH = /^[a-f0-9]{64}$/;
const TOKEN = /^(?:0|[a-f0-9-]{36})$/;
const TOOLS = new Map([
  ['Agent', 'Agent'], ['Task', 'Task'], ['SendMessage', 'SendMessage'],
  ['functions.Agent', 'Agent'], ['functions.Task', 'Task'], ['functions.SendMessage', 'SendMessage'],
]);
const REASONS = new Set(['none', 'off', 'reset', 'cancel-all', 'cancel-session', 'interrupt',
  'permission', 'user-cancel', 'busy', 'restricted', 'success', 'disabled', 'configuration', 'expired', 'generation']);
const hash = (text) => createHash('sha256').update(text).digest('hex');
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const integer = (value, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= 0 && value <= max;
const pick = (value, ...keys) => keys.map((key) => value?.[key]).find((item) => item !== undefined && item !== null);
const childDir = (dir) => path.join(dir, 'child');
const controlsFile = (root) => path.join(root, 'controls.json');
const sessionFile = (root, id) => path.join(root, 'sessions', `${id}.json`);
const chainFile = (root, session, id) => path.join(root, 'chains', session, `${id}.json`);

function fail() { throw new Error('Child storage unavailable'); }
function requireValue(condition) { if (!condition) fail(); }
function hashes(value) {
  return Array.isArray(value) && value.length <= LIMIT && value.every((item) => typeof item === 'string' && HASH.test(item))
    && new Set(value).size === value.length;
}

async function readObject(file, fallback) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const stat = await handle.stat();
    requireValue(stat.isFile() && stat.size <= MAX_JSON_BYTES);
    const text = await handle.readFile('utf8');
    requireValue(Buffer.byteLength(text) <= MAX_JSON_BYTES);
    const value = JSON.parse(text);
    requireValue(object(value));
    return value;
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  } finally { await handle?.close(); }
}

async function directory(dir) {
  await fs.mkdir(dir, { recursive: true });
  const stat = await fs.lstat(dir);
  requireValue(stat.isDirectory() && !stat.isSymbolicLink());
}

async function absent(file) {
  try { await fs.lstat(file); fail(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function atomic(file, value) {
  await directory(path.dirname(file));
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}

async function withLock(dir, callback) {
  const root = childDir(dir);
  await directory(root);
  const lock = path.join(root, '.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  let owned = false;
  while (!owned) {
    try { await fs.mkdir(lock); owned = true; }
    catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= deadline) throw error;
      await sleep(Math.min(15, Math.max(1, deadline - Date.now())));
    }
  }
  try {
    // Interrupted multi-file commits and abandoned locks are never guessed away.
    await absent(path.join(root, '.transaction.json'));
    return await callback(root);
  } finally {
    if (owned) await fs.rmdir(lock);
  }
}

async function commit(root, entries) {
  const marker = path.join(root, '.transaction.json');
  await atomic(marker, { version: 1, token: randomUUID() });
  // Leave the marker behind on any partial failure: subsequent reads fail closed.
  for (const [file, value] of entries) await atomic(file, value);
  await fs.unlink(marker);
}

function defaultControls() {
  return { version: 1, enabled: true, generation: '0', resetGeneration: '0',
    lastReason: 'none', sessionIds: [], chainCount: 0 };
}

async function readControls(root) {
  let value = await readObject(controlsFile(root), null);
  if (value === null) {
    // Missing configuration may use defaults; losing a child registry must not
    // silently create fresh budgets or lose agent-to-chain associations.
    for (const name of ['sessions', 'chains']) {
      try { requireValue((await fs.readdir(path.join(root, name))).length === 0); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    value = defaultControls();
  }
  requireValue(value.version === 1 && typeof value.enabled === 'boolean' && TOKEN.test(value.generation)
    && TOKEN.test(value.resetGeneration) && REASONS.has(value.lastReason) && hashes(value.sessionIds)
    && integer(value.chainCount, MAX_CHAINS));
  return value;
}

async function environment(dir, controls) {
  const config = await readObject(path.join(dir, 'config.json'), {});
  const state = await readObject(path.join(dir, 'state.json'), {});
  const settings = childSettings(config, state);
  settings.enabled = settings.enabled && controls.enabled;
  const stateReset = hash(JSON.stringify(state.terminalRetryResetAt ?? 0));
  settings.resetToken = hash(`${controls.resetGeneration}:${stateReset}`);
  return { settings, stateReset };
}

function defaultSession() {
  return { version: 1, generation: '0', lastReason: 'none', chainIds: [], agentLinks: {}, fingerprintAgents: {},
    seenEventIds: [], terminalCallIds: [], callGenerations: {} };
}

async function readSession(root, id, missing = false) {
  const value = await readObject(sessionFile(root, id), missing ? defaultSession() : undefined);
  value.terminalCallIds ??= [];
  requireValue(value.version === 1 && TOKEN.test(value.generation) && REASONS.has(value.lastReason)
    && hashes(value.chainIds) && hashes(value.seenEventIds) && hashes(value.terminalCallIds)
    && object(value.callGenerations) && Object.keys(value.callGenerations).length <= LIMIT
    && Object.entries(value.callGenerations).every(([key, generation]) => HASH.test(key)
      && typeof generation === 'string' && HASH.test(generation))
    && object(value.fingerprintAgents) && Object.keys(value.fingerprintAgents).length <= LIMIT
    && Object.entries(value.fingerprintAgents).every(([fingerprint, agent]) => HASH.test(fingerprint)
      && typeof agent === 'string' && HASH.test(agent))
    && object(value.agentLinks) && Object.keys(value.agentLinks).length <= LIMIT
    && Object.entries(value.agentLinks).every(([key, target]) => HASH.test(key) && value.chainIds.includes(target)));
  return value;
}

function defaultChain(settings, controls, session, stateReset) {
  return { version: 1, retry: null, globalGeneration: controls.generation,
    sessionGeneration: session.generation, resetGeneration: controls.resetGeneration, stateReset,
    reason: 'none', tickets: [] };
}

async function readChain(root, sessionId, id, missing = false) {
  const value = await readObject(chainFile(root, sessionId, id), missing ? null : undefined);
  if (value === null && missing) return null;
  const retry = value.retry;
  requireValue(value.version === 1 && TOKEN.test(value.globalGeneration) && TOKEN.test(value.sessionGeneration)
    && TOKEN.test(value.resetGeneration) && HASH.test(value.stateReset) && REASONS.has(value.reason)
    && Array.isArray(value.tickets) && value.tickets.length <= 5
    && value.tickets.every((ticket) => object(ticket) && TOKEN.test(ticket.token) && HASH.test(ticket.eventId)
      && integer(ticket.attempt, 5) && ticket.attempt > 0 && integer(ticket.dueAt)
      && integer(ticket.delayMs, 300000) && ['pending', 'emitted', 'cancelled'].includes(ticket.status))
    && new Set(value.tickets.map((ticket) => ticket.token)).size === value.tickets.length
    && (retry === null || object(retry) && integer(retry.attempts, 5)
      && (retry.startedAt === null || integer(retry.startedAt)) && retry.agentId === null
      && ['Agent', 'Task', 'SendMessage'].includes(retry.toolName) && typeof retry.cancelled === 'boolean'
      && HASH.test(retry.resetToken) && hashes(retry.seenEventIds)));
  return value;
}

function canonical(value, depth = 0, budget = { count: 0 }) {
  if (depth > 12 || ++budget.count > 4096) fail();
  if (value === null || typeof value === 'boolean' || typeof value === 'string'
    || typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item, depth + 1, budget)).join(',')}]`;
  if (!object(value)) fail();
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key], depth + 1, budget)}`).join(',')}}`;
}

function parsed(value) {
  if (typeof value !== 'string') return value;
  if (Buffer.byteLength(value) > MAX_JSON_BYTES) fail();
  try { return JSON.parse(value); } catch { return value; }
}

function resultNodes(response) {
  const nodes = [];
  let level = [response];
  for (let depth = 0; depth < 4 && level.length; depth += 1) {
    const next = [];
    for (const value of level.slice(0, 8)) {
      if (!object(value)) continue;
      nodes.push(value);
      for (const key of ['result', 'data', 'output']) if (object(value[key])) next.push(value[key]);
    }
    level = next;
  }
  return nodes;
}

function responseText(response) {
  if (typeof response === 'string') return response.slice(0, 8192);
  if (object(response) && Array.isArray(response.content)) {
    return response.content.slice(0, 8).filter((item) => object(item) && item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text.slice(0, 1024)).join('\n');
  }
  return '';
}

function veto(raw, nodes, input, response) {
  const error = raw.error;
  let level = [raw, response, ...nodes];
  for (let depth = 0; depth < 5 && level.length; depth += 1) {
    const next = [];
    for (const value of level.slice(0, 32)) {
      if (isPlatformRestricted(value)) return 'restricted';
      if (!object(value)) continue;
      for (const key of ['code', 'type', 'name', 'status', 'message', 'providerMessage', 'statusMessage', 'responseBodySummary', 'reason']) {
        if (isPlatformRestricted(value[key])) return 'restricted';
      }
      next.push(value.error, value.cause);
      if (Array.isArray(value.content)) next.push(...value.content.slice(0, 8)
        .filter((part) => part?.type === 'text').map((part) => part.text));
    }
    level = next;
  }
  const values = [raw, object(error) ? error : {}, input, ...nodes];
  if (values.some((value) => value.isInterrupt === true || value.is_interrupt === true)) return 'interrupt';
  for (const value of values) {
    const codes = ['code', 'type', 'name', 'status'].map((key) => value[key]).filter((item) => typeof item === 'string');
    for (const code of codes) {
      const token = code.toLowerCase().replace(/[ _-]/g, '');
      if (['permissiondenied', 'toolpermissiondenied', 'permissionrejected'].includes(token)) return 'permission';
      if (['cancelled', 'canceled', 'usercancelled', 'usercanceled', 'usercancellation'].includes(token)) return 'user-cancel';
      if (['busy', 'agentbusy', 'taskbusy'].includes(token)) return 'busy';
    }
    if (value.busy === true) return 'busy';
  }
  const text = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : '';
  const message = text.slice(0, 8192);
  if (/\bpermission\s+(?:denied|rejected)\b|\buser\s+(?:denied|rejected|declined)\b.{0,48}\bpermission\b|用户拒绝.{0,12}权限|权限.{0,8}(?:拒绝|驳回)/i.test(message)) return 'permission';
  if (/\b(?:cancelled|canceled|stopped|aborted)\s+by\s+(?:the\s+)?user\b|\buser\s+(?:cancelled|canceled|stopped|aborted)\b|用户(?:主动)?(?:取消|停止|中止)/i.test(message)) return 'user-cancel';
  if (/^\s*(?:agent\s+|task\s+)?busy[.!]?\s*$|\b(?:agent|task)\s+(?:is\s+)?(?:already\s+)?busy\b/i.test(message)) return 'busy';
  return null;
}

function normalize(raw) {
  if (!object(raw)) return null;
  const phase = pick(raw, 'hookEventName', 'hook_event_name');
  if (!['PostToolUse', 'PostToolUseFailure'].includes(phase)) return null;
  const toolName = TOOLS.get(pick(raw, 'toolName', 'tool_name'));
  const sessionId = pick(raw, 'sessionId', 'session_id', 'conversationId', 'conversation_id');
  const callId = pick(raw, 'toolCallId', 'tool_call_id', 'toolUseId', 'tool_use_id');
  if (!toolName || !validId(sessionId) || !validId(callId)) return null;
  const input = parsed(pick(raw, 'toolInput', 'tool_input', 'input'));
  if (!object(input)) return null;
  const response = parsed(pick(raw, 'toolResponse', 'tool_response', 'toolResult', 'tool_result', 'result'));
  const nodes = resultNodes(response);
  const text = responseText(response);
  const ids = nodes.map((node) => pick(node, 'agentId', 'agent_id')).filter((id) => id !== undefined);
  const textualLaunch = /^\s*Async agent launched successfully\b/i.test(text);
  if (textualLaunch) {
    const match = text.match(/\bagentId\s*:\s*([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})(?=\s|$|[,;])/);
    if (match) ids.push(match[1]);
  }
  const target = toolName === 'SendMessage' ? pick(input, 'to', 'recipient', 'agentId', 'agent_id') : undefined;
  if (target !== undefined) ids.push(target);
  if (ids.some((id) => !validId(id)) || new Set(ids).size > 1) return null;
  const agentId = ids[0] ?? null;
  if (toolName === 'SendMessage' && !validId(target)) return null;
  let fingerprint = null;
  if (toolName !== 'SendMessage') {
    if (Object.keys(input).length === 0) return null;
    const serialized = canonical(input);
    if (Buffer.byteLength(serialized) > MAX_JSON_BYTES) return null;
    fingerprint = hash(`launch:${serialized}`);
  }
  const reason = veto(raw, nodes, input, response);
  const statuses = nodes.map((node) => pick(node, 'status', 'taskStatus', 'task_status', 'agentStatus', 'agent_status', 'state'))
    .filter((status) => typeof status === 'string').map((status) => status.toLowerCase());
  let kind;
  if (reason) kind = 'cancelled';
  else if (phase === 'PostToolUseFailure' || statuses.some((status) => ['failed', 'error'].includes(status))
    || nodes.some((node) => node.isError === true || node.is_error === true)) kind = 'failed';
  else if (textualLaunch || statuses.some((status) => ['accepted', 'queued', 'running', 'started'].includes(status))) kind = 'accepted';
  else if (statuses.some((status) => ['completed', 'succeeded'].includes(status))) kind = 'succeeded';
  else return null; // A successful tool call / success:true is not child completion.
  return { kind, reason, toolName, agentId, fingerprint, sessionHash: hash(`session:${sessionId}`),
    agentHash: agentId === null ? null : hash(`agent:${agentId}`), callHash: hash(`call:${callId}`),
    eventId: hash(`event:${callId}:${kind}`) };
}

function cancelTickets(chain, reason) {
  for (const ticket of chain.tickets) if (ticket.status === 'pending') ticket.status = 'cancelled';
  chain.reason = reason;
}

function syncChain(chain, controls, session, env) {
  if (chain.resetGeneration !== controls.resetGeneration || chain.stateReset !== env.stateReset) {
    cancelTickets(chain, 'reset');
    if (chain.retry) chain.retry = { ...chain.retry, attempts: 0, startedAt: null, cancelled: false, resetToken: env.settings.resetToken };
    chain.tickets = [];
  } else if (chain.globalGeneration !== controls.generation || chain.sessionGeneration !== session.generation) {
    cancelTickets(chain, chain.sessionGeneration !== session.generation ? session.lastReason : controls.lastReason);
  }
  chain.globalGeneration = controls.generation;
  chain.sessionGeneration = session.generation;
  chain.resetGeneration = controls.resetGeneration;
  chain.stateReset = env.stateReset;
}

async function applyEvent(raw, dir) {
  const event = normalize(raw);
  if (!event) return null;
  return withLock(dir, async (root) => {
    const controls = await readControls(root);
    const env = await environment(dir, controls);
    const knownSession = controls.sessionIds.includes(event.sessionHash);
    if (!knownSession && (!env.settings.enabled || controls.sessionIds.length >= LIMIT)) return null;
    const session = await readSession(root, event.sessionHash, !knownSession);
    const generation = hash(JSON.stringify([controls.generation, session.generation,
      controls.resetGeneration, env.stateReset]));
    // Check the call's original generation before syncChain can absorb a cancel.
    const callGeneration = session.callGenerations[event.callHash];
    if (callGeneration !== undefined && callGeneration !== generation) return null;
    if (session.seenEventIds.includes(event.eventId) || session.terminalCallIds.includes(event.callHash)) return null;
    const fingerprintAgent = event.fingerprint && session.fingerprintAgents[event.fingerprint];
    if (fingerprintAgent && event.agentHash && fingerprintAgent !== event.agentHash) return null;
    const agentChain = event.agentHash === null ? null : session.agentLinks[event.agentHash];
    const fingerprintChain = event.fingerprint && session.chainIds.includes(event.fingerprint) ? event.fingerprint : null;
    if (agentChain && fingerprintChain && agentChain !== fingerprintChain) return null;
    const id = agentChain || fingerprintChain || event.fingerprint || hash(`target:${event.agentHash}`);
    const knownChain = session.chainIds.includes(id);
    if (!knownChain && (!env.settings.enabled || session.chainIds.length >= LIMIT || controls.chainCount >= MAX_CHAINS)) return null;
    if (event.agentHash && !session.agentLinks[event.agentHash] && Object.keys(session.agentLinks).length >= LIMIT) return null;
    const chain = await readChain(root, event.sessionHash, id, !knownChain)
      ?? defaultChain(env.settings, controls, session, env.stateReset);
    if (event.agentHash && Object.entries(session.agentLinks).some(([agent, target]) => target === id && agent !== event.agentHash)) return null;
    if (event.fingerprint && event.agentHash && !fingerprintAgent
      && Object.keys(session.fingerprintAgents).length >= LIMIT) return null;
    syncChain(chain, controls, session, env);
    const reduced = reduceChildEvent(chain.retry, event, env.settings);
    if (reduced.kind === 'ignored' && reduced.record === chain.retry) return null;
    // Safe IDs may appear in returned context but are hashed/removed on disk.
    chain.retry = reduced.record === null ? null : { ...reduced.record, agentId: null };
    session.seenEventIds = [...session.seenEventIds, event.eventId].slice(-LIMIT);
    // Keep the original generation, including cancelled-call tombstones, within
    // the same latest-64-ID replay horizon as event deduplication.
    session.callGenerations = Object.fromEntries([...Object.entries(session.callGenerations)
      .filter(([call]) => call !== event.callHash), [event.callHash, callGeneration ?? generation]].slice(-LIMIT));
    if (event.kind === 'succeeded') session.terminalCallIds = [...session.terminalCallIds, event.callHash].slice(-LIMIT);
    if (event.agentHash) session.agentLinks[event.agentHash] = id;
    if (event.fingerprint && event.agentHash) session.fingerprintAgents[event.fingerprint] = event.agentHash;
    if (!knownSession) controls.sessionIds.push(event.sessionHash);
    if (!knownChain) { session.chainIds.push(id); controls.chainCount += 1; }
    let ticket = null;
    if (reduced.kind === 'scheduled') {
      ticket = { token: randomUUID(), eventId: event.eventId, attempt: chain.retry.attempts,
        delayMs: reduced.delayMs, dueAt: Date.now() + reduced.delayMs, status: 'pending' };
      chain.tickets.push(ticket);
      chain.reason = 'none';
    } else if (reduced.kind === 'cancelled') cancelTickets(chain, event.reason ?? chain.reason);
    else if (reduced.kind === 'succeeded') { cancelTickets(chain, 'success'); chain.tickets = []; }
    await commit(root, [[chainFile(root, event.sessionHash, id), chain],
      [sessionFile(root, event.sessionHash), session], [controlsFile(root), controls]]);
    if (ticket) return { ticket, event, id, globalGeneration: controls.generation,
      sessionGeneration: session.generation, resetGeneration: controls.resetGeneration, stateReset: env.stateReset };
    if (reduced.kind === 'accepted') return { context: reduced.context };
    if (reduced.kind === 'exhausted') return { context: reduced.context };
    return null;
  });
}

function retryContext(pending) {
  const { ticket, event } = pending;
  const identity = event.agentId ? `SendMessage 到现有子代理 ID ${event.agentId}`
    : '沿用此链可见的现有子代理 ID；无已知 ID 时不猜测或创建身份';
  return `[zcode-auto-resume:child] 已等待${ticket.delayMs / 1000}秒，无需父模型再次等待。请父代理执行第${ticket.attempt}次重试（第${ticket.attempt}次重试，不含初次）；${identity}，保持同一模型、同一代理。这里只提供提示，未执行 Agent 或任何工具，未原生重发；先确认副作用状态，平台限制、人工停止、权限拒绝、关闭、暂停、重置、新输入或成功均应停止。accepted/已接受不等于子任务成功。`;
}

async function checkPending(pending, dir, due) {
  return withLock(dir, async (root) => {
    const controls = await readControls(root);
    const env = await environment(dir, controls);
    const session = await readSession(root, pending.event.sessionHash);
    const chain = await readChain(root, pending.event.sessionHash, pending.id);
    const ticket = chain.tickets.find((item) => item.token === pending.ticket.token);
    if (!ticket || ticket.status !== 'pending') return 'cancelled';
    let reason = null;
    if (!env.settings.enabled) reason = 'disabled';
    else if (controls.generation !== pending.globalGeneration || session.generation !== pending.sessionGeneration
      || controls.resetGeneration !== pending.resetGeneration || env.stateReset !== pending.stateReset) reason = 'generation';
    else if (chain.retry?.cancelled) reason = chain.reason;
    else if (!chain.retry || ticket.attempt > env.settings.maxAttempts) reason = 'disabled';
    // Deadlines are rechecked after the real delay as well as by the reducer before it.
    else if (due && Number.isFinite(env.settings.maxAgeMs) && Date.now() - chain.retry.startedAt >= env.settings.maxAgeMs) reason = 'expired';
    if (reason) {
      ticket.status = 'cancelled';
      chain.reason = reason;
      await commit(root, [[chainFile(root, pending.event.sessionHash, pending.id), chain]]);
      return 'cancelled';
    }
    if (!due) return 'pending';
    ticket.status = 'emitted'; // Persist the once-only claim before returning any context.
    await commit(root, [[chainFile(root, pending.event.sessionHash, pending.id), chain]]);
    return 'emitted';
  });
}

/** Policy only; absence is default, malformed/unreadable input is disabled. */
export async function childPolicyContext(dir) {
  try {
    return await withLock(dir, async (root) => {
      const controls = await readControls(root);
      const { settings } = await environment(dir, controls);
      return settings.enabled && settings.maxAttempts > 0
        ? `${buildChildPolicy(settings)}\n后台 FAILED 仅父模型可见并可关联；工具钩子不会自动记账或等待该通知。`
        : '';
    });
  } catch { return ''; }
}

/** Never prints or invokes Agent: the host adds the returned additionalContext. */
export async function handleChildTool(raw, dir) {
  let pending;
  try {
    pending = await applyEvent(raw, dir);
    if (!pending) return '';
    if (pending.context !== undefined) return pending.context;
    while (true) {
      // No lock is held during the actual backoff; controls remain responsive.
      const remaining = pending.ticket.dueAt - Date.now();
      if (remaining > 0) await sleep(Math.min(POLL_MS, remaining));
      const state = await checkPending(pending, dir, Date.now() >= pending.ticket.dueAt);
      if (state === 'cancelled') return '';
      if (state === 'emitted') return retryContext(pending);
    }
  } catch {
    // A failed read/lock/commit cannot authorize a retry. Invalidate any surviving
    // token when possible so a later invocation cannot resurrect this wait.
    if (pending?.ticket) {
      try {
        await withLock(dir, async (root) => {
          const chain = await readChain(root, pending.event.sessionHash, pending.id);
          const ticket = chain.tickets.find((item) => item.token === pending.ticket.token);
          if (ticket?.status === 'pending') {
            ticket.status = 'cancelled'; chain.reason = 'configuration';
            await commit(root, [[chainFile(root, pending.event.sessionHash, pending.id), chain]]);
          }
        });
      } catch { /* fail closed, including persistent transaction/lock faults */ }
    }
    return '';
  }
}

/** Only independent child files are changed, never shared state.json. */
export async function controlChild(dir, action, sessionId) {
  if (!['on', 'off', 'reset', 'cancel-all', 'cancel-session'].includes(action)) throw new Error('Unknown child action');
  if (action === 'cancel-session' && !validId(sessionId)) return;
  try {
    await withLock(dir, async (root) => {
      const controls = await readControls(root);
      if (action === 'cancel-session') {
        const id = hash(`session:${sessionId}`);
        // Unknown sessions have no wait to cancel; do not spend bounded capacity.
        if (!controls.sessionIds.includes(id)) return;
        const session = await readSession(root, id);
        session.generation = randomUUID(); session.lastReason = action;
        await commit(root, [[sessionFile(root, id), session]]);
        return;
      }
      if (action === 'on' || action === 'off') controls.enabled = action === 'on';
      if (action !== 'on') {
        controls.generation = randomUUID(); controls.lastReason = action;
        if (action === 'reset') controls.resetGeneration = randomUUID();
      }
      await commit(root, [[controlsFile(root), controls]]);
    });
  } catch { throw new Error('Child control unavailable; retries fail closed on storage faults'); }
}

/** Public status is sanitized and contains no original input, errors, or IDs. */
export async function describeChildStatus(dir) {
  try {
    return await withLock(dir, async (root) => {
      const controls = await readControls(root);
      const env = await environment(dir, controls);
      const lines = [];
      let count = 0;
      let pending = 0;
      let emitted = 0;
      for (const sessionId of controls.sessionIds) {
        const session = await readSession(root, sessionId);
        for (const id of session.chainIds) {
          const chain = await readChain(root, sessionId, id);
          syncChain(chain, controls, session, env);
          if (!env.settings.enabled) cancelTickets(chain, 'disabled');
          const waiting = chain.tickets.filter((ticket) => ticket.status === 'pending').length;
          const sent = chain.tickets.filter((ticket) => ticket.status === 'emitted').length;
          count += 1; pending += waiting; emitted += sent;
          if (lines.length < LIMIT) lines.push(`链 ${sessionId.slice(0, 8)}/${id.slice(0, 8)} attempts=${chain.retry?.attempts ?? 0} 排程=${waiting} 已发提示=${sent} pending=${waiting > 0}${waiting ? ' 等待中' : ''} 取消原因=${chain.reason}${chain.reason === 'expired' ? '（期限过期）' : chain.reason === 'restricted' ? '（平台限制：停止重试，按服务提示处理或联系官方支持）' : ''}`);
        }
      }
      return [buildChildPolicy(env.settings),
        `子策略：${env.settings.enabled && env.settings.maxAttempts > 0 ? '启用' : '关闭/禁用'}；可见链数：${count}；排程=${pending}；已发提示=${emitted}；会话上限64，单会话链上限64，总链上限256，去重64 IDs。`,
        '这是父代理提示协议，非原生重发；accepted/已接受不等于成功。只有明确 completed/succeeded 才清零；容量已满时保守禁用新增链；reset只清预算、不释放注册容量，需先停止相关hook再人工清理独立child/存储。',
        ...lines, ...(count > LIMIT ? ['其余链省略显示（计入汇总）。'] : [])].join('\n');
    });
  } catch {
    return '子策略：禁用（配置/状态/独立 child 存储损坏、读取失败或锁不可用，fail closed）。最多5次重试，不含初次，默认5/10/15/20/25秒；可见链数：不可读。父代理提示协议，非原生重发；accepted/已接受不等于成功。';
  }
}
