#!/usr/bin/env node
/**
 * ZCode 0.18.3/0.18.4 流内 pending 请求重试补丁。
 * 只识别精确的 "Too many pending requests, please retry later"，并把它
 * 接入已有主回合 5/10/15/20/25 秒准入等待；不放宽未知错误，不重放已有工具调用。
 *
 * node scripts/patch-pending-admission-retry.mjs status | apply | revert [--json]
 * 此补丁使用独立的 .pending-admission 备份/清单，保留已有 Start Plan 补丁。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { functionBodyEnd, registeredFunction } from './patch-retry-table.mjs';

export const PENDING_MESSAGE = 'Too many pending requests, please retry later';
export const MARKER = '/*zcode-auto-resume:pending-admission:v2*/';
export const END_MARKER = '/*zcode-auto-resume:pending-admission:end*/';
const HELPER_NAME = '__zcodeAutoResumePendingAdmission';
const WAIT_NAME = '__zcodeAutoResumePendingWait';
const DELAY_NAME = 'getStartPlanBusyAdmissionRetryDelayMs';
const BEGIN_NAME = 'beginStartPlanBusyAdmissionRetryAttempt';
const PROVIDER_OBSERVED = 'zcodePendingProviderToolObserved';
const TOOL_STATE_ANCHOR = 'let o=new AbortController,i=new Map,a=new Map,';
const TOOL_STATE_PATCH = `let o=new AbortController,i=new Map,a=new Map,${PROVIDER_OBSERVED}=false,`;
const TOOL_ANCHOR = 'return{admit:r(';
const TOOL_PATCH = `return{hasAcceptedToolCalls(){return a.size>0||${PROVIDER_OBSERVED}},admit:r(`;
const PATCHED_PROVIDER_GUARD = (id) => `if(${id}.providerExecuted){${PROVIDER_OBSERVED}=true;return}`;
const PROFILES = Object.freeze({
  '0.18.3': {
    providerSet: 'rgc', classifier: 'm9e', table: 'jai',
    query: (delayName) => `let nt=${delayName}({error:ut,providerId:h.providerId,state:e,turnNumber:this.turnNumber});`,
    condition: 'if(!en&&!e.turnAbortSignal.aborted&&nt!==void 0){', error: 'ut', snapshot: 'ln',
    wait: 'await new Promise(rn=>setTimeout(rn,nt)),xu(e.turnAbortSignal)',
  },
  '0.18.4': {
    providerSet: 'Fxc', classifier: 'hWe', table: 'jpi',
    query: (delayName) => `let at=${delayName}({error:jt,providerId:h.providerId,state:e,turnNumber:this.turnNumber});`,
    condition: 'if(!wt&&!e.turnAbortSignal.aborted&&at!==void 0){', error: 'jt', snapshot: 'ye',
    wait: 'await new Promise(Ln=>setTimeout(Ln,at)),Tu(e.turnAbortSignal)',
  },
});
function patchedCondition(profile) {
  return profile.condition.replace(/\)\{$/, `&&(!${HELPER_NAME}(${profile.error})||(!I.hasAcceptedToolCalls()&&e.toolCallCount===${profile.snapshot}))){`);
}
function patchedWait(profile) {
  const delay = profile === PROFILES['0.18.3'] ? 'nt' : 'at';
  const abort = profile === PROFILES['0.18.3'] ? 'xu' : 'Tu';
  return `await (${HELPER_NAME}(${profile.error})?${WAIT_NAME}(${delay},e.turnAbortSignal):new Promise(${profile === PROFILES['0.18.3'] ? 'rn' : 'Ln'}=>setTimeout(${profile === PROFILES['0.18.3'] ? 'rn' : 'Ln'},${delay}))),${abort}(e.turnAbortSignal)`;
}
function patchedEvent(profile) {
  return `event:${HELPER_NAME}(${profile.error})?"model.main_turn.retry_pending_admission_busy":"model.main_turn.retry_start_plan_admission_busy"`;
}

