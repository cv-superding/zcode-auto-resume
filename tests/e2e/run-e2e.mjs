#!/usr/bin/env node
/**
 * 端到端验证：真的启动一个假上游 + 真的跑一遍 zcode CLI，数请求次数和间隔。
 *
 * 前置：客户端已打补丁（node scripts/patch-always-retry.mjs apply）。
 * 隔离：使用临时 ZCODE_DATA_BASE_DIR，不碰你正在用的会话、登录态和配置。
 *
 * 用法：
 *   node tests/e2e/run-e2e.mjs                       # loop detected，默认 10 次重试（约 4.6 分钟）
 *   node tests/e2e/run-e2e.mjs --retries 1           # 快速冒烟：首次 + 1 次重试
 *   node tests/e2e/run-e2e.mjs --mode auth           # 鉴权失败：只打 1 次，不重试
 *   node tests/e2e/run-e2e.mjs --mode context        # 上下文超限：只打 1 次，不重试
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

function locateCjs() {
  if (process.env.ZCODE_CJS_PATH) return process.env.ZCODE_CJS_PATH;
  const local = path.resolve(import.meta.dirname, '../../scripts/.local-paths.json');
  if (fs.existsSync(local)) {
    const { zcodeCjs } = JSON.parse(fs.readFileSync(local, 'utf8'));
    if (zcodeCjs && fs.existsSync(zcodeCjs)) return zcodeCjs;
  }
  for (const candidate of [
    'F:/AdobeAll/ZCode/resources/glm/zcode.cjs',
    'C:/Program Files/ZCode/resources/glm/zcode.cjs',
    path.join(process.env.LOCALAPPDATA || '', 'Programs/ZCode/resources/glm/zcode.cjs'),
  ]) if (candidate && fs.existsSync(candidate)) return candidate;
  throw new Error('未找到 zcode.cjs；用 --cjs 或 ZCODE_CJS_PATH 指定');
}

function personalConfigSource() {
  const configured = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
    || path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json');
  if (!fs.existsSync(configured)) throw new Error(`找不到 provider 配置：${configured}`);
  return JSON.parse(fs.readFileSync(configured, 'utf8'));
}

const mode = arg('mode', 'loop');
const retries = Number(arg('retries', '10'));
const okAfter = Number(arg('ok-after', '1'));
const cjs = arg('cjs', '') || locateCjs();
const port = Number(arg('port', String(35000 + Math.floor(Math.random() * 900))));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-retry-e2e-'));
const dataDir = path.join(temp, 'data');
const hitLog = path.join(temp, 'hits.jsonl');
fs.mkdirSync(dataDir, { recursive: true });

const builtin = arg('builtin', '')
  || path.resolve(path.dirname(cjs), '..', 'config', 'provider', 'zcode-builtin.json');
if (!fs.existsSync(builtin)) throw new Error(`找不到内置 provider 配置：${builtin}（用 --builtin 指定）`);

const config = personalConfigSource();
const mockProvider = {
  providerId: 'mock-e2e',
  providerName: 'mock-e2e',
  enabled: true,
  config: {
    group: 'standard-personal',
    access: { type: 'api-key', apiKey: 'dummy' },
    api: { type: 'anthropic-messages', baseUrl: `http://127.0.0.1:${port}` },
    personalModelIds: ['mock/loop-detected'],
    modelOrder: ['mock/loop-detected'],
  },
};
config.config.providerConfigRules.providerRules = [mockProvider, ...config.config.providerConfigRules.providerRules];
config.config.modelConfigRules.providerModelRules = [
  { modelId: 'mock/loop-detected', providerId: 'mock-e2e', config: { enabled: true } },
  ...config.config.modelConfigRules.providerModelRules,
];
config.config.providerOrder = ['mock-e2e', ...config.config.providerOrder];
const personalFile = path.join(temp, 'provider_config.json');
fs.writeFileSync(personalFile, JSON.stringify(config, null, 2));

const server = spawn(process.execPath, [path.join(import.meta.dirname, 'mock-upstream.mjs')], {
  env: { ...process.env, PORT: String(port), MODE: mode, HIT_LOG: hitLog, FLAKY_OK_AFTER: String(okAfter) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', chunk => process.stderr.write('[mock] ' + chunk));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForServer() {
  for (let i = 0; i < 50; i += 1) {
    if (fs.existsSync(hitLog) && fs.readFileSync(hitLog, 'utf8').includes('listening')) return;
    await sleep(100);
  }
  throw new Error('假上游没有启动');
}

function readHits() {
  if (!fs.existsSync(hitLog)) return [];
  return fs.readFileSync(hitLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(entry => entry.method === 'POST');
}

function runZcode() {
  const started = Date.now();
  return new Promise(resolve => {
    const child = spawn(process.execPath, [cjs, '-p', 'say hi', '--no-color'], {
      cwd: dataDir,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin,
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personalFile,
        ZCODE_DATA_BASE_DIR: dataDir,
        ...(Number.isFinite(retries) && retries > 0 ? { ZCODE_MODEL_RETRY_MAX_RETRIES: String(retries) } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const timer = setTimeout(() => child.kill(), (retries + 2) * 60_000);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, output, elapsedMs: Date.now() - started });
    });
  });
}

function fail(message, details) {
  console.error('\nFAIL: ' + message);
  for (const line of details) console.error('  ' + line);
  console.error('临时目录：' + temp);
  process.exitCode = 1;
}

const expectedHits = mode === 'loop' ? retries + 1
  : mode === 'flaky' ? okAfter + 1
    : mode === 'empty' || mode === 'stream' ? null
      : 1;
try {
  await waitForServer();
  const result = await runZcode();
  const hits = readHits();
  const intervals = hits.slice(1).map((hit, index) => hit.at - hits[index].at);
  const summary = [
    `模式 ${mode}，期望请求 ${expectedHits === null ? '>= ' + (retries + 1) : expectedHits} 次，实际 ${hits.length} 次`,
    `总耗时 ${(result.elapsedMs / 1000).toFixed(1)}s，退出码 ${result.code}`,
    `间隔(ms)：${intervals.join(', ') || '无'}`,
  ];
  if (mode === 'empty') {
    if (hits.length < retries + 1) fail('空响应续跑次数不足', [...summary, result.output.slice(-1500)]);
    else if (!/no text/i.test(result.output)) fail('最终报错不是空响应', [...summary, result.output.slice(-1500)]);
    else {
      console.log('PASS: 空响应被续跑，最终仍为空才失败（含每次尝试的内部重试）');
      console.log(summary.join('\n'));
    }
  } else if (mode === 'stream') {
    if (hits.length < okAfter + 1) fail('流中断后没有重新开这一轮', [...summary, result.output.slice(-1500)]);
    else if (result.code !== 0) fail('上游恢复后本应成功结束', [...summary, result.output.slice(-1500)]);
    else if (!/stream recovered/i.test(result.output)) fail('最终回复不是恢复后的正常内容', [...summary, result.output.slice(-1500)]);
    else {
      console.log('PASS: 流中断 ' + okAfter + ' 次都被重开，恢复后回合正常完成');
      console.log(summary.join('\n'));
    }
  } else if (hits.length !== expectedHits) {
    fail('请求次数不符', [...summary, result.output.slice(-1500)]);
  } else if (mode === 'loop') {
    const expected = intervals.map((_, index) => 5000 * (index + 1));
    const drift = intervals.map((value, index) => Math.abs(value - expected[index]));
    if (drift.some(value => value > 2500)) fail('退避不是线性 5/10/15… 秒', [...summary, `期望间隔：${expected.join(', ')}`]);
    else {
      console.log('PASS: loop detected 被强制重试 ' + retries + ' 次，线性退避符合预期');
      console.log(summary.join('\n'));
    }
  } else if (mode === 'flaky') {
    if (result.code !== 0) fail('上游恢复后本应成功结束', [...summary, result.output.slice(-1500)]);
    else {
      console.log('PASS: 前 ' + okAfter + ' 次失败后重试成功，回合正常完成');
      console.log(summary.join('\n'));
    }
  } else {
    console.log(`PASS: ${mode} 属于确定性失败，只请求 1 次就停止`);
    console.log(summary.join('\n'));
  }
  if (mode === 'loop' && !/loop detected/i.test(result.output)) {
    console.log('提示：输出里没看到 loop detected 字样，看看是否被其它错误截断。');
  }
} finally {
  server.kill();
}
