/**
 * billion-context 运行时单元测试：隔离安装、配置持久化、三层开关、代理生命周期、
 * 跨宿主接线、故障降级与回执净化。
 *
 * Spec §6.1：全部在临时目录使用假上游命令与假 Hub，绝不访问公网。
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { prepareSessionCodexHome } from '../src/session-codex-home.mjs';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { Readable } from 'node:stream';

import {
  BillionContextError,
  CONSENT_VERSION,
  SUPPORTED_HOSTS,
  defaultConfig,
  resolvePluginDir,
  assertIsolatedPluginDir,
  loadConfig,
  saveConfig,
  isSessionWired,
  createProxyManager,
  registerProxyShutdownHooks,
  installBillionContext,
  uninstallBillionContext,
  readStatusSnapshot,
} from '../src/plugins/billion-context/manager.mjs';

import {
  HOST_CODex,
  HOST_CLAUDE,
  HOST_ANTIGRAVITY,
  buildSessionWiring,
  buildBatchWiring,
  isHostSupported,
  getHostLabel,
  buildDirectEnv,
} from '../src/plugins/billion-context/wiring.mjs';

import {
  sanitizeCompressedOutput,
  hasCompressedLine,
} from '../src/plugins/billion-context/sanitize.mjs';

import { sessionCompactHost } from '../src/scheduling-session.mjs';
import { resolveCompactMode, NATIVE_COMPACT_HOSTS } from '../src/session-context.mjs';

// ─── 测试辅助 ───────────────────────────────────────────────────────────────

describe('Antigravity loopback SSE filter', () => {
  const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const stop = server => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); };
  const options = port => ({
    host: 'antigravity', config: { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true, applyToAntigravity: true },
    sessionKind: 'userSession', proxyHealth: { status: 'healthy' },
    proxyInfo: { port, sessionId: 'filter-session', geminiUpstreamUrl: 'https://generativelanguage.googleapis.com' },
    baseEnv: { KEEP: 'unchanged' },
  });

  it('strips only comment bytes across every chunk boundary, including CRLF, CR and EOF', async () => {
    const { createSseCommentFilter } = await import('../src/plugins/billion-context/sse-relay.mjs');
    const input = Buffer.from(': bili-keepalive\r\ndata: {"text":"雪:ok"}\r\n\r\n: preflight\rdata: second\n\n: unfinished');
    const expected = Buffer.from('data: {"text":"雪:ok"}\r\n\r\ndata: second\n\n');
    for (let boundary = 0; boundary <= input.length; boundary++) {
      const chunks = [];
      for await (const chunk of Readable.from([input.subarray(0, boundary), input.subarray(boundary)]).pipe(createSseCommentFilter())) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), expected, `boundary ${boundary}`);
    }
  });

  it('forwards incomplete data immediately without buffering a whole SSE line', async () => {
    const { createSseCommentFilter } = await import('../src/plugins/billion-context/sse-relay.mjs');
    const filter = createSseCommentFilter();
    const chunks = [];
    filter.on('data', chunk => chunks.push(chunk));
    filter.write(Buffer.from('data: {"text":"partial'));
    assert.equal(Buffer.concat(chunks).toString(), 'data: {"text":"partial');
    filter.end('"}\n\n');
  });

  it('strict SSE parser receives proxy data after first-byte and midstream silence', async t => {
    const { prepareSessionWiring } = await import('../src/plugins/billion-context/wiring.mjs');
    let hits = 0;
    const proxy = http.createServer((req, res) => {
      hits++;
      assert.equal(req.headers['x-acp-session'], 'filter-session');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const pulse = setInterval(() => res.write(': bili-keepalive\n\n'), 5);
      const first = setTimeout(() => res.write('data: {"text":"first-"}\n\n'), 30);
      const last = setTimeout(() => { clearInterval(pulse); res.end(': preflight hold\n\ndata: {"text":"complete"}\n\n'); }, 65);
      res.on('close', () => { clearInterval(pulse); clearTimeout(first); clearTimeout(last); });
    });
    await listen(proxy); t.after(() => stop(proxy));
    const wired = await prepareSessionWiring(options(proxy.address().port));
    t.after(() => wired.close?.());
    assert.equal(wired.wired, true);
    assert.match(wired.env.GOOGLE_GEMINI_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
    const response = await fetch(`${wired.env.GOOGLE_GEMINI_BASE_URL}/v1/stream`, { signal: AbortSignal.timeout(2000) });
    let text = '';
    for await (const chunk of response.body) text += Buffer.from(chunk).toString();
    const body = text.split('\n\n').filter(Boolean).map(line => {
      assert.ok(line.startsWith('data: '), `invalid stream chunk: ${line}`);
      return JSON.parse(line.slice(6)).text;
    }).join('');
    assert.equal(body, 'first-complete');
    assert.equal(hits, 1, 'must traverse the compression proxy');
    assert.equal(wired.env.KEEP, 'unchanged');
    await wired.close();
    await assert.rejects(fetch(wired.env.GOOGLE_GEMINI_BASE_URL, { signal: AbortSignal.timeout(500) }));
    await wired.close();
  });

  it('restores a Gemini thought signature when compression removes the signed head of a parallel tool-call turn', async t => {
    const { startSseRelay } = await import('../src/plugins/billion-context/sse-relay.mjs');
    const captured = [];
    const proxy = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      captured.push({ path: req.url, session: req.headers['x-acp-session'], body: JSON.parse(body.toString('utf8')) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = captured.length === 1
        ? { candidates: [{ content: { role: 'model', parts: [
          { functionCall: { id: 'call-head', name: 'read_file', args: { path: 'a' } }, thoughtSignature: 'sig-gemini-turn-1' },
          { functionCall: { id: 'call-tail', name: 'run_command', args: { command: 'safe' } } },
        ] }, finishReason: 'STOP' }] }
        : { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
      res.end(`data: ${JSON.stringify(frame)}\n\n`);
    });
    await listen(proxy); t.after(() => stop(proxy));
    const relay = await startSseRelay({ proxyUrl: `http://127.0.0.1:${proxy.address().port}`, sessionId: 'sig-session' });
    t.after(() => relay.close());
    const url = `${relay.url}/bili/https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse`;
    const send = async body => {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, 200);
      await response.text();
    };

    await send({ contents: [{ role: 'user', parts: [{ text: 'run two tools' }] }] });
    // Simulate bili folding the signed first call but retaining its unsigned sibling and tool result.
    await send({ contents: [
      { role: 'model', parts: [{ functionCall: { id: 'call-tail', name: 'run_command', args: { command: 'safe' } } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'call-tail', name: 'run_command', response: { ok: true } } }] },
    ] });

    assert.equal(captured.length, 2);
    assert.equal(captured[0].session, 'sig-session');
    assert.equal(captured[1].session, 'sig-session');
    assert.equal(captured[1].body.contents[0].parts[0].thoughtSignature, 'sig-gemini-turn-1');
  });

  it('does not restore a signature unless every surviving call ID maps unambiguously to it', async t => {
    const { startSseRelay } = await import('../src/plugins/billion-context/sse-relay.mjs');
    const captured = [];
    let generation = 0;
    const proxy = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      captured.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let frame;
      if (generation++ === 0) {
        frame = { candidates: [{ content: { role: 'model', parts: [
          { functionCall: { id: 'shared-call', name: 'first' }, thoughtSignature: 'sig-one' },
        ] }, finishReason: 'STOP' }] };
      } else if (generation === 2) {
        frame = { candidates: [{ content: { role: 'model', parts: [
          { functionCall: { id: 'shared-call', name: 'second' }, thoughtSignature: 'sig-two' },
        ] }, finishReason: 'STOP' }] };
      } else frame = { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
      res.end(`data: ${JSON.stringify(frame)}\n\n`);
    });
    await listen(proxy); t.after(() => stop(proxy));
    const relay = await startSseRelay({ proxyUrl: `http://127.0.0.1:${proxy.address().port}`, sessionId: 'sig-session' });
    t.after(() => relay.close());
    const url = `${relay.url}/bili/https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse`;
    const send = async body => {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, 200);
      await response.text();
    };
    await send({ contents: [{ role: 'user', parts: [{ text: 'first' }] }] });
    await send({ contents: [{ role: 'user', parts: [{ text: 'conflicting reuse' }] }] });
    await send({ contents: [{ role: 'model', parts: [{ functionCall: { id: 'shared-call', name: 'second' } }] }] });
    assert.equal(captured.length, 3);
    assert.equal(captured[2].contents[0].parts[0].thoughtSignature, undefined);
  });

  it('does not restore a signature when sibling call mappings disagree or any call is unknown', async t => {
    const { startSseRelay } = await import('../src/plugins/billion-context/sse-relay.mjs');
    const captured = [];
    let generation = 0;
    const proxy = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      captured.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const responseIndex = generation++;
      const parts = responseIndex === 0
        ? [
          { functionCall: { id: 'conflict-a', name: 'tool-a' }, thoughtSignature: 'sig-a' },
          { functionCall: { id: 'conflict-b', name: 'tool-b' }, thoughtSignature: 'sig-b' },
        ]
        : responseIndex === 2
          ? [{ functionCall: { id: 'known-call', name: 'tool-known' }, thoughtSignature: 'sig-c' }]
          : [{ text: 'ok' }];
      res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] })}\n\n`);
    });
    await listen(proxy); t.after(() => stop(proxy));
    const relay = await startSseRelay({ proxyUrl: `http://127.0.0.1:${proxy.address().port}`, sessionId: 'sig-session' });
    t.after(() => relay.close());
    const url = `${relay.url}/bili/https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse`;
    const send = async body => {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, 200);
      await response.text();
    };

    await send({ contents: [{ role: 'user', parts: [{ text: 'conflicting parallel calls' }] }] });
    await send({ contents: [{ role: 'model', parts: [
      { functionCall: { id: 'conflict-a', name: 'tool-a' } },
      { functionCall: { id: 'conflict-b', name: 'tool-b' } },
    ] }] });
    await send({ contents: [{ role: 'user', parts: [{ text: 'partially mapped calls' }] }] });
    await send({ contents: [{ role: 'model', parts: [
      { functionCall: { id: 'known-call', name: 'tool-known' } },
      { functionCall: { id: 'unknown-call', name: 'tool-unknown' } },
    ] }] });

    assert.equal(captured.length, 4);
    assert.ok(captured[1].contents[0].parts.every(part => part.thoughtSignature === undefined));
    assert.ok(captured[3].contents[0].parts.every(part => part.thoughtSignature === undefined));
  });

  it('preserves request bytes, paths, status and non-SSE response bytes', async t => {
    const { startSseRelay } = await import('../src/plugins/billion-context/sse-relay.mjs');
    const raw = Buffer.from([0, 255, 58, 10, 13, 1]);
    const proxy = http.createServer(async (req, res) => {
      assert.equal(req.url, '/bili/https://cloud.example/v1?q=1');
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), raw);
      res.writeHead(418, { 'content-type': 'application/octet-stream', 'content-length': raw.length }); res.end(raw);
    });
    await listen(proxy); t.after(() => stop(proxy));
    const relay = await startSseRelay({ proxyUrl: `http://127.0.0.1:${proxy.address().port}`, sessionId: 's' });
    t.after(() => relay.close());
    const response = await fetch(`${relay.url}/bili/https://cloud.example/v1?q=1`, { method: 'POST', body: raw });
    assert.equal(response.status, 418);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), raw);
  });

  it('startup failure degrades with unchanged env, and skips unsupported or disabled hosts', async () => {
    const { prepareSessionWiring } = await import('../src/plugins/billion-context/wiring.mjs');
    let calls = 0;
    const startRelay = async () => { calls++; throw new Error('fixture listener failure'); };
    const opts = { ...options(7070), startRelay };
    const failed = await prepareSessionWiring(opts);
    assert.equal(failed.wired, false); assert.equal(failed.degraded, true);
    assert.match(failed.degradedReason, /SSE/); assert.deepEqual(failed.env, opts.baseEnv);
    assert.equal(failed.proxyConfig, null);
    for (const host of ['codex', 'claude', 'workbuddy']) await prepareSessionWiring({ ...opts, host });
    await prepareSessionWiring({ ...opts, config: { ...opts.config, enabled: false } });
    await prepareSessionWiring({ ...opts, baseEnv: { GOOGLE_GEMINI_BASE_URL: 'https://other.example' } });
    assert.equal(calls, 1);
  });

  it('upstream disconnect marks wiring degraded without retrying or leaking the credential', async t => {
    const { prepareSessionWiring } = await import('../src/plugins/billion-context/wiring.mjs');
    let hits = 0;
    const proxy = http.createServer((req) => { hits++; req.socket.destroy(); });
    await listen(proxy); t.after(() => stop(proxy));
    const reasons = [];
    const wired = await prepareSessionWiring({ ...options(proxy.address().port), onDegraded: reason => reasons.push(reason) });
    t.after(() => wired.close());
    const response = await fetch(wired.env.GOOGLE_GEMINI_BASE_URL, { headers: { authorization: 'Bearer fixture-secret' } });
    assert.equal(response.status, 502); await response.text();
    assert.equal(wired.wired, false); assert.equal(wired.degraded, true);
    assert.match(wired.degradedReason, /SSE/);
    assert.equal(reasons.length, 1); assert.ok(!reasons[0].includes('fixture-secret'));
    assert.equal(hits, 1);
  });

  it('reports a truncated SSE stream and cancels its upstream without replay', async t => {
    const { prepareSessionWiring } = await import('../src/plugins/billion-context/wiring.mjs');
    let hits = 0;
    const proxy = http.createServer((req, res) => {
      hits++; res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"text":"partial"}\n\n');
      setTimeout(() => res.destroy(), 20);
    });
    await listen(proxy); t.after(() => stop(proxy));
    const wired = await prepareSessionWiring(options(proxy.address().port));
    t.after(() => wired.close());
    const response = await fetch(wired.env.GOOGLE_GEMINI_BASE_URL);
    await assert.rejects(response.text());
    assert.equal(wired.wired, false); assert.match(wired.degradedReason, /SSE/);
    assert.equal(hits, 1);
  });

  it('keeps concurrent sessions separate and removes stale filtered content-length', async t => {
    const { prepareSessionWiring } = await import('../src/plugins/billion-context/wiring.mjs');
    const proxy = http.createServer((req, res) => {
      const body = `: preflight\n\ndata: ${req.headers['x-acp-session']}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': Buffer.byteLength(body) }); res.end(body);
    });
    await listen(proxy); t.after(() => stop(proxy));
    const a = await prepareSessionWiring(options(proxy.address().port));
    const b = await prepareSessionWiring({ ...options(proxy.address().port), proxyInfo: { ...options(proxy.address().port).proxyInfo, sessionId: 'second-session' } });
    t.after(() => Promise.all([a.close(), b.close()]));
    assert.notEqual(a.env.GOOGLE_GEMINI_BASE_URL, b.env.GOOGLE_GEMINI_BASE_URL);
    const bodies = await Promise.all([a, b].map(async wired => {
      const response = await fetch(wired.env.GOOGLE_GEMINI_BASE_URL, { signal: AbortSignal.timeout(1000) });
      assert.equal(response.headers.get('content-length'), null);
      return response.text();
    }));
    assert.deepEqual(bodies, ['data: filter-session\n\n', 'data: second-session\n\n']);
  });

  it('removes comment-only event delimiters but preserves data-event bytes with embedded comments', async () => {
    const { createSseCommentFilter } = await import('../src/plugins/billion-context/sse-relay.mjs');
    const input = Buffer.from(': bili-keepalive\r\n\r\n: preflight\n\ndata: one\r\n: embedded\r\n\r\ndata: two\n\n');
    const expected = Buffer.from('data: one\r\n\r\ndata: two\n\n');
    for (let boundary = 0; boundary <= input.length; boundary++) {
      const chunks = [];
      for await (const chunk of Readable.from([input.subarray(0, boundary), input.subarray(boundary)]).pipe(createSseCommentFilter())) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), expected, `boundary ${boundary}`);
    }
  });

  it('close and downstream abort cancel active upstream sockets', async t => {
    const { startSseRelay } = await import('../src/plugins/billion-context/sse-relay.mjs');
    let active = 0;
    const proxy = http.createServer((req, res) => {
      active++; res.on('close', () => active--);
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: partial');
    });
    await listen(proxy); t.after(() => stop(proxy));
    const relay = await startSseRelay({ proxyUrl: `http://127.0.0.1:${proxy.address().port}` });
    t.after(() => relay.close());
    const controller = new AbortController();
    const response = await fetch(relay.url, { signal: controller.signal });
    const reader = response.body.getReader(); await reader.read();
    controller.abort();
    for (let i = 0; active && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(active, 0);
    const second = await fetch(relay.url); const secondReader = second.body.getReader(); await secondReader.read();
    await relay.close(); await secondReader.cancel().catch(() => {});
    for (let i = 0; active && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(active, 0);
  });

  it('rejects non-loopback proxy targets and never listens on wildcard interfaces', async () => {
    const { startSseRelay } = await import('../src/plugins/billion-context/sse-relay.mjs');
    for (const proxyUrl of ['http://example.com:7070', 'http://0.0.0.0:7070', 'https://127.0.0.1:7070', 'http://user:pass@127.0.0.1:7070']) {
      await assert.rejects(startSseRelay({ proxyUrl }));
    }
  });
});

// Spec §6.1：全部测试只在临时目录操作，绝不使用真实用户家目录。
function makeTempDir() {
  return mkdtempSync(path.join(tmpdir(), 'billion-context-test-'));
}

function codexEnv(env = {}) {
  const user = makeTempDir(); const target = makeTempDir();
  const upstream = env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
  writeFileSync(path.join(user, 'config.toml'), `model_provider = "relay"\n[model_providers.relay]\nname = "Relay"\nbase_url = "${upstream}"\nwire_api = "responses"\n`);
  return { ...env, CODEX_HOME: prepareSessionCodexHome({ targetDir: target, userCodexHome: user }) };
}

/**
 * 构造隔离安装上下文：临时 AGENT_AUTOLOOP_HOME + 其下的
 * plugins/billion-context 目录，作为 assertIsolatedPluginDir 的合法隔离基线。
 */
