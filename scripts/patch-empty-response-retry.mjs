#!/usr/bin/env node
/**
 * ZCode 0.18.4「空响应也续跑」补丁。
 *
 * 背景：上游有时返回 200 但零内容（finishReason=other、text=0、toolCalls=0、
 * usage=0）。这条空响应是在流结束后校验出来的，落在请求重试循环之外，
 * 于是整轮直接失败（模型未返回任何内容 / MODEL_ERROR）。
 *
 * 客户端本身有一条 streamRecoveryRetryCount 续跑通道，但只对
 * "Start Plan 忙" 类供应商开放。本补丁：
 *   1. 把 empty_model_response 也接入这条通道；
 *   2. 把延迟表从 5 档扩到 10 档（5/10/15/…/50 秒）。
 *
 * node scripts/patch-empty-response-retry.mjs status | apply | revert [--json]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { isEmptyResponseFailure } from '../lib/empty-response-retry.mjs';

export const MARKER = '/*zcode-auto-resume:empty-response-retry:0.18.4:v2*/';
export const END_MARKER = '/*zcode-auto-resume:empty-response-retry:end*/';
const SUPPORTED = new Set(['0.18.4']);

const JPI_ORIGINAL = 'jpi=[5e3,1e4,15e3,2e4,25e3]';
const JPI_PATCHED = 'jpi=[5e3,1e4,15e3,2e4,25e3,3e4,35e3,4e4,45e3,5e4]';
const DECISION_ORIGINAL = 'function $pi(e){if(!(e.turnNumber<=0)&&(__zcodeAutoResumePendingAdmission(e.error)||Fxc.has(e.providerId)&&hWe(e.error)))return jpi[e.state.streamRecoveryRetryCount]}';
const DECISION_PATCHED = 'function $pi(e){if(__zcodeAutoResumeIsEmptyResponse(e.error)||(!(e.turnNumber<=0)&&(__zcodeAutoResumePendingAdmission(e.error)||Fxc.has(e.providerId)&&hWe(e.error))))return jpi[e.state.streamRecoveryRetryCount]}';

const normalizeEol = value => value.replace(/\r\n/g, '\n');

const helperSource = () => normalizeEol([
  MARKER,
  isEmptyResponseFailure.toString(),
  'function __zcodeAutoResumeIsEmptyResponse(error){return isEmptyResponseFailure(error)}',
  END_MARKER,
].join('\n'));

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function countOf(text, needle) {
  let count = 0;
  let index = text.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

export function inspectBundle(text, version) {
  if (!SUPPORTED.has(version)) throw new Error(`不支持 ZCode ${version} 的 empty-response 补丁；未做修改`);
  const hasMarker = text.includes(MARKER);
  const hasEnd = text.includes(END_MARKER);
  if (hasMarker !== hasEnd) throw new Error('发现残缺 empty-response 标记；未做修改');
  if (hasMarker) {
    if (text.split(MARKER).length !== 2) throw new Error('empty-response 标记出现多次；未做修改');
    if (!normalizeEol(text).includes(helperSource())) throw new Error('empty-response 补丁内容与标记不一致；未做修改');
    if (!text.includes(JPI_PATCHED)) throw new Error('empty-response 补丁缺少 10 档延迟表；未做修改');
    if (!text.includes(DECISION_PATCHED)) throw new Error('empty-response 补丁缺少判定入口；未做修改');
    if (text.includes(JPI_ORIGINAL) || text.includes(DECISION_ORIGINAL)) throw new Error('empty-response 补丁残留旧代码；未做修改');
    return { state: 'patched', version };
  }
  if (text.includes('__zcodeAutoResumeIsEmptyResponse')) throw new Error('发现未知版本的 empty-response 注入代码；未做修改');
  if (countOf(text, JPI_ORIGINAL) !== 1) throw new Error('延迟表锚点必须唯一；未做修改');
  if (countOf(text, DECISION_ORIGINAL) !== 1) throw new Error('续跑判定锚点必须唯一；未做修改');
  return { state: 'original', version };
}

export function patchBundle(text, version) {
  const status = inspectBundle(text, version);
  if (status.state === 'patched') return { text, status, changes: 0 };
  const withDecision = text.replace(DECISION_ORIGINAL, () => helperSource() + '\n' + DECISION_PATCHED);
  const patched = withDecision.replace(JPI_ORIGINAL, () => JPI_PATCHED);
  const after = inspectBundle(patched, version);
  if (after.state !== 'patched') throw new Error('empty-response 补丁结果校验失败；未做修改');
  return { text: patched, status: after, changes: 2 };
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
  const lock = `${file}.empty-response-retry.lock`;
  let fd;
  try { fd = fs.openSync(lock, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('另一个补丁操作正在运行，或存在遗留锁；确认后删除 .empty-response-retry.lock 再试');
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
  if (result.changes === 0) { console.log('empty-response 补丁已存在，无需重复应用'); return; }
  new vm.Script(result.text, { filename: 'zcode.cjs' });
  const backup = `${file}.empty-response-retry-${version}-${hash.slice(0, 12)}.bak`;
  if (fs.existsSync(backup)) {
    if (digest(fs.readFileSync(backup)) !== hash) throw new Error('已有备份内容不匹配；未做修改');
  } else fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  const manifest = { version, backup: path.basename(backup), originalHash: hash, patchedHash: digest(result.text), marker: MARKER };
  atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  if (digest(fs.readFileSync(file)) !== hash) throw new Error('客户端文件在操作期间变化；未做修改');
  atomicWrite(file, result.text, fs.statSync(file).mode);
  console.log('已应用 empty-response：空响应沿 streamRecovery 通道续跑，最多 10 次，线性 5/10/15/…/50 秒。');
  console.log('完全退出 ZCode（含托盘）后重新打开。');
}

function revert(file, manifestPath) {
  const currentHash = digest(fs.readFileSync(file));
  if (!fs.existsSync(manifestPath)) throw new Error('没有 empty-response manifest；未做修改');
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
  if (!['status', 'apply', 'revert'].includes(command)) throw new Error('用法: node scripts/patch-empty-response-retry.mjs status | apply | revert [--json]');
  const file = locate();
  const manifestPath = `${file}.empty-response-retry.json`;
  if (command === 'revert') return withLock(file, () => revert(file, manifestPath));
  if (command === 'apply') return withLock(file, () => apply(file, manifestPath));
  const version = readVersion(file);
  const status = inspectBundle(fs.readFileSync(file, 'utf8'), version);
  if (process.argv.includes('--json')) console.log(JSON.stringify({ version, file, state: status.state, marker: MARKER }));
  else {
    console.log(`ZCode ${version}: ${file}`);
    console.log(`empty-response: ${status.state}（空响应续跑，最多 10 次，线性 5/10/15/…/50 秒）`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
