#!/usr/bin/env node
/**
 * ZCode「回合级续跑」补丁：空响应 + 流中途断掉都重开这一轮。
 *
 * 两个口子都属于「请求已经发出去、流已经建起来之后才失败」，落在请求重试循环之外：
 *   1. 空响应：200 但零内容（finishReason=other、text/toolCalls/usage 全 0）。
 *   2. 流中断：已经吐了一部分正文，然后 Upstream request failed / socket 断掉。
 *      这种不能重发请求（会把半截正文重复一遍），只能丢弃这一轮的 assistant 消息重跑。
 *
 * 客户端本来就有 streamRecoveryRetryCount 通道干这件事，但只对「Start Plan 忙」类
 * 供应商开放。本补丁：
 *   1. 把 empty_model_response 与上游/网络/流中断失败都接进这条通道；
 *   2. 把延迟表补足到 10 档（5/10/15/…/50 秒）。
 *
 * 锚点同样是"代码形状"，不依赖压缩后的符号名。
 *
 * node scripts/patch-empty-response-retry.mjs status | apply | revert [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { isEmptyResponseFailure } from '../lib/empty-response-retry.mjs';
import { shouldRecoverTurnFailure } from '../lib/stream-recovery-policy.mjs';
import { functionBodyEnd } from './patch-retry-table.mjs';
import {
  atomicWrite, digest, locateBundle, readVersion, withLock,
} from './patch-always-retry.mjs';

export const MARKER = '/*zcode-auto-resume:empty-response-retry:0.18.4:v4*/';
export const END_MARKER = '/*zcode-auto-resume:empty-response-retry:end*/';
export const SUPPORTED = Object.freeze(['0.18.4']);

const ID = '[A-Za-z_$][\\w$]*';
const TARGET_TABLE = '[5e3,1e4,15e3,2e4,25e3,3e4,35e3,4e4,45e3,5e4]';

// function X(e){if(!(e.turnNumber<=0)&&<set>.has(e.providerId)&&<classify>(e.error))return <table>[e.state.streamRecoveryRetryCount]}
const RECOVERY_SIGNATURE = new RegExp(
  `function (${ID})\\((${ID})\\)\\{if\\(!\\(\\2\\.turnNumber<=0\\)&&(.+?)\\)return (${ID})\\[\\2\\.state\\.streamRecoveryRetryCount\\]\\}`,
);

// 打完后的形状：两个注入判定在前，原生条件在后，同一个延迟表下标。
const PATCHED_SIGNATURE = new RegExp(
  `function (${ID})\\((${ID})\\)\\{if\\(__zcodeAutoResumeShouldRecoverTurnFailure\\(\\2\\.error\\)\\|\\|`
  + `__zcodeAutoResumeIsEmptyResponse\\(\\2\\.error\\)\\|\\|`
  + `\\(!\\(\\2\\.turnNumber<=0\\)&&(.+?)\\)\\)return (${ID})\\[\\2\\.state\\.streamRecoveryRetryCount\\]\\}`,
);

const normalizeEol = value => value.replace(/\r\n/g, '\n');

export const helperSource = () => normalizeEol([
  MARKER,
  isEmptyResponseFailure.toString(),
  shouldRecoverTurnFailure.toString(),
  'function __zcodeAutoResumeIsEmptyResponse(error){return isEmptyResponseFailure(error)}',
  'function __zcodeAutoResumeShouldRecoverTurnFailure(error){return shouldRecoverTurnFailure(error)}',
  END_MARKER,
].join('\n'));

function tablePattern(name) {
  return new RegExp(`${name}=\\[[0-9eE.,\\s]*\\]`);
}

/**
 * 只读探测，永不抛错。state: patched | stale | original | unsupported | unknown
 */
