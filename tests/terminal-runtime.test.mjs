import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import { classifyTerminalFailure, createTerminalRetryController } from '../lib/terminal-retry.mjs';
import { installTerminalRetryPrototype } from '../lib/terminal-runtime.mjs';

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-resume-native-test-'));
  let time = 0;
  let next = 0;
  const timers = new Map();
  const context = vm.createContext({
    require: createRequire(import.meta.url), process: { env: { ZCODE_AUTO_RESUME_DATA: dir }, pid: process.pid },
    AbortController, Promise, structuredClone,
    Date: class extends Date { static now() { return time; } },
    setTimeout: (callback, delay) => { const id = ++next; timers.set(id, { at: time + delay, callback }); return id; },
    clearTimeout: id => timers.delete(id),
  });
  vm.runInContext([classifyTerminalFailure, createTerminalRetryController, installTerminalRetryPrototype].map(fn => fn.toString()).join('\n'), context);
  vm.runInContext(`
class Runtime {
  constructor(){this.sessionId='test-session';this.shutdownController=new AbortController();this.calls=[];this.logs=[];this.held=new Set();this.failures=1;this.runtimeCommandDrainActive=false;this.logger={info:(message,event)=>this.logs.push(event)};}
  get shutdownSignal(){return this.shutdownController.signal}
  getSessionModelSelection(){return this.selection??{providerId:'test-provider',modelId:'test-model',options:{reasoningLevel:'high'}}}
  hasActiveOrQueuedTurnWork(){return this.runtimeCommandDrainActive||this.activeForegroundExecution!==undefined||this.reserved===true||this.foregroundPromotionLease!==undefined||this.queued===true}
  trackResidencyBlockingWork(promise){this.held.add(promise);promise.then(()=>this.held.delete(promise));return promise}
  executeTurn(text,attachments,options={}){return this.start(text,attachments,options).completion}
  admitPrompt(text,attachments,options={}){if(this.hasActiveOrQueuedTurnWork())return{kind:'rejected'};return this.start(text,attachments,options)}
  start(text,attachments,options){
    this.reserved=true;this.runtimeCommandDrainActive=true;this.activeForegroundExecution={foregroundExecutionId:'fg-'+(this.calls.length+1),controller:new AbortController()};
    const nativeOptions={...options,abortSignal:this.activeForegroundExecution.controller.signal};
    const turnId='turn-'+(this.calls.length+1);
    const completion=Promise.resolve().then(()=>this.executeTurnCommand(text,attachments,nativeOptions,{turnId})).finally(()=>{this.reserved=false;this.runtimeCommandDrainActive=false;this.activeForegroundExecution=undefined;});
    return {kind:'started',turnId,completion};
  }
  async executeTurnCommand(text,attachments,options){
    this.calls.push({text,attachments,options});
    if(this.blocked)await this.blocked;
    this.cleaned=true;
    if(this.failures-->0)throw this.error??Object.assign(new Error('Turn execution failed'),{type:'MODEL_REQUEST_FAILED',cause:new Error('Upstream service temporarily unavailable')});
    return {response:'done'};
  }
  enqueueDeferredInput(value){this.queued=true;return value}
  steerTurn(value){return value}
  stopActiveForegroundExecution(options={}){
    const active=this.activeForegroundExecution;
    if(!active)return {kind:'idle'};
    if(options.expectedForegroundExecutionId!==undefined&&options.expectedForegroundExecutionId!==active.foregroundExecutionId)return{kind:'mismatch'};
    active.controller.abort();return{kind:'stopped'};
  }
}
installTerminalRetryPrototype(Runtime.prototype);
globalThis.runtime=new Runtime();`, context);
  const runtime = context.runtime;
  async function flush() { for (let i=0;i<24;i++) await Promise.resolve(); }
  async function advance(ms) {
    const end = time + ms;
    for (let i=0;i<10000;i++) {
      const due = [...timers.entries()].filter(([,t]) => t.at<=end).sort((a,b) => a[1].at-b[1].at)[0];
      if (!due) break;
      time=due[1].at;timers.delete(due[0]);due[1].callback();await flush();
    }
    time=end;await flush();
  }
  function state() { return JSON.parse(fs.readFileSync(path.join(dir,'terminal-status','test-session.json'),'utf8')); }
  async function fail(options={}) { await assert.rejects(runtime.executeTurn('original-operation', undefined, {intent:{inputOrigin:'desktop',kind:'sendText'},...options})); await flush(); }
  return { dir, runtime, fail, flush, advance, state, timers, cleanup:()=>fs.rmSync(dir,{recursive:true,force:true}) };
}

async function isolated(fn) { const h=harness();try{await fn(h);}finally{h.cleanup();} }

