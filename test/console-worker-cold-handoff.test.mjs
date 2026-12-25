import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ConsoleWorkerRequests, evaluateColdHandoff, handoffCacheWindowMs } from '../src/console-acp-worker.mjs';

const MIN = 60_000;
const BASE_NOW = Date.parse('2026-12-24T12:00:00.000Z');

function coldFixture(t, { model = 'claude-sonnet-5-5' } = {}) {
  mkdirSync(path.resolve('.tmp'), { recursive: true });
  const root = mkdtempSync(path.resolve('.tmp/cold-handoff-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  const command = [process.execPath, '--acp'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    agents: { buddy: { name: 'Buddy', worker: 'w', use: 'console-acp', access: 'edit', command, model } },
    rules: [{ name: '调度会话执行', cwd: project }],
  }));
  const config = { root, rulesFile, projectRoots: [project] };
  let clock = BASE_NOW;
  let seq = 0;
  const sessions = [];
  const starts = [];
  let nextFailure = null;
  const manager = {
    start: async options => {
      starts.push(options);
      if (nextFailure) { const error = nextFailure; nextFailure = null; throw error; }
      seq += 1;
      const record = {
        id: `mgr-${seq}`, sessionId: `native-${seq}`, status: 'idle', stopReason: 'end_turn',
        messages: [{ role: 'user', text: options.prompt.slice(0, 2000) }, { role: 'agent', text: options.mockReply || '完成' }],
        billingUsage: options.mockBillingUsage ?? { version: 1, provider: 'openai', rows: [{ model, usage: { input_tokens: 25_000, output_tokens: 100 } }] },
      };
      sessions.push(record);
      return { id: record.id, sessionId: record.sessionId };
    },
    list: () => sessions,
  };
  // manager.start 的 mockReply/billingUsage 走每次测试预设队列
  const replyQueue = [];
  const originalStart = manager.start;
  manager.start = async options => {
    const next = replyQueue.shift() || {};
    return originalStart({ ...options, mockReply: next.reply, mockBillingUsage: next.billingUsage });
  };

  const seedFirstRound = async ({ reply = '第一轮完成，已改 A\n```agent-autoloop\n{"events":[{"id":"ev-1"}]}\n```', contextTokens = 25_000, prompt = '初始目标：把缓存友好续跑做完' } = {}) => {
    const requests = new ConsoleWorkerRequests(manager, { now: () => clock });
    const id = randomUUID();
    replyQueue.push({ reply, billingUsage: { version: 1, provider: 'openai', rows: [{ model, usage: { input_tokens: contextTokens, output_tokens: 50 } }] } });
    await requests.start(config, { requestId: id, command, cwd: project, scheduling: true, prompt });
    const fin = requests.finish(id);
    return { id, text: fin.text, archiveFile: path.join(root, 'console-worker-continuations', `${id}.json`) };
  };
  const readArchive = id => JSON.parse(readFileSync(path.join(root, 'console-worker-continuations', `${id}.json`), 'utf8'));

  return {
    root, project, command, config, manager, starts,
    setNow: value => { clock = value; }, getNow: () => clock,
    failNextStart: error => { nextFailure = error; },
    seedFirstRound, readArchive,
    openRequests: () => new ConsoleWorkerRequests(manager, { now: () => clock }),
  };
}

async function startResume(f, resumeId, { prompt = '下一轮新事件：继续推进' } = {}) {
  const requests = f.openRequests();
  await requests.start(f.config, { requestId: randomUUID(), resume: resumeId, command: f.command, cwd: f.project, scheduling: true, prompt });
  const entry = requests.requests.get([...requests.requests.keys()][0]);
  return { requests, entry };
}

test('缓存窗口按模型家族区分：Claude/Gemini/未知 8 分钟，Kimi 25 分钟', () => {
  for (const model of ['k3.2-flash', 'k3.1-pro', 'kimi-k3.1-pro', 'Kimi-Latest', 'moonshot-v1']) {
    assert.equal(handoffCacheWindowMs({ model }), 25 * MIN, model);
  }
  for (const model of ['claude-sonnet-5-5', 'opus-4-6', 'gpt-5.2', 'gemini-3-pro', null, 'unknown-model']) {
    assert.equal(handoffCacheWindowMs({ model }), 8 * MIN, String(model));
  }
  assert.equal(handoffCacheWindowMs({ model: null, use: 'claude' }), 8 * MIN);
});

