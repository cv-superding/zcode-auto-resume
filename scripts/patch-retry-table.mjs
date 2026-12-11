#!/usr/bin/env node
/**
 * ZCode 有界恢复补丁：Start Plan 退避表 + 0.18.0 分类 + 0.18.3/0.18.4 terminal 续跑。
 * 不修改流重放保护、工具执行、权限或取消逻辑；不是无限自动续跑。
 *
 * node scripts/patch-retry-table.mjs status | apply | revert [--json]
 * 路径：ZCODE_CJS_PATH / scripts/.local-paths.json 的 zcodeCjs / 常见安装位置。
 * apply 创建带版本与内容摘要的独立备份；revert 校验当前文件，拒绝跨升级回退。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { terminalEdits } from './terminal-retry-patch.mjs';
import { inspectAdmissionRetry, patchAdmissionRetry } from './patch-start-plan-admission-retry.mjs';

const DELAYS = [1000, 2000, 5000, 10000, 15000, 30000, 45000, ...Array(24).fill(60000)];
const LEGACY_DELAYS = [1000, 2000, 5000, 10000, 15000, 30000, 45000, 60000, 60000, 60000];
const HELPER = '__zcodeAutoResumeTransient018';
const MARKER = '/*zcode-auto-resume:transient-018:v1*/';
const END_MARKER = '/*zcode-auto-resume:transient-018:end*/';
const ID = '[A-Za-z_$][\\w$]*';

// 仅用于未知错误的最后兜底。现有业务码、HTTP、取消等分支仍然先执行。
function __zcodeAutoResumeTransient018(error, message, statusCode) {
  try {
    const parts = [typeof message === 'string' ? message.slice(0, 2048) : ''];
    let opaqueMagpieError = false;
    const seen = new Set();
    let current = error;
    for (let depth = 0; current && depth < 5 && !seen.has(current); depth += 1) {
      if (typeof current !== 'object' && typeof current !== 'function') break;
      seen.add(current);
      if (current.isRetryable === false || current.retryable === false || current.cancelled === true || current.aborted === true) return false;
      // A generic openai_error is ambiguous: only the observed branded magpie form
      // is a recovery candidate; existing native budgets still cap every attempt.
      if (current.name === 'ProviderBusinessError' && current.code === 'PROVIDER_BUSINESS_ERROR'
        && current.providerId === 'magpie' && /^openai_error$/i.test(String(current.providerMessage ?? current.message).trim())) opaqueMagpieError = true;
      for (const code of [statusCode, current.statusCode, current.responseStatus, current.status]) {
        const number = typeof code === 'number' ? code : /^\d{3}$/.test(String(code)) ? Number(code) : 0;
        if (number >= 400 && number < 500 && number !== 408 && number !== 429) return false;
      }
      for (const key of ['name', 'message', 'providerMessage', 'statusMessage', 'responseBodySummary', 'code', 'providerCode', 'reason']) {
        if (typeof current[key] === 'string') parts.push(current[key].slice(0, 2048));
      }
      current = current.cause;
    }
    const text = parts.join(' ');
    if (/abort|cancel|unauthor|forbidden|auth(?:entication|orization)?[_ -]?(?:fail|error)|invalid.{0,24}(?:api[_ -]?key|credential)|quota|billing|payment|insufficient.{0,20}(?:balance|funds)|model.{0,20}not[_ -]?(?:found|exist)|unknown[_ -]?model|context.{0,20}(?:length|limit|exceed)|invalid[_ -]?request|policy[_ -]?(?:block|reject)|safety|content[_ -]?filter|认证|鉴权|余额不足|配额|上下文.{0,10}(?:超限|过长)|模型不存在|主动停止/i.test(text)) return false;
    return opaqueMagpieError || /\b(?:upstream(?: service)? (?:is )?(?:temporarily unavailable|unavailable|overloaded)|service (?:is )?(?:temporarily unavailable|unavailable)|temporarily unavailable)\b|(?:当前)?系统繁忙|上游服务暂时不可用/i.test(text);
  } catch {
    return false;
  }
}