export function probeBundle(text, version) {
  if (!SUPPORTED.includes(version)) return { state: 'unsupported', version, reason: `不支持 ZCode ${version}` };
  const hasMarker = text.includes(MARKER);
  if (hasMarker) {
    if (text.split(MARKER).length !== 2 || text.split(END_MARKER).length !== 2) {
      return { state: 'unknown', version, reason: '残缺或重复的 empty-response 标记' };
    }
    if (!normalizeEol(text).includes(helperSource())) return { state: 'stale', version, reason: '补丁是上一个版本，需要 apply 升级' };
    if (text.split('function __zcodeAutoResumeIsEmptyResponse(').length !== 2
      || text.split('function __zcodeAutoResumeShouldRecoverTurnFailure(').length !== 2) {
      return { state: 'stale', version, reason: '补丁是上一个版本，需要 apply 升级' };
    }
    if ([...text.matchAll(new RegExp(PATCHED_SIGNATURE.source, 'g'))].length !== 1) {
      return { state: 'stale', version, reason: '补丁是上一个版本，需要 apply 升级' };
    }
    return { state: 'patched', version };
  }
  const OLD_MARKER = /\/\*zcode-auto-resume:empty-response-retry:[^*]*\*\//;
  const oldMarker = OLD_MARKER.exec(text);
  if (oldMarker) {
    if (text.split(END_MARKER).length !== 2) return { state: 'unknown', version, reason: '旧版 empty-response 标记残缺' };
    const blockStart = oldMarker.index;
    const blockEnd = text.indexOf(END_MARKER, blockStart) + END_MARKER.length;
    const lhiHit = /function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\)\{if\(__zcodeAutoResumeIsEmptyResponse\(\2\.error\)\|\|\(!\(\2\.turnNumber<=0\)&&(.+?)\)\)return ([A-Za-z_$][\w$]*)\[\2\.state\.streamRecoveryRetryCount\]\}/.exec(text);
    if (!lhiHit) return { state: 'unknown', version, reason: '旧版续跑判定形状不认识' };
    return { state: 'stale', version, reason: '补丁是上一个版本，需要 apply 升级', blockStart, blockEnd, lhiHit };
  }
  if (text.includes(END_MARKER) || text.includes('__zcodeAutoResumeIsEmptyResponse') || text.includes('__zcodeAutoResumeShouldRecoverTurnFailure')) {
    return { state: 'unknown', version, reason: '发现残缺或未知版本的注入代码' };
  }
  const hits = [...text.matchAll(new RegExp(RECOVERY_SIGNATURE.source, 'g'))];
  if (hits.length !== 1) return { state: 'unknown', version, reason: `续跑判定锚点必须唯一，实际命中 ${hits.length} 处` };
  const table = hits[0][4];
  const tableHit = new RegExp(tablePattern(table).source, 'g');
  const tableHits = [...text.matchAll(tableHit)];
  if (tableHits.length !== 1) return { state: 'unknown', version, reason: `延迟表 ${table} 锚点必须唯一，实际命中 ${tableHits.length} 处` };
  return {
    state: 'original', version, table, tableStart: tableHits[0].index,
    tableEnd: tableHits[0].index + tableHits[0][0].length,
    decision: hits[0],
  };
}

export function inspectBundle(text, version) {
  const status = probeBundle(text, version);
  if (status.state === 'unknown' || status.state === 'unsupported') throw new Error(status.reason + '；未做修改');
  return status;
}

function buildDecision(name, arg, predicate, table) {
  return `function ${name}(${arg}){if(__zcodeAutoResumeShouldRecoverTurnFailure(${arg}.error)`
    + `||__zcodeAutoResumeIsEmptyResponse(${arg}.error)`
    + `||(!(${arg}.turnNumber<=0)&&${predicate}))`
    + `return ${table}[${arg}.state.streamRecoveryRetryCount]}`;
}

export function patchBundle(text, version) {
  const status = probeBundle(text, version);
  if (status.state === 'patched') return { text, status, changes: 0 };
  if (status.state === 'stale') {
    // 旧版补丁还在：整块换掉注入代码，再把续跑判定改写成新形状。
    const { blockStart, blockEnd, lhiHit } = status;
    const oldLhiStart = lhiHit.index;
    const oldLhiEnd = oldLhiStart + lhiHit[0].length;
    const patched = text.slice(0, blockStart) + helperSource() + '\n'
      + buildDecision(lhiHit[1], lhiHit[2], lhiHit[3], lhiHit[4])
      + text.slice(blockEnd, oldLhiStart) + text.slice(oldLhiEnd);
    const after = probeBundle(patched, version);
    if (after.state !== 'patched') throw new Error('empty-response 补丁升级失败；未做修改');
    return { text: patched, status: after, changes: 1 };
  }
  if (status.state !== 'original') throw new Error((status.reason || status.state) + '；未做修改');
  const { decision, table, tableStart, tableEnd } = status;
  const head = decision[0];
  const name = decision[1];
  const arg = decision[2];
  const predicate = decision[3];
  const replacement = helperSource() + '\n' + buildDecision(name, arg, predicate, table);
  const edits = [
    { start: tableStart, end: tableEnd, replacement: `${table}=${TARGET_TABLE}` },
    { start: decision.index, end: decision.index + head.length, replacement },
  ].sort((left, right) => right.start - left.start);
  let patched = text;
  for (const edit of edits) patched = patched.slice(0, edit.start) + edit.replacement + patched.slice(edit.end);
  const after = probeBundle(patched, version);
  if (after.state !== 'patched') throw new Error('empty-response 补丁结果校验失败；未做修改');
  return { text: patched, status: after, changes: edits.length };
}

