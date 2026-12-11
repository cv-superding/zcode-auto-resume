#!/usr/bin/env node
/**
 * ZCode 客户端"永不放弃"重试补丁（0.18.4）。
 *
 * 原生模型请求重试只在分类器判定 retryable 时生效；上游网关抖动
 * （loop detected / request looped back、Upstream request failed、未知 4xx 业务码等）
 * 会被判成不可重试，于是整轮直接结束。本补丁在重试判定处补一条"强制再试"分支：
 *
 *   - 原生判定为可重试 → 保持原生行为；
 *   - 原生判定为不可重试 → 由 lib/model-retry-policy.mjs 决定是否强制重试；
 *   - 退避改为线性 5/10/15/…/50 秒（不再是 2 的指数）。
 *
 * 不切换 provider / model / 账号，不重放工具调用，不修改流边界、工具执行与权限逻辑。
 * 尝试次数上限仍是原生 retry.maxAttempts（默认 11 = 首次 + 10 次重试）。
 *
 * node scripts/patch-always-retry.mjs status | apply | revert [--json]
 * 路径：ZCODE_CJS_PATH / scripts/.local-paths.json 的 zcodeCjs / 常见安装位置。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { alwaysRetryFailure, shouldForceRetry, linearRetryDelayMs } from '../lib/model-retry-policy.mjs';
import { functionBodyEnd } from './patch-retry-table.mjs';

export const MARKER = '/*zcode-auto-resume:always-retry:0.18.4:v1*/';
export const END_MARKER = '/*zcode-auto-resume:always-retry:0.18.4:end*/';
const SUPPORTED = new Set(['0.18.4']);
const ID = '[A-Za-z_$][\\w$]*';

const DECISION_SIGNATURE = new RegExp(
  `function (${ID})\\((${ID})\\)\\{let ${ID}=EM\\(\\2\\.error\\)\\.providerErrorCode;return \\2\\.emittedRetryBoundaryEvent\\|\\|!`,
);
const BACKOFF_SIGNATURE = new RegExp(
  `function (${ID})\\((${ID}),(${ID}),(${ID})\\)\\{let ${ID}=\\2\\.baseDelayMs\\*\\2\\.backoffFactor\\*\\*Math\\.max\\(0,\\3-1\\)`,
);

const normalizeEol = value => value.replace(/\r\n/g, '\n');

const helperSource = () => normalizeEol([
  MARKER,
  alwaysRetryFailure.toString(),
  shouldForceRetry.toString(),
  linearRetryDelayMs.toString(),
  'function __zcodeAutoResumeForcedRetry(request){return shouldForceRetry(request)}',
  'function __zcodeAutoResumeLinearDelay(attempt){return linearRetryDelayMs(attempt)}',
  END_MARKER,
].join('\n'));

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function uniqueMatch(text, pattern, label) {
  const matches = [...text.matchAll(new RegExp(pattern.source, 'g'))];
  if (matches.length !== 1) throw new Error(`${label}: 需要唯一匹配，实际 ${matches.length} 处；未做修改`);
  return matches[0];
}

function definitionAt(text, match) {
  const start = match.index;
  const argsEnd = text.indexOf(')', start + match[0].indexOf('('));
  const bodyStart = text.indexOf('{', argsEnd);
  const end = functionBodyEnd(text, bodyStart);
  return { start, end, name: match[1], args: match.slice(2).filter(Boolean), text: text.slice(start, end) };
}

/**
 * 只读检查。state: original | patched | incomplete
 */
export function inspectBundle(text, version) {
  if (!SUPPORTED.has(version)) throw new Error(`不支持 ZCode ${version} 的 always-retry 补丁；未做修改`);
  const hasMarker = text.includes(MARKER);
  const hasEnd = text.includes(END_MARKER);
  if (hasMarker !== hasEnd) throw new Error('发现残缺 always-retry 标记；未做修改');
  if (hasMarker) {
    if (text.split(MARKER).length !== 2 || !normalizeEol(text).includes(helperSource())) throw new Error('always-retry 补丁内容与标记不一致；未做修改');
    if (!text.includes('__zcodeAutoResumeNativeRetryDecision(') || !text.includes('__zcodeAutoResumeLinearDelay(')) {
      throw new Error('always-retry 补丁缺少包装函数；未做修改');
    }
    return { state: 'patched', version };
  }
  if (text.includes('__zcodeAutoResumeNativeRetryDecision') || text.includes('__zcodeAutoResumeLinearDelay')) {
    throw new Error('发现未知版本的 always-retry 注入代码；未做修改');
  }
  const decision = definitionAt(text, uniqueMatch(text, DECISION_SIGNATURE, '重试判定函数'));
  const backoff = definitionAt(text, uniqueMatch(text, BACKOFF_SIGNATURE, '退避函数'));
  return { state: 'original', version, decision, backoff };
}