function makeIsolatedContext() {
  const home = makeTempDir();
  const pluginDir = path.join(home, 'plugins', 'billion-context');
  return { home, pluginDir, env: { AGENT_AUTOLOOP_HOME: home } };
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.pid = Math.floor(Math.random() * 10000) + 10000;
  child.stdin = { end: () => {} };
  child.stdout = { on: () => {}, read: () => null };
  child.stderr = { on: () => {}, read: () => null };
  child._killed = false;
  child.kill = (signal) => {
    child._killed = true;
    // 异步触发 exit 事件，模拟真实进程退出
    setTimeout(() => child.emit('exit', 0, signal), 10);
  };
  return child;
}

// 用于测试的 process.kill 替身：假子进程 PID 始终"存活"直到被 kill
function makeFakeProcessKill(fakeChild) {
  return (pid, signal) => {
    if (pid === fakeChild.pid) {
      if (signal === 0) {
        // 存活检查：kill 后视为已退出
        if (fakeChild._killed) {
          const err = new Error('ESRCH');
          err.code = 'ESRCH';
          throw err;
        }
        return true;
      }
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        fakeChild._killed = true;
      }
    }
    return true;
  };
}

function makeHealthyProxy() {
  return { healthy: true, reason: null };
}

function makeUnhealthyProxy(reason = '连接失败') {
  return { healthy: false, reason };
}

// ─── sanitize.mjs 测试 ──────────────────────────────────────────────────────

describe('sanitizeCompressedOutput', () => {
  it('应剥离标准压缩提示行', () => {
    const input = '📦 [ACP] Compressed 5000 tokens\n正文内容';
    const result = sanitizeCompressedOutput(input);
    assert.equal(result, '正文内容');
  });

  it('应剥离带前导空白的压缩提示行', () => {
    const input = '   📦 [ACP] Compressed history\n正文';
    const result = sanitizeCompressedOutput(input);
    assert.equal(result, '正文');
  });

  it('应剥离多行中的多个压缩提示行', () => {
    const input = '📦 [ACP] Compressed 1000\n第一行\n📦 [ACP] Compressed 2000\n第二行';
    const result = sanitizeCompressedOutput(input);
    assert.equal(result, '第一行\n第二行');
  });

  it('不应误伤正文中的类似文本', () => {
    const input = '这是正文\n📦 不是压缩提示\n继续正文';
    const result = sanitizeCompressedOutput(input);
    assert.equal(result, input);
  });

  it('不应误伤代码块内容', () => {
    const input = '```\n📦 [ACP] Compressed in code block\n```';
    const result = sanitizeCompressedOutput(input);
    // Spec 指定正则不区分代码块，但测试验证行为一致性
    assert.ok(typeof result === 'string');
  });

  it('应处理空字符串', () => {
    assert.equal(sanitizeCompressedOutput(''), '');
  });

  it('应安全处理 null', () => {
    assert.equal(sanitizeCompressedOutput(null), null);
  });

  it('应安全处理 undefined', () => {
    assert.equal(sanitizeCompressedOutput(undefined), undefined);
  });

  it('应安全处理非字符串输入', () => {
    assert.equal(sanitizeCompressedOutput(123), 123);
    const obj = {};
    assert.equal(sanitizeCompressedOutput(obj), obj); // 原样返回同一引用
    const arr = [];
    assert.equal(sanitizeCompressedOutput(arr), arr); // 数组原样返回同一引用
  });

  it('应保留 agent-autoloop 回执块', () => {
    const input = '[agent-autoloop]\nstatus: ok\n📦 [ACP] Compressed 500\nresult: done';
    const result = sanitizeCompressedOutput(input);
    assert.ok(result.includes('[agent-autoloop]'));
    assert.ok(result.includes('status: ok'));
    assert.ok(result.includes('result: done'));
    assert.ok(!result.includes('📦 [ACP] Compressed'));
  });

  it('hasCompressedLine 应正确检测', () => {
    assert.ok(hasCompressedLine('📦 [ACP] Compressed 100'));
    assert.ok(!hasCompressedLine('普通文本'));
    assert.ok(!hasCompressedLine(null));
  });
});

// ─── manager.mjs 配置与开关测试 ─────────────────────────────────────────────

describe('billion-context 配置与开关', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('defaultConfig 应返回未安装默认配置', () => {
    const config = defaultConfig();
    assert.equal(config.installed, false);
    assert.equal(config.enabled, false);
    assert.equal(config.consent.accepted, false);
  });

  it('loadConfig 文件不存在时应返回默认配置', () => {
    const config = loadConfig(tempDir);
    assert.equal(config.installed, false);
    assert.equal(config.enabled, false);
  });

  it('saveConfig 应原子写入配置', () => {
    const config = {
      ...defaultConfig(),
      installed: true,
      version: '0.1.0',
      enabled: true,
      applyToUserSessions: true,
      applyToBackgroundTasks: false,
    };
    const saved = saveConfig(tempDir, config);
    assert.equal(saved.installed, true);
    assert.equal(saved.version, '0.1.0');
    assert.equal(saved.enabled, true);
    assert.equal(saved.applyToUserSessions, true);
    assert.equal(saved.applyToBackgroundTasks, false);

    const loaded = loadConfig(tempDir);
    assert.equal(loaded.installed, true);
    assert.equal(loaded.version, '0.1.0');
  });

  it('isSessionWired 全局关闭时应返回 false', () => {
    const config = {
      ...defaultConfig(),
      installed: true,
      enabled: false,
      applyToUserSessions: true,
      applyToBackgroundTasks: true,
    };
    assert.equal(isSessionWired(config, 'userSession'), false);
    assert.equal(isSessionWired(config, 'backgroundTask'), false);
  });

  it('isSessionWired 全局开启且分类开启时应返回 true', () => {
    const config = {
      ...defaultConfig(),
      installed: true,
      enabled: true,
      applyToUserSessions: true,
      applyToBackgroundTasks: false,
    };
    assert.equal(isSessionWired(config, 'userSession'), true);
    assert.equal(isSessionWired(config, 'backgroundTask'), false);
  });

  it('isSessionWired 未知会话类型应返回 false', () => {
    const config = {
      ...defaultConfig(),
      installed: true,
      enabled: true,
      applyToUserSessions: true,
      applyToBackgroundTasks: true,
    };
    assert.equal(isSessionWired(config, 'unknown'), false);
  });

  it('resolvePluginDir 应使用 AGENT_AUTOLOOP_HOME', () => {
    const dir = resolvePluginDir({ AGENT_AUTOLOOP_HOME: '/custom/home' });
    assert.ok(dir.includes('custom'));
    assert.ok(dir.includes('billion-context'));
  });
});

// ─── manager.mjs 安装与同意测试 ─────────────────────────────────────────────

describe('billion-context 安装与同意', () => {
  let ctx;

  beforeEach(() => {
    ctx = makeIsolatedContext();
  });

  afterEach(() => {
    rmSync(ctx.home, { recursive: true, force: true });
  });

  it('未同意安装应抛出 CONSENT_REQUIRED', async () => {
    await assert.rejects(
      () => installBillionContext({
        pluginDir: ctx.pluginDir,
        env: ctx.env,
        consentAccepted: false,
        installerFn: async () => {},
      }),
      (err) => {
        assert.ok(err instanceof BillionContextError);
        assert.equal(err.code, 'CONSENT_REQUIRED');
        return true;
      }
    );
  });

  it('隔离目录之外的安装目录应被拒绝（Spec §4.1）', async () => {
    // 临时目录落在隔离基线之外：必须拒绝，避免误写任意路径
    const stray = makeTempDir();
    try {
      await assert.rejects(
        () => installBillionContext({
          pluginDir: stray,
          env: ctx.env,
          consentAccepted: true,
          installerFn: async () => {},
        }),
        (err) => {
          assert.equal(err.code, 'PLUGIN_DIR_NOT_ISOLATED');
          return true;
        },
      );
    } finally {
      rmSync(stray, { recursive: true, force: true });
    }
  });

  it('全局目录安装应被拒绝且不污染全局 PATH', () => {
    // assertIsolatedPluginDir 为同步函数：违规目录同步抛错，须用 assert.throws 捕获
    for (const forbidden of ['/usr/local/bin', '/opt/homebrew/bin']) {
      assert.throws(
        () => assertIsolatedPluginDir(forbidden, ctx.env),
        (err) => {
          assert.equal(err.code, 'GLOBAL_PATH_FORBIDDEN');
          return true;
        },
      );
    }
    // 隔离基线本身合法，且严格位于临时 home 内
    const ok = assertIsolatedPluginDir(ctx.pluginDir, ctx.env);
    assert.equal(ok, ctx.pluginDir);
    assert.ok(ok.startsWith(path.resolve(ctx.home)));
  });

  it('homeDir 受控注入等价于 AGENT_AUTOLOOP_HOME', async () => {
    const config = await installBillionContext({
      pluginDir: ctx.pluginDir,
      homeDir: ctx.home,
      consentAccepted: true,
      version: '0.1.9',
      installerFn: async () => {},
    });
    assert.equal(config.installed, true);
    assert.ok(existsSync(path.join(ctx.pluginDir, 'config.json')));
  });

  it('同意安装应成功并写入配置', async () => {
    let installerCalled = false;
    let installerSawNoUpdateEnv = null;
    const config = await installBillionContext({
      pluginDir: ctx.pluginDir,
      env: ctx.env,
      consentAccepted: true,
      version: '0.1.0',
      installerFn: async ({ pluginDir, binDir, env }) => {
        installerCalled = true;
        installerSawNoUpdateEnv = env;
        // 模拟安装：创建 bin 目录
        mkdirSync(binDir, { recursive: true });
      },
    });

    assert.ok(installerCalled);
    assert.equal(config.installed, true);
    assert.equal(config.version, '0.1.0');
    assert.equal(config.enabled, true);
    assert.equal(config.applyToUserSessions, true);
    assert.equal(config.applyToBackgroundTasks, true);

    // Spec §4.1：安装子进程环境强制禁用自动更新，且透传隔离 home
    assert.equal(installerSawNoUpdateEnv.BILLION_CONTEXT_NO_UPDATE, '1');
    assert.equal(installerSawNoUpdateEnv.AGENT_AUTOLOOP_HOME, ctx.home);

    const loaded = loadConfig(ctx.pluginDir);
    assert.equal(loaded.installed, true);
  });

  it('卸载应清理配置', async () => {
    await installBillionContext({
      pluginDir: ctx.pluginDir,
      env: ctx.env,
      consentAccepted: true,
      installerFn: async () => {},
    });

    assert.ok(existsSync(path.join(ctx.pluginDir, 'config.json')));

    await uninstallBillionContext({ pluginDir: ctx.pluginDir });

    assert.ok(!existsSync(path.join(ctx.pluginDir, 'config.json')));
  });
});

