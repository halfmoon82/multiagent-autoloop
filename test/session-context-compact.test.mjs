// 会话上下文窗口与手动压缩（Spec §1.2 / §2.3 / §3）单元 + 集成测试：
// - session-context.mjs 纯函数单一权威：窗口解析、颜色分级、调度 applicable:false、decideManualCompact 错误契约
// - SchedulingSessionManager 集成：ACP usage_update / Codex token_count 实时采集、billion-context 接线注入与降级不阻塞、compactSession 双路径分流
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  COMPACT_ERROR_CODES,
  CONTEXT_SOURCES,
  MODEL_CONTEXT_WINDOWS,
  NATIVE_COMPACT_HOSTS,
  SessionContextError,
  buildContextUsage,
  buildPluginFoldPrompt,
  contextLevelFor,
  contextUsageFromAcpUpdate,
  decideManualCompact,
  normalizeContextUsage,
  resolveCompactMode,
  resolveModelContextWindow,
} from '../src/session-context.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fixtureProject } from './session-project-fixture.mjs';

const jsonLine = value => `${JSON.stringify(value)}\n`;

// 假 ACP 子进程：支持按需注入 session/update 通知（usage_update / token_count），prompt 轮按 replyDelay 延迟回包。
function createFakeAcp({ replyDelay = 5, getReply = () => '收到。' } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const sentPrompts = [];
  const proc = { stdin, stdout, stderr, pid: 4242, kill() { stdout.end(); } };
  let buffer = '';
  const respond = (request, result) => stdout.write(jsonLine({ jsonrpc: '2.0', id: request.id, result }));
  stdin.on('data', chunk => {
    buffer += chunk.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const request = JSON.parse(line);
      if (request.method === 'initialize') {
        respond(request, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { prompt: true } }, agentInfo: { name: 'fake-codex', version: '0' } });
      } else if (request.method === 'session/new') {
        respond(request, { sessionId: 'fake-session' });
      } else if (request.method === 'session/set_mode') {
        respond(request, {});
      } else if (request.method === 'session/set_config_option') {
        respond(request, { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] });
      } else if (request.method === 'session/prompt') {
        const text = request.params.prompt.map(block => block.text || '').join('');
        sentPrompts.push(text);
        const reply = String(getReply(text) ?? '');
        setTimeout(() => {
          if (stdout.writableEnded) return;
          if (reply) {
            stdout.write(jsonLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } }));
          }
          respond(request, { stopReason: 'end_turn' });
        }, replyDelay);
      } else if (request.method === '_session/steering') {
        respond(request, {});
      } else if (request.method === 'session/close' || request.method === 'session/cancel') {
        respond(request, {});
      }
    }
  });
  const notify = update => stdout.write(jsonLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update } }));
  const notifyMethod = (method, params) => stdout.write(jsonLine({ jsonrpc: '2.0', method, params: { sessionId: 'fake-session', ...params } }));
  return { proc, sentPrompts, notify, notifyMethod };
}

async function waitFor(predicate, timeout = 3000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待条件超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function makeManager(root, { spawnFn, ...extra } = {}) {
  return new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false, ...extra,
    ...(spawnFn ? { spawnFn } : {}) });
}

// ---------------------------------------------------------------------------
// session-context.mjs 纯函数（Spec §1.2 / §2.3 / §3 单一权威）
// ---------------------------------------------------------------------------

test('resolveModelContextWindow：已知模型族命中窗口，未知模型诚实置 null', () => {
  assert.equal(resolveModelContextWindow('claude-sonnet-4-5-20250929'), 200_000);
  assert.equal(resolveModelContextWindow('gemini-1.5-pro'), 2_000_000);
  assert.equal(resolveModelContextWindow('gemini-2.5-pro'), 1_048_576);
  // 最长键优先：gpt-4o 不能抢走 gpt-4 的 8k 窗口
  assert.equal(resolveModelContextWindow('gpt-4o-mini'), MODEL_CONTEXT_WINDOWS['gpt-4o']);
  assert.equal(resolveModelContextWindow('gpt-4-turbo'), 128_000);
  // claude 1M 长上下文变体显式覆盖
  assert.equal(resolveModelContextWindow('claude-sonnet-4[1m]'), 1_000_000);
  // 未知模型绝不编造
  assert.equal(resolveModelContextWindow('qwen4-35b-a3b-ultra'), null);
  assert.equal(resolveModelContextWindow(''), null);
  assert.equal(resolveModelContextWindow(null), null);
});

