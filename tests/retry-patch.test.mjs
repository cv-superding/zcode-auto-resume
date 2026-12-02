import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { inspectBundle, patchBundle } from '../scripts/patch-retry-table.mjs';

const patcher = fileURLToPath(new URL('../scripts/patch-retry-table.mjs', import.meta.url));

// Sanitized minified-shape fixtures exercise the real transform without shipping the client bundle.
function fixture(version = '0.18.0', { registrationsInline = false, retryName = 'u' } = {}) {
  const inline = registrationsInline ? 'r(RL,"classifyModelFailure");' : '';
  return `
if(typeof process!=="undefined"&&process.argv.includes("--version"))console.log(${JSON.stringify(version)});
function r(){}
const rs={ModelRequestFailed:"failed"};
const vs={ServerError:"server_error",Unknown:"unknown"};
const Qc={ServerError:"server_error",NetworkError:"network_error"};
function zbo(e){return e.isRetryable===true}
function RL(e,t){let n=e,o=e.statusCode,c=undefined;if(e.cancelled||t?.aborted)return{reason:"cancelled",retryable:false};let u=E1n(n,o,c);if(u)return u;let _=zbo(n);return{code:rs.ModelRequestFailed,message:_?"Provider marked the model request as retryable.":"Model request failed.",reason:_?vs.ServerError:vs.Unknown,retryReason:_?Qc.ServerError:Qc.NetworkError,retryable:_,retryAfterMs:c,statusCode:o}}
${inline}
function E1n(e,t,n){if(e.name!=="ProviderBusinessError")return;let o=e.message,a=t;if(e.providerCode==="AUTH")return{reason:"auth_failed",retryable:false};if(a===401||a===403)return{reason:"auth_failed",retryable:false};let ${retryName}=a!==void 0&&a>=500?Qc.ServerError:Qc.NetworkError;return a>=500?{reason:vs.ServerError,retryable:true}:{code:rs.ModelRequestFailed,message:o,reason:vs.Unknown,retryReason:${retryName},retryable:!1,retryAfterMs:n,statusCode:a}}
${registrationsInline ? 'r(E1n,"classifyProviderBusinessFailure");' : ''}
function end(){}
${registrationsInline ? '' : 'r(RL,"classifyModelFailure");r(E1n,"classifyProviderBusinessFailure");'}
const providers=new Set(["account:bigmodel-start-plan","account:zai-start-plan"]),D3o=[1e3,2e3];
${' '.repeat(600)}
const U3o=[1e3,2e3],providers2=new Set(["account:bigmodel-start-plan","account:zai-start-plan"]);
globalThis.testApi={classify:RL,tables:[D3o,U3o]};
`;
}

