import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRestartManager, createSystemAdapter, isRestartActive, judgeHub, judgeSessions, readRecord, restartDir, runRestart } from '../src/service-restart.mjs';
import { close, fakeHub, json } from './helpers.mjs';

mkdirSync(path.resolve('test-results'), { recursive: true });
const tempRoot = t => {
  const root = mkdtempSync(path.resolve('test-results/restart-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const identity = { target: 'console', kind: 'launchd', pid: 100, unit: 'svc.console', cwd: '/app' };
const idle = async () => ({ ok: true, identity });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// —— 管理器：互斥、幂等、门禁 ——
test('busy or unconfirmed state blocks before any handoff and releases the gate', async t => {
  const root = tempRoot(t);
  let handoffs = 0;
  const manager = createRestartManager({ root, preflight: async () => ({ ok: false, reason: 'Hub 有 1 个 run 正在执行或排队' }), handoff: async () => { handoffs++; } });
  const result = await manager.start({ target: 'hub', requestId: 'request-1' });
  assert.equal(result.phase, 'blocked');
  assert.match(result.reason, /run 正在执行/);
  assert.equal(handoffs, 0);
  assert.equal(isRestartActive(root), false);
});

test('the maintenance gate is held while the idle check runs', async t => {
  const root = tempRoot(t);
  let gated;
  const manager = createRestartManager({ root, preflight: async () => { gated = isRestartActive(root); return { ok: false, reason: 'x' }; }, handoff: async () => {} });
  await manager.start({ target: 'console', requestId: 'request-1' });
  assert.equal(gated, true);
});

test('invalid targets and request ids are rejected', async t => {
  const manager = createRestartManager({ root: tempRoot(t), preflight: idle, handoff: async () => {} });
  for (const input of [{ target: 'worker', requestId: 'a' }, { target: 'console', requestId: '../x' }, { target: 'console; rm', requestId: 'a' }]) {
    await assert.rejects(manager.start(input), error => error.status === 400);
  }
});

test('concurrent requests conflict across targets and do not start a second handoff', async t => {
  const root = tempRoot(t);
  let handoffs = 0;
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const manager = createRestartManager({ root, preflight: idle, handoff: async () => { handoffs++; await waiting; } });
  const first = manager.start({ target: 'console', requestId: 'request-1' });
  await sleep(20);
  await assert.rejects(manager.start({ target: 'hub', requestId: 'request-2' }), /busy/i);
  release();
  await first;
  assert.equal(handoffs, 1);
});

test('a retry during an unconfirmed handoff is not reported as accepted', async t => {
  const root = tempRoot(t);
  let signal; let release;
  const entered = new Promise(resolve => { signal = resolve; });
  const waiting = new Promise(resolve => { release = resolve; });
  const manager = createRestartManager({ root, preflight: idle, handoff: async () => { signal(); await waiting; } });
  const first = manager.start({ target: 'console', requestId: 'request-1' });
  await entered;
  await assert.rejects(manager.start({ target: 'console', requestId: 'request-1' }), /handoff.*pending/i);
  release();
  await first;
});

test('an uncertain handoff keeps the gate, then expires to failed without a second restart', async t => {
  const root = tempRoot(t);
  let handoffs = 0;
  const manager = createRestartManager({ root, preflight: idle, handoff: async () => { handoffs++; throw new Error('handoff response lost'); } });
  await assert.rejects(manager.start({ target: 'console', requestId: 'request-1' }), /response lost/);
  assert.equal(isRestartActive(root), true);
  await assert.rejects(manager.start({ target: 'console', requestId: 'request-1' }), /handoff.*pending/i);
  await assert.rejects(manager.start({ target: 'console', requestId: 'request-2' }), /busy/i);
  const { operationId } = JSON.parse(readFileSync(path.join(restartDir(root), 'active', 'owner.json'), 'utf8'));
  const file = path.join(restartDir(root), `${operationId}.json`);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), createdAt: new Date(Date.now() - 60000).toISOString() }));
  const expired = await manager.status(operationId);
  assert.equal(expired.phase, 'failed');
  assert.match(expired.reason, /未在时限内接管/);
  assert.equal(isRestartActive(root), false);
  assert.equal(handoffs, 1);
  // 迟到的执行者不得再动手
  let restarts = 0;
  await runRestart({ root, operationId, deps: { escapeEvidence: async () => ({ ok: true }), preflight: idle, restart: async () => { restarts++; }, verify: async () => ({ ok: true }) } });
  assert.equal(restarts, 0);
});

test('a repeated request returns the same operation and never hands off twice', async t => {
  const root = tempRoot(t);
  let handoffs = 0;
  const manager = createRestartManager({ root, preflight: idle, handoff: async record => { handoffs++; await runRestart({ root, operationId: record.operationId, deps: deps() }); } });
  const first = await manager.start({ target: 'console', requestId: 'request-1' });
  assert.equal(first.phase, 'succeeded');
  assert.equal((await manager.byRequest('request-1')).operationId, first.operationId);
  const second = await manager.start({ target: 'console', requestId: 'request-1' });
  assert.equal(second.operationId, first.operationId);
  assert.equal(handoffs, 1);
  await assert.rejects(manager.start({ target: 'hub', requestId: 'request-1' }), /另一个目标/);
});