test('contextLevelFor：null→unknown，<0.60 green，[0.60,0.80) orange，>=0.80 red', () => {
  assert.equal(contextLevelFor(null), 'unknown');
  assert.equal(contextLevelFor(undefined), 'unknown');
  assert.equal(contextLevelFor(true), 'unknown');
  assert.equal(contextLevelFor(-0.1), 'unknown');
  assert.equal(contextLevelFor(0.59), 'green');
  assert.equal(contextLevelFor(0.6), 'orange');
  assert.equal(contextLevelFor(0.79), 'orange');
  assert.equal(contextLevelFor(0.8), 'red');
  assert.equal(contextLevelFor(1), 'red');
});

test('normalizeContextUsage：绿/橙/红三档与字段归一（别名、percent、source）', () => {
  const fixedNow = new Date('2026-12-27T00:00:00.000Z');
  const green = normalizeContextUsage({ sessionKind: 'userSession', sessionId: 's1', usedTokens: 50_000, windowTokens: 100_000, now: fixedNow });
  assert.equal(green.applicable, true);
  assert.equal(green.level, 'green');
  assert.equal(green.percent, 50);
  assert.equal(green.ratio, 0.5);
  const orange = normalizeContextUsage({ sessionKind: 'userSession', sessionId: 's1', used: 65_000, size: 100_000, source: CONTEXT_SOURCES.ACP_USAGE_UPDATE });
  assert.equal(orange.level, 'orange');
  assert.equal(orange.source, CONTEXT_SOURCES.ACP_USAGE_UPDATE);
  const red = normalizeContextUsage({ sessionKind: 'designSession', sessionId: 's2', usedTokens: 170_000, windowTokens: 200_000 });
  assert.equal(red.level, 'red');
  assert.equal(red.percent, 85);
  // buildContextUsage 是同一权威入口
  assert.deepEqual(buildContextUsage({ sessionKind: 'userSession', sessionId: 's1', usedTokens: 50_000, windowTokens: 100_000, now: fixedNow }), green);
});

test('normalizeContextUsage：未知模型只置 windowTokens/ratio null，已用量诚实保留', () => {
  const usage = normalizeContextUsage({ sessionKind: 'userSession', sessionId: 's1', usedTokens: 12_345, model: 'qwen4-35b-a3b-ultra' });
  assert.equal(usage.applicable, true);
  assert.equal(usage.usedTokens, 12_345);
  assert.equal(usage.windowTokens, null);
  assert.equal(usage.ratio, null);
  assert.equal(usage.level, 'unknown');
  // 已知模型但无显式窗口时按模型解析
  const known = normalizeContextUsage({ sessionKind: 'userSession', sessionId: 's1', usedTokens: 100_000, model: 'claude-sonnet-4' });
  assert.equal(known.windowTokens, 200_000);
  assert.equal(known.level, 'green');
});

test('normalizeContextUsage：调度会话（kind 与 session.hub 前缀）恒 { applicable: false }', () => {
  assert.deepEqual(normalizeContextUsage({ sessionKind: 'scheduling', sessionId: 'x', usedTokens: 1, windowTokens: 2 }), { applicable: false });
  assert.deepEqual(normalizeContextUsage({ sessionKind: 'hub', sessionId: 'x' }), { applicable: false });
  assert.deepEqual(normalizeContextUsage({ sessionKind: 'session.hub', sessionId: 'x' }), { applicable: false });
  assert.deepEqual(normalizeContextUsage({ sessionKind: 'userSession', sessionId: 'session.hub.9f', usedTokens: 1 }), { applicable: false });
});

test('compactMode 分流：接线→plugin-fold，原生宿主→native，其余→unsupported', () => {
  assert.equal(resolveCompactMode({ pluginWired: true, host: 'codex' }), 'plugin-fold');
  for (const host of NATIVE_COMPACT_HOSTS) assert.equal(resolveCompactMode({ host }), 'native');
  assert.equal(resolveCompactMode({ host: 'workbuddy' }), 'unsupported');
  // PR #1619 复审：接线后的 WorkBuddy 走 plugin-fold，任何情况不假装原生 /compact
  assert.equal(resolveCompactMode({ host: 'workbuddy', pluginWired: true }), 'plugin-fold');
  assert.equal(resolveCompactMode({}), 'unsupported');
  const wired = normalizeContextUsage({ sessionKind: 'userSession', sessionId: 's', pluginWired: true, host: 'codex' });
  assert.equal(wired.compactMode, 'plugin-fold');
  assert.equal(wired.compactSupported, true);
});

