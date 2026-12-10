import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  END_MARKER, MARKER, PENDING_MESSAGE, inspectPendingAdmission,
  patchPendingAdmission, pendingHelper, revertPendingAdmission,
} from '../scripts/patch-pending-admission-retry.mjs';
import { patchAdmissionRetry } from '../scripts/patch-start-plan-admission-retry.mjs';

const patcher = fileURLToPath(new URL('../scripts/patch-pending-admission-retry.mjs', import.meta.url));
const startPatcher = fileURLToPath(new URL('../scripts/patch-start-plan-admission-retry.mjs', import.meta.url));
const plain = value => JSON.parse(JSON.stringify(value));

// Sanitized native shapes. The SSE reader below is a test adapter, not ZCode's SDK decoder.
function fixture({ version = '0.18.3', table } = {}) {
  const v184 = version === '0.18.4';
  const actualTable = table ?? (v184 ? '[1e3,2e3]' : '[5e3,1e4,15e3,2e4,25e3]');
  if (v184) return `
if(typeof process!=="undefined"&&process.argv.includes("--version"))console.log(${JSON.stringify(version)});
const Fai=new Set(["3008","3009","3010"]),Fxc=new Set(["account:bigmodel-start-plan","account:zai-start-plan"]),jpi=${actualTable},ogc="Start Plan is busy and automatic model stream recovery reached the maximum retry count.";
const Hpi=[1e3,2e3];
function hWe(e){return Fai.has(e.code)}
function zpi(e){return e.streamRecoveryRetryCount+=1,{retryNumber:e.streamRecoveryRetryCount,maxRetries:jpi.length}}
function $pi(e){if(!(e.turnNumber<=0)&&Fxc.has(e.providerId)&&hWe(e.error))return jpi[e.state.streamRecoveryRetryCount]}
function Zhi(e,t,n){let o=new AbortController,i=new Map,a=new Map,c=0,u=0,p=0;return{admit:r(k=>{a.set(k.id,k);return k},"admit"),accept(k){let x={...k};if(x.providerExecuted)return;a.set(x.id,x);i.set(x.id,x)},async recoverFromModelFailure(){e.recoveries++;if(t.turnAbortSignal.aborted||t.streamRecoveryRetryCount>=10)return false;if(a.size===0)return false;e.settlements++;return true},async abandon(){e.abandons++}}}
function Tu(signal){if(signal.aborted)throw signal.reason}
async function Catch(e,h,jt,I){let wt=false;let ye=e.toolCallCount;await I.recoverFromModelFailure(jt,0);let at=$pi({error:jt,providerId:h.providerId,state:e,turnNumber:this.turnNumber});if(!wt&&!e.turnAbortSignal.aborted&&at!==void 0){let cr=zpi(e);events.push({event:"model.main_turn.retry_start_plan_admission_busy",retryDelayMs:at,...cr});await I.abandon("model_failed");await new Promise(Ln=>setTimeout(Ln,at)),Tu(e.turnAbortSignal);return true}throw jt}
r($pi,"getStartPlanBusyAdmissionRetryDelayMs");r(zpi,"beginStartPlanBusyAdmissionRetryAttempt");r(Zhi,"createStreamingToolCoordinator");
globalThis.api={delay:$pi,begin:zpi,catch:(e,h,jt,I,turnNumber)=>Catch.call({turnNumber},e,h,jt,I),coordinator:Zhi};
function r(f){return f}
`;
  return `
if(typeof process!=="undefined"&&process.argv.includes("--version"))console.log(${JSON.stringify(version)});
const Fai=new Set(["3008","3009","3010"]),rgc=new Set(["account:bigmodel-start-plan","account:zai-start-plan"]),jai=${actualTable},ogc="Start Plan is busy and automatic model stream recovery reached the maximum retry count.";
const Hai=[1e3,2e3];
function m9e(e){return Fai.has(e.code)}
function zai(e){return e.streamRecoveryRetryCount+=1,{retryNumber:e.streamRecoveryRetryCount,maxRetries:jai.length}}
function $ai(e){if(!(e.turnNumber<=0)&&rgc.has(e.providerId)&&m9e(e.error))return jai[e.state.streamRecoveryRetryCount]}
function Hui(e,t,n){let o=new AbortController,i=new Map,a=new Map,c=0,u=0,p=0;return{admit:r(b=>{a.set(b.id,b);return b},"admit"),accept(k){let x={...k};if(x.providerExecuted)return;a.set(x.id,x);i.set(x.id,x)},async recoverFromModelFailure(){e.recoveries++;if(t.turnAbortSignal.aborted||t.streamRecoveryRetryCount>=10)return false;if(a.size===0)return false;e.settlements++;return true},async abandon(){e.abandons++}}}
function xu(signal){if(signal.aborted)throw signal.reason}
async function Catch(e,h,ut,I){let en=false,ln=e.toolCallCount;await I.recoverFromModelFailure();let nt=$ai({error:ut,providerId:h.providerId,state:e,turnNumber:this.turnNumber});if(!en&&!e.turnAbortSignal.aborted&&nt!==void 0){let ur=zai(e);events.push({event:"model.main_turn.retry_start_plan_admission_busy",retryDelayMs:nt,...ur});await I.abandon("model_failed");await new Promise(rn=>setTimeout(rn,nt)),xu(e.turnAbortSignal);return true}throw ut}
r($ai,"getStartPlanBusyAdmissionRetryDelayMs");r(zai,"beginStartPlanBusyAdmissionRetryAttempt");r(Hui,"createStreamingToolCoordinator");
globalThis.api={delay:$ai,begin:zai,catch:(e,h,ut,I,turnNumber)=>Catch.call({turnNumber},e,h,ut,I),coordinator:Hui};
function r(f){return f}
`;
}