// —— 执行者 ——
async function handedOff(t, preflight = idle) {
  const root = tempRoot(t);
  const manager = createRestartManager({ root, preflight, handoff: async () => {} });
  const record = await manager.start({ target: 'console', requestId: 'request-1' });
  return { root, operationId: record.operationId, manager };
}
const deps = overrides => ({ graceMs: 0, escapeEvidence: async () => ({ ok: true, detail: 'job' }), preflight: idle, restart: async () => {}, verify: async () => ({ ok: true, pid: 200, detail: 'ok' }), ...overrides });

test('no proof of escaping the target supervisor means zero stop', async t => {
  const { root, operationId } = await handedOff(t);
  let restarts = 0;
  const done = await runRestart({ root, operationId, deps: deps({ escapeEvidence: async () => ({ ok: false, reason: 'same job' }), restart: async () => { restarts++; } }) });
  assert.equal(done.phase, 'failed');
  assert.equal(done.stage, 'handoff');
  assert.equal(restarts, 0);
  assert.equal(isRestartActive(root), false);
});

test('work that arrives after the first check blocks the stop', async t => {
  const { root, operationId } = await handedOff(t);
  let restarts = 0;
  const done = await runRestart({ root, operationId, deps: deps({ preflight: async () => ({ ok: false, reason: '本机有 1 个会话正在执行' }), restart: async () => { restarts++; } }) });
  assert.equal(done.phase, 'failed');
  assert.equal(done.blocked, true);
  assert.equal(restarts, 0);
});

test('a target identity change during handoff blocks the stop', async t => {
  const { root, operationId } = await handedOff(t);
  let restarts = 0;
  const done = await runRestart({ root, operationId, deps: deps({ preflight: async () => ({ ok: true, identity: { ...identity, pid: 999 } }), restart: async () => { restarts++; } }) });
  assert.match(done.reason, /发生变化/);
  assert.equal(restarts, 0);
});

test('failed verification retries a bounded number of times and records the reason', async t => {
  const { root, operationId } = await handedOff(t);
  let restarts = 0;
  const done = await runRestart({ root, operationId, deps: deps({ restart: async () => { restarts++; }, verify: async () => ({ ok: false, reason: '超时：未确认目标新进程与健康状态' }) }) });
  assert.equal(done.phase, 'failed');
  assert.equal(restarts, 3);
  assert.match(done.reason, /3 次.*超时/);
  assert.equal(isRestartActive(root), false);
});

test('success requires verification and records the new pid', async t => {
  const { root, operationId, manager } = await handedOff(t);
  const done = await runRestart({ root, operationId, deps: deps() });
  assert.equal(done.phase, 'succeeded');
  assert.equal(done.newPid, 200);
  assert.equal((await manager.status(operationId)).phase, 'succeeded');
  assert.equal(await manager.active(), null);
});

test('a crashed executor is detected and does not trigger a second restart', async t => {
  const { root, operationId, manager } = await handedOff(t);
  writeFileSync(path.join(restartDir(root), 'active', 'claim.json'), JSON.stringify({ pid: 2 ** 30 }));
  const record = await manager.status(operationId);
  assert.equal(record.phase, 'failed');
  assert.match(record.reason, /意外退出/);
  assert.equal(isRestartActive(root), false);
});

test('idle judges fail closed', () => {
  assert.equal(judgeHub(null).idle, false);
  assert.equal(judgeHub({ runs: [{ state: 'queued' }] }).idle, false);
  assert.equal(judgeHub({ runs: [{ state: 'unknown' }] }).idle, false);
  assert.equal(judgeHub({ runs: [{ state: 'done' }] }).idle, true);
  assert.equal(judgeSessions({}).idle, false);
  assert.equal(judgeSessions([{ status: 'idle', queuedCount: 1 }]).idle, false);
  assert.equal(judgeSessions([{ status: 'weird' }]).idle, false);
  assert.equal(judgeSessions([{ status: 'idle' }, { status: 'closed' }]).idle, true);
});

// —— 系统适配（假 exec，不触碰真实监管）——
function fakeExec(handlers, calls) {
  return (file, args, options, callback) => {
    calls.push([file, ...args]);
    const handler = handlers[file];
    const out = typeof handler === 'function' ? handler(args) : handler;
    if (out instanceof Error) callback(out, '', out.stderr ?? ''); else callback(null, out ?? '');
  };
}
function darwinAdapter(t, { handlers = {}, upPid, extra = {} } = {}) {
  const root = tempRoot(t);
  const home = path.join(root, 'home');
  const tmpdir = path.join(root, 'tmp');
  mkdirSync(tmpdir, { recursive: true });
  mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  for (const label of ['svc.console', 'svc.hub', 'other']) writeFileSync(path.join(home, 'Library', 'LaunchAgents', `${label}.plist`), '');
  if (upPid) writeFileSync(path.join(root, 'up.pid'), String(upPid));
  const calls = [];
  const exec = fakeExec({
    lsof: args => args.includes('-iTCP:50761') ? '100\n' : args.includes('-iTCP:3350') ? '300\n' : args.includes('cwd') ? 'p1\nn/app\n' : '',
    ps: '  1 0\n 100 1\n 101 100\n 300 1\n 301 300\n',
    launchctl: args => args[0] === 'print' ? (args[1].endsWith('svc.console') ? 'state = running\n\tpid = 100\n' : args[1].endsWith('svc.hub') ? '\tpid = 300\n' : '') : '',
    ...handlers,
  }, calls);
  const adapter = createSystemAdapter({ root, config: { hubUrl: 'http://127.0.0.1:3350' }, consolePort: 50761, platform: 'darwin', exec, uid: 501, home, tmpdir, ...extra });
  return { root, home, tmpdir, adapter, calls };
}