test('buildPluginFoldPrompt：中英文折叠指令都指向 compress 工具且禁用原生 /compact', () => {
  const zh = buildPluginFoldPrompt({});
  assert.match(zh, /compress 工具/);
  assert.match(zh, /不要改用宿主原生 \/compact/);
  const en = buildPluginFoldPrompt({ language: 'en' });
  assert.match(en, /compress/i);
  assert.match(en, /Do not summarize with the host-native \/compact/);
});

test('decideManualCompact：四类错误码契约（NOT_APPLICABLE / SESSION_CLOSED / SESSION_BUSY / UNSUPPORTED）', async () => {
  await assert.rejects(async () => decideManualCompact({ sessionKind: 'scheduling', sessionId: 's' }),
    error => error instanceof SessionContextError && error.code === COMPACT_ERROR_CODES.NOT_APPLICABLE && error.status === 400);
  await assert.rejects(async () => decideManualCompact({ sessionKind: 'userSession', sessionId: 'session.hub.1' }),
    error => error.code === COMPACT_ERROR_CODES.NOT_APPLICABLE);
  await assert.rejects(async () => decideManualCompact({ sessionKind: 'userSession', sessionId: 's', status: 'closed', host: 'codex' }),
    error => error.code === COMPACT_ERROR_CODES.SESSION_CLOSED && error.status === 409);
  await assert.rejects(async () => decideManualCompact({ sessionKind: 'userSession', sessionId: 's', status: 'closing', host: 'codex' }),
    error => error.code === COMPACT_ERROR_CODES.SESSION_CLOSED);
  await assert.rejects(async () => decideManualCompact({ sessionKind: 'userSession', sessionId: 's', busy: true, host: 'codex' }),
    error => error.code === COMPACT_ERROR_CODES.SESSION_BUSY && error.status === 409);
  await assert.rejects(async () => decideManualCompact({ sessionKind: 'userSession', sessionId: 's', host: 'workbuddy' }),
    error => error.code === COMPACT_ERROR_CODES.UNSUPPORTED && error.status === 400);
});

test('decideManualCompact：双路径分流（plugin-fold 附折叠指令 / native 发 /compact），usage.compactMode 优先', () => {
  const folded = decideManualCompact({ sessionKind: 'userSession', sessionId: 's', pluginWired: true, host: 'codex' });
  assert.equal(folded.mode, 'plugin-fold');
  assert.match(folded.prompt, /compress 工具/);
  const native = decideManualCompact({ sessionKind: 'designSession', sessionId: 'd', host: 'claude' });
  assert.equal(native.mode, 'native');
  assert.equal(native.prompt, '/compact');
  // usage 里的 compactMode 优先于裸接线标志
  const viaUsage = decideManualCompact({ sessionKind: 'userSession', sessionId: 's', host: 'workbuddy', usage: { compactMode: 'plugin-fold' } });
  assert.equal(viaUsage.mode, 'plugin-fold');
});

test('contextUsageFromAcpUpdate：从 usage_update 通知构造并标注数据源', () => {
  const usage = contextUsageFromAcpUpdate({ used: 90_000, size: 100_000, model: 'claude-sonnet-4' }, { sessionKind: 'userSession', sessionId: 's' });
  assert.equal(usage.source, CONTEXT_SOURCES.ACP_USAGE_UPDATE);
  assert.equal(usage.level, 'red');
  assert.equal(usage.model, 'claude-sonnet-4');
});

// ---------------------------------------------------------------------------
// SchedulingSessionManager 集成：contextUsage 采集 + wiring 注入 + compactSession
// ---------------------------------------------------------------------------

