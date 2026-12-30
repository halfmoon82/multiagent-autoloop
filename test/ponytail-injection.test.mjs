// Ponytail 最小必要内生嵌入契约测试：
// 锁定 3 段纯提示词模块、4 个注入面、console-acp 防双注、乔哈里末行与 DAG 回执格式兼容。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  PONYTAIL_DEV_PROMPT,
  PONYTAIL_DESIGN_PROMPT,
  PONYTAIL_REVIEW_PROMPT,
  CONTEXT_ECONOMY_PROMPT,
} from '../src/ponytail-guide.mjs';
import {
  SchedulingSessionManager,
  BRANCH_DISCIPLINE_PROMPT,
  buildDesignPrompt,
  shouldInjectPonytail,
} from '../src/scheduling-session.mjs';
import { renderAgentsMd } from '../src/agents-md-template.mjs';
import { detectStall, replyBody } from '../src/closeout-stall.mjs';
import { mkNode, setup } from './dag-fakes.mjs';
import { fixtureProject } from './session-project-fixture.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const line = value => `${JSON.stringify(value)}\n`;
function fakeAdapter() {
  const requests = [];
  const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough();
  let buffer = '';
  const process = { stdin, stdout, stderr, pid: 4545, kill() { stdout.end(); } };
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
const newManager = (t, options) => {
  const fake = fakeAdapter();
  const codexHomeDir = mkdtempSync(path.join(tmpdir(), 'ponytail-codex-home-'));
  t.after(() => rmSync(codexHomeDir, { recursive: true, force: true }));
  const manager = new SchedulingSessionManager({ cwd: '/workspace/demo', adapterPath: '/fixed/acp.js', codexHomeDir, spawnFn: () => fake.process, ...options });
  manager.__fake = fake;
  return manager;
};
const startWith = async (manager, options) => {
  const started = await manager.start({ ...options, project: fixtureProject(options.project) });
  await waitFor(() => manager.__fake.requests.some(request => request.method === 'session/prompt'));
  const prompt = manager.__fake.requests.find(request => request.method === 'session/prompt');
  return { started, parts: prompt.params.prompt };
};

test('纯提示词模块：各段中文契约覆盖核心条款且保持精炼', () => {
  // DEV
  for (const clause of ['调用方', '标准库', '新依赖', '抽象', 'shortcut:', '安全', '防丢数据', 'agent-autoloop', 'johari:v1']) {
    assert.ok(PONYTAIL_DEV_PROMPT.includes(clause), `PONYTAIL_DEV_PROMPT 缺少条款：${clause}`);
  }
  assert.match(PONYTAIL_DEV_PROMPT, /非平凡.*测试|测试.*非平凡/);
  assert.match(PONYTAIL_DEV_PROMPT, /不写 \/tmp/, '开发纪律要求后台 worker 的临时文件写工作区内，避免权限门整轮拒绝');
  assert.match(PONYTAIL_DEV_PROMPT, /之前/);

  // DESIGN（3–4 行防膨胀）
  const designLines = PONYTAIL_DESIGN_PROMPT.trim().split('\n');
  assert.ok(designLines.length >= 3 && designLines.length <= 5, `PONYTAIL_DESIGN_PROMPT 应精炼在 3–5 行，实际 ${designLines.length} 行`);
  for (const clause of ['最小完备', 'DAG', '复用', '新依赖']) {
    assert.ok(PONYTAIL_DESIGN_PROMPT.includes(clause), `PONYTAIL_DESIGN_PROMPT 缺少条款：${clause}`);
  }

  // REVIEW
  for (const clause of ['调用方', '具体', 'P2', 'P3', '已知后续', 'shortcut:']) {
    assert.ok(PONYTAIL_REVIEW_PROMPT.includes(clause), `PONYTAIL_REVIEW_PROMPT 缺少条款：${clause}`);
  }
  assert.match(PONYTAIL_REVIEW_PROMPT, /不拦合并|永不拦合并|不阻断合并/);
  assert.match(PONYTAIL_REVIEW_PROMPT, /未越过|未超/);

  // CONTEXT_ECONOMY（跨平台通用，不强制宿主特定命令，不削减必要验证）
  assert.ok(CONTEXT_ECONOMY_PROMPT.trim().split('\n').length <= 6, '上下文纪律保持精简');
  for (const clause of ['局部补丁', '阻塞等待', '并行查完', '必要验证照跑', '.tmp/', '上下文膨胀']) {
    assert.ok(CONTEXT_ECONOMY_PROMPT.includes(clause), `CONTEXT_ECONOMY_PROMPT 缺少条款：${clause}`);
  }
  assert.ok(CONTEXT_ECONOMY_PROMPT.includes('如 `/compact`'), '命令只作示例，须带如字避免对不支持平台硬指定');
  assert.match(CONTEXT_ECONOMY_PROMPT, /缓存重建/);
  assert.match(CONTEXT_ECONOMY_PROMPT, /上下文压力/);
  assert.match(CONTEXT_ECONOMY_PROMPT, /目标.*授权.*未完成/);
  assert.doesNotMatch(CONTEXT_ECONOMY_PROMPT, /阶段完成且后续仍有多轮时，/);
});

test('会话注入矩阵：normal->dev、design->design、scheduling/worker/repair 零注入', () => {
  assert.equal(shouldInjectPonytail({ kind: 'normal' }), 'dev');
  assert.equal(shouldInjectPonytail({ kind: 'design' }), 'design');
  assert.equal(shouldInjectPonytail({ kind: 'scheduling' }), null);
  assert.equal(shouldInjectPonytail({ kind: 'unknown' }), null);
  for (const kind of ['normal', 'design', 'scheduling']) {
    assert.equal(shouldInjectPonytail({ kind, workerLaunch: { use: 'acp' } }), null, `${kind} workerLaunch 不得注入`);
    assert.equal(shouldInjectPonytail({ kind, workerReceiptRepair: true }), null, `${kind} workerReceiptRepair 不得注入`);
  }
});

test('normal 会话首轮注入 DEV_PROMPT（用户输入逐字、分支纪律在首、乔哈里仍在末）', async (t) => {
  const manager = newManager(t);
  const { parts } = await startWith(manager, { kind: 'normal', project: '/workspace/demo', prompt: '修一下分页边界' });
  assert.equal(parts[0].text, '修一下分页边界');
  const extras = parts.slice(1).map(p => p.text);
  assert.equal(extras[0], BRANCH_DISCIPLINE_PROMPT, '分支纪律仍是第一块启动上下文');
  const ponyIdx = extras.findIndex(t => t.includes(PONYTAIL_DEV_PROMPT));
  const econIdx = extras.indexOf(CONTEXT_ECONOMY_PROMPT);
  assert.ok(econIdx > 0, 'normal 会话必须注入 CONTEXT_ECONOMY_PROMPT');
  const johariIdx = extras.findIndex(t => t.includes('aligning-with-johari-windows'));
  assert.ok(johariIdx > econIdx, '乔哈里块应保持在启动上下文末尾');
  assert.ok(ponyIdx > 0, 'normal 会话必须注入 PONYTAIL_DEV_PROMPT');
  assert.match(extras[ponyIdx], /自行拆批/);
  assert.match(extras[ponyIdx], /无法完成.*如实/);
  assert.doesNotMatch(extras[ponyIdx], /报 failed|由调度侧升档/);
  assert.ok(johariIdx > ponyIdx, '乔哈里块应保持在启动上下文末尾');
  assert.ok(!extras.join('\n').includes(PONYTAIL_REVIEW_PROMPT), 'normal 不得注入 REVIEW_PROMPT');
  assert.ok(!extras.join('\n').includes(PONYTAIL_DESIGN_PROMPT), 'normal 不得注入 DESIGN_PROMPT');
});

test('design 会话注入 DESIGN_PROMPT，scheduling 会话零注入', async (t) => {
  assert.ok(buildDesignPrompt({ project: 'demo' }).includes(PONYTAIL_DESIGN_PROMPT));

  const designManager = newManager(t);
  const design = await startWith(designManager, { kind: 'design', project: '/workspace/demo', prompt: '设计导出功能并拆 DAG' });
  const designAll = design.parts.map(p => p.text).join('\n');
  assert.ok(designAll.includes(PONYTAIL_DESIGN_PROMPT));
  assert.ok(designAll.includes(CONTEXT_ECONOMY_PROMPT), 'design 会话必须注入 CONTEXT_ECONOMY_PROMPT');
  assert.ok(!designAll.includes(PONYTAIL_DEV_PROMPT));
  assert.ok(!designAll.includes(PONYTAIL_REVIEW_PROMPT));
  assert.match(design.parts[0].text, /aligning-with-johari-windows/, '乔哈里注入不得回退');

  const schedManager = newManager(t, { hubScheduling: false });
  const sched = await startWith(schedManager, { kind: 'scheduling', project: '/workspace/demo', prompt: '调度巡检' });
  const schedAll = sched.parts.map(p => p.text).join('\n');
  assert.ok(!schedAll.includes(PONYTAIL_DEV_PROMPT), 'scheduling 不得注入 DEV_PROMPT');
  assert.ok(!schedAll.includes(PONYTAIL_DESIGN_PROMPT), 'scheduling 不得注入 DESIGN_PROMPT');
  assert.ok(!schedAll.includes(PONYTAIL_REVIEW_PROMPT), 'scheduling 不得注入 REVIEW_PROMPT');
});

test('console-acp 防双注：workerLaunch 与 workerReceiptRepair 零注入', async (t) => {
  // 模拟 DAG 控制器派发的 dev prompt 已经带了一份 PONYTAIL_DEV_PROMPT，经 console-acp 启动 worker 后全量 prompt 只出现 1 次。
  const dagDispatchedPrompt = `DAG 节点 n1（dev）\n${PONYTAIL_DEV_PROMPT}\n回执模板`;
  const workerManager = newManager(t);
  const worker = await startWith(workerManager, {
    kind: 'normal', project: '/workspace/demo', prompt: dagDispatchedPrompt, workerLaunch: { use: 'codex' },
  });
  const workerAll = worker.parts.map(p => p.text).join('\n');
  assert.equal(workerAll.split(PONYTAIL_DEV_PROMPT).length - 1, 1, 'console-acp worker 不得双注 PONYTAIL_DEV_PROMPT');
  assert.equal(workerAll.includes(CONTEXT_ECONOMY_PROMPT), false, 'workerLaunch 走启动器/包装器注入，不在首轮 startupBlocks 重复注入');
  assert.equal(worker.parts.slice(1).some(p => p.text.includes(PONYTAIL_DEV_PROMPT)), false);

  const repairManager = newManager(t);
  const repair = await startWith(repairManager, {
    kind: 'normal', project: '/workspace/demo', prompt: '补回执', workerLaunch: { use: 'codex' }, workerReceiptRepair: true,
  });
  const repairAll = repair.parts.map(p => p.text).join('\n');
  assert.ok(!repairAll.includes(PONYTAIL_DEV_PROMPT), '回执修复会话不得注入 Ponytail');
});

test('DAG 控制器 prompt()：dev 注 DEV_PROMPT、review 注 REVIEW_PROMPT，且位于回执模板之前不干扰格式', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick();
  const devPrompt = s.hub.last('n1', 'dev').prompt;
  assert.ok(devPrompt.includes(PONYTAIL_DEV_PROMPT), 'DAG dev 必须注入 PONYTAIL_DEV_PROMPT');
  assert.match(devPrompt, /DAG worker.*failed.*调度侧/);
  assert.ok(!devPrompt.includes(PONYTAIL_REVIEW_PROMPT), 'DAG dev 不得注入 REVIEW_PROMPT');
  const devPonyIdx = devPrompt.indexOf(PONYTAIL_DEV_PROMPT);
  assert.ok(devPrompt.includes(CONTEXT_ECONOMY_PROMPT), 'DAG dev 必须注入 CONTEXT_ECONOMY_PROMPT');
  assert.ok(devPrompt.indexOf('回执（写在最后一条消息的 agent-autoloop 代码块）') > devPrompt.indexOf(CONTEXT_ECONOMY_PROMPT), 'CONTEXT_ECONOMY_PROMPT 应位于回执模板之前');
  const devReceiptIdx = devPrompt.indexOf('回执（写在最后一条消息的 agent-autoloop 代码块）');
  assert.ok(devReceiptIdx > devPonyIdx, 'DEV_PROMPT 应位于回执模板之前');
  assert.match(devPrompt, /"type":"dag\.node\.advance"/, 'dev 回执 JSON 模板不受影响');

  s.claimAll();
  s.receipt('n1', 'dev', 'done');
  await s.ctl.tick();
  const reviewPrompt = s.hub.last('n1', 'review').prompt;
  assert.ok(reviewPrompt.includes(PONYTAIL_REVIEW_PROMPT), 'DAG review 必须注入 PONYTAIL_REVIEW_PROMPT');
  assert.ok(!reviewPrompt.includes(PONYTAIL_DEV_PROMPT), 'DAG review 不得注入 DEV_PROMPT');
  assert.doesNotMatch(reviewPrompt, /DAG worker 容量边界/, 'DAG review 不得注入 dev 专属容量提示');
  const revPonyIdx = reviewPrompt.indexOf(PONYTAIL_REVIEW_PROMPT);
  const revReceiptIdx = reviewPrompt.indexOf('回执（写在最后一条消息的 agent-autoloop 代码块）');
  assert.ok(revReceiptIdx > revPonyIdx, 'REVIEW_PROMPT 应位于回执模板之前');
  const outcomes = reviewPrompt.split("\n").filter(line => line.startsWith('{"events"'))
    .map(line => JSON.parse(JSON.parse(line).events[0].detail).outcome);
  assert.deepEqual(outcomes, ["accepted", "rework"], 'review 模板经真实传输格式解码后保持 accepted/rework');
});