test('embedded runtime: failure cleans up, waits 5s, starts one fresh native turn and succeeds', () => isolated(async h => {
  await h.fail({toolDisallowlist:['dangerous-tool']});
  assert.equal(h.runtime.cleaned,true);
  assert.equal(h.runtime.activeForegroundExecution,undefined);
  assert.equal(h.state().event,'scheduled');
  await h.advance(4999);assert.equal(h.runtime.calls.length,1);
  await h.advance(1);assert.equal(h.runtime.calls.length,2);
  const resumed=h.runtime.calls[1];
  assert.notEqual(resumed.text,'original-operation');
  assert.equal(resumed.attachments,undefined);
  assert.match(resumed.text,/先核对已有输出和工具执行状态/);
  assert.equal(resumed.options.inputVisibility,'model-only');
  assert.equal(resumed.options.requireIdle,true);
  assert.deepEqual(Array.from(resumed.options.toolDisallowlist),['dangerous-tool']);
  assert.equal(h.state().reason,'succeeded');
  assert.equal(h.runtime.held.size,0);
}));

test('embedded runtime keeps 10-attempt budget across failed automatic turns', () => isolated(async h => {
  h.runtime.failures=99;
  await h.fail();
  for (const [index, delay] of [5000,10000,15000,20000,25000,30000,35000,40000,45000,50000].entries()) {
    await h.advance(delay-1);assert.equal(h.runtime.calls.length,index+1);
    await h.advance(1);assert.equal(h.runtime.calls.length,index+2);
  }
  await h.advance(60000);
  assert.equal(h.runtime.calls.length,11);
  assert.equal(h.state().attempts,10);
  assert.equal(h.state().event,'exhausted');
  assert.equal(h.runtime.held.size,0);
}));

for (const error of [new Error('Upstream request failed'), new Error('unknown'), {statusCode:401,retryable:false}, {code:'MODEL_NOT_FOUND'}, {code:'insufficient_quota'}]) {
  test('embedded runtime gives an unclassified or provider-rejected failure ten increasing waits '+String(error.code??error.statusCode??error.message), () => isolated(async h => {
    h.runtime.error=error;h.runtime.failures=99;
    await h.fail();
    for (const [index,delay] of [5000,10000,15000,20000,25000,30000,35000,40000,45000,50000].entries()) {
      await h.advance(delay-1);assert.equal(h.runtime.calls.length,index+1);
      await h.advance(1);assert.equal(h.runtime.calls.length,index+2);
    }
    await h.advance(60000);
    assert.equal(h.runtime.calls.length,11);assert.equal(h.state().attempts,10);
    assert.equal(h.state().event,'exhausted');assert.equal(h.runtime.held.size,0);
  }));
}

test('embedded runtime idle stop cancels waiting retry but stale expected ID cannot cancel it', () => isolated(async h => {
  await h.fail();
  h.runtime.stopActiveForegroundExecution({expectedForegroundExecutionId:'different'});
  assert.equal(h.state().event,'scheduled');
  h.runtime.stopActiveForegroundExecution();await h.advance(10000);
  assert.equal(h.runtime.calls.length,1);assert.equal(h.state().reason,'manual-stop');
}));

test('embedded runtime idle stop matches the latest failed synthetic execution ID', () => isolated(async h => {
  h.runtime.failures=99;
  await h.fail();await h.advance(5000);
  assert.equal(h.runtime.calls.length,2);
  assert.equal(h.state().event,'scheduled');
  h.runtime.stopActiveForegroundExecution({expectedForegroundExecutionId:'fg-2'});
  await h.advance(10000);
  assert.equal(h.runtime.calls.length,2);
  assert.equal(h.state().reason,'manual-stop');
}));

for (const name of ['config.json','state.json']) {
  for (const value of [false,null,[],42,'enabled']) {
    test('embedded runtime refuses invalid settings shape '+name+' '+JSON.stringify(value), () => isolated(async h => {
      fs.writeFileSync(path.join(h.dir,name),JSON.stringify(value));
      await h.fail();await h.advance(10000);
      assert.equal(h.runtime.calls.length,1);assert.equal(h.timers.size,0);
    }));
  }
}

test('embedded runtime rejects retries under another foreground promotion lease', () => isolated(async h => {
  await h.fail();h.runtime.foregroundPromotionLease={leaseId:'other'};
  await h.advance(5000);assert.equal(h.runtime.calls.length,1);
}));

test('embedded runtime reads off during wait and shutdown abort invalidates timers', () => isolated(async h => {
  await h.fail();fs.writeFileSync(path.join(h.dir,'state.json'),JSON.stringify({enabled:false}));
  await h.advance(1000);assert.equal(h.state().reason,'disabled-or-paused');
  fs.writeFileSync(path.join(h.dir,'state.json'),JSON.stringify({enabled:true}));
  h.runtime.failures=1;
  await h.fail();h.runtime.shutdownController.abort();await h.advance(10000);
  assert.equal(h.runtime.calls.length,2);assert.equal(h.state().reason,'session-closed');
}));