/** 返回 'applied' | 'already'。 */
export function applyPatch({ file = locateBundle(), quiet = true } = {}) {
  const bytes = fs.readFileSync(file);
  const hash = digest(bytes);
  const version = readVersion(file);
  const text = bytes.toString('utf8');
  const before = probeBundle(text, version);
  const result = patchBundle(text, version);
  if (result.changes === 0) {
    if (!quiet) console.log('empty-response 补丁已存在，无需重复应用');
    return 'already';
  }
  new vm.Script(result.text, { filename: 'zcode.cjs' });
  let manifestPath = `${file}.empty-response-retry.json`;
  if (before.state === 'stale' && fs.existsSync(manifestPath)) {
    // 旧版升级：沿用原来的备份，只更新 manifest 的补丁哈希。
    const previous = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const manifest = { ...previous, patchedHash: digest(result.text), marker: MARKER };
    atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    if (digest(fs.readFileSync(file)) !== hash) throw new Error('客户端文件在操作期间变化；未做修改');
    atomicWrite(file, result.text, fs.statSync(file).mode);
    if (!quiet) console.log('已把 empty-response 升级到 v4：空响应 + 流中途中断都会重开这一轮（最多 10 次）。');
    return 'applied';
  }
  const backup = `${file}.empty-response-retry-${version}-${hash.slice(0, 12)}.bak`;
  if (fs.existsSync(backup)) {
    if (digest(fs.readFileSync(backup)) !== hash) throw new Error('已有备份内容不匹配；未做修改');
  } else fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  const manifest = { version, backup: path.basename(backup), originalHash: hash, patchedHash: digest(result.text), marker: MARKER };
  atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  if (digest(fs.readFileSync(file)) !== hash) throw new Error('客户端文件在操作期间变化；未做修改');
  atomicWrite(file, result.text, fs.statSync(file).mode);
  if (!quiet) {
    console.log('已应用 empty-response：空响应、流中途中断都会重开这一轮，最多 10 次，线性 5/10/15/…/50 秒。');
    console.log('完全退出 ZCode（含托盘）后重新打开。');
  }
  return 'applied';
}

export function revertPatch({ file = locateBundle(), quiet = true } = {}) {
  const manifestPath = `${file}.empty-response-retry.json`;
  const currentHash = digest(fs.readFileSync(file));
  if (!fs.existsSync(manifestPath)) throw new Error('没有 empty-response manifest；未做修改');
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
  if (!['status', 'apply', 'revert'].includes(command)) throw new Error('用法: node scripts/patch-empty-response-retry.mjs status | apply | revert [--json]');
  const file = locateBundle();
  if (command === 'apply') return withLock(file, 'empty-response-retry', () => applyPatch({ file, quiet: false }));
  if (command === 'revert') return withLock(file, 'empty-response-retry', () => revertPatch({ file, quiet: false }));
  const version = readVersion(file);
  const status = probeBundle(fs.readFileSync(file, 'utf8'), version);
  if (process.argv.includes('--json')) console.log(JSON.stringify({ version, file, state: status.state, reason: status.reason, marker: MARKER }));
  else {
    console.log(`ZCode ${version}: ${file}`);
    console.log(`empty-response: ${status.state}${status.reason ? `（${status.reason}）` : ''}（空响应 / 流中途中断重开这一轮，最多 10 次，线性 5/10/15/…/50 秒）`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}