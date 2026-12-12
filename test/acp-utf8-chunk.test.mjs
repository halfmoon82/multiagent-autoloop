// #926：ACP 流式输出与 worker 管道在多字节 UTF-8 汉字跨 chunk 拆分时不得产生 U+FFFD。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import * as hubAcpWorker from '../src/hub-acp-worker.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';

const line = value => `${JSON.stringify(value)}\n`;

// 把 UTF-8 Buffer 在目标多字节字符的内部字节边界拆成多块写入，复现 chunk 切字场景。
function writeSplitAtChars(stream, payload, splitChars = ['身', '应', '🚀']) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const cuts = new Set();
  for (const ch of splitChars) {
    const needle = Buffer.from(ch, 'utf8');
    let from = 0;
    while (from < buf.length) {
      const idx = buf.indexOf(needle, from);
      if (idx < 0) break;
      // 1+2（或 1+1+...）字节拆分，覆盖最易触发 U+FFFD 的首字节与续字节切分点。
      for (let offset = 1; offset < needle.length; offset += 1) cuts.add(idx + offset);
      from = idx + needle.length;
    }
  }
  const points = [...cuts].sort((a, b) => a - b);
  let pos = 0;
  for (const cut of points) {
    if (cut > pos) stream.write(buf.subarray(pos, cut));
    pos = cut;
  }
  if (pos < buf.length) stream.write(buf.subarray(pos));
}

function splitChunkAcpAdapter({ replyText, stderrText = '', failPrompt = false } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = {
    stdin, stdout, stderr, pid: 4321, exitCode: null, signalCode: null,
    kill() {
      child.exitCode = child.exitCode ?? 0;
      stderr.end();
      stdout.end();
    },
  };
  let buf = '';
  stdin.on('data', chunk => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!raw.trim()) continue;
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        stdout.write(line({ jsonrpc: '2.0', id: msg.id, result: { agentInfo: { name: 'chunk-acp' }, agentCapabilities: {} } }));
      } else if (msg.method === 'session/new') {
        stdout.write(line({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'utf8-session' } }));
      } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
        const result = msg.method === 'session/set_config_option'
          ? { configOptions: [{ id: msg.params.configId, currentValue: msg.params.value }] }
          : {};
        stdout.write(line({ jsonrpc: '2.0', id: msg.id, result }));
      } else if (msg.method === 'session/prompt') {
        if (stderrText) writeSplitAtChars(stderr, stderrText);
        if (failPrompt) {
          child.exitCode = 1;
          stderr.end();
          stdout.end();
          return;
        }
        const updateLine = line({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'utf8-session',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } },
          },
        });
        writeSplitAtChars(stdout, updateLine);
        stdout.write(line({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
      } else if (msg.method === 'session/close') {
        stdout.write(line({ jsonrpc: '2.0', id: msg.id, result: {} }));
      }
    }
  });
  return { child };
}

