#!/usr/bin/env node
/**
 * ZCode host Cron terminal retry patch for the exact 4.2.0 ASAR layout.
 * Adds scheduler-owned retries only for complete, tool-free failed runs; each retry
 * gets a new runId and resumes the same task. Never retries arbitrary side effects.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { functionBodyEnd, registeredFunction } from './patch-retry-table.mjs';
import { createCronTerminalRetryRuntime } from '../lib/cron-terminal-retry.mjs';

export const APP_VERSION = '4.2.0';
export const MARKER = '/*zcode-auto-resume:cron-terminal-retry:4.2.0:v2*/';
export const END_MARKER = '/*zcode-auto-resume:cron-terminal-retry:4.2.0:end*/';
export const HOST_PATH = 'out/host/index.js';
const PACKAGE_PATH = 'package.json';
const TARGET_WYE = 'dispatchCronRun';
const TARGET_LTT = 'trackCronRunOutcome';
const MAX_HOST_BYTES = 32 * 1024 * 1024;

const digest = (input, algorithm = 'sha256') => createHash(algorithm).update(input).digest('hex');
const pad4 = length => (4 - (length % 4)) % 4;

function findEntry(node, target, prefix = '') {
  if (!node?.files || typeof node.files !== 'object') return null;
  for (const [name, child] of Object.entries(node.files)) {
    const current = prefix ? `${prefix}/${name}` : name;
    if (current === target) return child;
    if (child?.files) {
      const found = findEntry(child, target, current);
      if (found) return found;
    }
  }
  return null;
}

function collectPacked(node, prefix = '', output = []) {
  if (!node?.files || typeof node.files !== 'object') return output;
  for (const [name, child] of Object.entries(node.files)) {
    const current = prefix ? `${prefix}/${name}` : name;
    if (child?.files) collectPacked(child, current, output);
    else if (typeof child?.offset === 'string' && Number.isSafeInteger(child.size) && child.size >= 0 && !child.unpacked) {
      output.push({ path: current, entry: child, offset: Number(child.offset), size: child.size });
    }
  }
  return output;
}

export function parseAsarBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16 || buffer.readUInt32LE(0) !== 4) throw new Error('ASAR pickle header 不受支持');
  const headerSize = buffer.readUInt32LE(4);
  const jsonPickleSize = buffer.readUInt32LE(8);
  const jsonSize = buffer.readUInt32LE(12);
  const dataStart = 8 + headerSize;
  if (headerSize !== jsonPickleSize + 4 || jsonPickleSize !== jsonSize + pad4(jsonSize) + 4
    || dataStart !== 16 + jsonSize + pad4(jsonSize) || dataStart > buffer.length) throw new Error('ASAR header length/integrity 不匹配');
  const header = JSON.parse(buffer.subarray(16, 16 + jsonSize).toString('utf8'));
  if (!header || typeof header !== 'object' || !header.files) throw new Error('ASAR file tree 缺失');
  const packed = collectPacked(header);
  packed.sort((a, b) => a.offset - b.offset);
  let cursor = 0;
  for (const file of packed) {
    if (file.offset !== cursor || file.offset + file.size > buffer.length - dataStart) {
      throw new Error(`ASAR packed offset 非连续或越界：${file.path}`);
    }
    cursor += file.size;
  }
  if (dataStart + cursor !== buffer.length) throw new Error('ASAR packed payload 长度与归档文件长度不匹配');
  return { header, dataStart, packed, payloadSize: cursor, jsonSize };
}

function updateIntegrity(entry, bytes) {
  if (!entry.integrity) throw new Error('目标 host entry 缺少 ASAR integrity；拒绝修改');
  const algorithm = String(entry.integrity.algorithm || 'SHA256').toLowerCase();
  if (algorithm !== 'sha256') throw new Error(`不支持 ASAR integrity 算法 ${algorithm}`);
  const blockSize = entry.integrity.blockSize;
  if (!Number.isSafeInteger(blockSize) || blockSize <= 0) throw new Error('ASAR integrity blockSize 不合法');
  const blocks = [];
  for (let offset = 0; offset < bytes.length; offset += blockSize) {
    blocks.push(digest(bytes.subarray(offset, Math.min(bytes.length, offset + blockSize)), algorithm));
  }
  entry.integrity = { algorithm: 'SHA256', hash: digest(bytes, algorithm), blockSize, blocks };
}