function runtime(source, options = {}) {
  let now = 0, seq = 0;
  const timers = new Map();
  const events = [];
  const context = vm.createContext({
    process: { argv: [] }, console, AbortController, events,
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { fn, due: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  vm.runInContext(source, context);
  const controller = new AbortController();
  const state = { streamRecoveryRetryCount: 0, toolCallCount: options.priorTools ?? 4, turnAbortSignal: controller.signal };
  const host = { recoveries: 0, settlements: 0, abandons: 0 };
  const coordinator = context.api.coordinator(host, state, {});
  return {
    api: context.api, events, state, host, controller, coordinator,
    pending: () => timers.size,
    async tick(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.due <= now) { timers.delete(id); timer.fn(); }
      for (let i = 0; i < 12; i++) await Promise.resolve();
    },
  };
}

function busyResponse(message = PENDING_MESSAGE) {
  return new Response(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: ' ' })}\n\nevent: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { error: { type: 'api_error', message } } })}\n\n`, {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  });
}
async function consume(response) {
  const stream = await response.text();
  for (const block of stream.split('\n\n')) {
    const data = block.split('\n').find(line => line.startsWith('data: '));
    if (!data) continue;
    const event = JSON.parse(data.slice(6));
    if (event.type === 'response.failed') {
      const cause = Object.assign(new Error(event.response.error.message), { name: 'ProviderBusinessError' });
      throw Object.assign(new Error(cause.message, { cause }), {
        context: { exceptionKind: 'provider_business', responseStatus: response.status, retryable: false, reason: 'unknown' },
      });
    }
  }
  return 'completed';
}
async function drive(rt, responses, selection = { providerId: 'magpie', modelId: 'group/xingchi-gpt6', options: { reasoningLevel: 'max' }, permission: 'guarded' }) {
  const requests = [];
  let finalFailures = 0;
  const promise = (async () => {
    for (;;) {
      requests.push(structuredClone(selection));
      const response = responses[Math.min(requests.length - 1, responses.length - 1)]();
      try { return await consume(response); }
      catch (error) {
        try { await rt.api.catch(rt.state, selection, error, rt.coordinator, 1); }
        catch (failure) { finalFailures++; throw failure; }
      }
    }
  })();
  promise.catch(() => {});
  return { promise, requests, failures: () => finalFailures };
}
async function flush() { for (let i = 0; i < 30; i++) await Promise.resolve(); }

function withClient(t, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-resume-pending-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'zcode.cjs');
  fs.writeFileSync(file, source);
  const call = (script, ...args) => spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', timeout: 20000, env: { ...process.env, ZCODE_CJS_PATH: file },
  });
  return { dir, file, call, pending: (...args) => call(patcher, ...args), start: (...args) => call(startPatcher, ...args) };
}

test('helper is self-contained, exact and bounded; structured JSON/SSE errors are accepted', () => {
  const fn = vm.runInNewContext(`(${pendingHelper.toString()})`);
  for (const error of [
    { message: PENDING_MESSAGE },
    { cause: { context: { responseBodySummary: { error: { message: PENDING_MESSAGE } } } } },
    { message: JSON.stringify({ type: 'error', error: { type: 'api_error', message: PENDING_MESSAGE } }) },
    { message: `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: PENDING_MESSAGE } })}\n\n` },
  ]) assert.equal(fn(error), true);
  for (const error of [
    { message: `prefix: ${PENDING_MESSAGE}` }, { message: PENDING_MESSAGE + '.' },
    { prompt: PENDING_MESSAGE }, { content: PENDING_MESSAGE },
  ]) assert.equal(fn(error), false);
  let error = { message: PENDING_MESSAGE };
  for (let i = 0; i < 8; i++) error = { cause: error };
  assert.equal(fn(error), false);
  const cycle = {}; cycle.cause = cycle;
  assert.equal(fn(cycle), false);
});

test('explicit cancel/auth/permission/context veto wins over exact pending text anywhere in cause chain', () => {
  for (const veto of [
    { code: 'permission_denied' }, { code: 'model_request_cancelled' }, { name: 'AbortError' },
    { code: 'context_length_exceeded' }, { statusCode: 401 }, { context: { responseStatus: 403 } },
    { message: 'Permission denied' }, { code: 'insufficient_quota' },
    { code: 'APPROVAL_REJECTED' }, { context: { permissionDecision: 'deny' } },
    { context: { reason: 'user_stop' } },
  ]) assert.equal(pendingHelper({ ...veto, cause: { message: PENDING_MESSAGE } }), false, JSON.stringify(veto));
});

test('HTTP200 SSE pending fails before patch; patched catch waits 5s then completes same request context', async () => {
  const native = runtime(fixture());
  const failed = await drive(native, [busyResponse]);
  await assert.rejects(failed.promise, /Too many pending requests/);
  assert.equal(failed.requests.length, 1);
  const rt = runtime(patchPendingAdmission(fixture()).text);
  const run = await drive(rt, [busyResponse, () => new Response('')]);
  await flush();
  assert.equal(rt.pending(), 1);
  assert.equal(run.failures(), 0);
  await rt.tick(4999);
  assert.equal(run.requests.length, 1);
  await rt.tick(1);
  assert.equal(await run.promise, 'completed');
  assert.equal(run.requests.length, 2);
  assert.deepEqual(run.requests[1], run.requests[0]);
  assert.equal(rt.host.settlements, 0);
  assert.equal(rt.pending(), 0);
});

test('0.18.4 native shape requires Start Plan patch first and supports bounded pending retry', async () => {
  const native = fixture({ version: '0.18.4' });
  assert.throws(() => patchPendingAdmission(native, '0.18.4'), /五档重试表特征/);
  const startPatched = patchAdmissionRetry(native).text;
  const patched = patchPendingAdmission(startPatched, '0.18.4').text;
  new vm.Script(patched);
  assert.match(patched, /jpi=\[5e3,1e4,15e3,2e4,25e3\]/);
  assert.match(patched, /Hpi=\[1e3,2e3\]/);
  assert.equal(revertPendingAdmission(patched, '0.18.4').text, startPatched);
  const rt = runtime(patched);
  const run = await drive(rt, [busyResponse, () => new Response('')]);
  await flush();
  assert.equal(rt.pending(), 1);
  assert.equal(rt.events[0].retryDelayMs, 5000);
  assert.equal(rt.events[0].event, 'model.main_turn.retry_pending_admission_busy');
  await rt.tick(5000);
  assert.equal(await run.promise, 'completed');
  assert.equal(run.requests.length, 2);
});

test('persistent SSE congestion permits exactly five retries with no seventh request', async () => {
  const rt = runtime(patchPendingAdmission(fixture()).text);
  const run = await drive(rt, [busyResponse]);
  await flush();
  for (const [i, ms] of [5000, 10000, 15000, 20000, 25000].entries()) {
    assert.equal(rt.events[i].retryDelayMs, ms);
    assert.equal(rt.events[i].retryNumber, i + 1);
    assert.equal(rt.events[i].maxRetries, 5);
    assert.equal(rt.events[i].event, 'model.main_turn.retry_pending_admission_busy');
    await rt.tick(ms - 1);
    assert.equal(run.requests.length, i + 1);
    await rt.tick(1);
    await flush();
  }
  await assert.rejects(run.promise, /Too many pending requests/);
  assert.equal(run.requests.length, 6);
  assert.equal(run.failures(), 1);
  assert.equal(rt.pending(), 0);
});

test('cancellation during wait promptly clears timer and never resends', async () => {
  const rt = runtime(patchPendingAdmission(fixture()).text);
  const run = await drive(rt, [busyResponse]);
  await flush();
  assert.equal(rt.pending(), 1);
  rt.controller.abort(new Error('user cancelled'));
  await assert.rejects(run.promise, /user cancelled/);
  assert.equal(rt.pending(), 0);
  await rt.tick(25000);
  assert.equal(run.requests.length, 1);
});

test('pending path refuses accepted tool, unknown execution, prior cancellation and turn zero', async () => {
  for (const mode of ['accepted', 'unknown', 'cancelled', 'turn-zero']) {
    const rt = runtime(patchPendingAdmission(fixture()).text);
    if (mode === 'accepted' || mode === 'unknown') rt.coordinator.accept({ id: 'tool-1' });
    if (mode === 'cancelled') rt.controller.abort(new Error('cancelled'));
    await assert.rejects(rt.api.catch(rt.state, { providerId: 'magpie' }, { message: PENDING_MESSAGE }, rt.coordinator, mode === 'turn-zero' ? 0 : 1));
    assert.equal(rt.pending(), 0, mode);
    assert.equal(rt.state.streamRecoveryRetryCount, 0, mode);
  }
});

test('provider-executed tool observed before pending failure is never replayed', async () => {
  const rt = runtime(patchPendingAdmission(fixture()).text);
  const accepted = rt.coordinator.accept({ id: 'provider-tool-1', name: 'provider_tool', providerExecuted: true });
  assert.equal(accepted, undefined);
  const retry = rt.api.catch(rt.state, { providerId: 'magpie' }, { message: PENDING_MESSAGE }, rt.coordinator, 1);
  await flush();
  const scheduled = rt.pending();
  if (scheduled) rt.controller.abort(new Error('cleanup pending wait'));
  await assert.rejects(retry);
  assert.equal(scheduled, 0, 'providerExecuted call must close the pending retry gate');
  assert.equal(rt.state.streamRecoveryRetryCount, 0);
  assert.equal(rt.pending(), 0);
});

test('0.18.4 providerExecuted tool call blocks pending replay without joining native accepted map', async () => {
  const source = patchAdmissionRetry(fixture({ version: '0.18.4' })).text;
  const rt = runtime(patchPendingAdmission(source, '0.18.4').text);
  assert.equal(rt.coordinator.accept({ id: 'provider-tool-184', providerExecuted: true }), undefined);
  const pending = rt.api.catch(rt.state, { providerId: 'magpie' }, { message: PENDING_MESSAGE }, rt.coordinator, 1);
  await flush();
  const scheduled = rt.pending();
  if (scheduled) rt.controller.abort(new Error('cleanup pending wait'));
  await assert.rejects(pending);
  assert.equal(scheduled, 0);
  assert.equal(rt.state.streamRecoveryRetryCount, 0);
  assert.equal(rt.pending(), 0);
});

test('unrelated error is not retried and original Start Plan gate is preserved', async () => {
  const rt = runtime(patchPendingAdmission(fixture()).text);
  await assert.rejects(rt.api.catch(rt.state, { providerId: 'magpie' }, new Error('unknown provider error'), rt.coordinator, 1));
  assert.equal(rt.pending(), 0);
  for (const code of ['3008', '3009', '3010']) {
    assert.equal(rt.api.delay({ turnNumber: 1, providerId: 'account:zai-start-plan', state: { streamRecoveryRetryCount: 0 }, error: { code } }), 5000);
    assert.equal(rt.api.delay({ turnNumber: 1, providerId: 'magpie', state: { streamRecoveryRetryCount: 0 }, error: { code } }), undefined);
  }
});

test('patch is exactly reversible, idempotent and rejects corrupted markers/unsupported shapes', () => {
  const source = fixture();
  const patched = patchPendingAdmission(source).text;
  new vm.Script(patched);
  assert.equal(inspectPendingAdmission(patched).state, 'patched');
  assert.equal(patchPendingAdmission(patched).changes, 0);
  assert.equal(revertPendingAdmission(patched).text, source);
  for (const text of [patched.replace(END_MARKER, ''), patched + MARKER,
    source + MARKER, patched.replace('hasAcceptedToolCalls', 'hasUnknownToolCalls')]) {
    assert.throws(() => inspectPendingAdmission(text), /未做修改/);
  }
  assert.throws(() => inspectPendingAdmission(source, '0.18.4'), /未做修改/);
  assert.throws(() => patchPendingAdmission(fixture({ table: '[1e3,2e3]' })), /未做修改/);
});

test('stacked apply/revert preserves the earlier Start Plan backup and requires reverse uninstall order', (t) => {
  const source = fixture({ table: '[1e3,2e3]' });
  const client = withClient(t, source);
  assert.equal(client.start('apply').status, 0);
  const startOnly = fs.readFileSync(client.file, 'utf8');
  const startManifest = fs.readFileSync(`${client.file}.start-plan-admission.json`, 'utf8');
  const applied = client.pending('apply');
  assert.equal(applied.status, 0, applied.stderr);
  const installed = fs.readFileSync(client.file, 'utf8');
  const pendingManifest = fs.readFileSync(`${client.file}.pending-admission.json`, 'utf8');
  const manifest = JSON.parse(pendingManifest);
  assert.equal(fs.readFileSync(path.join(client.dir, manifest.backup), 'utf8'), startOnly);
  assert.equal(client.pending('apply').status, 0);
  assert.equal(fs.readFileSync(`${client.file}.pending-admission.json`, 'utf8'), pendingManifest);
  assert.equal(fs.readFileSync(`${client.file}.start-plan-admission.json`, 'utf8'), startManifest);
  assert.equal(client.start('revert').status, 1);
  assert.equal(fs.readFileSync(client.file, 'utf8'), installed);
  assert.equal(client.pending('revert').status, 0);
  assert.equal(fs.readFileSync(client.file, 'utf8'), startOnly);
  assert.equal(client.start('revert').status, 0);
  assert.equal(fs.readFileSync(client.file, 'utf8'), source);
});

test('0.18.4 client apply and reverse uninstall preserve separate Start Plan backup', (t) => {
  const source = fixture({ version: '0.18.4' });
  const client = withClient(t, source);
  assert.equal(client.start('apply').status, 0);
  const startOnly = fs.readFileSync(client.file, 'utf8');
  const startManifest = fs.readFileSync(`${client.file}.start-plan-admission.json`, 'utf8');
  assert.equal(client.pending('apply').status, 0);
  const installed = fs.readFileSync(client.file, 'utf8');
  assert.match(installed, /zcodePendingProviderToolObserved/);
  assert.equal(client.start('revert').status, 1);
  assert.equal(fs.readFileSync(client.file, 'utf8'), installed);
  assert.equal(client.pending('revert').status, 0);
  assert.equal(fs.readFileSync(client.file, 'utf8'), startOnly);
  assert.equal(fs.readFileSync(`${client.file}.start-plan-admission.json`, 'utf8'), startManifest);
  assert.equal(client.start('revert').status, 0);
  assert.equal(fs.readFileSync(client.file, 'utf8'), source);
});

test('revert refuses an updater race while reading the backup', (t) => {
  const client = withClient(t, fixture());
  assert.equal(client.pending('apply').status, 0);
  const installed = fs.readFileSync(client.file, 'utf8');
  const hook = path.join(client.dir, 'updater-race.cjs');
  fs.writeFileSync(hook, `const fs=require('node:fs');const read=fs.readFileSync;fs.readFileSync=function(file,...args){const result=read.call(this,file,...args);if(String(file).endsWith('.bak'))fs.appendFileSync(process.env.ZCODE_CJS_PATH,'\\n// updater change\\n');return result};`);
  const result = spawnSync(process.execPath, ['--require', hook, patcher, 'revert'], {
    encoding: 'utf8', timeout: 20000, env: { ...process.env, ZCODE_CJS_PATH: client.file },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(fs.readFileSync(client.file, 'utf8'), installed + '\n// updater change\n');
});

test('tampered backup is refused without changing the installed client', (t) => {
  const client = withClient(t, fixture());
  assert.equal(client.pending('apply').status, 0);
  const installed = fs.readFileSync(client.file, 'utf8');
  const manifest = JSON.parse(fs.readFileSync(`${client.file}.pending-admission.json`, 'utf8'));
  fs.appendFileSync(path.join(client.dir, manifest.backup), 'tampered');
  assert.equal(client.pending('revert').status, 1);
  assert.equal(fs.readFileSync(client.file, 'utf8'), installed);
});

test('version drift and lock conflict are fail-closed', (t) => {
  const client = withClient(t, fixture());
  const lock = `${client.file}.auto-resume.lock`;
  fs.writeFileSync(lock, 'another operation');
  assert.equal(client.pending('apply').status, 1);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'another operation');
  fs.unlinkSync(lock);
  assert.equal(client.pending('apply').status, 0);
  const installed = fs.readFileSync(client.file, 'utf8');
  fs.appendFileSync(client.file, '\n// upgraded\n');
  assert.equal(client.pending('revert').status, 1);
  assert.equal(fs.readFileSync(client.file, 'utf8'), installed + '\n// upgraded\n');
  assert.equal(fs.existsSync(lock), false);
});