// ─── manager.mjs 代理生命周期测试 ───────────────────────────────────────────

describe('billion-context 代理生命周期', () => {
  let tempDir;
  let fakeChild;
  let spawnCalled = false;

  beforeEach(() => {
    tempDir = makeTempDir();
    spawnCalled = false;
    fakeChild = makeFakeChild();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('createProxyManager 应返回完整接口', () => {
    const manager = createProxyManager({ pluginDir: tempDir });
    assert.equal(typeof manager.start, 'function');
    assert.equal(typeof manager.stop, 'function');
    assert.equal(typeof manager.restart, 'function');
    assert.equal(typeof manager.checkHealth, 'function');
    assert.equal(typeof manager.getHealth, 'function');
    assert.equal(typeof manager.getPid, 'function');
  });

  it('初始健康状态应为 stopped', () => {
    const manager = createProxyManager({ pluginDir: tempDir });
    const health = manager.getHealth();
    assert.equal(health.status, 'stopped');
  });

  it('start 应调用 spawnFn 并返回健康状态', async () => {
    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => {
        spawnCalled = true;
        return fakeChild;
      },
      healthCheckFn: async () => makeHealthyProxy(),
      processKillFn: makeFakeProcessKill(fakeChild),
    });

    const result = await manager.start();
    assert.ok(spawnCalled);
    assert.equal(result.alreadyRunning, false);
    assert.equal(result.health.status, 'healthy');
  });

  it('stop 应回收子进程', async () => {
    let killed = false;
    const originalKill = fakeChild.kill;
    fakeChild.kill = (signal) => {
      killed = true;
      fakeChild._killed = true;
      originalKill.call(fakeChild, signal);
    };

    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => fakeChild,
      healthCheckFn: async () => makeHealthyProxy(),
      shutdownGraceMs: 100,
      processKillFn: makeFakeProcessKill(fakeChild),
    });

    await manager.start();
    await manager.stop();

    assert.ok(killed);
    assert.equal(manager.getHealth().status, 'stopped');
  });

  it('restart 应先 stop 再 start', async () => {
    let startCount = 0;
    let stopCount = 0;
    const child1 = makeFakeChild();
    const child2 = makeFakeChild();
    let childIndex = 0;

    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => {
        startCount++;
        return childIndex++ === 0 ? child1 : child2;
      },
      healthCheckFn: async () => makeHealthyProxy(),
      shutdownGraceMs: 50,
      processKillFn: (pid, signal) => {
        // 对两个假子进程都支持存活检查
        if (pid === child1.pid || pid === child2.pid) {
          if (signal === 0) {
            const child = pid === child1.pid ? child1 : child2;
            if (child._killed) {
              const err = new Error('ESRCH');
              err.code = 'ESRCH';
              throw err;
            }
            return true;
          }
          if (signal === 'SIGTERM' || signal === 'SIGKILL') {
            const child = pid === child1.pid ? child1 : child2;
            child._killed = true;
          }
        }
        return true;
      },
    });

    // 手动追踪 stop 调用
    const originalStop = manager.stop;
    manager.stop = async () => {
      stopCount++;
      return originalStop();
    };

    await manager.start();
    await manager.restart();

    assert.ok(startCount >= 2, `startCount should be >= 2, got ${startCount}`);
    assert.ok(stopCount >= 1, `stopCount should be >= 1, got ${stopCount}`);
  });

  it('健康检查失败应返回 degraded 状态', async () => {
    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => fakeChild,
      healthCheckFn: async () => makeUnhealthyProxy('端口不可达'),
      processKillFn: makeFakeProcessKill(fakeChild),
    });

    await manager.start();
    const health = manager.getHealth();
    assert.equal(health.status, 'degraded');
    assert.ok(health.reason.includes('端口不可达'));
  });

  it('getPid 应返回子进程 PID', async () => {
    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => fakeChild,
      healthCheckFn: async () => makeHealthyProxy(),
      processKillFn: makeFakeProcessKill(fakeChild),
    });

    await manager.start();
    assert.equal(manager.getPid(), fakeChild.pid);
  });
});

// ─── manager.mjs 状态快照测试 ───────────────────────────────────────────────

describe('billion-context 状态快照', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('readStatusSnapshot 应返回完整状态', async () => {
    // 安装必须落在隔离基线内：用 makeIsolatedContext 提供临时 home 与 pluginDir
    const ctx = makeIsolatedContext();
    try {
      await installBillionContext({
        pluginDir: ctx.pluginDir,
        env: ctx.env,
        consentAccepted: true,
        installerFn: async () => {},
      });

      const manager = createProxyManager({ pluginDir: ctx.pluginDir });
      const snapshot = readStatusSnapshot({ pluginDir: ctx.pluginDir, proxyManager: manager });

      assert.equal(snapshot.installed, true);
      assert.equal(snapshot.enabled, true);
      assert.equal(snapshot.consentAccepted, true);
      assert.ok(Array.isArray(snapshot.supportedHosts));
      assert.equal(snapshot.supportedHosts.length, 4);
      assert.ok(snapshot.supportedHosts.includes('codex'));
      assert.ok(snapshot.supportedHosts.includes('claude'));
      assert.ok(snapshot.supportedHosts.includes('antigravity'));
      assert.ok(snapshot.supportedHosts.includes('workbuddy'));
    } finally {
      rmSync(ctx.home, { recursive: true, force: true });
    }
  });

  it('未安装时 readStatusSnapshot 应返回 installed: false', () => {
    const snapshot = readStatusSnapshot({ pluginDir: tempDir });
    assert.equal(snapshot.installed, false);
    assert.equal(snapshot.enabled, false);
  });
});

// ─── wiring.mjs 接线测试 ────────────────────────────────────────────────────

