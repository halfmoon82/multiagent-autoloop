import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fixtureProject } from './session-project-fixture.mjs';

const jsonLine = value => `${JSON.stringify(value)}\n`;

// 假 ACP 适配器：initialize/session/new/模式设置正常应答，但从不应答 session/cancel 与
// session/close——复刻 2026-12-06 agy acp 挂死现场（两个控制台会话永久卡在 closing，
// 子进程杀不掉）。holdPrompt 时连 session/prompt 也不应答，会话保持 running 供 interrupt 用。
function silentCloseAdapter({ holdPrompt = false } = {}) {
  const requests = [];
  const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough();
  let buffer = '';
  const process = {
    stdin, stdout, stderr, pid: 4242, killedWith: null,
    kill(signal) { this.killedWith = signal; stdout.end(); },
  };
  stdin.on('data', chunk => {
    buffer += chunk.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const request = JSON.parse(line);
      requests.push(request);
      const respond = result => stdout.write(jsonLine({ jsonrpc: '2.0', id: request.id, result }));
      if (request.method === 'initialize') respond({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { prompt: true } }, agentInfo: { name: 'silent', version: '0' } });
      else if (request.method === 'session/new') respond({ sessionId: 'silent-session' });
      else if (request.method === 'session/set_mode') respond({});
      else if (request.method === 'session/set_config_option') respond({ configOptions: [{ id: request.params.configId, currentValue: request.params.value }] });
      else if (request.method === 'session/prompt' && !holdPrompt) respond({ stopReason: 'end_turn' });
      // session/cancel 与 session/close：故意永不应答
    }
  });
  return { process, requests };
}

async function waitFor(predicate, timeout = 500) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待假 ACP 适配器响应超时');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

// 有界等待：ms 内 settle 返回 { done: true }，否则返回 { done: false }——RED 阶段靠它
// 把「永久挂起」变成可断言的失败，而不是让整个测试进程卡死。
const bounded = (promise, ms) => Promise.race([
  promise.then(value => ({ done: true, value }), error => ({ done: true, error })),
  new Promise(resolve => setTimeout(() => resolve({ done: false }), ms)),
]);

test('close 在对端不应答 session/cancel 与 session/close 时仍有界完成、杀掉子进程并移出会话表', async () => {
  const fake = silentCloseAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false,
    cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '读取状态', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.requests.some(request => request.method === 'session/prompt'));
  await waitFor(() => manager.list()[0]?.status !== 'running');

  const outcome = await bounded(manager.close(started.id), 4000);
  assert.ok(outcome.done, 'close() 必须在对端静默时有界完成，不得永久卡在 closing');
  assert.equal(outcome.error, undefined, `close() 不应抛错：${outcome.error?.message}`);
  assert.equal(fake.process.killedWith, 'SIGTERM', '超时后仍必须杀掉 ACP 子进程');
  assert.deepEqual(manager.list(), [], '关闭后会话必须移出活跃表');
});

test('interrupt 在对端不应答 session/cancel 时仍有界返回，不把 HTTP 请求挂死', async () => {
  const fake = silentCloseAdapter({ holdPrompt: true });
  const manager = new SchedulingSessionManager({ hubScheduling: false,
    cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '跑一轮', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.requests.some(request => request.method === 'session/prompt'));
  assert.equal(manager.list()[0]?.status, 'running', 'prompt 未应答时会话保持 running');

  const outcome = await bounded(manager.send(started.id, '', { interrupt: true }), 3000);
  assert.ok(outcome.done, 'interrupt 必须在对端静默时有界返回');
  assert.equal(outcome.error, undefined, `interrupt 不应抛错：${outcome.error?.message}`);

  const cleanup = await bounded(manager.close(started.id), 4000);
  assert.ok(cleanup.done, '收尾 close 也必须有界完成');
});