test('launchd identity binds the listener to exactly one LaunchAgent', async t => {
  const { adapter } = darwinAdapter(t);
  const found = await adapter.identify('console');
  assert.deepEqual(found.identity, { target: 'console', kind: 'launchd', pid: 100, unit: 'svc.console', cwd: '/app' });
});

test('unknown supervision is refused instead of guessed', async t => {
  const { adapter } = darwinAdapter(t, { handlers: { launchctl: () => '' } });
  const found = await adapter.identify('console');
  assert.equal(found.ok, false);
  assert.match(found.reason, /未找到唯一/);
});

test('Hub restart is blocked while other processes run under its supervision unit', async t => {
  assert.match((await darwinAdapter(t).adapter.identify('hub')).reason, /worker/);
  const solo = darwinAdapter(t, { handlers: { ps: '  1 0\n 300 1\n' } });
  assert.equal((await solo.adapter.identify('hub')).ok, true);
});

// 2026-12-07 主人定：标准安装 `agent-autoloop up` 让 Hub 与 worker 同进程；空闲门禁通过即允许连同 worker 一起重启。
test('Hub sharing one process with the worker (up.pid) is restartable', async t => {
  const sharedUp = darwinAdapter(t, { handlers: { ps: '  1 0\n 300 1\n' }, upPid: 300 });
  const found = await sharedUp.adapter.identify('hub');
  assert.equal(found.ok, true, found.reason);
  assert.equal(found.identity.unit, 'svc.hub');
});

test('a non-local Hub is never restarted from here', async t => {
  const adapter = createSystemAdapter({ root: tempRoot(t), config: { hubUrl: 'https://hub.example.com' }, consolePort: 50761, platform: 'darwin', exec: fakeExec({}, []) });
  assert.match((await adapter.identify('hub')).reason, /不是本机/);
});

test('restart uses kickstart -k / systemctl restart and never boots out the target', async t => {
  const { adapter, calls } = darwinAdapter(t);
  await adapter.restart(identity);
  assert.deepEqual(calls.at(-1), ['launchctl', 'kickstart', '-k', 'gui/501/svc.console']);
  const linuxCalls = [];
  const linux = createSystemAdapter({ root: tempRoot(t), config: { hubUrl: 'http://127.0.0.1:3350' }, consolePort: 50761, platform: 'linux', exec: fakeExec({}, linuxCalls) });
  await linux.restart({ ...identity, kind: 'systemd', unit: 'agent-autoloop-console.service' });
  assert.deepEqual(linuxCalls.at(-1), ['systemctl', '--user', 'restart', 'agent-autoloop-console.service']);
  assert.equal([...calls, ...linuxCalls].some(call => call.includes('bootout') && call.some(arg => String(arg).includes('svc.console'))), false);
});

test('handoff bootstraps a one-shot job and waits for the executor to claim it', async t => {
  const holder = {};
  const { root, home, tmpdir, adapter, calls } = darwinAdapter(t, { handlers: { launchctl: args => {
    if (args[0] === 'bootstrap') {
      holder.id = JSON.parse(readFileSync(path.join(restartDir(holder.root), 'active', 'owner.json'), 'utf8')).operationId;
      holder.done = sleep(50).then(() => runRestart({ root: holder.root, operationId: holder.id, deps: deps() }));
    }
    return '';
  } } });
  const manager = createRestartManager({ root, preflight: idle, handoff: adapter.handoff });
  holder.root = root;
  holder.home = home;
  holder.tmpdir = tmpdir;
  const record = await manager.start({ target: 'console', requestId: 'request-1' });
  assert.notEqual(record.phase, 'handoff');
  const bootstrap = calls.find(call => call[1] === 'bootstrap');
  assert.equal(bootstrap[2], 'gui/501');
  // 交接暂存必须避开运行目录（可能在 noowners 外置卷上，launchd 拒绝 bootstrap/写日志）：plist 进 ~/Library/LaunchAgents，日志进系统临时目录。
  const operationId = holder.id;
  assert.equal(bootstrap[3], path.join(holder.home, 'Library', 'LaunchAgents', `com.agent-autoloop.restart.${operationId.slice(0, 8)}.plist`));
  const plist = readFileSync(bootstrap[3], 'utf8');
  assert.match(plist, /com\.agent-autoloop\.restart\./);
  assert.match(plist, /<key>AbandonProcessGroup<\/key><true\/>/);
  assert.match(plist, /<string>execute<\/string>/);
  const log = path.join(holder.tmpdir, `autoloop-restart-${operationId}.log`);
  assert.ok(plist.includes(`<key>StandardOutPath</key><string>${log}</string>`), plist);
  assert.ok(plist.includes(`<key>StandardErrorPath</key><string>${log}</string>`), plist);
  assert.ok(!plist.includes(restartDir(holder.root)), 'plist 内容不得引用运行目录作为交接暂存');
  await holder.done;
  assert.doesNotMatch(plist, /owner|secret|key<\/key><string>[a-z0-9]{20}/i);
});