function withBundle(fn, source = fixture()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-resume-patch-test-'));
  const file = path.join(dir, 'zcode.cjs');
  fs.writeFileSync(file, source);
  const run = (...args) => spawnSync(process.execPath, [patcher, ...args], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, ZCODE_CJS_PATH: file },
  });
  const api = () => vm.runInNewContext(fs.readFileSync(file, 'utf8') + '\n;testApi;', {});
  try { return fn({ file, dir, run, api }); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('0.18 upstream business failure becomes retryable instead of unknown false', () => {
  const result = patchBundle(fixture(), '0.18.0');
  const api = vm.runInNewContext(result.text + '\n;testApi;', {});
  const error = { name: 'ProviderBusinessError', code: 'PROVIDER_BUSINESS_ERROR', message: 'Upstream service temporarily unavailable' };
  assert.equal(api.classify(error).retryable, true);
  assert.equal(api.classify(error).reason, 'server_error');
  assert.equal(api.classify({ name: 'ProviderBusinessError', code: 'PROVIDER_BUSINESS_ERROR', providerId: 'magpie', message: 'openai_error' }).retryable, true);
  assert.equal(api.classify({ name: 'ProviderBusinessError', code: 'PROVIDER_BUSINESS_ERROR', providerId: 'other-provider', message: 'openai_error' }).retryable, false);
  assert.equal(api.classify(new Error('openai_error')).retryable, false);
});

test('ordinary Error and nested causes use the same narrow transient fallback', () => {
  const api = vm.runInNewContext(patchBundle(fixture(), '0.18.0').text + '\n;testApi;', {});
  for (const error of [new Error('Service unavailable'), new Error('request failed', { cause: new Error('Upstream service temporarily unavailable') })]) {
    assert.equal(api.classify(error).retryable, true);
  }
  assert.equal(api.classify(new Error('Unexpected response format')).retryable, false);
  assert.equal(api.classify(new Error('Unexpected response format'), { aborted: true }).retryable, false);
});

test('permanent mappings and explicit native decisions retain precedence', () => {
  const api = vm.runInNewContext(patchBundle(fixture(), '0.18.0').text + '\n;testApi;', {});
  const cases = [
    { statusCode: 401 }, { statusCode: 402 }, { statusCode: 403 }, { statusCode: 404 },
    { providerCode: 'AUTH' }, { message: 'quota exceeded; service unavailable' },
    { message: 'invalid API key; temporarily unavailable' },
    { message: 'context length exceeded; temporarily unavailable' },
    { message: 'model not found; temporarily unavailable' },
    { message: 'policy blocked; temporarily unavailable' },
    { message: 'Unusual activity; service unavailable' },
    { message: 'Account is suspended; temporarily unavailable' },
    { message: '账号已封禁，系统繁忙' },
    { cancelled: true }, { isRetryable: false }, { retryable: false },
  ];
  for (const extra of cases) {
    const error = { name: 'ProviderBusinessError', message: 'Upstream service temporarily unavailable', ...extra };
    assert.equal(api.classify(error).retryable, false, JSON.stringify(extra));
  }
  // Existing native HTTP / retry-marker classifications run before the fallback and remain unchanged.
  assert.equal(api.classify({ name: 'ProviderBusinessError', message: 'Upstream unavailable', statusCode: 503, retryable: false }).retryable, true);
  assert.equal(api.classify({ name: 'ProviderBusinessError', message: 'Upstream unavailable', isRetryable: true }).retryable, true);
});

test('classifier registration may appear inline between function definitions', () => {
  const source = fixture('0.18.0', { registrationsInline: true });
  const result = patchBundle(source, '0.18.0');
  assert.equal(inspectBundle(result.text, '0.18.0').upstream.state, 'patched');
  const api = vm.runInNewContext(result.text + '\n;testApi;', {});
  assert.equal(api.classify({ name: 'ProviderBusinessError', message: 'Upstream service temporarily unavailable' }).retryable, true);
});

test('classifier enum identifiers may contain dollar signs', () => {
  const source = fixture('0.18.0', { retryName: '$u' });
  const result = patchBundle(source, '0.18.0');
  assert.equal(inspectBundle(result.text, '0.18.0').upstream.state, 'patched');
  const api = vm.runInNewContext(result.text + '\n;testApi;', {});
  assert.equal(api.classify({ name: 'ProviderBusinessError', message: 'Service unavailable' }).retryable, true);
});

test('apply is idempotent and revert restores the exact current-version bytes', () => {
  withBundle(({ file, run, api }) => {
    const original = fs.readFileSync(file);
    assert.equal(run('apply').status, 0);
    const patched = fs.readFileSync(file);
    assert.equal(run('apply').status, 0);
    assert.deepEqual(fs.readFileSync(file), patched);
    assert.match(run('status').stdout, /upstream classifier: patched/);
    for (const table of api().tables) {
      assert.equal(table.length, 31);
      assert.equal(table.reduce((a, b) => a + b, 0), 1548000);
    }
    assert.equal(run('revert').status, 0);
    assert.deepEqual(fs.readFileSync(file), original);
  });
});

test('client update after apply prevents stale-backup restore', () => {
  withBundle(({ file, run }) => {
    assert.equal(run('apply').status, 0);
    fs.appendFileSync(file, '\n// a later client update\n');
    const updated = fs.readFileSync(file);
    assert.notEqual(run('revert').status, 0);
    assert.deepEqual(fs.readFileSync(file), updated);
  });
});

test('an existing patcher lock prevents a second writer', () => {
  withBundle(({ file, run }) => {
    const before = fs.readFileSync(file);
    fs.writeFileSync(`${file}.auto-resume.lock`, 'another writer');
    const attempt = run('apply');
    assert.notEqual(attempt.status, 0);
    assert.deepEqual(fs.readFileSync(file), before);
  });
});

test('revert rechecks the bundle after reading the backup', () => {
  withBundle(({ file, run }) => {
    assert.equal(run('apply').status, 0);
    const changed = fs.readFileSync(file, 'utf8') + '\n// external updater completed\n';
    const code = `import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const read=fs.readFileSync;
fs.readFileSync=function(file,...args){
  const bytes=read.call(this,file,...args);
  if(String(file).endsWith('.bak'))fs.writeFileSync(${JSON.stringify(file)},${JSON.stringify(changed)});
  return bytes;
};
process.argv=[process.execPath,${JSON.stringify(patcher)},'revert'];
await import(pathToFileURL(${JSON.stringify(patcher)}).href);`;
    const attempt = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8', timeout: 30000,
      env: { ...process.env, ZCODE_CJS_PATH: file },
    });
    assert.notEqual(attempt.status, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), changed);
  });
});

test('unsupported version or ambiguous classifier fails closed without modifying bundle', () => {
  for (const source of [fixture('0.19.0'), fixture('0.18.0') + 'r(RL,"classifyModelFailure");']) {
    withBundle(({ file, run }) => {
      const before = fs.readFileSync(file);
      assert.notEqual(run('apply').status, 0);
      assert.deepEqual(fs.readFileSync(file), before);
    }, source);
  }
});

test('0.17 remains table-only and unrelated delay arrays are unchanged', () => {
  const result = patchBundle(fixture('0.17.0') + ' '.repeat(600) + '\nconst unrelated=[1e3,2e3];', '0.17.0');
  const context = {};
  vm.runInNewContext(result.text + '\nglobalThis.result={D3o,U3o,unrelated};', context);
  assert.equal(context.result.D3o.length, 31);
  assert.equal(context.result.U3o.length, 31);
  assert.deepEqual(Array.from(context.result.unrelated), [1000, 2000]);
  assert.equal(inspectBundle(result.text, '0.17.0').upstream.state, 'not-applicable');
});
