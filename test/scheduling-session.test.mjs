import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, unlinkSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SchedulingSessionManager, SchedulingSessionError, sanitizeMissionPromptBlock } from '../src/scheduling-session.mjs';
import { HubSchedulingSessionAdapter, HUB_SCHEDULING_AGENT_LABEL } from '../src/hub-scheduling-session.mjs';

import { fixtureProject } from './session-project-fixture.mjs';
import { fakeAcp } from './fake-acp.mjs';

function jsonLine(value) {
  return `${JSON.stringify(value)}\n`;
}

function fakeAdapter({ askPermission = false, failInitialize = false, stderrBytes = 0, onPrompt = null } = {}) {
  const requests = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let buffer = '';
  const process = {
    stdin, stdout, stderr, pid: 4242, killedWith: null,
    kill(signal) { this.killedWith = signal; stdout.end(); },
  };
  const respond = (request, result) => stdout.write(jsonLine({ jsonrpc: '2.0', id: request.id, result }));
  const requestPermission = () => {
    const request = { jsonrpc: '2.0', id: 'permission-1', method: 'session/request_permission', params: { sessionId: 'fake-session', toolCall: { toolCallId: 'call-1', kind: 'generic', status: 'pending' }, options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }] } };
    stdout.write(jsonLine(request));
  };
  stdin.on('data', chunk => {
    buffer += chunk.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const request = JSON.parse(line);
      requests.push(request);
      if (request.method === 'initialize') {
        if (failInitialize) {
          stdout.write(jsonLine({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'initialize boom' } }));
        } else {
          respond(request, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { prompt: true } }, agentInfo: { name: 'fake-codex', version: '0' } });
        }
      } else if (request.method === 'session/new') {
        respond(request, { sessionId: 'fake-session' });
      } else if (request.method === 'session/set_mode') {
        respond(request, {});
      } else if (request.method === 'session/set_config_option') {
        respond(request, { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] });
      } else if (request.method === 'session/prompt') {
        if (stderrBytes > 0) stderr.write('x'.repeat(stderrBytes));
        if (onPrompt) { try { onPrompt(request.params.prompt[0].text); } catch { /* 测试回调失败不影响 ACP 响应 */ } }
        if (askPermission) setTimeout(requestPermission, 0);
        const reply = `收到：${request.params.prompt[0].text.slice(0, 12)}`;
        setTimeout(() => {
          stdout.write(jsonLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } }));
          respond(request, { stopReason: 'end_turn' });
        }, askPermission ? 20 : 0);
      } else if (request.method === 'session/close') {
        respond(request, {});
      } else if (request.method === 'session/cancel') {
        respond(request, {});
      }
    }
  });
  return { process, requests };
}

test('工具调用后的空白分片不累积，消息内部的空行和代码缩进保留并写入存档', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-output-boundary-'));
  const chunk = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  const fake = fakeAcp({ updates: [
    chunk('第一段'),
    { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'fixture', status: 'pending' },
    chunk('\n\n\n'), chunk('\n\n'), chunk('第二段\n\n```\n  code\n```'),
  ] });
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, spawnFn: () => fake.child });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('output-boundary'), prompt: 'fixture' });
  await waitFor(() => manager.list().find(session => session.id === id)?.status === 'idle');
  const expected = '第一段\n第二段\n\n```\n  code\n```';
  assert.equal(manager.list().find(session => session.id === id).messages.at(-1).text, expected);
  assert.equal((await manager.archive.read(id)).messages.at(-1).text, expected);
});

test('消息 ID 切换时忽略分片里的前导空行，同一消息的空白原样保留', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-message-boundary-'));
  const chunk = (messageId, text) => ({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
  const fake = fakeAcp({ updates: [chunk('a', '第一段'), chunk('a', '\n\n内部'), chunk('b', '\n\n'), chunk('b', '  第二段')] });
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, spawnFn: () => fake.child });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('message-boundary'), prompt: 'fixture' });
  await waitFor(() => manager.list().find(session => session.id === id)?.status === 'idle');
  assert.equal(manager.list().find(session => session.id === id).messages.at(-1).text, '第一段\n\n内部\n  第二段');
});

test('新消息开始时保留前一条正文尾部的段落空行', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-output-trailing-'));
  const chunk = (messageId, text) => ({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
  const fake = fakeAcp({ updates: [chunk('a', '前文\n\n\n'), chunk('b', '后文')] });
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, spawnFn: () => fake.child });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('trailing-boundary'), prompt: 'fixture' });
  await waitFor(() => manager.list().find(session => session.id === id)?.status === 'idle');
  assert.equal(manager.list().find(session => session.id === id).messages.at(-1).text, '前文\n\n\n后文');
  assert.equal((await manager.archive.read(id)).messages.at(-1).text, '前文\n\n\n后文');
});

test('DAG delivery receipt follows a live same-project continuation and rejects another project', async t => {
  const manager = new SchedulingSessionManager({ hubScheduling: false });
  t.after(() => manager.dispose());
  const origin = '11111111-1111-4111-8111-111111111111';
  const continued = '22222222-2222-4222-8222-222222222222';
  manager.sessions.set(origin, { id: origin, kind: 'scheduling', project: '/project/a', status: 'closed', closed: true, messages: [], updatedAt: '2026-12-30T00:00:00.000Z' });
  manager.sessions.set(continued, { id: continued, kind: 'scheduling', project: '/project/a', status: 'idle', closed: false, continuedFrom: origin, messages: [], updatedAt: '2026-12-30T00:01:00.000Z' });
  const first = await manager.deliverDagMessage(origin, { text: 'Hub 已接单', deliveryKey: 'dag-delivery:wake-1' }, { project: '/project/a' });
  assert.deepEqual(first, { delivered: true, live: true, idempotent: false, targetSessionId: continued });
  const again = await manager.deliverDagMessage(origin, { text: 'Hub 已接单', deliveryKey: 'dag-delivery:wake-1' }, { project: '/project/a' });
  assert.deepEqual(again, { delivered: true, live: true, idempotent: true, targetSessionId: continued });
  assert.equal(manager.sessions.get(continued).messages.length, 1, '续接会话只保留一条确定性回执');
  const rejected = await manager.deliverDagMessage(origin, { text: '不得跨项目', deliveryKey: 'dag-delivery:wake-2' }, { project: '/project/b' });
  assert.deepEqual(rejected, { delivered: false, live: false, idempotent: false });
  assert.equal(manager.sessions.get(continued).messages.length, 1);
});

async function waitFor(predicate, timeout = 500) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待假 ACP 适配器响应超时');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('异步首轮摘要使用脱敏输入，锁定后写穿存档并沿用到续跑', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-semantic-title-'));
  const prepared = Promise.withResolvers();
  const inputs = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false,
    spawnFn: () => fakeAdapter().process, summarizeTitle: text => { inputs.push(text); return prepared.promise; } });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id, title } = await manager.start({ kind: 'normal', project: fixtureProject('semantic/title'),
    prompt: '从上次升级之后用户就会被踢掉，我希望登录完成后切换标签页还能留在应用。\napi_key=fixture-secret-value' });
  await waitFor(() => inputs.length === 1);
  assert.doesNotMatch(inputs[0], /fixture-secret-value/);
  const semantic = '修复切换标签页后登录失效';
  assert.notEqual(title, semantic);
  prepared.resolve(semantic);
  await waitFor(() => manager.list()[0]?.title === semantic && manager.list()[0]?.status === 'idle');
  await manager.send(id, '再检查通知权限');
  await waitFor(() => manager.list()[0]?.status === 'idle');
  await manager.close(id);
  const archived = await manager.archive.read(id);
  assert.equal(archived.taskTitle, semantic);
  assert.equal(archived.taskTitleLocked, true);
  const continued = await manager.continueSession(id);
  assert.equal(continued.title, semantic);
  assert.equal(inputs.length, 1);
});

test('首轮宿主标题优先，拒绝外来会话和后续改名', async t => {
  const fake = fakeAdapter();
  const prepared = Promise.withResolvers();
  const manager = new SchedulingSessionManager({ hubScheduling: false, spawnFn: () => fake.process,
    summarizeTitle: () => prepared.promise });
  t.after(() => manager.dispose());
  const { id, title } = await manager.start({ kind: 'normal', project: fixtureProject('semantic/host'), prompt: '排查桌面端断线' });
  const sendTitle = (sessionId, title) => fake.process.stdout.write(jsonLine({ jsonrpc: '2.0', method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'session_info_update', title } } }));
  sendTitle('other-session', '不属于这次会话的标题');
  sendTitle('fake-session', '排查桌面控制台重连失败');
  sendTitle('fake-session', '同一轮的后续修改');
  prepared.resolve('摘要模型给出不同标题');
  await waitFor(() => manager.list()[0]?.status === 'idle');
  assert.notEqual(title, '排查桌面控制台重连失败');
  assert.equal(manager.list()[0].title, '排查桌面控制台重连失败');
  await manager.close(id);
});

for (const [name, summarizeTitle, expectedReason] of [
  ['超时', () => new Promise(() => {}), '超时'],
  ['失败', async () => { throw new Error('fixture failure containing a secret'); }, '失败'],
  ['频限', async () => { throw new Error('HTTP 429 rate_limit token=fixture-secret-value'); }, '频限'],
  ['返回空', async () => '   \n  ', '返回空'],
  ['凭据', async () => '修复通知权限 token=fixture-secret-value', '疑似凭据'],
]) {
  test(`首轮摘要${name}时记录脱敏诊断并锁定本地标题，会话照常运行`, async t => {
    const root = mkdtempSync(path.join(tmpdir(), 'session-title-fallback-'));
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false,
      spawnFn: () => fakeAdapter().process, summarizeTitle, titleTimeoutMs: 35 });
    t.after(() => { console.warn = originalWarn; manager.dispose(); rmSync(root, { recursive: true, force: true }); });
    const { id, title } = await manager.start({ kind: 'normal', project: fixtureProject('semantic/fallback'), prompt: '修复通知权限' });
    await waitFor(() => manager.list()[0]?.status === 'idle' && manager.list()[0]?.taskTitleLocked);
    assert.equal((await manager.archive.read(id)).taskTitle, title);
    const joined = warnings.join('\n');
    assert.match(joined, new RegExp(`\\[session-title\\].*摘要${expectedReason}`));
    assert.doesNotMatch(joined, /fixture-secret-value|containing a secret/);
    await manager.close(id);
  });
}

test('普通会话升设计会话：首轮摘要未完成时由新设计会话剥包装锁定语义标题，已锁定时直接沿用', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-upgrade-title-'));
  const suggest = '需要拆多节点推进。\nS1：18→建议设计会话（跨多模块）';
  const replyChunk = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  const pendingFirst = Promise.withResolvers();
  const calls = [];
  const fakes = [
    fakeAcp({ updates: [replyChunk(suggest)] }),
    fakeAcp({ updates: [replyChunk('先对齐 PRD。')] }),
    fakeAcp({ updates: [replyChunk(suggest)] }),
    fakeAcp({ updates: [replyChunk('继续设计。')] }),
  ];
  const manager = new SchedulingSessionManager({
    archiveRoot: root,
    hubScheduling: false,
    adapterPath: '/fixed/acp.js',
    userCodexHome: mkdtempSync(path.join(root, 'codex-')),
    spawnFn: () => fakes.shift().child,
    summarizeTitle: async text => {
      calls.push(text);
      if (calls.length === 1) return pendingFirst.promise;
      return '构建多控制台桌面端与插件面板';
    },
  });
  t.after(() => { pendingFirst.resolve(null); manager.dispose(); rmSync(root, { recursive: true, force: true }); });

  const projectA = fixtureProject('semantic/upgrade-pending');
  const normalA = await manager.start({
    kind: 'normal',
    project: projectA,
    prompt: '最近几个窗口来回切换老是丢草稿，我想做一套支持多控制台标签页和标准插件隔离面板的桌面方案\napi_key=fixture-secret-value',
  });
  await waitFor(() => manager.list().find(s => s.id === normalA.id)?.upgrade?.status === 'pending'
    && manager.list().find(s => s.id === normalA.id)?.status === 'idle');
  const upgradedA = await manager.upgradeSession(normalA.id, 'design');
  await waitFor(() => {
    const live = manager.list().find(s => s.id === upgradedA.session.id);
    return live?.status === 'idle' && live?.taskTitleLocked && live?.title === '构建多控制台桌面端与插件面板';
  });
  assert.doesNotMatch(calls[1], /【由普通会话升级】|fixture-secret-value/);
  assert.equal((await manager.archive.read(upgradedA.session.id)).taskTitle, '构建多控制台桌面端与插件面板');
  await manager.close(upgradedA.session.id);

  const projectB = fixtureProject('semantic/upgrade-locked');
  const normalB = await manager.start({
    kind: 'normal',
    project: projectB,
    prompt: '请帮我把桌面端多标签保活与菜单栏通知设计清楚',
  });
  await waitFor(() => {
    const live = manager.list().find(s => s.id === normalB.id);
    return live?.upgrade?.status === 'pending' && live?.status === 'idle' && live?.taskTitleLocked;
  });
  const countBeforeUpgrade = calls.length;
  const upgradedB = await manager.upgradeSession(normalB.id, 'design');
  assert.equal(upgradedB.session.title, '构建多控制台桌面端与插件面板');
  assert.equal(upgradedB.session.taskTitleLocked, true);
  await waitFor(() => manager.list().find(s => s.id === upgradedB.session.id)?.status === 'idle');
  assert.equal(calls.length, countBeforeUpgrade);
  await manager.close(upgradedB.session.id);
});

for (const use of ['codex', 'claude', 'acp']) {
  test(`直接 ${use} 会话也在进程启动前冻结计费方式`, async t => {
    const root = mkdtempSync(path.join(tmpdir(), 'session-billing-'));
    const fake = fakeAdapter();
    const platform = use === 'acp' ? 'buddy' : use;
    writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ billingByPlatform: { [platform]: 'subscription' } }));
    const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
      sessionLaunch: async () => ({ use, platform, command: ['/fixture/acp'], model: null }),
      spawnFn: () => {
        const dir = path.join(root, 'console-billing');
        const ids = existsSync(dir) ? readdirSync(dir) : [];
        assert.equal(ids.length, 1, 'launch snapshot must precede spawn');
        const snapshot = JSON.parse(readFileSync(path.join(dir, ids[0], 'billing-snapshot.json')));
        assert.deepEqual(snapshot, { platform, mode: 'subscription' });
        return fake.process;
      },
    });
    t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
    const session = await manager.start({ kind: 'normal', project: fixtureProject('/workspace/billing'), prompt: 'fixture' });
    const file = path.join(root, 'console-billing', session.id, 'billing-snapshot.json');
    writeFileSync(path.join(root, 'platform-models.json'), '{}');
    assert.deepEqual(JSON.parse(readFileSync(file)), { platform, mode: 'subscription' });
    await manager.close(session.id);
  });
}

test('starts a Codex ACP scheduling session in the configured project and closes it cleanly', async () => {
  const fake = fakeAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false,
    cwd: '/workspace/control-plane',
    adapterPath: '/fixed/codex-acp.js',
    spawnFn: (command, args, options) => {
      assert.equal(command, process.execPath);
      assert.deepEqual(args, ['/fixed/codex-acp.js']);
      assert.equal(options.cwd, fixtureProject('owner-alpha/demo'));
      assert.equal(options.shell, false);
      return fake.process;
    },
  });

  const started = await manager.start({ prompt: '检查当前待调度事项', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.requests.some(request => request.method === 'session/prompt'));
  assert.equal(started.sessionId, 'fake-session');
  assert.equal(started.project, fixtureProject('owner-alpha/demo'));
  assert.equal(started.cwd, fixtureProject('owner-alpha/demo'));
  assert.equal(started.status, 'running');
  assert.deepEqual(fake.requests.map(request => request.method), ['initialize', 'session/new', 'session/set_mode', 'session/set_config_option', 'session/prompt']);
  assert.equal(fake.requests[1].params.cwd, fixtureProject('owner-alpha/demo'));
  assert.deepEqual(fake.requests[3].params, { sessionId: 'fake-session', configId: 'mode', value: 'read-only' });
  assert.equal(fake.requests[4].params.sessionId, 'fake-session');
  assert.equal(fake.requests[4].params.prompt[0].type, 'text');
  assert.match(fake.requests[4].params.prompt[0].text, /检查当前待调度事项/);
  assert.match(fake.requests[4].params.prompt[0].text, /owner-alpha\/demo/);
  assert.equal(manager.list().length, 1);

  await manager.close(started.id);
  assert.equal(fake.process.killedWith, 'SIGTERM');
  assert.deepEqual(manager.list(), []);
});

test('keeps behavioral guardrails inline and routes console docs through read_console_doc', async () => {
  const fake = fakeAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  await manager.start({ project: fixtureProject('/workspace/demo') });
  await waitFor(() => fake.requests.some(request => request.method === 'session/prompt'));
  const text = fake.requests.find(request => request.method === 'session/prompt').params.prompt[0].text;
  // 行为护栏必须在开局内联生效
  assert.match(text, /重试/);
  assert.match(text, /升级最小门禁/);
  assert.match(text, /worktree/);
  // 控制台文档不再内联全文，改为 read_console_doc 按需获取 + 文档索引
  assert.match(text, /read_console_doc/);
  assert.match(text, /docs\/scheduling-contract\.md/);
  assert.match(text, /事件 subject 使用无空格的稳定 ASCII 标识/);
  assert.match(text, /穷尽仍失败的任务，挂起并在会话中升级给用户/);
  // 实现边界：实现类任务必须派发独立 worker，禁止本会话亲自实施或派子智能体代劳
  assert.match(text, /禁止本会话亲自写项目代码/);
  assert.match(text, /派生子智能体\/子会话代劳/);
  assert.match(text, /等同于本会话直接实施/);
  assert.match(text, /琐碎自愈（本地调度脚本、配置、状态、规则的小修/);
  // 升级门禁的"执行"主语必须是调度体系（派发 worker），不是本会话自己
  assert.doesNotMatch(text, /由你自行决定、执行并担责/);
  assert.match(text, /组织派发/);
  assert.ok(!text.includes('【项目资料】'), 'project docs must not be inlined anymore');
  assert.ok(!text.includes('【调度契约】'), 'console contract must not be inlined anymore');
  await manager.close(manager.list()[0].id);
});

test('prompt stays slim: no doc injection parameters are accepted or required', async () => {
  const fake = fakeAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const project = fixtureProject('/workspace/demo');
  await manager.start({ project });
  await waitFor(() => fake.requests.some(request => request.method === 'session/prompt'));
  const text = fake.requests.find(request => request.method === 'session/prompt').params.prompt[0].text;
  const slim = text.split(project).join('<project>');
  assert.ok(slim.length < 6000, `scheduling prompt should stay slim, got ${slim.length} chars (raw ${text.length})`);
  // 项目上下文改为"cwd 即项目仓库，自己读盘"的指令
  assert.match(text, /工作目录就是该项目仓库/);
  assert.match(text, /AGENTS\.md/);
  assert.ok(text.indexOf('项目仓库') < text.indexOf('list_rules'), 'project orientation must come before status analysis');
  assert.match(text, /list_rules/);
  await manager.close(manager.list()[0].id);
});

test('starts inside the project repo and rejects missing or non-Git projects without spawning', async () => {
  const { mkdtempSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const repo = (await import('node:fs')).realpathSync(mkdtempSync((await import('node:path')).join(tmpdir(), 'target-repo-')));
  mkdirSync((await import('node:path')).join(repo, '.git'), { recursive: true });
  let seenCwd;
  const fake = fakeAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false,
    cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js',
    spawnFn: (command, args, options) => { seenCwd = options.cwd; return fake.process; },
  });
  const started = await manager.start({ project: repo });
  assert.equal(seenCwd, repo, 'session must be spawned inside the project repo');
  assert.equal(started.cwd, repo);
  await manager.close(started.id);

  let fallbackCwd;
  const fake2 = fakeAdapter();
  const manager2 = new SchedulingSessionManager({ hubScheduling: false,
    cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js',
    spawnFn: (command, args, options) => { fallbackCwd = options.cwd; return fake2.process; },
  });
  await assert.rejects(manager2.start({ project: 'owner/not-on-disk' }), /项目工作区不可用/);
  assert.equal(fallbackCwd, undefined);

  const plainDir = mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'plain-dir-'));
  let plainCwd;
  const fake3 = fakeAdapter();
  const manager3 = new SchedulingSessionManager({ hubScheduling: false,
    cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js',
    spawnFn: (command, args, options) => { plainCwd = options.cwd; return fake3.process; },
  });
  await assert.rejects(manager3.start({ project: plainDir }), /项目工作区不可用/);
  assert.equal(plainCwd, undefined);
});

