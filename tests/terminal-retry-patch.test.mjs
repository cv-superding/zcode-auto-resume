import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import { terminalEdits } from '../scripts/terminal-retry-patch.mjs';
import { functionBodyEnd, registeredFunction } from '../scripts/patch-retry-table.mjs';

function fixture() {
  return `function r(e){return e}
function IF(e,t){return{sourceCommandId:e.commandId,clientId:e.clientId||"cli",kind:e.type==="compact"?"compact":e.type==="sendGoalCommand"?"sendGoalCommand":"sendText",text:t.text,...e.inputOrigin??t.inputOrigin?{inputOrigin:e.inputOrigin??t.inputOrigin}:{},...t.botGroupSource?{botGroupSource:t.botGroupSource}:{},...t.source?{source:t.source}:{},requestedDelivery:t.requestedDelivery}}
function W(e,t,n=t.text){return{kind:"sendText",...e.inputOrigin??t.inputOrigin?{inputOrigin:e.inputOrigin??t.inputOrigin}:{},text:t.text}}
async function C9c(e,t){let n=t.payload,o={...n,...gk(n.text,n.genUiContext)};let W;W=v({text:u.text,inputOrigin:u.inputOrigin,botGroupSource:u.botGroupSource})}
async function qNi(e,t,n){let h;h=await t.app.sendInput({text:n.content},{delivery:"start_turn",intent:n.intent,queryId:n.inputId})}
function Execute(e,t,n){let i=mri(this,n);n=i.options;let a=n?.intent?.modelSelection??(n&&"executionSelection"in n?n.executionSelection:this.getSessionModelSelection()),c=n?.modelExecution?.selectionFallback?structuredClone("highspeedFallbackSelection"in n.modelExecution?n.modelExecution.highspeedFallbackSelection:this.getSessionModelSelection()):void 0;this.finishActiveTurn();q.dispose()}
function Send(e,t,n){return Promise.resolve()}
function Admit(e,t,n){if(n.requireIdle)this.reserveTurnStart();return{completion:Promise.resolve()}}
function Stop(e={}){let t=this.activeForegroundExecution;if(!t)return{kind:"idle"};if(e.expectedForegroundExecutionId!==t.foregroundExecutionId)return{kind:"mismatch"};return{kind:"stopped"}}
function Idle(){return this.foregroundPromotionLease!==void 0||this.runtimeCommandQueue.hasPending()}
function Queue(e){return e}
function Steer(e){return e}
function Guard(e){return !e.emittedRetryBoundaryEvent}
function OtherIdle(){return false}
function Install(e){let t=e.prototype;t.executeTurn=Send,t.admitPrompt=Admit,t.executeTurnCommand=function(...n){return Execute.apply(this,n)},t.stopActiveForegroundExecution=Stop,t.hasActiveOrQueuedTurnWork=Idle,t.enqueueDeferredInput=Queue,t.steerTurn=Steer}
r(Send,"executeTurn");r(Admit,"admitPrompt");r(Execute,"executeTurnCommand");r(Stop,"stopActiveForegroundExecution");r(Idle,"hasActiveOrQueuedTurnWork");r(OtherIdle,"hasActiveOrQueuedTurnWork");r(Guard,"canRetryStreamFailure");`;
}
function transform(text) {
  const result = terminalEdits(text, '0.18.3', { registeredFunction, functionBodyEnd });
  for (const edit of [...result.edits].sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start) + edit.replacement + text.slice(edit.end);
  return { text, state: result.state, changes: result.edits.length };
}

test('0.18.3 transform handles default object arguments and repeated idle registrations', () => {
  const source = fixture();
  const patched = transform(source);
  assert.equal(patched.changes, 1);
  new vm.Script(patched.text);
  assert.equal(transform(patched.text).state, 'patched');
  assert.equal(transform(patched.text).changes, 0);
  for (const label of ['executeTurnCommand', 'admitPrompt', 'canRetryStreamFailure', 'stopActiveForegroundExecution']) {
    assert.equal(registeredFunction(patched.text, label).text, registeredFunction(source, label).text);
  }
  for (const name of ['IF', 'W', 'C9c', 'qNi']) {
    const start = source.indexOf('function ' + name + '(') >= 0 ? source.indexOf('function ' + name + '(') : source.indexOf('async function ' + name + '(');
    const end = functionBodyEnd(source, source.indexOf('{', start));
    assert.equal(patched.text.includes(source.slice(start, end)), true, name);
  }
});

test('missing native origin or model precedence tokens refuse the write', () => {
  for (const mutation of [
    text => text.replaceAll('inputOrigin:e.inputOrigin??t.inputOrigin', 'inputOrigin:t.inputOrigin'),
    text => text.replace('inputOrigin:u.inputOrigin', 'inputOrigin:void 0'),
    text => text.replace('intent:n.intent,', 'intent:void 0,'),
    text => text.replace('n?.intent?.modelSelection??(n&&"executionSelection"in n?n.executionSelection:this.getSessionModelSelection())', 'this.getSessionModelSelection()'),
  ]) assert.throws(() => transform(mutation(fixture())), /未做修改/);
});

test('patched and partial markers are recognised or refused, never repaired', () => {
  const patched = transform(fixture()).text;
  for (const text of [
    patched + '/*zcode-auto-resume:terminal-0183:v1*/',
    patched.replace('/*zcode-auto-resume:terminal-0183:end*/', ''),
    fixture().replace('function Install(e){', '/*zcode-auto-resume:terminal-0183:end*/function Install(e){'),
    patched.replace('createTerminalRetryController', 'createTerminalRetryControllr'),
  ]) assert.throws(() => transform(text), /未做修改/);
});

test('known v1 block upgrades in place once and a modified v1 block refuses writes', () => {
  const source = fixture();
  const block = fs.readFileSync(new URL('./fixtures/terminal-0183-v1.txt', import.meta.url), 'utf8');
  const at = source.indexOf('\nr(Send,');
  const legacy = source.slice(0, at - 1) + ';' + block + source.slice(at - 1);
  const upgraded = transform(legacy);
  assert.equal(upgraded.state, 'outdated');
  assert.equal(upgraded.changes, 1);
  assert.equal(upgraded.text, transform(source).text);
  assert.equal(transform(upgraded.text).changes, 0);
  assert.throws(() => transform(legacy.replace('5000', '5001')), /未做修改/);
  assert.throws(() => transform(legacy + block), /未做修改/);
});

test('0.18.3 transform refuses missing or ambiguous runtime installers', () => {
  const source = fixture();
  const duplicateInstaller = source.slice(source.indexOf('function Install'), source.indexOf('r(Send'));
  for (const text of [source.replace('reserveTurnStart', 'unrelated'), source + duplicateInstaller]) {
    assert.throws(() => transform(text));
  }
  const result = terminalEdits(source, '0.18.0', { registeredFunction, functionBodyEnd });
  assert.equal(result.state, 'not-supported');
  assert.equal(result.edits.length, 0);
});
