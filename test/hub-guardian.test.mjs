import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  LIMITS, buildLaunchdPlist, decide, discoverHubUnit, parseFreePct, parsePressureLevel,
  probeHub, readMemoryPressure, restartHub, runOnce, settle,
} from '../scripts/hub-guardian.mjs';

const T0 = Date.parse('2026-12-27T06:30:00Z');
const MIN = 60 * 1000;

test('decide: 健康即清零；第一次不可用只记疑似，连续 2 轮才拉起', () => {
  const first = decide(null, { hub: 'down', reason: 'ECONNREFUSED', pressure: 'normal' }, T0);
  assert.equal(first.action, 'none');
  assert.equal(first.state.phase, 'suspect');
  assert.equal(first.state.fails, 1);

  const second = decide(first.state, { hub: 'down', reason: 'ECONNREFUSED', pressure: 'normal' }, T0 + MIN);
  assert.equal(second.action, 'restart');
  assert.equal(second.state.attempts, 1);
  assert.equal(second.state.nextAttemptAt, T0 + MIN + LIMITS.baseCooldownMs);

  const recovered = decide(second.state, { hub: 'healthy', reason: 'healthz ok' }, T0 + 2 * MIN);
  assert.equal(recovered.action, 'none');
  assert.equal(recovered.state.phase, 'healthy');
  assert.equal(recovered.state.fails, 0);
  assert.equal(recovered.state.attempts, 0);
  assert.match(recovered.actions[0].message, /恢复/);
});

test('decide: 内存压力 warn/critical/unknown 时等待，恢复正常后的下一轮立即拉起', () => {
  let state = { fails: 0, attempts: 0, nextAttemptAt: 0, phase: 'unknown' };
  for (const [index, pressure] of ['warn', 'critical', 'unknown'].entries()) {
    const out = decide(state, { hub: 'down', reason: 'down', pressure, pressureReason: `原因-${pressure}` }, T0);
    assert.equal(out.action, 'none', pressure);
    assert.equal(out.state.phase, 'memory-wait');
    if (index === 0) assert.match(out.actions[0].message, /暂不拉起/);
    else assert.equal(out.actions.length, 0, '同一等待状态不重复刷日志');
    state = out.state;
  }
  const before = state.fails;
  const restored = decide(state, { hub: 'down', reason: 'down', pressure: 'normal', pressureReason: '内存压力 normal，空闲 71%' }, T0 + MIN);
  assert.equal(restored.action, 'restart');
  assert.equal(restored.state.attempts, 1);
  assert.ok(before >= LIMITS.failThreshold, '等待期间持续累计不可用轮次，内存恢复后无需重新等 2 轮');
});

test('decide: 维护锁与暂停文件优先于拉起', () => {
  const ready = { fails: 5, attempts: 0, nextAttemptAt: 0, phase: 'suspect' };
  for (const flag of [{ maintenance: true }, { paused: true }]) {
    const out = decide(ready, { hub: 'down', reason: 'down', pressure: 'normal', ...flag }, T0);
    assert.equal(out.action, 'none');
    assert.ok(['maintenance', 'paused'].includes(out.state.phase));
  }
});

test('decide: 失败后按 1m→2m→4m→8m→15m 退避，封顶 15 分钟且不熔断', () => {
  let state = { fails: 5, attempts: 0, nextAttemptAt: 0, phase: 'suspect' };
  let at = T0;
  const waits = [];
  for (let i = 1; i <= 6; i += 1) {
    const out = decide(state, { hub: 'down', reason: 'down', pressure: 'normal' }, at);
    assert.equal(out.action, 'restart');
    assert.equal(out.state.attempts, i);
    waits.push(out.state.nextAttemptAt - at);
    state = settle(out.state, { ok: false, reason: '拉起失败' }, at);
    at = out.state.nextAttemptAt;
  }
  assert.deepEqual(waits, [1 * MIN, 2 * MIN, 4 * MIN, 8 * MIN, 15 * MIN, 15 * MIN]);
});

test('decide: 冷却期内不动手', () => {
  const first = decide({ fails: 5, attempts: 0, nextAttemptAt: 0, phase: 'suspect' }, { hub: 'down', reason: 'down', pressure: 'normal' }, T0);
  const cooling = decide(settle(first.state, { ok: false, reason: 'x' }, T0), { hub: 'down', reason: 'down', pressure: 'normal' }, T0 + 30 * 1000);
  assert.equal(cooling.action, 'none');
  assert.equal(cooling.state.phase, 'cooldown');
});