test('auto-approves file edits inside the writable scripts dir and cancels everything else', async () => {
  const { mkdtempSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const writableDir = mkdtempSync(path.join(tmpdir(), 'writable-'));
  const fake = fakeAdapter({ askPermission: true });
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process, writableDir });
  await manager.start({ prompt: '读取状态', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.requests.some(message => message.id === 'permission-1' && message.result));
  const denied = fake.requests.find(message => message.id === 'permission-1' && message.result);
  assert.deepEqual(denied?.result.outcome, { outcome: 'selected', optionId: 'deny' }, 'permission without a known writable scope must be denied via the reject option');
  await manager.close(manager.list()[0].id);

  // 手动构造带 locations 的编辑请求
  const requests = [];
  const { PassThrough } = await import('node:stream');
  const jsonLine = v => JSON.stringify(v) + '\n';
  const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough();
  let buffer = '';
  const proc = { stdin, stdout, stderr, pid: 7, kill() { stdout.end(); } };
  stdin.on('data', chunk => {
    buffer += chunk.toString();
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      const req = JSON.parse(line); requests.push(req);
      if (req.method === 'initialize') stdout.write(jsonLine({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'fake' } } }));
      else if (req.method === 'session/new') stdout.write(jsonLine({ jsonrpc: '2.0', id: req.id, result: { sessionId: 's-perm' } }));
      else if (req.method === 'session/set_mode') stdout.write(jsonLine({ jsonrpc: '2.0', id: req.id, result: {} }));
      else if (req.method === 'session/set_config_option') stdout.write(jsonLine({ jsonrpc: '2.0', id: req.id, result: { configOptions: [{ id: req.params.configId, currentValue: req.params.value }] } }));
      else if (req.method === 'session/prompt') {
        stdout.write(jsonLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-perm', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } }));
        setTimeout(() => stdout.write(jsonLine({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } })), 5);
      } else if (req.method === 'session/close' || req.method === 'session/cancel') stdout.write(jsonLine({ jsonrpc: '2.0', id: req.id, result: {} }));
    }
  });
  const manager2 = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => proc, writableDir });
  await manager2.start({ project: fixtureProject('owner-alpha/demo') });
  const perm = { jsonrpc: '2.0', id: 'perm-in', method: 'session/request_permission', params: { sessionId: 's-perm', toolCall: { toolCallId: 't1', kind: 'edit', status: 'pending', locations: [{ path: path.join(writableDir, 'scan.mjs') }] }, options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }] } };
  const permOut = { jsonrpc: '2.0', id: 'perm-out', method: 'session/request_permission', params: { sessionId: 's-perm', toolCall: { toolCallId: 't2', kind: 'edit', status: 'pending', locations: [{ path: '/etc/crontab' }] }, options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }] } };
  const permTraverse = { jsonrpc: '2.0', id: 'perm-tr', method: 'session/request_permission', params: { sessionId: 's-perm', toolCall: { toolCallId: 't3', kind: 'edit', status: 'pending', locations: [{ path: path.join(writableDir, '..', 'escape.mjs') }] }, options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }] } };
  const permExec = { jsonrpc: '2.0', id: 'perm-ex', method: 'session/request_permission', params: { sessionId: 's-perm', toolCall: { toolCallId: 't4', kind: 'execute', status: 'pending' }, options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }] } };
  const permAlways = { jsonrpc: '2.0', id: 'perm-al', method: 'session/request_permission', params: { sessionId: 's-perm', toolCall: { toolCallId: 't5', kind: 'edit', status: 'pending', locations: [{ path: path.join(writableDir, 'scan.mjs') }] }, options: [{ optionId: 'allow-always', name: '总是允许', kind: 'allow_always' }] } };
  const { symlinkSync } = await import('node:fs');
  const outsideFile = path.join(path.dirname(writableDir), 'outside-secret.txt');
  const linkPath = path.join(writableDir, 'linked-secret.txt');
  symlinkSync(outsideFile, linkPath);
  const permSymlink = { jsonrpc: '2.0', id: 'perm-sy', method: 'session/request_permission', params: { sessionId: 's-perm', toolCall: { toolCallId: 't6', kind: 'edit', status: 'pending', locations: [{ path: linkPath }] }, options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }] } };
  stdout.write(jsonLine(perm)); stdout.write(jsonLine(permOut)); stdout.write(jsonLine(permTraverse)); stdout.write(jsonLine(permExec)); stdout.write(jsonLine(permAlways)); stdout.write(jsonLine(permSymlink));
  await waitFor(() => requests.filter(r => typeof r.id === 'string' && r.id.startsWith('perm-') && r.result).length >= 6, 1000);
  const byId = id => requests.find(r => r.id === id && r.result);
  assert.ok(byId('perm-in') && byId('perm-out') && byId('perm-tr') && byId('perm-ex'), 'all four permission responses received');
  assert.equal(byId('perm-in').result.outcome.outcome, 'selected', 'edit inside writable dir must be approved');
  assert.deepEqual(byId('perm-out').result.outcome, { outcome: 'selected', optionId: 'deny' }, 'edit outside writable dir must be rejected via the reject option');
  assert.deepEqual(byId('perm-tr').result.outcome, { outcome: 'selected', optionId: 'deny' }, 'path traversal must be rejected via the reject option');
  assert.deepEqual(byId('perm-ex').result.outcome, { outcome: 'selected', optionId: 'deny' }, 'shell execution must be rejected via the reject option');
  assert.equal(byId('perm-al').result.outcome.outcome, 'cancelled', 'allow_always-only request (no reject option) falls back to cancelled and must never be approved');
  assert.deepEqual(byId('perm-sy').result.outcome, { outcome: 'selected', optionId: 'deny' }, 'symlinks pointing outside the writable dir must be rejected via the reject option');
  await manager2.close(manager2.list()[0].id);
  mkdirSync(path.join(writableDir, 'sub'), { recursive: true });
});

test('rejects ACP permission requests via the reject option instead of approving them or faking a user cancel', async () => {
  const fake = fakeAdapter({ askPermission: true });
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '读取调度状态', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.requests.some(message => message.id === 'permission-1' && message.result));
  const permissionResponse = fake.requests.find(message => message.id === 'permission-1' && message.result);
  assert.deepEqual(permissionResponse?.result.outcome, { outcome: 'selected', optionId: 'deny' });
  await waitFor(() => manager.list().find(session => session.id === started.id)?.status === 'idle');
  const listed = manager.list().find(session => session.id === started.id);
  assert.equal(listed.status, 'idle');
  assert.equal(listed.stopReason, 'end_turn');
  await manager.close(started.id);
});

test('enforces concurrency and prompt size without exposing process control to the browser', async () => {
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fakeAdapter().process, maxSessions: 1 });
  await manager.start({ prompt: '第一条', project: fixtureProject('owner-alpha/demo') });
  await assert.rejects(manager.start({ prompt: '第二条', project: fixtureProject('owner-beta/other') }), /最多/);
  await assert.rejects(manager.start({ prompt: 'x'.repeat(65000), project: fixtureProject('owner-delta/big') }), /64000/);
  await manager.close(manager.list()[0].id);
  const bigContext = await manager.start({ project: fixtureProject('owner-gamma/big'), prompt: 'y'.repeat(5000) });
  assert.match(manager.list().find(session => session.id === bigContext.id).prompt, /y{100}/);
  await manager.close(bigContext.id);
  await assert.rejects(manager.close('missing'), SchedulingSessionError);
});

test('rejects a start when the ACP adapter is missing and cleans up after initialize failures', async () => {
  const missing = new SchedulingSessionManager({ hubScheduling: false, adapterPath: '/definitely/not/there.js' });
  await assert.rejects(missing.start({ project: fixtureProject('owner/demo') }), /适配器/);

  const failing = fakeAdapter({ failInitialize: true });
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => failing.process });
  await assert.rejects(manager.start({ project: fixtureProject('owner/demo') }), /开启调度会话失败/);
  assert.deepEqual(manager.list(), []);
  assert.ok(failing.process.killedWith, 'failed start must terminate the adapter process');
});

test('rejects control characters in project and prefers duplicate message over capacity limit', async () => {
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fakeAdapter().process, maxSessions: 1 });
  await manager.start({ project: fixtureProject('owner/demo') });
  await assert.rejects(manager.start({ project: fixtureProject('owner/demo') }), /已有进行中的调度会话/);
  await assert.rejects(manager.start({ project: fixtureProject('owner/other') }), /最多同时开启/);
  await assert.rejects(manager.start({ project: 'bad\x00project' }), /控制字符/);
  await manager.close(manager.list()[0].id);
  const spaced = await manager.start({ project: fixtureProject('AI project demo') });
  assert.equal(spaced.project, fixtureProject('AI project demo'));
  await manager.close(spaced.id);
});

test('rejects a second active session for the same project but allows other projects', async () => {
  const first = fakeAdapter();
  const second = fakeAdapter();
  let n = 0;
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => (++n === 1 ? first.process : second.process) });
  await manager.start({ project: fixtureProject('console') });
  await assert.rejects(manager.start({ project: fixtureProject('console') }), /已有进行中的调度会话/);
  const other = await manager.start({ project: fixtureProject('owner/other') });
  assert.equal(manager.list().length, 2);
  for (const session of manager.list()) await manager.close(session.id);
});

test('drains adapter stderr so a chatty child cannot deadlock the session', async () => {
  const fake = fakeAdapter({ stderrBytes: 200 * 1024 });
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '检查状态', project: fixtureProject('owner/demo') });
  await waitFor(() => manager.list().find(session => session.id === started.id)?.status === 'idle');
  assert.equal(manager.list()[0].stopReason, 'end_turn');
  await manager.close(started.id);
});

test('marks the session error when the adapter process exits on its own', async () => {
  const fake = fakeAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '读取状态', project: fixtureProject('owner/demo') });
  await waitFor(() => manager.list().find(session => session.id === started.id)?.status === 'running');
  fake.process.kill('SIGKILL');
  await waitFor(() => manager.list().find(session => session.id === started.id)?.status === 'error');
  assert.match(manager.list()[0].error, /进程已退出|ACP connection closed/);
});

test('keeps a transcript and accepts follow-up messages while the agent is idle', async () => {
  const fake = fakeAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '首轮调度分析', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => manager.list()[0]?.status === 'idle');
  let listed = manager.list()[0];
  assert.deepEqual(listed.messages.map(message => message.role), ['user', 'agent']);
  assert.match(listed.messages[0].text, /首轮调度分析/);
  assert.match(listed.messages[1].text, /收到：你是 Multiagen/);
  assert.equal(listed.liveText, '');
  assert.equal(listed.busy, false);

  const sending = await manager.send(started.id, '第二轮重点看卡片');
  assert.equal(sending.busy, true);
  assert.deepEqual(sending.messages.map(message => message.role), ['user', 'agent', 'user']);
  await waitFor(() => manager.list()[0]?.status === 'idle');
  listed = manager.list()[0];
  assert.deepEqual(listed.messages.map(message => message.role), ['user', 'agent', 'user', 'agent']);
  assert.match(listed.messages[3].text, /收到：第二轮重点看卡片/);

  await assert.rejects(manager.send(started.id, '   '), /发送内容/);
  await assert.rejects(manager.send('missing', '你好'), SchedulingSessionError);
  await manager.close(started.id);
  await assert.rejects(manager.send(started.id, '还在吗'), /不存在/);
});

test('session/new carries the autoloop-hub MCP server pointing at the bundled read-only tools script', async () => {
  const { existsSync } = await import('node:fs');
  const fake = fakeAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  await manager.start({ project: fixtureProject('/workspace/demo') });
  await waitFor(() => fake.requests.some(request => request.method === 'session/new'));
  const newRequest = fake.requests.find(request => request.method === 'session/new');
  assert.equal(Array.isArray(newRequest.params.mcpServers), true);
  assert.equal(newRequest.params.mcpServers.length, 1);
  const server = newRequest.params.mcpServers[0];
  assert.equal(server.name, 'autoloop-hub');
  assert.equal(server.command, process.execPath);
  assert.equal(server.args.length, 1);
  assert.ok(existsSync(server.args[0]), 'MCP 脚本路径必须存在');
  assert.match(server.args[0], /src[\/]mcp[\/]hub-tools\.mjs$/);
  assert.ok(Array.isArray(server.env), 'env 透传必须是 EnvVariable 数组');
  const homeVar = server.env.find(item => item.name === 'AGENT_AUTOLOOP_HOME');
  assert.ok(homeVar, '必须透传 AGENT_AUTOLOOP_HOME 给 MCP 子进程');
  assert.equal(server.env.find(item => item.name === 'AGENT_AUTOLOOP_SCHEDULING_SESSION')?.value, `scheduling:${manager.list()[0].id}`);
  await manager.close(manager.list()[0].id);
});

test('scheduling prompt instructs native MCP tools first and keeps the console API as fallback', async () => {
  const fake = fakeAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  await manager.start({ project: fixtureProject('/workspace/demo') });
  await waitFor(() => fake.requests.some(request => request.method === 'session/prompt'));
  const text = fake.requests.find(request => request.method === 'session/prompt').params.prompt[0].text;
  assert.match(text, /autoloop-hub MCP 工具/);
  assert.match(text, /list_rules/);
  assert.match(text, /list_runs/);
  assert.match(text, /list_cards/);
  assert.match(text, /read_console_doc/);
  assert.match(text, /dag_cancel/);
  assert.match(text, /resume_rule/);
  assert.match(text, /自愈闭环/);
  assert.match(text, /满 3 次仍失败/);
  assert.doesNotMatch(text, /curl/);
  await manager.close(manager.list()[0].id);
});

test('Hub scheduling worker MCP binds its console parent on both session/new and session/load', async t => {
  for (const resume of [false, true]) {
    const parentAcp = fakeAdapter();
    const workerAcp = fakeAcp({ loadSession: true });
    let startedParent = false;
    const project = fixtureProject(`cancel-worker-binding-${resume}`);
    const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: project,
      adapterPath: '/fixed/acp.js', spawnFn: () => { if (startedParent) return workerAcp.child; startedParent = true; return parentAcp.process; } });
    t.after(() => manager.dispose());
    const parent = await manager.start({ project, prompt: 'schedule' });
    await waitFor(() => manager.list()[0]?.status === 'idle');
    const worker = await manager.start({ kind: 'normal', project, prompt: 'cancel owned root',
      workerLaunch: { use: 'codex', command: ['/fixed/acp.js'], label: 'fixture' },
      workerScheduling: true, workerParent: parent.id, workerResume: resume ? 'previous-thread' : null });
    const request = workerAcp.requests.find(item => item.method === (resume ? 'session/load' : 'session/new'));
    const env = request.params.mcpServers.find(server => server.name === 'autoloop-hub').env;
    assert.equal(env.find(item => item.name === 'AGENT_AUTOLOOP_SCHEDULING_SESSION')?.value, `scheduling:${parent.id}`);
    assert.notEqual(parent.id, worker.id);
  }
});

// 受控适配器：session/prompt 的响应由测试手动释放，用来覆盖运行中排队/打断语义。
function controlledAdapter({ holdInitialize = false, rejectPromptOnCancel = false, failSteering = false, rejectConcurrentPrompt = false } = {}) {
  const requests = [];
  const prompts = [];
  const steers = [];
  const heldInitializes = [];
  let turnActive = false;
  const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough();
  let buffer = '';
  const proc = { stdin, stdout, stderr, pid: 77, kill() { stdout.end(); } };
  const respond = (request, result) => stdout.write(jsonLine({ jsonrpc: '2.0', id: request.id, result }));
  const initializeResult = request => ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { prompt: true } }, agentInfo: { name: 'fake-codex', version: '0' } });
  stdin.on('data', chunk => {
    buffer += chunk.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const request = JSON.parse(line);
      requests.push(request);
      if (request.method === 'initialize') {
        if (holdInitialize) heldInitializes.push(request);
        else respond(request, initializeResult(request));
      }
      else if (request.method === 'session/new') respond(request, { sessionId: 'ctrl-session' });
      else if (request.method === 'session/set_mode') respond(request, {});
      else if (request.method === 'session/set_config_option') respond(request, { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] });
      else if (request.method === 'session/prompt') {
        if (rejectConcurrentPrompt && turnActive) stdout.write(jsonLine({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'a prompt is already running' } }));
        else { prompts.push(request); turnActive = true; }
      }
      else if (request.method === '_session/steering') {
        steers.push(request);
        if (failSteering) stdout.write(jsonLine({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'connection reset by peer' } }));
        else if (turnActive) respond(request, { outcome: 'steeredActiveTurn' });
        else respond(request, { error: { code: -32602, message: 'no active turn to steer' } });
      }
      else if (request.method === 'session/cancel') {
        respond(request, {});
        if (rejectPromptOnCancel && prompts.length) {
          const pending = prompts[prompts.length - 1];
          turnActive = false;
          stdout.write(jsonLine({ jsonrpc: '2.0', id: pending.id, error: { code: -32800, message: 'request cancelled' } }));
        }
      }
      else if (request.method === 'session/close') respond(request, {});
    }
  });
  const endTurn = (request, text = '本轮回复') => {
    turnActive = false;
    stdout.write(jsonLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ctrl-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }));
    respond(request, { stopReason: 'end_turn' });
  };
  const releaseInitialize = () => { for (const request of heldInitializes.splice(0)) respond(request, initializeResult(request)); };
  return { process: proc, requests, prompts, steers, endTurn, releaseInitialize, respond };
}

test('queues follow-up messages while the agent is running and flushes them in order after the turn', async () => {
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;

  const queued = await manager.send(id, '补充：先看 NAS 部署');
  assert.equal(queued.status, 'running');
  assert.equal(queued.queuedCount, 1, 'a busy session must accept the message into the queue');
  assert.equal(fake.prompts.length, 1, 'queued messages must not interrupt the running turn');
  await manager.send(id, '再看 Phase1 门禁');
  assert.equal(manager.list()[0].queuedCount, 2);
  const exposed = manager.list()[0].queued;
  assert.deepEqual(exposed.map(item => item.text), ['补充：先看 NAS 部署', '再看 Phase1 门禁'], 'queued messages must be exposed with their texts in send order');
  assert.ok(exposed.every(item => typeof item.id === 'string' && item.id.length > 0 && typeof item.at === 'string'), 'each queued item must carry a stable id and timestamp');

  fake.endTurn(fake.prompts[0]);
  await waitFor(() => fake.prompts.length === 2);
  assert.match(fake.prompts[1].params.prompt[0].text, /补充：先看 NAS 部署/);
  fake.endTurn(fake.prompts[1]);
  await waitFor(() => fake.prompts.length === 3);
  assert.match(fake.prompts[2].params.prompt[0].text, /再看 Phase1 门禁/);
  fake.endTurn(fake.prompts[2]);
  await waitFor(() => manager.list()[0].status === 'idle' && manager.list()[0].queuedCount === 0);

  const transcript = manager.list()[0].messages.map(message => `${message.role}:${message.text.slice(0, 8)}`);
  assert.deepEqual(transcript, ['user:你是 Multi', 'agent:本轮回复', 'user:补充：先看 NA', 'agent:本轮回复', 'user:再看 Phase', 'agent:本轮回复'], 'queued user messages must land between turns in send order');
  await manager.close(id);
});

test('removeQueued drops only the chosen queued message and unknown ids are 404', async () => {
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;
  await manager.send(id, '第一条');
  await manager.send(id, '第二条');
  const listed = manager.list()[0];
  const removed = await manager.removeQueued(id, listed.queued[0].id);
  assert.deepEqual(removed.queued.map(item => item.text), ['第二条'], 'removeQueued must drop only the chosen message');
  assert.equal(removed.queuedCount, 1);
  await assert.rejects(() => manager.removeQueued(id, 'no-such-item'), error => error.status === 404, 'unknown queue item must be 404');
  await assert.rejects(() => manager.removeQueued('no-such-session', listed.queued[0].id), error => error.status === 404, 'unknown session must be 404');
  fake.endTurn(fake.prompts[0]);
  await waitFor(() => fake.prompts.length === 2, 'the surviving queued message must be delivered after the turn');
  assert.match(fake.prompts[1].params.prompt[0].text, /第二条/);
  fake.endTurn(fake.prompts[1]);
  await waitFor(() => manager.list()[0].status === 'idle' && manager.list()[0].queuedCount === 0);
  const texts = manager.list()[0].messages.map(message => message.text);
  assert.ok(texts.includes('第二条') && !texts.includes('第一条'), 'removed queued message must never be delivered');
  await manager.close(id);
  await assert.rejects(() => manager.removeQueued(id, 'whatever'), error => error.status === 404 && /不存在/.test(error.message), 'a closed session is destroyed, so removal must be a plain 404');
});