test('纯函数冷/热判定：8/25 分钟临界、contextTokens 临界、repair/非调度拒绝、mtime 回退与预算回落', () => {
  const base = {
    prior: {
      scheduling: true, completedAt: new Date(BASE_NOW).toISOString(), contextTokens: 20_000,
      originPrompt: '最初目标', reply: '上轮答复',
    },
    model: 'claude-sonnet-5-5', repair: false, nowMs: BASE_NOW + 8 * MIN,
  };
  assert.equal(evaluateColdHandoff(base).cold, false, '恰好等于 8 分钟仍算热');
  assert.equal(evaluateColdHandoff({ ...base, nowMs: BASE_NOW + 8 * MIN + 1 }).cold, true, '超过 8 分钟算冷');
  assert.equal(evaluateColdHandoff({ ...base, prior: { ...base.prior, contextTokens: 19_999 }, nowMs: BASE_NOW + 30 * MIN }).cold, false, '19999 Token 不冷启');
  assert.equal(evaluateColdHandoff({ ...base, prior: { ...base.prior, contextTokens: 20_000 }, nowMs: BASE_NOW + 8 * MIN + 1 }).cold, true);
  assert.equal(evaluateColdHandoff({ ...base, model: 'k3.2-flash', nowMs: BASE_NOW + 25 * MIN }).cold, false, 'Kimi 恰好 25 分钟仍热');
  assert.equal(evaluateColdHandoff({ ...base, model: 'k3.2-flash', nowMs: BASE_NOW + 25 * MIN + 1 }).cold, true, 'Kimi 超 25 分钟判冷');
  assert.equal(evaluateColdHandoff({ ...base, repair: true, nowMs: BASE_NOW + 60 * MIN }).cold, false, 'repair 永不冷启');
  assert.equal(evaluateColdHandoff({ ...base, prior: { ...base.prior, scheduling: false }, nowMs: BASE_NOW + 60 * MIN }).cold, false, '非调度 resume 不冷启');

  const { completedAt, ...noCompleted } = base.prior;
  const mtimeNow = BASE_NOW + 40 * MIN;
  assert.equal(evaluateColdHandoff({ ...base, prior: noCompleted, priorMtimeMs: BASE_NOW + 20 * MIN, nowMs: mtimeNow }).cold, true, '缺 completedAt 用 mtimeMs');
  assert.equal(evaluateColdHandoff({ ...base, prior: noCompleted, priorMtimeMs: mtimeNow - 60_000, nowMs: mtimeNow }).cold, false, 'mtime 在窗口内仍热');
  assert.equal(evaluateColdHandoff({ ...base, nowMs: BASE_NOW - 1 }).cold, false, '时钟回退（now <= completedAt）判热');
  assert.equal(evaluateColdHandoff({ ...base, prior: { ...base.prior, originPrompt: null }, nowMs: BASE_NOW + 60 * MIN }).cold, false, '旧链 originPrompt 缺失回落热续跑');
  assert.equal(evaluateColdHandoff({ ...base, prior: { ...base.prior, reply: '' }, nowMs: BASE_NOW + 60 * MIN }).cold, false, 'reply 缺失回落热续跑');
  assert.equal(evaluateColdHandoff({ ...base, promptSuffixLength: 70_000, nowMs: BASE_NOW + 60 * MIN }).cold, false, '超 64k 预算回落热续跑');
});

test('交接块剔除已提交回执代码块、截断超长文本并带固定防重发指令', () => {
  const reply = `结论开头\n\`\`\`agent-autoloop\n{"events":[{"id":"secret-duplicate-event"}]}\n\`\`\`\n结论结尾`;
  const res = evaluateColdHandoff({
    prior: { scheduling: true, completedAt: new Date(BASE_NOW).toISOString(), contextTokens: 30_000, originPrompt: '原始目标XYZ', reply },
    model: 'claude-sonnet-5-5', repair: false, nowMs: BASE_NOW + 10 * MIN,
  });
  assert.equal(res.cold, true);
  assert.ok(res.suffix.includes('原始目标XYZ'));
  assert.ok(!res.suffix.includes('secret-duplicate-event'), '不得把旧回执 events JSON 原样塞进新提示词');
  assert.match(res.suffix, /不得重发|请勿重发/);

  const longReply = 'H'.repeat(8000) + 'M'.repeat(8000) + 'T'.repeat(8000) + '\n```agent-autoloop\n{"unclosed":true}';
  const res2 = evaluateColdHandoff({
    prior: { scheduling: true, completedAt: new Date(BASE_NOW).toISOString(), contextTokens: 30_000, originPrompt: '目标', reply: longReply },
    model: 'claude-sonnet-5-5', repair: false, nowMs: BASE_NOW + 10 * MIN,
  });
  assert.equal(res2.cold, true);
  assert.ok(!res2.suffix.includes('"unclosed"'), '未闭合回执围栏也要剔除到文本末尾');
});