test('parsePressureLevel / parseFreePct: 只认明确读数，异常返回 null', () => {
  assert.equal(parsePressureLevel('1\n'), 'normal');
  assert.equal(parsePressureLevel('2'), 'warn');
  assert.equal(parsePressureLevel('4'), 'critical');
  assert.equal(parsePressureLevel('9'), null);
  assert.equal(parsePressureLevel('abc'), null);
  assert.equal(parseFreePct('The system has ...\nSystem-wide memory free percentage: 71%\n'), 71);
  assert.equal(parseFreePct('no percentage'), null);
});

test('readMemoryPressure: 内核 normal + 空闲达标才判 normal；空闲过低降为 warn；读数失败判 unknown', async () => {
  const okExec = async (file, args) => {
    if (args[0] === '-n') return '1\n';
    if (args[0] === '-Q') return 'System-wide memory free percentage: 72%\n';
    throw new Error(`unexpected ${file} ${args.join(' ')}`);
  };
  assert.equal((await readMemoryPressure({ exec: okExec })).pressure, 'normal');

  const lowFree = async (file, args) => (args[0] === '-n' ? '1\n' : 'System-wide memory free percentage: 5%\n');
  const low = await readMemoryPressure({ exec: lowFree });
  assert.equal(low.pressure, 'warn');
  assert.match(low.reason, /5%/);

  const critical = await readMemoryPressure({ exec: async () => '4\n' });
  assert.equal(critical.pressure, 'critical');

  const broken = await readMemoryPressure({ exec: async () => { throw new Error('boom'); } });
  assert.equal(broken.pressure, 'unknown');

  const noFreePct = async (file, args) => (args[0] === '-n' ? '1\n' : 'garbage');
  assert.equal((await readMemoryPressure({ exec: noFreePct })).pressure, 'unknown', '空闲率读不到时 fail closed');
});

test('probeHub: 仅回环地址且 healthz ok=true 才算在线', async () => {
  assert.equal((await probeHub('http://127.0.0.1:50494', { fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }) })).hub, 'healthy');
  assert.equal((await probeHub('http://127.0.0.1:50494', { fetchImpl: async () => new Response('no', { status: 502 }) })).hub, 'down');
  assert.equal((await probeHub('http://127.0.0.1:50494', { fetchImpl: async () => new Response(JSON.stringify({ ok: false }), { status: 200 }) })).hub, 'down');
  assert.equal((await probeHub('http://127.0.0.1:50494', { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } })).hub, 'down');
  let called = false;
  const remote = await probeHub('http://10.0.0.5:50494', { fetchImpl: async () => { called = true; return new Response('{}'); } });
  assert.equal(remote.hub, 'down');
  assert.equal(called, false);
});