test('updateQueued edits in place, moveQueued reorders within bounds, clearQueued empties the queue', async () => {
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;
  await manager.send(id, '第一条');
  await manager.send(id, '第二条');
  await manager.send(id, '第三条');
  const listed = manager.list()[0];
  const edited = await manager.updateQueued(id, listed.queued[1].id, '第二条（改）');
  assert.deepEqual(edited.queued.map(item => item.text), ['第一条', '第二条（改）', '第三条'], 'updateQueued must edit the queued message in place');
  await assert.rejects(() => manager.updateQueued(id, 'no-such-item', 'x'), error => error.status === 404, 'editing an unknown item must be 404');
  const moved = await manager.moveQueued(id, edited.queued[2].id, 'up');
  assert.deepEqual(moved.queued.map(item => item.text), ['第一条', '第三条', '第二条（改）'], 'moveQueued up must swap with the previous item');
  const noop = await manager.moveQueued(id, moved.queued[0].id, 'up');
  assert.deepEqual(noop.queued.map(item => item.text), ['第一条', '第三条', '第二条（改）'], 'moving the head up must be a no-op');
  const cleared = await manager.clearQueued(id);
  assert.equal(cleared.queuedCount, 0, 'clearQueued must empty the queue');
  fake.endTurn(fake.prompts[0]);
  await waitFor(() => manager.list()[0].status === 'idle');
  await manager.close(id);
});

test('steer in injects the queued message into the live turn via _session/steering, without cancelling', async () => {
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;
  await manager.send(id, '第一条');
  await manager.send(id, '第二条');
  const listed = manager.list()[0];
  const steered = await manager.steerQueued(id, listed.queued[1].id);
  assert.deepEqual(steered.queued.map(item => item.text), ['第一条'], 'steered-in message leaves the queue and enters the live turn');
  assert.equal(fake.steers.length, 1, 'steer in must call the native _session/steering method');
  assert.match(fake.steers[0].params.prompt[0].text, /第二条/);
  assert.ok(!fake.requests.some(request => request.method === 'session/cancel'), 'steer in must NOT cancel the running turn');
  assert.equal(fake.prompts.length, 1, 'steering injects into the live turn without starting a new one');
  await assert.rejects(() => manager.steerQueued(id, 'no-such-item'), error => error.status === 404, 'steering an unknown item must be 404');
  fake.endTurn(fake.prompts[0]);
  await waitFor(() => fake.prompts.length === 2, 2000);
  assert.match(fake.prompts[1].params.prompt[0].text, /第一条/, 'the remaining queue continues automatically after the steered turn ends');
  fake.endTurn(fake.prompts[1]);
  await waitFor(() => manager.list()[0].status === 'idle', 2000);
  await manager.close(id);
});

test('a steering transport failure reports 502 and restores the message to the queue', async () => {
  const fake = controlledAdapter({ failSteering: true });
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;
  await manager.send(id, '第一条');
  await manager.send(id, '第二条');
  const listed = manager.list()[0];
  await assert.rejects(() => manager.steerQueued(id, listed.queued[1].id), error => error.status === 502, 'a steering transport failure must be 502');
  const after = manager.list()[0];
  assert.deepEqual(after.queued.map(item => item.text), ['第二条', '第一条'], 'a failed steer must restore the message to the queue head');
  await manager.close(id);
});

const antigravityLaunch = async () => ({ use: 'acp', platform: 'antigravity', command: ['/fixed/agy', 'acp'] });

test('antigravity steer in sends session/prompt into the live turn and the turn ends only after both prompts return', async () => {
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process, sessionLaunch: antigravityLaunch });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;
  await manager.send(id, '第一条');
  await manager.send(id, '第二条');
  const listed = manager.list()[0];
  const steered = await manager.steerQueued(id, listed.queued[1].id);
  assert.equal(steered.steered, 'injected');
  await waitFor(() => fake.prompts.length === 2, 2000); // 已立即上送（返回不等适配器确认）
  assert.equal(fake.steers.length, 0, 'agy acp has no _session/steering; must not call it');
  assert.match(fake.prompts[1].params.prompt[0].text, /第二条/);
  assert.deepEqual(steered.queued.map(item => item.text), ['第一条']);
  fake.respond(fake.prompts[0], { stopReason: 'cancelled' }); // 原轮让位给引导 prompt
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(manager.list()[0].status, 'running', 'the turn must stay running while the steering prompt is pending');
  assert.equal(fake.prompts.length, 2, 'the queue must not drain while the steered turn is still running');
  fake.endTurn(fake.prompts[1], '引导后回复');
  await waitFor(() => fake.prompts.length === 3, 2000);
  assert.match(fake.prompts[2].params.prompt[0].text, /第一条/, 'the remaining queue continues after the steered turn ends');
  fake.endTurn(fake.prompts[2]);
  await waitFor(() => manager.list()[0].status === 'idle', 2000);
  await manager.close(id);
});

test('antigravity steer rejected by the adapter keeps the original queue id at the head', async () => {
  const fake = controlledAdapter({ rejectConcurrentPrompt: true });
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process, sessionLaunch: antigravityLaunch });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;
  await manager.send(id, '第一条');
  await manager.send(id, '第二条');
  const target = manager.list()[0].queued[1];
  const steered = await manager.steerQueued(id, target.id);
  assert.equal(steered.steered, 'injected', 'steer is sent immediately without waiting for the adapter');
  assert.deepEqual(steered.queued.map(item => item.text), ['第一条']);
  await waitFor(() => manager.list()[0].queued.length === 2, 2000);
  const restored = manager.list()[0];
  assert.deepEqual(restored.queued.map(item => item.id)[0], target.id, 'rejected steer returns to the queue head with its original id so a repeated click is not 404');
  assert.equal(restored.queued[0].text, '第二条');
  assert.ok(!restored.messages.some(message => message.role === 'user' && message.text === '第二条'), 'a rejected steer must be withdrawn from the transcript');
  await manager.steerQueued(id, target.id); // 同一 id 再点仍可用
  await waitFor(() => manager.list()[0].queued[0]?.id === target.id, 2000);
  fake.endTurn(fake.prompts[0]);
  await waitFor(() => fake.prompts.length === 2, 2000);
  assert.match(fake.prompts[1].params.prompt[0].text, /第二条/, 'the pinned message goes first after the turn ends');
  fake.endTurn(fake.prompts[1]);
  await waitFor(() => fake.prompts.length === 3, 2000);
  fake.endTurn(fake.prompts[2]);
  await waitFor(() => manager.list()[0].status === 'idle', 2000);
  await manager.close(id);
});

test('a send during the settle window wins and the settle timer then no-ops', async () => {
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process, settleMs: 120 });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;
  await manager.send(id, '排队一');
  await manager.send(id, '', { interrupt: true });
  fake.endTurn(fake.prompts[0]);
  await new Promise(resolve => setTimeout(resolve, 10)); // finish 已跑、settle 定时器（120ms）未到期
  await manager.send(id, '插队新消息'); // settle 窗口内直接发送：立即开轮
  await waitFor(() => fake.prompts.length === 2, 2000);
  assert.match(fake.prompts[1].params.prompt[0].text, /插队新消息/);
  await new Promise(resolve => setTimeout(resolve, 200)); // settle 定时器触发：会话在运行，必须空转不抢跑
  assert.equal(fake.prompts.length, 2, 'the settle timer must no-op when a new turn already started');
  fake.endTurn(fake.prompts[1]);
  await waitFor(() => fake.prompts.length === 3, 2000);
  assert.match(fake.prompts[2].params.prompt[0].text, /排队一/, 'the queued message must continue automatically after the intervening turn');
  fake.endTurn(fake.prompts[2]);
  await waitFor(() => manager.list()[0].status === 'idle', 2000);
  await manager.close(id);
});

test('closing during the settle window is safe when the timer fires', async () => {
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process, settleMs: 40 });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;
  await manager.send(id, '排队一');
  await manager.send(id, '', { interrupt: true });
  fake.endTurn(fake.prompts[0]);
  await new Promise(resolve => setTimeout(resolve, 10));
  await manager.close(id);
  await new Promise(resolve => setTimeout(resolve, 120)); // settle 定时器在已销毁会话上触发：必须静默兜底
  assert.ok(manager.list().length === 0, 'the session stays closed after the settle timer fires');
});

test('steer in with no active turn starts a new turn immediately and keeps the remaining queue', async () => {
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process, settleMs: 200 });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;
  await manager.send(id, '第一条');
  await manager.send(id, '第二条');
  await manager.send(id, '', { interrupt: true });
  fake.endTurn(fake.prompts[0]);
  await new Promise(resolve => setTimeout(resolve, 20)); // finish 已跑（微任务）、settle 窗口（200ms）未到期：会话空闲且队列仍在
  const listed = manager.list()[0];
  assert.equal(listed.status, 'idle');
  assert.equal(listed.queued.length, 2, '队列在 settle 窗口内保持待送达');
  const steered = await manager.steerQueued(id, listed.queued[1].id);
  assert.equal(fake.steers.length, 0, '会话已不在运行，不应走 steering 注入');
  assert.deepEqual(steered.queued.map(item => item.text), ['第一条'], 'steered-in message leaves the queue');
  await waitFor(() => fake.prompts.length === 2, 2000);
  assert.match(fake.prompts[1].params.prompt[0].text, /第二条/, 'with no active turn the steered message must start a new turn immediately');
  fake.endTurn(fake.prompts[1]);
  await waitFor(() => fake.prompts.length === 3, 2000);
  assert.match(fake.prompts[2].params.prompt[0].text, /第一条/, 'remaining queue keeps its order');
  fake.endTurn(fake.prompts[2]);
  await waitFor(() => manager.list()[0].status === 'idle', 2000);
  await manager.close(id);
});

test('interrupt is a pure stop and the queue continues automatically after the turn settles', async () => {
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process, settleMs: 30 });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;
  await manager.send(id, '排队一');
  await manager.send(id, '排队二');
  // 与 Codex 原生 Stop 一致：纯停止本轮、不动队列；轮次收尾后队列自动按序续跑
  const interrupted = await manager.send(id, '', { interrupt: true });
  assert.equal(interrupted.queuePaused, undefined, 'interrupt must not pause the queue');
  assert.equal(interrupted.queuedCount, 2, 'interrupt must not consume or inject queue items');
  assert.ok(fake.requests.some(request => request.method === 'session/cancel'), 'interrupt must call session/cancel');
  fake.endTurn(fake.prompts[0]);
  await waitFor(() => fake.prompts.length === 2, 2000); // settle 窗口后自动续跑，无需手动恢复
  assert.match(fake.prompts[1].params.prompt[0].text, /排队一/);
  fake.endTurn(fake.prompts[1]);
  await waitFor(() => fake.prompts.length === 3, 2000);
  assert.match(fake.prompts[2].params.prompt[0].text, /排队二/);
  fake.endTurn(fake.prompts[2]);
  await waitFor(() => manager.list()[0].status === 'idle' && manager.list()[0].queuedCount === 0, 2000);
  await manager.close(id);
});

test('interrupt with an empty text stops the turn without sending a new prompt', async () => {
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;

  const stopped = await manager.send(id, '', { interrupt: true });
  assert.ok(fake.requests.some(request => request.method === 'session/cancel'));
  assert.equal(fake.prompts.length, 1);
  assert.equal(stopped.queuedCount, 0, 'a pure stop marker must not be exposed as a queued message');
  assert.deepEqual(stopped.queued, [], 'a pure stop marker must not appear in the queued list');

  fake.endTurn(fake.prompts[0]);
  await waitFor(() => manager.list()[0].status === 'idle');
  assert.equal(fake.prompts.length, 1, 'stop-only interrupt must not start a new turn');
  assert.equal(manager.list()[0].messages.filter(message => message.role === 'user').length, 1, 'no empty user message recorded');
  await manager.close(id);
});

test('a genuine turn failure still marks the session as error instead of hiding it', async () => {
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const request = fake.prompts[0];
  fake.process.stdout.write(jsonLine({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'prompt boom' } }));
  await waitFor(() => manager.list()[0].status === 'error');
  assert.match(manager.list()[0].error, /prompt boom/);
  await manager.close(started.id);
});

test('a cancel-induced prompt rejection settles as interrupted, not error, and the queue still drains', async () => {
  const fake = controlledAdapter({ rejectPromptOnCancel: true });
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process, settleMs: 30 });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  const id = started.id;

  await manager.send(id, '排队一');
  await manager.send(id, '', { interrupt: true }); // 纯停止：文本被忽略
  await waitFor(() => fake.prompts.length === 2, 2000); // cancel 拒绝结算 → settle → 队列自动续跑
  assert.match(fake.prompts[1].params.prompt[0].text, /排队一/);
  assert.equal(manager.list()[0].error, null, 'a cancel-induced rejection must not mark the session as error');
  const transcript = manager.list()[0].messages.map(message => `${message.role}:${message.text.slice(0, 4)}`);
  assert.deepEqual(transcript, ['user:你是 M', 'user:排队一'], 'the interrupted turn leaves no partial agent reply and no phantom interrupt message');
  fake.endTurn(fake.prompts[1]);
  await waitFor(() => manager.list()[0].status === 'idle', 2000);
  await manager.close(id);
});

test('steerQueued is rejected with 409 before touching the queue while initializing or in error', async () => {
  const fake = controlledAdapter({ holdInitialize: true });
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const starting = manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => manager.list().length === 1);
  const id = manager.list()[0].id;
  await manager.send(id, '初始化期间排一条');
  const itemId = manager.list()[0].queued[0].id;
  await assert.rejects(() => manager.steerQueued(id, itemId), error => error.status === 409, 'steering during initialization must be 409');
  assert.deepEqual(manager.list()[0].queued.map(item => item.text), ['初始化期间排一条'], 'a rejected steer must leave the queue untouched');
  fake.releaseInitialize();
  await starting;
  await waitFor(() => fake.prompts.length === 1);
  fake.endTurn(fake.prompts[0]);
  await waitFor(() => fake.prompts.length === 2, 'the queued message must still be deliverable after the rejected steer');
  fake.endTurn(fake.prompts[1]);
  await waitFor(() => manager.list()[0].status === 'idle');
  await manager.close(id);
  await assert.rejects(() => manager.steerQueued(id, 'whatever'), error => error.status === 404, 'a destroyed session must be 404');
});

test('interrupt is rejected while the session is still initializing, while queueing stays open', async () => {
  const fake = controlledAdapter({ holdInitialize: true });
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const starting = manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => manager.list().length === 1);
  const id = manager.list()[0].id;
  assert.equal(manager.list()[0].status, 'initializing');

  await assert.rejects(() => manager.send(id, '打断', { interrupt: true }), /初始化中/, 'interrupt must not fire into a session without a session id');
  const queued = await manager.send(id, '初始化期间排一条');
  assert.equal(queued.queuedCount, 1, 'queueing stays open during initialization');

  fake.releaseInitialize();
  await starting;
  await waitFor(() => fake.prompts.length === 1);
  fake.endTurn(fake.prompts[0]);
  await waitFor(() => fake.prompts.length === 2);
  assert.match(fake.prompts[1].params.prompt[0].text, /初始化期间排一条/);
  fake.endTurn(fake.prompts[1]);
  await waitFor(() => manager.list()[0].status === 'idle');
  await manager.close(id);
});

test('sessions persist to the archive and reappear as interrupted after a simulated restart', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'sess-archive-'));
  const fake = fakeAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process, archiveRoot: home });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.requests.some(message => message.method === 'session/prompt'));
  await manager.send(started.id, '补充一条');
  await waitFor(() => manager.list()[0].status === 'idle');

  // 模拟重启：新管理器实例同一运行目录
  const revived = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fakeAdapter().process, archiveRoot: home });
  assert.equal(revived.list().length, 0, 'active sessions live in memory only');
  const archived = await revived.listArchived();
  assert.equal(archived.length, 1);
  assert.equal(archived[0].endStatus, 'interrupted');
  assert.equal(archived[0].project, fixtureProject('owner-alpha/demo'));
  assert.equal(archived[0].messages.length, 4, 'transcript includes both turns and the follow-up');
  await manager.close(started.id);
});

test('closed sessions archive as closed and continue starts a new session with the transcript', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'sess-archive-'));
  const fake = fakeAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process, archiveRoot: home });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => manager.list()[0].status === 'idle');
  await manager.close(started.id);
  const archived = await manager.listArchived();
  assert.equal(archived[0].endStatus, 'closed');
  assert.equal(archived[0].taskTitle, '首轮调度');

  const fake2 = fakeAdapter();
  const manager2 = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake2.process, archiveRoot: home });
  const continued = await manager2.continueSession(started.id);
  assert.equal(continued.continuedFrom, started.id, 'the new session records where it came from');
  assert.equal(continued.title, '首轮调度');
  await waitFor(() => fake2.requests.some(message => message.method === 'session/prompt'));
  const sentPrompt = fake2.requests.find(message => message.method === 'session/prompt');
  assert.match(sentPrompt.params.prompt[0].text, /会话续跑/);
  assert.match(sentPrompt.params.prompt[0].text, /首轮调度/, 'original scheduling brief is included');
  assert.match(sentPrompt.params.prompt[0].text, /先简要汇报上次中断时的状态/);
  await manager2.close(continued.id);
});

test('long task intent survives creation, later replies, archive and continuation into a push', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { buildSessionReplyNotification } = await import('../mobile/src/features/notifications/index.mjs');
  const { createPushDispatcher } = await import('../src/push-dispatch.mjs');
  const home = mkdtempSync(join(tmpdir(), 'sess-title-push-'));
  const fake = fakeAdapter();
  const options = { hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', archiveRoot: home };
  const manager = new SchedulingSessionManager({ ...options, spawnFn: () => fake.process });
  const prompt = '请先仔细看看当前项目里面已有的实现方式和相关文档，然后帮我修复手机通知标题被截断后无法辨认原任务的问题';
  const started = await manager.start({ prompt, project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => manager.list()[0].status === 'idle');
  await manager.send(started.id, '接下来只检查登录页面');
  await waitFor(() => manager.list()[0].status === 'idle');
  await manager.close(started.id);
  assert.equal((await manager.listArchived())[0].taskTitle, '修复手机通知标题被截断');

  const resumed = new SchedulingSessionManager({ ...options, spawnFn: () => fakeAdapter().process });
  const continued = await resumed.continueSession(started.id);
  try {
    await waitFor(() => resumed.list()[0].status === 'idle');
    assert.equal(continued.title, '修复手机通知标题被截断');
    const descriptor = buildSessionReplyNotification({ ...resumed.list()[0], project: '/p/multiagent-autoloop', messages: [{ role: 'agent', text: '已完成修复和测试', at: '2026-12-07T00:00:00Z' }] });
    const sent = [];
    const dispatcher = createPushDispatcher({
      consoleName: '公司', huawei: { clientId: 'test', clientSecret: 'test', appId: 'test', tokenUrl: 'https://oauth.fake', apiBase: 'https://push.fake' },
      listTargets: () => [{ id: 'device', pushToken: 'fake-token', origin: 'https://console.example' }],
      fetchImpl: async (url, init) => {
        if (url === 'https://oauth.fake') return { status: 200, json: async () => ({ access_token: 'fake-access', expires_in: 3600 }) };
        sent.push(JSON.parse(init.body));
        return { status: 200, json: async () => ({ code: '80000000' }) };
      },
    });
    assert.deepEqual(await dispatcher.dispatch(descriptor), ['device']);
    const notif = sent[0].message.notification;
    assert.match(notif.body, /修复手机通知标题被截断/, '取消 30 字上限后完整保留原任务摘要');
    assert.match(notif.body, /已完成修复和测试/, '完整保留回复正文');
    assert.doesNotMatch(notif.body, /请先|登录/);
    assert.equal(sent[0].message.android.notification.style, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(sent[0]), 'utf8') < 4096);
  } finally { await resumed.close(continued.id); }
});

test('continueSession rejects unknown archives', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fakeAdapter().process, archiveRoot: mkdtempSync(join(tmpdir(), 'sess-archive-')) });
  await assert.rejects(() => manager.continueSession('99999999-9999-9999-9999-999999999999'), /存档不存在/);
});

test('active in-memory sessions never appear in the archived list', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'sess-archive-'));
  const fake = fakeAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process, archiveRoot: home });
  await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.requests.some(message => message.method === 'session/prompt'));
  const archived = await manager.listArchived();
  assert.equal(archived.length, 0, 'an active session must not surface as archived while it lives in memory');
  await manager.close(manager.list()[0].id);
});

test('an adapter crash persists the error end-status so a restart shows 异常结束', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'sess-archive-'));
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process, archiveRoot: home });
  const started = await manager.start({ prompt: '首轮调度', project: fixtureProject('owner-alpha/demo') });
  await waitFor(() => fake.prompts.length === 1);
  fake.process.kill();
  await waitFor(() => manager.list()[0].status === 'error');
  const { SessionArchive } = await import('../src/session-archive.mjs');
  const record = await new SessionArchive(home).read(started.id);
  assert.equal(record.endStatus, 'error', 'the crash must reach the archive, not stay active');
  await manager.close(started.id);
});