export function rewriteAsarBuffer(buffer, replacements) {
  const parsed = parseAsarBuffer(buffer);
  const header = JSON.parse(JSON.stringify(parsed.header));
  const replacementMap = replacements instanceof Map ? replacements : new Map(Object.entries(replacements || {}));
  const packed = collectPacked(header).sort((a, b) => Number(a.entry.offset) - Number(b.entry.offset));
  const payloadParts = [];
  let offset = 0;
  for (const file of packed) {
    const replacement = replacementMap.get(file.path);
    const bytes = replacement === undefined
      ? buffer.subarray(parsed.dataStart + Number(file.entry.offset), parsed.dataStart + Number(file.entry.offset) + file.entry.size)
      : Buffer.isBuffer(replacement) ? replacement : Buffer.from(replacement);
    if (replacement !== undefined) updateIntegrity(file.entry, bytes);
    file.entry.offset = String(offset);
    file.entry.size = bytes.length;
    payloadParts.push(bytes);
    offset += bytes.length;
  }
  for (const file of replacementMap.keys()) {
    if (!packed.some(item => item.path === file)) throw new Error(`替换目标不是 packed ASAR 文件：${file}`);
  }
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const padding = Buffer.alloc(pad4(json.length));
  const padded = Buffer.concat([json, padding]);
  const jsonPickleSize = padded.length + 4;
  const headerSize = jsonPickleSize + 4;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerSize, 4);
  prefix.writeUInt32LE(jsonPickleSize, 8);
  prefix.writeUInt32LE(json.length, 12);
  return Buffer.concat([prefix, padded, ...payloadParts]);
}

function unique(text, token, label = token.slice(0, 100)) {
  const at = text.indexOf(token);
  if (at < 0 || text.indexOf(token, at + token.length) >= 0) throw new Error(`${label} 缺失或不唯一；未做修改`);
  return at;
}

function retryContextSource() {
  return `terminalRetry:{repo:Aa,taskId:p.taskId,runId:e.runId,automationId:e.automationId,workspaceKey:d,scheduledAt:u,trigger:l,attempt:(()=>{let m=/:retry:(\\d+)$/.exec(e.runId);return m?Number(m[1]):0})(),modelSelection:a,payload:{...e,targetTaskId:p.taskId,modelSelection:a},getTrajectory:x=>n.getModelTrajectory({taskId:x.taskId,limit:x.limit}),getAutomation:(id,key)=>Aa.get(id,key),getRun:id=>Aa.getRun(id),createRun:x=>Aa.ensureRunClaimed(x),fixRunModelSelection:(id,selection)=>Aa.fixRunModelSelection(id,selection),markRunDispatched:x=>Aa.markRunDispatch({runId:x.runId,dispatchStatus:"dispatched",sessionId:x.sessionId}),markOutcome:o=>ihe({runId:e.runId,automationId:e.automationId,workspaceKey:d,scheduledAt:u,trigger:l,outcome:o.outcome,error:o.error instanceof Error?o.error.message:o.error,repo:Aa,logWarn:(message,error)=>lt.warn(message,error)}),claimAutomation:()=>{let b=Aa.getDatabase();b.exec(\"BEGIN IMMEDIATE\");try{let r=b.prepare(\"UPDATE automations SET running=1,claimed_at=@now,updated_at=@now WHERE automation_id=@id AND workspace_key=@workspace_key AND lifecycle_status='active' AND enabled=1 AND (running=0 OR (running=1 AND EXISTS(SELECT 1 FROM automation_runs WHERE run_id=@run_id AND outcome='failed') AND NOT EXISTS(SELECT 1 FROM automation_runs WHERE automation_id=@id AND workspace_key=@workspace_key AND run_id<>@run_id AND dispatch_status='dispatched' AND (outcome IS NULL OR outcome='running'))))\").run({id:e.automationId,workspace_key:d,run_id:e.runId,now:Date.now()});b.exec(\"COMMIT\");return r.changes===1}catch(r){throw b.exec(\"ROLLBACK\"),r}},touchAutomationClaim:()=>{let b=Aa.getDatabase().prepare(\"UPDATE automations SET claimed_at=@now,updated_at=@now WHERE automation_id=@id AND workspace_key=@workspace_key AND lifecycle_status='active' AND enabled=1 AND running=1\").run({id:e.automationId,workspace_key:d,now:Date.now()});return b.changes===1},releaseAutomationClaim:()=>Aa.releaseClaim(e.automationId),dispose:()=>HS(Fye(p.taskId,f)),dispatch:x=>Wye(x)}`;
}

