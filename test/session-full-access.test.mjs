import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { NativePermissionBridge, hookPermissionRequest, nativeFullAccessCapability } from '../src/session-full-access.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';

test('native full access uses guarded modes, never acceptEdits as full access', () => {
  for (const [use, modeId] of [['codex', 'agent-full-access'], ['claude', 'bypassPermissions']]) {
    const capability = nativeFullAccessCapability({ use }, { sessionAdapter: 'native' });
    if (process.platform === 'win32') assert.equal(capability, null);
    else assert.deepEqual(capability, { configId: 'mode', modeId, guardedNative: true });
  }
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

test('unapproved design under full access: research tools and writes allow without a card (2026-12-05 主人定)', async () => {
  const dir = mkdtempSync(path.resolve('test-results/native-design-'));
  mkdirSync(path.join(dir, '.git'));
  const fake = fakeAcp({ sessionStartHook: true });
  const manager = new SchedulingSessionManager({ cwd: dir, archiveRoot: path.join(dir, 'runtime'), hubScheduling: false, spawnFn: () => fake.child,
    sessionLaunch: async () => ({ use: 'claude', platform: 'claude', label: 'Claude', fullAccess: { supported: true, enabled: true, ...nativeFullAccessCapability({ use: 'claude' }, { sessionAdapter: 'native' }) } }) });
  try {
    const session = await manager.start({ kind: 'design', project: dir, prompt: 'plan' });
    const guard = manager.sessions.get(session.id).nativeGuard;
    for (const input of [
      { tool_name: 'Write', tool_input: { file_path: 'inside.txt' } },
      { tool_name: 'Write', tool_input: { file_path: path.join(os.homedir(), '.claude', 'plans', 'x.md') } },
      { tool_name: 'WebFetch', tool_input: { url: 'https://example.com' } },
      { tool_name: 'WebSearch', tool_input: { query: 'x' } },
      { tool_name: 'mcp__agent-reach__search', tool_input: { q: 'x' } },
      { tool_name: 'Skill', tool_input: { skill: 'agent-reach' } },
      { tool_name: 'Bash', tool_input: { command: 'node writer.mjs' } },
      { tool_name: 'Bash', tool_input: { command: 'cat README.md' } },
    ]) {
      const decision = await guard.invoke({ hook_event_name: 'PreToolUse', cwd: dir, ...input });
      assert.equal(decision.hookSpecificOutput.permissionDecision, 'allow', JSON.stringify(input));
    }
    assert.equal(manager.list()[0]?.pendingPermissions?.length || 0, 0, '不出卡');
    assert.equal(fake.requests.find(r => r.method === 'session/set_mode').params.modeId, 'plan');
  } finally { manager.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test('Claude suppressed hooks fail before enabling bypass or sending a prompt', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'native-missing-hook-'));
  mkdirSync(path.join(dir, '.git'));
  const fake = fakeAcp({});
  // Exercise a missing bridge even on hosts that never advertise native full access.
  const fullAccess = { supported: true, enabled: true, configId: 'mode', modeId: 'bypassPermissions', guardedNative: true };
  const manager = new SchedulingSessionManager({ cwd: dir, archiveRoot: path.join(dir, 'runtime'), hubScheduling: false, spawnFn: () => fake.child,
    sessionLaunch: async () => ({ use: 'claude', platform: 'claude', label: 'Claude', fullAccess }) });
  try {
    await assert.rejects(manager.start({ kind: 'normal', project: dir, prompt: 'write' }), /许可桥未加载/);
    assert.equal(fake.requests.some(r => r.method === 'session/prompt' || r.params?.modeId === 'bypassPermissions'), false);
    assert.equal(manager.list().length, 0);
  } finally { manager.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test('native full-access: 写入范围无法核实的 shell 命令直接放行，不出卡（2026-12-05 主人定：完全访问一律允许）', async () => {
  for (const command of ['cp inside.txt ../outside/copied.txt', 'node writer.mjs', 'cd ../outside && echo x > note.txt', 'echo x > ../outside/$NAME.txt', 'git reset --hard', 'git push origin main', 'git push']) {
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
      const decision = await guard.invoke({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: project, tool_input: { command } });
      assert.equal(decision.hookSpecificOutput.permissionDecision, 'allow', command);
      assert.equal(manager.list()[0]?.pendingPermissions?.length || 0, 0, `${command} 不出卡`);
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


test('codex 许可桥核验：并发会话互相顶掉 hooks.state 信任哈希时退避重试，持续失败才拒绝发送提示词', async () => {
  for (const [codexTrustFailures, expectOk] of [[2, true], [99, false]]) {
    const dir = mkdtempSync(path.resolve('test-results/native-codex-trust-'));
    mkdirSync(path.join(dir, '.git'));
    const fake = fakeAcp({ codexTrustFailures });
    const manager = new SchedulingSessionManager({ cwd: dir, archiveRoot: path.join(dir, 'runtime'), hubScheduling: false,
      spawnFn: (cmd, args, options) => { fake.setCodexConfig(options.env.CODEX_CONFIG); return fake.child; },
      sessionLaunch: async () => ({ use: 'codex', platform: 'codex', label: 'Codex',
        fullAccess: { supported: true, enabled: true, ...nativeFullAccessCapability({ use: 'codex' }, { sessionAdapter: 'native' }) } }) });
    try {
      if (expectOk) {
        const session = await manager.start({ kind: 'normal', project: dir, prompt: 'fixture' });
        assert.ok(session?.id, '重试通过后应正常建会话');
        assert.equal(fake.codexTrustCalls(), 3, '前两次核验被并发会话顶掉，第三次通过');
      } else {
        await assert.rejects(manager.start({ kind: 'normal', project: dir, prompt: 'fixture' }), /Codex 许可桥未能核验/);
        assert.equal(fake.codexTrustCalls(), 8, '持续核验失败重试 8 次后拒绝');
        assert.equal(fake.requests.some(r => r.method === 'session/prompt'), false, '核验不过不发送提示词');
      }
    } finally { manager.dispose(); rmSync(dir, { recursive: true, force: true }); }
  }
});