// ---- #96：ACP 时代旧存档分类回归（假 Hub 复刻 #92/#94 的真实响应形状）----
const HUB_CONFIG = { hubUrl: 'http://127.0.0.1:9', ownerKey: 'owner-key', sourceKey: 'source-key' };

function legacyHubClient(overrides = {}) {
  const calls = [];
  let nextEventId = overrides.firstEventId ?? 7184;
  return {
    calls,
    async postEvent(config, event) {
      calls.push(['postEvent', event]);
      if (overrides.postError) throw overrides.postError;
      return { event: nextEventId++, duplicate: false, routed: true, paused: false };
    },
    async readEvent(config, eventId) {
      calls.push(['readEvent', eventId]);
      if (overrides.readError) throw overrides.readError;
      return { event: eventId, routed: true, paused: false, runs: overrides.runs ?? [{ run: 6586, state: 'running' }] };
    },
    async cancelRun(config, runId) { calls.push(['cancelRun', runId]); return { ok: true }; },
  };
}

function legacyHubManager(home, client) {
  return new SchedulingSessionManager({
    cwd: '/x', adapterPath: '/a.js',
    spawnFn: () => { throw new Error('scheduling sessions must never spawn a private ACP'); },
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client }),
    archiveRoot: home,
  });
}

// 直接落 ACP 时代 scheduling 存档：agent 为 Codex ACP、没有 .hub.json 旁车。
function writeLegacyAcpArchive(home, id, project, { agent = 'Codex ACP' } = {}) {
  const dir = path.join(home, 'console-sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, kind: 'scheduling', project, agent,
    prompt: 'ACP 时代调度',
    messages: [{ role: 'user', text: '旧存档', at: '2026-11-16T01:00:00Z' }],
    createdAt: '2026-11-16T01:00:00Z', updatedAt: '2026-11-17T01:00:00Z', closedAt: null, endStatus: 'interrupted',
  }));
}

function writeHubShapeArchive(home, id, project, hub) {
  const dir = path.join(home, 'console-sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, kind: 'scheduling', project, agent: HUB_SCHEDULING_AGENT_LABEL,
    prompt: 'Hub 接线后的调度',
    messages: [{ role: 'user', text: 'Hub 形态', at: '2026-11-18T06:00:00Z' }],
    createdAt: '2026-11-18T06:00:00Z', updatedAt: '2026-11-18T06:05:00Z', closedAt: null, endStatus: 'interrupted',
  }));
  writeFileSync(path.join(dir, `${id}.hub.json`), JSON.stringify(hub));
}

test('#96 ACP-era archives stay historical, never get a hub sidecar, and never block a new scheduling session', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'legacy-archive-'));
  const project = fixtureProject('owner/legacy');
  const oldIds = ['b0882d18-0000-0000-0000-000000000001', '59b6a1cf-0000-0000-0000-000000000002', '17c34d27-0000-0000-0000-000000000003'];
  for (const id of oldIds) writeLegacyAcpArchive(home, id, project);

  const client = legacyHubClient();
  const manager = legacyHubManager(home, client);
  await manager.restoreFromHub();
  assert.equal(manager.list().length, 0, 'ACP-era archives must not surface as active/待复核 sessions');
  assert.equal(client.calls.length, 0, 'no numeric event id means no speculative Hub read');
  const sidecars = readdirSync(path.join(home, 'console-sessions')).filter(name => name.endsWith('.hub.json'));
  assert.equal(sidecars.length, 0, 'recovery must not fabricate Hub sidecars for ACP-era archives');
  const archived = await manager.listArchived();
  assert.deepEqual(archived.map(item => item.id).sort(), [...oldIds].sort(), 'legacy archives remain visible in the history area');

  const created = await manager.start({ project, prompt: '新建调度会话' });
  assert.equal(created.project, project, 'a new scheduling session must be creatable for the same project');
  assert.equal(manager.list().length, 1, 'only the brand-new session is active');

  const revived = legacyHubManager(home, legacyHubClient());
  await revived.restoreFromHub();
  assert.equal(revived.list().length, 1, 'after restart only the hub-shape session is active');
  assert.equal(revived.list()[0].id, created.id, 'the restarted view is the real Hub session, not a legacy archive');
});

test('#96 forged sidecar with a non-numeric lastEventId is treated as a legacy archive', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'legacy-forged-'));
  const id = 'f60295a6-0000-0000-0000-000000000001';
  const dir = path.join(home, 'console-sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, kind: 'scheduling', project: fixtureProject('owner/legacy'), agent: HUB_SCHEDULING_AGENT_LABEL,
    prompt: '被误判的旧会话', messages: [],
    createdAt: '2026-11-17T01:00:00Z', updatedAt: '2026-11-17T01:05:00Z', closedAt: null, endStatus: 'interrupted',
  }));
  writeFileSync(path.join(dir, `${id}.hub.json`), JSON.stringify({
    sessionId: id, subject: `scheduling:${id}`, turn: 1, lastEventId: null, runId: null,
  }));

  const client = legacyHubClient();
  const manager = legacyHubManager(home, client);
  await manager.restoreFromHub();
  assert.equal(manager.list().length, 0, 'a null lastEventId must not be mistaken for a Hub shape');
  assert.equal(client.calls.length, 0, 'a legacy archive must not trigger a Hub read');
  assert.equal((await manager.listArchived()).length, 1, 'it stays visible in history');
  const created = await manager.start({ project: fixtureProject('owner/legacy'), prompt: '新建' });
  assert.equal(created.project, fixtureProject('owner/legacy'));
});

test('#96 hub-shape archives still reconcile through GET runs[0] (no #94 regression)', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'hub-shape-'));
  const id = 'aaaaaaaa-0000-0000-0000-000000000001';
  writeHubShapeArchive(home, id, fixtureProject('owner/demo'), { sessionId: id, subject: `scheduling:${id}`, turn: 2, lastEventId: 7191, runId: null });
  const client = legacyHubClient({ firstEventId: 7191, runs: [{ run: 6592, state: 'running' }] });
  const manager = legacyHubManager(home, client);
  await manager.restoreFromHub();
  assert.equal(manager.list().length, 1);
  assert.equal(manager.list()[0].status, 'running', 'a legal sidecar is reconciled as before');
  assert.equal(manager.list()[0].hubRunId, 6592);
  assert.deepEqual(client.calls.filter(call => call[0] === 'readEvent').map(call => call[1]), [7191]);
});

test('#96 recovery never fabricates a hub sidecar when lastEventId is missing', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'lost-sidecar-'));
  const id = 'cccccccc-0000-0000-0000-000000000001';
  writeHubShapeArchive(home, id, fixtureProject('owner/demo'), { sessionId: id, subject: `scheduling:${id}`, turn: 2, lastEventId: 7191, runId: null });
  const sidecar = path.join(home, 'console-sessions', `${id}.hub.json`);
  const { unlinkSync } = await import('node:fs');
  unlinkSync(sidecar); // 模拟 Hub 形态会话的旁车丢失，recovery 不得凭空补写
  const client = legacyHubClient();
  const manager = legacyHubManager(home, client);
  await manager.restoreFromHub();
  assert.equal(manager.list().length, 0, 'a lost sidecar is no sidecar: the archive is historical');
  assert.ok(!existsSync(sidecar), 'a missing lastEventId must never be fabricated into a hub sidecar');
  assert.equal((await manager.listArchived()).length, 1, 'it stays visible in history');
  assert.equal(client.calls.length, 0);
});

// ---- #100：Hub 会话状态周期刷新与 claimed 映射（会话 b3be7ce2 / 事件 7267 / run 6663）----
// 假 Hub 像真实中台一样按 claimed → done 推进 state，验证视图随轮询自动跟上。
function sequenceHubClient(states, { failNext = false } = {}) {
  const calls = [];
  let index = 0;
  let flaky = failNext;
  return {
    calls,
    setStates(next) { states = next; index = 0; },
    failOnce() { flaky = true; },
    async postEvent(config, event) {
      calls.push(['postEvent', event]);
      return { event: 7267, duplicate: false, routed: true, paused: false };
    },
    async readEvent(config, eventId) {
      calls.push(['readEvent', eventId]);
      if (flaky) { flaky = false; throw new Error('Hub 暂时不可用'); }
      const state = states[Math.min(index, states.length - 1)];
      index += 1;
      return { event: eventId, routed: true, paused: false, runs: [{ run: 6663, state }] };
    },
    async cancelRun(config, runId) { calls.push(['cancelRun', runId]); return { ok: true }; },
  };
}

function refreshingManager(client, { reconcileMs = 20 } = {}) {
  return new SchedulingSessionManager({
    cwd: '/x', adapterPath: '/a.js',
    spawnFn: () => { throw new Error('Hub scheduling sessions must not spawn a private ACP'); },
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client }),
    hubReconcileMs: reconcileMs,
  });
}

test('#100 claimed maps to running and periodic reconciliation catches done without losing the final state', async () => {
  const client = sequenceHubClient(['claimed', 'done']);
  const manager = refreshingManager(client);
  const session = await manager.start({ project: fixtureProject('owner/demo'), prompt: '周期刷新验证' });
  assert.equal(session.status, 'running', '中台真实 state=claimed 必须映射为运行中，而不是待复核');
  assert.equal(manager.list()[0].status, 'running');

  // 中台转 done 后，下一次前端轮询触发节流对账，视图自动跟上 idle。
  await waitFor(() => manager.list()[0].status === 'idle', 1000);
  assert.equal(manager.list()[0].status, 'idle');

  // 终态不被后续对账翻回：Hub 抖动/失败都不得把已完成的视图刷成待复核。
  const readsBefore = client.calls.filter(call => call[0] === 'readEvent').length;
  client.setStates(['claimed']);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(client.calls.filter(call => call[0] === 'readEvent').length, readsBefore, 'terminal session must stop being polled so its final state is kept');
  assert.equal(manager.list()[0].status, 'idle', 'final state must never be lost by later reconciliation');
  await manager.close(session.id);
});

test('#100 a failed reconciliation degrades only that session to unknown with a readable reason, and can recover', async () => {
  const client = sequenceHubClient(['claimed']);
  const manager = refreshingManager(client);
  const session = await manager.start({ project: fixtureProject('owner/demo'), prompt: '降级验证' });
  assert.equal(session.status, 'running');

  client.failOnce();
  await waitFor(() => {
    const listed = manager.list()[0];
    return listed.status === 'unknown' && /Hub 状态待复核/.test(listed.error || '');
  }, 1000);
  assert.equal(manager.list()[0].status, 'unknown');
  assert.match(manager.list()[0].error, /Hub 状态待复核/);
  assert.equal(manager.list().length, 1, 'a failed reconciliation must not drop the session from the list');

  // 后续对账成功即恢复，且最终态仍能跟上。
  client.setStates(['done']);
  await waitFor(() => manager.list()[0].status === 'idle', 1000);
  assert.equal(manager.list()[0].error, null, 'a successful reconciliation clears the transient reason');
  await manager.close(session.id);
});

test('#100 reconciliation is throttled to at least the configured interval', async () => {
  const client = sequenceHubClient(['claimed']);
  const manager = refreshingManager(client, { reconcileMs: 5000 });
  await manager.start({ project: fixtureProject('owner/demo'), prompt: '节流验证' });
  const reads = () => client.calls.filter(call => call[0] === 'readEvent').length;
  assert.equal(reads(), 1, 'start already reconciles once');
  for (let i = 0; i < 10; i += 1) manager.list();
  assert.equal(reads(), 1, 'rapid list() polls inside the throttle window must not re-read Hub');
  await manager.close(manager.list()[0].id);
});

// ---- #102：close 终态持久化（会话 b3be7ce2 close 后重启复活并堵查重）----
function readSidecar(home, id) {
  return JSON.parse(readFileSync(path.join(home, 'console-sessions', `${id}.hub.json`), 'utf8'));
}

test('#102 close persists a terminal marker into the existing sidecar and a restart does not resurrect or block a new session', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'close-persist-'));
  const project = fixtureProject('owner/close');
  const manager = legacyHubManager(home, legacyHubClient({ runs: [{ run: 6663, state: 'claimed' }] }));
  const session = await manager.start({ project, prompt: 'close 持久化验证' });
  const id = session.id;
  const sidecar = path.join(home, 'console-sessions', `${id}.hub.json`);
  assert.ok(existsSync(sidecar), 'the active Hub session must have a sidecar');
  assert.equal(readSidecar(home, id).closed, undefined, 'an active session must not carry a closed marker');
  const credentials = readSidecar(home, id);

  await manager.close(id);
  assert.equal(manager.list().length, 0, 'close removes the session from the active list');
  const closed = readSidecar(home, id);
  assert.equal(closed.closed, true, 'close must persist the terminal state into the existing sidecar');
  assert.equal(closed.lastEventId, credentials.lastEventId, 'closing must keep the reconcile credentials in the sidecar');
  assert.equal(closed.sessionId, credentials.sessionId);
  assert.equal(closed.subject, credentials.subject);
  assert.equal(closed.turn, credentials.turn);
  assert.equal(readdirSync(path.join(home, 'console-sessions')).filter(name => name.endsWith('.hub.json')).length, 1, 'no extra state file may be introduced');

  // 模拟重启：新实例 restore，用一个会记录调用的假 Hub 证明已关会话不再读状态。
  const revivedClient = legacyHubClient();
  const revived = legacyHubManager(home, revivedClient);
  await revived.restoreFromHub();
  assert.equal(revived.list().length, 0, 'a closed session must not resurrect into the active list');
  assert.equal(revivedClient.calls.filter(call => call[0] === 'readEvent').length, 0, 'a terminal session must not be reconciled on restart');
  const archived = await revived.listArchived();
  assert.ok(archived.some(item => item.id === id), 'the closed session must stay visible in the history area');
  assert.equal(archived.find(item => item.id === id).endStatus, 'closed', 'history must show it as closed');

  const created = await revived.start({ project, prompt: '新建同项目会话' });
  assert.equal(created.project, project, 'a closed session must not block a new session for the same project');
  assert.equal(revived.list().length, 1, 'only the brand-new session is active');
});

test('#102 a legacy sidecar without a closed field stays open (backward compatible) and still occupies the project slot', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'close-legacy-'));
  const project = fixtureProject('owner/legacy-open');
  const id = 'c1030000-0000-0000-0000-000000000001';
  // 旧旁车形状：有合法数字 lastEventId，但没有 closed 字段。
  writeHubShapeArchive(home, id, project, { sessionId: id, subject: `scheduling:${id}`, turn: 2, lastEventId: 7191, runId: null });
  const client = legacyHubClient({ firstEventId: 7191, runs: [{ run: 6592, state: 'running' }] });
  const manager = legacyHubManager(home, client);
  await manager.restoreFromHub();
  assert.equal(manager.list().length, 1, 'an old sidecar without closed must still restore as active');
  assert.equal(manager.list()[0].id, id);
  await assert.rejects(() => manager.start({ project, prompt: '重复项目' }), /已有进行中的调度会话/, 'an old open session must still occupy the dedup slot');
  await manager.close(id);
});

test('#102 a failed terminal write is diagnosable and keeps the in-memory state consistent', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'close-write-fail-'));
  const manager = legacyHubManager(home, legacyHubClient());
  const session = await manager.start({ project: fixtureProject('owner/fail'), prompt: '终态写失败验证' });
  const sidecar = path.join(home, 'console-sessions', `${session.id}.hub.json`);
  unlinkSync(sidecar);
  mkdirSync(sidecar); // 目标变成目录：renameSync 无法覆盖，终态写入抛错
  const statusBefore = manager.list()[0].status;
  await assert.rejects(() => manager.close(session.id), error => error.status === 500 && /终态写入失败|关闭调度会话失败/.test(error.message), 'a terminal write failure must surface a readable diagnosable error');
  assert.equal(manager.list().length, 1, 'the session must remain in memory when its terminal state could not be persisted');
  assert.equal(manager.list()[0].status, statusBefore, 'in-memory status must stay consistent with the unpersisted state');
  assert.equal(readdirSync(path.join(home, 'console-sessions')).filter(name => name.endsWith('.hub.json')).length, 1);
  rmSync(sidecar, { recursive: true });
  await manager.close(session.id); // 恢复可写后能正常关闭
  assert.equal(manager.list().length, 0);
});

test('#102 a closed Hub session can still be continued from the history area', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'close-continue-'));
  const project = fixtureProject('owner/continue');
  const manager = legacyHubManager(home, legacyHubClient());
  const session = await manager.start({ project, prompt: '续跑验证' });
  await manager.close(session.id);

  const revived = legacyHubManager(home, legacyHubClient());
  await revived.restoreFromHub();
  assert.equal(revived.list().length, 0, 'the closed session must stay out of the active list');
  const continued = await revived.continueSession(session.id);
  assert.equal(continued.continuedFrom, session.id, 'continue from history must still work with a terminal sidecar');
  assert.notEqual(continued.id, session.id);
  assert.equal(continued.project, project);
  await revived.close(continued.id);
});