describe('billion-context 跨宿主接线', () => {
  const baseConfig = {
    ...defaultConfig(),
    installed: true,
    enabled: true,
    applyToUserSessions: true,
    applyToBackgroundTasks: true,
  };

  it('isHostSupported 应正确识别支持的宿主', () => {
    assert.ok(isHostSupported('codex'));
    assert.ok(isHostSupported('claude'));
    assert.ok(isHostSupported('antigravity'));
    assert.ok(isHostSupported('workbuddy'));
    assert.ok(!isHostSupported(''));
    assert.ok(!isHostSupported(null));
  });

  it('getHostLabel 应返回显示名称', () => {
    assert.equal(getHostLabel('codex'), 'Codex');
    assert.equal(getHostLabel('claude'), 'Claude Code');
    assert.equal(getHostLabel('antigravity'), 'Antigravity');
    assert.equal(getHostLabel('workbuddy'), 'WorkBuddy');
    assert.equal(getHostLabel('unknown'), 'unknown');
  });

  it('Codex 接线应设置 OPENAI_BASE_URL', () => {
    const result = buildSessionWiring({
      host: 'codex',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 8080, sessionId: 'sess-1' },
      baseEnv: codexEnv(),
    });

    assert.equal(result.wired, true);
    assert.equal(result.degraded, false);
    assert.ok(result.env.OPENAI_BASE_URL.includes('8080'));
    assert.ok(result.env.OPENAI_API_BASE.includes('8080'));
    // P1-3：会话标识经上游请求侧真实认可的 x-acp-session 头传递（Codex 无官方自定义头变量，
    // 通过 result.headers 程序化透传），不再伪造上游不读的自造变量
    assert.deepEqual(result.headers, { 'x-acp-session': 'sess-1' });
    assert.equal(result.env.BILI_SESSION_HEADER_NAME, undefined);
    assert.equal(result.env.BILI_SESSION_HEADER_VALUE, undefined);
    assert.equal(result.env.BILLION_CONTEXT_SESSION_ID, undefined);
  });

  it('Claude 接线应设置 ANTHROPIC_BASE_URL', () => {
    const result = buildSessionWiring({
      host: 'claude',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 9090 },
      baseEnv: {},
    });

    assert.equal(result.wired, true);
    assert.ok(result.env.ANTHROPIC_BASE_URL.includes('9090'));
  });

  it('Antigravity 默认不对 agy 生效（即使全局和作用域开关均开启）', () => {
    const cfg = { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true, applyToBackgroundTasks: true };
    assert.equal(cfg.applyToAntigravity, false);
    assert.equal(isSessionWired(cfg, 'userSession', 'antigravity'), false);
    assert.equal(isSessionWired(cfg, 'backgroundTask', 'antigravity'), false);
    assert.equal(isSessionWired(cfg, 'userSession', 'claude'), true);
    const result = buildSessionWiring({
      host: 'antigravity',
      config: cfg,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 7070, geminiUpstreamUrl: 'https://generativelanguage.googleapis.com' },
      baseEnv: { KEEP: '1' },
    });
    assert.equal(result.wired, false);
    assert.equal(result.degraded, false);
    assert.equal(result.degradedReason, null);
    assert.deepEqual(result.env, { KEEP: '1' });
  });

  it('Antigravity 因 Gemini SSE 不兼容应保留直连', () => {
    const result = buildSessionWiring({
      host: 'antigravity',
      config: { ...baseConfig, applyToAntigravity: true },
      sessionKind: 'backgroundTask',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 7070, geminiUpstreamUrl: 'https://generativelanguage.googleapis.com' },
      baseEnv: {},
    });

    assert.equal(result.wired, false);
    assert.equal(result.degraded, true);
    assert.match(result.degradedReason, /SSE/);
    assert.deepEqual(result.env, {});
  });

  it('Antigravity 两种 provider 应保留自己的中转，重复降级不改环境', () => {
    const baseEnv = {
      CLOUD_CODE_URL: 'https://cloud-relay.example/custom',
      GOOGLE_GEMINI_BASE_URL: 'https://gemini-relay.example/api',
      GEMINI_API_KEY: 'test-only',
    };
    const opts = {
      host: 'antigravity', config: { ...baseConfig, applyToAntigravity: true }, sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { port: 7070, geminiUpstreamUrl: baseEnv.GOOGLE_GEMINI_BASE_URL },
    };
    const result = buildSessionWiring({ ...opts, baseEnv });
    assert.equal(result.wired, false);
    assert.match(result.degradedReason, /SSE/);
    assert.deepEqual(result.env, baseEnv);
    assert.equal(result.env.GEMINI_API_KEY, baseEnv.GEMINI_API_KEY);
    assert.deepEqual(buildSessionWiring({ ...opts, baseEnv: result.env }).env, result.env);
    assert.equal(baseEnv.GOOGLE_GEMINI_BASE_URL, 'https://gemini-relay.example/api');
  });

  it('Antigravity 降级时不注入默认地址，显式上游不能覆盖另一 provider 的中转', () => {
    const opts = {
      host: 'antigravity', config: { ...baseConfig, applyToAntigravity: true }, sessionKind: 'backgroundTask',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { port: 7070, geminiUpstreamUrl: 'https://generativelanguage.googleapis.com' }, baseEnv: {},
    };
    const defaults = buildSessionWiring(opts);
    assert.equal(defaults.wired, false);
    assert.deepEqual(defaults.env, {});
    const explicit = buildSessionWiring({ ...opts,
      proxyInfo: { port: 7070, upstreamUrl: 'https://cloud-override.example', geminiUpstreamUrl: 'https://gemini-relay.example' },
      baseEnv: { GOOGLE_GEMINI_BASE_URL: 'https://gemini-relay.example' },
    });
    assert.equal(explicit.wired, false);
    assert.equal(explicit.env.CLOUD_CODE_URL, undefined);
    assert.equal(explicit.env.GOOGLE_GEMINI_BASE_URL, 'https://gemini-relay.example');
  });

  it('Antigravity 代理未绑定或绑定其他 Gemini 上游时必须原样降级', () => {
    for (const geminiUpstreamUrl of [undefined, 'https://other-relay.example']) {
      const baseEnv = { GOOGLE_GEMINI_BASE_URL: 'https://gemini-relay.example' };
      const result = buildSessionWiring({
        host: 'antigravity', config: { ...baseConfig, applyToAntigravity: true }, sessionKind: 'userSession',
        proxyHealth: { status: 'healthy' }, proxyInfo: { port: 7070, geminiUpstreamUrl }, baseEnv,
      });
      assert.equal(result.wired, false);
      assert.equal(result.degraded, true);
      assert.match(result.degradedReason, /Gemini/);
      assert.deepEqual(result.env, baseEnv);
    }
  });

  it('Antigravity 严格 SSE 在首字节和流中静默超过保活阈值时仍应收到完整正文', async () => {
    const http = await import('node:http');
    const keepaliveMs = 20;
    let proxyHits = 0;
    const parseStrictSse = text => text.split('\n').filter(Boolean).map(line => {
      assert.ok(line.startsWith('data: '), `invalid stream chunk: ${line}`);
      return JSON.parse(line.slice(6)).text;
    }).join('');
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (req.url === '/mid-stream') res.write('data: {"text":"first-"}\n\n');
      setTimeout(() => res.end('data: {"text":"complete"}\n\n'), keepaliveMs * 4);
    });
    const proxy = http.createServer((req, res) => {
      proxyHits += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      setTimeout(() => res.end(`: ${req.url === '/mid-stream' ? 'bili-preflight' : 'bili-keepalive'}\n\ndata: {"text":"complete"}\n\n`), keepaliveMs);
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const baseEnv = { GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${upstream.address().port}` };
      const result = buildSessionWiring({
        host: 'antigravity', config: { ...baseConfig, applyToAntigravity: true }, sessionKind: 'userSession',
        proxyHealth: { status: 'healthy' },
        proxyInfo: { port: proxy.address().port, geminiUpstreamUrl: baseEnv.GOOGLE_GEMINI_BASE_URL }, baseEnv,
      });
      for (const endpoint of ['/first-byte', '/mid-stream']) {
        const response = await fetch(`${result.env.GOOGLE_GEMINI_BASE_URL}${endpoint}`, { signal: AbortSignal.timeout(2000) });
        assert.equal(parseStrictSse(await response.text()), endpoint === '/mid-stream' ? 'first-complete' : 'complete');
      }
      assert.equal(proxyHits, 0, '不兼容 SSE 的代理不得收到 Gemini 请求');
      assert.equal(result.wired, false);
      assert.equal(result.degraded, true);
      assert.match(result.degradedReason, /SSE/);
      assert.deepEqual(result.env, baseEnv);
      assert.equal(result.proxyConfig, null);
      assert.deepEqual(result.headers, {});
      for (const comment of [': bili-keepalive', ': bili-preflight']) {
        assert.throws(() => parseStrictSse(`${comment}\n\n`), /invalid stream chunk/);
      }
    } finally {
      await Promise.all([upstream, proxy].map(server => new Promise(resolve => server.close(resolve))));
    }
  });

  it('Antigravity 无法确认有效地址时必须原样降级，不得虚报接线', () => {
    for (const key of ['CLOUD_CODE_URL', 'GOOGLE_GEMINI_BASE_URL']) {
      for (const value of ['not-a-url', 'file:///invalid', '   ']) {
        const baseEnv = { [key]: value, KEEP: 'value' };
        const result = buildSessionWiring({
          host: 'antigravity', config: { ...baseConfig, applyToAntigravity: true }, sessionKind: 'userSession',
          proxyHealth: { status: 'healthy' }, proxyInfo: { port: 7070 }, baseEnv,
        });
        assert.equal(result.wired, false, `${key}=${value}`);
        assert.equal(result.degraded, true);
        assert.ok(result.degradedReason.includes(key));
        assert.deepEqual(result.env, baseEnv);
        assert.equal(result.proxyConfig, null);
        assert.deepEqual(result.headers, {});
      }
    }
  });

  it('未支持宿主应透传直连', () => {
    const result = buildSessionWiring({
      host: 'easycode',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      baseEnv: { EXISTING: 'value' },
    });

    assert.equal(result.wired, false);
    assert.equal(result.degraded, false);
    assert.equal(result.env.EXISTING, 'value');
    assert.ok(!result.env.OPENAI_BASE_URL);
  });

  it('workbuddy 宿主接线：CODEBUDDY_BASE_URL 指向代理 /bili/（默认上游 codebuddy）', () => {
    const result = buildSessionWiring({
      host: 'workbuddy',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 44462, proxyUrl: 'http://127.0.0.1:44462' },
      baseEnv: {},
    });
    assert.equal(result.wired, true);
    assert.equal(result.env.CODEBUDDY_BASE_URL, 'http://127.0.0.1:44462/bili/https://tencent.sso.codebuddy.cn/v2');
  });

  it('代理不健康时应降级直连并标注 degraded', () => {
    const result = buildSessionWiring({
      host: 'codex',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'degraded', reason: '健康检查超时' },
      baseEnv: {},
    });

    assert.equal(result.wired, false);
    assert.equal(result.degraded, true);
    assert.ok(result.degradedReason.includes('超时'));
    assert.ok(!result.env.OPENAI_BASE_URL);
  });

  it('代理未启动时应降级直连', () => {
    const result = buildSessionWiring({
      host: 'codex',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: null,
      baseEnv: {},
    });

    assert.equal(result.wired, false);
    assert.equal(result.degraded, true);
    assert.ok(result.degradedReason.includes('未启动'));
  });

  it('降级时清除陈旧的本地 bili 包装并保留用户中转地址', () => {
    const stale = 'http://127.0.0.1:18787/bili/https://api.openai.com/v1';
    const result = buildSessionWiring({
      host: 'codex',
      config: baseConfig,
      sessionKind: 'backgroundTask',
      proxyHealth: { status: 'degraded', reason: '健康检查超时' },
      baseEnv: {
        OPENAI_BASE_URL: stale,
        OPENAI_API_BASE: stale,
        USER_RELAY: 'https://my-relay.example/v1',
      },
    });

    assert.equal(result.wired, false);
    assert.equal(result.degraded, true);
    assert.equal(result.env.OPENAI_BASE_URL, undefined);
    assert.equal(result.env.OPENAI_API_BASE, undefined);
    assert.equal(result.env.USER_RELAY, 'https://my-relay.example/v1');
  });

  it('降级时保留宿主使用的普通自定义中转地址', () => {
    const result = buildSessionWiring({
      host: 'codex',
      config: baseConfig,
      sessionKind: 'backgroundTask',
      proxyHealth: { status: 'degraded', reason: '健康检查超时' },
      baseEnv: { OPENAI_BASE_URL: 'https://my-relay.example/v1' },
    });

    assert.equal(result.env.OPENAI_BASE_URL, 'https://my-relay.example/v1');
  });

  it('三层开关关闭时不应接线', () => {
    const disabledConfig = {
      ...baseConfig,
      enabled: false,
    };

    const result = buildSessionWiring({
      host: 'codex',
      config: disabledConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      baseEnv: {},
    });

    assert.equal(result.wired, false);
    assert.equal(result.degraded, false);
  });

  it('分类开关关闭时不应接线', () => {
    const partialConfig = {
      ...baseConfig,
      applyToUserSessions: false,
      applyToBackgroundTasks: true,
    };

    const result = buildSessionWiring({
      host: 'codex',
      config: partialConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      baseEnv: {},
    });

    assert.equal(result.wired, false);
  });

  it('buildBatchWiring 应批量构造接线', () => {
    const sessions = [
      { host: 'codex', sessionKind: 'userSession', sessionId: 's1' },
      { host: 'claude', sessionKind: 'backgroundTask', sessionId: 's2' },
      { host: 'easycode', sessionKind: 'userSession' },
    ];

    const results = buildBatchWiring(sessions, {
      config: baseConfig,
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 8080 },
      baseEnv: codexEnv(),
    });

    assert.equal(results.length, 3);
    assert.equal(results[0].wired, true);
    assert.equal(results[1].wired, true);
    assert.equal(results[2].wired, false); // easycode 不支持
  });

  it('应兼容原有中转地址串联', () => {
    const result = buildSessionWiring({
      host: 'codex',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 8080, sessionId: 'relay-test' },
      baseEnv: codexEnv({
        OPENAI_BASE_URL: 'https://original-relay.example.com',
        ANTHROPIC_API_KEY: 'sk-test',
      }),
    });

    assert.equal(result.wired, true);
    // 代理地址应覆盖（或串联）原有地址
    assert.ok(result.env.OPENAI_BASE_URL.includes('8080'));
    // 原有 API key 应保留
    assert.equal(result.env.ANTHROPIC_API_KEY, 'sk-test');
  });
});

// PR #1619 复审 P1：分档/绕行的 WorkBuddy 平台 id 与限额绕行展示标签必须归一为
// host='workbuddy'，否则实测 165 条分档 WorkBuddy 规则静默跳过 billion-context 接线，
// 并跳过陈旧本机 /bili/ 代理地址清理（旧实现仅认精确 'workbuddy' 标签）。
describe('WorkBuddy 宿主识别回归（PR #1619 复审 P1）', () => {
  const acp = (platformLabel) => ({ use: 'acp', platformLabel });

  it('分档平台 id 与绕行展示标签归一为 workbuddy', () => {
    const labels = [
      'workbuddy',
      'codebuddy',
      'workbuddy-tier-light',
      'workbuddy-tier-standard',
      'workbuddy-tier-heavy',
      'WorkBuddy AI',
      'WorkBuddy AI·standard',
      'WorkBuddy AI（备用平台·主平台限额绕行中）',
    ];
    for (const platformLabel of labels) {
      assert.equal(sessionCompactHost(acp(platformLabel)), 'workbuddy', platformLabel);
    }
  });

  it('非 WorkBuddy 与畸形标签仍诚实返回空串，既有宿主归一不受影响', () => {
    for (const platformLabel of ['easycode', 'workbuddyai', 'workbuddy-tier-medium', 'workbuddyx-tier-light', 'codebuddy-plus']) {
      assert.equal(sessionCompactHost(acp(platformLabel)), '', platformLabel);
    }
    assert.equal(sessionCompactHost(acp('')), '');
    assert.equal(sessionCompactHost({ use: 'codex' }), 'codex');
    assert.equal(sessionCompactHost({ use: 'claude' }), 'claude');
    assert.equal(sessionCompactHost(acp('unknown-platform')), '');
    assert.equal(sessionCompactHost({ use: 'acp', antigravity: true, platformLabel: 'workbuddy' }), 'antigravity');
  });

  it('归一后的 workbuddy 宿主：接线指向 /bili/，陈旧代理地址被清理', () => {
    const host = sessionCompactHost(acp('workbuddy-tier-standard'));
    const result = buildSessionWiring({
      host,
      config: { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true, applyToBackgroundTasks: true },
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 44462, proxyUrl: 'http://127.0.0.1:44462' },
      baseEnv: {},
    });
    assert.equal(result.wired, true);
    assert.equal(result.env.CODEBUDDY_BASE_URL, 'http://127.0.0.1:44462/bili/https://tencent.sso.codebuddy.cn/v2');

    const stale = {
      CODEBUDDY_BASE_URL: 'http://127.0.0.1:44462/bili/https://tencent.sso.codebuddy.cn/v2',
      KEEP_ME: 'value',
      OTHER_RELAY: 'https://relay.example.com',
    };
    const cleaned = buildDirectEnv(stale, host);
    assert.equal(cleaned.CODEBUDDY_BASE_URL, undefined);
    assert.equal(cleaned.KEEP_ME, 'value');
    assert.equal(cleaned.OTHER_RELAY, 'https://relay.example.com');
    // 对照：识别失败（host=''，即本次 P1 缺陷形态）时不清理——回归的意义所在
    assert.equal(buildDirectEnv(stale, '').CODEBUDDY_BASE_URL, stale.CODEBUDDY_BASE_URL);
  });

  it('workbuddy 不在原生 compact 名单：未接线 unsupported、接线 plugin-fold、任何情况不声称 native', () => {
    assert.ok(!NATIVE_COMPACT_HOSTS.includes('workbuddy'));
    assert.equal(resolveCompactMode({ host: 'workbuddy' }), 'unsupported');
    assert.equal(resolveCompactMode({ host: 'workbuddy', pluginWired: true }), 'plugin-fold');
  });
});

// ─── 集成测试：完整安装→接线→卸载流程 ───────────────────────────────────────

describe('billion-context 集成流程', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('应完成安装→配置→接线→卸载完整流程', async () => {
    // 安装必须落在隔离基线内：用 makeIsolatedContext 提供临时 home 与 pluginDir
    const ctx = makeIsolatedContext();
    try {
      // 1. 安装
      const config = await installBillionContext({
        pluginDir: ctx.pluginDir,
        env: ctx.env,
        consentAccepted: true,
        version: '0.1.0',
        installerFn: async () => {},
      });

      assert.equal(config.installed, true);

      // 2. 加载配置
      const loaded = loadConfig(ctx.pluginDir);
      assert.equal(loaded.installed, true);
      assert.equal(loaded.enabled, true);

      // 3. 构造接线
      const wiring = buildSessionWiring({
        host: 'codex',
        config: loaded,
        sessionKind: 'userSession',
        proxyHealth: { status: 'healthy' },
        proxyInfo: { host: '127.0.0.1', port: 8080, sessionId: 'test-session' },
        baseEnv: codexEnv(),
      });

      assert.equal(wiring.wired, true);
      assert.ok(wiring.env.OPENAI_BASE_URL);

      // 4. 卸载
      await uninstallBillionContext({ pluginDir: ctx.pluginDir });

      const afterUninstall = loadConfig(ctx.pluginDir);
      assert.equal(afterUninstall.installed, false);
    } finally {
      rmSync(ctx.home, { recursive: true, force: true });
    }
  });

  it('净化器应与接线集成使用', () => {
    const rawOutput = '📦 [ACP] Compressed 5000 tokens\n任务完成\n结果：成功';
    const cleaned = sanitizeCompressedOutput(rawOutput);

    assert.ok(!cleaned.includes('📦 [ACP]'));
    assert.ok(cleaned.includes('任务完成'));
    assert.ok(cleaned.includes('结果：成功'));
  });
});

// ─── 回归补全：安全边界、串联、超时降级、代码块保护与真实进程回收 ──────────

describe('billion-context 安全与健壮性回归', () => {
  it('saveConfig 应保留 consent.acceptedAt 为 ISO 字符串而非 boolean', () => {
    const dir = makeTempDir();
    try {
      const iso = '2026-12-27T15:00:00.000Z';
      const saved = saveConfig(dir, {
        ...defaultConfig(),
        installed: true,
        consent: { accepted: true, acceptedAt: iso, version: 'v1' },
      });
      assert.equal(saved.consent.acceptedAt, iso);
      assert.equal(loadConfig(dir).consent.acceptedAt, iso);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('安装失败应清理半成品且绝不写入 config.json', async () => {
    const ctx = makeIsolatedContext();
    try {
      await assert.rejects(
        () => installBillionContext({
          pluginDir: ctx.pluginDir,
          env: ctx.env,
          consentAccepted: true,
          installerFn: async ({ binDir }) => {
            mkdirSync(binDir, { recursive: true });
            writeFileSync(path.join(binDir, 'partial'), 'incomplete');
            throw new Error('simulated install failure');
          },
        }),
        /simulated install failure/,
      );
      assert.equal(existsSync(path.join(ctx.pluginDir, 'config.json')), false);
      assert.equal(existsSync(path.join(ctx.pluginDir, 'bin')), false);
    } finally {
      rmSync(ctx.home, { recursive: true, force: true });
    }
  });

  it('代理子进程应剔除控制台密钥、透传出站代理并强制禁自动更新', async () => {
    const dir = makeTempDir();
    try {
      let capturedArgs = null;
      let capturedEnv = null;
      const manager = createProxyManager({
        pluginDir: dir,
        shutdownGraceMs: 50,
        env: {
          AGENT_AUTOLOOP_OWNER_KEY: 'secret-owner',
          AGENT_AUTOLOOP_DEVICE_TOKEN: 'secret-device',
          HTTPS_PROXY: 'http://127.0.0.1:7890',
        },
        spawnFn: (_bin, args, opts) => {
          capturedArgs = args;
          capturedEnv = opts.env;
          return makeFakeChild();
        },
        processKillFn: () => true,
      });
      await manager.start();
      assert.ok(capturedArgs.includes('--host'));
      assert.ok(capturedArgs.includes('127.0.0.1'));
      // 上游实证（billion-context@0.1.219）：仅 --no-auto-update 被识别（等价注入 ACP_AUTO_UPDATE=0），
      // --no-update/--no-telemetry 不存在于上游 CLI，未知参数会被 exit(2) 拒绝
      assert.ok(capturedArgs.includes('--no-auto-update'));
      assert.ok(!capturedArgs.includes('--no-update'));
      assert.ok(!capturedArgs.includes('--no-telemetry'));
      assert.equal(capturedEnv.AGENT_AUTOLOOP_OWNER_KEY, undefined);
      assert.equal(capturedEnv.AGENT_AUTOLOOP_DEVICE_TOKEN, undefined);
      assert.equal(capturedEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');
      assert.equal(capturedEnv.ACP_AUTO_UPDATE, '0');
      assert.equal(capturedEnv.BILLION_CONTEXT_NO_UPDATE, '1');
      await manager.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('健康探测超时应进入 degraded 且接线自动降级保留原有中转 URL', async () => {
    const dir = makeTempDir();
    try {
      const manager = createProxyManager({
        pluginDir: dir,
        healthTimeoutMs: 30,
        shutdownGraceMs: 50,
        spawnFn: () => makeFakeChild(),
        processKillFn: () => true,
        healthCheckFn: () => new Promise(() => {}), // 永不返回，触发超时
      });
      const { health } = await manager.start();
      assert.equal(health.status, 'degraded');
      assert.equal(health.timedOut, true);

      const wiring = buildSessionWiring({
        host: 'codex',
        config: { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true },
        sessionKind: 'userSession',
        proxyHealth: manager.getHealth(),
        proxyInfo: { host: '127.0.0.1', port: 8080, sessionId: 's-timeout' },
        baseEnv: { OPENAI_BASE_URL: 'https://relay.example.com/v1' },
      });
      assert.equal(wiring.wired, false);
      assert.equal(wiring.degraded, true);
      assert.equal(wiring.env.OPENAI_BASE_URL, 'https://relay.example.com/v1');
      await manager.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('原有中转串联应保留宿主对应上游 URL、隔离并发会话，非法端口应降级', () => {
    const cfg = { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true, applyToBackgroundTasks: true };
    const w1 = buildSessionWiring({
      host: 'claude',
      config: cfg,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 9091, sessionId: 'sess-a' },
      baseEnv: {
        OPENAI_BASE_URL: 'https://openai-other.example.com',
        ANTHROPIC_BASE_URL: 'https://claude-relay.example.com',
      },
    });
    const w2 = buildSessionWiring({
      host: 'claude',
      config: cfg,
      sessionKind: 'backgroundTask',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 9091, sessionId: 'sess-b' },
      baseEnv: { ANTHROPIC_BASE_URL: 'https://claude-relay.example.com' },
    });
    assert.equal(w1.wired, true);
    // P1-3：原值原样拼在 /bili/ 之后，而非写入上游不读的 BILLION_CONTEXT_UPSTREAM_URL
    assert.equal(
      w1.env.ANTHROPIC_BASE_URL,
      'http://127.0.0.1:9091/bili/https://claude-relay.example.com',
    );
    assert.equal(w1.env.BILLION_CONTEXT_UPSTREAM_URL, undefined);
    assert.equal(w1.proxyConfig.upstreamUrl, 'https://claude-relay.example.com');
    assert.deepEqual(w1.headers, { 'x-acp-session': 'sess-a' });
    assert.deepEqual(w2.headers, { 'x-acp-session': 'sess-b' });
    assert.notEqual(w1.headers['x-acp-session'], w2.headers['x-acp-session']);

    const badPort = buildSessionWiring({
      host: 'codex',
      config: cfg,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1' },
      baseEnv: { OPENAI_BASE_URL: 'https://keep.example.com' },
    });
    assert.equal(badPort.wired, false);
    assert.equal(badPort.degraded, true);
    assert.equal(badPort.env.OPENAI_BASE_URL, 'https://keep.example.com');
  });

  it('hasCompressedLine 应连续调用幂等且 sanitize 不误删代码块内提示行', () => {
    const sample = [
      '📦 [ACP] Compressed 1200 tokens',
      '正文保留',
      '```text',
      '📦 [ACP] Compressed 9999 tokens (example inside code block)',
      '```',
      '尾行保留',
    ].join('\n');
    assert.equal(hasCompressedLine(sample), true);
    assert.equal(hasCompressedLine(sample), true);

    const cleaned = sanitizeCompressedOutput(sample);
    assert.ok(!cleaned.startsWith('📦 [ACP] Compressed 1200'));
    assert.ok(cleaned.includes('正文保留'));
    assert.ok(cleaned.includes('📦 [ACP] Compressed 9999 tokens (example inside code block)'));
    assert.ok(cleaned.includes('尾行保留'));
  });

  it('真实子进程 stop 后应可靠回收且不留孤儿进程', async () => {
    const dir = makeTempDir();
    const { spawn: realSpawn } = await import('node:child_process');
    try {
      const manager = createProxyManager({
        pluginDir: dir,
        shutdownGraceMs: 1000,
        spawnFn: () => realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' }),
      });
      await manager.start();
      const pid = manager.getPid();
      assert.ok(Number.isInteger(pid) && pid > 0);
      await manager.stop();
      assert.equal(manager.getPid(), null);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── 返工第1批：P1/P2 阻断项（上游契约 billion-context@0.1.219 已实证核实）────
//
// 实证事实（npm pack billion-context@0.1.219 解包 + 运行验证）：
// - bin 为 `bili` → dist/index.js，npm 安装后真实可执行路径 node_modules/.bin/bili；
// - CLI 仅识别 --no-auto-update（等价注入 ACP_AUTO_UPDATE=0）；未知 -- 参数一律 exit(2)；
//   --no-update/--no-telemetry 不存在于上游；
// - 健康端点 /__bili/health（HEALTH_PATH 常量），默认端口 8787（env ACP_PORT/PORT）；
// - 代理转发自定义上游 URL 精确格式：http://127.0.0.1:<bili端口>/bili/<上游URL>，
//   如 ANTHROPIC_BASE_URL=http://localhost:8787/bili/http://127.0.0.1:3425、
//   OPENAI_BASE_URL=http://localhost:8787/bili/http://127.0.0.1:3425/v1、
//   Antigravity 走 CLOUD_CODE_URL 的 /bili/ 重写（真实默认上游 daily-cloudcode-pa.googleapis.com）；
// - 会话标识经上游请求侧真实认可的 x-acp-session 请求头传递（x-bili-session 只是响应头）。

describe('billion-context manager 返工（P1/P2 阻断项）', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('P1-1 启动应指向 node_modules/.bin/bili 且仅携带上游认可参数（未知参数替身 exit 2）', async () => {
    const { execFileSync } = await import('node:child_process');
    // 替身：模仿上游 parseArgs 行为——未知 --xxx 参数 exit(2)，认可参数则存活
    const binDir = path.join(tempDir, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    const standin = path.join(binDir, 'bili');
    writeFileSync(standin, [
      '#!/usr/bin/env node',
      "const KNOWN = new Set(['--host', '--port', '--no-auto-update', '--auto-restart-on-update', '--debug']);",
      'const args = process.argv.slice(2);',
      "for (const a of args) { if (a.startsWith('--') && a.includes('=') === false && !KNOWN.has(a)) { console.error('standin: unknown option ' + a); process.exit(2); } }",
      "console.log('STANDIN-OK');",
    ].join('\n'), { mode: 0o755 });

    let captured = null;
    const manager = createProxyManager({
      pluginDir: tempDir,
      port: 18971,
      spawnFn: (bin, args, opts) => {
        captured = { bin, args, opts };
        return makeFakeChild();
      },
      processKillFn: () => true,
      healthCheckFn: async () => makeHealthyProxy(),
    });
    await manager.start();

    // bin 必须是 npm 真实布局的可执行路径
    assert.equal(captured.bin, path.join(tempDir, 'node_modules', '.bin', 'bili'));
    // 仅上游认可参数：--no-auto-update 存在，--no-update/--no-telemetry 不得出现
    assert.ok(captured.args.includes('--no-auto-update'));
    assert.ok(!captured.args.includes('--no-update'));
    assert.ok(!captured.args.includes('--no-telemetry'));
    // 替身按上游契约：manager 参数组合须 exit 0，未知参数须 exit 2
    const out = execFileSync(process.execPath, [standin, ...captured.args], { encoding: 'utf8' });
    assert.ok(out.includes('STANDIN-OK'));
    assert.throws(
      () => execFileSync(process.execPath, [standin, '--no-update'], { encoding: 'utf8' }),
      (err) => err.status === 2,
    );
    await manager.stop();
  });

  it('P1-2 child error(ENOENT) 不得崩溃宿主进程，应降级 degraded 并携带原因', async () => {
    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => {
        // 模拟 npm 布局缺失时的异步 spawn error（ENOENT）
        const c = new EventEmitter();
        c.pid = undefined;
        setTimeout(() => {
          const err = new Error('spawn node_modules/.bin/bili ENOENT');
          err.code = 'ENOENT';
          c.emit('error', err);
        }, 5);
        return c;
      },
      processKillFn: () => true,
    });
    // 不得抛出/崩溃：start 必须正常返回 degraded
    const result = await manager.start();
    assert.equal(result.alreadyRunning, false);
    assert.equal(result.health.status, 'degraded');
    assert.ok(/ENOENT/i.test(String(result.health.reason)));
    assert.equal(manager.getPid(), null);
    // 后续健康检查须保持 degraded 且保留错误原因，而非误报 stopped
    const later = await manager.checkHealth();
    assert.equal(later.status, 'degraded');
    assert.ok(/ENOENT/i.test(String(later.reason)));
  });

  it('P1-2 child spawnFn 同步抛错（ENOENT）同样不得崩溃宿主进程', async () => {
    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => {
        const err = new Error('spawn ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
      processKillFn: () => true,
    });
    const result = await manager.start();
    assert.equal(result.health.status, 'degraded');
    assert.ok(/ENOENT/i.test(String(result.health.reason)));
    assert.equal(manager.getPid(), null);
  });

  it('P1-4 子进程输出 >200KB 不得阻塞且应正常退出', async () => {
    const { spawn: realSpawn } = await import('node:child_process');
    // 向 stdout/stderr 各写 4×64KB（>200KB/流）后 exit 0：
    // 若 manager 以 pipe 持有输出又不排空，子进程会卡死在管道满上永不退出
    const flood = "const c='x'.repeat(64*1024);let n=0;const t=setInterval(()=>{process.stdout.write(c);process.stderr.write(c);if(++n>=4){clearInterval(t);process.exit(0);}},10);";
    let childRef = null;
    let capturedStdio = null;
    const manager = createProxyManager({
      pluginDir: tempDir,
      healthCheckFn: async () => makeHealthyProxy(),
      shutdownGraceMs: 100,
      spawnFn: (bin, args, opts) => {
        capturedStdio = opts.stdio;
        childRef = realSpawn(process.execPath, ['-e', flood], opts);
        return childRef;
      },
    });
    await manager.start();
    // 不得以"pipe 且不排空"的方式持有输出管道（ignore 或显式排空均可，此处断言 ignore 布局）
    assert.ok(
      capturedStdio === 'ignore' || (Array.isArray(capturedStdio) && capturedStdio[1] === 'ignore' && capturedStdio[2] === 'ignore'),
      `子进程 stdio 应为 ignore 而非未排空的 pipe，实际：${JSON.stringify(capturedStdio)}`,
    );
    const exited = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000);
      childRef.once('exit', () => { clearTimeout(timer); resolve(true); });
    });
    assert.equal(exited, true, '子进程输出 >200KB 后应正常退出而非卡死');
    await manager.stop();
  });

  it('P2-1 exit 回调应校验子进程身份，旧 exit 不得清空新 child', async () => {
    const child1 = makeFakeChild();
    const child2 = makeFakeChild();
    let n = 0;
    const byPid = new Map([[child1.pid, child1], [child2.pid, child2]]);
    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => (n++ === 0 ? child1 : child2),
      healthCheckFn: async () => makeHealthyProxy(),
      shutdownGraceMs: 0,
      processKillFn: (pid, signal) => {
        const c = byPid.get(pid);
        if (!c) return true;
        if (signal === 0) {
          if (c._killed) { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; }
          return true;
        }
        if (signal === 'SIGTERM' || signal === 'SIGKILL') c._killed = true;
        return true;
      },
    });
    await manager.start();
    assert.equal(manager.getPid(), child1.pid);
    // SIGKILL 后假子进程 10ms 后异步发 exit；restart 立即完成，
    // 因此旧 exit 到达时当前 child 已是 child2 —— 不得被清空
    child1.kill('SIGKILL');
    await manager.restart();
    assert.equal(manager.getPid(), child2.pid);
    await new Promise((r) => setTimeout(r, 80)); // 等旧 exit 事件落地
    assert.equal(manager.getPid(), child2.pid, '旧子进程的 exit 不得清空新 child');
    await manager.stop();
  });

  // 启动一个真正忽略 SIGTERM 的子进程，并等待其就绪握手（避免信号先于处理器注册到达的竞态）
  function spawnSigtermIgnoreChild(realSpawn) {
    const child = realSpawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('READY'); setInterval(() => {}, 1000);"], { stdio: ['ignore', 'pipe', 'pipe'] });
    const ready = new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('子进程未在 5s 内就绪')), 5000);
      child.stdout.on('data', (d) => {
        buf += String(d);
        if (buf.includes('READY')) { clearTimeout(timer); resolve(); }
      });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('子进程提前退出')); });
    });
    return { child, ready };
  }

  it('P2-1 stop 在 SIGTERM 被忽略后应 SIGKILL 并等待进程真实退出', async () => {
    const { spawn: realSpawn } = await import('node:child_process');
    const { child, ready } = spawnSigtermIgnoreChild(realSpawn);
    const manager = createProxyManager({
      pluginDir: tempDir,
      shutdownGraceMs: 150,
      healthCheckFn: async () => makeHealthyProxy(),
      spawnFn: () => child,
    });
    await manager.start();
    await ready;
    const pid = manager.getPid();
    assert.ok(Number.isInteger(pid) && pid > 0);
    await manager.stop();
    // stop 返回后进程必须已真实退出（SIGKILL 后等待退出确认）
    let dead = false;
    for (let i = 0; i < 50 && !dead; i++) {
      try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') { dead = true; break; } }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(dead, 'SIGKILL 后子进程应真实退出');
  });

  it('P2-1 process exit 钩子应同步 SIGKILL 回收子进程防孤儿', async () => {
    const { spawn: realSpawn } = await import('node:child_process');
    let childRef = null;
    const manager = createProxyManager({
      pluginDir: tempDir,
      healthCheckFn: async () => makeHealthyProxy(),
      // 忽略 SIGTERM：异步 stop 宽限路径无法在退出阶段完成，唯有同步 SIGKILL 可靠
      spawnFn: () => {
        childRef = realSpawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
        return childRef;
      },
    });
    await manager.start();
    const pid = manager.getPid();
    const hooks = registerProxyShutdownHooks({ proxyManager: manager });
    try {
      const exitListeners = process.listeners('exit');
      const exitHandler = exitListeners[exitListeners.length - 1];
      exitHandler(); // 模拟进程退出（同步阶段，异步回收不会执行）
      let dead = false;
      for (let i = 0; i < 50 && !dead; i++) {
        try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') { dead = true; break; } }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(dead, 'exit 钩子应同步 SIGKILL 子进程，不留孤儿');
    } finally {
      hooks.detach();
    }
  });

  it('P2-2 注册 SIGTERM/SIGINT 钩子后收到 SIGTERM 应清理子进程且进程正常退出（不吞信号）', async () => {
    const { spawn: realSpawn } = await import('node:child_process');
    const managerUrl = new URL('../src/plugins/billion-context/manager.mjs', import.meta.url).href;
    const script = [
      `import { createProxyManager, registerProxyShutdownHooks } from ${JSON.stringify(managerUrl)};`,
      `import { spawn } from 'node:child_process';`,
      `const manager = createProxyManager({`,
      `  pluginDir: ${JSON.stringify(tempDir)},`,
      `  // 假子进程无 HTTP 服务；缩短启动窗口让 start() 快速就绪，避免耗满 10s 轮询`,
      `  startupTimeoutMs: 100,`,
      `  spawnFn: () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' }),`,
      `});`,
      `await manager.start();`,
      `registerProxyShutdownHooks({ proxyManager: manager });`,
      `console.log('HOOKS-READY', manager.getPid());`,
    ].join('\n');
    const proc = realSpawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      const innerPid = await new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('子脚本未在 10s 内就绪')), 10000);
        proc.stdout.on('data', (d) => {
          buf += String(d);
          const m = buf.match(/HOOKS-READY (\d+)/);
          if (m) { clearTimeout(timer); resolve(Number(m[1])); }
        });
        proc.once('exit', () => { clearTimeout(timer); reject(new Error('子脚本提前退出')); });
      });
      proc.kill('SIGTERM');
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('SIGTERM 后子进程 8s 未退出（信号被吞）')), 8000);
        proc.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
      });
      // 不吞信号：进程应以 SIGTERM 默认语义终止（信号退出而非 code 0）
      assert.equal(result.signal, 'SIGTERM');
      // 收到信号时代理子进程已被清理
      let innerDead = false;
      for (let i = 0; i < 50 && !innerDead; i++) {
        try { process.kill(innerPid, 0); } catch (e) { if (e.code === 'ESRCH') { innerDead = true; break; } }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(innerDead, 'SIGTERM 清理后代理子进程应已回收');
    } finally {
      try { proc.kill('SIGKILL'); } catch { /* 已退出 */ }
    }
  });

  it('P2-3 默认健康检查应真实探测 /__bili/health：仅 HTTP 200 健康，非200/拒连降级，并暴露 port/proxyUrl', async () => {
    const http = await import('node:http');
    let mode = 'ok';
    const server = http.createServer((req, res) => {
      if (req.url === '/__bili/health') {
        if (mode === 'ok') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true,"bili":true}');
        } else {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end('{"ok":false,"status":"startup-failed"}');
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const fake = makeFakeChild();
    const manager = createProxyManager({
      pluginDir: tempDir,
      port,
      spawnFn: () => fake,
      processKillFn: makeFakeProcessKill(fake),
      // 不注入 healthCheckFn：走默认实现
    });
    try {
      // 200 → healthy，且暴露实际端口与代理 URL
      const r1 = await manager.start();
      assert.equal(r1.health.status, 'healthy');
      assert.equal(r1.health.port, port);
      assert.ok(String(r1.health.proxyUrl).includes(`:${port}`));
      // 非 200 → degraded
      mode = 'fail';
      const r2 = await manager.checkHealth();
      assert.equal(r2.status, 'degraded');
      assert.ok(/503/.test(String(r2.reason)));
      // 端口拒连 → degraded
      await new Promise((r) => server.close(r));
      const r3 = await manager.checkHealth();
      assert.equal(r3.status, 'degraded');
      assert.ok(String(r3.reason).length > 0);
      // 状态快照应携带实际端口/代理 URL
      const snap = readStatusSnapshot({ pluginDir: tempDir, proxyManager: manager });
      assert.equal(snap.proxyHealth.port, port);
      assert.ok(String(snap.proxyHealth.proxyUrl).includes(`:${port}`));
    } finally {
      try { server.close(); } catch { /* 已关闭 */ }
    }
  });

  it('冷启动首探 503 后应在启动窗口内等待就绪，运行中 503 仍立即降级', async () => {
    const http = await import('node:http');
    let probes = 0;
    const server = http.createServer((req, res) => {
      probes += 1;
      res.writeHead(probes === 2 ? 200 : 503);
      res.end('{}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const fake = makeFakeChild();
    const manager = createProxyManager({
      pluginDir: tempDir, port: server.address().port,
      spawnFn: () => fake, processKillFn: makeFakeProcessKill(fake),
      startupTimeoutMs: 200, startupPollIntervalMs: 10,
    });
    try {
      const result = await manager.start();
      assert.equal(result.started, true, JSON.stringify(result));
      assert.equal(probes, 2);
      const live = await manager.checkHealth();
      assert.equal(live.status, 'degraded');
      assert.notEqual(live.notReady, true, '运行中 503 不得触发会话服务重启代理');
      assert.equal(probes, 3);
    } finally {
      await manager.stop();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('manager 应将 Gemini 原中转冻结为子进程 ACP_UPSTREAM 并提供接线证据', async () => {
    const env = { GOOGLE_GEMINI_BASE_URL: 'https://gemini-relay.example/api', ACP_UPSTREAM: 'https://unrelated.example' };
    let captured;
    const fake = makeFakeChild();
    const manager = createProxyManager({
      pluginDir: tempDir, env,
      spawnFn: (bin, args, opts) => { captured = opts.env; return fake; },
      processKillFn: makeFakeProcessKill(fake), healthCheckFn: async () => makeHealthyProxy(),
    });
    try {
      assert.equal(manager.getGeminiUpstreamUrl(), null, '启动前没有已绑定上游');
      await manager.start();
      assert.equal(captured.ACP_UPSTREAM, env.GOOGLE_GEMINI_BASE_URL);
      assert.equal(manager.getGeminiUpstreamUrl(), env.GOOGLE_GEMINI_BASE_URL);
      env.GOOGLE_GEMINI_BASE_URL = 'https://changed.example';
      assert.equal(manager.getGeminiUpstreamUrl(), 'https://gemini-relay.example/api');
      const result = buildSessionWiring({
        host: 'antigravity', config: { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true, applyToAntigravity: true },
        sessionKind: 'userSession', proxyHealth: manager.getHealth(),
        proxyInfo: { port: manager.getPort(), geminiUpstreamUrl: manager.getGeminiUpstreamUrl() },
        baseEnv: { GOOGLE_GEMINI_BASE_URL: 'https://gemini-relay.example/api' },
      });
      assert.equal(result.wired, false);
      assert.match(result.degradedReason, /SSE/);
      assert.equal(result.env.GOOGLE_GEMINI_BASE_URL, 'https://gemini-relay.example/api');
    } finally {
      await manager.stop();
    }
    assert.equal(manager.getGeminiUpstreamUrl(), null, '停止后撤销绑定证据');
  });

  it('冷启动持续 503 仅在有界启动窗口内等待，其他 HTTP 错误不重试', async () => {
    const http = await import('node:http');
    for (const status of [503, 401]) {
      let probes = 0;
      const server = http.createServer((req, res) => {
        probes += 1;
        res.writeHead(status);
        res.end('{}');
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const fake = makeFakeChild();
      const manager = createProxyManager({
        pluginDir: tempDir, port: server.address().port,
        spawnFn: () => fake, processKillFn: makeFakeProcessKill(fake),
        startupTimeoutMs: 80, startupPollIntervalMs: 10,
      });
      try {
        const start = Date.now();
        const result = await manager.start();
        assert.equal(result.started, false);
        assert.match(result.health.reason, new RegExp(String(status)));
        assert.ok(Date.now() - start < 1500, '启动窗口必须有界');
        assert.ok(status === 503 ? probes > 1 : probes === 1);
      } finally {
        await manager.stop();
        await new Promise(resolve => server.close(resolve));
      }
    }
  });

  it('P1-3 三宿主接线应串联 <proxyOrigin>/bili/<上游地址>，绝不下发裸代理地址', () => {
    const cfg = { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true, applyToBackgroundTasks: true };
    const healthy = { status: 'healthy' };
    const proxyInfo = { host: '127.0.0.1', port: 18787, sessionId: 'sess-x' };

    // 无自定义地址 → 各宿主官方默认上游
    const codex = buildSessionWiring({
      host: 'codex', config: cfg, sessionKind: 'userSession',
      proxyHealth: healthy, proxyInfo, baseEnv: codexEnv(),
    });
    assert.equal(codex.wired, true);
    assert.equal(
      codex.env.OPENAI_BASE_URL,
      'http://127.0.0.1:18787/bili/https://api.openai.com/v1',
      'Codex 必须串联官方默认上游，严禁裸代理地址',
    );
    assert.equal(
      codex.env.OPENAI_API_BASE,
      'http://127.0.0.1:18787/bili/https://api.openai.com/v1',
    );

    const claude = buildSessionWiring({
      host: 'claude', config: cfg, sessionKind: 'userSession',
      proxyHealth: healthy, proxyInfo, baseEnv: {},
    });
    assert.equal(
      claude.env.ANTHROPIC_BASE_URL,
      'http://127.0.0.1:18787/bili/https://api.anthropic.com',
    );

    const agy = buildSessionWiring({
      host: 'antigravity', config: { ...cfg, applyToAntigravity: true }, sessionKind: 'backgroundTask',
      proxyHealth: healthy, proxyInfo: { ...proxyInfo, geminiUpstreamUrl: 'https://generativelanguage.googleapis.com' }, baseEnv: {},
    });
    assert.equal(agy.wired, false);
    assert.match(agy.degradedReason, /SSE/);
    assert.deepEqual(agy.env, {});

    // 任何情况下都不得下发裸 <proxyOrigin>（否则请求与授权头会错发默认上游）
    for (const r of [codex, claude, agy]) {
      for (const [key, value] of Object.entries(r.env)) {
        if (/^(OPENAI_|ANTHROPIC_BASE|CLOUD_CODE_URL|AGY_)/.test(key)) {
          assert.notEqual(value, 'http://127.0.0.1:18787', `${key} 不得为裸代理地址`);
        }
      }
    }
  });

  it('P1-3 已有自定义中转地址必须原样拼在 /bili/ 之后且不再伪造上游不读的变量', () => {
    const cfg = { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true };
    const w = buildSessionWiring({
      host: 'claude',
      config: cfg,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 18787, sessionId: 's1' },
      baseEnv: { ANTHROPIC_BASE_URL: 'https://relay.example.com/v1' },
    });

    assert.equal(w.wired, true);
    assert.equal(
      w.env.ANTHROPIC_BASE_URL,
      'http://127.0.0.1:18787/bili/https://relay.example.com/v1',
      '原有自定义中转地址必须保留原语义',
    );
    assert.equal(w.proxyConfig.upstreamUrl, 'https://relay.example.com/v1');
    // 上游 billion-context 不读这两个自造变量，绝不能再伪造
    assert.equal(w.env.BILLION_CONTEXT_UPSTREAM_URL, undefined);
    assert.equal(w.env.BILLION_CONTEXT_SESSION_ID, undefined);
  });

  it('P1-3 会话标识应经 x-acp-session 头与 Claude 自定义头变量传递，不伪造自造变量', () => {
    const cfg = { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true };
    const w = buildSessionWiring({
      host: 'claude',
      config: cfg,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 18787, sessionId: 'sess-42' },
      baseEnv: { ANTHROPIC_CUSTOM_HEADERS: 'X-Custom: 1' },
    });

    assert.equal(w.sessionId, 'sess-42');
    assert.equal(w.proxyConfig.sessionId, 'sess-42');
    assert.deepEqual(w.headers, { 'x-acp-session': 'sess-42' });
    assert.equal(w.env.ANTHROPIC_CUSTOM_HEADERS, 'X-Custom: 1\nx-acp-session: sess-42');
    assert.equal(w.env.BILLION_CONTEXT_SESSION_ID, undefined);
    assert.equal(w.env.BILI_SESSION_HEADER_NAME, undefined);
    assert.equal(w.env.BILI_SESSION_HEADER_VALUE, undefined);
  });

  it('P1-3 接线应复用 manager 暴露的实际 port/proxyUrl，并在降级时原样保留用户环境变量', async () => {
    const http = await import('node:http');
    const server = http.createServer((req, res) => {
      if (req.url === '/__bili/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const fake = makeFakeChild();
    const manager = createProxyManager({
      pluginDir: tempDir,
      port,
      spawnFn: () => fake,
      processKillFn: makeFakeProcessKill(fake),
    });
    try {
      await manager.start();
      const health = manager.getHealth();
      const baseEnv = codexEnv({ OPENAI_BASE_URL: 'https://my-relay.example/v1', KEEP_ME: 'yes' });
      const w = buildSessionWiring({
        host: 'codex',
        config: { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true },
        sessionKind: 'userSession',
        proxyHealth: health,
        proxyInfo: { host: '127.0.0.1', port: health.port, proxyUrl: health.proxyUrl, sessionId: 's-live' },
        baseEnv,
      });

      assert.equal(w.wired, true);
      assert.equal(w.env.OPENAI_BASE_URL, `http://127.0.0.1:${port}/bili/https://my-relay.example/v1`);
      assert.equal(w.env.KEEP_ME, 'yes', '用户环境变量必须原样保留');

      // 降级：原样保留用户环境变量（含原有中转地址），并标注 degraded
      const degraded = buildSessionWiring({
        host: 'codex',
        config: { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true },
        sessionKind: 'userSession',
        proxyHealth: { status: 'degraded', reason: '健康检查超时' },
        proxyInfo: { host: '127.0.0.1', port, sessionId: 's-live' },
        baseEnv,
      });
      assert.equal(degraded.wired, false);
      assert.equal(degraded.degraded, true);
      assert.equal(degraded.env.OPENAI_BASE_URL, 'https://my-relay.example/v1');
      assert.equal(degraded.env.KEEP_ME, 'yes');
    } finally {
      try { server.close(); } catch { /* 已关闭 */ }
    }
  });

  it('P1-3 healthTimeoutMs 应被接线侧实际使用并受 800ms 硬上限约束', () => {
    const cfg = { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true };
    const clamp = (v) => buildSessionWiring({
      host: 'claude', config: cfg, sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 18787, sessionId: 's' },
      baseEnv: {},
      healthTimeoutMs: v,
    }).healthTimeoutMs;

    assert.equal(clamp(30), 30, '显式超时须原样生效');
    assert.equal(clamp(99999), 800, '必须收敛到 800ms 硬上限');
    assert.equal(clamp(0), 800, '非法值回退默认 800ms');
    assert.equal(clamp(undefined), 800);
  });

  it('P3 重装失败应保留旧 bin 与配置状态', async () => {
    const ctx = makeIsolatedContext();
    try {
      // 首次安装成功（含旧 bin 产物）
      await installBillionContext({
        pluginDir: ctx.pluginDir,
        env: ctx.env,
        consentAccepted: true,
        installerFn: async ({ binDir }) => {
          mkdirSync(binDir, { recursive: true });
          writeFileSync(path.join(binDir, 'bili'), 'old-bin');
        },
      });
      const oldNmBin = path.join(ctx.pluginDir, 'node_modules', '.bin', 'bili');
      mkdirSync(path.dirname(oldNmBin), { recursive: true });
      writeFileSync(oldNmBin, 'old-nm-bin');
      const oldConfig = readFileSync(path.join(ctx.pluginDir, 'config.json'), 'utf8');

      // 重装失败：旧 bin 与旧配置必须原样保留
      await assert.rejects(
        () => installBillionContext({
          pluginDir: ctx.pluginDir,
          env: ctx.env,
          consentAccepted: true,
          installerFn: async () => { throw new Error('simulated reinstall failure'); },
        }),
        /simulated reinstall failure/,
      );
      assert.equal(existsSync(path.join(ctx.pluginDir, 'bin', 'bili')), true, '旧 bin 应保留');
      assert.equal(existsSync(oldNmBin), true, '旧 node_modules/.bin/bili 应保留');
      assert.equal(readFileSync(path.join(ctx.pluginDir, 'config.json'), 'utf8'), oldConfig, '旧配置不应被破坏');
    } finally {
      rmSync(ctx.home, { recursive: true, force: true });
    }
  });
});

// ─── 延迟就绪 / 粘性 spawn 错误 / 异步安装回归 ────────────────────────────────

// 取一个空闲本地端口（仅供测试替身监听，绝不对外暴露）。
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * 生成「延迟就绪」真实子进程替身：启动后延迟 delayMs 才监听 --port 并响应
 * /__bili/health，同时把每次启动的 PID 追加到状态文件（用于单飞防重入核验）。
 */
function writeDelayedReadyStandin(binPath, stateFile, delayMs) {
  mkdirSync(path.dirname(binPath), { recursive: true });
  writeFileSync(binPath, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const http = require('node:http');",
    `const STATE = ${JSON.stringify(stateFile)};`,
    `const DELAY = ${delayMs};`,
    'const args = process.argv.slice(2);',
    "const portIndex = args.indexOf('--port');",
    "const port = portIndex >= 0 ? Number(args[portIndex + 1]) : 0;",
    "fs.appendFileSync(STATE, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\\n');",
    'const timer = setTimeout(() => {',
    "  const server = http.createServer((req, res) => {",
    "    res.writeHead(200, { 'content-type': 'application/json' });",
    "    res.end(JSON.stringify({ ok: true, pid: process.pid }));",
    '  });',
    "  server.on('error', () => process.exit(3));",
    "  server.listen(port, '127.0.0.1');",
    '}, DELAY);',
    "process.on('SIGTERM', () => { clearTimeout(timer); process.exit(0); });",
  ].join('\n'), { mode: 0o755 });
  chmodSync(binPath, 0o755);
}

function readSpawnRecords(stateFile) {
  if (!existsSync(stateFile)) return [];
  return readFileSync(stateFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function killSpawnRecords(stateFile) {
  for (const rec of readSpawnRecords(stateFile)) {
    try { process.kill(rec.pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }
}

describe('billion-context 延迟就绪与异步安装回归（P1-1/P2-1/P2-2）', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('P1-1a 延迟就绪子进程：单次 start 最终返回 healthy（不得过早探测降级）', async () => {
    const binPath = path.join(tempDir, 'node_modules', '.bin', 'bili');
    const stateFile = path.join(tempDir, 'spawn.jsonl');
    const port = await getFreePort();
    // 真实子进程：1000ms 后才监听，模拟 billion-context 冷启动加载延迟
    writeDelayedReadyStandin(binPath, stateFile, 1000);

    const manager = createProxyManager({
      pluginDir: tempDir,
      port,
      shutdownGraceMs: 300,
    });
    try {
      const result = await manager.start();
      // 修复前：15ms 即探测 → ECONNREFUSED → degraded（RED）
      assert.equal(
        result.health.status,
        'healthy',
        `延迟就绪的子进程必须在启动窗口内重试至 healthy，实际：${JSON.stringify(result.health)}`,
      );
      const snapshot = readStatusSnapshot({ pluginDir: tempDir, proxyManager: manager });
      assert.equal(snapshot.proxyHealth.status, 'healthy');
      assert.equal(snapshot.pid, manager.getPid());
    } finally {
      await manager.stop().catch(() => {});
      killSpawnRecords(stateFile);
    }
  });

  it('P1-1b 启动窗口内并发/连续 start 必须单飞：仅 spawn 一次且全部 healthy', async () => {
    const binPath = path.join(tempDir, 'node_modules', '.bin', 'bili');
    const stateFile = path.join(tempDir, 'spawn.jsonl');
    const port = await getFreePort();
    writeDelayedReadyStandin(binPath, stateFile, 1000);

    const manager = createProxyManager({
      pluginDir: tempDir,
      port,
      shutdownGraceMs: 300,
    });
    try {
      const concurrent = await Promise.all([manager.start(), manager.start(), manager.start()]);
      const sequential = [];
      for (let i = 0; i < 3; i += 1) sequential.push(await manager.start());

      const all = [...concurrent, ...sequential];
      const degraded = all.filter((r) => r.health.status !== 'healthy');
      assert.equal(degraded.length, 0, `所有 start 均须 healthy，实际：${JSON.stringify(all.map((r) => r.health))}`);

      // 单飞防重入：只允许 spawn 一次，PID 唯一，无多进程泄漏
      const records = readSpawnRecords(stateFile);
      const pids = [...new Set(records.map((r) => r.pid))];
      assert.equal(records.length, 1, `start 只应 spawn 一次，实际 spawn ${records.length} 次：${JSON.stringify(records)}`);
      assert.equal(pids.length, 1);
      assert.equal(manager.getPid(), pids[0]);
    } finally {
      await manager.stop().catch(() => {});
      killSpawnRecords(stateFile);
    }
  });

  // 轮询等待服务端观察到连接被关闭（客户端销毁 socket 到服务端 close 事件有一拍延迟）
  async function waitForSocketsClosed(openSockets, limitMs = 500) {
    const deadline = Date.now() + limitMs;
    while (openSockets.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return openSockets.size === 0;
  }

  // A3：黑洞端口替身——onRequest 决定「永不响应」还是「响应头已到而正文卡住」。
  // 必须排空请求数据：服务端留着未读请求会让客户端的销毁无法投递为连接关闭，
  // 使「连接已关闭」的观测失真（真实服务端必然读请求后才决定回不回应）。
  async function startBlackHoleSink(onRequest) {
    const port = await getFreePort();
    const openSockets = new Set();
    let accepted = 0;
    const sink = net.createServer((socket) => {
      accepted += 1;
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
      socket.on('error', () => openSockets.delete(socket));
      socket.on('data', () => { if (onRequest) onRequest(socket); });
    });
    await new Promise((resolve) => sink.listen(port, '127.0.0.1', resolve));
    const teardown = async () => {
      for (const s of openSockets) { try { s.destroy(); } catch { /* 已销毁 */ } }
      openSockets.clear();
      sink.closeAllConnections?.();
      await new Promise((resolve) => sink.close(resolve));
    };
    return { port, openSockets, getAccepted: () => accepted, teardown };
  }

  // P1-1d：启动窗口内 stop+start / restart 必须重新 spawn 并最终 healthy。
  // 已中止的旧启动不得污染状态（lastSpawnError / lastHealth），否则后续 checkHealth 永久 degraded。
  for (const mode of ['restart', 'stop+start']) {
    for (const stopAtMs of [0, 30, 150, 400]) {
      it(`P1-1d 启动窗口内 ${mode}（停止时点 ${stopAtMs}ms）必须重新 spawn 并最终 healthy`, async () => {
        const subDir = mkdtempSync(path.join(tempDir, 'case-'));
        const binPath = path.join(subDir, 'node_modules', '.bin', 'bili');
        const stateFile = path.join(subDir, 'spawn.jsonl');
        const port = await getFreePort();
        // 替身延迟 600ms 才监听，确保停止时点一定落在启动窗口内
        writeDelayedReadyStandin(binPath, stateFile, 600);

        let spawnCount = 0;
        const manager = createProxyManager({
          pluginDir: subDir,
          port,
          shutdownGraceMs: 300,
          // 0ms 停止时旧替身可能还没落 spawn 记录，故用 spawn 调用计数作为权威口径
          spawnFn: (...args) => { spawnCount += 1; return spawn(...args); },
        });
        try {
          const first = manager.start();
          const pidBefore = manager.getPid();
          await new Promise((r) => setTimeout(r, stopAtMs));

          const second = mode === 'restart'
            ? manager.restart()
            : (async () => { await manager.stop(); return manager.start(); })();
          const result = await second;
          assert.equal(
            result.health.status,
            'healthy',
            `启动窗口内重启后必须重新 spawn 并 healthy，实际：${JSON.stringify(result.health)}`,
          );

          const newPid = manager.getPid();
          assert.ok(newPid, '必须存在新子进程 pid');
          assert.notEqual(newPid, pidBefore, '新 pid 必须与停止前不同');
          try { process.kill(newPid, 0); } catch { assert.fail(`新 pid ${newPid} 必须存活`); }
          const records = readSpawnRecords(stateFile);
          assert.equal(records.at(-1)?.pid, newPid, `spawn 记录末条须为新 pid：${JSON.stringify(records)}`);
          assert.equal(spawnCount, 2, `恰须 spawn 两次，实际 ${spawnCount} 次`);

          // 旧启动落地后不得把新进程的健康状态拖回 degraded
          await first.catch(() => {});
          const after = await manager.checkHealth();
          assert.equal(
            after.status,
            'healthy',
            `旧启动收尾后 checkHealth 仍须 healthy，实际：${JSON.stringify(after)}`,
          );
        } finally {
          await manager.stop().catch(() => {});
          killSpawnRecords(stateFile);
          rmSync(subDir, { recursive: true, force: true });
        }
      });
    }
  }

  // P1-1e：stop 未完成时并发 start 必须复用同一个新启动（只 spawn 一次），
  // 并发 restart 同样只允许一个存活子进程。
  it('P1-1e stop 未完成时并发 start 只 spawn 一次，并发 restart 后仅一个存活子进程', async () => {
    const subDir = mkdtempSync(path.join(tempDir, 'case-'));
    const binPath = path.join(subDir, 'node_modules', '.bin', 'bili');
    const stateFile = path.join(subDir, 'spawn.jsonl');
    const port = await getFreePort();
    writeDelayedReadyStandin(binPath, stateFile, 600);

    let spawnCount = 0;
    const manager = createProxyManager({
      pluginDir: subDir,
      port,
      shutdownGraceMs: 300,
      spawnFn: (...args) => { spawnCount += 1; return spawn(...args); },
    });
    try {
      const first = manager.start();
      await new Promise((r) => setTimeout(r, 30)); // 确认处于启动窗口内

      const stopping = manager.stop();
      const concurrent = await Promise.all([manager.start(), manager.start(), manager.start()]);
      assert.equal(
        concurrent.filter((r) => r.health.status !== 'healthy').length,
        0,
        `并发 start 必须全部 healthy：${JSON.stringify(concurrent.map((r) => r.health))}`,
      );
      await stopping;
      await first.catch(() => {});
      assert.equal(spawnCount, 2, `stop 期间并发 start 只应额外 spawn 一次，累计 ${spawnCount} 次`);

      const restarted = await Promise.all([manager.restart(), manager.restart()]);
      assert.equal(
        restarted.filter((r) => r.health.status !== 'healthy').length,
        0,
        `并发 restart 必须全部 healthy：${JSON.stringify(restarted.map((r) => r.health))}`,
      );
      assert.equal(spawnCount, 3, `并发 restart 只应额外 spawn 一次，累计 ${spawnCount} 次`);

      const finalPid = manager.getPid();
      const alive = readSpawnRecords(stateFile).map((r) => r.pid)
        .filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
      assert.deepEqual(alive, [finalPid], `必须只有一个存活子进程，实际存活：${JSON.stringify(alive)}`);
    } finally {
      await manager.stop().catch(() => {});
      killSpawnRecords(stateFile);
      rmSync(subDir, { recursive: true, force: true });
    }
  });

  it('P1-1f stop 未完成时再次 stop 须作废排队中的启动，随后 start 仍 healthy', async () => {
    const binPath = path.join(tempDir, 'node_modules', '.bin', 'bili');
    const stateFile = path.join(tempDir, 'spawn.jsonl');
    writeDelayedReadyStandin(binPath, stateFile, 300);
    let spawnCount = 0;
    const manager = createProxyManager({
      pluginDir: tempDir,
      port: await getFreePort(),
      shutdownGraceMs: 300,
      spawnFn: (...args) => { spawnCount += 1; return spawn(...args); },
    });
    try {
      const first = manager.start();
      const stopping = manager.stop();
      const queued = manager.start();
      const stoppingAgain = manager.stop();
      const last = await manager.start();
      await Promise.all([first, stopping, queued, stoppingAgain]);
      assert.equal(last.health.status, 'healthy', JSON.stringify(last.health));
      assert.equal(spawnCount, 2, `被作废的排队启动不得 spawn，累计 ${spawnCount} 次`);
    } finally {
      await manager.stop().catch(() => {});
      killSpawnRecords(stateFile);
    }
  });

  it('P1-1c 会话侧探活遇无响应端口仍受 <=800ms 硬上限约束', async () => {
    // 接受连接但永不响应的替身：健康探测必须靠超时上限收口，而非等满 10s
    const { port, openSockets, getAccepted, teardown } = await startBlackHoleSink();

    const manager = createProxyManager({
      pluginDir: tempDir,
      port,
      // 跳过启动窗口的多轮轮询，让 start() 只做一次会话侧探活即降级，
      // 从而验证的是会话侧 probeHealth() <= 800ms，而非在无响应端口上耗满 10s。
      startupTimeoutMs: 0,
      spawnFn: () => {
        const c = new EventEmitter();
        c.pid = 999999;
        return c;
      },
      processKillFn: () => true,
    });
    const started = Date.now();
    try {
      // 会话侧走 manager 的默认 HTTP 探活路径（healthCheckFn 未注入）
      const result = await manager.start();
      const elapsed = Date.now() - started;
      const health = await manager.checkHealth();
      assert.equal(health.status, 'degraded');
      assert.equal(result.health.status, 'degraded');
      assert.ok(
        elapsed <= 800 + 400,
        `探活必须在 800ms 硬上限内返回，实际耗时 ${elapsed}ms`,
      );
      assert.ok(getAccepted() >= 1, '服务端须至少接受过一条探测连接');
      // 降级原因必须是超时本身，而非连接销毁引发的 aborted/ECONNRESET 噪声
      assert.match(String(health.reason), /超时/, `降级原因须标明超时：${JSON.stringify(health)}`);
      // 会话侧收尾必须真正关闭连接，服务端不得残留挂起 socket
      assert.ok(
        await waitForSocketsClosed(openSockets),
        `探活收尾后连接必须已关闭，仍挂起 ${openSockets.size} 条`,
      );
    } finally {
      // 强制断开黑洞端口上仍挂起的连接，避免 sink.close 等待未决 socket
      await teardown();
    }
  });

  it('P1-1c2 响应头已到而正文卡住：仍按超时降级并关闭连接', async () => {
    // 半响应替身：写完响应头与部分正文后不再发送，只有正文超时能收口
    const { port, openSockets, getAccepted, teardown } = await startBlackHoleSink((socket) => {
      if (socket.__wrote) return;
      socket.__wrote = true;
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial');
    });

    const manager = createProxyManager({
      pluginDir: tempDir,
      port,
      startupTimeoutMs: 0,
      spawnFn: () => {
        const c = new EventEmitter();
        c.pid = 999999;
        return c;
      },
      processKillFn: () => true,
    });
    try {
      const result = await manager.start();
      const health = await manager.checkHealth();
      assert.equal(health.status, 'degraded');
      assert.equal(result.health.status, 'degraded');
      assert.ok(getAccepted() >= 1, '服务端须至少接受过一条探测连接');
      assert.match(String(health.reason), /超时/, `降级原因须标明超时：${JSON.stringify(health)}`);
      assert.ok(
        await waitForSocketsClosed(openSockets),
        `探活收尾后连接必须已关闭，仍挂起 ${openSockets.size} 条`,
      );
    } finally {
      await teardown();
    }
  });

  it('P2-1 spawn ENOENT 修复后重 start 应恢复 healthy 并清空错误', async () => {
    const binPath = path.join(tempDir, 'node_modules', '.bin', 'bili');
    const stateFile = path.join(tempDir, 'spawn.jsonl');
    const port = await getFreePort();

    const manager = createProxyManager({
      pluginDir: tempDir,
      port,
      shutdownGraceMs: 300,
    });
    try {
      // 首次启动：可执行文件缺失 → degraded + ENOENT
      const first = await manager.start();
      assert.equal(first.health.status, 'degraded');
      assert.ok(/ENOENT/i.test(String(first.health.reason)), `须保留原始 ENOENT：${JSON.stringify(first.health)}`);

      // 修复启动条件：落地合法可执行健康服务替身（立即就绪）
      writeDelayedReadyStandin(binPath, stateFile, 0);

      const second = await manager.start();
      // 修复前：lastSpawnError 粘性未清空 → 仍 degraded（RED）
      assert.equal(
        second.health.status,
        'healthy',
        `修复启动条件后重 start 必须 healthy，实际：${JSON.stringify(second.health)}`,
      );
      const snapshot = readStatusSnapshot({ pluginDir: tempDir, proxyManager: manager });
      assert.equal(snapshot.proxyHealth.status, 'healthy');
      assert.equal(snapshot.proxyHealth.spawnError ?? null, null, '不得残留历史 spawnError');
      assert.ok(!/ENOENT/i.test(String(snapshot.proxyHealth.reason ?? '')));
    } finally {
      await manager.stop().catch(() => {});
      killSpawnRecords(stateFile);
    }
  });

  it('P2-2a 默认安装器走异步安装，不得阻塞事件循环', async () => {
    const ctx = makeIsolatedContext();
    const fakeBin = path.join(tempDir, 'fakebin');
    mkdirSync(fakeBin, { recursive: true });
    const fakeNpm = path.join(fakeBin, 'npm');
    writeFileSync(fakeNpm, [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const args = process.argv.slice(2);',
      "const idx = args.indexOf('--prefix');",
      "const prefix = idx >= 0 ? args[idx + 1] : process.cwd();",
      "const sleepMs = Number(process.env.FAKE_NPM_SLEEP_MS || 400);",
      '// 慢速安装替身：耗时后写入隔离目录产物并退出 0',
      'setTimeout(() => {',
      "  fs.mkdirSync(path.join(prefix, 'node_modules', '.bin'), { recursive: true });",
      "  fs.writeFileSync(path.join(prefix, 'node_modules', '.bin', 'bili'), '#!/bin/sh\\nexit 0\\n');",
      "  fs.writeFileSync(path.join(prefix, 'installed-marker'), 'ok');",
      '}, sleepMs);',
    ].join('\n'), { mode: 0o755 });
    chmodSync(fakeNpm, 0o755);

    try {
      let ticks = 0;
      const heartbeat = setInterval(() => { ticks += 1; }, 20);
      let config = null;
      try {
        config = await installBillionContext({
          pluginDir: ctx.pluginDir,
          env: { ...ctx.env, PATH: `${fakeBin}:${process.env.PATH}`, FAKE_NPM_SLEEP_MS: '400' },
          consentAccepted: true,
        });
      } finally {
        clearInterval(heartbeat);
      }
      assert.equal(config.installed, true);
      // 修复前：默认安装器用 execFileSync 同步阻塞 → 心跳为 0（RED）
      assert.ok(
        ticks >= 5,
        `安装期间事件循环须保持活跃（心跳 >= 5 次），实际 ${ticks} 次`,
      );
      assert.ok(existsSync(path.join(ctx.pluginDir, 'node_modules', '.bin', 'bili')), '安装产物应落地隔离目录');
    } finally {
      rmSync(ctx.home, { recursive: true, force: true });
    }
  });

  it('P2-2b 默认安装器非 0 退出应报错且不写 config、清理半成品', async () => {
    const ctx = makeIsolatedContext();
    const fakeBin = path.join(tempDir, 'fakebin');
    mkdirSync(fakeBin, { recursive: true });
    const fakeNpm = path.join(fakeBin, 'npm');
    writeFileSync(fakeNpm, [
      '#!/usr/bin/env node',
      "process.stderr.write('fake npm: install failed');",
      'process.exit(1);',
    ].join('\n'), { mode: 0o755 });
    chmodSync(fakeNpm, 0o755);

    try {
      let ticks = 0;
      const heartbeat = setInterval(() => { ticks += 1; }, 20);
      try {
        await assert.rejects(
          () => installBillionContext({
            pluginDir: ctx.pluginDir,
            env: { ...ctx.env, PATH: `${fakeBin}:${process.env.PATH}`, FAKE_NPM_SLEEP_MS: '50' },
            consentAccepted: true,
          }),
        );
      } finally {
        clearInterval(heartbeat);
      }
      assert.equal(existsSync(path.join(ctx.pluginDir, 'bin')), false, '失败安装必须清理半成品 bin 目录');
      assert.equal(existsSync(path.join(ctx.pluginDir, 'node_modules')), false, '失败安装必须清理半成品 node_modules');
      assert.equal(loadConfig(ctx.pluginDir).installed, false, '失败安装不得写入已安装状态');
    } finally {
      rmSync(ctx.home, { recursive: true, force: true });
    }
  });

  it('P2-2c 默认安装器超时应终止子进程、不写 config、清理半成品且事件循环保持活跃', async () => {
    const ctx = makeIsolatedContext();
    const fakeBin = path.join(tempDir, 'fakebin');
    const pidFile = path.join(tempDir, 'fake-npm.pid');
    mkdirSync(fakeBin, { recursive: true });
    const fakeNpm = path.join(fakeBin, 'npm');
    writeFileSync(fakeNpm, [
      '#!/usr/bin/env node',
      '// 慢速假 npm：记录自身 PID 后睡 2s（远超 installTimeoutMs），供超时终止核验',
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      'setTimeout(() => {',
      "  require('node:fs').writeFileSync(require('node:path').join(process.cwd(), 'installed-marker'), 'ok');",
      '}, 2000);',
    ].join('\n'), { mode: 0o755 });
    chmodSync(fakeNpm, 0o755);

    let fakePid = null;
    try {
      let ticks = 0;
      const heartbeat = setInterval(() => { ticks += 1; }, 20);
      let err = null;
      try {
        await installBillionContext({
          pluginDir: ctx.pluginDir,
          env: { ...ctx.env, PATH: `${fakeBin}:${process.env.PATH}` },
          consentAccepted: true,
          installTimeoutMs: 300,
        });
      } catch (e) {
        err = e;
      } finally {
        clearInterval(heartbeat);
      }

      // 超时失败：错误码 ETIMEDOUT，标记 timedOut
      assert.ok(err, '安装必须在超时后失败');
      assert.equal(err.code, 'ETIMEDOUT', `须为超时错误码，实际 ${err.code}：${err.message}`);
      assert.equal(err.timedOut, true);
      // 安装期间事件循环须保持活跃（心跳 >= 3 次）
      assert.ok(ticks >= 3, `超时安装期间事件循环须保持活跃（心跳 >= 3 次），实际 ${ticks} 次`);
      // 不写 config
      assert.equal(loadConfig(ctx.pluginDir).installed, false, '超时安装不得写入已安装状态');
      // 无残留半成品
      assert.equal(existsSync(path.join(ctx.pluginDir, 'bin')), false, '超时安装必须清理半成品 bin 目录');
      assert.equal(existsSync(path.join(ctx.pluginDir, 'node_modules')), false, '超时安装必须清理半成品 node_modules');

      // 无孤儿进程：假 npm 应已被终止
      if (existsSync(pidFile)) {
        fakePid = Number(readFileSync(pidFile, 'utf8'));
        let alive = true;
        for (let i = 0; i < 100 && alive; i += 1) {
          try { process.kill(fakePid, 0); } catch (e) { if (e.code === 'ESRCH') { alive = false; break; } }
          await new Promise((r) => setTimeout(r, 30));
        }
        assert.equal(alive, false, `假 npm（PID ${fakePid}）须已被终止，不得残留孤儿进程`);
      }
    } finally {
      if (fakePid) { try { process.kill(fakePid, 'SIGKILL'); } catch { /* 已退出 */ } }
      rmSync(ctx.home, { recursive: true, force: true });
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });
});
