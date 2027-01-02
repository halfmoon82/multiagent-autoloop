import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { SchedulingSessionManager, SchedulingSessionError } from '../src/scheduling-session.mjs';
import { isQuotaNotice, parseSwitchPlatformCommand, platformLabelFor, resolveCommandTarget } from '../src/session-platform-switch.mjs';
import { handleMobileWrite } from '../src/mobile-write.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';
import { listen, close } from './helpers.mjs';

const QUOTA_TEXT = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 117h40m28s.';
const reply = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const prompts = fake => fake.requests.filter(r => r.method === 'session/prompt').map(r => r.params.prompt.map(p => p.text).join('\n'));
const view = (m, id) => m.list().find(s => s.id === id);

test('isQuotaNotice 只认短的明确额度耗尽提示，不误伤讨论额度的长回复', () => {
  assert.equal(isQuotaNotice(QUOTA_TEXT), true);
  assert.equal(isQuotaNotice('额度已达上限，请升级套餐后重试'), true);
  assert.equal(isQuotaNotice('已写好函数：用户额度达到上限时应提示充值。这段说明只是解释业务逻辑，'.repeat(12)), false);
  assert.equal(isQuotaNotice('已经帮你改好费用统计了。'), false);
  assert.equal(isQuotaNotice(''), false);
});

test('parseSwitchPlatformCommand 只接短纯切换指令（含备用平台），长句提及模型名不拦截', () => {
  assert.equal(parseSwitchPlatformCommand('切到 Codex'), 'codex');
  assert.equal(parseSwitchPlatformCommand('切换到 Codex 继续'), 'codex');
  assert.equal(parseSwitchPlatformCommand('帮我换到 Codex 干活'), 'codex');
  assert.equal(parseSwitchPlatformCommand('切到备用平台继续'), 'fallback');
  assert.equal(parseSwitchPlatformCommand('绕行到备用平台继续'), 'fallback');
  assert.equal(parseSwitchPlatformCommand('切到 agy'), 'antigravity');
  assert.equal(parseSwitchPlatformCommand('切到 Easy Code'), 'easycode');
  assert.equal(parseSwitchPlatformCommand('切换到 easycode 继续'), 'easycode');
  assert.equal(parseSwitchPlatformCommand('继续'), null);
  assert.equal(parseSwitchPlatformCommand('我觉得切到 Codex 可能更快，先帮我分析一下原因'), null);
  assert.equal(parseSwitchPlatformCommand('切到 Codex 之前先检查一下支付回调和幂等回归测试有没有漏掉边界场景'), null);
  assert.equal(platformLabelFor('codex-full'), 'Codex');
  assert.equal(platformLabelFor('easycode'), 'Easy Code');
  assert.equal(resolveCommandTarget('codex', { fallbackId: 'claude' }), 'codex-full');
  assert.equal(resolveCommandTarget('fallback', { fallbackId: 'claude' }), 'claude');
  assert.equal(resolveCommandTarget('fallback', { fallbackId: null }), null);
});

function env({ fallback = 'codex-full' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'switch-mgr-'));
  const home = path.join(root, 'home'); const scripts = path.join(home, 'scripts');
  const project = path.join(root, 'project'); const userCodex = path.join(root, 'user-codex');
  mkdirSync(scripts, { recursive: true }); mkdirSync(path.join(project, '.git'), { recursive: true }); mkdirSync(userCodex);
  writeFileSync(path.join(home, 'platform-models.json'), JSON.stringify({
    enabled: true,
    sessions: { design: { platform: 'antigravity', tier: 'heavy', fallback }, normal: { platform: 'antigravity', tier: 'standard', fallback } },
    platforms: { antigravity: { heavy: 'gemini-test' }, 'codex-full': { standard: 'k3-flash', heavy: 'k3-pro' } },
  }));
  return { home, scripts, project, userCodex };
}