function makeTempProject(t, prefix) {
  mkdirSync(path.resolve('test-results'), { recursive: true });
  const dir = mkdtempSync(path.resolve(`test-results/${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', dir], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('SchedulingSessionManager：ACP stdout 多字节汉字跨 chunk 拆分输出零 U+FFFD', async t => {
  const project = makeTempProject(t, 'utf8-stdout');
  const replyText = '计划本身已完成，接口响应正常 🚀 验证通过';
  const fake = splitChunkAcpAdapter({ replyText });
  const manager = new SchedulingSessionManager({
    cwd: project,
    hubScheduling: false,
    spawnFn: () => fake.child,
  });
  t.after(() => manager.dispose());

  const started = await manager.start({
    kind: 'normal',
    project,
    prompt: '测试中文流式',
    workerLaunch: { use: 'acp', command: [process.execPath] },
  });
  await waitFor(() => manager.list().find(item => item.id === started.id)?.status === 'idle');
  const agentMsg = manager.list().find(item => item.id === started.id)?.messages.find(item => item.role === 'agent')?.text || '';
  assert.equal(agentMsg, replyText);
  assert.equal(agentMsg.includes('\uFFFD'), false);
});

test('SchedulingSessionManager：adapter stderr 多字节汉字跨 chunk 拆分不产生 U+FFFD', async t => {
  const project = makeTempProject(t, 'utf8-stderr');
  const stderrText = '401 unauthorized：计划本身登录已过期，接口响应拒绝访问\n';
  const fake = splitChunkAcpAdapter({ stderrText, failPrompt: true });
  let captured = '';
  const origError = console.error;
  console.error = (...args) => { captured += args.map(String).join(' ') + '\n'; };
  t.after(() => { console.error = origError; });

  const manager = new SchedulingSessionManager({
    cwd: project,
    hubScheduling: false,
    spawnFn: () => fake.child,
  });
  t.after(() => manager.dispose());

  const started = await manager.start({
    kind: 'normal',
    project,
    prompt: '触发 stderr',
    workerLaunch: { use: 'acp', command: [process.execPath] },
  });
  await waitFor(() => manager.list().find(item => item.id === started.id)?.status === 'error');
  assert.match(captured, /计划本身登录已过期，接口响应拒绝访问/);
  assert.equal(captured.includes('\uFFFD'), false, `stderr 出现乱码：${captured}`);
});

test('hub-acp-worker：默认 stdout NDJSON 全程纯 ASCII，下游按任意字节块逐块 toString 仍零 U+FFFD 且不遮盖上游已有 U+FFFD', async t => {
  mkdirSync(path.resolve('test-results'), { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/utf8-hub-worker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', root], { cwd: root, stdio: 'ignore' });
  const command = ['hub-session', 'fixture'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    agents: {
      fixture: { use: 'acp', access: 'edit', worker: 'w', command: [process.execPath] },
      controlled: { use: 'hub-acp', access: 'edit', worker: 'w', command },
    },
    rules: [],
  }));

  const chineseReply = '计划本身与接口响应完全一致 🚀 汉字流式测试';
  const fake = fakeAcp({
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chineseReply } }],
  });
  const manager = new SchedulingSessionManager({ cwd: root, hubScheduling: false, spawnFn: () => fake.child });
  t.after(() => manager.dispose());

  const lines = [];
  const origLog = console.log;
  console.log = lineText => { lines.push(String(lineText)); };
  t.after(() => { console.log = origLog; });

  await hubAcpWorker.runBackgroundWorker({ access: 'edit', command, cwd: root, prompt: 'fixture' }, {
    config: { root, rulesFile, projectRoots: [root] },
    manager,
    pollMs: 1,
  });

  const wire = `${lines.join('\n')}\n`;
  assert.match(wire, /^[\x00-\x7f]*$/, 'stdout NDJSON 必须全程纯 ASCII，避免下游按字节块切坏多字节 UTF-8');

  // 模拟外部进程按 1 字节一块读取 stdout 并逐块 Buffer.toString('utf8') 拼接。
  const rawBytes = Buffer.from(wire, 'utf8');
  let reassembled = '';
  for (let i = 0; i < rawBytes.length; i += 1) {
    reassembled += rawBytes.subarray(i, i + 1).toString('utf8');
  }
  assert.equal(reassembled.includes('\uFFFD'), false);
  const parsed = reassembled.trim().split('\n').map(item => JSON.parse(item));
  const result = parsed.find(item => item.type === 'result');
  assert.equal(result.result, chineseReply);
  assert.equal(result.text, chineseReply);

  // 契约红线：禁止遮盖上游本身已经含有的 U+FFFD。
  assert.equal(typeof hubAcpWorker.stringifyAsciiJson, 'function');
  const preserved = JSON.parse(hubAcpWorker.stringifyAsciiJson({ text: '上游真实乱码：\uFFFD' }));
  assert.equal(preserved.text, '上游真实乱码：\uFFFD');
});

test('ACP ndJsonStream（Readable.toWeb）：多字节汉字跨 chunk 拆分零 U+FFFD', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const stream = ndJsonStream(Writable.toWeb(output), Readable.toWeb(input));
  const expected = '计划本身与接口响应 🚀';
  writeSplitAtChars(input, line({ jsonrpc: '2.0', method: 'session/update', params: { text: expected } }));
  input.end();
  const reader = stream.readable.getReader();
  const { value } = await reader.read();
  assert.equal(value.params.text, expected);
  assert.equal(value.params.text.includes('\uFFFD'), false);
});
