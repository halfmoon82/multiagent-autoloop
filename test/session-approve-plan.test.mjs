import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeAcp, waitFor, ALLOW_ONCE, DEFAULT_ACP_WAIT_TIMEOUT_MS } from './fake-acp.mjs';

const CI_TIMEOUT_MS = Math.max(10_000, DEFAULT_ACP_WAIT_TIMEOUT_MS);

function env() {
  const root = mkdtempSync(path.join(tmpdir(), 'approve-'));
  const home = path.join(root, 'home'); const scripts = path.join(home, 'scripts');
  const project = path.join(root, 'project'); const userCodex = path.join(root, 'user-codex');
  mkdirSync(scripts, { recursive: true }); mkdirSync(path.join(project, '.git'), { recursive: true }); mkdirSync(userCodex);
  writeFileSync(path.join(project, 'a.txt'), 'a');
  return { root, home, scripts, project, userCodex, outside: path.join(root, 'elsewhere', 'x.txt') };
}
const managerFor = (e, fake) => new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child, writableDir: e.scripts, archiveRoot: e.home, userCodexHome: e.userCodex });
const edit = file => ({ toolCall: { toolCallId: `e-${file}`, kind: 'edit', status: 'pending', locations: [{ path: file }] }, options: ALLOW_ONCE });
const configCalls = (fake, configId) => fake.requests.filter(r => r.method === 'session/set_config_option' && r.params.configId === configId).map(r => r.params.value);
const modeCalls = fake => fake.requests.filter(r => r.method === 'session/set_mode').map(r => r.params.modeId);

test('design: approvePlan flips sandbox to workspace-write, exits Plan Mode and exposes planApproved', async () => {
  const e = env(); const fake = fakeAcp({ permissions: [], manualPrompt: true }); const m = managerFor(e, fake);
  try {
    const started = await m.start({ kind: 'design', project: e.project, prompt: '设计并拆解 DAG' });
    await fake.waitForReady(CI_TIMEOUT_MS);
    await fake.waitForRequest('session/prompt', () => true, CI_TIMEOUT_MS);
    assert.ok(!started.planApproved, '设计会话开局未放行');
    assert.deepEqual(modeCalls(fake), ['read-only'], '开局仍是只读沙箱');
    assert.deepEqual(configCalls(fake, 'collaboration_mode'), ['plan'], '开局仍是 Plan Mode');

    const modeSwitched = fake.waitForEvent('mode', ev => ev.modeId === 'workspace-write' && ev.ok, CI_TIMEOUT_MS);
    const collabSwitched = fake.waitForEvent('config', ev => ev.configId === 'collaboration_mode' && ev.currentValue === 'default', CI_TIMEOUT_MS);
    const approved = await m.approvePlan(started.id);
    await Promise.all([modeSwitched, collabSwitched]);
    assert.equal(approved.planApproved, true);
    assert.deepEqual(modeCalls(fake), ['read-only', 'workspace-write']);
    assert.deepEqual(configCalls(fake, 'mode').slice(-1), ['workspace-write']);
    assert.deepEqual(configCalls(fake, 'collaboration_mode'), ['plan', 'default'], 'Plan Mode 已退出并复读核验');

    const again = await m.approvePlan(started.id);
    assert.equal(again.planApproved, true);
    assert.equal(modeCalls(fake).length, 2, '幂等：重复放行不再次下发模式变更');
  } finally {
    m.dispose();
  }
});

test('design: after approvePlan, writes inside the workspace are allowed like a normal session, outside still denied', async () => {
  const e = env();
  const fake = fakeAcp({ permissions: [edit(path.join(e.project, 'a.txt')), edit(e.outside)], manualPrompt: true });
  const m = managerFor(e, fake);
  try {
    const started = await m.start({ kind: 'design', project: e.project, prompt: '开始' });
    await fake.waitForReady(CI_TIMEOUT_MS);
    // 2026-12-03 主人定：放行前后权限一致——工作区内编辑放行前也直接获批，工作区外写入放行前后都出卡。
    const perm0Before = await fake.waitForOutcome('perm-0', () => true, CI_TIMEOUT_MS);
    assert.deepEqual(perm0Before, { outcome: 'selected', optionId: 'allow' }, '放行前工作区内编辑同样直接获批');
    await waitFor(() => m.list()[0]?.pendingPermissions?.length === 1, CI_TIMEOUT_MS);
    for (const card of m.list()[0].pendingPermissions) m.answerPermission(started.id, card.id, 'reject');
    const perm1Before = await fake.waitForOutcome('perm-1', () => true, CI_TIMEOUT_MS);
    assert.deepEqual(perm1Before, { outcome: 'selected', optionId: 'deny' }, '主人拒绝 = 显式拒绝，不伪装成主人取消');
    // 确定性结束首轮并等待回到 idle，避免与放行通知及后续轮次竞态
    await waitFor(() => fake.pendingPrompts.length === 1, CI_TIMEOUT_MS);
    fake.finishNextPrompt();
    await waitFor(() => m.list()[0]?.status === 'idle', CI_TIMEOUT_MS);

    delete fake.outcomes['perm-0'];
    delete fake.outcomes['perm-1'];
    const modeSwitched = fake.waitForEvent('mode', ev => ev.modeId === 'workspace-write' && ev.ok, CI_TIMEOUT_MS);
    const notifyPrompted = fake.waitForEvent('prompt', () => true, CI_TIMEOUT_MS);
    await m.approvePlan(started.id);
    await Promise.all([modeSwitched, notifyPrompted]);
    // 处理放行自动通知轮的权限请求并收束该轮，确保后续断言精确验证用户「现在落盘」一轮
    await fake.waitForOutcome('perm-0', o => o?.optionId === 'allow', CI_TIMEOUT_MS);
    await waitFor(() => m.list()[0]?.pendingPermissions?.length === 1, CI_TIMEOUT_MS);
    for (const card of m.list()[0].pendingPermissions) m.answerPermission(started.id, card.id, 'reject');
    await fake.waitForOutcome('perm-1', o => o?.optionId === 'deny', CI_TIMEOUT_MS);
    fake.finishNextPrompt();
    await waitFor(() => m.list()[0]?.status === 'idle', CI_TIMEOUT_MS);

    delete fake.outcomes['perm-0'];
    delete fake.outcomes['perm-1'];
    const sendPrompted = fake.waitForEvent('prompt', () => true, CI_TIMEOUT_MS);
    await m.send(started.id, '现在落盘');
    await sendPrompted;
    const perm0After = await fake.waitForOutcome('perm-0', o => o?.optionId === 'allow', CI_TIMEOUT_MS);
    assert.equal(perm0After.optionId, 'allow', '放行后工作区内编辑直接获批，不再出决策卡');
    await waitFor(() => m.list()[0]?.pendingPermissions?.length === 1, CI_TIMEOUT_MS);
    assert.match(m.list()[0].pendingPermissions[0].reason, /越出项目工作区/, '放行后工作区外写入仍要主人确认，不自动放行');
  } finally {
    m.dispose();
  }
});