test('discoverHubUnit: 按参数与运行目录匹配，坏 plist 跳过，多候选拒绝猜测', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hub-guardian-unit-'));
  try {
    const hub = { Label: 'agent-autoloop-04a4eb79', ProgramArguments: ['/wrapper.sh', '/node', '/root/app/bin/agent-autoloop.ts', 'up'], EnvironmentVariables: { AGENT_AUTOLOOP_HOME: '/root' } };
    const other = { Label: 'agent-autoloop-other', ProgramArguments: ['/node', '/other/app/bin/agent-autoloop.ts', 'up'], EnvironmentVariables: { AGENT_AUTOLOOP_HOME: '/other' } };
    const unrelated = { Label: 'ai.local.something', ProgramArguments: ['/node', '/x/server.mjs'] };
    writeFileSync(path.join(dir, 'agent-autoloop-04a4eb79.plist'), 'x');
    writeFileSync(path.join(dir, 'agent-autoloop-other.plist'), 'x');
    writeFileSync(path.join(dir, 'ai.local.something.plist'), 'x');
    writeFileSync(path.join(dir, 'broken.plist'), '["not","a","dict"]');
    const table = {
      [path.join(dir, 'agent-autoloop-04a4eb79.plist')]: JSON.stringify(hub),
      [path.join(dir, 'agent-autoloop-other.plist')]: JSON.stringify(other),
      [path.join(dir, 'ai.local.something.plist')]: JSON.stringify(unrelated),
    };
    const exec = async (_file, args) => {
      const target = args.at(-1);
      if (!(target in table)) throw new Error('Could not parse plist');
      return table[target];
    };
    const found = await discoverHubUnit({ home: '/root', launchAgentsDir: dir, exec });
    assert.deepEqual(found, { ok: true, label: 'agent-autoloop-04a4eb79', plist: path.join(dir, 'agent-autoloop-04a4eb79.plist') });

    const ambiguous = await discoverHubUnit({ home: undefined, launchAgentsDir: dir, exec });
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.reason, /多个/);

    const missing = await discoverHubUnit({ home: '/nobody', launchAgentsDir: dir, exec });
    assert.equal(missing.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restartHub: 已加载任务走 kickstart（有 pid 才 -k），未加载先校验 plist 再 bootstrap', async () => {
  const calls = [];
  const unit = { label: 'agent-autoloop-test', plist: '/tmp/agent-autoloop-test.plist' };
  const loaded = async (file, args) => {
    calls.push([path.basename(file), ...args]);
    if (args[0] === 'print') return 'pid = 4321\n';
    return '';
  };
  const ok = await restartHub(unit, { uid: 501, exec: loaded, health: async () => ({ hub: 'healthy', reason: 'healthz ok' }) });
  assert.equal(ok.ok, true);
  assert.deepEqual(calls, [['launchctl', 'print', 'gui/501/agent-autoloop-test'], ['launchctl', 'kickstart', '-k', 'gui/501/agent-autoloop-test']]);

  calls.length = 0;
  const loadedIdle = async (file, args) => {
    calls.push([path.basename(file), ...args]);
    if (args[0] === 'print') return 'state = spawn scheduled\n';
    return '';
  };
  await restartHub(unit, { uid: 501, exec: loadedIdle, health: async () => ({ hub: 'healthy', reason: 'ok' }) });
  assert.deepEqual(calls[1], ['launchctl', 'kickstart', 'gui/501/agent-autoloop-test']);

  calls.length = 0;
  let probes = 0;
  const notLoaded = async (file, args) => {
    calls.push([path.basename(file), ...args]);
    if (args[0] === 'print') throw new Error('Could not find service');
    if (args[0] === '-lint') return 'plist: OK';
    return '';
  };
  const booted = await restartHub(unit, {
    uid: 501, exec: notLoaded, sleep: async () => {},
    health: async () => (++probes >= 2 ? { hub: 'healthy', reason: 'ok' } : { hub: 'down', reason: '尚未监听' }),
  });
  assert.equal(booted.ok, true);
  assert.deepEqual(calls, [
    ['launchctl', 'print', 'gui/501/agent-autoloop-test'],
    ['plutil', '-lint', '/tmp/agent-autoloop-test.plist'],
    ['launchctl', 'bootstrap', 'gui/501', '/tmp/agent-autoloop-test.plist'],
  ]);

  calls.length = 0;
  const invalidPlist = async (file, args) => {
    calls.push([path.basename(file), ...args]);
    if (args[0] === 'print') throw new Error('Could not find service');
    if (args[0] === '-lint') throw new Error('Unexpected character [');
    return '';
  };
  await assert.rejects(() => restartHub(unit, { uid: 501, exec: invalidPlist, health: async () => ({ hub: 'healthy', reason: 'ok' }) }), /plist 校验失败/);
  assert.equal(calls.some(call => call[1] === 'bootstrap'), false);
});

test('restartHub: 拉起后健康检查超时判失败', async () => {
  const unit = { label: 'agent-autoloop-test', plist: '/tmp/x.plist' };
  const out = await restartHub(unit, {
    uid: 501, verifyTimeoutMs: 0,
    exec: async () => 'pid = 1\n',
    health: async () => ({ hub: 'down', reason: 'healthz 不可达' }),
  });
  assert.equal(out.ok, false);
  assert.match(out.reason, /健康检查未通过/);
});