const INJECTED_RUNTIME = `${MARKER}\nconst __zcodeAutoResumeCronTerminalRetry=(${createCronTerminalRetryRuntime.toString()})();\n${END_MARKER}\n`;
const TRACK_OUTCOME_CALL = 'ihe({...e,outcome:o.outcome,error:o.error,repo:Aa,logWarn:i((s,a)=>lt.warn(s,a),"logWarn")})';
const TRACK_OUTCOME_RETRY = `e.terminalRetry?__zcodeAutoResumeCronTerminalRetry(e.terminalRetry,o).catch(x=>lt.warn("Cron terminal retry failed",x)):ihe({...e,outcome:o.outcome,error:o.error,repo:Aa,logWarn:i((s,a)=>lt.warn(s,a),"logWarn")})`;
const TRAJECTORY_COMPLETE = '__zcodeCronTrajectoryComplete';
const TRAJECTORY_INIT = 's=[],a=[],c=!1;';
const TRAJECTORY_INIT_PATCH = `s=[],a=[],c=!1,${TRAJECTORY_COMPLETE}=!0;`;
const TRAJECTORY_RETURN = 'return{taskId:e,available:!0,records:u,sourceFiles:s,truncated:l}';
const TRAJECTORY_RETURN_PATCH = `return{taskId:e,available:!0,complete:${TRAJECTORY_COMPLETE},records:u,sourceFiles:s,truncated:l}`;
const TRAJECTORY_DIRECTORY_READ = 'try{f=await HEe(p)}catch{continue}';
const TRAJECTORY_DIRECTORY_READ_PATCH = `try{f=await HEe(p)}catch{${TRAJECTORY_COMPLETE}=false;continue}`;
const TRAJECTORY_FILE_READ = 'catch(T){$Q.debug(void 0,`read failed taskId=${e} file=${k}`,T);continue}';
const TRAJECTORY_FILE_READ_PATCH = 'catch(T){$Q.debug(void 0,`read failed taskId=${e} file=${k}`,T);__zcodeCronTrajectoryComplete=false;continue}';
const TRAJECTORY_JSON_PARSE = 'try{N=JSON.parse(x)}catch{continue}';
const TRAJECTORY_JSON_PARSE_PATCH = `try{N=JSON.parse(x)}catch{${TRAJECTORY_COMPLETE}=false;continue}`;
const TRAJECTORY_RECORD = 'N.type!=="model_io"||N.sessionId!==e||(a.push(N),R=!0)';
const TRAJECTORY_RECORD_PATCH = `N.type!=="model_io"||N.sessionId!==e||(N.response&&typeof N.response==="object"&&!Array.isArray(N.response.toolCalls)&&(${TRAJECTORY_COMPLETE}=false),a.push(N),R=!0)`;
const TRAJECTORY_TRUNCATED = 'c||=P.truncated';
const TRAJECTORY_TRUNCATED_PATCH = `(${TRAJECTORY_COMPLETE}=P.truncated?false:${TRAJECTORY_COMPLETE}),c||=P.truncated`;
const TRAJECTORY_RESPONSE = 'toolCalls:d.map(l=>rxe(l))';
const TRAJECTORY_RESPONSE_PATCH = 'toolCalls:d.map(l=>rxe(l)),toolCallsComplete:Array.isArray(n.toolCalls)';
const WYE_LTT_TAIL = 'runId:e.runId,automationId:e.automationId,workspaceKey:d,scheduledAt:u,trigger:l})';