export function patchBundle(text, version) {
  const status = inspectBundle(text, version);
  if (status.state === 'patched') return { text, status, changes: 0, helper: null };
  const { decision, backoff } = status;
  const helper = helperSource();
  const wrapper = `function ${decision.name}(${decision.args.join(',')})`
    + `{return __zcodeAutoResumeNativeRetryDecision(${decision.args.join(',')})`
    + `||__zcodeAutoResumeForcedRetry(${decision.args.join(',')})}`
    + `function __zcodeAutoResumeNativeRetryDecision${decision.text.slice(`function ${decision.name}`.length)}`;
  const delay = `function ${backoff.name}(${backoff.args.join(',')})`
    + `{let __zcodeAutoResumeDelay=__zcodeAutoResumeLinearDelay(${backoff.args[1]});`
    + `return zPa(${backoff.args[2]},__zcodeAutoResumeDelay)?${backoff.args[2]}:__zcodeAutoResumeDelay}`;
  const edits = [
    { start: backoff.start, end: backoff.end, replacement: delay },
    { start: decision.start, end: decision.end, replacement: helper + wrapper },
  ].sort((left, right) => right.start - left.start);
  let patched = text;
  for (const edit of edits) patched = patched.slice(0, edit.start) + edit.replacement + patched.slice(edit.end);
  const after = inspectBundle(patched, version);
  if (after.state !== 'patched') throw new Error('always-retry 补丁结果校验失败；未做修改');
  return { text: patched, status: after, changes: edits.length, helper };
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
  const file = candidates.find(candidate => fs.existsSync(candidate));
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

function withLock(file, action) {
  const lock = `${file}.always-retry.lock`;
  let fd;
  try { fd = fs.openSync(lock, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('另一个补丁操作正在运行，或存在遗留锁；确认没有补丁进程后删除 .always-retry.lock 再试');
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

function apply(file, manifestPath) {
  const bytes = fs.readFileSync(file);
  const hash = digest(bytes);
  const version = readVersion(file);
  const result = patchBundle(bytes.toString('utf8'), version);
  if (result.changes === 0) { console.log('always-retry 补丁已存在，无需重复应用'); return; }
  new vm.Script(result.text, { filename: 'zcode.cjs' });
  const backup = `${file}.always-retry-${version}-${hash.slice(0, 12)}.bak`;
  if (fs.existsSync(backup)) {
    if (digest(fs.readFileSync(backup)) !== hash) throw new Error('已有备份内容不匹配；未做修改');
  } else fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  const manifest = { version, backup: path.basename(backup), originalHash: hash, patchedHash: digest(result.text), marker: MARKER };
  atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  if (digest(fs.readFileSync(file)) !== hash) throw new Error('客户端文件在操作期间变化；未做修改');
  atomicWrite(file, result.text, fs.statSync(file).mode);
  console.log('已应用 always-retry：模型请求失败后按 5/10/15/…/50 秒线性退避重试，最多 10 次（沿用同一 provider / model / 账号）。');
  console.log('完全退出 ZCode（含托盘）后重新打开；正在运行的会话不受影响，也不会重放已执行的工具。');
}

function revert(file, manifestPath) {
  const currentHash = digest(fs.readFileSync(file));
  if (!fs.existsSync(manifestPath)) throw new Error('没有 always-retry manifest；未做修改');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.marker !== MARKER || manifest.patchedHash !== currentHash) throw new Error('客户端文件已变化（可能升级）；拒绝用过期备份还原');
  if (path.basename(manifest.backup) !== manifest.backup) throw new Error('备份路径无效；未做修改');
  const original = fs.readFileSync(path.join(path.dirname(file), manifest.backup));
  if (digest(original) !== manifest.originalHash) throw new Error('备份校验失败；未做修改');
  atomicWrite(file, original, fs.statSync(file).mode);
  console.log('已恢复 apply 前的 zcode.cjs；重启 ZCode 后生效。');
}

function main() {
  const command = process.argv[2] || 'status';
  if (!['status', 'apply', 'revert'].includes(command)) throw new Error('用法: node scripts/patch-always-retry.mjs status | apply | revert [--json]');
  const file = locate();
  const manifestPath = `${file}.always-retry.json`;
  if (command === 'revert') return withLock(file, () => revert(file, manifestPath));
  if (command === 'apply') return withLock(file, () => apply(file, manifestPath));
  const version = readVersion(file);
  const status = inspectBundle(fs.readFileSync(file, 'utf8'), version);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ version, file, state: status.state, marker: MARKER }));
  } else {
    console.log(`ZCode ${version}: ${file}`);
    console.log(`always-retry: ${status.state}（上游抖动强制重试，线性 5/10/15/…/50 秒，最多 10 次）`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