test('cleanup removes the staged executor plist from LaunchAgents and the legacy state dir', async t => {
  const { root, home, adapter, calls } = darwinAdapter(t);
  const operationId = '12345678-1234-1234-1234-123456789abc';
  const staged = path.join(home, 'Library', 'LaunchAgents', 'com.agent-autoloop.restart.12345678.plist');
  const legacy = path.join(restartDir(root), 'com.agent-autoloop.restart.12345678.plist');
  mkdirSync(restartDir(root), { recursive: true });
  writeFileSync(staged, '<plist/>');
  writeFileSync(legacy, '<plist/>');
  await adapter.cleanup({ operationId });
  assert.equal(existsSync(staged), false);
  assert.equal(existsSync(legacy), false);
  assert.deepEqual(calls.at(-1), ['launchctl', 'bootout', 'gui/501/com.agent-autoloop.restart.12345678']);
});

// 2026-12-08 实证：bootstrap 失败时执行者永远不会来认领，记录却停在 handoff 等遗留锁超时，launchctl 的真实报错被吞掉。
test('a failed executor bootstrap records the real reason immediately and frees the gate', async t => {
  const { root, adapter } = darwinAdapter(t, { handlers: { launchctl: args => args[0] === 'bootstrap'
    ? Object.assign(new Error('exit 5'), { stderr: 'Bootstrapping failed: 5: Input/output error' }) : '' } });
  const manager = createRestartManager({ root, preflight: idle, handoff: adapter.handoff });
  await assert.rejects(manager.start({ target: 'console', requestId: 'request-1' }), /Input\/output error/);
  const record = await manager.byRequest('request-1');
  assert.equal(record.phase, 'failed');
  assert.equal(record.stage, 'handoff');
  assert.match(record.reason, /Input\/output error/);
  // 锁已随失败释放：再次发起不会被「另一项重启进行中」挡住（会再次走到 bootstrap 失败）。
  await assert.rejects(manager.start({ target: 'console', requestId: 'request-2' }), /Input\/output error/);
});

// 同实证：bootstrap 成功但执行者未认领时，立刻附执行者任务诊断落失败并释放锁，迟到的执行者不会再动作。
test('an unclaimed handoff fails fast with executor job diagnostics', async t => {
  const { root, adapter } = darwinAdapter(t, { handlers: { launchctl: args => args[0] === 'print' && args[1].includes('restart.') ? 'state = not running\n\tlast exit code = 78\n' : '' } });
  const operationId = '12345678-1234-1234-1234-123456789abc';
  mkdirSync(path.join(restartDir(root), 'active'), { recursive: true });
  writeFileSync(path.join(restartDir(root), `${operationId}.json`), JSON.stringify({ operationId, requestId: 'request-1', target: 'console', phase: 'handoff', createdAt: new Date().toISOString(), identity }));
  await assert.rejects(adapter.handoff({ operationId, identity }, { waitMs: 50 }), /未在时限内/);
  const record = await readRecord(root, operationId);
  assert.equal(record.phase, 'failed');
  assert.equal(record.stage, 'handoff');
  assert.match(record.reason, /last exit code = 78/);
  assert.equal(existsSync(path.join(restartDir(root), 'active')), false);
  // 迟到的执行者看到记录已终结，直接返回，不会认领也不会重启。
  const late = await runRestart({ root, operationId, deps: { graceMs: 0, escapeEvidence: async () => ({ ok: true }), preflight: idle, restart: async () => { throw new Error('不应重启'); }, verify: async () => ({ ok: true, pid: 1 }) } });
  assert.equal(late.phase, 'failed');
});

test('systemd handoff runs the executor in a separate transient user unit', async t => {
  const calls = [];
  const root = tempRoot(t);
  const adapter = createSystemAdapter({ root, config: { hubUrl: 'http://127.0.0.1:3350' }, consolePort: 50761, platform: 'linux', exec: fakeExec({}, calls) });
  mkdirSync(path.join(restartDir(root), 'active'), { recursive: true });
  await assert.rejects(adapter.handoff({ operationId: '12345678-1234-1234-1234-123456789abc' }, { waitMs: 50 }), /未在时限内/);
  assert.deepEqual(calls[0].slice(0, 4), ['systemd-run', '--user', '--collect', '--unit=agent-autoloop-restart-12345678']);
});

