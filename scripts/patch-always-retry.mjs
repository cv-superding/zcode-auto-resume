#!/usr/bin/env node
/**
 * ZCode 客户端"永不放弃"重试补丁。
 *
 * 原生模型请求重试只在分类器判定 retryable 时生效；上游网关抖动
 * （loop detected / request looped back、Upstream request failed、未知 4xx 业务码等）
 * 会被判成不可重试，于是整轮直接结束。本补丁在重试判定处补一条"强制再试"分支：
 *
 *   - 原生判定为可重试 → 保持原生行为；
 *   - 原生判定为不可重试 → 由 lib/model-retry-policy.mjs 决定是否强制重试；
 *   - 退避改为线性 5/10/15/…/50 秒（不再是 2 的指数）。
 *
 * 锚点是"代码形状"而不是压缩后的符号名：客户端每重新打包一次，
 * 变量名都会整体换掉（OOa→s2a、_le→Mle…），按名字找必然失效。
 *
 * 不切换 provider / model / 账号，不重放工具调用，不修改流边界、工具执行与权限逻辑。
 *
 * node scripts/patch-always-retry.mjs status | apply | revert [--json]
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

export const MARKER = '/*zcode-auto-resume:always-retry:0.18.4:v2*/';
export const END_MARKER = '/*zcode-auto-resume:always-retry:end*/';
export const SUPPORTED = Object.freeze(['0.18.4']);

const ID = '[A-Za-z_$][\\w$]*';

// function X(e){let Y=<classify>(e.error).providerErrorCode;return e.emittedRetryBoundaryEvent||! ...
const DECISION_SIGNATURE = new RegExp(
  `function (${ID})\\((${ID})\\)\\{let ${ID}=[A-Za-z_$][\\w$]*\\(\\2\\.error\\)\\.providerErrorCode;return \\2\\.emittedRetryBoundaryEvent\\|\\|!`,
);
// function X(e,t,n){let o=e.baseDelayMs*e.backoffFactor**Math.max(0,t-1) ...
const BACKOFF_SIGNATURE = new RegExp(
  `function (${ID})\\((${ID}),(${ID}),(${ID})\\)\\{let ${ID}=\\2\\.baseDelayMs\\*\\2\\.backoffFactor\\*\\*Math\\.max\\(0,\\3-1\\)`,
);

const normalizeEol = value => value.replace(/\r\n/g, '\n');

export const helperSource = () => normalizeEol([
  MARKER,
  alwaysRetryFailure.toString(),
  shouldForceRetry.toString(),
  linearRetryDelayMs.toString(),
  'function __zcodeAutoResumeForcedRetry(request){return shouldForceRetry(request)}',
  'function __zcodeAutoResumeLinearDelay(attempt){return linearRetryDelayMs(attempt)}',
  END_MARKER,
].join('\n'));

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function matches(text, pattern) {
  return [...text.matchAll(new RegExp(pattern.source, 'g'))];
}

function definitionAt(text, match) {
  const start = match.index;
  const argsEnd = text.indexOf(')', start + match[0].indexOf('('));
  const bodyStart = text.indexOf('{', argsEnd);
  const end = functionBodyEnd(text, bodyStart);
  return {
    start, end, name: match[1], args: match.slice(2).filter(Boolean),
    text: text.slice(start, end),
  };
}

const WRAPPER_SIGNATURE = new RegExp(
  `function (${ID})\\((${ID})\\)\\{return __zcodeAutoResumeNativeRetryDecision\\(\\2\\)\\|\\|__zcodeAutoResumeForcedRetry\\(\\2\\)\\}`,
);
const DELAY_SIGNATURE = new RegExp(
  `function (${ID})\\(${ID},(${ID}),(${ID})\\)\\{let __zcodeAutoResumeDelay=__zcodeAutoResumeLinearDelay\\(\\2\\);`
  + `return (${ID})\\(\\3,__zcodeAutoResumeDelay\\)\\?\\3:__zcodeAutoResumeDelay\\}`,
);

/**
 * 只读探测，永不抛错。state: patched | original | unsupported | unknown
 */