function managerFor(e, fakes, { failFor = null } = {}) {
  const queue = [...fakes];
  const sessionLaunch = async (kind, platformId) => {
    const id = platformId || 'antigravity';
    if (id === failFor) throw new SchedulingSessionError('目标平台启动握手失败', { status: 502 });
    if (id === 'antigravity') return { use: 'acp', command: ['/fake/agy'], platform: 'antigravity', label: 'Antigravity', model: undefined, tier: 'heavy' };
    if (id === 'codex-full') return { use: 'codex', platform: 'codex-full', label: 'Codex', model: undefined, tier: 'heavy' };
    if (id === 'claude') return { use: 'codex', platform: 'claude', label: 'Claude Code', model: undefined, tier: 'standard' };
    return null;
  };
  return new SchedulingSessionManager({
    cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => queue.shift().child, writableDir: e.scripts,
    archiveRoot: e.home, userCodexHome: e.userCodex, settleMs: 5, sessionLaunch,
  });
}

test('list 暴露备用平台与限额提示标记，正常回复不误标', async () => {
  const e = env();
  const fake = fakeAcp({ updates: [reply('正常做完了')] });
  const m = managerFor(e, [fake]);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: '查一下费用统计', platform: 'antigravity' });
  await waitFor(() => view(m, s.id)?.status === 'idle');
  const v = view(m, s.id);
  assert.equal(v.platform, 'antigravity');
  assert.equal(v.fallbackPlatform, 'codex-full');
  assert.equal(v.fallbackPlatformLabel, 'Codex');
  assert.equal(v.quotaNotice, false);
  m.dispose();
});

test('额度提示回复标记 quotaNotice，会话内切换：先起 Codex 新会话再关旧会话、历史带分隔条且归档保留分隔标记', async () => {
  const e = env();
  const agy = fakeAcp({ updates: [reply(QUOTA_TEXT)] });
  const codex = fakeAcp({ updates: [reply('已接续，正在补齐内外屏设计稿。')] });
  const m = managerFor(e, [agy, codex]);
  const s = await m.start({ kind: 'design', project: e.project, prompt: '补齐鸿蒙内外屏设计稿', platform: 'antigravity' });
  await waitFor(() => view(m, s.id)?.status === 'idle');
  assert.equal(view(m, s.id).quotaNotice, true);

  const startedAts = [];
  agy.events?.on?.('close', () => startedAts.push('old-closed'));
  const next = await m.switchPlatform(s.id, { platform: 'codex-full' });
  assert.equal(next.platform, 'codex-full');
  assert.equal(next.platformLabel, 'Codex');
  assert.equal(next.kind, 'design');
  assert.equal(next.continuedFrom, s.id);
  assert.equal(next.fallbackPlatform, 'codex-full');
  assert.equal(view(m, s.id), undefined, '旧会话已从活跃列表移除');
  await waitFor(() => m.listArchived().then(list => list.some(item => item.id === s.id)), 3000);
  const archived = await m.listArchived();
  assert.ok(archived.some(item => item.id === s.id), '原会话进归档保留');

  const all = next.messages;
  const dividerIdx = all.findIndex(msg => msg.switchDivider === true);
  assert.ok(dividerIdx > 0, '有分隔条');
  assert.ok(all.slice(0, dividerIdx).some(msg => msg.role === 'agent' && String(msg.text).includes('Individual quota reached')), '分隔条上方保留切换前历史');
  assert.match(all[dividerIdx].text, /Antigravity.*Codex/s);
  const giantBeforeDivider = all.slice(0, dividerIdx).some(msg => msg.role === 'user' && msg.text === next.prompt);
  assert.equal(giantBeforeDivider, false, '不重复插入内部首轮长提示词');
  await waitFor(() => codex.requests.filter(r => r.method === 'session/prompt').length > 0);
  const firstPrompt = prompts(codex)[0];
  assert.match(firstPrompt, /平台已切换/);
  assert.match(firstPrompt, /补齐鸿蒙内外屏设计稿/);
  assert.match(firstPrompt, /Individual quota reached/);

  await waitFor(async () => {
    try { const saved = await m.archive.read(next.id); return saved.messages.some(msg => msg.switchDivider === true); }
    catch { return false; }
  }, 3000);
  m.dispose();
});

test('新会话启动失败时原会话不关闭、不加切换分隔条、如实抛错', async () => {
  const e = env();
  const agy = fakeAcp({ updates: [reply(QUOTA_TEXT)] });
  const m = managerFor(e, [agy], { failFor: 'codex-full' });
  const s = await m.start({ kind: 'normal', project: e.project, prompt: '帮我整理这份方案', platform: 'antigravity' });
  await waitFor(() => view(m, s.id)?.status === 'idle');
  const before = view(m, s.id).messages.length;
  await assert.rejects(() => m.switchPlatform(s.id, { platform: 'codex-full' }), /握手失败|未关闭|未创建/);
  const kept = view(m, s.id);
  assert.ok(kept, '原会话仍在活跃列表');
  assert.equal(kept.status, 'idle');
  assert.equal(kept.messages.length, before, '原会话未多出任何分隔条');
  m.dispose();
});

