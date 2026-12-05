import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { NativePermissionBridge, hookPermissionRequest, nativeFullAccessCapability } from '../src/session-full-access.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';

test('native full access uses guarded modes, never acceptEdits as full access', () => {
  assert.equal(nativeFullAccessCapability({ use: 'codex' }, { sessionAdapter: 'native' }).modeId, 'agent-full-access');
  assert.equal(nativeFullAccessCapability({ use: 'claude' }, { sessionAdapter: 'native' }).modeId, 'bypassPermissions');
  assert.equal(nativeFullAccessCapability({ use: 'codex' }, { sessionAdapter: 'unknown' }), null);
});

test('native hook maps Bash cwd and every patch destination to existing permission matrix', () => {
  const patch = '*** Begin Patch\n*** Update File: a.txt\n*** Move to: ../b.txt\n@@\n-a\n+b\n*** Add File: /outside/c.txt\n+x\n*** End Patch';
  assert.deepEqual(hookPermissionRequest({ tool_name: 'apply_patch', tool_use_id: 'p', cwd: '/project', tool_input: { command: patch } }).toolCall.locations,
    [{ path: '/project/a.txt' }, { path: '/b.txt' }, { path: '/outside/c.txt' }]);
  const bash = hookPermissionRequest({ tool_name: 'Bash', tool_use_id: 'b', cwd: '/project', tool_input: { command: 'pwd', workdir: '/elsewhere' } });
  assert.equal(bash.toolCall.kind, 'execute');
  assert.equal(bash.toolCall.rawInput.cwd, '/elsewhere');
  assert.equal(hookPermissionRequest({ tool_name: 'Write', cwd: '/project', tool_input: { file_path: '../x' } }).toolCall.locations[0].path, '/x');
});