export function probeBundle(text, version) {
  if (!SUPPORTED.includes(version)) return { state: 'unsupported', version, reason: `不支持 ZCode ${version}` };
  const hasMarker = text.includes(MARKER);
  const hasEnd = text.includes(END_MARKER);
  if (hasMarker !== hasEnd) return { state: 'unknown', version, reason: '残缺 always-retry 标记' };
  if (hasMarker) {
    if (text.split(MARKER).length !== 2) return { state: 'unknown', version, reason: 'always-retry 标记出现多次' };
    if (!normalizeEol(text).includes(helperSource())) return { state: 'unknown', version, reason: '补丁内容与当前源码不一致（脚本已更新）' };
    if (matches(text, WRAPPER_SIGNATURE).length !== 1) return { state: 'unknown', version, reason: '缺少重试判定包装或包装不唯一' };
    if (matches(text, DELAY_SIGNATURE).length !== 1) return { state: 'unknown', version, reason: '缺少线性退避包装或包装不唯一（脚本已更新）' };
    return { state: 'patched', version };
  }
  if (text.includes('__zcodeAutoResumeNativeRetryDecision')) return { state: 'unknown', version, reason: '发现未知版本的注入代码' };
  const decisions = matches(text, DECISION_SIGNATURE);
  if (decisions.length !== 1) return { state: 'unknown', version, reason: `重试判定锚点命中 ${decisions.length} 处` };
  const backoffs = matches(text, BACKOFF_SIGNATURE);
  if (backoffs.length !== 1) return { state: 'unknown', version, reason: `退避锚点命中 ${backoffs.length} 处` };
  return {
    state: 'original', version,
    decision: definitionAt(text, decisions[0]),
    backoff: definitionAt(text, backoffs[0]),
  };
}

/** 兼容旧接口：异常状态直接抛错。 */
export function inspectBundle(text, version) {
  const status = probeBundle(text, version);
  if (status.state === 'unknown' || status.state === 'unsupported') throw new Error(status.reason + '；未做修改');
  return status;
}

function retryAfterHelper(backoff) {
  const third = backoff.args[2];
  const pattern = new RegExp(`return ([A-Za-z_$][\\w$]*)\\(([A-Za-z_$][\\w$]*),([A-Za-z_$][\\w$]*)\\)\\?`);
  const match = pattern.exec(backoff.text);
  if (!match || match[2] !== third) throw new Error('退避函数里找不到 retry-after 校验调用；未做修改');
  return match[1];
}

export function patchBundle(text, version) {
  const status = probeBundle(text, version);
  if (status.state === 'patched') return { text, status, changes: 0 };
  if (status.state !== 'original') throw new Error((status.reason || status.state) + '；未做修改');
  const { decision, backoff } = status;
  const helper = helperSource();
  const args = decision.args.join(',');
  const wrapper = `function ${decision.name}(${args})`
    + `{return __zcodeAutoResumeNativeRetryDecision(${args})`
    + `||__zcodeAutoResumeForcedRetry(${args})}`
    + `function __zcodeAutoResumeNativeRetryDecision${decision.text.slice(`function ${decision.name}`.length)}`;
  const validate = retryAfterHelper(backoff);
  const [, b2, b3] = backoff.args;
  const delay = `function ${backoff.name}(${backoff.args.join(',')})`
    + `{let __zcodeAutoResumeDelay=__zcodeAutoResumeLinearDelay(${b2});`
    + `return ${validate}(${b3},__zcodeAutoResumeDelay)?${b3}:__zcodeAutoResumeDelay}`;
  const edits = [
    { start: backoff.start, end: backoff.end, replacement: delay },
    { start: decision.start, end: decision.end, replacement: helper + wrapper },
  ].sort((left, right) => right.start - left.start);
  let patched = text;
  for (const edit of edits) patched = patched.slice(0, edit.start) + edit.replacement + patched.slice(edit.end);
  const after = probeBundle(patched, version);
  if (after.state !== 'patched') throw new Error('always-retry 补丁结果校验失败；未做修改');
  return { text: patched, status: after, changes: edits.length, helper };
}

export function locateBundle() {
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
    'F:/AdobeAll/ZCode/resources/glm/zcode.cjs',
  ].filter(Boolean);
  const file = candidates.find(candidate => fs.existsSync(candidate));
  if (!file) throw new Error('未找到 zcode.cjs；用 ZCODE_CJS_PATH 或 scripts/.local-paths.json 指定路径');
  return path.resolve(file);
}