test('attachments are saved and included in the next agent prompt', async () => {
  const fake = fakeAdapter();
  const archiveRoot = mkdtempSync(path.join(tmpdir(), 'session-attachments-manager-'));
  const manager = new SchedulingSessionManager({ hubScheduling: false, archiveRoot, adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  try {
    const started = await manager.start({ project: fixtureProject('/workspace/demo') });
    await waitFor(() => manager.list()[0]?.status === 'idle');
    await manager.send(started.id, '请分析附件', { attachments: [{ name: '说明.md', type: 'text/markdown', dataBase64: Buffer.from('附件正文').toString('base64') }, { name: '截图.png', type: 'image/png', dataBase64: Buffer.from([1, 2]).toString('base64') }] });
    await waitFor(() => fake.requests.filter(request => request.method === 'session/prompt').length >= 2);
    const text = fake.requests.filter(request => request.method === 'session/prompt').at(-1).params.prompt[0].text;
    assert.match(text, /请分析附件/);
    assert.match(text, /附件正文/);
    assert.match(text, /截图\.png/);
    assert.match(text, /session-attachments/);
    await manager.close(started.id);
  } finally {
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test('新建会话随首轮带附件：落盘并进首轮提示词；同项目冲突时不落盘', async () => {
  const fake = fakeAdapter();
  const archiveRoot = mkdtempSync(path.join(tmpdir(), 'session-attachments-start-'));
  const manager = new SchedulingSessionManager({ hubScheduling: false, archiveRoot, adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const attachments = [{ name: '需求.md', type: 'text/markdown', dataBase64: Buffer.from('首轮附件正文').toString('base64') }];
  try {
    const started = await manager.start({ kind: 'normal', prompt: '按这个做', project: fixtureProject('/workspace/demo'), attachments });
    await waitFor(() => fake.requests.some(request => request.method === 'session/prompt'));
    const text = fake.requests.find(request => request.method === 'session/prompt').params.prompt[0].text;
    assert.match(text, /^按这个做/);
    assert.match(text, /首轮附件正文/);
    assert.match(text, /session-attachments/);
    const dirsBefore = readdirSync(path.join(archiveRoot, 'session-attachments')).length;
    await assert.rejects(manager.start({ kind: 'normal', prompt: '再来', project: fixtureProject('/workspace/demo'), attachments }), /已有进行中/);
    assert.equal(readdirSync(path.join(archiveRoot, 'session-attachments')).length, dirsBefore);
    await manager.close(started.id);
  } finally {
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test('会话产物只列本会话亲手建/改的文件：空闲期间别人写的文件不混入，也不列历史文件', async () => {
  const project = fixtureProject('artifact-ownership-demo');
  mkdirSync(path.join(project, 'docs'), { recursive: true });
  writeFileSync(path.join(project, 'docs', 'old.md'), '# 历史文档\n');
  let prompts = 0;
  const fake = fakeAdapter({ onPrompt: () => {
    prompts += 1;
    writeFileSync(path.join(project, 'docs', `turn-${prompts}.md`), `# 第 ${prompts} 轮产物\n`);
  } });
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: project, adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.process });
  const waitIdle = async id => {
    const startedAt = Date.now();
    for (;;) {
      const list = await manager.list();
      const current = list.find(item => item.id === id);
      if (current && current.status === 'idle') return;
      if (Date.now() - startedAt > 3000) throw new Error('会话未在预期时间内回到待命');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const started = await manager.start({ prompt: '写第一轮报告', project });
  try {
    await waitIdle(started.id);
    const first = await manager.listSessionArtifacts(started.id);
    assert.deepEqual(first.map(file => file.path), ['docs/turn-1.md'], '只列本轮新建的产物，历史文档不列');
    // 空闲期间别的会话在同一目录写文件：不得出现在本会话产物里
    writeFileSync(path.join(project, 'docs', 'other-session.md'), '# 别的会话\n');
    assert.deepEqual((await manager.listSessionArtifacts(started.id)).map(file => file.path), ['docs/turn-1.md']);
    await manager.send(started.id, '写第二轮报告');
    await waitIdle(started.id);
    const third = (await manager.listSessionArtifacts(started.id)).map(file => file.path).sort();
    assert.deepEqual(third, ['docs/turn-1.md', 'docs/turn-2.md'], '两轮产物都在，空窗期他人文件仍不混入');
  } finally {
    await manager.close(started.id).catch(() => {});
  }
});

test('#935 Hub 调度会话连续发两条消息时维护 pendingEventIds，前一条完成后不丢回复', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'hub-two-turns-'));
  const project = fixtureProject('owner/two-turns');
  const states = new Map([[7184, { run: 6586, state: 'claimed', summary: '' }], [7185, { run: 6587, state: 'queued', summary: '' }]]);
  let nextId = 7184;
  const client = {
    async postEvent() { return { event: nextId++, duplicate: false, routed: ['调度会话执行'], paused: [] }; },
    async readEvent(_cfg, eventId) { return { event: eventId, routed: ['调度会话执行'], paused: [], runs: [states.get(eventId)] }; },
    async cancelRun() { return { ok: true }; },
  };
  const manager = new SchedulingSessionManager({
    cwd: '/x', adapterPath: '/a.js',
    spawnFn: () => { throw new Error('must not spawn private ACP'); },
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: home }, hubClient: client }),
    archiveRoot: home,
    hubReconcileMs: 0,
  });
  try {
    const started = await manager.start({ project, prompt: '消息一' });
    await manager.send(started.id, '消息二');
    states.set(7184, { run: 6586, state: 'done', summary: '回复一' });
    states.set(7185, { run: 6587, state: 'claimed', summary: '' });
    manager.list();
    await waitFor(() => manager.list()[0].messages.some(m => m.role === 'agent' && m.text === '回复一'));
    states.set(7185, { run: 6587, state: 'done', summary: '回复二' });
    manager.list();
    await waitFor(() => manager.list()[0].status === 'idle');
    assert.deepEqual(manager.list()[0].messages.filter(m => m.role === 'agent').map(m => m.text), ['回复一', '回复二']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('design approvePlan: 空闲首次放行后自动发送控制台放行通知轮，转录标明来自控制台，重复放行不再发', async () => {
  const fake = controlledAdapter();
  const home = mkdtempSync(path.join(tmpdir(), 'approve-notify-idle-'));
  const manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: '/workspace/control-plane',
    adapterPath: '/fixed/codex-acp.js',
    spawnFn: () => fake.process,
    archiveRoot: home,
  });
  try {
    const started = await manager.start({ kind: 'design', prompt: '请设计方案并拆解 DAG', project: fixtureProject('owner-alpha/design-idle') });
    await waitFor(() => fake.prompts.length === 1);
    fake.endTurn(fake.prompts[0], '计划已定稿');
    await waitFor(() => manager.list()[0]?.status === 'idle');

    const approved = await manager.approvePlan(started.id);
    assert.equal(approved.planApproved, true);
    assert.equal(approved.notifyError, undefined);
    await waitFor(() => fake.prompts.length === 2);

    const notifyPrompt = fake.prompts[1].params.prompt[0].text;
    assert.match(notifyPrompt, /^【控制台】/, '放行通知必须标明来自控制台');
    assert.match(notifyPrompt, /放行落盘/);
    assert.match(notifyPrompt, /AGENTS\.md §10/);

    const systemNotices = approved.messages.filter(m => m.role === 'system' && m.text.startsWith('【控制台】'));
    assert.equal(systemNotices.length, 1, '转录里有一条 role=system 的控制台放行通知');
    assert.equal(systemNotices[0].text, notifyPrompt);
    assert.equal(approved.messages.filter(m => m.role === 'user' && m.text.includes('放行落盘')).length, 0, '不得冒充主人原话');

    fake.endTurn(fake.prompts[1], '已落盘并登记 GitHub 事项');
    await waitFor(() => manager.list()[0]?.status === 'idle');

    const again = await manager.approvePlan(started.id);
    assert.equal(again.planApproved, true);
    assert.equal(again.notifyError, undefined);
    assert.equal(fake.prompts.length, 2, '重复放行不得再次发送通知轮');
    assert.equal(again.messages.filter(m => m.role === 'system' && m.text.startsWith('【控制台】')).length, 1, '重复放行不得重复写转录');
  } finally {
    await manager.close(manager.list()[0]?.id).catch(() => {});
    manager.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('design approvePlan: 会话正在回复时放行通知进入队列且不打断当前轮，本轮结束后发出', async () => {
  const fake = controlledAdapter();
  const manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: '/workspace/control-plane',
    adapterPath: '/fixed/codex-acp.js',
    spawnFn: () => fake.process,
  });
  try {
    const started = await manager.start({ kind: 'design', prompt: '设计并拆解任务', project: fixtureProject('owner-alpha/design-busy') });
    await waitFor(() => fake.prompts.length === 1);
    assert.equal(manager.list()[0].status, 'running');

    const approved = await manager.approvePlan(started.id);
    assert.equal(approved.planApproved, true);
    assert.equal(approved.notifyError, undefined);
    assert.equal(approved.status, 'running', '正在回复时不得打断当前轮');
    assert.equal(fake.prompts.length, 1, '当前轮未结束前不得抢发通知轮');
    assert.equal(fake.requests.filter(r => r.method === 'session/cancel').length, 0, '不得向适配器发 session/cancel');
    assert.equal(approved.queuedCount, 0, '控制台通知不算主人排队消息');

    // 主人清空草稿队列不应把控制台放行通知清掉
    await manager.clearQueued(started.id);

    fake.endTurn(fake.prompts[0], '这是定稿说明');
    await waitFor(() => fake.prompts.length === 2);
    const notifyPrompt = fake.prompts[1].params.prompt[0].text;
    assert.match(notifyPrompt, /^【控制台】/);
    assert.match(notifyPrompt, /放行落盘/);

    fake.endTurn(fake.prompts[1], '已完成落盘');
    await waitFor(() => manager.list()[0]?.status === 'idle');
    const roles = manager.list()[0].messages.map(m => `${m.role}:${m.text.slice(0, 5)}`);
    assert.equal(roles[1], 'agent:这是定稿说');
    assert.equal(roles[2], 'system:【控制台】');
    assert.equal(roles[3], 'agent:已完成落盘');
  } finally {
    await manager.close(manager.list()[0]?.id).catch(() => {});
    manager.dispose();
  }
});

test('design approvePlan: 放行失败时不发送放行通知', async () => {
  const fake = fakeAcp({ permissions: [], collaborationMismatch: true });
  const manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: '/workspace/control-plane',
    adapterPath: '/fixed/codex-acp.js',
    spawnFn: () => fake.child,
  });
  try {
    const started = await manager.start({ kind: 'design', prompt: '设计方案', project: fixtureProject('owner-alpha/design-fail') });
    await waitFor(() => manager.list()[0]?.status === 'idle');
    const promptCountBefore = fake.requests.filter(r => r.method === 'session/prompt').length;

    await assert.rejects(() => manager.approvePlan(started.id), /协作模式/);
    const current = manager.list()[0];
    assert.equal(current.planApproved, false);
    assert.equal(fake.requests.filter(r => r.method === 'session/prompt').length, promptCountBefore, '放行失败不得发通知轮');
    assert.equal(current.messages.filter(m => m.role === 'system').length, 0);
  } finally {
    manager.dispose();
  }
});

test('design approvePlan: 投递失败时不回滚放行，返回 notifyError 并记日志', async () => {
  const fake = fakeAcp({ permissions: [], promptError: 'upstream turn error' });
  const home = mkdtempSync(path.join(tmpdir(), 'approve-notify-err-'));
  const manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: '/workspace/control-plane',
    adapterPath: '/fixed/codex-acp.js',
    spawnFn: () => fake.child,
    archiveRoot: home,
  });
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  try {
    const started = await manager.start({ kind: 'design', prompt: '设计方案', project: fixtureProject('owner-alpha/design-notify-err') });
    await waitFor(() => manager.list()[0]?.status === 'error');
    const promptCountBefore = fake.requests.filter(r => r.method === 'session/prompt').length;

    const approved = await manager.approvePlan(started.id);
    assert.equal(approved.planApproved, true, '投递失败不得回滚放行状态');
    assert.equal(typeof approved.notifyError, 'string');
    assert.ok(approved.notifyError.length > 0, '返回结果必须包含 notifyError');
    assert.equal(manager.list()[0].planApproved, true, '会话列表照常显示已放行');
    assert.equal(fake.requests.filter(r => r.method === 'session/prompt').length, promptCountBefore, '无法投递时不再发 prompt');
    assert.equal(approved.messages.filter(m => m.role === 'system' && m.text.startsWith('【控制台】')).length, 0, '未送达时不写假转录');
    assert.ok(errors.some(line => line.includes('放行通知投递失败')), '投递失败必须记录日志');
  } finally {
    console.error = originalError;
    manager.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('Antigravity 设计会话在精简服务环境中加载白名单 Gemini 认证变量、剥离全权限与父会话变量并严格保持 Plan Mode 护栏', async t => {
  const userHome = mkdtempSync(path.join(tmpdir(), 'agy-service-home-'));
  const archiveRoot = mkdtempSync(path.join(tmpdir(), 'agy-service-archive-'));
  mkdirSync(path.join(userHome, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(path.join(userHome, '.gemini', 'antigravity-cli', '.env'), [
    'GEMINI_API_KEY="fixture-gemini-key"',
    'GOOGLE_GEMINI_BASE_URL="https://gemini-fixture.example"',
    'AGY_LLM_GATEWAY_URL="https://gw-fixture.example"',
    'AGY_LLM_GATEWAY_API_KEY="fixture-gw-key"',
    'AGY_LLM_GATEWAY_WIRE_PROTOCOL="openai"',
    'LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS="1"',
    'LOVBROWSER_ANTIGRAVITY_CLI_MODEL="override-model"',
    'LOVBROWSER_API_TOKEN="should-not-leak"',
  ].join('\n'), { mode: 0o600 });

  const touchedKeys = [
    'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL',
    'AGY_LLM_GATEWAY_URL', 'AGY_LLM_GATEWAY_API_KEY', 'AGY_LLM_GATEWAY_WIRE_PROTOCOL',
    'LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS', 'LOVBROWSER_ANTIGRAVITY_CLI_MODEL',
    'LOVBROWSER_API_TOKEN', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT',
  ];
  const savedEnv = Object.fromEntries(touchedKeys.map(k => [k, process.env[k]]));
  for (const k of touchedKeys) delete process.env[k];
  process.env.LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS = '1';
  process.env.ANTIGRAVITY_CONVERSATION_ID = 'parent-conv-id';
  process.env.ANTIGRAVITY_AGENT = '1';

  let spawnedEnv = null;
  let rejectPlanMode = false;
  const makeAgyFake = () => {
    const requests = [];
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let buffer = '';
    const child = {
      stdin, stdout, stderr, pid: 5151,
      kill() { stdout.end(); },
    };
    const respond = (req, result) => stdout.write(jsonLine({ jsonrpc: '2.0', id: req.id, result }));
    stdin.on('data', chunk => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        requests.push(req);
        if (req.method === 'initialize') {
          respond(req, { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'antigravity-acp', title: 'Antigravity ACP Server' } });
        } else if (req.method === 'session/new') {
          if (!spawnedEnv?.GEMINI_API_KEY || !spawnedEnv?.AGY_LLM_GATEWAY_API_KEY) {
            stdout.write(jsonLine({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Authentication required' } }));
          } else {
            respond(req, {
              sessionId: 'agy-design-1',
              configOptions: [
                { id: 'model', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] },
                { id: 'thought_level', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }] },
                { id: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
              ],
            });
          }
        } else if (req.method === 'session/set_mode') {
          respond(req, {});
        } else if (req.method === 'session/set_config_option') {
          const appliedValue = rejectPlanMode && req.params.configId === 'mode' ? 'default' : req.params.value;
          respond(req, { configOptions: [{ id: req.params.configId, currentValue: appliedValue }] });
        } else if (req.method === 'session/prompt') {
          stdout.write(jsonLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-design-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '规划就绪' } } } }));
          respond(req, { stopReason: 'end_turn' });
        } else if (req.method === 'session/close' || req.method === 'session/cancel') {
          respond(req, {});
        }
      }
    });
    return { child, requests };
  };

  let lastFake = null;
  const manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: '/workspace/control-plane',
    adapterPath: '/fixed/codex-acp.js',
    archiveRoot,
    userHome,
    sessionLaunch: async () => ({
      use: 'acp',
      platform: 'antigravity',
      label: 'Antigravity',
      model: 'gemini-4-carbon-medium',
      command: ['/fixed/agy', 'acp'],
    }),
    spawnFn: (_cmd, _args, opts) => {
      spawnedEnv = { ...opts.env };
      lastFake = makeAgyFake();
      return lastFake.child;
    },
  });

  t.after(() => {
    manager.dispose();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(userHome, { recursive: true, force: true });
    rmSync(archiveRoot, { recursive: true, force: true });
  });

  const started = await manager.start({
    kind: 'design',
    project: fixtureProject('owner/agy-service-auth'),
    prompt: '只读规划验证',
  });
  await waitFor(() => manager.list()[0]?.status === 'idle');
  assert.equal(started.planApproved, false);
  assert.equal(spawnedEnv.GEMINI_API_KEY, 'fixture-gemini-key');
  assert.equal(spawnedEnv.GOOGLE_GEMINI_BASE_URL, 'https://gemini-fixture.example');
  assert.equal(spawnedEnv.AGY_LLM_GATEWAY_URL, 'https://gw-fixture.example');
  assert.equal(spawnedEnv.AGY_LLM_GATEWAY_API_KEY, 'fixture-gw-key');
  assert.equal(spawnedEnv.AGY_LLM_GATEWAY_WIRE_PROTOCOL, 'openai');
  assert.equal(spawnedEnv.LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS, undefined, '禁止将全权限环境变量传入子会话');
  assert.equal(spawnedEnv.LOVBROWSER_ANTIGRAVITY_CLI_MODEL, undefined, '禁止外部默认模型环境变量干扰 ACP 选型');
  assert.equal(spawnedEnv.LOVBROWSER_API_TOKEN, undefined, '非白名单变量不得注入');
  assert.equal(spawnedEnv.ANTIGRAVITY_CONVERSATION_ID, undefined, '父会话标识必须剥离');
  assert.equal(spawnedEnv.ANTIGRAVITY_AGENT, undefined, '父代理标记必须剥离');

  const methodsCalled = lastFake.requests.map(r => r.method === 'session/set_config_option' ? `${r.method}:${r.params.configId}=${r.params.value}` : r.method);
  const planIdx = methodsCalled.indexOf('session/set_config_option:mode=plan');
  const promptIdx = methodsCalled.indexOf('session/prompt');
  assert.ok(planIdx > 0 && planIdx < promptIdx, `发送首轮提示词前必须先切换并核实 mode=plan: ${methodsCalled.join(' -> ')}`);

  await manager.close(started.id);

  // Plan Mode 护栏失守时必须 fail-closed 关闭且绝不发首轮提示词
  rejectPlanMode = true;
  await assert.rejects(
    () => manager.start({ kind: 'design', project: fixtureProject('owner/agy-plan-guard'), prompt: '不应发出' }),
    /只读 \+ Plan Mode/,
  );
  assert.equal(lastFake.requests.filter(r => r.method === 'session/prompt').length, 0, 'Plan Mode 未核实时严禁发送提示词');
});

test('并发开启同项目同类型 ACP 会话（含异步许可桥窗口）：仅单次派生，并发重复请求返回 409 conflict 不得重复创建', async t => {
  const gate = Promise.withResolvers();
  const codexHomeDir = mkdtempSync(path.join(tmpdir(), 'concurrent-guard-home-'));
  let spawnCount = 0;
  const manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: '/workspace/control-plane',
    adapterPath: '/fixed/codex-acp.js',
    codexHomeDir,
    sessionLaunch: async () => {
      await gate.promise;
      return {
        use: 'acp',
        platform: 'antigravity',
        label: 'Antigravity',
        command: ['/fixed/agy', 'acp'],
        fullAccess: { supported: true, enabled: true, guardedNative: true, configId: 'mode', modeId: 'default' },
      };
    },
    spawnFn: () => {
      spawnCount += 1;
      return fakeAdapter().process;
    },
  });
  t.after(() => {
    gate.resolve();
    manager.dispose();
    rmSync(codexHomeDir, { recursive: true, force: true });
  });

  const projectA = fixtureProject('owner/concurrent-dedup-a');
  const p1 = manager.start({ kind: 'design', project: projectA, prompt: '同一设计请求' });
  const p2 = manager.start({ kind: 'design', project: projectA, prompt: '同一设计请求' });
  const p3 = manager.start({ kind: 'design', project: projectA, prompt: '不同提示词并发冲突' });

  gate.resolve();
  const outcomes = await Promise.allSettled([p1, p2, p3]);
  const fulfilled = outcomes.filter(item => item.status === 'fulfilled');
  const rejected = outcomes.filter(item => item.status === 'rejected');
  assert.equal(fulfilled.length, 1, '同项目同类型并发请求只能成功创建 1 个会话');
  assert.equal(rejected.length, 2, '其余并发请求必须返回 409 冲突');
  const created = fulfilled[0].value;
  for (const item of rejected) {
    assert.ok(item.reason instanceof SchedulingSessionError);
    assert.equal(item.reason.status, 409);
    assert.equal(item.reason.conflict?.sessionId, created.id);
  }
  assert.equal(spawnCount, 1, '任何情况下都只能派生 1 个 ACP 子进程');
  assert.equal(manager.list().length, 1);
});

test('WorkBuddy/CodeBuddy ACP session/new 返回 Authentication required 时直接失败并附带原生终端登录与沙盒排查指引', async t => {
  const archiveRoot = mkdtempSync(path.join(tmpdir(), 'wb-auth-err-'));
  const requests = [];
  const makeUnauthFake = () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let buffer = '';
    const child = { stdin, stdout, stderr, pid: 5252, kill() { stdout.end(); } };
    stdin.on('data', chunk => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        requests.push(req);
        if (req.method === 'initialize') {
          stdout.write(jsonLine({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, authMethods: [{ id: 'internal', name: 'Login with WeChat' }] } }));
        } else if (req.method === 'session/new') {
          stdout.write(jsonLine({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Authentication required', data: { category: 'auth' } } }));
        }
      }
    });
    return child;
  };
  const manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: '/workspace/control-plane',
    adapterPath: '/fixed/codex-acp.js',
    archiveRoot,
    sessionLaunch: async () => ({
      use: 'acp',
      platform: 'workbuddy',
      label: 'WorkBuddy / CodeBuddy',
      model: 'hy4flash-free',
      command: ['/usr/local/bin/codebuddy', '--acp', '--permission-mode', 'default'],
    }),
    spawnFn: () => makeUnauthFake(),
  });
  t.after(() => {
    manager.dispose();
    rmSync(archiveRoot, { recursive: true, force: true });
  });

  await assert.rejects(
    () => manager.start({ kind: 'normal', project: fixtureProject('owner/wb-auth-err'), prompt: '测试' }),
    error => {
      assert.match(error.message, /^开启普通会话失败：Authentication required（/);
      assert.match(error.message, /原生终端.*\/login/);
      assert.match(error.message, /沙盒/);
      return true;
    },
  );
  assert.equal(requests.some(r => r.method === 'authenticate'), false, '不应在 initialize 后擅自调用 authenticate');
  assert.equal(requests.some(r => r.method === 'session/prompt'), false);
});

test('会话开启失败脱敏透出 error.data.details 细节（通用 Internal error + no rollout found 实况，复审 P1）', async t => {
  // session/load 返回 -32603 "Internal error"、细节在 data.details（"no rollout found"）时，
  // 报错必须脱敏并单行透出细节，否则 resume 失败判定正则不命中，worker 只能空转重试。
  const archiveRoot = mkdtempSync(path.join(tmpdir(), 'wb-details-err-'));
  const makeDetailsFake = () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let buffer = '';
    const child = { stdin, stdout, stderr, pid: 5253, kill() { stdout.end(); } };
    stdin.on('data', chunk => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.method === 'initialize') {
          stdout.write(jsonLine({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true } } }));
        } else if (req.method === 'session/load') {
          stdout.write(jsonLine({
            jsonrpc: '2.0',
            id: req.id,
            error: {
              code: -32603,
              message: 'Internal error',
              data: { details: 'no rollout found\nfor thread-x (Bearer tok-secret-1234567890abcdef sk-secretkey1234567890abcdef)' },
            },
          }));
        }
      }
    });
    return child;
  };
  const manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: '/workspace/control-plane',
    adapterPath: '/fixed/codex-acp.js',
    archiveRoot,
    spawnFn: () => makeDetailsFake(),
  });
  t.after(() => {
    manager.dispose();
    rmSync(archiveRoot, { recursive: true, force: true });
  });

  await assert.rejects(
    () => manager.start({
      kind: 'normal',
      project: fixtureProject('owner/wb-details-err'),
      prompt: '续接',
      workerLaunch: { use: 'acp', command: ['/fixture/codex-acp'], platform: 'codex' },
      workerResume: '01a29d9d-thread-x',
    }),
    error => {
      // message 与单行化的 details 都要透出，且凭据已被脱敏
      assert.match(error.message, /Internal error/);
      assert.match(error.message, /no rollout found for thread-x/);
      assert.doesNotMatch(error.message, /\r|\n/);
      assert.doesNotMatch(error.message, /tok-secret-1234567890abcdef|sk-secretkey1234567890abcdef/);
      return true;
    },
  );
});