// Serialized into the bundle: no module bindings, prompts, or arbitrary object traversal.
export function pendingHelper(error) {
  const expected = 'Too many pending requests, please retry later';
  const veto = /cancel|abort|interrupt|permission|denied|approval[_ ]?reject|user[_ ]?stop|unauthor|auth_failed|authentication|context[_ ]?(?:length|exceeded|window)|insufficient[_ ]?(?:quota|balance)|invalid[_ ]?(?:api[_ ]?key|request)/i;
  const queue = [{ value: error, depth: 0 }];
  const seen = new Set();
  let matched = false;
  for (let i = 0; i < queue.length && i < 40; i += 1) {
    const { value, depth } = queue[i];
    if (depth >= 6 || value == null) continue;
    if (typeof value === 'string') {
      if (value.length > 8192) continue;
      const text = value.trim();
      if (text === expected) { matched = true; continue; }
      try {
        if (text.startsWith('{')) queue.push({ value: JSON.parse(text), depth: depth + 1 });
        else if (/^(event:|data:)/.test(text)) {
          for (const line of text.split('\n').slice(0, 16)) if (line.startsWith('data:')) {
            try { queue.push({ value: JSON.parse(line.slice(5).trim()), depth: depth + 1 }); } catch {}
          }
        }
      } catch {}
      continue;
    }
    if (typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    for (const key of ['code', 'providerCode', 'name', 'type', 'reason', 'message']) {
      if (typeof value[key] === 'string' && veto.test(value[key].slice(0, 8192))) return false;
    }
    if (value.cancelled === true || value.isInterrupt === true || value.aborted === true
      || value.permissionDecision === 'deny' || value.approvalDecision === 'rejected') return false;
    for (const key of ['status', 'statusCode', 'responseStatus']) {
      if ([400, 401, 403, 404, 422].includes(Number(value[key]))) return false;
    }
    for (const next of [value.message, value.cause, value.context, value.error, value.response?.error, value.responseBodySummary?.error]) {
      if (next !== undefined) queue.push({ value: next, depth: depth + 1 });
    }
  }
  return matched;
}

export function pendingWait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason ?? new Error('Request cancelled')); return; }
    let timer;
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
    const abort = () => { cleanup(); reject(signal.reason ?? new Error('Request cancelled')); };
    timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

const HELPER_SOURCE = `${MARKER}\n${pendingHelper.toString().replace('function pendingHelper', `function ${HELPER_NAME}`)}\n${pendingWait.toString().replace('function pendingWait', `function ${WAIT_NAME}`)}\n${END_MARKER}\n`;
function digest(input) { return createHash('sha256').update(input).digest('hex'); }
function unique(text, token) {
  const at = text.indexOf(token);
  if (at < 0 || text.indexOf(token, at + token.length) >= 0) throw new Error(`0.18.3 pending 重试定位${at < 0 ? '缺失' : '不唯一'}：${token.slice(0, 256)}；未做修改`);
  return at;
}
function replaceUnique(text, before, after) {
  const at = unique(text, before);
  return text.slice(0, at) + after + text.slice(at + before.length);
}