export function readVersion(file) {
  const result = spawnSync(process.execPath, [file, '--version'], {
    encoding: 'utf8', timeout: 20000, maxBuffer: 16384,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const version = result.stdout?.trim();
  if (result.status !== 0 || !/^\d+\.\d+\.\d+$/.test(version || '')) throw new Error('无法确认客户端版本；未做修改');
  return version;
}

export function atomicWrite(file, bytes, mode) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, bytes, { flag: 'wx', mode });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

export function withLock(file, name, action) {
  const lock = `${file}.${name}.lock`;
  let fd;
  try { fd = fs.openSync(lock, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error(`另一个补丁操作正在运行，或存在遗留锁；确认后删除 ${path.basename(lock)} 再试`);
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

/** 返回 'applied' | 'already'；默认不打印，便于 hook 复用。 */
export function applyPatch({ file = locateBundle(), quiet = true } = {}) {
  const bytes = fs.readFileSync(file);
  const hash = digest(bytes);
  const version = readVersion(file);
  const result = patchBundle(bytes.toString('utf8'), version);
  if (result.changes === 0) {
    if (!quiet) console.log('always-retry 补丁已存在，无需重复应用');
    return 'already';
  }
  new vm.Script(result.text, { filename: 'zcode.cjs' });
  const backup = `${file}.always-retry-${version}-${hash.slice(0, 12)}.bak`;
  if (fs.existsSync(backup)) {
    if (digest(fs.readFileSync(backup)) !== hash) throw new Error('已有备份内容不匹配；未做修改');
  } else fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  const manifest = { version, backup: path.basename(backup), originalHash: hash, patchedHash: digest(result.text), marker: MARKER };
  atomicWrite(`${file}.always-retry.json`, JSON.stringify(manifest, null, 2) + '\n');
  if (digest(fs.readFileSync(file)) !== hash) throw new Error('客户端文件在操作期间变化；未做修改');
  atomicWrite(file, result.text, fs.statSync(file).mode);
  if (!quiet) {
    console.log('已应用 always-retry：模型请求失败后按 5/10/15/…/50 秒线性退避重试，最多 10 次（沿用同一 provider / model / 账号）。');
    console.log('完全退出 ZCode（含托盘）后重新打开。');
  }
  return 'applied';
}

export function revertPatch({ file = locateBundle(), quiet = true } = {}) {
  const manifestPath = `${file}.always-retry.json`;
  const currentHash = digest(fs.readFileSync(file));
  if (!fs.existsSync(manifestPath)) throw new Error('没有 always-retry manifest；未做修改');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.patchedHash !== currentHash) throw new Error('客户端文件已变化（可能升级）；拒绝用过期备份还原');
  if (path.basename(manifest.backup) !== manifest.backup) throw new Error('备份路径无效；未做修改');
  const original = fs.readFileSync(path.join(path.dirname(file), manifest.backup));
  if (digest(original) !== manifest.originalHash) throw new Error('备份校验失败；未做修改');
  atomicWrite(file, original, fs.statSync(file).mode);
  if (!quiet) console.log('已恢复 apply 前的 zcode.cjs；重启 ZCode 后生效。');
  return 'reverted';
}

function main() {
  const command = process.argv[2] || 'status';
  if (!['status', 'apply', 'revert'].includes(command)) throw new Error('用法: node scripts/patch-always-retry.mjs status | apply | revert [--json]');
  const file = locateBundle();
  if (command === 'apply') return withLock(file, 'always-retry', () => applyPatch({ file, quiet: false }));
  if (command === 'revert') return withLock(file, 'always-retry', () => revertPatch({ file, quiet: false }));
  const version = readVersion(file);
  const status = probeBundle(fs.readFileSync(file, 'utf8'), version);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ version, file, state: status.state, reason: status.reason, marker: MARKER }));
  } else {
    console.log(`ZCode ${version}: ${file}`);
    console.log(`always-retry: ${status.state}${status.reason ? `（${status.reason}）` : ''}（上游抖动强制重试，线性 5/10/15/…/50 秒，最多 10 次）`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}