import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  END_MARKER, HOST_PATH, MARKER, inspectAsarBuffer, parseAsarBuffer, patchAsarBuffer,
  patchCronHost, rewriteAsarBuffer,
} from '../scripts/patch-cron-terminal-retry.mjs';

const patcher = fileURLToPath(new URL('../scripts/patch-cron-terminal-retry.mjs', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function hostFixture() {
  return `function i(){}
function HS(){}
function Fye(a,b){return a+"\\0"+b}
function ihe(){}
function ltt(e){let t=Fye(e.taskId,e.traceId);HS(t);let n=e.zcodeTaskService.onDynamicTaskTerminalOutcome(e.taskId)(o=>{o.inputId===e.traceId&&(ihe({...e,outcome:o.outcome,error:o.error,repo:Aa,logWarn:i((s,a)=>lt.warn(s,a),"logWarn")}),e.zcodeTaskService.setTaskUnread({taskId:e.taskId}),HS(t))});zS.set(t,{dispose(){n.dispose()}})}
i(ltt,"trackCronRunOutcome");
async function Wye(e){let t=att(e),n=t.getOptional(tr);let r=t.getOptional(Ki);let a=await Aa.fixRunModelSelection(e.runId,{}),c=null,d=be(e),l=e.runId.includes(":manual:")?"manual":"schedule",u=ctt(e.runId,e.automationId);try{let p=e.targetTaskId?{taskId:e.targetTaskId}:await n.createTask({automationId:e.automationId}),f=e.runId;e.targetTaskId&&(await n.resumeTask({taskId:p.taskId}),await dtt({taskId:p.taskId,traceId:f}));return c=Fye(p.taskId,f),ltt({zcodeTaskService:n,taskId:p.taskId,traceId:f,workspacePath:e.workspacePath,workspaceIdentity:e.workspaceIdentity,runId:e.runId,automationId:e.automationId,workspaceKey:d,scheduledAt:u,trigger:l}),await n.sendPrompt({taskId:p.taskId,traceId:f,content:e.prompt,clientMode:"desktop-continuous",automationId:e.automationId}),{taskId:p.taskId,sessionId:p.taskId}}catch(p){throw c&&HS(c),Lye({runId:e.runId,automationId:e.automationId,workspaceKey:d,scheduledAt:u,trigger:l,outcome:"failed",error:p instanceof Error?p.message:String(p)}),p}}
i(Wye,"dispatchCronRun");
function stubs(){return 0}
async function HQ(e){let s=[],a=[],c=!1;for(let p of t){let f;try{f=await HEe(p)}catch{continue}let k="model_io";try{let x="";let N;try{N=JSON.parse(x)}catch{continue}N.type!=="model_io"||N.sessionId!==e||(a.push(N),R=!0)}catch(T){$Q.debug(void 0,\`read failed taskId=\${e} file=\${k}\`,T);continue}let P={};c||=P.truncated}let l=c,u=a;return{taskId:e,available:!0,records:u,sourceFiles:s,truncated:l}}
i(HQ,"readModelTrajectory");
function mapRecord(n){let d=Array.isArray(n.toolCalls)?n.toolCalls:[];return{toolCalls:d.map(l=>rxe(l))}}
i(mapRecord,"mapRecord");
`;
}

function encodeAsar(files) {
  const root = { files: {} };
  const payload = [];
  let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const bytes = Buffer.from(value);
    const parts = name.split('/');
    let node = root.files;
    for (const part of parts.slice(0, -1)) {
      node[part] ||= { files: {} };
      node = node[part].files;
    }
    const leaf = parts.at(-1);
    node[leaf] = {
      offset: String(offset), size: bytes.length,
      integrity: { algorithm: 'SHA256', hash: hash(bytes), blockSize: 4096,
        blocks: bytes.length ? [hash(bytes)] : [] },
    };
    payload.push(bytes);
    offset += bytes.length;
  }
  const json = Buffer.from(JSON.stringify(root), 'utf8');
  const padding = Buffer.alloc((4 - json.length % 4) % 4);
  const jsonPickleSize = json.length + padding.length + 4;
  const headerSize = jsonPickleSize + 4;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerSize, 4);
  prefix.writeUInt32LE(jsonPickleSize, 8);
  prefix.writeUInt32LE(json.length, 12);
  return Buffer.concat([prefix, json, padding, ...payload]);
}

function fixture() {
  return encodeAsar({
    'package.json': JSON.stringify({ name: '@zcode/desktop', version: '4.2.0' }),
    [HOST_PATH]: hostFixture(),
    'other.js': 'const preserved = true;\n',
  });
}