test('verify never reports success while the old process still answers', async t => {
  const { adapter } = darwinAdapter(t, { extra: { verifyTimeoutMs: 50, fetchImpl: async () => ({ ok: true }) } });
  const result = await adapter.verify('console', identity);
  assert.equal(result.ok, false);
  assert.match(result.reason, /超时/);
});

test('verify rejects a new listener that stays under a different supervision unit or directory', async t => {
  const { adapter } = darwinAdapter(t, { extra: { verifyTimeoutMs: 300, fetchImpl: async () => ({ ok: true }) }, handlers: {
    lsof: args => args.includes('-iTCP:50761') ? '100\n' : args.includes('cwd') ? 'n/elsewhere\n' : '',
  } });
  const result = await adapter.verify('console', { ...identity, pid: 99 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /超时.*不符/);
});

test('verify 认得出 lsof 在非 UTF-8 环境下转义的中文目录（2026-12-12 控制台重启实况）', async t => {
  // 执行者是 launchd 一次性任务，环境里没有 LANG：lsof 会把 /Volumes/Storage/auto调度 打成
  // \xe8\xb0\x83\xe5\xba\xa6 这种转义形式；直接与识别时读到的原样路径比较永远不等，
  // 于是「重启其实成功了」被判成不符，三次有界重试后整单记 failed（本次实况）。
  const { adapter } = darwinAdapter(t, { extra: { verifyTimeoutMs: 4000, fetchImpl: async () => ({ ok: true }) }, handlers: {
    lsof: args => args.includes('-iTCP:50761') ? '100\n' : args.includes('cwd') ? 'n/Volumes/Storage/auto\\xe8\\xb0\\x83\\xe5\\xba\\xa6\n' : '',
  } });
  const result = await adapter.verify('console', { ...identity, pid: 99, cwd: '/Volumes/Storage/auto调度' });
  assert.equal(result.ok, true, result.reason);
});

test('identify 在 lsof 转义时也读回真实目录', async t => {
  const { adapter } = darwinAdapter(t, { handlers: {
    lsof: args => args.includes('-iTCP:50761') ? '100\n' : args.includes('cwd') ? 'n/Volumes/Storage/auto\\xe8\\xb0\\x83\\xe5\\xba\\xa6\n' : '',
  } });
  const found = await adapter.identify('console');
  assert.equal(found.identity.cwd, '/Volumes/Storage/auto调度');
});

test('verify waits out a listener still registering with launchd/lsof (2026-12-10 事故)', async t => {
  // 重启后第一秒：pid 已换、launchctl 能查到单元，但 lsof 的 cwd 还读不到/仍是旧值；
  // 旧实现当场返回「不符」，外部重试遂反复重启（约 3 小时）。现在应继续等到一致再判成功。
  let cwdQueries = 0;
  const { adapter } = darwinAdapter(t, { extra: { verifyTimeoutMs: 4000, fetchImpl: async () => ({ ok: true }) }, handlers: {
    lsof: args => args.includes('-iTCP:50761') ? '100\n' : args.includes('cwd') ? (++cwdQueries === 1 ? 'p1\nn/elsewhere\n' : 'p1\nn/app\n') : '',
  } });
  const result = await adapter.verify('console', { ...identity, pid: 99 });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.pid, 100);
  assert.ok(cwdQueries >= 2, '应至少再查一次而不是首次不符就判死');
});

// —— 集成：宿主所在进程组被整组杀掉（模拟 launchd 停 job）——
const freePort = () => new Promise(resolve => { const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
async function waitFor(check, ms = 8000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(50)) { const value = await check(); if (value) return value; }
  return null;
}
async function startFake(t, mode) {
  // 先杀夹具进程组再删目录：after 钩子按注册顺序执行，分开注册会先删掉 service.pid 导致孤儿进程。
  const root = mkdtempSync(path.resolve('test-results/restart-'));
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve('test/fixtures/service-restart/fake-service.mjs'), String(port), root, mode], { detached: true, stdio: 'ignore' });
  child.unref();
  t.after(() => {
    try { process.kill(-Number(readFileSync(path.join(root, 'service.pid'), 'utf8')), 'SIGKILL'); } catch { /* gone */ }
    rmSync(root, { recursive: true, force: true });
  });
  assert.ok(await waitFor(() => fetch(`http://127.0.0.1:${port}/`).then(r => r.ok, () => false)), 'fake service up');
  return { root, port, oldPid: Number(readFileSync(path.join(root, 'service.pid'), 'utf8')) };
}

test('RED baseline: a sequential stop-then-start inside the host never reaches start', { skip: process.platform === 'win32' }, async t => {
  const { port } = await startFake(t, 'naive');
  await fetch(`http://127.0.0.1:${port}/restart`).catch(() => {});
  await sleep(1000);
  assert.equal(await fetch(`http://127.0.0.1:${port}/`).then(r => r.ok, () => false), false);
});

