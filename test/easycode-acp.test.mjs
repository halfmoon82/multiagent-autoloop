import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';

function env() {
  const root = mkdtempSync(path.join(tmpdir(), 'easycode-acp-'));
  const home = path.join(root, 'home'); const scripts = path.join(home, 'scripts');
  const project = path.join(root, 'project'); const userCodex = path.join(root, 'user-codex');
  mkdirSync(scripts, { recursive: true }); mkdirSync(path.join(project, '.git'), { recursive: true }); mkdirSync(userCodex);
  writeFileSync(path.join(project, 'a.txt'), 'a');
  return { root, home, scripts, project, userCodex };
}

const easyLaunch = {
  use: 'acp', platform: 'easycode', label: 'Easy Code', model: 'auto',
  command: ['/fixed/easycode', '--acp'], fullAccess: { supported: false, enabled: false, modeId: null, configId: null },
};

function managerFor(e, fake) {
  return new SchedulingSessionManager({
    cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child,
    writableDir: e.scripts, archiveRoot: e.home, userCodexHome: e.userCodex,
    sessionLaunch: async () => easyLaunch,
  });
}

const modeCalls = fake => fake.requests.filter(request => request.method === 'session/set_mode').map(request => request.params.modeId);
const planCalls = fake => fake.requests.filter(request => request.method === '_dvcode/plan/set').map(request => request.params.active);

test('Easy Code normal session forces default mode and turns plan mode off before the first prompt', async () => {
  const e = env(); const fake = fakeAcp({ easycode: true, manualPrompt: true }); const manager = managerFor(e, fake);
  try {
    const started = await manager.start({ kind: 'normal', project: e.project, prompt: '检查项目' });
    await fake.waitForRequest('session/prompt');
    const beforePrompt = fake.requests.filter(request => request.method).map(request => request.method);
    assert.deepEqual(beforePrompt.slice(0, 6), ['initialize', 'session/new', 'session/set_mode', '_dvcode/plan/set', '_dvcode/session/status', 'session/prompt']);
    assert.deepEqual(modeCalls(fake), ['default'], '默认 yolo 不得沿用，必须切到 default');
    assert.deepEqual(planCalls(fake), [false], '普通会话应关闭规划模式');
    assert.equal(fake.requests.some(request => request.method === 'session/set_config_option' && request.params.configId === 'mode'), false, 'Easy Code 不公布 mode configOption，不能伪造回读');
    assert.equal(started.platform, 'easycode');
  } finally { manager.dispose(); rmSync(e.root, { recursive: true, force: true }); }
});

test('Easy Code design session verifies plan mode via _dvcode and turns it off after approval', async () => {
  const e = env(); const fake = fakeAcp({ easycode: true, manualPrompt: true }); const manager = managerFor(e, fake);
  try {
    const started = await manager.start({ kind: 'design', project: e.project, prompt: '先规划' });
    await fake.waitForRequest('session/prompt');
    assert.deepEqual(planCalls(fake), [true], '未批准设计会话必须先开启 Easy Code 规划模式');
    assert.deepEqual(modeCalls(fake), ['default']);

    await waitFor(() => fake.pendingPrompts.length === 1);
    fake.finishNextPrompt();
    await waitFor(() => manager.list().find(session => session.id === started.id)?.status === 'idle');
    const planOff = fake.waitForEvent('plan', event => event.active === false);
    const approved = await manager.approvePlan(started.id);
    await planOff;
    assert.equal(approved.planApproved, true);
    assert.equal(planCalls(fake)[0], true, '开局先开启规划模式');
    assert.equal(planCalls(fake).at(-1), false, '批准后必须关闭规划模式');
    assert.ok(modeCalls(fake).length >= 2 && modeCalls(fake).every(mode => mode === 'default'), '批准前后都保持 default，不切 yolo');
    assert.equal(fake.requests.some(request => ['yolo', 'bypass', 'autoEdit', 'plan'].includes(request.params?.modeId)), false);
  } finally { manager.dispose(); rmSync(e.root, { recursive: true, force: true }); }
});

test('Easy Code plan-mode verification failure prevents any prompt', async () => {
  const e = env(); const fake = fakeAcp({ easycode: true, manualPrompt: true, planModeMismatch: true }); const manager = managerFor(e, fake);
  try {
    await assert.rejects(() => manager.start({ kind: 'design', project: e.project, prompt: '先规划' }), /规划模式/);
    assert.equal(fake.requests.some(request => request.method === 'session/prompt'), false);
    assert.equal(manager.list().length, 0);
  } finally { manager.dispose(); rmSync(e.root, { recursive: true, force: true }); }
});

test('Easy Code authentication failure includes the CLI login path without asking for secrets in chat', async () => {
  const e = env(); const fake = fakeAcp({ easycode: true, newError: 'Authentication required' }); const manager = managerFor(e, fake);
  try {
    await assert.rejects(() => manager.start({ kind: 'normal', project: e.project, prompt: '检查项目' }), /easycode --login-browser[\s\S]*不要把密钥发到会话里/);
    assert.equal(fake.requests.some(request => request.method === 'session/prompt'), false);
  } finally { manager.dispose(); rmSync(e.root, { recursive: true, force: true }); }
});

test('Easy Code fullAccess stays in default mode, auto-approves ask verdicts, and still rejects hard denies', async () => {
  const e = env();
  const fake = fakeAcp({
    easycode: true,
    waitForPermissions: true,
    permissions: [
      {
        toolCall: { toolCallId: 'ask-1', kind: 'execute', title: 'bash', rawInput: { command: 'echo ok > /tmp/out.txt', cwd: e.project } },
        options: [{ optionId: 'allow', kind: 'allow_once', name: '允许' }, { optionId: 'deny', kind: 'reject_once', name: '拒绝' }],
      },
      {
        toolCall: { toolCallId: 'deny-1', kind: 'execute', title: 'bash', rawInput: { command: 'git push --force origin main', cwd: e.project } },
        options: [{ optionId: 'allow', kind: 'allow_once', name: '允许' }, { optionId: 'deny', kind: 'reject_once', name: '拒绝' }],
      },
    ],
  });
  const manager = new SchedulingSessionManager({
    cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child,
    writableDir: e.scripts, archiveRoot: e.home, userCodexHome: e.userCodex,
    sessionLaunch: async () => ({ ...easyLaunch, fullAccess: { supported: true, enabled: true, configId: 'mode', modeId: 'default' } }),
  });
  try {
    await manager.start({ kind: 'normal', project: e.project, prompt: '检查完全访问' });
    await waitFor(() => Object.keys(fake.outcomes).length === 2);
    assert.deepEqual(modeCalls(fake), ['default'], '完全访问不得把 Easy Code 切到 yolo');
    assert.deepEqual(fake.outcomes['perm-0'], { outcome: 'selected', optionId: 'allow' }, '开启完全访问后矩阵 ask 应自动放行');
    assert.deepEqual(fake.outcomes['perm-1'], { outcome: 'selected', optionId: 'deny' }, '强推等硬拒绝不得因完全访问被放行');
  } finally { manager.dispose(); rmSync(e.root, { recursive: true, force: true }); }
});