test('单次显式 tier 持久化并贯穿新建、续接与切换平台；scheduling 传 tier、未知档位及目标平台缺 xhigh 明确 400', async t => {
  const archiveRoot = mkdtempSync(path.join(tmpdir(), 'session-tier-persist-'));
  const codexHomeDir = mkdtempSync(path.join(tmpdir(), 'session-tier-home-'));
  const launchCalls = [];
  const xhighByPlatform = { codex: 'gpt-5.4-xhigh', claude: null, workbuddy: 'wb-xhigh' };
  const fakeSessionLaunch = async (kind, platform, options = {}) => {
    launchCalls.push({ kind, platform, tier: options?.tier || null });
    const id = platform || 'codex';
    const tier = options?.tier || (kind === 'design' ? (xhighByPlatform[id] ? 'xhigh' : 'heavy') : 'standard');
    if (options?.tier === 'xhigh' && !xhighByPlatform[id]) {
      const err = new Error(`平台「${id}」未配置 xhigh 档模型`);
      err.status = 400;
      throw err;
    }
    return {
      use: id === 'claude' ? 'claude' : 'codex',
      platform: id,
      label: id,
      model: tier === 'xhigh' ? xhighByPlatform[id] : `${id}-${tier}`,
      tier,
      command: null,
    };
  };
  const makeManager = () => new SchedulingSessionManager({
    hubScheduling: false,
    cwd: '/workspace/control-plane',
    adapterPath: '/fixed/codex-acp.js',
    claudeAdapterPath: '/fixed/claude-acp.js',
    codexHomeDir,
    archiveRoot,
    sessionLaunch: fakeSessionLaunch,
    spawnFn: () => fakeAdapter().process,
  });
  const manager = makeManager();
  t.after(() => {
    manager.dispose();
    rmSync(archiveRoot, { recursive: true, force: true });
    rmSync(codexHomeDir, { recursive: true, force: true });
  });

  const project = fixtureProject('owner/session-tier-flow');
  // 1. scheduling 传 tier 与未知档位均明确 400
  await assert.rejects(
    () => manager.start({ kind: 'scheduling', project, prompt: '调度', tier: 'standard' }),
    err => err instanceof SchedulingSessionError && err.status === 400,
  );
  await assert.rejects(
    () => manager.start({ kind: 'normal', project, prompt: '普通', tier: 'ultra' }),
    err => err instanceof SchedulingSessionError && err.status === 400,
  );

  // 2. 单次显式 xhigh 创建普通会话，持久化并进入公开视图
  const created = await manager.start({ kind: 'normal', project, prompt: '深度排查', platform: 'codex', tier: 'xhigh' });
  assert.equal(created.tier, 'xhigh');
  assert.equal(created.model, 'gpt-5.4-xhigh');
  assert.deepEqual(launchCalls.at(-1), { kind: 'normal', platform: 'codex', tier: 'xhigh' });
  const waitIdle = async id => {
    for (let i = 0; i < 150; i += 1) {
      if (manager.list({ id })[0]?.status === 'idle') return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`session ${id} did not become idle (status=${manager.list({ id })[0]?.status})`);
  };
  await waitIdle(created.id);

  // 3. 切换到未配 xhigh 的 claude 平台 → 必须继承显式 xhigh 并明确 400，原会话保持开启不降档
  await assert.rejects(
    () => manager.switchPlatform(created.id, { platform: 'claude' }),
    err => err instanceof SchedulingSessionError && err.status === 400 && /xhigh/.test(err.message),
  );
  assert.equal(manager.list({ id: created.id })[0]?.status, 'idle', '切平台 400 后原会话不得关闭');

  // 4. 切换到已配 xhigh 的 workbuddy 平台 → 继承显式 xhigh 并成功
  const switched = await manager.switchPlatform(created.id, { platform: 'workbuddy' });
  assert.equal(switched.platform, 'workbuddy');
  assert.equal(switched.tier, 'xhigh');
  assert.equal(switched.model, 'wb-xhigh');
  assert.deepEqual(launchCalls.at(-1), { kind: 'normal', platform: 'workbuddy', tier: 'xhigh' });
  await waitIdle(switched.id);

  // 5. 关闭归档后跨实例 continueSession 续接 → 持久化显式 xhigh 不丢失
  await manager.close(switched.id);
  const archived = await manager.listArchived();
  assert.equal(archived.find(item => item.id === switched.id)?.tier, 'xhigh');

  const manager2 = makeManager();
  t.after(() => manager2.dispose());
  const continued = await manager2.continueSession(switched.id);
  assert.equal(continued.tier, 'xhigh');
  assert.equal(continued.model, 'wb-xhigh');
  assert.deepEqual(launchCalls.at(-1), { kind: 'normal', platform: 'workbuddy', tier: 'xhigh' });
});

// —— 续跑链解析（continuedTo 正向指针 / continuedFrom 反查）与空转录警示 ——
const CHAIN_UUID_A = '11111111-1111-4111-8111-111111111111';
const CHAIN_UUID_B = '22222222-2222-4222-8222-222222222222';
const CHAIN_UUID_C = '33333333-3333-4333-8333-333333333333';
const CHAIN_UUID_Z = '99999999-9999-4999-8999-999999999999';

test('updateArchiveContinuedTo persists the pointer and reports missing archives', async () => {
  const { mkdtempSync: mk } = await import('node:fs');
  const { tmpdir: td } = await import('node:os');
  const { join: jp } = await import('node:path');
  const { SessionArchive, updateArchiveContinuedTo } = await import('../src/session-archive.mjs');
  const home = mk(jp(td(), 'sess-chain-update-'));
  const archive = new SessionArchive(home);
  await archive.save({ id: CHAIN_UUID_A, kind: 'scheduling', project: '/repo/one', prompt: '首轮', messages: [], updatedAt: '2020-01-01T00:00:00.000Z' });

  const missing = updateArchiveContinuedTo(home, CHAIN_UUID_Z, CHAIN_UUID_B);
  assert.deepEqual(missing, { updated: false, reason: 'not_found' }, '缺档返回 not_found，不凭空建档');

  const written = updateArchiveContinuedTo(home, CHAIN_UUID_A, CHAIN_UUID_B);
  assert.deepEqual(written, { updated: true });
  const record = await archive.read(CHAIN_UUID_A);
  assert.equal(record.continuedTo, CHAIN_UUID_B, 'continuedTo 落盘可回读');
  assert.notEqual(record.updatedAt, '2020-01-01T00:00:00.000Z', 'updatedAt 同步刷新');
});

test('resolveContinuationChain follows multi-hop continuedTo to the live tail', async () => {
  const { mkdtempSync: mk } = await import('node:fs');
  const { tmpdir: td } = await import('node:os');
  const { join: jp } = await import('node:path');
  const { SessionArchive, resolveContinuationChain } = await import('../src/session-archive.mjs');
  const home = mk(jp(td(), 'sess-chain-hops-'));
  const archive = new SessionArchive(home);
  await archive.save({ id: CHAIN_UUID_A, kind: 'scheduling', project: '/repo/one', endStatus: 'closed', continuedTo: CHAIN_UUID_B });
  await archive.save({ id: CHAIN_UUID_B, kind: 'scheduling', project: '/repo/one', endStatus: 'closed', continuedTo: CHAIN_UUID_C });
  await archive.save({ id: CHAIN_UUID_C, kind: 'scheduling', project: '/repo/one', endStatus: 'active' });

  const res = resolveContinuationChain(home, CHAIN_UUID_A, { project: '/repo/one/' });
  assert.equal(res.sessionId, CHAIN_UUID_C, '沿 continuedTo 走到存活末端');
  assert.equal(res.resolved, true);
  assert.equal(res.followed, true);
  assert.equal(res.hops, 2);
  assert.equal(res.live, true);
  assert.equal(res.reason, 'ok');
});

test('resolveContinuationChain falls back to continuedFrom reverse lookup for legacy archives', async () => {
  const { mkdtempSync: mk } = await import('node:fs');
  const { tmpdir: td } = await import('node:os');
  const { join: jp } = await import('node:path');
  const { SessionArchive, resolveContinuationChain } = await import('../src/session-archive.mjs');
  const home = mk(jp(td(), 'sess-chain-legacy-'));
  const archive = new SessionArchive(home);
  await archive.save({ id: CHAIN_UUID_A, kind: 'scheduling', project: '/repo/one', endStatus: 'closed' });
  await archive.save({ id: CHAIN_UUID_B, kind: 'scheduling', project: '/repo/one', endStatus: 'active', continuedFrom: CHAIN_UUID_A });

  const res = resolveContinuationChain(home, CHAIN_UUID_A, { project: '/repo/one' });
  assert.equal(res.sessionId, CHAIN_UUID_B, '无 continuedTo 时按 continuedFrom 反查后继');
  assert.equal(res.resolved, true);
  assert.equal(res.followed, true);
  assert.equal(res.hops, 1);
});

test('resolveContinuationChain terminates on cycles instead of looping forever', async () => {
  const { mkdtempSync: mk } = await import('node:fs');
  const { tmpdir: td } = await import('node:os');
  const { join: jp } = await import('node:path');
  const { SessionArchive, resolveContinuationChain } = await import('../src/session-archive.mjs');
  const home = mk(jp(td(), 'sess-chain-cycle-'));
  const archive = new SessionArchive(home);
  await archive.save({ id: CHAIN_UUID_A, kind: 'scheduling', project: '/repo/one', endStatus: 'closed', continuedTo: CHAIN_UUID_B });
  await archive.save({ id: CHAIN_UUID_B, kind: 'scheduling', project: '/repo/one', endStatus: 'closed', continuedTo: CHAIN_UUID_A });

  const res = resolveContinuationChain(home, CHAIN_UUID_A, { project: '/repo/one' });
  assert.equal(res.resolved, false);
  assert.equal(res.reason, 'session_closed');
  assert.ok(res.hops <= 16, '成环在 maxHops/visited 内终止');
});

test('resolveContinuationChain rejects cross-project chains at start and at successors', async () => {
  const { mkdtempSync: mk } = await import('node:fs');
  const { tmpdir: td } = await import('node:os');
  const { join: jp } = await import('node:path');
  const { SessionArchive, resolveContinuationChain } = await import('../src/session-archive.mjs');
  const home = mk(jp(td(), 'sess-chain-cross-'));
  const archive = new SessionArchive(home);
  await archive.save({ id: CHAIN_UUID_A, kind: 'scheduling', project: '/repo/one', endStatus: 'closed', continuedTo: CHAIN_UUID_B });
  await archive.save({ id: CHAIN_UUID_B, kind: 'scheduling', project: '/repo/two', endStatus: 'active' });

  const successor = resolveContinuationChain(home, CHAIN_UUID_A, { project: '/repo/one' });
  assert.deepEqual(successor, { sessionId: null, resolved: false, crossProject: true, reason: 'cross_project' }, '后继归属他项目即拒绝');

  const start = resolveContinuationChain(home, CHAIN_UUID_A, { project: '/repo/two' });
  assert.equal(start.reason, 'cross_project', '起点归属他项目同样拒绝');
  assert.equal(start.crossProject, true);
});

test('resolveContinuationChain reports session_closed and not_found shapes', async () => {
  const { mkdtempSync: mk } = await import('node:fs');
  const { tmpdir: td } = await import('node:os');
  const { join: jp } = await import('node:path');
  const { SessionArchive, resolveContinuationChain } = await import('../src/session-archive.mjs');
  const home = mk(jp(td(), 'sess-chain-closed-'));
  const archive = new SessionArchive(home);
  await archive.save({ id: CHAIN_UUID_A, kind: 'scheduling', project: '/repo/one', endStatus: 'closed' });

  const closed = resolveContinuationChain(home, CHAIN_UUID_A, { project: '/repo/one', getSession: () => null });
  assert.deepEqual(closed, {
    sessionId: null, lastSessionId: CHAIN_UUID_A, resolved: false, closed: true, followed: false, hops: 0, reason: 'session_closed',
  });

  const missing = resolveContinuationChain(home, CHAIN_UUID_Z, { project: '/repo/one', getSession: () => null });
  assert.deepEqual(missing, { sessionId: null, resolved: false, reason: 'not_found' }, '内存与磁盘均无起点返回 not_found');

  const memLive = resolveContinuationChain(home, CHAIN_UUID_Z, { isLive: id => id === CHAIN_UUID_Z });
  assert.equal(memLive.reason, 'ok', '内存 isLive 优先于磁盘缺失');
  assert.equal(memLive.sessionId, CHAIN_UUID_Z);
  assert.equal(memLive.followed, false);
});

test('buildContinuation warns explicitly on empty transcript or missing sidecar', async () => {
  const { mkdtempSync: mk } = await import('node:fs');
  const { tmpdir: td } = await import('node:os');
  const { join: jp } = await import('node:path');
  const { SessionArchive } = await import('../src/session-archive.mjs');
  const home = mk(jp(td(), 'sess-cont-empty-'));
  const archive = new SessionArchive(home);
  await archive.save({ id: CHAIN_UUID_A, kind: 'scheduling', project: '/repo/one', prompt: '首轮', messages: [] });
  await archive.save({ id: CHAIN_UUID_B, kind: 'scheduling', project: '/repo/one', prompt: '首轮', messages: [{ role: 'user', text: '有转录' }] });

  const empty = await archive.buildContinuation(CHAIN_UUID_A);
  assert.match(empty, /无最近对话记录（或旁车缺失，勿臆测历史上下文）/, '空转录显式警示');
  assert.match(empty, /勿臆测历史上下文/);

  const sidecar = await archive.buildContinuation(CHAIN_UUID_B, { missingSidecar: true });
  assert.match(sidecar, /无最近对话记录（或旁车缺失，勿臆测历史上下文）/, '旁车缺失显式警示');
  assert.match(sidecar, /【最近转录】/, '有转录时正文仍保留');

  const normal = await archive.buildContinuation(CHAIN_UUID_B);
  assert.ok(!normal.includes('勿臆测历史上下文'), '完整转录时不误加警示');
});

// ---- 批次1b：续跑指针、投递目标解析、孤儿调度会话恢复、可信收口投递 ----
const CHAIN_A = 'ab100000-0000-0000-0000-000000000001';
const CHAIN_ORPHAN = 'ab200000-0000-0000-0000-000000000002';

function writeSchedulingArchive(home, id, project, { endStatus = 'active', messages = [], agent = HUB_SCHEDULING_AGENT_LABEL, continuedTo = null } = {}) {
  const dir = path.join(home, 'console-sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, kind: 'scheduling', project, agent, continuedTo,
    prompt: '首轮调度说明',
    messages,
    createdAt: '2026-12-01T01:00:00Z', updatedAt: '2026-12-01T02:00:00Z', closedAt: null, endStatus,
  }));
}

test('continueSession 落盘 continuedTo 正向指针，内存与存档一致', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'chain-pointer-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/chain');
  writeSchedulingArchive(home, CHAIN_A, project);
  const manager = legacyHubManager(home, legacyHubClient());
  t.after(() => manager.dispose());
  // 旧会话先经孤儿规则（#1381）恢复进内存：「内存与存档一致」才有内存实体可断言。
  await manager.restoreFromHub();

  const next = await manager.continueSession(CHAIN_A);
  assert.equal(manager.sessions.get(CHAIN_A).continuedTo, next.id, '内存旧会话必须带正向指针');
  const archived = await manager.archive.read(CHAIN_A);
  assert.equal(archived.continuedTo, next.id, 'continuedTo 必须写穿到存档');
  assert.equal(next.continuedFrom, CHAIN_A, '新会话仍如实记 continuedFrom');

  const resolved = manager.resolveDeliverySession(CHAIN_A, { project });
  assert.equal(resolved.sessionId, next.id, '沿指针解析到存活后继');
  assert.equal(resolved.live, true);
  assert.equal(resolved.followed, true);
});

test('continueSession 缺 Hub 旁车时首轮显式标注缺失，且不凭空补写旁车', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'chain-sidecar-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/sidecar');
  writeSchedulingArchive(home, CHAIN_A, project, { messages: [{ role: 'user', text: '历史转录', at: '2026-12-01T01:30:00Z' }] });
  const prompts = [];
  const fake = fakeAdapter({ onPrompt: text => prompts.push(text) });
  const manager = new SchedulingSessionManager({ hubScheduling: false, cwd: '/x', adapterPath: '/a.js', spawnFn: () => fake.process, archiveRoot: home });
  t.after(() => manager.dispose());

  await manager.continueSession(CHAIN_A);
  await waitFor(() => prompts.length >= 1);
  assert.match(prompts[0], /勿臆测历史上下文/, '缺旁车必须显式警示，不得把臆测当历史上下文');
  assert.ok(!existsSync(path.join(home, 'console-sessions', `${CHAIN_A}.hub.json`)), '续跑不得伪造 Hub 旁车');
});

test('#1381 孤儿调度会话（active + 旁车丢失）重建进活动列表并补 lastEventId=0 基准', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'orphan-revive-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/orphan');
  writeSchedulingArchive(home, CHAIN_ORPHAN, project);
  const client = legacyHubClient();
  const manager = legacyHubManager(home, client);
  t.after(() => manager.dispose());

  await manager.restoreFromHub();
  assert.equal(manager.list().length, 1, '孤儿必须回到活动列表');
  assert.equal(manager.list()[0].id, CHAIN_ORPHAN);
  const sidecar = JSON.parse(readFileSync(path.join(home, 'console-sessions', `${CHAIN_ORPHAN}.hub.json`), 'utf8'));
  assert.equal(sidecar.lastEventId, 0, '缺旁车时轮询基准从零起，不伪造历史事件号');
  assert.equal(sidecar.subject, `scheduling:${CHAIN_ORPHAN}`);
  assert.equal(client.calls.length, 0, 'lastEventId=0 不触发投机 Hub 读');

  const delivered = await manager.deliverCloseoutMessage(CHAIN_ORPHAN, { text: 'worker 结论已出', deliveryKey: 'orphan-1' });
  assert.equal(delivered.delivered, true);
  const listed = manager.list({ id: CHAIN_ORPHAN })[0];
  assert.equal(listed.messages.at(-1).text, 'worker 结论已出', 'worker 结论必须回写可见 messages');
  const revived = legacyHubManager(home, legacyHubClient());
  t.after(() => revived.dispose());
  await revived.restoreFromHub();
  assert.equal(revived.list().length, 1, '补建旁车后重启不再掉档');
});

test('#96 已关闭/已中断的普通历史档绝不因孤儿规则复活', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'orphan-guard-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/orphan-guard');
  writeSchedulingArchive(home, CHAIN_A, project, { endStatus: 'interrupted' });
  writeSchedulingArchive(home, CHAIN_ORPHAN, project, { endStatus: 'closed' });
  const manager = legacyHubManager(home, legacyHubClient());
  t.after(() => manager.dispose());

  await manager.restoreFromHub();
  assert.equal(manager.list().length, 0, '非 active 存档一律不复活');
  assert.equal(manager.listArchived && (await manager.listArchived()).length, 2, '仍留在历史区');
  const dir = path.join(home, 'console-sessions');
  assert.equal(readdirSync(dir).filter(name => name.endsWith('.hub.json')).length, 0, '不得为历史档补写旁车');
});

test('deliverCloseoutMessage 经 opts.project 解析存活后继，关闭档不丢投递', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'deliver-chain-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/deliver');
  writeSchedulingArchive(home, CHAIN_A, project);
  const manager = legacyHubManager(home, legacyHubClient());
  t.after(() => manager.dispose());
  // 原会话先恢复进内存，才有关闭动作与「关闭档不丢投递」场景。
  await manager.restoreFromHub();

  const next = await manager.continueSession(CHAIN_A);
  await manager.close(CHAIN_A);
  assert.ok(!manager.sessions.has(CHAIN_A), '原会话已关闭、退出内存');

  const res = await manager.deliverCloseoutMessage(CHAIN_A, { text: '收口结论', deliveryKey: 'deliver-1' }, { project });
  assert.equal(res.delivered, true, '已关闭原会话的投递必须落到存活后继');
  assert.equal(res.live, true);
  assert.equal(res.sessionId, next.id);
  assert.equal(res.continuedFrom, CHAIN_A, '如实标注投递自哪个原会话');
  assert.equal(manager.sessions.get(next.id).messages.at(-1).text, '收口结论');

  const again = await manager.deliverCloseoutMessage(CHAIN_A, { text: '收口结论', deliveryKey: 'deliver-1' }, { project });
  assert.equal(again.idempotent, true, '同一 deliveryKey 重复投递幂等');
  assert.equal(manager.sessions.get(next.id).messages.filter(item => item.deliveryKey === 'deliver-1').length, 1);
});

