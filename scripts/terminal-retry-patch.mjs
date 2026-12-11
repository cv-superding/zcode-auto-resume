import { createHash } from 'node:crypto';
import { classifyTerminalFailure, createTerminalRetryController } from '../lib/terminal-retry.mjs';
import { installTerminalRetryPrototype } from '../lib/terminal-runtime.mjs';

const MARKERS = Object.freeze({
  '0.18.3': { marker: '/*zcode-auto-resume:terminal-0183:v2*/', end: '/*zcode-auto-resume:terminal-0183:end*/' },
  '0.18.4': { marker: '/*zcode-auto-resume:terminal-0184:v1*/', end: '/*zcode-auto-resume:terminal-0184:end*/' },
});
const LEGACY_MARKER = '/*zcode-auto-resume:terminal-0183:v1*/';
const LEGACY_HASH = '067d64a8673f3a15d38f97efa64d477a986ddde4962025088dc1863732d93b5f';
const LEGACY_END = '/*zcode-auto-resume:terminal-0183:end*/';
const normalize = text => text.replace(/\r\n/g, '\n');

// The runtime decides "ordinary Desktop input" from the native intent only. These
// tokens prove the installed build still builds and forwards that intent; the
// patch never rewrites the Desktop send functions themselves.
const ORIGIN_TOKENS = [
  ['inputOrigin:e.inputOrigin??t.inputOrigin', 'intent 来源字段'],
  ['inputOrigin:u.inputOrigin', '桌面发送来源'],
  ['intent:n.intent,', 'intent 转发'],
  ['n?.intent?.modelSelection??(n&&"executionSelection"in n?n.executionSelection:this.getSessionModelSelection())', '模型选择优先级'],
];

export function terminalEdits(text, version, { registeredFunction, functionBodyEnd }) {
  const markers = MARKERS[version];
  if (!markers) return { state: 'not-supported', edits: [] };
  let target;
  if (version === '0.18.3') {
    const candidates = [];
    const pattern = /function [A-Za-z_$][\w$]*\(([A-Za-z_$][\w$]*)\)\{let ([A-Za-z_$][\w$]*)=\1\.prototype;/g;
    for (const match of text.matchAll(pattern)) {
      const end = functionBodyEnd(text, match.index + match[0].indexOf('{'));
      const body = text.slice(match.index, end);
      if (body.includes(match[2] + '.executeTurnCommand=function(') && body.includes('.admitPrompt=')) candidates.push({ start: match.index, end, prototype: match[2], body });
    }
    if (candidates.length !== 1) throw new Error('0.18.3 会话方法安装器必须唯一；未做修改');
    target = candidates[0];
  } else {
    const installer = registeredFunction(text, 'installAgentRuntimeMethods');
    const header = /^function [A-Za-z_$][\w$]*\(([A-Za-z_$][\w$]*)\)\{let ([A-Za-z_$][\w$]*)=\1\.prototype;/.exec(installer.text);
    if (!header || installer.start < 0) throw new Error('0.18.4 会话方法安装器参数特征不匹配；未做修改');
    target = { start: installer.start, end: installer.start + installer.text.length, prototype: header[2], body: installer.text };
  }
  function bound(name) {
    const key = target.prototype + '.' + name + '=';
    const at = target.body.indexOf(key);
    if (at < 0 || target.body.indexOf(key, at + key.length) !== -1) throw new Error(name + ' 会话绑定不唯一；未做修改');
    const binding = /^[A-Za-z_$][\w$]*/.exec(target.body.slice(at + key.length))?.[0];
    const signature = 'function ' + binding + '(';
    const start = text.indexOf(signature);
    if (!binding || start < 0 || text.indexOf(signature, start + signature.length) !== -1) throw new Error(name + ' 会话方法定义不唯一；未做修改');
    const header = /^function [A-Za-z_$][\w$]*\([^)]*\)\{/.exec(text.slice(start));
    if (!header) throw new Error(name + ' 会话方法参数特征不匹配；未做修改');
    return { name: binding, text: text.slice(start, functionBodyEnd(text, start + header[0].length - 1)) };
  }
  const ordinary = bound('executeTurn');
  const admission = bound('admitPrompt');
  const stop = bound('stopActiveForegroundExecution');
  const idle = bound('hasActiveOrQueuedTurnWork');
  bound('enqueueDeferredInput');
  bound('steerTurn');
  const execute = registeredFunction(text, 'executeTurnCommand');
  const guard = registeredFunction(text, 'canRetryStreamFailure');
  if (ordinary.name !== registeredFunction(text, 'executeTurn').name || admission.name !== registeredFunction(text, 'admitPrompt').name
    || !admission.text.includes('requireIdle') || !admission.text.includes('reserveTurnStart') || !admission.text.includes('completion:')
    || !stop.text.includes('expectedForegroundExecutionId') || !stop.text.includes('foregroundExecutionId') || !stop.text.includes('kind:"idle"')
    || !idle.text.includes('foregroundPromotionLease') || !idle.text.includes('runtimeCommandQueue.hasPending()')
    || !execute.text.includes('finishActiveTurn') || !execute.text.includes('q.dispose()')
    || !guard.text.includes('emittedRetryBoundaryEvent')) throw new Error(version + ' 续跑生命周期特征不匹配；未做修改');
  for (const [token, label] of ORIGIN_TOKENS) {
    if (!text.includes(token)) throw new Error(version + ' ' + label + '特征缺失；未做修改');
  }
  const block = markers.marker + '\n(()=>{\n' + [classifyTerminalFailure, createTerminalRetryController, installTerminalRetryPrototype].map(fn => normalize(fn.toString())).join('\n')
    + '\ninstallTerminalRetryPrototype(' + target.prototype + ');\n})();\n' + markers.end;
  const marker = markers.marker;
  const endMarker = markers.end;
  if (text.includes(marker)) {
    if (text.split(marker).length !== 2 || text.split(endMarker).length !== 2
      || text.includes(LEGACY_MARKER)
      || Object.values(MARKERS).some(value => value.marker !== marker && (text.includes(value.marker) || text.includes(value.end)))
      || !normalize(target.body).includes(block)) throw new Error('失败后续跑补丁不完整或版本不一致；未做修改');
    return { state: 'patched', edits: [] };
  }
  if (version === '0.18.3' && text.includes(LEGACY_MARKER)) {
    const start = text.indexOf(LEGACY_MARKER);
    const end = text.indexOf(LEGACY_END, start) + LEGACY_END.length;
    const legacy = text.slice(start, end);
    if (text.split(LEGACY_MARKER).length !== 2 || text.split(LEGACY_END).length !== 2 || !target.body.includes(legacy)
      || createHash('sha256').update(normalize(legacy)).digest('hex') !== LEGACY_HASH) {
      throw new Error('旧版续跑补丁不完整或已被修改；未做修改');
    }
    return { state: 'outdated', edits: [{ start, end, replacement: block }] };
  }
  if (text.includes(LEGACY_MARKER)
    || Object.values(MARKERS).some(value => value.marker !== marker && (text.includes(value.marker) || text.includes(value.end)))) {
    throw new Error('发现其他版本或残缺失败后续跑补丁；未做修改');
  }
  if (text.includes(endMarker)) throw new Error('发现残缺失败后续跑补丁；未做修改');
  return { state: 'original', edits: [{ start: target.end - 1, end: target.end - 1, replacement: ';' + block }] };
}