test('同平台、正在生成、调度会话与不存在会话的切换门禁', async () => {
  const e = env();
  const slow = fakeAcp({ updates: [reply('好了')], promptDelayMs: 120 });
  const agy = fakeAcp({ updates: [reply('好了')] });
  const other = fakeAcp({ updates: [reply('好了')] });
  const m = managerFor(e, [slow, agy, other]);
  const busy = await m.start({ kind: 'normal', project: e.project, prompt: '任务一', platform: 'antigravity' });
  await assert.rejects(() => m.switchPlatform(busy.id, { platform: 'codex-full' }), err => err.status === 409 && /生成|本轮结束/.test(err.message));
  await assert.rejects(() => m.switchPlatform(busy.id, { platform: 'antigravity' }), err => err.status === 400);
  await waitFor(() => view(m, busy.id)?.status === 'idle');
  await assert.rejects(() => m.switchPlatform('missing-id', { platform: 'codex-full' }), err => err.status === 404);
  m.dispose();

  const m2 = managerFor(e, [agy, other]);
  const sched = await m2.start({ kind: 'scheduling', project: e.project, prompt: '调度任务', platform: 'antigravity' });
  await assert.rejects(() => m2.switchPlatform(sched.id, { platform: 'codex-full' }), err => err.status === 400);
  m2.dispose();
});

test('send 里发纯切换指令直接交接且不再发给 agy；长句照常发给当前平台', async () => {
  const e = env();
  const agy = fakeAcp({ updates: [reply(QUOTA_TEXT)] });
  const codex = fakeAcp({ updates: [reply('收到，接续处理。')] });
  const m = managerFor(e, [agy, codex]);
  const s = await m.start({ kind: 'design', project: e.project, prompt: '鸿蒙设计稿补充', platform: 'antigravity' });
  await waitFor(() => view(m, s.id)?.status === 'idle');
  const switched = await m.send(s.id, '切到 Codex');
  assert.notEqual(switched.id, s.id, '切换到新会话');
  assert.equal(switched.platform, 'codex-full');
  await waitFor(() => prompts(agy).length === 1 || prompts(agy).length >= 1);
  assert.equal(prompts(agy).length, 1, '切换指令没有发给原 agy');

  const second = await m.send(switched.id, '我觉得切到 Codex 可能更快，先帮我分析一下原因');
  assert.equal(second.id, switched.id, '长句不触发切换');
  await waitFor(() => prompts(codex).length >= 2);
  assert.match(prompts(codex).at(-1), /先帮我分析一下原因/);
  m.dispose();
});

test('并发双击切换只执行一次交接', async () => {
  const e = env();
  const agy = fakeAcp({ updates: [reply('好')] });
  const codex1 = fakeAcp({ updates: [reply('1')] });
  const codex2 = fakeAcp({ updates: [reply('2')] });
  const m = managerFor(e, [agy, codex1, codex2]);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: '任务', platform: 'antigravity' });
  await waitFor(() => view(m, s.id)?.status === 'idle');
  const [a, b] = await Promise.all([m.switchPlatform(s.id, { platform: 'codex-full' }), m.switchPlatform(s.id, { platform: 'codex-full' })]);
  assert.equal(a.id, b.id);
  assert.equal(view(m, s.id), undefined);
  assert.ok(view(m, a.id));
  m.dispose();
});

