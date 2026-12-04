// 乔哈里内生（n3）：三类人类交互会话启动即注入乔哈里技能；派发 worker / 回执修复会话零注入。
// 注入只是启动提示词的一段文本，不改对齐门语义、不新增硬门禁；失败降级为现状并告警。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureProject } from './session-project-fixture.mjs';
import { PassThrough } from 'node:stream';
import {
  SchedulingSessionManager,
  buildJohariStartupPrompt,
  shouldInjectJohari,
} from '../src/scheduling-session.mjs';

const line = value => `${JSON.stringify(value)}\n`;
function fakeAdapter() {
  const requests = [];
  const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough();
  let buffer = '';
  const process = { stdin, stdout, stderr, pid: 4343, kill() { stdout.end(); } };
  const respond = (request, result) => stdout.write(line({ jsonrpc: '2.0', id: request.id, result }));
  stdin.on('data', chunk => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const raw = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (!raw.trim()) continue;
      const request = JSON.parse(raw); requests.push(request);
      if (!request.method) continue;
      if (request.method === 'initialize') respond(request, { agentInfo: { name: 'fake-codex' }, agentCapabilities: {} });
      else if (request.method === 'session/new') respond(request, { sessionId: 'fake-session' });
      else if (request.method === 'session/set_mode') respond(request, {});
      else if (request.method === 'session/set_config_option') {
        respond(request, { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] });
      } else if (request.method === 'session/prompt') {
        setTimeout(() => {
          stdout.write(line({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } } } }));
          respond(request, { stopReason: 'end_turn' });
        }, 0);
      } else if (request.method === 'session/close' || request.method === 'session/cancel') respond(request, {});
    }
  });
  return { process, requests };
}
const waitFor = async predicate => {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error('等待 ACP 请求超时');
};
const startWith = async (manager, options) => {
  const started = await manager.start(options);
  await waitFor(() => manager.__fake.requests.some(request => request.method === 'session/prompt'));
  const prompt = manager.__fake.requests.find(request => request.method === 'session/prompt');
  return { started, parts: prompt.params.prompt };
};
const newManager = options => {
  const fake = fakeAdapter();
  const manager = new SchedulingSessionManager({ cwd: fixtureProject('/workspace/demo'), adapterPath: '/fixed/acp.js', spawnFn: () => fake.process, ...options });
  manager.__fake = fake;
  return manager;
};

test('注入矩阵：normal/scheduling/design 注入，worker 与回执修复不注入', () => {
  for (const kind of ['normal', 'scheduling', 'design']) {
    assert.equal(shouldInjectJohari({ kind }), true, `${kind} 会话必须注入乔哈里`);
    assert.equal(shouldInjectJohari({ kind, workerLaunch: { use: 'codex' } }), false, `${kind} 派发 worker 不得注入`);
    assert.equal(shouldInjectJohari({ kind, workerReceiptRepair: true }), false, `${kind} 回执修复会话不得注入`);
  }
  assert.equal(shouldInjectJohari({ kind: 'unknown' }), false, '未知类型按不注入处理');
});

test('启动注入文本含技能名、对齐门与 v1 标记，且声明子会话不适用', () => {
  const text = buildJohariStartupPrompt();
  assert.match(text, /aligning-with-johari-windows/);
  assert.match(text, /\[对齐门\]/);
  assert.match(text, /<!-- johari:v1 mode=/);
  assert.match(text, /子会话|worker/);
  assert.match(text, /不新增硬门禁|不改变对齐门|不新增任何硬门禁/);
});

test('normal 会话首轮带乔哈里，用户输入保持逐字，分支纪律照旧', async () => {
  const manager = newManager();
  const { parts } = await startWith(manager, { kind: 'normal', project: fixtureProject('/workspace/demo'), prompt: '分析账单 API，不要修改文件' });
  assert.equal(parts[0].text, '分析账单 API，不要修改文件');
  const blocks = parts.slice(1).map(part => part.text).join('\n');
  assert.match(blocks, /aligning-with-johari-windows/);
  assert.match(blocks, /\[对齐门\]/);
  assert.match(blocks, /【分支纪律】/);
});

test('design 与 scheduling 会话启动上下文含乔哈里技能', async () => {
  const designManager = newManager();
  const design = await startWith(designManager, { kind: 'design', project: fixtureProject('/workspace/demo'), prompt: '设计多租户计费并拆解 DAG' });
  assert.match(design.parts[0].text, /aligning-with-johari-windows/);
  assert.match(design.parts[0].text, /PRD/, '设计会话原有 PRD 引导不得回退');

  const schedulingManager = newManager({ hubScheduling: false });
  const scheduling = await startWith(schedulingManager, { kind: 'scheduling', project: fixtureProject('/workspace/demo'), prompt: '调度诊断' });
  assert.match(scheduling.parts[0].text, /aligning-with-johari-windows/);
  assert.match(scheduling.parts[0].text, /调度会话/, '调度会话原有护栏不得回退');
});

test('worker 派发会话与回执修复会话完全不注入乔哈里', async () => {
  const workerManager = newManager();
  const worker = await startWith(workerManager, {
    kind: 'normal', project: fixtureProject('/workspace/demo'), prompt: '实现节点 johari-inject', workerLaunch: { use: 'codex' },
  });
  assert.equal(worker.parts[0].text, '实现节点 johari-inject');
  assert.doesNotMatch(worker.parts.map(part => part.text).join('\n'), /乔哈里|aligning-with-johari-windows/);

  const repairManager = newManager();
  const repair = await startWith(repairManager, {
    kind: 'normal', project: fixtureProject('/workspace/demo'), prompt: '补回执', workerLaunch: { use: 'codex' }, workerReceiptRepair: true,
  });
  assert.equal(repair.parts[0].text, '补回执');
  assert.doesNotMatch(repair.parts.map(part => part.text).join('\n'), /乔哈里|aligning-with-johari-windows/);
});

test('注入失败不阻断会话启动：降级为现状并告警', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const manager = newManager({ johariPrompt: () => { throw new Error('skill unavailable'); } });
    const { started, parts } = await startWith(manager, { kind: 'normal', project: fixtureProject('/workspace/demo'), prompt: '普通问答' });
    assert.equal(started.status, 'running');
    assert.equal(parts[0].text, '普通问答');
    assert.doesNotMatch(parts.map(part => part.text).join('\n'), /aligning-with-johari-windows/);
    assert.ok(warnings.some(item => /乔哈里注入失败/.test(item)), '降级必须留告警');
  } finally {
    console.warn = originalWarn;
  }
});