test('普通会话：初始 unknown，ACP usage_update 实时刷新 level；Codex token_count 同样采集', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ctx-acp-collect-'));
  const fakes = [];
  const manager = makeManager(root, { spawnFn: () => { const f = createFakeAcp(); fakes.push(f); return f.proc; } });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('ctx-acp-collect'), prompt: '开工' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  // 初始诚实值：无任何上报时 level unknown、窗口 null，调度会话之外的会话 applicable:true
  const initial = manager.list({ id })[0].contextUsage;
  assert.equal(initial.applicable, true);
  assert.equal(initial.level, 'unknown');
  assert.equal(initial.windowTokens, null);
  // 数据源 1：ACP usage_update（遵循 ACP zUsageUpdate 顶层 { used, size } 结构）
  fakes[0].notify({ sessionUpdate: 'usage_update', used: 170_000, size: 200_000 });
  await waitFor(() => manager.list({ id })[0]?.contextUsage?.level === 'red');
  const red = manager.list({ id })[0].contextUsage;
  assert.equal(red.usedTokens, 170_000);
  assert.equal(red.windowTokens, 200_000);
  assert.equal(red.percent, 85);
  assert.equal(red.source, CONTEXT_SOURCES.ACP_USAGE_UPDATE);
  // 数据源 2：Codex token_count（total_tokens + model_context_window）
  fakes[0].notifyMethod('codex/event/token_count', { token_count: { total_tokens: 65_000 }, model_context_window: 100_000 });
  await waitFor(() => manager.list({ id })[0]?.contextUsage?.source === CONTEXT_SOURCES.CODEX_TOKEN_COUNT);
  const orange = manager.list({ id })[0].contextUsage;
  assert.equal(orange.usedTokens, 65_000);
  assert.equal(orange.windowTokens, 100_000);
  assert.equal(orange.level, 'orange');
});

test('调度会话：contextUsage 恒 { applicable: false }，usage_update 也不改变', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ctx-scheduling-'));
  const fakes = [];
  const manager = makeManager(root, { spawnFn: () => { const f = createFakeAcp(); fakes.push(f); return f.proc; } });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'scheduling', project: fixtureProject('ctx-scheduling'), prompt: '巡检' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  assert.deepEqual(manager.list({ id })[0].contextUsage, { applicable: false });
  fakes[0].notify({ sessionUpdate: 'usage_update', used: 190_000, size: 200_000 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(manager.list({ id })[0].contextUsage, { applicable: false });
  // 调度会话不支持手动压缩
  await assert.rejects(() => manager.compactSession(id), error => error.code === COMPACT_ERROR_CODES.NOT_APPLICABLE && error.status === 400);
});

test('设计会话：同样实时采集 contextUsage', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ctx-design-'));
  const fakes = [];
  const manager = makeManager(root, { spawnFn: () => { const f = createFakeAcp(); fakes.push(f); return f.proc; } });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'design', project: fixtureProject('ctx-design'), prompt: '收敛需求' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  fakes[0].notify({ sessionUpdate: 'usage_update', used: 55_000, size: 100_000 });
  await waitFor(() => manager.list({ id })[0]?.contextUsage?.level === 'green');
  assert.equal(manager.list({ id })[0].contextUsage.applicable, true);
});

test('billion-context 已接线：代理 env 与 extraArgs 注入子进程，compactSession 走 plugin-fold', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ctx-wired-'));
  const spawns = [];
  const fakes = [];
  const manager = makeManager(root, {
    billionContextWiring: input => ({
      wired: true, degraded: false, host: input.host, sessionKind: input.sessionKind,
      pluginId: 'billion-context', installed: true, enabled: true,
      env: { BILLION_CONTEXT_PROXY_URL: 'http://127.0.0.1:39217' },
      extraArgs: ['--billion-context-flag'],
    }),
    spawnFn: (cmd, args, opts) => { const f = createFakeAcp(); fakes.push(f); spawns.push({ cmd, args, opts }); return f.proc; },
  });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('ctx-wired'), prompt: '开工' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  // 接线注入：代理 env 落到子进程，会话级参数追加在命令行尾部
  assert.equal(spawns[0].opts.env.BILLION_CONTEXT_PROXY_URL, 'http://127.0.0.1:39217');
  assert.ok(spawns[0].args.includes('--billion-context-flag'));
  const view = manager.list({ id })[0];
  assert.equal(view.billionContextWiring.wired, true);
  assert.equal(view.contextUsage.compactMode, 'plugin-fold');
  const result = await manager.compactSession(id);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'plugin-fold');
  assert.equal(result.sessionId, id);
  assert.match(result.prompt, /compress 工具/);
  await waitFor(() => fakes[0].sentPrompts.some(text => text.includes('compress 工具')));
  assert.equal(result.contextUsage.compactMode, 'plugin-fold');
});