test('格式兼容：风险尾注置于乔哈里标记之前时，末行标记完整且不触发收口太监误催', () => {
  const reply = [
    '已修复分页边界并补了 1 个单测，npm test 全部通过。',
    '跳过/未核验：未跑浏览器回归（本次仅改后端分页逻辑）；风险：单页超过 10000 条时仍走内存切片（已留 shortcut 注释）。',
    '[沉淀检查] candidates=0',
    '<!-- johari:v1 mode=standard phase=complete gate=passed kb=checked admission=none candidates=0 -->',
  ].join('\n');
  assert.match(reply.trim().split('\n').at(-1), /^<!-- johari:v1 .+ -->$/);
  const body = replyBody(reply);
  assert.match(body, /跳过\/未核验/);
  assert.doesNotMatch(body, /johari:v1/);
  const now = Date.parse('2026-12-04T12:10:00Z');
  const stall = detectStall({
    status: 'idle',
    busy: false,
    pendingPermissions: [],
    queuedCount: 0,
    messages: [
      { role: 'user', text: '修一下分页边界', at: '2026-12-04T12:00:00Z' },
      { role: 'agent', text: reply, at: '2026-12-04T12:02:00Z' },
    ],
  }, { now });
  assert.equal(stall, null, '客观事实陈述的风险尾注不得触发太监误催');
});