test('finish 落盘 completedAt/originPrompt/recentRounds/contextTokens，冷分支新开可写会话并跨冷重启继承目标', async t => {
  const f = coldFixture(t, { model: 'claude-sonnet-5-5' });
  const first = await f.seedFirstRound();
  const saved = f.readArchive(first.id);
  assert.equal(saved.originPrompt, '初始目标：把缓存友好续跑做完');
  assert.equal(saved.contextTokens, 25_000);
  assert.ok(Array.isArray(saved.recentRounds) && saved.recentRounds.length >= 1 && saved.recentRounds.length <= 3);
  assert.ok(saved.recentRounds.every(r => Object.keys(r).sort().join(',') === 'role,text' && r.text.length <= 2000));
  assert.ok(Number.isFinite(Date.parse(saved.completedAt)));

  f.setNow(BASE_NOW + 10 * MIN);
  const { requests: r2, entry: e2 } = await startResume(f, first.id);
  assert.equal(e2.coldHandoff, true);
  const s2 = f.starts.at(-1);
  assert.equal(s2.workerResume, null, '冷分支 workerResume 必须为 null');
  assert.equal(s2.workerReceiptRepair, false, '冷分支 workerReceiptRepair 必须为 false');
  assert.equal(s2.kind, 'normal');
  assert.ok(s2.prompt.includes('初始目标：把缓存友好续跑做完'), '交接包含原始目标');
  assert.ok(s2.prompt.includes('下一轮新事件：继续推进'), '保留本轮新输入');
  assert.ok(!s2.prompt.includes('"ev-1"'), '旧回执块不重发');
  assert.match(s2.prompt, /禁止单次或循环 sleep\/轮询干等超过 4 分钟/);

  const secondId = [...r2.requests.keys()][0];
  const second = r2.finish(secondId);
  assert.ok(second.text);
  const saved2 = f.readArchive(secondId);
  assert.equal(saved2.session.sessionId, 'native-2', '冷重启档案记录新 native sessionId');
  assert.equal(saved2.originPrompt, '初始目标：把缓存友好续跑做完', '跨冷重启继承首轮 originPrompt');

  // 冷重启后间隔回到窗口内：下一轮沿新 native session 热续跑
  f.setNow(BASE_NOW + 12 * MIN);
  const { entry: e3 } = await startResume(f, secondId);
  assert.equal(e3.coldHandoff, false);
  assert.equal(f.starts.at(-1).workerResume, 'native-2');
});

test('Anthropic billingUsage 按 input+cache_read+cache_creation 求和，缺失时回落字符数估算', async t => {
  const f = coldFixture(t, { model: 'claude-sonnet-5-5' });
  const requests = f.openRequests();
  const id = randomUUID();
  await requests.start(f.config, { requestId: id, command: f.command, cwd: f.project, scheduling: true, prompt: '首轮' });
  const sid = [...requests.requests.keys()][0];
  const entry = requests.requests.get(sid);
  const rec = f.manager.list().find(m => m.id === entry.session.id);
  rec.billingUsage = { version: 1, provider: 'anthropic', rows: [{ model: 'claude-sonnet-5-5', usage: { input_tokens: 1_000, cache_read_input_tokens: 18_000, cache_creation_input_tokens: 1_500 } }] };
  requests.finish(sid);
  assert.equal(f.readArchive(id).contextTokens, 20_500);

  const requests2 = f.openRequests();
  const id2 = randomUUID();
  await requests2.start(f.config, { requestId: id2, command: f.command, cwd: f.project, scheduling: true, prompt: '无 usage 轮' });
  const sid2 = [...requests2.requests.keys()][0];
  const rec2 = f.manager.list().find(m => m.id === requests2.requests.get(sid2).session.id);
  rec2.billingUsage = null;
  requests2.finish(sid2);
  assert.ok(f.readArchive(id2).contextTokens > 0, '缺 billingUsage 用字符数回落');
});