export function inspectCronHost(text, appVersion = APP_VERSION) {
  if (appVersion !== APP_VERSION) throw new Error(`不支持 ZCode Desktop ${appVersion}；未做修改`);
  const wye = registeredFunction(text, TARGET_WYE);
  const ltt = registeredFunction(text, TARGET_LTT);
  const trajectoryReader = registeredFunction(text, 'readModelTrajectory');
  const trajectoryMapper = registeredFunction(text, 'mapRecord');
  if (!wye.text.includes('ctt(e.runId,e.automationId)') || !wye.text.includes('e.targetTaskId?{taskId:e.targetTaskId}')) {
    throw new Error('Cron dispatcher runId/targetTaskId 生命周期特征不匹配；未做修改');
  }
  if (!wye.text.includes('n.resumeTask(') || !wye.text.includes('await n.sendPrompt(')
    || !wye.text.includes('outcome:"failed"')) throw new Error('Cron dispatcher resume/sendPrompt/failed 结构不匹配；未做修改');
  if (!ltt.text.includes('o.inputId===e.traceId') || !ltt.text.includes('onDynamicTaskTerminalOutcome')) {
    throw new Error('Cron terminal outcome listener 特征不匹配；未做修改');
  }
  const marked = text.includes(MARKER) || text.includes(END_MARKER);
  const trajectoryPatched = trajectoryReader.text.includes(TRAJECTORY_RETURN_PATCH);
  const mapperPatched = trajectoryMapper.text.includes(TRAJECTORY_RESPONSE_PATCH);
  // A patched host no longer contains the original anchors, so validate the exact
  // expectation for the state we are looking at instead of only the pristine text.
  const expectedTrajectory = marked
    ? [TRAJECTORY_INIT_PATCH, TRAJECTORY_DIRECTORY_READ_PATCH, TRAJECTORY_FILE_READ_PATCH, TRAJECTORY_JSON_PARSE_PATCH,
      TRAJECTORY_RECORD_PATCH, TRAJECTORY_TRUNCATED_PATCH, TRAJECTORY_RETURN_PATCH]
    : [TRAJECTORY_INIT, TRAJECTORY_DIRECTORY_READ, TRAJECTORY_FILE_READ, TRAJECTORY_JSON_PARSE,
      TRAJECTORY_RECORD, TRAJECTORY_TRUNCATED, TRAJECTORY_RETURN];
  if (!expectedTrajectory.every(anchor => trajectoryReader.text.includes(anchor))
    || !trajectoryMapper.text.includes(marked ? TRAJECTORY_RESPONSE_PATCH : TRAJECTORY_RESPONSE)) {
    throw new Error('Cron trajectory completeness anchor 不匹配；未做修改');
  }
  if (marked) {
    if (text.split(MARKER).length !== 2 || text.split(END_MARKER).length !== 2
      || !text.includes(INJECTED_RUNTIME) || !ltt.text.includes(TRACK_OUTCOME_RETRY)
      || !wye.text.includes(WYE_LTT_TAIL.replace('})', `,${retryContextSource()}})`))) {
      throw new Error('Cron retry 补丁 marker 不完整或内容不一致；未做修改');
    }
    return { state: 'patched', wye: wye.name, listener: ltt.name, trajectory: trajectoryReader.name, edits: [] };
  }
  if (Object.values({ marker: MARKER, end: END_MARKER }).some(value => text.includes(value))) {
    throw new Error('发现残缺 Cron retry marker；未做修改');
  }
  if (trajectoryPatched || mapperPatched) throw new Error('发现残缺 trajectory completeness 补丁；未做修改');
  const lttCall = unique(ltt.text, TRACK_OUTCOME_CALL, 'Cron terminal outcome 写入点');
  const wyeTail = unique(wye.text, WYE_LTT_TAIL, 'Cron run listener options');
  const expectedWye = WYE_LTT_TAIL.replace('})', `,${retryContextSource()}})`);
  const runtimeStart = text.slice(Math.max(0, wye.start - 6), wye.start) === 'async ' ? wye.start - 6 : wye.start;
  const trajectoryEdits = [
    [TRAJECTORY_INIT, TRAJECTORY_INIT_PATCH],
    [TRAJECTORY_DIRECTORY_READ, TRAJECTORY_DIRECTORY_READ_PATCH],
    [TRAJECTORY_FILE_READ, TRAJECTORY_FILE_READ_PATCH],
    [TRAJECTORY_JSON_PARSE, TRAJECTORY_JSON_PARSE_PATCH],
    [TRAJECTORY_RECORD, TRAJECTORY_RECORD_PATCH],
    [TRAJECTORY_TRUNCATED, TRAJECTORY_TRUNCATED_PATCH],
    [TRAJECTORY_RETURN, TRAJECTORY_RETURN_PATCH],
  ].map(([before, after]) => {
    const at = unique(trajectoryReader.text, before, 'Cron trajectory completeness anchor');
    return { start: trajectoryReader.start + at, end: trajectoryReader.start + at + before.length, replacement: after };
  });
  const responseAt = unique(trajectoryMapper.text, TRAJECTORY_RESPONSE, 'Cron toolCalls shape anchor');
  return {
    state: 'original', wye: wye.name, listener: ltt.name, trajectory: trajectoryReader.name,
    edits: [
      { start: runtimeStart, end: runtimeStart, replacement: INJECTED_RUNTIME },
      { start: ltt.start + lttCall, end: ltt.start + lttCall + TRACK_OUTCOME_CALL.length, replacement: TRACK_OUTCOME_RETRY },
      { start: wye.start + wyeTail, end: wye.start + wyeTail + WYE_LTT_TAIL.length, replacement: expectedWye },
      ...trajectoryEdits,
      { start: trajectoryMapper.start + responseAt, end: trajectoryMapper.start + responseAt + TRAJECTORY_RESPONSE.length, replacement: TRAJECTORY_RESPONSE_PATCH },
    ],
  };
}