function unpack(buffer, target) {
  const parsed = parseAsarBuffer(buffer);
  const entry = parsed.packed.find(file => file.path === target);
  assert.ok(entry, `missing ${target}`);
  return buffer.subarray(parsed.dataStart + entry.offset, parsed.dataStart + entry.offset + entry.size);
}

function run(file, command) {
  const result = spawnSync(process.execPath, [patcher, command], {
    encoding: 'utf8', timeout: 30000, maxBuffer: 16384,
    env: { ...process.env, ZCODE_ASAR_PATH: file },
  });
  if (result.error) throw result.error;
  return result;
}

test('ASAR parser validates pickle fields, contiguous payload, and packed entry offsets', () => {
  const source = fixture();
  const parsed = parseAsarBuffer(source);
  assert.equal(parsed.packed.length, 3);
  assert.equal(unpack(source, 'other.js').toString(), 'const preserved = true;\n');
  const invalid = Buffer.from(source);
  invalid.writeUInt32LE(5, 0);
  assert.throws(() => parseAsarBuffer(invalid), /pickle header/);
});

test('ASAR rewrite changes only the target bytes and updates its integrity and later offsets', () => {
  const source = fixture();
  const replacement = Buffer.from(hostFixture() + '// length changed on purpose\n');
  const output = rewriteAsarBuffer(source, new Map([[HOST_PATH, replacement]]));
  assert.equal(output.length, source.length + replacement.length - Buffer.byteLength(hostFixture()));
  assert.deepEqual(unpack(output, HOST_PATH), replacement);
  assert.equal(unpack(output, 'other.js').toString(), 'const preserved = true;\n');
  const parsed = parseAsarBuffer(output);
  const host = parsed.packed.find(file => file.path === HOST_PATH);
  assert.equal(host.entry.integrity.hash, hash(replacement));
  assert.equal(host.entry.integrity.blocks[0], hash(replacement));
  assert.equal(parsed.packed.at(-1).offset + parsed.packed.at(-1).size, parsed.payloadSize);
});

test('Cron host transform adds a new run ID path and is idempotent', () => {
  const source = hostFixture();
  const patched = patchCronHost(source);
  assert.equal(patched.changes, 11);
  assert.match(patched.text, /cron-terminal-retry:4\.2\.0:v2/);
  assert.match(patched.text, /targetTaskId:p\.taskId/);
  assert.match(patched.text, /getModelTrajectory/);
  assert.match(patched.text, /terminalRetryAttempt/);
  assert.equal(patchCronHost(patched.text).changes, 0);
  assert.throws(() => patchCronHost(source, '4.2.1'), /不支持/);
  const duplicate = source + source.slice(source.indexOf('async function Wye('), source.indexOf('i(Wye,"dispatchCronRun")'));
  assert.throws(() => patchCronHost(duplicate), /不唯一/);
});

test('ASAR Cron patch updates only host integrity and can be applied twice safely', () => {
  const source = fixture();
  const first = patchAsarBuffer(source);
  assert.equal(first.changes, 11);
  assert.equal(first.status.terminal.state, 'patched');
  assert.ok(unpack(first.buffer, HOST_PATH).toString().includes(MARKER));
  assert.ok(unpack(first.buffer, HOST_PATH).toString().includes(END_MARKER));
  assert.equal(unpack(first.buffer, 'other.js').toString(), 'const preserved = true;\n');
  const second = patchAsarBuffer(first.buffer);
  assert.equal(second.changes, 0);
  assert.deepEqual(second.buffer, first.buffer);
});

test('apply creates a verified backup and revert restores the exact ASAR bytes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-terminal-asar-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'app.asar');
  const source = fixture();
  fs.writeFileSync(file, source);
  const applied = run(file, 'apply');
  assert.equal(applied.status, 0, applied.stderr || applied.stdout);
  assert.equal(inspectAsarBuffer(fs.readFileSync(file)).terminal.state, 'patched');
  const manifest = JSON.parse(fs.readFileSync(`${file}.cron-terminal-retry.json`, 'utf8'));
  assert.equal(manifest.appVersion, '4.2.0');
  assert.equal(manifest.originalHash, hash(source));
  assert.equal(manifest.patchedHash, hash(fs.readFileSync(file)));
  assert.equal(hash(fs.readFileSync(path.join(dir, manifest.backup))), hash(source));
  const idempotent = run(file, 'apply');
  assert.equal(idempotent.status, 0, idempotent.stderr || idempotent.stdout);
  const reverted = run(file, 'revert');
  assert.equal(reverted.status, 0, reverted.stderr || reverted.stdout);
  assert.deepEqual(fs.readFileSync(file), source);
});