test('the detached executor completes the restart after the host and its group are killed', { skip: process.platform === 'win32' }, async t => {
  const { root, port, oldPid } = await startFake(t, 'safe');
  const accepted = await fetch(`http://127.0.0.1:${port}/restart`).then(r => r.json());
  assert.ok(['accepted', 'restarting', 'verifying', 'succeeded'].includes(accepted.phase));
  const done = await waitFor(async () => { const record = await readRecord(root, accepted.operationId); return ['succeeded', 'failed'].includes(record?.phase) && record; });
  assert.equal(done?.phase, 'succeeded', JSON.stringify(done));
  assert.notEqual(done.newPid, oldPid);
  assert.throws(() => process.kill(oldPid, 0));
  assert.equal(await fetch(`http://127.0.0.1:${port}/`).then(r => r.ok), true);
  assert.equal(await waitFor(() => !existsSync(path.join(restartDir(root), 'active'))), true, '执行者终结后应释放维护锁目录');
});

// —— 强制重启（2026-12-07 主人授权）：force 跳过空闲门禁，中断清单写入记录 ——
test('force 重启跳过空闲门禁：preflight 收到 force、记录带中断清单；非 force 照旧被拦', async t => {
  const root = tempRoot(t);
  const seen = [];
  const preflight = async (target, { force } = {}) => {
    seen.push(force);
    if (!force) return { ok: false, reason: '本机有 1 个会话正在执行或有待处理消息', items: ['会话「修 bug」（running）'] };
    return { ok: true, identity: { pid: 1, unit: 'u' }, interrupted: ['会话「修 bug」（running）'] };
  };
  const manager = createRestartManager({ root, preflight, handoff: async () => {} });
  const blocked = await manager.start({ target: 'console', requestId: crypto.randomUUID() });
  assert.equal(blocked.phase, 'blocked');
  assert.deepEqual(blocked.blockers, ['会话「修 bug」（running）'], '阻止时带出具体忙碌项');
  const forced = await manager.start({ target: 'console', requestId: crypto.randomUUID(), force: true });
  assert.equal(forced.phase, 'handoff');
  assert.equal(forced.force, true);
  assert.deepEqual(forced.interrupted, ['会话「修 bug」（running）'], '中断清单写入操作记录');
  assert.deepEqual(seen, [false, true], 'force 原样传给 preflight');
});

test('执行者停止前复查沿用记录的 force：强制操作复查不被空闲门禁拦回', async t => {
  const root = tempRoot(t);
  const operationId = crypto.randomUUID();
  const { writeFile: wf, mkdir: mk } = await import('node:fs/promises');
  await mk(path.join(root, 'service-restart', 'active'), { recursive: true }); // 执行者 claim 需要遗留锁目录在
  await wf(path.join(root, 'service-restart', `${operationId}.json`), JSON.stringify({
    operationId, requestId: crypto.randomUUID(), target: 'console', phase: 'handoff',
    createdAt: new Date().toISOString(), identity: { pid: 1, unit: 'u' }, force: true, interrupted: ['x'],
  }));
  const seen = [];
  let restarts = 0;
  await runRestart({ root, operationId, deps: {
    escapeEvidence: async () => ({ ok: true, detail: 'd' }),
    preflight: async (target, { force } = {}) => { seen.push(force); return { ok: true, identity: { pid: 1, unit: 'u' } }; },
    restart: async () => { restarts++; },
    verify: async () => ({ ok: true, pid: 2, detail: 'healthy' }),
    graceMs: 0,
  } });
  assert.deepEqual(seen, [true], '复查带上记录里的 force');
  assert.equal(restarts, 1);
});

test('judge* 给出具体忙碌项：run 编号与会话标题进入 items', () => {
  const hub = judgeHub({ runs: [{ id: 30759, state: 'claimed' }, { id: 30760, state: 'queued' }] });
  assert.equal(hub.idle, false);
  assert.deepEqual(hub.items, ['Hub run #30759（claimed）', 'Hub run #30760（queued）']);
  const dead = judgeHub(null);
  assert.equal(dead.idle, false);
  assert.ok(dead.items[0].includes('挂死'), 'Hub 读不到状态时明示可能挂死（强制重启主场景）');
  const sessions = judgeSessions([{ status: 'running', prompt: '修复登录页样式', id: 's1' }, { status: 'idle' }]);
  assert.equal(sessions.idle, false);
  assert.ok(sessions.items[0].includes('修复登录页样式'));
});