test('approvePlan rejects non-design kinds and unknown ids', async () => {
  const e = env(); const fake = fakeAcp({ permissions: [], manualPrompt: true }); const m = managerFor(e, fake);
  try {
    const normal = await m.start({ kind: 'normal', project: e.project, prompt: 'hi' });
    await fake.waitForReady(CI_TIMEOUT_MS);
    await assert.rejects(() => m.approvePlan(normal.id), (error) => error.status === 400);
    await assert.rejects(() => m.approvePlan('no-such-session'), (error) => error.status === 404);
  } finally {
    m.dispose();
  }
});

test('design: approvePlan fails closed when collaboration_mode cannot be switched', async () => {
  const e = env(); const fake = fakeAcp({ permissions: [], collaborationMismatch: true, manualPrompt: true }); const m = managerFor(e, fake);
  const started = await m.start({ kind: 'design', project: e.project, prompt: '设计' });
  await fake.waitForReady(CI_TIMEOUT_MS);
  await assert.rejects(() => m.approvePlan(started.id), /协作模式/);
  assert.ok(!m.list().find(s => s.id === started.id)?.planApproved, '核验失败不得留下半解锁状态');
  // 半解锁失败后权限照常：工作区外写入仍出卡等主人答复（放行前后同口径，2026-12-03）
  const deniedFake = fakeAcp({ permissions: [edit(e.outside)], manualPrompt: true });
  m.dispose();
  const m2 = managerFor(e, deniedFake);
  try {
    const s2 = await m2.start({ kind: 'design', project: e.project, prompt: '设计' });
    await deniedFake.waitForReady(CI_TIMEOUT_MS);
    await waitFor(() => m2.list()[0]?.pendingPermissions?.length === 1, CI_TIMEOUT_MS);
    assert.deepEqual(deniedFake.outcomes, {}, '工作区外写入不自动放行，等主人答复');
    m2.answerPermission(s2.id, m2.list()[0].pendingPermissions[0].id, 'reject');
    const perm0 = await deniedFake.waitForOutcome('perm-0', () => true, CI_TIMEOUT_MS);
    assert.deepEqual(perm0, { outcome: 'selected', optionId: 'deny' });
  } finally {
    m2.dispose();
  }
});

test('design: continueSession restores planApproved — resumed session starts unlocked without plan/read-only guards', async () => {
  const e = env(); const fake = fakeAcp({ permissions: [], manualPrompt: true }); const m = managerFor(e, fake);
  const started = await m.start({ kind: 'design', project: e.project, prompt: '设计' });
  await fake.waitForReady(CI_TIMEOUT_MS);
  await m.approvePlan(started.id);
  await m.close(started.id);
  m.dispose();

  // 模拟控制台重启：全新管理器 + 全新假 ACP
  const fake2 = fakeAcp({ permissions: [], manualPrompt: true }); const m2 = managerFor(e, fake2);
  try {
    const resumed = await m2.continueSession(started.id);
    await fake2.waitForReady(CI_TIMEOUT_MS);
    assert.equal(resumed.kind, 'design');
    assert.equal(resumed.planApproved, true, '继续的会话保持放行状态');
    assert.deepEqual(modeCalls(fake2), ['workspace-write'], '不再回到只读沙箱');
    assert.deepEqual(configCalls(fake2, 'collaboration_mode'), ['default'], '不再回到 Plan Mode');
  } finally {
    m2.dispose();
  }
});

test('design: continued session without approval still enforces read-only + Plan Mode', async () => {
  const e = env(); const fake = fakeAcp({ permissions: [], manualPrompt: true }); const m = managerFor(e, fake);
  const started = await m.start({ kind: 'design', project: e.project, prompt: '设计' });
  await fake.waitForReady(CI_TIMEOUT_MS);
  await m.close(started.id);
  m.dispose();
  const fake2 = fakeAcp({ permissions: [], manualPrompt: true }); const m2 = managerFor(e, fake2);
  try {
    const resumed = await m2.continueSession(started.id);
    await fake2.waitForReady(CI_TIMEOUT_MS);
    assert.ok(!resumed.planApproved);
    assert.deepEqual(modeCalls(fake2), ['read-only']);
    assert.deepEqual(configCalls(fake2, 'collaboration_mode'), ['plan']);
  } finally {
    m2.dispose();
  }
});