test('billion-context 代理不健康：自动降级直连不阻塞启动，compactSession 回落 native /compact', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ctx-degraded-'));
  const spawns = [];
  const fakes = [];
  const manager = makeManager(root, {
    billionContextWiring: () => ({ wired: false, degraded: true, degradedReason: '代理未启动', host: 'codex', env: null, extraArgs: null }),
    spawnFn: (cmd, args, opts) => { const f = createFakeAcp(); fakes.push(f); spawns.push({ cmd, args, opts }); return f.proc; },
  });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('ctx-degraded'), prompt: '开工' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  // 降级：直连命令行不带接线参数，子进程 env 不被代理变量污染
  assert.ok(!spawns[0].args.includes('--billion-context-flag'));
  const view = manager.list({ id })[0];
  assert.equal(view.billionContextWiring.wired, false);
  assert.equal(view.billionContextWiring.degraded, true);
  assert.match(view.billionContextWiring.degradedReason, /代理未启动/);
  const result = await manager.compactSession(id);
  assert.equal(result.mode, 'native');
  assert.equal(result.prompt, '/compact');
  await waitFor(() => fakes[0].sentPrompts.some(text => text === '/compact'));
});

test('billion-context 接线函数抛异常：会话照常启动，诚实标注降级原因', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ctx-wiring-throw-'));
  const fakes = [];
  const manager = makeManager(root, {
    billionContextWiring: () => { throw new Error('接线服务炸了'); },
    spawnFn: () => { const f = createFakeAcp(); fakes.push(f); return f.proc; },
  });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('ctx-wiring-throw'), prompt: '开工' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  const wiring = manager.list({ id })[0].billionContextWiring;
  assert.equal(wiring.wired, false);
  assert.equal(wiring.degraded, true);
  assert.match(wiring.degradedReason, /接线服务炸了/);
});

test('billion-context session resources close on session close, disposal and failed spawn', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'context-relay-lifecycle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = fixtureProject('ctx-relay-lifecycle');
  for (const outcome of ['close', 'dispose', 'acp-exit', 'spawn-error']) {
    let closed = 0;
    let degrade;
    let fake;
    const manager = makeManager(root, {
      billionContextWiring: input => {
        degrade = input.onDegraded;
        return { wired: true, degraded: false, env: input.env, close: async () => { closed++; } };
      },
      spawnFn: () => {
        if (outcome === 'spawn-error') throw new Error('fixture spawn failure');
        fake = createFakeAcp();
        return fake.proc;
      },
    });
    t.after(() => manager.dispose());
    if (outcome === 'spawn-error') {
      await assert.rejects(manager.start({ kind: 'normal', project, prompt: 'hello' }), /spawn failure/);
    } else {
      const session = await manager.start({ kind: 'normal', project, prompt: 'hello' });
      await waitFor(() => manager.list({ id: session.id })[0]?.status === 'idle');
      assert.equal(typeof degrade, 'function');
      degrade('SSE relay failed');
      assert.equal(manager.list({ id: session.id })[0].billionContextWiring.wired, false);
      assert.match(manager.list({ id: session.id })[0].billionContextWiring.degradedReason, /SSE/);
      if (outcome === 'close') await manager.close(session.id);
      else if (outcome === 'acp-exit') fake.proc.stdout.end();
      else manager.dispose();
    }
    await waitFor(() => closed === 1);
    assert.equal(closed, 1, outcome);
  }
});

test('compactSession：忙碌 409 SESSION_BUSY，等待空闲后成功；未知会话 404', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ctx-busy-'));
  const fakes = [];
  const manager = makeManager(root, { spawnFn: () => { const f = createFakeAcp({ replyDelay: 300 }); fakes.push(f); return f.proc; } });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('ctx-busy'), prompt: '开工' });
  await waitFor(() => manager.list({ id })[0]?.status === 'running');
  await assert.rejects(() => manager.compactSession(id), error => error.code === COMPACT_ERROR_CODES.SESSION_BUSY && error.status === 409);
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  const result = await manager.compactSession(id);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'native');
  await assert.rejects(() => manager.compactSession('no-such-session'), error => error.status === 404);
});

