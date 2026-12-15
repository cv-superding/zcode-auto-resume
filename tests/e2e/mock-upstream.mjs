#!/usr/bin/env node
/**
 * 本地假上游：模拟上游网关返回"不可重试"的失败，用来验证客户端补丁是否真的重试。
 *
 * 环境变量：
 *   PORT      监听端口（默认 3499）
 *   MODE      loop（默认，400 + loop detected）| auth（401）| quota（429 余额）| flaky（前 N 次 400，之后正常）
 *             | empty（200 但零内容）| stream（先吐一部分正文再掐断连接，前 N 次，之后正常）
 *   HIT_LOG   每次请求追加一行 JSON 的日志文件
 *   FLAKY_OK_AFTER  MODE=flaky 时第几次之后开始返回 200
 */
import fs from 'node:fs';
import http from 'node:http';

const port = Number(process.env.PORT || 3499);
const mode = process.env.MODE || 'loop';
const logPath = process.env.HIT_LOG || '';
const okAfter = Number(process.env.FLAKY_OK_AFTER || 3);
let hits = 0;

const FAILURES = {
  loop: {
    status: 400,
    body: {
      type: 'error',
      error: {
        type: 'invalid_request_error',
        code: 'loop_detected',
        message: 'loop detected: request looped back from upstream ext-channel-local.ext-channel',
      },
    },
  },
  auth: {
    status: 401,
    body: { type: 'error', error: { type: 'authentication_error', message: 'invalid api key' } },
  },
  quota: {
    status: 429,
    body: { type: 'error', error: { type: 'rate_limit_error', message: 'insufficient balance: 余额不足' } },
  },
  context: {
    status: 400,
    body: { type: 'error', error: { type: 'invalid_request_error', message: 'context length exceeded: prompt is too long' } },
  },
};

function record(entry) {
  if (!logPath) return;
  try { fs.appendFileSync(logPath, JSON.stringify(entry) + '\n'); } catch { /* 日志失败不影响测试 */ }
}

function sse(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', { type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: 'mock', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

/** 先正常吐一部分正文，隔一会儿再把连接掐断：复现"流中途中断"（Upstream request failed）。 */
function sseCut(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', { type: 'message_start', message: { id: 'msg_cut', type: 'message', role: 'assistant', model: 'mock', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '这句话说到一半' } });
  // 等客户端真的把这段内容渲染出来（打过重试边界）之后再断，才等价于线上的"流中途失败"。
  setTimeout(() => {
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '，然后上游没了' } });
    setTimeout(() => { try { res.socket.destroy(); } catch { res.destroy(); } }, 1500);
  }, 1500);
}

function sseEmpty(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', { type: 'message_start', message: { id: 'msg_empty', type: 'message', role: 'assistant', model: 'mock', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'other', stop_sequence: null }, usage: { output_tokens: 0 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    hits += 1;
    record({ n: hits, at: Date.now(), method: req.method, url: req.url, bytes: body.length, mode });
    if (mode === 'empty') return sseEmpty(res);
    if (mode === 'stream') return hits <= okAfter ? sseCut(res) : sse(res, 'stream recovered after ' + hits + ' attempts');
    if (mode === 'flaky' && hits > okAfter) return sse(res, 'ok after ' + hits + ' attempts');
    const failure = FAILURES[mode] || FAILURES.loop;
    res.writeHead(failure.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(failure.body));
  });
});

server.listen(port, '127.0.0.1', () => {
  record({ event: 'listening', at: Date.now(), port, mode });
  console.log('mock-upstream listening on ' + port + ' mode=' + mode);
});