export function patchCronHost(text, appVersion = APP_VERSION) {
  const status = inspectCronHost(text, appVersion);
  if (status.state === 'patched') return { text, status, changes: 0 };
  let output = text;
  for (const edit of [...status.edits].sort((a, b) => b.start - a.start)) {
    output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }
  const verified = inspectCronHost(output, appVersion);
  if (verified.state !== 'patched') throw new Error('Cron retry 补丁结果校验失败；未做修改');
  return { text: output, status: verified, changes: status.edits.length };
}

export function inspectAsarBuffer(buffer) {
  const parsed = parseAsarBuffer(buffer);
  const packageEntry = findEntry(parsed.header, PACKAGE_PATH);
  const hostEntry = findEntry(parsed.header, HOST_PATH);
  if (!packageEntry || !hostEntry) throw new Error('ASAR 缺少 package.json 或 out/host/index.js');
  const packageBytes = buffer.subarray(parsed.dataStart + Number(packageEntry.offset), parsed.dataStart + Number(packageEntry.offset) + packageEntry.size);
  const packageJson = JSON.parse(packageBytes.toString('utf8'));
  const hostBytes = buffer.subarray(parsed.dataStart + Number(hostEntry.offset), parsed.dataStart + Number(hostEntry.offset) + hostEntry.size);
  const terminal = inspectCronHost(hostBytes.toString('utf8'), packageJson.version);
  return { ...parsed, packageVersion: packageJson.version, hostEntry, hostText: hostBytes.toString('utf8'), terminal };
}

export function patchAsarBuffer(buffer) {
  const before = inspectAsarBuffer(buffer);
  if (before.terminal.state === 'patched') return { buffer, status: before, changes: 0 };
  const result = patchCronHost(before.hostText, before.packageVersion);
  const output = rewriteAsarBuffer(buffer, new Map([[HOST_PATH, Buffer.from(result.text, 'utf8')]]));
  const after = inspectAsarBuffer(output);
  if (after.terminal.state !== 'patched') throw new Error('ASAR Cron retry 补丁结果校验失败；未做修改');
  return { buffer: output, status: after, changes: result.changes };
}