test('deliverCloseoutMessage 如实回报跨项目、已关闭与不存在，绝不假报成功', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'deliver-fail-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/deliver-fail');
  const other = fixtureProject('owner/deliver-fail-other');
  writeSchedulingArchive(home, CHAIN_A, project);
  const manager = legacyHubManager(home, legacyHubClient());
  t.after(() => manager.dispose());

  const cross = await manager.deliverCloseoutMessage(CHAIN_A, { text: 'x' }, { project: other });
  assert.deepEqual(cross, { delivered: false, live: false, reason: 'cross_project', sessionId: null });

  const missing = await manager.deliverCloseoutMessage('ffffffff-0000-0000-0000-000000000009', { text: 'x' }, { project });
  assert.deepEqual(missing, { delivered: false, live: false, reason: 'not_found', sessionId: null });

  writeSchedulingArchive(home, CHAIN_ORPHAN, project, { endStatus: 'closed' });
  const closed = await manager.deliverCloseoutMessage(CHAIN_ORPHAN, { text: 'x' }, { project });
  assert.deepEqual(closed, { delivered: false, live: false, reason: 'session_closed', sessionId: null });
});

test('deliverCloseoutMessage 持久化失败时回滚内存消息并回报 persist_failed', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'deliver-persist-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/deliver-persist');
  writeSchedulingArchive(home, CHAIN_ORPHAN, project);
  const manager = legacyHubManager(home, legacyHubClient());
  t.after(() => manager.dispose());
  await manager.restoreFromHub();
  const before = manager.sessions.get(CHAIN_ORPHAN).messages.length;
  manager.archive.save = async () => { throw new Error('disk full'); };

  const res = await manager.deliverCloseoutMessage(CHAIN_ORPHAN, { text: '收口结论', deliveryKey: 'persist-1' });
  assert.equal(res.delivered, false, '写盘失败绝不得假报成功');
  assert.equal(res.live, true);
  assert.equal(res.reason, 'persist_failed');
  assert.match(res.error, /disk full/);
  assert.equal(res.sessionId, CHAIN_ORPHAN);
  assert.equal(manager.sessions.get(CHAIN_ORPHAN).messages.length, before, '内存消息必须回滚');
  assert.ok(!manager.sessions.get(CHAIN_ORPHAN).messages.some(item => item.deliveryKey === 'persist-1'));
});

test('#1491 续跑链边界：存活起点有存活后继时路由到链尾、跨项目存活起点拒投、缺档起点仍按 continuedFrom 找到后继', async t => {
  const { SessionArchive, resolveContinuationChain } = await import('../src/session-archive.mjs');
  const home = mkdtempSync(path.join(tmpdir(), 'chain-edge-1491-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const archive = new SessionArchive(home);
  const project = fixtureProject('owner/edge-1491');
  const other = fixtureProject('owner/edge-1491-other');

  // 1) A 仍存活但已续跑到存活的 B：必须追到链尾 B，不能停在旧会话 A
  await archive.save({ id: CHAIN_UUID_A, kind: 'scheduling', project, endStatus: 'active', continuedTo: CHAIN_UUID_B });
  await archive.save({ id: CHAIN_UUID_B, kind: 'scheduling', project, endStatus: 'active', continuedFrom: CHAIN_UUID_A });
  const liveTail = resolveContinuationChain(home, CHAIN_UUID_A, {
    project,
    isLive: id => id === CHAIN_UUID_A || id === CHAIN_UUID_B,
  });
  assert.equal(liveTail.reason, 'ok');
  assert.equal(liveTail.sessionId, CHAIN_UUID_B, 'A 仍存活但已续跑 B，必须落到链尾 B');
  assert.equal(liveTail.followed, true);

  // 2) 存活会话归属他项目时即便 isLive=true 也必须拒绝（cross_project）
  const liveCross = resolveContinuationChain(home, CHAIN_UUID_A, {
    project: other,
    isLive: id => id === CHAIN_UUID_A,
  });
  assert.equal(liveCross.reason, 'cross_project');
  assert.equal(liveCross.crossProject, true);
  assert.equal(liveCross.sessionId, null);

  // 3) #1491 真实事故：旧会话档案缺失/404，但新会话带 continuedFrom 指向旧会话 → 仍能反查到存活后继
  const missingOld = '44444444-4444-4444-8444-444444444444';
  const liveNew = '55555555-5555-4555-8555-555555555555';
  await archive.save({ id: liveNew, kind: 'scheduling', project, endStatus: 'active', continuedFrom: missingOld });
  const rescued = resolveContinuationChain(home, missingOld, { project });
  assert.equal(rescued.reason, 'ok', '旧会话缺档时仍须反查 continuedFrom 后继');
  assert.equal(rescued.sessionId, liveNew);
  assert.equal(rescued.followed, true);
});

test('#1491 deliverCloseoutMessage：旧会话仍在内存且已续跑时必须投给后继，且对在内存跨项目/已关闭会话同样拒投', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'deliver-inmem-1491-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/deliver-inmem');
  const other = fixtureProject('owner/deliver-inmem-other');
  writeSchedulingArchive(home, CHAIN_A, project);
  const manager = legacyHubManager(home, legacyHubClient());
  t.after(() => manager.dispose());
  await manager.restoreFromHub();

  // 1) A 仍在内存且未关闭，但已续跑出 B → 投递必须落到 B 而非 A
  const next = await manager.continueSession(CHAIN_A);
  assert.ok(manager.sessions.has(CHAIN_A), '前提：A 仍在内存');
  const res = await manager.deliverCloseoutMessage(CHAIN_A, { text: '收口落链尾', deliveryKey: 'tail-1' }, { project });
  assert.equal(res.delivered, true);
  assert.equal(res.sessionId, next.id, 'A 仍在内存但已续跑 B，收口消息必须落到 B');
  assert.equal(res.continuedFrom, CHAIN_A);
  assert.ok(manager.sessions.get(next.id).messages.some(m => m.text === '收口落链尾'));
  assert.ok(!manager.sessions.get(CHAIN_A).messages.some(m => m.text === '收口落链尾'), '旧会话 A 不得重复或截胡消息');

  // 2) 在内存会话跨项目拒投
  const cross = await manager.deliverCloseoutMessage(next.id, { text: '越界' }, { project: other });
  assert.deepEqual(cross, { delivered: false, live: false, reason: 'cross_project', sessionId: null });

  // 3) 在内存但已标记 closed 的会话拒投
  manager.sessions.get(next.id).status = 'closed';
  manager.sessions.get(next.id).closed = true;
  const closed = await manager.deliverCloseoutMessage(next.id, { text: '已关' }, { project });
  assert.equal(closed.delivered, false);
  assert.equal(closed.reason, 'session_closed');
});

test('#1381 孤儿恢复后被动对账写入 Hub 唤醒结论；ensureHubSessionForWake 唤醒前补建活动态与旁车', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'orphan-passive-1381-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/orphan-passive');
  const other = fixtureProject('owner/orphan-passive-other');
  writeSchedulingArchive(home, CHAIN_ORPHAN, project);

  // 1) 重启恢复：Hub 已有完成的唤醒 run（如 #1381 的 run 82834），restoreFromHub 被动对账写回 messages 与 reconciledRunIds
  const client = {
    ...legacyHubClient(),
    async readState() {
      return {
        runs: [{ id: 82834, state: 'done', subject: `scheduling:${CHAIN_ORPHAN}`, agent: 'claude', summary: '已修好本地同步配置并成功建链' }],
      };
    },
  };
  const manager = legacyHubManager(home, client);
  t.after(() => manager.dispose());
  await manager.restoreFromHub();
  const recovered = manager.sessions.get(CHAIN_ORPHAN);
  assert.ok(recovered, '孤儿必须进入活动表');
  assert.ok(recovered.messages.some(m => m.text.includes('已修好本地同步配置并成功建链')), '被动对账必须把 worker 结论写进 messages');
  assert.ok(recovered.hub.reconciledRunIds.includes(82834), 'reconciledRunIds 必须记录已对账 run');

  // 2) 运行态不重启：另一个孤儿缺 .hub.json 且不在内存，ensureHubSessionForWake 补建活动态与 .hub.json；跨项目/已关闭拒接
  const orphan2 = 'ab300000-0000-0000-0000-000000000003';
  const closedSid = 'ab400000-0000-0000-0000-000000000004';
  writeSchedulingArchive(home, orphan2, project);
  writeSchedulingArchive(home, closedSid, project, { endStatus: 'closed' });

  const deniedCross = manager.ensureHubSessionForWake(orphan2, { project: other });
  assert.equal(deniedCross.ok, false);
  assert.equal(deniedCross.reason, 'cross_project');
  assert.ok(!manager.sessions.has(orphan2), '跨项目拒绝不得把孤儿拉进内存');

  const deniedClosed = manager.ensureHubSessionForWake(closedSid, { project });
  assert.equal(deniedClosed.ok, false);
  assert.equal(deniedClosed.reason, 'session_closed');

  const adopted = manager.ensureHubSessionForWake(orphan2, { project });
  assert.equal(adopted.ok, true);
  assert.equal(adopted.sessionId, orphan2);
  assert.equal(adopted.adopted, true);
  assert.ok(manager.sessions.has(orphan2), '补建后孤儿必须立即可见于活动列表');
  const sidecar = JSON.parse(readFileSync(path.join(home, 'console-sessions', `${orphan2}.hub.json`), 'utf8'));
  assert.equal(sidecar.lastEventId, 0);
  assert.equal(sidecar.subject, `scheduling:${orphan2}`);
});

test('P1-2 回归：孤儿调度会话（lastEventId=0 基线）多轮重启对账回复幂等，不重复追加', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'orphan-idempotent-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/orphan-idem');
  writeSchedulingArchive(home, CHAIN_ORPHAN, project);
  const client = {
    ...legacyHubClient(),
    async readState() {
      return {
        runs: [{ id: 82834, state: 'done', subject: `scheduling:${CHAIN_ORPHAN}`, agent: 'claude', summary: '唤醒轮已完成' }],
      };
    },
  };
  const archiveReplyCount = () => {
    const raw = JSON.parse(readFileSync(path.join(home, 'console-sessions', `${CHAIN_ORPHAN}.json`), 'utf8'));
    return (Array.isArray(raw.messages) ? raw.messages : []).filter(message => String(message?.text || '').includes('唤醒轮已完成')).length;
  };
  // 模拟三轮控制台重启：每轮全新 manager 走 restoreFromHub；回复数必须恒为 1（runId 去重跨重启生效）。
  for (let round = 1; round <= 3; round++) {
    const manager = legacyHubManager(home, client);
    await manager.restoreFromHub();
    const recovered = manager.sessions.get(CHAIN_ORPHAN);
    assert.ok(recovered, `第 ${round} 轮：孤儿必须进入活动表`);
    assert.ok(recovered.hub.reconciledRunIds.includes(82834), `第 ${round} 轮：reconciledRunIds 必须记录已对账 run`);
    manager.dispose();
    assert.equal(archiveReplyCount(), 1, `第 ${round} 轮：对账回复必须恒为 1 条，不得随重启重复追加`);
  }
  const sidecar = JSON.parse(readFileSync(path.join(home, 'console-sessions', `${CHAIN_ORPHAN}.hub.json`), 'utf8'));
  assert.equal(sidecar.lastEventId, 0);
  assert.deepEqual(sidecar.reconciledRunIds, [82834], '旁车必须持久化 reconciledRunIds 去重集合');
});

// ---- #1501 / PRD R5：主线卡与可核验 PR 事实自动对账 ----

async function startMissionSession(t, name) {
  const root = mkdtempSync(path.join(tmpdir(), 'session-mission-recon-'));
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, spawnFn: () => fakeAdapter().process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject(name), prompt: '推进主线并交付' });
  await waitFor(() => manager.list()[0]?.status === 'idle');
  return { manager, id, root };
}

const readMissionSidecarFile = (manager, id) => JSON.parse(readFileSync(path.join(manager.archive.root, `${id}.mission.json`), 'utf8'));

test('#1501 主线对账：MERGED 推进匹配的自动 PR 子项并记录可核验状态与核验时间', async t => {
  const { manager, id } = await startMissionSession(t, 'mission/merged');
  await manager.updateMission(id, {
    goal: '发布主线',
    items: [{ text: '合并 #88 后发布' }, { text: '其他子项' }],
    prs: [{ number: 88, repo: 'halfmoon82/app', state: 'OPEN' }],
  });
  const out = manager.reconcileMissionPrFacts(id, [{ number: 88, repo: 'halfmoon82/app', state: 'MERGED' }], { at: '2026-12-30T08:00:00.000Z' });
  assert.equal(out.targetSessionId, id);
  assert.equal(out.applied, 1);
  assert.equal(out.unknown, 0);
  assert.equal(out.skipped, 0);
  const mission = manager.sessions.get(id).mission;
  assert.equal(mission.items[0].done, true, 'MERGED 必须推进匹配的自动 PR 子项');
  assert.equal(mission.items[1].done, false, '与 PR 无关的子项不受影响');
  assert.equal(mission.prs[0].state, 'MERGED');
  const recon = manager.sessions.get(id).missionReconciliation;
  assert.equal(recon.lastCheckedAt, '2026-12-30T08:00:00.000Z');
  assert.deepEqual(recon.prs['halfmoon82/app#88'], { number: 88, repo: 'halfmoon82/app', state: 'MERGED', verified: true, checkedAt: '2026-12-30T08:00:00.000Z' });
  const sidecar = readMissionSidecarFile(manager, id);
  assert.equal(sidecar.missionReconciliation.prs['halfmoon82/app#88'].state, 'MERGED', '对账状态必须随旁车持久化');
});

test('#1501 主线对账：CLOSED 未合并绝不当作 MERGED/已完成，且可纠正误标完成', async t => {
  const { manager, id } = await startMissionSession(t, 'mission/closed');
  await manager.updateMission(id, {
    goal: '发布主线',
    items: [{ text: '合并 #90' }],
    prs: [{ number: 90, repo: 'halfmoon82/app', state: 'OPEN' }],
  });
  await manager.reconcileMissionPrFacts(id, [{ number: 90, repo: 'halfmoon82/app', state: 'CLOSED' }]);
  let mission = manager.sessions.get(id).mission;
  assert.equal(mission.items[0].done, false, 'CLOSED 未合并绝不能标记完成');
  assert.equal(mission.prs[0].state, 'CLOSED');
  // 先误 MERGED 再纠正为 CLOSED：不得残留已完成状态。
  await manager.reconcileMissionPrFacts(id, [{ number: 90, repo: 'halfmoon82/app', state: 'MERGED' }]);
  assert.equal(manager.sessions.get(id).mission.items[0].done, true);
  await manager.reconcileMissionPrFacts(id, [{ number: 90, repo: 'halfmoon82/app', state: 'CLOSED' }]);
  mission = manager.sessions.get(id).mission;
  assert.equal(mission.items[0].done, false, 'CLOSED 必须纠正此前的误标完成');
  assert.equal(mission.prs[0].state, 'CLOSED');
});

test('#1501 主线对账：GitHub 不可用/查询失败标 unknown，不覆盖已有可信状态、不虚报完成', async t => {
  const { manager, id } = await startMissionSession(t, 'mission/unknown');
  await manager.updateMission(id, {
    goal: '发布主线',
    items: [{ text: '合并 #91', done: true }, { text: '合并 #92' }],
    prs: [{ number: 91, repo: 'halfmoon82/app', state: 'MERGED' }, { number: 92, repo: 'halfmoon82/app', state: 'OPEN' }],
  });
  const out = manager.reconcileMissionPrFacts(id, [
    { number: 91, repo: 'halfmoon82/app', state: null },
    { number: 92, repo: 'halfmoon82/app', state: '' },
    { number: 91, repo: 'halfmoon82/app', state: 'MERGED', verified: false },
  ]);
  assert.equal(out.unknown, 3);
  assert.equal(out.applied, 0);
  const mission = manager.sessions.get(id).mission;
  assert.equal(mission.prs[0].state, 'MERGED', '查询失败不得覆盖已有可信状态');
  assert.equal(mission.prs[1].state, 'OPEN', '无法核实时不得编造状态');
  assert.deepEqual(mission.items.map(item => item.done), [true, false], '无法核实时子项完成度保持原样，不虚报');
  const recon = manager.sessions.get(id).missionReconciliation;
  assert.equal(recon.prs['halfmoon82/app#91'].state, 'UNKNOWN');
  assert.equal(recon.prs['halfmoon82/app#91'].verified, false);
  assert.equal(recon.prs['halfmoon82/app#92'].state, 'UNKNOWN');
});

test('#1501 主线对账：手工维护子项与手工勾选/取消状态不被自动对账覆盖', async t => {
  const { manager, id } = await startMissionSession(t, 'mission/manual');
  await manager.updateMission(id, {
    goal: '发布主线',
    items: [{ text: '合并 #93', done: true }, { text: '手工子项' }],
    prs: [{ number: 93, repo: 'halfmoon82/app', state: 'OPEN' }],
  });
  // 手工把 PR 子项取消勾选：MERGED 对账也不得替主人改回。
  await manager.updateMission(id, { items: [{ text: '合并 #93', done: false }, { text: '手工子项' }] });
  const out = manager.reconcileMissionPrFacts(id, [{ number: 93, repo: 'halfmoon82/app', state: 'MERGED' }]);
  assert.equal(out.applied, 1, 'PR 状态本身仍可核验记录');
  const mission = manager.sessions.get(id).mission;
  assert.deepEqual(mission.items.map(item => item.done), [false, false], '手工子项与手工勾选不得被自动对账覆盖');
  assert.equal(mission.prs[0].state, 'MERGED');
  assert.equal(manager.sessions.get(id).missionReconciliation.prs['halfmoon82/app#93'].state, 'MERGED');
});

test('#1501 主线对账：勾选一个子项只冻结实际变化项，其余 PR 子项仍可自动推进', async t => {
  const { manager, id } = await startMissionSession(t, 'mission/manual-delta');
  await manager.updateMission(id, {
    goal: '发布主线',
    items: [{ id: 'manual', text: '手工发布' }, { id: 'pr-merge', text: '合并 #95' }],
    prs: [{ number: 95, repo: 'halfmoon82/app', state: 'OPEN' }],
  });

  // 浏览器会提交完整 items 快照。只有第一项的 done 从 false 变为 true。
  await manager.updateMission(id, {
    items: [
      { id: 'manual', text: '手工发布', done: true },
      { id: 'pr-merge', text: '合并 #95', done: false },
    ],
  });
  const manualChecks = manager.sessions.get(id).missionReconciliation.manualChecks;
  assert.deepEqual(manualChecks, { manual: true }, '未变化的 PR 子项不得被误记为手工决定');

  manager.reconcileMissionPrFacts(id, [{ number: 95, repo: 'halfmoon82/app', state: 'MERGED' }]);
  assert.deepEqual(manager.sessions.get(id).mission.items.map(item => item.done), [true, true],
    '手工项保持勾选，未被手工改动的 PR 子项由 MERGED 自动推进');
});

test('#1501 主线对账：跨仓/跨 PR/非法事实与跨项目调用一律拒绝，不写无关主线', async t => {
  const { manager, id } = await startMissionSession(t, 'mission/isolation');
  await manager.updateMission(id, {
    goal: '发布主线',
    items: [{ text: '合并 #94' }],
    prs: [{ number: 94, repo: 'halfmoon82/app', state: 'OPEN' }],
  });
  const before = JSON.parse(JSON.stringify(manager.sessions.get(id).mission));
  const out = manager.reconcileMissionPrFacts(id, [
    { number: 94, repo: 'other/repo', state: 'MERGED' },
    { number: 95, repo: 'halfmoon82/app', state: 'MERGED' },
    { number: 0, repo: 'halfmoon82/app', state: 'MERGED' },
    'not-an-object',
  ]);
  assert.equal(out.skipped, 4);
  assert.equal(out.applied, 0);
  assert.equal(out.unknown, 0);
  assert.deepEqual(manager.sessions.get(id).mission, before, '越界事实不得改动主线');
  const cross = manager.reconcileMissionPrFacts(id, [{ number: 94, repo: 'halfmoon82/app', state: 'MERGED' }], { project: fixtureProject('mission/other-project') });
  assert.equal(cross.crossProject, true);
  assert.equal(cross.targetSessionId, null);
  assert.deepEqual(manager.sessions.get(id).mission, before, '跨项目对账不得写入');
});