const HELPER_SOURCE = `${MARKER}\n${__zcodeAutoResumeTransient018.toString()}\n${END_MARKER}\n`;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function functionBodyEnd(text, openBrace) {
  let depth = 0;
  let quote = '';
  let escaped = false;
  let previous = '';
  let previousWord = '';
  const regexPrefixWords = new Set(['return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of', 'yield', 'await', 'else', 'do']);
  for (let i = openBrace; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; previous = 'value'; previousWord = ''; continue; }
    if (char === '/' && next === '/') {
      const end = text.indexOf('\n', i + 2);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw new Error('分类器注释未闭合；未做修改');
      i = end + 1;
      continue;
    }
    if (char === '/' && (/[([{=,:;!&|?+*%^~<>-]/.test(previous) || regexPrefixWords.has(previousWord))) {
      let inClass = false;
      let regexEscaped = false;
      let end = i + 1;
      for (; end < text.length; end += 1) {
        const current = text[end];
        if (regexEscaped) { regexEscaped = false; continue; }
        if (current === '\\') { regexEscaped = true; continue; }
        if (current === '[') inClass = true;
        else if (current === ']') inClass = false;
        else if (current === '/' && !inClass) break;
        else if (current === '\n' && !inClass) break;
      }
      if (text[end] === '/') {
        while (/[a-z]/i.test(text[end + 1] || '')) end += 1;
        i = end;
        previous = 'value';
        previousWord = '';
        continue;
      }
    }
    if (/[A-Za-z0-9_$]/.test(char)) {
      let end = i + 1;
      while (/[A-Za-z0-9_$]/.test(text[end] || '')) end += 1;
      previousWord = text.slice(i, end);
      previous = 'value';
      i = end - 1;
      continue;
    }
    if (!/\s/.test(char)) { previous = char; previousWord = ''; }
    if (char === '{') depth += 1;
    else if (char === '}' && --depth === 0) return i + 1;
  }
  throw new Error('分类器函数体未闭合；未做修改');
}

export function registeredFunction(text, registration) {
  const matches = [...text.matchAll(new RegExp(`${ID}\\((${ID}),"${registration}"\\)`, 'g'))];
  if (matches.length !== 1) throw new Error(`${registration}: 需要唯一注册，实际 ${matches.length} 处；未做修改`);
  const name = matches[0][1];
  const definitions = [...text.matchAll(new RegExp(`function ${escapeRegex(name)}\\(([^)]*)\\)\\{`, 'g'))];
  if (definitions.length !== 1) throw new Error(`${registration}: 函数定义不唯一；未做修改`);
  const definition = definitions[0];
  const bodyEnd = functionBodyEnd(text, definition.index + definition[0].length - 1);
  return { name, args: definition[1].split(','), start: definition.index, text: text.slice(definition.index, bodyEnd) };
}

function classifierEdits(text) {
  if (text.includes(MARKER)) {
    if (text.split(MARKER).length !== 2 || !text.includes(HELPER_SOURCE)) throw new Error('上游补丁标记与内容不一致；未做修改');
    const ordinary = registeredFunction(text, 'classifyModelFailure');
    const business = registeredFunction(text, 'classifyProviderBusinessFailure');
    if (!ordinary.text.includes(`||${HELPER}(`) || !business.text.includes(`:${HELPER}(`)) throw new Error('上游补丁不完整；未做修改');
    return { state: 'patched', edits: [] };
  }
  if (text.includes(HELPER)) throw new Error('发现未知版本上游补丁；未做修改');
  const ordinary = registeredFunction(text, 'classifyModelFailure');
  const business = registeredFunction(text, 'classifyProviderBusinessFailure');
  const ordinaryPattern = new RegExp(`let (?<flag>${ID})=(?<marked>${ID})\\((?<error>${ID})\\);return\\{code:(?<codes>${ID})\\.ModelRequestFailed,message:\\k<flag>\\?"Provider marked the model request as retryable\\.":"Model request failed\\.",reason:\\k<flag>\\?(?<reasons>${ID})\\.ServerError:\\k<reasons>\\.Unknown,retryReason:\\k<flag>\\?(?<retryReasons>${ID})\\.ServerError:\\k<retryReasons>\\.NetworkError,retryable:\\k<flag>,retryAfterMs:(?<after>${ID}),statusCode:(?<status>${ID})\\}\\}\\s*$`);
  const businessPattern = new RegExp(`:\\{code:(?<codes>${ID})\\.ModelRequestFailed,message:(?<message>${ID}),reason:(?<reasons>${ID})\\.Unknown,retryReason:(?<retry>${ID}),retryable:!1,retryAfterMs:(?<after>${ID}),statusCode:(?<status>${ID})\\}\\}\\s*$`);
  const a = ordinary.text.match(ordinaryPattern);
  const b = business.text.match(businessPattern);
  if (!a || !b) throw new Error('0.18.0 分类器末尾特征不匹配；未做修改');
  // 读取原有 retryReason 枚举，不依赖压缩后的变量名。
  const retryEnum = business.text.match(new RegExp(`let ${escapeRegex(b.groups.retry)}=${escapeRegex(b.groups.status)}!==void 0&&${escapeRegex(b.groups.status)}>=500\\?(${ID})\\.ServerError:\\1\\.NetworkError;return `));
  if (!retryEnum) throw new Error('业务分类器重试枚举特征不匹配；未做修改');
  const ag = a.groups;
  const bg = b.groups;
  const ordinaryReplacement = a[0].replace(`${ag.marked}(${ag.error});`, `${ag.marked}(${ag.error})||${HELPER}(${ag.error},"",${ag.status});`);
  const transient = `{code:${bg.codes}.ModelRequestFailed,message:${bg.message},reason:${bg.reasons}.ServerError,retryReason:${retryEnum[1]}.ServerError,retryable:!0,retryAfterMs:${bg.after},statusCode:${bg.status}}`;
  const businessReplacement = `:${HELPER}(${business.args[0]},${bg.message},${bg.status})?${transient}${b[0]}`;
  return { state: 'original', edits: [
    { start: ordinary.start, end: ordinary.start, replacement: HELPER_SOURCE },
    { start: ordinary.start + a.index, end: ordinary.start + a.index + a[0].length, replacement: ordinaryReplacement },
    { start: business.start + b.index, end: business.start + b.index + b[0].length, replacement: businessReplacement },
  ] };
}

export function inspectBundle(text, version) {
  if (!/^0\.(16|17)\.\d+$/.test(version) && !['0.18.0', '0.18.3', '0.18.4'].includes(version)) throw new Error(`不支持 ZCode ${version}；未做修改`);
  const tables = [];
  if (version === '0.18.4') {
    const admission = inspectAdmissionRetry(text);
    tables.push({ start: admission.start, end: admission.end, name: admission.table, state: admission.state });
  } else {
    for (const match of text.matchAll(/([A-Za-z_$][\w$]*)=\[((?:\d+(?:e\d+)?)(?:,\d+(?:e\d+)?)+)\]/gi)) {
      const values = match[2].split(',').map(Number);
      if (values[0] !== 1000 || values[1] !== 2000) continue;
      const context = text.slice(Math.max(0, match.index - 400), match.index + match[0].length + 400);
      if (!/new Set\(\["(?:builtin|account):(?:bigmodel|zai)-start-plan"/.test(context)) continue;
      const state = same(values, DELAYS) ? 'patched' : same(values, [1000, 2000]) || same(values, LEGACY_DELAYS) ? 'original' : 'unsupported';
      tables.push({ start: match.index, end: match.index + match[0].length, name: match[1], state });
    }
  }
  if (!tables.length || tables.length > 2 || tables.some((table) => table.state === 'unsupported')) throw new Error('Start Plan 重试表缺失、未知或匹配数量异常；未做修改');
  const upstream = version === '0.18.0' ? classifierEdits(text) : { state: 'not-applicable', edits: [] };
  const terminal = terminalEdits(text, version, { registeredFunction, functionBodyEnd });
  return { version, tables, startPlan: tables.every((table) => table.state === 'patched') ? 'patched' : 'original', upstream, terminal };
}

export function patchBundle(text, version) {
  const status = inspectBundle(text, version);
  if (version === '0.18.4') {
    const admission = patchAdmissionRetry(text);
    let patched = admission.text;
    const terminal = terminalEdits(patched, version, { registeredFunction, functionBodyEnd });
    for (const edit of [...terminal.edits].sort((a, b) => b.start - a.start)) {
      patched = patched.slice(0, edit.start) + edit.replacement + patched.slice(edit.end);
    }
    const finalStatus = inspectBundle(patched, version);
    if (finalStatus.startPlan !== 'patched' || finalStatus.terminal.state !== 'patched') throw new Error('0.18.4 terminal retry 补丁结果校验失败；未做修改');
    return { text: patched, status: finalStatus, changes: admission.changes + terminal.edits.length };
  }
  const edits = status.tables.filter((table) => table.state !== 'patched').map((table) => ({
    start: table.start, end: table.end, replacement: `${table.name}=${JSON.stringify(DELAYS)}`,
  })).concat(status.upstream.edits, status.terminal.edits);
  let patched = text;
  for (const edit of edits.sort((a, b) => b.start - a.start)) patched = patched.slice(0, edit.start) + edit.replacement + patched.slice(edit.end);
  inspectBundle(patched, version);
  return { text: patched, status: inspectBundle(patched, version), changes: edits.length };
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

function revertBundle(file, manifestPath) {
  const initialHash = digest(fs.readFileSync(file));
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (initialHash !== manifest.patchedHash) throw new Error('客户端文件已变化（可能升级）；拒绝用过期备份还原');
  if (path.basename(manifest.backup) !== manifest.backup) throw new Error('备份路径无效；未做修改');
  const original = fs.readFileSync(path.join(path.dirname(file), manifest.backup));
  if (digest(original) !== manifest.originalHash) throw new Error('备份校验失败；未做修改');
  if (digest(fs.readFileSync(file)) !== initialHash) throw new Error('客户端文件在回退期间变化；未做修改');
  atomicWrite(file, original, fs.statSync(file).mode);
  console.log('已恢复本次 apply 前的客户端文件；重启 ZCode 后生效（旧补丁如原本存在也会保留）');
}

function applyBundle(file, manifestPath) {
  const bytes = fs.readFileSync(file);
  const hash = digest(bytes);
  const version = readVersion(file);
  const result = patchBundle(bytes.toString('utf8'), version);
  new vm.Script(result.text, { filename: 'zcode.cjs' });
  if (result.changes === 0) {
    console.log('已是补丁状态，无需重复应用');
    return;
  }
  const backup = `${file}.auto-resume-${version}-${hash.slice(0, 12)}.bak`;
  if (fs.existsSync(backup)) {
    if (digest(fs.readFileSync(backup)) !== hash) throw new Error('已有备份内容不匹配；未做修改');
  } else fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  const manifest = { version, backup: path.basename(backup), originalHash: hash, patchedHash: digest(result.text) };
  atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  if (digest(fs.readFileSync(file)) !== hash) throw new Error('客户端文件在操作期间变化；未做修改');
  atomicWrite(file, result.text, fs.statSync(file).mode);
  const startPlanDescription = version === '0.18.4'
    ? `Start Plan ${result.status.tables[0].name} 5 档（等待 5/10/15/20/25 秒）`
    : 'Start Plan 31 档';
  const terminalDescription = version === '0.18.3' ? 'patched v2' : version === '0.18.4' ? 'patched v1' : 'not-supported';
  console.log(`已应用 ${result.changes} 处修改；${startPlanDescription}；upstream classifier: ${version === '0.18.0' ? 'patched' : 'not-applicable'}；terminal resume: ${terminalDescription}（各类可恢复故障最多 5 次）`);
  console.log('已保存独立版本备份。完全退出 ZCode（含托盘）后重新打开；不会重启或重提正在运行的任务。');
}

function main() {
  const command = process.argv[2] || 'status';
  if (!['status', 'apply', 'revert'].includes(command)) throw new Error('用法: node scripts/patch-retry-table.mjs status | apply | revert [--json]');
  const file = locate();
  const manifestPath = `${file}.auto-resume-recovery.json`;
  if (command === 'revert') return withPatchLock(file, () => revertBundle(file, manifestPath));
  if (command === 'apply') return withPatchLock(file, () => applyBundle(file, manifestPath));

  const version = readVersion(file);
  const status = inspectBundle(fs.readFileSync(file, 'utf8'), version);
  const terminalRevision = status.terminal.state === 'patched' ? (version === '0.18.4' ? 1 : 2)
    : status.terminal.state === 'outdated' ? 1 : null;
  if (process.argv.includes('--json')) console.log(JSON.stringify({ version, startPlan: status.startPlan, tableCount: status.tables.length, upstream: status.upstream.state, terminalResume: status.terminal.state, terminalResumeRevision: terminalRevision }));
  else {
    console.log(`ZCode ${version}: ${file}`);
    console.log(version === '0.18.4'
      ? `Start Plan: ${status.startPlan}（${status.tables[0].name}，5 档，等待 5/10/15/20/25 秒）`
      : `Start Plan: ${status.startPlan}（${status.tables.length} 处；31 档，总延迟 1548 秒，另加请求耗时）`);
    console.log(`upstream classifier: ${status.upstream.state}（仅 0.18.0；保留原生流重放保护）`);
    console.log(`terminal resume: ${status.terminal.state}（${version === '0.18.3' ? '0.18.3 v2' : version === '0.18.4' ? '0.18.4 v1' : '仅支持 0.18.3/0.18.4'} 等待 5/10/15/20/25 秒，各类故障最多 5 次）`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