// —— 包装脚本单链、强制多进程审计合并与 verify 差异诊断（#874）——
test('包装脚本单链（jobPid -> listenerPid）在 force=false 空闲模式下允许重启 Hub 且 verify 成功', async t => {
  const hub = await fakeHub((req, res) => json(res, { runs: [] }));
  t.after(() => close(hub.server));
  const hubPort = new URL(hub.url).port;
  let phase = 'before';
  const { adapter } = darwinAdapter(t, {
    extra: { config: { hubUrl: hub.url, ownerKey: 'k' }, readSessions: () => [], verifyTimeoutMs: 4000, fetchImpl: async () => ({ ok: true }) },
    handlers: {
      lsof: args => {
        if (args.includes(`-iTCP:${hubPort}`)) return phase === 'before' ? '300\n' : '500\n';
        if (args.includes('cwd')) return 'p1\nn/app\n';
        return '';
      },
      ps: () => phase === 'before'
        ? '  1 0\n 290 1\n 300 290\n'
        : '  1 0\n 490 1\n 500 490\n',
      launchctl: args => args[0] === 'print' && args[1].endsWith('svc.hub')
        ? `\tpid = ${phase === 'before' ? 290 : 490}\n\tenvironment = {\n\t\tSECRET_TOKEN => super-secret-value\n\t}\n`
        : '',
    },
  });
  const found = await adapter.identify('hub');
  assert.equal(found.ok, true, found.reason);
  assert.deepEqual(found.identity, { target: 'hub', kind: 'launchd', pid: 300, unit: 'svc.hub', cwd: '/app' });
  const pre = await adapter.preflight('hub', { force: false });
  assert.equal(pre.ok, true, pre.reason);
  assert.equal(pre.interrupted, undefined);
  phase = 'after';
  const verified = await adapter.verify('hub', found.identity);
  assert.equal(verified.ok, true, verified.reason);
  assert.equal(verified.pid, 500);
});

test('Hub 单元含链外第 3 个子进程时 force=false 阻止、force=true 放行并把预检与复查链外进程均记入 interrupted', async t => {
  const hub = await fakeHub((req, res) => json(res, { runs: [] }));
  t.after(() => close(hub.server));
  const hubPort = new URL(hub.url).port;
  let psOut = '  1 0\n 290 1\n 300 290\n 301 300\n';
  const { root, adapter } = darwinAdapter(t, {
    extra: { config: { hubUrl: hub.url, ownerKey: 'k' }, readSessions: () => [] },
    handlers: {
      lsof: args => args.includes(`-iTCP:${hubPort}`) ? '300\n' : args.includes('cwd') ? 'p1\nn/app\n' : '',
      ps: () => psOut,
      launchctl: args => args[0] === 'print' && args[1].endsWith('svc.hub')
        ? '\tpid = 290\n\tenvironment = {\n\t\tSECRET_TOKEN => must-not-leak\n\t}\n'
        : '',
    },
  });
  // 非强制阻止（含链外分支进程 301）
  const blockedId = await adapter.identify('hub', { force: false });
  assert.equal(blockedId.ok, false);
  assert.match(blockedId.reason, /worker|其他进程/);
  assert.doesNotMatch(JSON.stringify(blockedId), /must-not-leak/);
  const blockedPre = await adapter.preflight('hub', { force: false });
  assert.equal(blockedPre.ok, false);

  // 两源空闲但存在链外进程：force=true 放行且 interrupted 记入 301
  const forcedId = await adapter.identify('hub', { force: true });
  assert.equal(forcedId.ok, true, forcedId.reason);
  assert.deepEqual(forcedId.extraPids, [301]);
  const forcedPre = await adapter.preflight('hub', { force: true });
  assert.equal(forcedPre.ok, true, forcedPre.reason);
  assert.ok(Array.isArray(forcedPre.interrupted) && forcedPre.interrupted.some(item => item.includes('301')), JSON.stringify(forcedPre));

  // 两源忙碌且同时存在链外进程：force=true 将在途 run、会话与链外子进程一并合入 interrupted
  const busyHub = await fakeHub((req, res) => json(res, { runs: [{ id: 77, state: 'claimed' }] }));
  t.after(() => close(busyHub.server));
  const busyPort = new URL(busyHub.url).port;
  const { adapter: busyAdapter } = darwinAdapter(t, {
    extra: { config: { hubUrl: busyHub.url, ownerKey: 'k' }, readSessions: () => [{ status: 'running', prompt: '处理中会话', id: 's-busy' }] },
    handlers: {
      lsof: args => args.includes(`-iTCP:${busyPort}`) ? '300\n' : args.includes('cwd') ? 'p1\nn/app\n' : '',
      ps: () => '  1 0\n 290 1\n 300 290\n 301 300\n',
      launchctl: args => args[0] === 'print' && args[1].endsWith('svc.hub') ? '\tpid = 290\n' : '',
    },
  });
  const busyForce = await busyAdapter.preflight('hub', { force: true });
  assert.equal(busyForce.ok, true, busyForce.reason);
  assert.ok(busyForce.interrupted.some(item => item.includes('#77')), JSON.stringify(busyForce.interrupted));
  assert.ok(busyForce.interrupted.some(item => item.includes('处理中会话')), JSON.stringify(busyForce.interrupted));
  assert.ok(busyForce.interrupted.some(item => item.includes('301')), JSON.stringify(busyForce.interrupted));

  // 全流程：start 写入 301，停服前复查新发现 302，两者去重合并写入操作记录
  const manager = createRestartManager({ root, preflight: adapter.preflight, handoff: async () => {} });
  const started = await manager.start({ target: 'hub', requestId: 'hub-force-1', force: true });
  assert.equal(started.phase, 'handoff');
  assert.ok(started.interrupted.some(item => item.includes('301')), JSON.stringify(started.interrupted));

  psOut = '  1 0\n 290 1\n 300 290\n 301 300\n 302 290\n';
  const done = await runRestart({
    root,
    operationId: started.operationId,
    deps: {
      graceMs: 0,
      escapeEvidence: async () => ({ ok: true, detail: 'isolated' }),
      preflight: adapter.preflight,
      restart: async () => {},
      verify: async () => ({ ok: true, pid: 500, detail: '控制台重连正常' }),
    },
  });
  assert.equal(done.phase, 'succeeded', JSON.stringify(done));
  const saved = await readRecord(root, started.operationId);
  assert.equal(saved.interrupted.filter(item => item.includes('301')).length, 1, '301 应去重只记一次');
  assert.equal(saved.interrupted.filter(item => item.includes('302')).length, 1, '停服前复查新发现的 302 应合并写入');
  assert.doesNotMatch(JSON.stringify(saved), /must-not-leak/, 'launchctl 环境变量不得写入操作记录');
});