function asarPath() {
  if (process.env.ZCODE_ASAR_PATH) return path.resolve(process.env.ZCODE_ASAR_PATH);
  let local = {};
  try { local = JSON.parse(fs.readFileSync(new URL('./.local-paths.json', import.meta.url), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('scripts/.local-paths.json 无法解析；未做修改'); }
  const candidate = local.appAsar || 'F:/AdobeAll/ZCode/resources/app.asar';
  return path.resolve(candidate);
}

function atomicWrite(file, bytes, mode) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try { fs.writeFileSync(temp, bytes, { flag: 'wx', mode }); fs.renameSync(temp, file); }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}

function withLock(file, action) {
  const lock = `${file}.cron-terminal-retry.lock`;
  const fd = fs.openSync(lock, 'wx');
  try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() })); return action(); }
  finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}

function applyFile(file, manifestPath) {
  const before = fs.readFileSync(file);
  const originalHash = digest(before);
  const result = patchAsarBuffer(before);
  if (result.changes === 0) { console.log('Cron terminal retry 补丁已存在，无需重复应用'); return; }
  const tempHost = path.join(os.tmpdir(), `zcode-cron-host-${process.pid}-${Date.now()}.mjs`);
  const version = result.status.packageVersion;
  const parsedBefore = parseAsarBuffer(before);
  const hostBefore = findEntry(parsedBefore.header, HOST_PATH);
  const hostAfter = findEntry(parseAsarBuffer(result.buffer).header, HOST_PATH);
  const afterParsed = parseAsarBuffer(result.buffer);
  const hostBytes = result.buffer.subarray(afterParsed.dataStart + Number(hostAfter.offset), afterParsed.dataStart + Number(hostAfter.offset) + hostAfter.size);
  try {
    fs.writeFileSync(tempHost, hostBytes);
    const check = spawnSync(process.execPath, ['--check', tempHost], { encoding: 'utf8', timeout: 120000, maxBuffer: 32768 });
    if (check.status !== 0) throw new Error(check.stderr || 'host bundle syntax check failed');
    const backup = `${file}.cron-terminal-retry-${version}-${originalHash.slice(0, 12)}.bak`;
    if (fs.existsSync(backup)) {
      if (digest(fs.readFileSync(backup)) !== originalHash) throw new Error('已有 ASAR 备份哈希不匹配；未做修改');
    } else fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    const manifest = { appVersion: version, backup: path.basename(backup), originalHash, patchedHash: digest(result.buffer), marker: MARKER };
    atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    if (digest(fs.readFileSync(file)) !== originalHash) throw new Error('ASAR 在 apply 期间发生变化；未做修改');
    atomicWrite(file, result.buffer, fs.statSync(file).mode);
    console.log(`已应用 Cron terminal 有界重试补丁：${version}，同一 task 新 runId，最多 10 次；真实客户端未重启。`);
  } finally { fs.rmSync(tempHost, { force: true }); }
}

function revertFile(file, manifestPath) {
  const current = fs.readFileSync(file);
  const currentHash = digest(current);
  if (!fs.existsSync(manifestPath)) throw new Error('没有 Cron terminal retry manifest；未做修改');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.marker !== MARKER || manifest.patchedHash !== currentHash) throw new Error('ASAR marker/hash 不匹配或文件已升级；拒绝回退');
  if (path.basename(manifest.backup) !== manifest.backup) throw new Error('ASAR backup path 无效');
  const backup = fs.readFileSync(path.join(path.dirname(file), manifest.backup));
  if (digest(backup) !== manifest.originalHash || digest(fs.readFileSync(file)) !== currentHash) throw new Error('ASAR backup 或当前文件校验失败');
  atomicWrite(file, backup, fs.statSync(file).mode);
  console.log('Cron terminal retry ASAR 已精确恢复；无需重打包。');
}

function main() {
  const command = process.argv[2] || 'status';
  if (!['status', 'apply', 'revert'].includes(command)) throw new Error('用法: node scripts/patch-cron-terminal-retry.mjs status | apply | revert');
  const file = asarPath();
  const manifestPath = `${file}.cron-terminal-retry.json`;
  if (command === 'apply') return withLock(file, () => applyFile(file, manifestPath));
  if (command === 'revert') return withLock(file, () => revertFile(file, manifestPath));
  const status = inspectAsarBuffer(fs.readFileSync(file));
  console.log(JSON.stringify({ file, appVersion: status.packageVersion, state: status.terminal.state, host: HOST_PATH }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
}