test('#1501 主线对账：续跑链把对账落到同项目当前接手会话，不误改旧会话', async t => {
  const { manager, id } = await startMissionSession(t, 'mission/continue');
  await manager.updateMission(id, {
    goal: '发布主线',
    items: [{ text: '合并 #96' }],
    prs: [{ number: 96, repo: 'halfmoon82/app', state: 'OPEN' }],
  });
  const sidecarBefore = readMissionSidecarFile(manager, id);
  await manager.close(id);
  const continued = await manager.continueSession(id);
  const out = manager.reconcileMissionPrFacts(id, [{ number: 96, repo: 'halfmoon82/app', state: 'MERGED' }]);
  assert.equal(out.targetSessionId, continued.id, '续跑后对账必须落到当前接手会话');
  const successor = manager.sessions.get(continued.id);
  assert.equal(successor.mission.items[0].done, true);
  assert.equal(successor.mission.prs[0].state, 'MERGED');
  assert.equal(successor.missionReconciliation.prs['halfmoon82/app#96'].state, 'MERGED');
  assert.equal(sidecarBefore.mission.items[0].done, false, '旧会话旁车不得被续跑对账改写');
});

test('#1501 主线对账：#15 事实按数字边界匹配，绝不误伤 #150 子项', async t => {
  const { manager, id } = await startMissionSession(t, 'mission/boundary');
  await manager.updateMission(id, {
    goal: '发布主线',
    items: [{ text: '跟进 #150 进展' }, { text: '合并 #15 后发布' }],
    prs: [{ number: 15, repo: 'halfmoon82/app', state: 'OPEN' }],
  });
  const out = manager.reconcileMissionPrFacts(id, [{ number: 15, repo: 'halfmoon82/app', state: 'MERGED' }]);
  assert.equal(out.applied, 1);
  const mission = manager.sessions.get(id).mission;
  assert.equal(mission.items[0].done, false, '#15 的 MERGED 绝不能把「跟进 #150」误标完成');
  assert.equal(mission.items[1].done, true, '#15 本身匹配的子项正常推进');
});

test('#1501 手工勾选随旁车持久化，重启（重载旁车）后 MERGED 对账不翻转主人拍板', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-mission-manual-restart-'));
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, spawnFn: () => fakeAdapter().process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission/manual-restart'), prompt: '推进主线并交付' });
  await waitFor(() => manager.list()[0]?.status === 'idle');
  await manager.updateMission(id, {
    goal: '发布主线',
    items: [{ text: '合并 #12' }, { text: '手工子项' }],
    prs: [{ number: 12, repo: 'halfmoon82/app', state: 'OPEN' }],
  });
  manager.reconcileMissionPrFacts(id, [{ number: 12, repo: 'halfmoon82/app', state: 'MERGED' }]);
  assert.equal(manager.sessions.get(id).mission.items[0].done, true, '先由已核验事实自动勾选');
  // 主人手工取消勾选 PR 子项。
  await manager.updateMission(id, { items: [{ text: '合并 #12', done: false }, { text: '手工子项' }] });
  const itemId = manager.sessions.get(id).mission.items[0].id;
  // 手工勾选映射必须写进 .mission.json 旁车，新实例（同 archive root）可读回。
  const manager2 = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, spawnFn: () => fakeAdapter().process });
  t.after(() => manager2.dispose());
  const sidecar = readMissionSidecarFile(manager2, id);
  assert.equal(sidecar.missionReconciliation.manualChecks?.[itemId], false, '手工勾选状态必须持久化到旁车 missionReconciliation.manualChecks');
  // 模拟重启：内存勾选映射丢失、主线强制重载，MERGED 对账不得替主人改回。
  const record = manager.sessions.get(id);
  delete record.missionManualChecks;
  record._missionLoaded = false;
  const out = manager.reconcileMissionPrFacts(id, [{ number: 12, repo: 'halfmoon82/app', state: 'MERGED' }]);
  assert.equal(out.applied, 1, 'PR 状态本身仍可核验记录');
  assert.equal(manager.sessions.get(id).mission.prs[0].state, 'MERGED');
  assert.equal(manager.sessions.get(id).mission.items[0].done, false, '重启后手工取消勾选仍受保护，不被 MERGED 对账翻转');
});

async function startWiredMissionSession(t, name, extra) {
  const root = mkdtempSync(path.join(tmpdir(), 'session-mission-wiring-'));
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, spawnFn: () => fakeAdapter().process, ...extra });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject(name), prompt: '推进主线并交付' });
  await waitFor(() => manager.list()[0]?.status === 'idle');
  return { manager, id, root };
}

function writeSweepPrState(root, entries) {
  const prs = {};
  for (const [key, value] of Object.entries(entries)) prs[key] = value;
  writeFileSync(path.join(root, 'pr-review-chain-state.json'), JSON.stringify({ prs }));
}

test('#1501 主线归纳任务接线：gh 快照 MERGED 在归纳失败时仍完成模型无关对账', async t => {
  const { manager, id, root } = await startWiredMissionSession(t, 'mission/wiring-merged', {
    summarizeMission: async () => { throw new Error('归纳不可用'); },
    lookupMissionPr: async ({ number }) => ({ number, state: 'MERGED', url: `https://github.com/halfmoon82/app/pull/${number}` }),
  });
  await manager.updateMission(id, {
    goal: '发布主线',
    items: [{ text: '合并 #88 后发布' }],
    prs: [{ number: 88, repo: 'halfmoon82/app', state: 'OPEN' }],
  });
  writeSweepPrState(root, { 'halfmoon82/app#88': { number: 88, repo: 'halfmoon82/app', session: id, at: '2026-12-30T00:00:00.000Z', done: false } });
  const pending = manager.updateMission(id, { autoSummary: true });
  const job = manager.missionSummaryJobs.get(id);
  await pending;
  assert.ok(job, 'autoSummary 必须触发主线归纳任务');
  await job; // 归纳失败时 run() 内部吞错返回 null，不 reject。
  const record = manager.sessions.get(id);
  assert.equal(record.missionSummary.status, 'error', '归纳模型失败时任务如实记错');
  assert.equal(record.mission.prs[0].state, 'MERGED', 'gh 快照 MERGED 必须并入主线卡，与归纳成败无关');
  assert.equal(record.mission.items[0].done, true, '归纳失败也绝不阻断已核验 MERGED 事实推进子项');
});

test('#1501 主线归纳任务接线：gh 查询失败（UNKNOWN）不覆盖已有可信 MERGED 状态', async t => {
  const { manager, id, root } = await startWiredMissionSession(t, 'mission/wiring-unknown', {
    summarizeMission: async () => { throw new Error('归纳不可用'); },
    lookupMissionPr: async () => { throw new Error('gh 不可用'); },
  });
  await manager.updateMission(id, {
    goal: '发布主线',
    items: [{ text: '合并 #97 后发布', done: true }],
    prs: [{ number: 97, repo: 'halfmoon82/app', state: 'MERGED' }],
  });
  writeSweepPrState(root, { 'halfmoon82/app#97': { number: 97, repo: 'halfmoon82/app', session: id, at: '2026-12-30T00:00:00.000Z', done: true } });
  const pending = manager.updateMission(id, { autoSummary: true });
  const job = manager.missionSummaryJobs.get(id);
  await pending;
  await job;
  const record = manager.sessions.get(id);
  assert.equal(record.mission.prs[0].state, 'MERGED', '查询失败（UNKNOWN）不得覆盖已有可信 MERGED 状态');
  assert.equal(record.mission.items[0].done, true, '可信 MERGED 对应的子项完成度保持原样，不虚报也不回退');
});

test('#1501 提示词注入：不再注入缺端口无鉴权（403）的裸相对路径，改为中性对账口径', async t => {
  const fake = fakeAdapter();
  const root = mkdtempSync(path.join(tmpdir(), 'session-mission-prompt-'));
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, spawnFn: () => fake.process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission/prompt'), prompt: '推进主线' });
  await waitFor(() => fake.requests.some(request => request.method === 'session/prompt'));
  await manager.updateMission(id, { goal: '发布主线', items: [{ text: '合并 #97' }], prs: [{ number: 97, repo: 'halfmoon82/app', state: 'OPEN' }] });
  await manager.send(id, '继续推进');
  await waitFor(() => fake.requests.filter(request => request.method === 'session/prompt').length >= 2);
  const prompts = fake.requests.filter(request => request.method === 'session/prompt').map(request => request.params.prompt[0].text);
  const withMission = prompts.find(text => text.includes('【本会话主线目标卡'));
  assert.ok(withMission, '带主线的普通轮次必须前置主线目标卡');
  assert.doesNotMatch(withMission, /进度更新接口：PUT/, '#1501：不得再以「进度更新接口」名义诱导模型打无鉴权接口');
  assert.match(withMission, /自动对账/, '进度更新指引改为服务端自动对账的中性口径');
  assert.match(withMission, /禁止无鉴权直接调用/, '裸相对路径必须显式标为禁止调用');
  // 纯函数回归：即便上游再次拼出裸路径，注入点也必须净化。
  const dirty = '进度更新接口：PUT /api/scheduling-sessions/abc/mission。尾巴保留';
  const clean = sanitizeMissionPromptBlock(dirty);
  assert.doesNotMatch(clean, /进度更新接口：PUT/);
  assert.ok(clean.includes('禁止无鉴权直接调用'), '净化后必须保留禁止口径');
  assert.ok(clean.includes('自动对账'), '净化后必须保留服务端自动对账口径');
  assert.ok(clean.includes('尾巴保留'), '净化只替换路径指引段，不吞掉其余内容');
});

function usageLedgerAdapter({ replies = [], sdkMessagesByTurn = [], responsesByTurn = [] } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let buffer = '';
  let turnIndex = 0;
  const process = {
    stdin, stdout, stderr, pid: 4343, killedWith: null,
    kill(signal) { this.killedWith = signal; stdout.end(); },
  };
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
        respond(request, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { prompt: true } }, agentInfo: { name: 'fake-usage', version: '0' } });
      } else if (request.method === 'session/new') {
        respond(request, {
          sessionId: 'fake-usage-session',
          modes: { currentModeId: 'plan', availableModes: [{ id: 'plan', name: 'Plan' }, { id: 'default', name: 'Default' }] },
          models: { currentModelId: 'gemini-4-neon', availableModels: [{ modelId: 'gemini-4-neon', name: 'gemini-4-neon' }] },
          configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'gemini-4-neon' }] }],
        });
      } else if (request.method === 'session/set_mode') {
        respond(request, {});
      } else if (request.method === 'session/set_config_option') {
        respond(request, { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] });
      } else if (request.method === 'session/prompt') {
        const idx = turnIndex++;
        const sdkMessages = sdkMessagesByTurn[idx] || [];
        const reply = replies[idx] ?? `回复 ${idx + 1}`;
        const response = responsesByTurn[idx] || { stopReason: 'end_turn' };
        setTimeout(() => {
          for (const msg of sdkMessages) {
            stdout.write(jsonLine({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { sessionId: 'fake-usage-session', message: msg } }));
          }
          stdout.write(jsonLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-usage-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } }));
          respond(request, response);
        }, 0);
      } else if (request.method === 'session/close' || request.method === 'session/cancel') {
        respond(request, {});
      }
    }
  });
  return { process };
}

test('#1645 直连 normal/design 会话每轮写入稳定 turnId、sessionKind 与 ts，多请求同轮共享 turnId 且严格脱敏', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'direct-session-ledger-'));
  const normalProject = fixtureProject('owner-alpha/direct-normal');
  const designProject = fixtureProject('owner-alpha/direct-design');
  const normalAdapter = usageLedgerAdapter({
    replies: [
      '私密回复正文 ghp_SECRET9876543210 /Users/smy/private/reply-1.txt',
      '第二轮私密回复 /Users/smy/private/reply-2.txt',
    ],
    sdkMessagesByTurn: [
      [
        { type: 'assistant', message: { id: 'msg-turn1-a', model: 'claude-opus-5-5', usage: { input_tokens: 1000, cache_read_input_tokens: 200, cache_creation_input_tokens: 0, output_tokens: 100 } } },
        { type: 'assistant', message: { id: 'msg-turn1-b', model: 'claude-opus-5-5', usage: { input_tokens: 500, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 50 } } },
      ],
      [
        { type: 'assistant', message: { id: 'msg-turn2-a', model: 'claude-opus-5-5', usage: { input_tokens: 800, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 80 } } },
      ],
    ],
    responsesByTurn: [
      { stopReason: 'end_turn', _meta: { quota: { model_usage: [{ model: 'claude-opus-5-5', token_count: { inputTokens: 1500, cachedInputTokens: 300, cachedWriteTokens: 0, outputTokens: 150 } }] } } },
      { stopReason: 'end_turn', _meta: { quota: { model_usage: [{ model: 'claude-opus-5-5', token_count: { inputTokens: 800, cachedInputTokens: 0, cachedWriteTokens: 0, outputTokens: 80 } }] } } },
    ],
  });
  const designAdapter = usageLedgerAdapter({
    replies: ['设计私密正文 Bearer sk-DESIGNSECRET12345 /Users/smy/private/spec.md'],
    responsesByTurn: [
      { stopReason: 'end_turn', usage: { inputTokens: 2000, cachedReadTokens: 400, outputTokens: 250, totalTokens: 2250 } },
    ],
  });
  let spawnCount = 0;
  const manager = new SchedulingSessionManager({
    archiveRoot: root,
    hubScheduling: false,
    reviewDispatch: false,
    sessionLaunch: async kind => ({
      use: kind === 'normal' ? 'claude' : 'acp',
      platform: kind === 'normal' ? 'claude' : 'antigravity',
      label: kind === 'normal' ? 'Claude' : 'Antigravity',
      command: ['/fixture/acp'],
      model: kind === 'normal' ? 'claude-opus-5-5' : 'gemini-4-neon',
    }),
    spawnFn: () => (++spawnCount === 1 ? normalAdapter.process : designAdapter.process),
  });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });

  const normalSession = await manager.start({
    kind: 'normal',
    project: normalProject,
    prompt: '私密用户提示词 Bearer sk-SECRET1234567890 /Users/smy/private/notes.md',
  });
  await waitFor(() => manager.list({ id: normalSession.id })[0]?.status === 'idle');
  await manager.send(normalSession.id, '第二轮私密问题 /Users/smy/private/second.md');
  await waitFor(() => manager.list({ id: normalSession.id })[0]?.status === 'idle' && manager.list({ id: normalSession.id })[0]?.messages.filter(m => m.role === 'agent').length >= 2);

  const designSession = await manager.start({
    kind: 'design',
    project: designProject,
    prompt: '设计私密需求 ghp_DESIGNSECRET999 /Users/smy/private/prd.md',
  });
  await waitFor(() => manager.list({ id: designSession.id })[0]?.status === 'idle');

  const ledgerFile = path.join(root, 'usage-requests.jsonl');
  assert.equal(statSync(ledgerFile).mode & 0o777, 0o600, 'usage-requests.jsonl 必须保持 0600 权限');
  const rawText = readFileSync(ledgerFile, 'utf8');
  for (const forbidden of [
    'Bearer', 'sk-SECRET', 'sk-DESIGNSECRET', 'ghp_SECRET', 'ghp_DESIGNSECRET',
    '/Users/smy', 'private', '私密用户提示词', '私密回复正文', '第二轮私密', '设计私密',
    normalProject, designProject,
  ]) {
    assert.equal(rawText.includes(forbidden), false, `usage-requests.jsonl 不得泄漏 ${forbidden}`);
  }

  const rows = rawText.trim().split('\n').map(line => JSON.parse(line));
  const normalRows = rows.filter(r => r.sessionId === normalSession.id);
  const designRows = rows.filter(r => r.sessionId === designSession.id);

  assert.equal(normalRows.length, 3, 'normal 两轮（首轮 2 条 SDK 消息 + 次轮 1 条 SDK 消息）应落 3 行');
  assert.ok(normalRows.every(r => r.role === 'session' && r.sessionKind === 'normal' && typeof r.ts === 'string' && /^turn-[a-f0-9-]{36}$/i.test(r.turnId)));
  assert.equal(normalRows[0].turnId, normalRows[1].turnId, '同一轮多次底层 API 请求必须共享同一 turnId 便于去重计 1 轮');
  assert.notEqual(normalRows[0].turnId, normalRows[2].turnId, '不同轮次必须生成独立 turnId');

  assert.equal(designRows.length, 1, 'design 单轮应落 1 行');
  assert.equal(designRows[0].role, 'session');
  assert.equal(designRows[0].sessionKind, 'design');
  assert.match(designRows[0].turnId, /^turn-[a-f0-9-]{36}$/i);
  assert.equal(typeof designRows[0].ts, 'string');
  assert.equal(designRows[0].inputTokens, 2000);
  assert.equal(designRows[0].outputTokens, 250);

  await manager.close(normalSession.id);
  await manager.close(designSession.id);
});

test('#1645 直连会话按套餐/按量区分 costUsd（套餐不落虚报费用），且非直连 scheduling/worker 不误打 direct sessionKind', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'direct-session-cost-policy-'));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({
    billingByPlatform: { claude: 'subscription', antigravity: 'pay-as-you-go' },
  }));

  const subAdapter = usageLedgerAdapter({
    responsesByTurn: [{ stopReason: 'end_turn', total_cost_usd: 0.42, usage: { inputTokens: 1200, outputTokens: 150, totalTokens: 1350 } }],
  });
  const paygAdapter = usageLedgerAdapter({
    sdkMessagesByTurn: [[
      { type: 'assistant', message: { id: 'payg-m1', model: 'claude-opus-5-5', usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100 } } },
      { type: 'assistant', message: { id: 'payg-m2', model: 'claude-opus-5-5', usage: { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 } } },
    ]],
    responsesByTurn: [{
      stopReason: 'end_turn',
      total_cost_usd: 0.18,
      _meta: { quota: { model_usage: [{ model: 'claude-opus-5-5', token_count: { inputTokens: 1500, cachedInputTokens: 0, cachedWriteTokens: 0, outputTokens: 150 } }] } },
    }],
  });
  const schedAdapter = usageLedgerAdapter({
    responsesByTurn: [{ stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 30, totalTokens: 330 } }],
  });

  const adapters = [subAdapter.process, paygAdapter.process, schedAdapter.process];
  const launches = [
    { use: 'claude', platform: 'claude', label: 'Claude', command: ['/fixture/acp'], model: 'claude-opus-5-5' },
    { use: 'claude', platform: 'antigravity', label: 'Antigravity', command: ['/fixture/acp'], model: 'claude-opus-5-5' },
    { use: 'acp', platform: 'antigravity', label: 'Antigravity', command: ['/fixture/acp'], model: 'gemini-4-neon' },
  ];
  let idx = 0;
  const manager = new SchedulingSessionManager({
    archiveRoot: root,
    hubScheduling: false,
    reviewDispatch: false,
    sessionLaunch: async () => launches[idx],
    spawnFn: () => adapters[idx++],
  });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });

  const subSession = await manager.start({ kind: 'normal', project: fixtureProject('owner-alpha/sub-direct'), prompt: '套餐直连测试' });
  await waitFor(() => manager.list({ id: subSession.id })[0]?.status === 'idle');

  const paygSession = await manager.start({ kind: 'design', project: fixtureProject('owner-alpha/payg-direct'), prompt: '按量直连测试' });
  await waitFor(() => manager.list({ id: paygSession.id })[0]?.status === 'idle');

  const schedSession = await manager.start({ kind: 'scheduling', project: fixtureProject('owner-alpha/sched-direct'), prompt: '调度会话测试' });
  await waitFor(() => manager.list({ id: schedSession.id })[0]?.status === 'idle');

  const rows = readFileSync(path.join(root, 'usage-requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const subRow = rows.find(r => r.sessionId === subSession.id);
  assert.ok(subRow);
  assert.equal(subRow.sessionKind, 'normal');
  assert.match(subRow.turnId, /^turn-[a-f0-9-]{36}$/i);
  assert.equal(subRow.costUsd, null, '包月套餐直连会话绝不把上游合成 total_cost_usd 记作实报费用');

  const paygRows = rows.filter(r => r.sessionId === paygSession.id);
  assert.equal(paygRows.length, 2);
  assert.equal(paygRows[0].turnId, paygRows[1].turnId);
  assert.equal(paygRows[0].sessionKind, 'design');
  assert.equal(paygRows[0].costUsd, 0.18, '按量直连会话保留 provider 显式实报 USD 费用');
  assert.equal(paygRows[0].costSource, 'reported');
  assert.equal(paygRows[1].costUsd, null, '同轮多行只挂一次实报费用，防止按行累加双算');

  const schedRow = rows.find(r => r.sessionId === schedSession.id);
  assert.ok(schedRow);
  assert.equal(schedRow.sessionKind, undefined, '非 normal/design 会话不打直连 sessionKind');
  assert.equal(schedRow.turnId, undefined, '非 normal/design 会话不打直连 turnId');

  await manager.close(subSession.id);
  await manager.close(paygSession.id);
  await manager.close(schedSession.id);
});