test('force 合并 interrupted 去重上限 20 条且超出附等共 N 项计数', async t => {
  const root = tempRoot(t);
  const initial = Array.from({ length: 15 }, (_, i) => `Hub 监管单元链外子进程（PID ${400 + i}）`);
  const recheck = [
    ...initial.slice(10),
    ...Array.from({ length: 10 }, (_, i) => `Hub 监管单元链外子进程（PID ${500 + i}）`),
  ];
  let call = 0;
  const preflight = async (target, { force } = {}) => {
    assert.equal(force, true);
    call++;
    return { ok: true, identity: { target: 'hub', kind: 'launchd', pid: 300, unit: 'svc.hub', cwd: '/app' }, interrupted: call === 1 ? initial : recheck };
  };
  const manager = createRestartManager({ root, preflight, handoff: async () => {} });
  const started = await manager.start({ target: 'hub', requestId: 'hub-cap-1', force: true });
  assert.equal(started.interrupted.length, 15);
  const done = await runRestart({
    root,
    operationId: started.operationId,
    deps: {
      graceMs: 0,
      escapeEvidence: async () => ({ ok: true, detail: 'isolated' }),
      preflight,
      restart: async () => {},
      verify: async () => ({ ok: true, pid: 600, detail: 'ok' }),
    },
  });
  assert.equal(done.phase, 'succeeded');
  const saved = await readRecord(root, started.operationId);
  const realItems = saved.interrupted.filter(item => !/等共\s*\d+\s*项/.test(item));
  const summary = saved.interrupted.find(item => /等共\s*25\s*项/.test(item));
  assert.equal(realItems.length, 20, `应最多保留 20 条真实项，实际 ${realItems.length}`);
  assert.ok(summary, `超出 20 条应附等共 25 项说明：${JSON.stringify(saved.interrupted)}`);
});

test('force=true 绝不放宽多监听进程、未知监管单元或非本机 Hub 校验', async t => {
  const multi = darwinAdapter(t, { handlers: { lsof: args => args.includes('-iTCP:3350') ? '300\n301\n' : '' } });
  const multiRes = await multi.adapter.identify('hub', { force: true });
  assert.equal(multiRes.ok, false);
  assert.match(multiRes.reason, /多个监听进程/);

  const unknown = darwinAdapter(t, { handlers: { launchctl: () => '' } });
  const unknownRes = await unknown.adapter.identify('hub', { force: true });
  assert.equal(unknownRes.ok, false);
  assert.match(unknownRes.reason, /未找到唯一/);

  const remote = createSystemAdapter({ root: tempRoot(t), config: { hubUrl: 'https://hub.example.com' }, consolePort: 50761, platform: 'darwin', exec: fakeExec({}, []) });
  const remoteRes = await remote.identify('hub', { force: true });
  assert.equal(remoteRes.ok, false);
  assert.match(remoteRes.reason, /不是本机/);
});

test('verify 单元或目录不符时错误原因明确包含期望与实际的 unit/cwd/pid', async t => {
  const cwdMismatch = darwinAdapter(t, {
    extra: { verifyTimeoutMs: 300, fetchImpl: async () => ({ ok: true }) },
    handlers: { lsof: args => args.includes('-iTCP:50761') ? '100\n' : args.includes('cwd') ? 'n/elsewhere\n' : '' },
  });
  const r1 = await cwdMismatch.adapter.verify('console', { ...identity, pid: 99 });
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /期望\s*\(unit=svc\.console,\s*cwd=\/app,\s*旧pid=99\)\s*vs\s*实际\s*\(unit=svc\.console,\s*cwd=\/elsewhere,\s*新pid=100\)/);

  const unitMismatch = darwinAdapter(t, {
    extra: { verifyTimeoutMs: 300, fetchImpl: async () => ({ ok: true }) },
    handlers: {
      launchctl: args => args[0] === 'print' && args[1].endsWith('other') ? '\tpid = 100\n' : '',
    },
  });
  const r2 = await unitMismatch.adapter.verify('console', { ...identity, pid: 99 });
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /期望\s*\(unit=svc\.console,\s*cwd=\/app,\s*旧pid=99\)\s*vs\s*实际\s*\(unit=other,\s*cwd=\/app,\s*新pid=100\)/);
});