test('HTTP /api/scheduling-sessions/:id/switch-platform：校验写请求头并转发 platform 参数', async () => {
  const calls = [];
  const manager = {
    async list() { return []; },
    async listArchived() { return []; },
    async switchPlatform(id, opts) {
      calls.push([id, opts]);
      if (id === 'bad') throw new SchedulingSessionError('原会话仍在生成', { status: 409 });
      return { id: 'next-1', kind: 'design', platform: opts.platform || 'codex-full', status: 'idle' };
    },
  };
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'secret', host: '127.0.0.1' }, manager);
  const url = await listen(server);
  try {
    const base = `${url}/api/scheduling-sessions`;
    const forbidden = await fetch(`${base}/s1/switch-platform`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(forbidden.status, 403);
    const ok = await fetch(`${base}/s1/switch-platform`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1' }, body: JSON.stringify({ platform: 'codex-full' }) });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).id, 'next-1');
    assert.deepEqual(calls[0], ['s1', { platform: 'codex-full' }]);
    const blocked = await fetch(`${base}/bad/switch-platform`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1' }, body: '{}' });
    assert.equal(blocked.status, 409);
  } finally { await close(server); }
});

test('App 移动写路由 /api/mobile/sessions/:id/switch-platform 调用同一 switchPlatform 并审计', async () => {
  const calls = [];
  const events = [];
  const sessions = {
    async switchPlatform(id, opts) { calls.push([id, opts]); return { id: 'mob-next', kind: 'design', platform: opts.platform }; },
  };
  const ctx = { config: { schedulingSessions: sessions, deviceAuth: { recordDeviceEvent: (token, action, fields, result) => events.push([action, fields.sessionId, result]) } }, device: { id: 'dev-1' } };
  const req = Readable.from([Buffer.from(JSON.stringify({ platform: 'codex-full' }))]);
  req.method = 'POST';
  req.headers = { host: '127.0.0.1:50761', origin: 'http://127.0.0.1:50761', 'content-type': 'application/json', 'x-console-request': '1', 'x-device-token': 'tok' };
  const out = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mobile route timeout')), 3000);
    const res = { writeHead(status) { this.status = status; }, end(body) { clearTimeout(timer); resolve({ status: this.status, body: JSON.parse(body || '{}') }); } };
    const handled = handleMobileWrite(req, res, new URL('http://127.0.0.1:50761/api/mobile/sessions/abc/switch-platform'), ctx);
    assert.equal(handled, true);
  });
  assert.equal(out.status, 200);
  assert.equal(out.body.id, 'mob-next');
  assert.equal(out.body.sourceDeviceId, 'dev-1');
  assert.deepEqual(calls, [['abc', { platform: 'codex-full' }]]);
  assert.ok(events.some(([action, sid, r]) => action === 'session.switchPlatform' && sid === 'abc' && r === 'ok'));
});

test('网页会话卡渲染切换按钮、限额确认卡与分隔条节点', async () => {
  const dom = await import('./mobile-dag-ring-fake-dom.test.mjs');
  dom.installFakeDom();
  const web = await import('../public/views.mjs');
  const session = {
    id: 's1', kind: 'design', status: 'idle', statusText: '待命', project: 'auto调度', cwd: '/repo',
    platform: 'antigravity', platformLabel: 'Antigravity', model: 'gemini-test', agent: 'Antigravity',
    fallbackPlatform: 'codex-full', fallbackPlatformLabel: 'Codex', quotaNotice: true,
    planApproved: false, title: '测试设计会话', createdAt: '2026-12-22T07:00:00Z', updatedAt: '2026-12-22T07:10:00Z',
    messages: [
      { role: 'agent', text: QUOTA_TEXT, at: '2026-12-22T07:09:00Z' },
      { role: 'system', switchDivider: true, text: '已从 Antigravity 切换到 Codex（原会话已自动归档）', at: '2026-12-22T07:10:00Z' },
    ],
  };
  const card = web.renderSessionCard(session);
  const textOfNode = el => (el?.textContent ? el.textContent : (el?.children || []).map(textOfNode).join(''));
  const buttons = [];
  const walk = el => { if (!el) return; if (el.dataset?.action) buttons.push(el); for (const c of el.children || []) walk(c); };
  walk(card);
  const switchBtns = buttons.filter(b => b.dataset.action === 'switch-session-platform');
  assert.ok(switchBtns.length >= 1, '有切换按钮');
  assert.ok(switchBtns.every(b => b.dataset.platform === 'codex-full' || b.dataset.id === 's1'));
  const dividers = [];
  const walk2 = el => { if (!el) return; if (el.dataset?.switchDivider === '1' || (el.className || '').includes('switch-divider')) dividers.push(el); for (const c of el.children || []) walk2(c); };
  walk2(card);
  assert.equal(dividers.length, 1, '分隔条以专门节点渲染');
  assert.match(textOfNode(dividers[0]), /已从 Antigravity 切换到 Codex/);
});