function profileFor(version) {
  const profile = PROFILES[version];
  if (!profile) throw new Error(`不支持 ZCode ${version}；未做修改`);
  return profile;
}
function providerGuard(coordinator, patched = false) {
  const token = patched
    ? new RegExp(`if\\(([A-Za-z_$][\\w$]*)\\.providerExecuted\\)\\{${PROVIDER_OBSERVED}=true;return\\}`, 'g')
    : /if\(([A-Za-z_$][\w$]*)\.providerExecuted\)return;/g;
  const matches = [...coordinator.matchAll(token)];
  if (matches.length !== 1) throw new Error('providerExecuted 接收分支缺失或不唯一；未做修改');
  return { id: matches[0][1], text: matches[0][0], start: matches[0].index };
}
function originalEdits(text, version) {
  const profile = profileFor(version);
  const delay = registeredFunction(text, DELAY_NAME);
  const begin = registeredFunction(text, BEGIN_NAME);
  const coordinator = registeredFunction(text, 'createStreamingToolCoordinator');
  const gate = `${profile.providerSet}.has(e.providerId)&&${profile.classifier}(e.error)`;
  const expected = `function ${delay.name}(e){if(!(e.turnNumber<=0)&&${gate})return ${profile.table}[e.state.streamRecoveryRetryCount]}`;
  if (delay.text !== expected || !begin.text.includes('streamRecoveryRetryCount+=1') || !begin.text.includes(`maxRetries:${profile.table}.length`)
    || !text.includes(`${profile.table}=[5e3,1e4,15e3,2e4,25e3]`) || !coordinator.text.includes(TOOL_STATE_ANCHOR)
    || !coordinator.text.includes('if(a.size===0)') || !coordinator.text.includes('turnAbortSignal.aborted')) {
    throw new Error(`${version} pending 生命周期或五档重试表特征不匹配；未做修改`);
  }
  const guard = providerGuard(coordinator.text);
  const query = profile.query(delay.name);
  const condition = unique(text, query + profile.condition) + query.length;
  const prefix = text.slice(Math.max(0, condition - 3200), condition);
  const countAnchor = version === '0.18.3' ? `${profile.snapshot}=e.toolCallCount` : `let ${profile.snapshot}=e.toolCallCount`;
  if (!prefix.includes('I.recoverFromModelFailure(') || !prefix.includes(countAnchor)) {
    throw new Error('pending 分支未经过原生工具恢复和工具计数快照检查；未做修改');
  }
  const close = functionBodyEnd(text, condition + profile.condition.length - 1);
  const branch = text.slice(condition, close);
  const waitText = profile.wait;
  const eventText = 'event:"model.main_turn.retry_start_plan_admission_busy"';
  const wait = unique(branch, waitText);
  const event = unique(branch, eventText);
  const toolState = unique(coordinator.text, TOOL_STATE_ANCHOR);
  const toolReturn = unique(coordinator.text, TOOL_ANCHOR);
  return [
    { start: delay.start, end: delay.start, replacement: HELPER_SOURCE },
    { start: delay.start, end: delay.start + delay.text.length, replacement: delay.text.replace(gate, `(${HELPER_NAME}(e.error)||${gate})`) },
    { start: coordinator.start + toolState, end: coordinator.start + toolState + TOOL_STATE_ANCHOR.length, replacement: TOOL_STATE_PATCH },
    { start: coordinator.start + guard.start, end: coordinator.start + guard.start + guard.text.length, replacement: PATCHED_PROVIDER_GUARD(guard.id) },
    { start: coordinator.start + toolReturn, end: coordinator.start + toolReturn + TOOL_ANCHOR.length, replacement: TOOL_PATCH },
    { start: condition, end: condition + profile.condition.length, replacement: patchedCondition(profile) },
    { start: condition + wait, end: condition + wait + waitText.length, replacement: patchedWait(profile) },
    { start: condition + event, end: condition + event + eventText.length, replacement: patchedEvent(profile) },
  ];
}
function applyEdits(text, edits) {
  for (const edit of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) text = text.slice(0, edit.start) + edit.replacement + text.slice(edit.end);
  return text;
}
function restoreText(text, version) {
  const profile = profileFor(version);
  if (text.split(MARKER).length !== 2 || text.split(END_MARKER).length !== 2 || !text.includes(HELPER_SOURCE)) {
    throw new Error('pending 重试补丁不完整或版本不一致；未做修改');
  }
  const coordinator = registeredFunction(text, 'createStreamingToolCoordinator');
  const guard = providerGuard(coordinator.text, true);
  const gate = `${profile.providerSet}.has(e.providerId)&&${profile.classifier}(e.error)`;
  const eventText = 'event:"model.main_turn.retry_start_plan_admission_busy"';
  let restored = replaceUnique(text, HELPER_SOURCE, '');
  for (const [before, after] of [
    [`(${HELPER_NAME}(e.error)||${gate})`, gate],
    [TOOL_PATCH, TOOL_ANCHOR],
    [PATCHED_PROVIDER_GUARD(guard.id), `if(${guard.id}.providerExecuted)return;`],
    [TOOL_STATE_PATCH, TOOL_STATE_ANCHOR],
    [patchedCondition(profile), profile.condition],
    [patchedWait(profile), profile.wait],
    [patchedEvent(profile), eventText],
  ]) restored = replaceUnique(restored, before, after);
  if (applyEdits(restored, originalEdits(restored, version)) !== text) throw new Error('pending 补丁内容校验失败；未做修改');
  return restored;
}
export function inspectPendingAdmission(text, version = '0.18.3') {
  profileFor(version);
  if (text.includes(MARKER) || text.includes(END_MARKER)) {
    restoreText(text, version);
    return { state: 'patched', helper: HELPER_NAME };
  }
  if (text.includes(HELPER_NAME) || text.includes(WAIT_NAME) || text.includes(PROVIDER_OBSERVED)
    || text.includes('hasAcceptedToolCalls')) throw new Error('发现残缺 pending 补丁；未做修改');
  originalEdits(text, version);
  return { state: 'original', helper: HELPER_NAME };
}
export function patchPendingAdmission(text, version = '0.18.3') {
  const status = inspectPendingAdmission(text, version);
  if (status.state === 'patched') return { text, status, changes: 0 };
  const patched = applyEdits(text, originalEdits(text, version));
  return { text: patched, status: inspectPendingAdmission(patched, version), changes: 1 };
}
export function revertPendingAdmission(text, version = '0.18.3') {
  const status = inspectPendingAdmission(text, version);
  if (status.state === 'original') return { text, status, changes: 0 };
  const original = restoreText(text, version);
  return { text: original, status: inspectPendingAdmission(original, version), changes: 1 };
}