test('compactSession：非原生宿主且未接线 → 400 COMPACT_UNSUPPORTED', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ctx-unsupported-'));
  const fakes = [];
  const manager = makeManager(root, {
    // use 'acp' + 非原生平台标签：宿主归一为 ''，既无原生 /compact 也未接线插件
    sessionLaunch: () => ({ use: 'acp', label: 'WorkBuddy', platform: 'workbuddy', command: [process.execPath, '-e', ''] }),
    spawnFn: () => { const f = createFakeAcp(); fakes.push(f); return f.proc; },
  });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('ctx-unsupported'), prompt: '开工' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  assert.equal(manager.list({ id })[0].contextUsage.compactMode, 'unsupported');
  await assert.rejects(() => manager.compactSession(id), error => error.code === COMPACT_ERROR_CODES.UNSUPPORTED && error.status === 400);
});
test('P1-3 设计会话压缩：空闲 compactSession 走 native /compact；用户 send("/compact") 与 ("/help") 仍 400', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ctx-design-compact-'));
  const fakes = [];
  const manager = makeManager(root, { spawnFn: () => { const f = createFakeAcp(); fakes.push(f); return f.proc; } });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'design', project: fixtureProject('ctx-design-compact'), prompt: '收敛需求' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  // 用户手打斜杠命令依旧被拦截（防止借命令切换模式）
  await assert.rejects(() => manager.send(id, '/compact'), error => error.status === 400);
  await assert.rejects(() => manager.send(id, '/help'), error => error.status === 400);
  // compactSession 内部路径豁免：空闲设计会话原生压缩成功，且首个 prompt 段恰为 /compact
  const result = await manager.compactSession(id);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'native');
  assert.equal(result.prompt, '/compact');
  await waitFor(() => fakes[0].sentPrompts.includes('/compact'));
});

test('P1-4 带 mission 普通会话：compactSession 首段恰为 /compact（无任务前缀），普通 send 仍前置任务块', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ctx-mission-compact-'));
  const fakes = [];
  const manager = makeManager(root, { spawnFn: () => { const f = createFakeAcp(); fakes.push(f); return f.proc; } });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('ctx-mission-compact'), prompt: '开工' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { goal: '交付上下文压缩能力' });
  assert.equal(manager.list({ id })[0].mission.goal, '交付上下文压缩能力');
  const result = await manager.compactSession(id);
  assert.equal(result.mode, 'native');
  await waitFor(() => fakes[0].sentPrompts.includes('/compact'));
  // 原生压缩轮：任务块不得抢占 '/compact' 起始位置
  assert.ok(!fakes[0].sentPrompts.some(text => text.includes('本会话主线目标卡') && text.includes('/compact')));
  // 普通轮次：mission 块照常前置
  await manager.send(id, '同步一下进展');
  await waitFor(() => fakes[0].sentPrompts.some(text => text.startsWith('【本会话主线目标卡') && text.includes('交付上下文压缩能力')));
});

test('P1-2 会话启动 await 异步 billionContextWiring 解析器：解析后的 env/wired 状态生效', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ctx-async-wiring-'));
  const spawns = [];
  const fakes = [];
  let resolveCalls = 0;
  const manager = makeManager(root, {
    billionContextWiring: async input => {
      resolveCalls += 1;
      // 模拟懒代理 start/adopt + 实时健康探测的异步窗口：解析必须在启动链路被 await
      await new Promise(resolve => setTimeout(resolve, 20));
      return {
        wired: true, degraded: false, host: input.host, sessionKind: input.sessionKind,
        pluginId: 'billion-context', installed: true, enabled: true,
        env: { BILLION_CONTEXT_PROXY_URL: 'http://127.0.0.1:39999' },
        extraArgs: ['--async-wired-flag'],
      };
    },
    spawnFn: (cmd, args, opts) => { const f = createFakeAcp(); fakes.push(f); spawns.push({ cmd, args, opts }); return f.proc; },
  });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('ctx-async-wiring'), prompt: '开工' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  assert.equal(resolveCalls, 1);
  // 解析完成后的代理 env 与 extraArgs 已注入子进程（未 await 时会读到未解析的 thenable，全部丢失）
  assert.equal(spawns[0].opts.env.BILLION_CONTEXT_PROXY_URL, 'http://127.0.0.1:39999');
  assert.ok(spawns[0].args.includes('--async-wired-flag'));
  const view = manager.list({ id })[0];
  assert.equal(view.billionContextWiring.wired, true);
  assert.equal(view.billionContextWiring.degraded, false);
  assert.equal(view.contextUsage.compactMode, 'plugin-fold');
});