for (const command of [['off'],['pause','30s'],['reset']]) {
  test('shared hook CLI '+command.join(' ')+' cancels a pending native continuation', () => isolated(async h => {
    await h.fail();
    const hook=fileURLToPath(new URL('../hooks/auto-continue.mjs',import.meta.url));
    const result=spawnSync(process.execPath,[hook,...command],{
      env:{...process.env,ZCODE_PLUGIN_DATA:h.dir},encoding:'utf8',timeout:10000,
    });
    assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
    await h.advance(10000);
    assert.equal(h.runtime.calls.length,1);assert.equal(h.timers.size,0);
    assert.equal(h.runtime.held.size,0);
  }));
}

test('embedded runtime real queued input during failure invalidates late error callback', () => isolated(async h => {
  let unblock;
  h.runtime.blocked=new Promise(resolve=>{unblock=resolve;});
  const running=h.runtime.executeTurn('original-operation',undefined,{intent:{inputOrigin:'desktop',kind:'sendText'}});
  const rejection=assert.rejects(running);
  await h.flush();h.runtime.enqueueDeferredInput({input:'real user work'});
  unblock();await rejection;await h.advance(10000);
  assert.equal(h.runtime.calls.length,1);assert.equal(h.state().reason,'real-input');
}));

test('embedded runtime active stop during failing turn cannot schedule after stop', () => isolated(async h => {
  let unblock;
  h.runtime.blocked=new Promise(resolve=>{unblock=resolve;});
  const rejection=assert.rejects(h.runtime.executeTurn('original-operation',undefined,{intent:{inputOrigin:'desktop',kind:'sendText'}}));
  await h.flush();h.runtime.stopActiveForegroundExecution();unblock();
  await rejection;await h.advance(10000);assert.equal(h.runtime.calls.length,1);
}));

test('embedded runtime excludes automation turns', () => isolated(async h => {
  await h.fail({automationId:'automation'});
  await h.advance(10000);assert.equal(h.runtime.calls.length,1);assert.equal(h.timers.size,0);
}));

for (const options of [
  {intent:{inputOrigin:undefined,kind:'sendText'}},
  {intent:{inputOrigin:'desktop'}},
  {intent:{inputOrigin:'mobile'}},
  {intent:{inputOrigin:'desktop',kind:'sendText',source:'bot'}},
  {intent:{inputOrigin:'desktop',kind:'sendText',botGroupSource:'group'}},
  {inputSource:'bot'},
  {offPeakTaskId:'offpeak'},
  {modelExecution:{selectionScope:'execution'}},
  {backgroundSubagentResultConsumed:true},
  {workflowResultConsumed:true},
]) test('embedded runtime refuses untrusted or non-ordinary input '+JSON.stringify(options), () => isolated(async h => {
  await h.fail(options);await h.advance(10000);
  assert.equal(h.runtime.calls.length,1);assert.equal(h.timers.size,0);
}));

for (const source of ['intent','execution','session']) {
  test('embedded runtime snapshots '+source+' model selection without falling back or sharing options', () => isolated(async h => {
    const chosen={providerId:'selected-provider',modelId:source+'-model',options:{reasoningLevel:'max'}};
    h.runtime.selection=source==='session'?chosen:{providerId:'other',modelId:'other'};
    const options=source==='intent'?{intent:{inputOrigin:'desktop',kind:'sendText',modelSelection:chosen},executionSelection:{providerId:'lower',modelId:'lower'}}:source==='execution'?{executionSelection:chosen}:{};
    await h.fail(options);
    chosen.options.reasoningLevel='low';chosen.modelId='changed';
    h.runtime.selection={providerId:'changed-session',modelId:'changed-session'};
    await h.advance(5000);
    const resumed=h.runtime.calls[1].options;
    assert.equal(resumed.executionSelection.providerId,'selected-provider');
    assert.equal(resumed.executionSelection.modelId,source+'-model');
    assert.equal(resumed.executionSelection.options.reasoningLevel,'max');
    assert.equal(resumed.intent,undefined);
  }));
}

for (const selection of [null,{}, {providerId:'p'}, {providerId:'p',modelId:'m',invalid:()=>{}}]) {
  test('embedded runtime fails closed for missing or unclonable selection '+String(selection), () => isolated(async h => {
    await h.fail({executionSelection:selection});await h.advance(10000);
    assert.equal(h.runtime.calls.length,1);assert.equal(h.timers.size,0);
  }));
}