test('模板与文档同步：agents-md-template §4/§5、review-severity.md 与 scheduling-contract.md 口径一致', () => {
  const tpl = renderAgentsMd({ name: 'sample-app' });
  const sec4 = tpl.slice(tpl.indexOf('## 4. AI 工作协议'), tpl.indexOf('## 5. 测试规则'));
  const sec5 = tpl.slice(tpl.indexOf('## 5. 测试规则'), tpl.indexOf('## 6. 日志与可观测'));
  assert.match(sec4, /调用方/);
  assert.match(sec4, /最小完备|标准库|新依赖/);
  assert.match(sec4, /shortcut:/);
  assert.match(sec5, /非平凡/);

  const reviewDoc = readFileSync(path.join(REPO_ROOT, 'docs', 'review-severity.md'), 'utf8');
  for (const clause of ['调用方', '具体', 'P2', 'P3', '已知后续', 'shortcut:']) {
    assert.ok(reviewDoc.includes(clause), `docs/review-severity.md 缺少：${clause}`);
  }
  assert.match(reviewDoc, /Lean|YAGNI|多余抽象/);
  assert.match(reviewDoc, /不拦|不阻断/);

  const contractDoc = readFileSync(path.join(REPO_ROOT, 'docs', 'scheduling-contract.md'), 'utf8');
  const initRule = contractDoc.slice(contractDoc.indexOf('【审阅分级·初始化原则】'), contractDoc.indexOf('【审阅分级·初始化原则】') + 900);
  assert.match(initRule, /调用方/);
  assert.match(initRule, /shortcut:/);
  assert.match(initRule, /Lean|YAGNI|精简/);
});