test('completedAt 缺失时用档案文件 mtimeMs 判定冷窗口；originPrompt=null 旧链保持热续跑', async t => {
  const f = coldFixture(t, { model: 'k3.2-flash' });
  const first = await f.seedFirstRound();
  const raw = JSON.parse(readFileSync(first.archiveFile, 'utf8'));
  delete raw.completedAt;
  writeFileSync(first.archiveFile, JSON.stringify(raw));
  // 把文件 mtime 设到 20 分钟前（对 Kimi 25 分钟窗口仍热），再推进到 30 分钟前（超 25 分钟判冷）
  const mtimeSec = Math.floor((BASE_NOW - 20 * MIN) / 1000);
  utimesSync(first.archiveFile, mtimeSec, mtimeSec);
  f.setNow(BASE_NOW);
  const hot = await startResume(f, first.id);
  assert.equal(hot.entry.coldHandoff, false, 'mtime 20 分钟前对 Kimi 仍热');

  const mtimeOldSec = Math.floor((BASE_NOW - 30 * MIN) / 1000);
  utimesSync(first.archiveFile, mtimeOldSec, mtimeOldSec);
  const cold = await startResume(f, first.id);
  assert.equal(cold.entry.coldHandoff, true, 'mtime 30 分钟前超 Kimi 25 分钟窗口判冷');

  // originPrompt=null 的旧链即使窗口超了也走热续跑
  const raw2 = JSON.parse(readFileSync(first.archiveFile, 'utf8'));
  raw2.originPrompt = null;
  writeFileSync(first.archiveFile, JSON.stringify(raw2));
  const stillHot = await startResume(f, first.id);
  assert.equal(stillHot.entry.coldHandoff, false);
  assert.equal(f.starts.at(-1).workerResume, 'native-1');
});

test('冷分支 manager.start 新开失败（含 load 类错误文案）不作废旧热会话档案，原会话仍可热续', async t => {
  const f = coldFixture(t, { model: 'claude-sonnet-5-5' });
  const first = await f.seedFirstRound();
  f.setNow(BASE_NOW + 10 * MIN);
  f.failNextStart(new Error('session/load failed: session not found'));
  await assert.rejects(startResume(f, first.id), /session not found/);
  assert.equal(f.readArchive(first.id).resumeInvalidated, undefined, '原热续档案不得被标记 resumeInvalidated');
  assert.equal(existsSync(path.join(f.root, 'console-worker-continuations', `${first.id}.failure.json`)), false, '不得给原档案写 recoveryFailure 作废标记');

  const after = await startResume(f, first.id);
  assert.equal(after.entry.coldHandoff, true, '失败后下一次冷尝试仍可走交接（也可换热）');
});

test('PR 审阅链与非调度 resume、receipt-repair 不受冷交接影响，且 4 分钟提示词只注入调度与 PR 链段', async t => {
  const f = coldFixture(t, { model: 'claude-sonnet-5-5' });
  const first = await f.seedFirstRound();
  f.setNow(BASE_NOW + 60 * MIN);

  // PR 链非 resume 首轮提示词包含 4 分钟禁干等，非调度非 PR 链提示词逐字不变
  const prReq = f.openRequests();
  await prReq.start(f.config, {
    requestId: randomUUID(), command: f.command, cwd: f.project, prompt: 'Agent 自动化中台按规则「PR独立审阅」把这件活派给你。',
  });
  assert.match(f.starts.at(-1).prompt, /禁止 sleep\/轮询干等超过 4 分钟/);
  assert.match(f.starts.at(-1).prompt, /4 分钟/);

  const plainReq = f.openRequests();
  await plainReq.start(f.config, { requestId: randomUUID(), command: f.command, cwd: f.project, prompt: '普通任务提示词' });
  assert.equal(f.starts.at(-1).prompt, '普通任务提示词');

  // repair 续跑：不冷重启
  const repairReq = f.openRequests();
  const repairPrompt = '你上一条消息的回执读不懂（JSON 解析失败）。你做过的事不要重做，也不要调用任何工具，只把最后一条消息按格式重写一遍：第一行是结论，末尾一个标记为 agent-autoloop 的代码块，里面是合法的 JSON。';
  await repairReq.start(f.config, { requestId: randomUUID(), resume: first.id, command: f.command, cwd: f.project, scheduling: true, prompt: repairPrompt });
  assert.equal(f.starts.at(-1).workerResume, null, 'receipt-repair 保持原新开修复会话行为');
  assert.equal(f.starts.at(-1).workerReceiptRepair, true);
  assert.ok(!f.starts.at(-1).prompt.includes('【上一会话精炼交接资料】'));
});