function locate() {
  if (process.env.ZCODE_CJS_PATH) {
    if (!fs.existsSync(process.env.ZCODE_CJS_PATH)) throw new Error('ZCODE_CJS_PATH 指定的文件不存在；未做修改');
    return path.resolve(process.env.ZCODE_CJS_PATH);
  }
  let local = {};
  try { local = JSON.parse(fs.readFileSync(new URL('./.local-paths.json', import.meta.url), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('scripts/.local-paths.json 无法解析；未做修改'); }
  const candidates = [local.zcodeCjs,
    path.join(process.env.ProgramFiles || 'C:/Program Files', 'ZCode', 'resources', 'glm', 'zcode.cjs'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'),
  ].filter(Boolean);
  const file = candidates.find((candidate) => fs.existsSync(candidate));
  if (!file) throw new Error('未找到 zcode.cjs；用 ZCODE_CJS_PATH 或 scripts/.local-paths.json 指定路径');
  return path.resolve(file);
}

function readVersion(file) {
  const result = spawnSync(process.execPath, [file, '--version'], {
    encoding: 'utf8', timeout: 20000, maxBuffer: 16384,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const version = result.stdout?.trim();
  if (result.status !== 0 || !/^\d+\.\d+\.\d+$/.test(version || '')) throw new Error('无法确认客户端版本；未做修改');
  return version;
}

function atomicWrite(file, bytes, mode) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, bytes, { flag: 'wx', mode });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function withPatchLock(file, action) {
  const lock = `${file}.auto-resume.lock`;
  let fd;
  try { fd = fs.openSync(lock, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('另一个补丁操作正在运行，或存在遗留锁；确认没有补丁进程后删除 .auto-resume.lock 再试');
    throw error;
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    return action();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

function applyPatch(file, manifestPath) {
  const bytes = fs.readFileSync(file);
  const hash = digest(bytes);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('客户端文件不是可无损往返的 UTF-8；未做修改');
  const version = readVersion(file);
  const result = patchPendingAdmission(text, version);
  new vm.Script(result.text, { filename: 'zcode.cjs' });
  if (result.changes === 0) { console.log('pending 补丁已存在，无需重复应用'); return; }
  const backup = `${file}.pending-admission-${version}-${hash.slice(0, 12)}.bak`;
  if (fs.existsSync(backup)) {
    if (digest(fs.readFileSync(backup)) !== hash) throw new Error('已有 pending 备份内容不匹配；未做修改');
  } else fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  const manifest = { version, backup: path.basename(backup), originalHash: hash, patchedHash: digest(result.text), marker: MARKER };
  atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  if (digest(fs.readFileSync(file)) !== hash) throw new Error('客户端文件在操作期间变化；未做修改');
  atomicWrite(file, result.text, fs.statSync(file).mode);
  console.log('已应用 pending 精确重试补丁：无工具提交时等待 5/10/15/20/25 秒；取消、权限拒绝和已有工具调用不重放');
  console.log('已保存独立 pending 备份。完全退出 ZCode（含托盘）后重新打开才生效。');
}

function revertPatch(file, manifestPath) {
  const initialHash = digest(fs.readFileSync(file));
  if (!fs.existsSync(manifestPath)) throw new Error('没有找到 pending 补丁还原清单；未做修改');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.marker !== MARKER) throw new Error('pending 补丁清单标记不匹配；未做修改');
  if (initialHash !== manifest.patchedHash) throw new Error('客户端文件已变化（可能升级或叠加补丁）；拒绝用过期备份还原');
  if (path.basename(manifest.backup) !== manifest.backup) throw new Error('备份路径无效；未做修改');
  const original = fs.readFileSync(path.join(path.dirname(file), manifest.backup));
  if (digest(original) !== manifest.originalHash) throw new Error('pending 备份校验失败；未做修改');
  if (digest(fs.readFileSync(file)) !== initialHash) throw new Error('客户端文件在回退期间变化；未做修改');
  atomicWrite(file, original, fs.statSync(file).mode);
  console.log('已恢复 pending 补丁 apply 前的客户端文件；已有 Start Plan 补丁保持不变。');
}

function main() {
  const command = process.argv[2] || 'status';
  if (!['status', 'apply', 'revert'].includes(command)) throw new Error('用法: node scripts/patch-pending-admission-retry.mjs status | apply | revert [--json]');
  const file = locate();
  const manifestPath = `${file}.pending-admission.json`;
  if (command === 'revert') return withPatchLock(file, () => revertPatch(file, manifestPath));
  if (command === 'apply') return withPatchLock(file, () => applyPatch(file, manifestPath));
  const version = readVersion(file);
  const status = inspectPendingAdmission(fs.readFileSync(file, 'utf8'), version);
  const result = { version, file, state: status.state, marker: status.state === 'patched' ? MARKER : null };
  if (process.argv.includes('--json')) console.log(JSON.stringify(result));
  else console.log(`ZCode ${version}: pending admission ${status.state}（精确匹配：${PENDING_MESSAGE}）`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