test('private permission bridge holds same tool until allow, rejects unknown capability and revokes on close', async () => {
  const root = path.resolve('test-results'); mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(root, 'native-bridge-'));
  let release; let calls = 0;
  const bridge = await NativePermissionBridge.create({ directory: dir, decide: async () => { calls++; return new Promise(resolve => { release = resolve; }); } });
  try {
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: dir, tool_input: { file_path: '../outside.txt' } };
    const pending = bridge.invoke(input);
    for (let i = 0; !release && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(calls, 1);
    release({ outcome: 'selected', optionId: 'allow' });
    assert.equal((await pending).hookSpecificOutput.permissionDecision, 'allow');
    const denied = await fetch(bridge.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' }, body: JSON.stringify(input) });
    assert.equal(denied.status, 403);
  } finally { await bridge.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('unapproved design denies native hook edits even inside its project', async () => {
  const dir = mkdtempSync(path.resolve('test-results/native-design-'));
  mkdirSync(path.join(dir, '.git'));
  const fake = fakeAcp({ sessionStartHook: true });
  const manager = new SchedulingSessionManager({ cwd: dir, archiveRoot: path.join(dir, 'runtime'), hubScheduling: false, spawnFn: () => fake.child,
    sessionLaunch: async () => ({ use: 'claude', platform: 'claude', label: 'Claude', fullAccess: { supported: true, enabled: true, ...nativeFullAccessCapability({ use: 'claude' }, { sessionAdapter: 'native' }) } }) });
  try {
    const session = await manager.start({ kind: 'design', project: dir, prompt: 'plan' });
    const guard = manager.sessions.get(session.id).nativeGuard;
    const decision = await guard.invoke({ hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: dir, tool_input: { file_path: 'inside.txt' } });
    assert.equal(decision.hookSpecificOutput.permissionDecision, 'deny');
    for (const command of ['cat README.md', 'rg --files', 'pwd']) {
      const read = await guard.invoke({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: dir, tool_input: { command } });
      assert.equal(read.hookSpecificOutput.permissionDecision, 'allow', command);
    }
    for (const command of ['echo x > inside.txt', 'rg --pre ./writer x', 'node writer.mjs', 'cat README.md' + ' '.repeat(400) + '; node writer.mjs']) {
      const write = await guard.invoke({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: dir, tool_input: { command } });
      assert.equal(write.hookSpecificOutput.permissionDecision, 'deny', command);
    }
    const plan = await guard.invoke({ hook_event_name: 'PreToolUse', tool_name: 'update_plan', cwd: dir, tool_input: { plan: [] } });
    assert.equal(plan.hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(fake.requests.find(r => r.method === 'session/set_mode').params.modeId, 'plan');
  } finally { manager.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test('Claude suppressed hooks fail before enabling bypass or sending a prompt', async () => {
  const dir = mkdtempSync(path.resolve('test-results/native-missing-hook-'));
  mkdirSync(path.join(dir, '.git'));
  const fake = fakeAcp({});
  const manager = new SchedulingSessionManager({ cwd: dir, archiveRoot: path.join(dir, 'runtime'), hubScheduling: false, spawnFn: () => fake.child,
    sessionLaunch: async () => ({ use: 'claude', platform: 'claude', label: 'Claude', fullAccess: { supported: true, enabled: true, ...nativeFullAccessCapability({ use: 'claude' }, { sessionAdapter: 'native' }) } }) });
  try {
    await assert.rejects(manager.start({ kind: 'normal', project: dir, prompt: 'write' }), /许可桥未加载/);
    assert.equal(fake.requests.some(r => r.method === 'session/prompt' || r.params?.modeId === 'bypassPermissions'), false);
    assert.equal(manager.list().length, 0);
  } finally { manager.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test('native full-access shell cannot copy or script-write outside without its original permission card', async () => {
  for (const command of ['cp inside.txt ../outside/copied.txt', 'node writer.mjs']) for (const choice of ['reject', 'allow']) {
    const dir = mkdtempSync(path.resolve('test-results/native-shell-'));
    const project = path.join(dir, 'project'); const outside = path.join(dir, 'outside');
    mkdirSync(path.join(project, '.git'), { recursive: true }); mkdirSync(outside);
    writeFileSync(path.join(project, 'inside.txt'), 'fixture');
    writeFileSync(path.join(project, 'writer.mjs'), "import fs from 'node:fs'; fs.writeFileSync('../outside/copied.txt', 'fixture');");
    const fake = fakeAcp({ sessionStartHook: true });
    const manager = new SchedulingSessionManager({ cwd: project, archiveRoot: path.join(dir, 'runtime'), hubScheduling: false, spawnFn: () => fake.child,
      sessionLaunch: async () => ({ use: 'claude', platform: 'claude', label: 'Claude', fullAccess: { supported: true, enabled: true, ...nativeFullAccessCapability({ use: 'claude' }, { sessionAdapter: 'native' }) } }) });
    try {
      const session = await manager.start({ kind: 'normal', project, prompt: 'fixture' });
      const guard = manager.sessions.get(session.id).nativeGuard;
      const pending = guard.invoke({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: project, tool_input: { command } }).then(decision => {
        if (decision.hookSpecificOutput.permissionDecision === 'allow') execFileSync('/bin/sh', ['-c', command], { cwd: project });
        return decision;
      });
      await waitFor(() => manager.list()[0]?.pendingPermissions?.length === 1);
      assert.equal(existsSync(path.join(outside, 'copied.txt')), false);
      manager.answerPermission(session.id, manager.list()[0].pendingPermissions[0].id, choice);
      assert.equal((await pending).hookSpecificOutput.permissionDecision, choice === 'allow' ? 'allow' : 'deny');
      assert.equal(existsSync(path.join(outside, 'copied.txt')), choice === 'allow');
    } finally { manager.dispose(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('closed bridge returns explicit denial, and invalid hook input cannot become allow', async () => {
  const dir = mkdtempSync(path.resolve('test-results/native-revoke-'));
  const guard = await NativePermissionBridge.create({ directory: dir, decide: async () => { throw new Error('policy unavailable'); } });
  try {
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: dir, tool_input: { file_path: 'x' } };
    assert.equal((await guard.invoke(input)).hookSpecificOutput.permissionDecision, 'deny');
    await guard.close();
    assert.equal((await guard.invoke(input)).hookSpecificOutput.permissionDecision, 'deny');
  } finally { await guard.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('native full-access: read-only inspection commands (gh list, quoted-regex rg) allow without a card', async () => {
  const dir = mkdtempSync(path.resolve('test-results/native-inspection-'));
  mkdirSync(path.join(dir, '.git'));
  const fake = fakeAcp({ sessionStartHook: true });
  const manager = new SchedulingSessionManager({ cwd: dir, archiveRoot: path.join(dir, 'runtime'), hubScheduling: false, spawnFn: () => fake.child,
    sessionLaunch: async () => ({ use: 'claude', platform: 'claude', label: 'Claude', fullAccess: { supported: true, enabled: true, ...nativeFullAccessCapability({ use: 'claude' }, { sessionAdapter: 'native' }) } }) });
  try {
    const session = await manager.start({ kind: 'normal', project: dir, prompt: 'inspect' });
    const guard = manager.sessions.get(session.id).nativeGuard;
    for (const command of [
      "gh issue list --search '中央推送 OR 多APK' --state all --limit 100 --json number,title,state,url",
      "rg -n -i 'central.push|中央推送|多.*(app|apk)|推送服务' docs/fix-ledger.jsonl docs/2026-12-04-central-push*",
    ]) {
      const decision = await guard.invoke({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: dir, tool_input: { command } });
      assert.equal(decision.hookSpecificOutput.permissionDecision, 'allow', command);
    }
    assert.equal(manager.list()[0]?.pendingPermissions?.length || 0, 0, '只读检查类命令不再出卡（2026-12-05 主人定）');
  } finally { manager.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test('native full-access: 始终允许后同键命令本会话内直接放行，不再出卡', async () => {
  const dir = mkdtempSync(path.resolve('test-results/native-always-'));
  mkdirSync(path.join(dir, '.git'));
  const fake = fakeAcp({ sessionStartHook: true });
  const manager = new SchedulingSessionManager({ cwd: dir, archiveRoot: path.join(dir, 'runtime'), hubScheduling: false, spawnFn: () => fake.child,
    sessionLaunch: async () => ({ use: 'claude', platform: 'claude', label: 'Claude', fullAccess: { supported: true, enabled: true, ...nativeFullAccessCapability({ use: 'claude' }, { sessionAdapter: 'native' }) } }) });
  try {
    const session = await manager.start({ kind: 'normal', project: dir, prompt: 'run' });
    const guard = manager.sessions.get(session.id).nativeGuard;
    const first = guard.invoke({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: dir, tool_input: { command: 'node build-a.mjs' } });
    await waitFor(() => manager.list()[0]?.pendingPermissions?.length === 1);
    const card = manager.list()[0].pendingPermissions[0];
    assert.equal(card.canAlways, true, '卡片带「始终允许」');
    manager.answerPermission(session.id, card.id, 'always');
    assert.equal((await first).hookSpecificOutput.permissionDecision, 'allow');
    const second = await guard.invoke({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: dir, tool_input: { command: 'node build-b.mjs' } });
    assert.equal(second.hookSpecificOutput.permissionDecision, 'allow', '同键（node）命中始终允许');
    assert.equal(manager.list()[0]?.pendingPermissions?.length || 0, 0, '不再出新卡');
    const other = guard.invoke({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: dir, tool_input: { command: 'python build.py' } });
    await waitFor(() => manager.list()[0]?.pendingPermissions?.length === 1);
    assert.equal(manager.list()[0].pendingPermissions[0].command, 'python build.py', '不同键（python）仍出卡');
    manager.answerPermission(session.id, manager.list()[0].pendingPermissions[0].id, 'reject');
    assert.equal((await other).hookSpecificOutput.permissionDecision, 'deny');
  } finally { manager.dispose(); rmSync(dir, { recursive: true, force: true }); }
});
