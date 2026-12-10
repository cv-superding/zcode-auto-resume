#!/usr/bin/env node
/**
 * ZCode 0.18.x Start Plan 准入繁忙重试表补丁。
 * 只把主回合的 `jai=[1e3,2e3]`（原生：重试 2 次，等 1/2 秒）改成 5 次、5/10/15/20/25 秒。
 * 不改错误分类、流重放保护、工具执行、权限或取消逻辑；目标完成校验器的另一张同值表不动；
 * turnNumber 0 的子代理首回合仍按原生逻辑不做准入重试。
 *
 * node scripts/patch-start-plan-admission-retry.mjs status | apply | revert [--json]
 * 路径：ZCODE_CJS_PATH / scripts/.local-paths.json 的 zcodeCjs / 常见安装位置。
 * apply 前按内容摘要备份并原子写入；revert 校验当前文件，拒绝跨升级回退。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const NATIVE_DELAYS = [1000, 2000];
export const DELAYS = [5000, 10000, 15000, 20000, 25000];
const LITERALS = new Map([
  [NATIVE_DELAYS.join(), '[1e3,2e3]'],
  [DELAYS.join(), '[5e3,1e4,15e3,2e4,25e3]'],
]);

const ID = '[A-Za-z_$][\\w$]*';
const BUSY_MESSAGE = 'Start Plan is busy and automatic model stream recovery reached the maximum retry count.';
// 表字面量后面紧跟的耗尽文案是这张表的锚点；标识符会随版本改名，所以捕获而不是写死。
const ANCHOR = new RegExp(`(?<table>${ID})=\\[(?<delays>[^\\]\\s]{3,160})\\],${ID}="${escapeRegex(BUSY_MESSAGE)}"`, 'g');

function escapeRegex(text) { return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function digest(input) { return createHash('sha256').update(input).digest('hex'); }
function same(left, right) { return Array.isArray(left) && left.length === right.length && left.every((value, index) => value === right[index]); }

function parseDelays(text) {
  const tokens = text.split(',');
  if (tokens.length > 12) return null;
  const values = [];
  for (const token of tokens) {
    if (!/^\d+(?:e\d+)?$/i.test(token)) return null;
    values.push(Number(token));
  }
  return values;
}

export function inspectAdmissionRetry(text) {
  const tables = [...text.matchAll(ANCHOR)];
  if (tables.length !== 1) throw new Error(`Start Plan 准入重试表匹配数量异常（${tables.length} 处）；未做修改`);
  const match = tables[0];
  const { table } = match.groups;
  const delays = parseDelays(match.groups.delays);
  // 只有确实按该表取延迟、并以其长度当重试上限，才认定是主回合的准入表。
  const read = new RegExp(`${escapeRegex(table)}\\[(?:${ID}\\.)*streamRecoveryRetryCount\\]`).test(text);
  const budget = text.includes(`maxRetries:${table}.length`);
  if (!read || !budget) throw new Error(`匹配到的 ${table} 不是主回合准入重试表；未做修改`);
  const state = same(delays, DELAYS) ? 'patched' : same(delays, NATIVE_DELAYS) ? 'original' : 'foreign';
  return { state, table, delays, retries: delays ? delays.length : 0, start: match.index, end: match.index + match[0].length };
}

function withLiteral(text, literal) {
  const status = inspectAdmissionRetry(text);
  const anchor = text.slice(status.start, status.end);
  return text.slice(0, status.start) + anchor.replace(/\[[^\]]*\]/, literal) + text.slice(status.end);
}

export function patchAdmissionRetry(text) {
  const status = inspectAdmissionRetry(text);
  if (status.state === 'foreign') throw new Error('Start Plan 准入重试表不是已知的原始值；未做修改');
  if (status.state === 'patched') return { text, status, changes: 0 };
  const patched = withLiteral(text, LITERALS.get(DELAYS.join()));
  const after = inspectAdmissionRetry(patched);
  if (after.state !== 'patched') throw new Error('补丁结果校验失败；未做修改');
  return { text: patched, status: after, changes: 1 };
}

export function revertAdmissionRetry(text) {
  const status = inspectAdmissionRetry(text);
  if (status.state === 'foreign') throw new Error('Start Plan 准入重试表不是本补丁的状态；未做修改');
  if (status.state === 'original') return { text, status, changes: 0 };
  const reverted = withLiteral(text, LITERALS.get(NATIVE_DELAYS.join()));
  const after = inspectAdmissionRetry(reverted);
  if (after.state !== 'original') throw new Error('还原结果校验失败；未做修改');
  return { text: reverted, status: after, changes: 1 };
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

// 与 patch-retry-table.mjs 共用同一把锁，两个补丁脚本不会同时改同一个文件。
function withPatchLock(file, action) {
  const lock = `${file}.auto-resume.lock`;
  let fd;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch (error) {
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
  const result = patchAdmissionRetry(text);
  new vm.Script(result.text, { filename: 'zcode.cjs' });
  if (result.changes === 0) {
    console.log('已是补丁状态，无需重复应用');
    return;
  }
  const backup = `${file}.start-plan-admission-${version}-${hash.slice(0, 12)}.bak`;
  if (fs.existsSync(backup)) {
    if (digest(fs.readFileSync(backup)) !== hash) throw new Error('已有备份内容不匹配；未做修改');
  } else fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  const manifest = { version, backup: path.basename(backup), originalHash: hash, patchedHash: digest(result.text) };
  atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  if (digest(fs.readFileSync(file)) !== hash) throw new Error('客户端文件在操作期间变化；未做修改');
  atomicWrite(file, result.text, fs.statSync(file).mode);
  console.log(`已应用 1 处修改：${result.status.table}=[5e3,1e4,15e3,2e4,25e3]；主回合 Start Plan 准入繁忙重试 5 次，等待 5/10/15/20/25 秒`);
  console.log('已保存独立版本备份。完全退出 ZCode（含托盘）后重新打开才生效；本命令不会重启或重提正在运行的任务。');
}

function revertPatch(file, manifestPath) {
  const initialHash = digest(fs.readFileSync(file));
  if (!fs.existsSync(manifestPath)) throw new Error('没有找到本补丁的还原清单；未做修改');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (initialHash !== manifest.patchedHash) throw new Error('客户端文件已变化（可能升级）；拒绝用过期备份还原');
  if (path.basename(manifest.backup) !== manifest.backup) throw new Error('备份路径无效；未做修改');
  const original = fs.readFileSync(path.join(path.dirname(file), manifest.backup));
  if (digest(original) !== manifest.originalHash) throw new Error('备份校验失败；未做修改');
  if (digest(fs.readFileSync(file)) !== initialHash) throw new Error('客户端文件在回退期间变化；未做修改');
  atomicWrite(file, original, fs.statSync(file).mode);
  console.log('已恢复本次 apply 前的客户端文件；重启 ZCode 后生效');
}

function main() {
  const command = process.argv[2] || 'status';
  if (!['status', 'apply', 'revert'].includes(command)) throw new Error('用法: node scripts/patch-start-plan-admission-retry.mjs status | apply | revert [--json]');
  const file = locate();
  const manifestPath = `${file}.start-plan-admission.json`;
  if (command === 'revert') return withPatchLock(file, () => revertPatch(file, manifestPath));
  if (command === 'apply') return withPatchLock(file, () => applyPatch(file, manifestPath));

  const version = readVersion(file);
  const status = inspectAdmissionRetry(fs.readFileSync(file, 'utf8'));
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ version, file, state: status.state, table: status.table, retries: status.retries, delays: status.delays }));
    return;
  }
  const waits = (status.delays ?? []).map((ms) => ms / 1000).join('/');
  console.log(`ZCode ${version}: ${file}`);
  console.log(`Start Plan 准入重试表（主回合）: ${status.state}；${status.table} 重试 ${status.retries} 次，等待 ${waits || '?'} 秒`);
  console.log('目标完成校验器的同值表不改；turnNumber 0 的子代理首回合按原生逻辑不做准入重试。');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