test('restartHub: 真正动作前 guard 返回 false 时放弃本轮拉起', async () => {
  const calls = [];
  const out = await restartHub({ label: 'agent-autoloop-test', plist: '/tmp/x.plist' }, {
    uid: 501,
    exec: async (file, args) => { calls.push([path.basename(file), ...args]); return 'pid = 1\n'; },
    guard: () => false,
    health: async () => ({ hub: 'healthy', reason: 'ok' }),
  });
  assert.equal(out.ok, false);
  assert.match(out.reason, /维护锁/);
  assert.equal(calls.some(call => call[1] === 'kickstart'), false);
});

function tempHome() {
  const home = mkdtempSync(path.join(tmpdir(), 'hub-guardian-home-'));
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:50494' }));
  return home;
}

test('runOnce: 内存未恢复不拉起；恢复后第 2 轮拉起成功并记日志；维护锁与暂停文件跳过', async () => {
  const home = tempHome();
  try {
    let restarts = 0;
    let pressure = 'warn';
    const deps = {
      probeHub: async () => ({ hub: 'down', reason: 'healthz 不可达' }),
      readMemoryPressure: async () => ({ pressure, reason: `内存 ${pressure}` }),
      discoverHubUnit: async () => ({ ok: true, label: 'agent-autoloop-test', plist: '/tmp/hub.plist' }),
      restartHub: async unit => { restarts += 1; assert.equal(unit.label, 'agent-autoloop-test'); return { ok: true, reason: 'healthz ok' }; },
    };
    const waiting = await runOnce({ home, now: () => T0, deps });
    assert.equal(waiting.action, 'none');
    assert.equal(waiting.state.phase, 'memory-wait');
    assert.equal(restarts, 0);

    pressure = 'normal';
    const first = await runOnce({ home, now: () => T0 + MIN, deps });
    assert.equal(first.action, 'restart');
    assert.equal(first.state.phase, 'healthy');
    assert.equal(restarts, 1);
    const state = JSON.parse(readFileSync(path.join(home, 'hub-guardian-state.json'), 'utf8'));
    assert.equal(state.phase, 'healthy');
    const log = readFileSync(path.join(home, 'logs', 'hub-guardian.log'), 'utf8');
    assert.match(log, /暂不拉起/);
    assert.match(log, /拉起成功/);

    mkdirSync(path.join(home, 'service-restart', 'active'), { recursive: true });
    const locked = await runOnce({ home, now: () => T0 + 2 * MIN, deps });
    assert.equal(locked.action, 'none');
    assert.equal(locked.state.phase, 'maintenance');

    rmSync(path.join(home, 'service-restart'), { recursive: true, force: true });
    writeFileSync(path.join(home, 'hub-guardian-paused'), '');
    const paused = await runOnce({ home, now: () => T0 + 3 * MIN, deps });
    assert.equal(paused.action, 'none');
    assert.equal(paused.state.phase, 'paused');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runOnce: 拉起失败记录原因并进入冷却，到期后重试', async () => {
  const home = tempHome();
  try {
    let restarts = 0;
    let stateDuringRestart = null;
    const deps = {
      probeHub: async () => ({ hub: 'down', reason: 'healthz 不可达' }),
      readMemoryPressure: async () => ({ pressure: 'normal', reason: 'ok' }),
      discoverHubUnit: async () => ({ ok: true, label: 'agent-autoloop-test', plist: '/tmp/hub.plist' }),
      restartHub: async () => {
        restarts += 1;
        stateDuringRestart = JSON.parse(readFileSync(path.join(home, 'hub-guardian-state.json'), 'utf8'));
        return { ok: false, reason: 'boom' };
      },
    };
    const first = await runOnce({ home, now: () => T0, deps });
    assert.equal(first.action, 'none');
    assert.equal(first.state.phase, 'suspect');
    assert.equal(restarts, 0);
    const attempt = await runOnce({ home, now: () => T0 + MIN, deps });
    assert.equal(attempt.action, 'restart');
    assert.equal(attempt.state.phase, 'cooldown');
    assert.equal(attempt.state.lastError, 'boom');
    assert.equal(restarts, 1);
    assert.equal(stateDuringRestart.phase, 'restarting', '执行拉起前先落盘 attempts/nextAttemptAt，防止重叠实例重复拉起');
    assert.equal(stateDuringRestart.attempts, 1);
    assert.ok(stateDuringRestart.nextAttemptAt > T0 + MIN);
    const cooling = await runOnce({ home, now: () => T0 + MIN + 30 * 1000, deps });
    assert.equal(cooling.action, 'none');
    assert.equal(restarts, 1);
    const retry = await runOnce({ home, now: () => T0 + 2 * MIN + 1, deps });
    assert.equal(retry.action, 'restart');
    assert.equal(retry.state.attempts, 2);
    assert.equal(restarts, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runOnce: 配置缺失时 blocked 且不探测 Hub，重复巡检不刷日志', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'hub-guardian-empty-'));
  try {
    let probed = false;
    const deps = { probeHub: async () => { probed = true; return { hub: 'healthy' }; } };
    const out = await runOnce({ home, now: () => T0, deps });
    assert.equal(out.action, 'blocked');
    assert.equal(probed, false);
    assert.equal(out.state.phase, 'blocked');
    const logFile = path.join(home, 'logs', 'hub-guardian.log');
    assert.equal(readFileSync(logFile, 'utf8').trim().split('\n').length, 1);
    const again = await runOnce({ home, now: () => T0 + MIN, deps });
    assert.equal(again.messages.length, 0);
    assert.equal(readFileSync(logFile, 'utf8').trim().split('\n').length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runOnce: 扫描期间出现维护锁时放弃拉起且不执行 kickstart', async () => {
  const home = tempHome();
  try {
    const calls = [];
    const deps = {
      probeHub: async () => ({ hub: 'down', reason: 'healthz 不可达' }),
      readMemoryPressure: async () => ({ pressure: 'normal', reason: 'ok' }),
      discoverHubUnit: async () => {
        mkdirSync(path.join(home, 'service-restart', 'active'), { recursive: true });
        return { ok: true, label: 'agent-autoloop-test', plist: '/tmp/hub.plist' };
      },
      exec: async (file, args) => { calls.push([path.basename(file), ...args]); return 'pid = 9\n'; },
      uid: 501,
      sleep: async () => {},
    };
    await runOnce({ home, now: () => T0, deps });
    const attempt = await runOnce({ home, now: () => T0 + MIN, deps });
    assert.equal(attempt.action, 'restart');
    assert.equal(attempt.state.phase, 'cooldown');
    assert.match(attempt.state.lastError, /维护锁/);
    assert.equal(calls.some(call => call[1] === 'kickstart'), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runOnce: 扫描期间出现暂停文件时同样放弃拉起', async () => {
  const home = tempHome();
  try {
    const calls = [];
    const deps = {
      probeHub: async () => ({ hub: 'down', reason: 'healthz 不可达' }),
      readMemoryPressure: async () => ({ pressure: 'normal', reason: 'ok' }),
      discoverHubUnit: async () => {
        writeFileSync(path.join(home, 'hub-guardian-paused'), '');
        return { ok: true, label: 'agent-autoloop-test', plist: '/tmp/hub.plist' };
      },
      exec: async (file, args) => { calls.push([path.basename(file), ...args]); return 'pid = 9\n'; },
      uid: 501,
      sleep: async () => {},
    };
    await runOnce({ home, now: () => T0, deps });
    const attempt = await runOnce({ home, now: () => T0 + MIN, deps });
    assert.equal(attempt.action, 'restart');
    assert.equal(attempt.state.phase, 'cooldown');
    assert.match(attempt.state.lastError, /暂停/);
    assert.equal(calls.some(call => call[1] === 'kickstart'), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('buildLaunchdPlist: 定时单次运行、RunAtLoad、带 AGENT_AUTOLOOP_HOME 与 /tmp 日志', () => {
  const text = buildLaunchdPlist({ scriptPath: '/repo/scripts/hub-guardian.mjs', home: '/state/home' });
  assert.match(text, /<key>Label<\/key><string>ai\.local\.autoloop-hub-guardian<\/string>/);
  assert.match(text, /<key>StartInterval<\/key><integer>60<\/integer>/);
  assert.match(text, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(text, /<key>AGENT_AUTOLOOP_HOME<\/key><string>\/state\/home<\/string>/);
  assert.match(text, /<string>\/tmp\/autoloop-hub-guardian\.log<\/string>/);
  assert.throws(() => buildLaunchdPlist({ scriptPath: 'relative.mjs', home: '/x' }), /绝对路径/);
});
