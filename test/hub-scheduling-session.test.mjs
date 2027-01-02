import { fixtureProject as gitProject } from './session-project-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  HubSchedulingSessionAdapter,
  HubSchedulingError,
  HUB_SCHEDULING_AGENT_LABEL,
  schedulingSubject,
  schedulingEventId,
  buildSchedulingEvent,
  mapHubStateToStatus,
  hubStateCompletionText,
  numericEventId,
  readHubRun,
  matterTurn,
  hubEventBlockedReason,
  queuedActivityText,
  closeLocalHubDbs,
} from '../src/hub-scheduling-session.mjs';
import { closeAllSharedHubDbs, createUsageRunsReader, sharedHubDbStats } from '../src/hub-usage-db.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { postSchedulingEvent, readSchedulingEvent } from '../src/hub.mjs';

const HUB_CONFIG = { hubUrl: 'http://127.0.0.1:9', ownerKey: 'owner-key', sourceKey: 'source-key' };
// 真实中台 POST /v1/events 只接受这些字段；假 Hub 同样拒绝未知字段，防止再次漏网（#89）。
const EVENT_WHITELIST = new Set(['id', 'type', 'subject', 'summary', 'detail', 'link']);
const ARCHIVED_ID = 'aaaaaaaa-0000-0000-0000-000000000001';

// 调度会话首轮 prompt 会落一份资料文件（AGENTS.md/契约/快照）；测试需要一个最小项目夹具。
let projectNumber = 0;
function fixtureProject() {
  const dir = gitProject(`sched-proj-${projectNumber++}`);
  writeFileSync(path.join(dir, 'AGENTS.md'), '# 项目规则\n必须 TDD。');
  mkdirSync(path.join(dir, 'docs'), { recursive: true });
  writeFileSync(path.join(dir, 'docs', 'scheduling-contract.md'), '# 契约');
  return dir;
}

// #92: 假 Hub 必须复刻真实响应形状，杜绝再次形状漏网：
// POST /v1/events -> {event,duplicate,routed,paused}（event 是数字 Hub 事件 id）
// GET  /v1/events/<数字 id> -> {event,routed,paused,runs:[{run,rule,state,...}]}
function fakeHubClient(overrides = {}) {
  const calls = [];
  let nextEventId = overrides.firstEventId ?? 7184;
  const buildRun = () => ({
    run: overrides.runId ?? 6586,
    rule: '调度会话执行',
    state: overrides.state ?? 'running',
    attempts: 1,
    error: null,
    finishedAt: overrides.finishedAt ?? null,
    summary: 'run 摘要',
    events: [nextEventId - 1],
  });
  return {
    calls,
    async postEvent(config, event) {
      const unknown = Object.keys(event).filter(key => !EVENT_WHITELIST.has(key));
      if (unknown.length) {
        const error = new Error(`不认识的字段：${unknown.join(', ')}`);
        error.status = 400;
        throw error;
      }
      calls.push(['postEvent', event]);
      if (overrides.postError) throw overrides.postError;
      return { event: nextEventId++, duplicate: false, routed: true, paused: false };
    },
    async readEvent(config, eventId) {
      calls.push(['readEvent', eventId]);
      // 真实中台只认数字事件 id；用旧的 console:<uuid>:turn:<n> 字符串必 404。
      if (!Number.isInteger(eventId)) {
        const error = new Error('event not found');
        error.status = 404;
        throw error;
      }
      if (overrides.readError) throw overrides.readError;
      return { event: eventId, routed: overrides.routed ?? true, paused: overrides.paused ?? false, runs: overrides.runs ?? [buildRun()] };
    },
    async cancelRun(config, runId) {
      calls.push(['cancelRun', runId]);
      if (overrides.cancelError) throw overrides.cancelError;
      return { ok: true };
    },
  };
}

function flagSpawn(label = 'spawn') {
  const state = { count: 0 };
  state.fn = () => { state.count += 1; throw new Error(`${label} must not happen`); };
  return state;
}

function newManager(adapter, extra = {}) {
  return new SchedulingSessionManager({
    cwd: '/x', adapterPath: '/a.js', spawnFn: flagSpawn().fn, hubScheduling: adapter,
    // 资料文件需要运行目录落盘；默认给临时 archiveRoot（传 archiveRoot:null 显式关闭）。
    archiveRoot: mkdtempSync(path.join(tmpdir(), 'hub-archive-')), ...extra,
  });
}

function archiveHome() {
  return mkdtempSync(path.join(tmpdir(), 'hub-shape-'));
}

// 直接落一份 console-sessions 存档与它的 Hub 恢复凭据旁车，模拟重启前已经创建的会话。
function writeArchivedHubSession(home, { id = ARCHIVED_ID, project = gitProject('owner/demo'), text = '重启前', hub } = {}) {
  const dir = path.join(home, 'console-sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id,
    kind: 'scheduling',
    project,
    agent: HUB_SCHEDULING_AGENT_LABEL,
    prompt: text,
    messages: [{ role: 'user', text, at: '2026-11-18T06:00:00Z' }],
    createdAt: '2026-11-18T06:00:00Z',
    updatedAt: '2026-11-18T06:00:00Z',
    closedAt: null,
    endStatus: 'interrupted',
  }));
  if (hub) writeFileSync(path.join(dir, `${id}.hub.json`), JSON.stringify(hub));
}

test('§6.2 subject and event id contract', () => {
  assert.equal(schedulingSubject('abc-123'), 'scheduling:abc-123');
  assert.equal(schedulingEventId('abc-123', 1), 'console:abc-123:turn:1');
  assert.equal(schedulingEventId('abc-123', 7), 'console:abc-123:turn:7');
  const event = buildSchedulingEvent({ sessionId: 'abc-123', turn: 1, project: 'owner/demo', text: '开始' });
  assert.equal(event.id, 'console:abc-123:turn:1');
  assert.equal(event.subject, 'scheduling:abc-123');
  assert.equal(event.type, 'scheduling.message');
  // #89: project/text 进 detail（worker 可解析的 JSON 字符串），summary 为首轮文本摘要，无 resume。
  assert.deepEqual(JSON.parse(event.detail), { project: 'owner/demo', text: '开始' });
  assert.match(event.summary, /开始/);
  assert.equal(event.resume, undefined);
  assert.equal(event.project, undefined);
  assert.equal(event.text, undefined);
});

test('#89 buildSchedulingEvent sends only the Hub event whitelist fields', () => {
  const event = buildSchedulingEvent({ sessionId: 'abc-123', turn: 3, project: 'owner/demo', text: '继续这件事' });
  assert.deepEqual(Object.keys(event).sort(), ['detail', 'id', 'subject', 'summary', 'type']);
  for (const key of Object.keys(event)) assert.ok(EVENT_WHITELIST.has(key), `${key} is not a Hub event field`);
  assert.equal(event.id, 'console:abc-123:turn:3');
  assert.equal(event.subject, 'scheduling:abc-123');
  assert.ok(event.summary.length <= 80, 'summary is a short first-turn text digest');
  assert.deepEqual(JSON.parse(event.detail), { project: 'owner/demo', text: '继续这件事' });
});

test('#89 fake Hub rejects unknown event fields like the real Hub does', async () => {
  const client = fakeHubClient();
  await assert.rejects(
    () => client.postEvent(HUB_CONFIG, { id: 'e1', subject: 'scheduling:s', type: 'scheduling.message', resume: true }),
    error => error.status === 400 && /resume/.test(error.message),
  );
  assert.equal(client.calls.length, 0, 'a rejected event must never be recorded as posted');
});

test('#92 POST/GET adapters use the real Hub shapes and source-key auth', async () => {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts) => {
    seen.push([String(url), opts]);
    if (opts.method === 'POST') return { ok: true, status: 200, text: async () => JSON.stringify({ event: 7184, duplicate: false, routed: true, paused: false }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ event: 7184, routed: true, paused: false, runs: [{ run: 6586, state: 'running' }] }) };
  };
  try {
    const event = { id: 'e1', subject: 'scheduling:s', type: 'scheduling.message', summary: 'x', detail: JSON.stringify({ project: 'owner/demo', text: 'x' }) };
    const posted = await postSchedulingEvent(HUB_CONFIG, event);
    assert.equal(posted.event, 7184);
    assert.equal(posted.id, undefined, 'the real POST response has no id field');
    assert.match(seen[0][0], /\/v1\/events$/);
    assert.equal(seen[0][1].method, 'POST');
    assert.equal(seen[0][1].headers.authorization, 'Bearer source-key');
    assert.deepEqual(Object.keys(JSON.parse(seen[0][1].body)).sort(), ['detail', 'id', 'subject', 'summary', 'type']);
    const read = await readSchedulingEvent(HUB_CONFIG, 7184);
    assert.equal(read.runs[0].run, 6586);
    assert.match(seen[1][0], /\/v1\/events\/7184$/);
    assert.equal(seen[1][1].headers.authorization, 'Bearer source-key');
  } finally {
    globalThis.fetch = original;
  }
});

test('#92 numericEventId / readHubRun tolerate the real shapes and reject the old ones', () => {
  assert.equal(numericEventId({ event: 7184, duplicate: false, routed: true, paused: false }), 7184);
  assert.equal(numericEventId({ id: 'console:s:turn:1', runId: 'run-1', state: 'running' }), null, 'the old response shape must not be mistaken for a numeric id');
  assert.equal(numericEventId(null), null);
  assert.deepEqual(readHubRun({ event: 7184, runs: [{ run: 6586, rule: 'r', state: 'done', attempts: 1, error: null, finishedAt: 'x', summary: '', events: [] }] }), { runId: 6586, state: 'done', summary: '', attempts: 1, error: null });
  assert.deepEqual(readHubRun({ event: 7184, runs: [{ run: 6586, rule: 'r', state: 'done', attempts: 1, error: null, finishedAt: 'x', summary: '结论', events: [] }] }), { runId: 6586, state: 'done', summary: '结论', attempts: 1, error: null });
  assert.equal(readHubRun({ event: 7184, runs: [] }), null);
  assert.equal(readHubRun({ id: 'e1', runId: 'run-1', state: 'running' }), null);
});

test('adapter posts every turn to the same subject with whitelist-only events and monotonically increasing ids', async () => {
  const client = fakeHubClient();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  await adapter.postTurn({ sessionId: 's-1', turn: 1, project: 'owner/demo', text: '第一轮' });
  await adapter.postTurn({ sessionId: 's-1', turn: 2, project: 'owner/demo', text: '第二轮' });
  const posted = client.calls.filter(call => call[0] === 'postEvent').map(call => call[1]);
  assert.equal(posted.length, 2);
  assert.equal(posted[0].subject, 'scheduling:s-1');
  assert.equal(posted[1].subject, 'scheduling:s-1');
  assert.equal(posted[0].id, 'console:s-1:turn:1');
  assert.equal(posted[1].id, 'console:s-1:turn:2');
  assert.deepEqual(Object.keys(posted[0]).sort(), ['detail', 'id', 'subject', 'summary', 'type']);
  assert.deepEqual(Object.keys(posted[1]).sort(), ['detail', 'id', 'subject', 'summary', 'type']);
  assert.deepEqual(JSON.parse(posted[0].detail), { project: 'owner/demo', text: '第一轮' });
  assert.deepEqual(JSON.parse(posted[1].detail), { project: 'owner/demo', text: '第二轮' });
});

test('duplicate event ids do not produce a second execution', async () => {
  const client = fakeHubClient();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  await adapter.postTurn({ sessionId: 's-1', turn: 1, project: 'owner/demo', text: '第一轮' });
  await adapter.postTurn({ sessionId: 's-1', turn: 1, project: 'owner/demo', text: '第一轮' });
  await assert.rejects(adapter.postTurn({ sessionId: 's-1', turn: 1, project: 'owner/demo', text: '不同内容' }), /内容.*不一致/);
  const posted = client.calls.filter(call => call[0] === 'postEvent');
  assert.equal(posted.length, 1, 'the same event id must be posted to the Hub only once');
});

test('Hub 已接收但没有匹配规则时，不得报告调度消息已派发', async () => {
  const client = fakeHubClient();
  client.postEvent = async () => ({ event: 87, duplicate: false, routed: [], paused: [] });
  const manager = newManager(new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client }));
  await assert.rejects(manager.start({ project: fixtureProject(), prompt: '检查项目' }), /未匹配.*规则|没有.*规则/);
  assert.equal(manager.list().length, 0);
});

test('调度规则暂停时说明消息已记录但未派发', async () => {
  const client = fakeHubClient();
  client.postEvent = async () => ({ event: 87, duplicate: false, routed: [], paused: ['coord'] });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  await assert.rejects(adapter.postTurn({ sessionId: 's-1', turn: 1, project: 'p', text: 'x' }), /规则已暂停.*未派发/);
});

test('确认未派发后重试使用新的事件身份，避免 Hub 去重吞掉消息', async () => {
  const client = fakeHubClient();
  const ids = [];
  client.postEvent = async (_config, event) => {
    ids.push(event.id);
    return ids.length === 1
      ? { event: 87, duplicate: false, routed: [], paused: [] }
      : { event: 88, duplicate: false, routed: ['coord'], paused: [] };
  };
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const turn = { sessionId: 's-1', turn: 2, project: 'p', text: 'x' };
  await assert.rejects(adapter.postTurn(turn), /未派发/);
  await adapter.postTurn(turn);
  assert.notEqual(ids[0], ids[1]);
});

test('重试响应丢失或控制台重启后仍复用同一事件身份', async () => {
  const client = fakeHubClient();
  const events = new Map();
  let loseReply = true;
  client.postEvent = async (_config, event) => {
    if (events.has(event.id)) return { ...events.get(event.id), duplicate: true };
    const result = events.size === 0
      ? { event: 87, duplicate: false, routed: [], paused: [] }
      : { event: 88, duplicate: false, routed: ['coord'], paused: [] };
    events.set(event.id, result);
    if (result.event === 88 && loseReply) { loseReply = false; throw new Error('connection lost'); }
    return result;
  };
  const turn = { sessionId: 's-1', turn: 2, project: 'p', text: 'x' };
  let adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  await assert.rejects(adapter.postTurn(turn), /未派发/);
  await assert.rejects(adapter.postTurn(turn), /connection lost/);
  adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  await assert.rejects(adapter.postTurn(turn), /未派发/);
  const result = await adapter.postTurn(turn);
  assert.equal(result.event, 88);
  assert.equal(result.duplicate, true);
  assert.equal(events.size, 2);
});

test('投递结果不明时不能用同一轮次发送不同内容', async () => {
  const client = fakeHubClient();
  let calls = 0;
  client.postEvent = async () => { calls++; throw new Error('connection lost'); };
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const turn = { sessionId: 's-1', turn: 2, project: 'p', text: '旧内容' };
  await assert.rejects(adapter.postTurn(turn), /connection lost/);
  await assert.rejects(adapter.postTurn({ ...turn, text: '新内容' }), /内容.*不一致|不同内容/);
  assert.equal(calls, 1);
});

test('Hub 明确拒绝无效事件后允许修正内容', async () => {
  const client = fakeHubClient();
  let count = 0;
  client.postEvent = async () => {
    if (++count === 1) throw Object.assign(new Error('invalid event'), { status: 400 });
    return { event: 88, routed: ['coord'], paused: [] };
  };
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const turn = { sessionId: 's-1', turn: 2, project: 'p', text: '旧内容' };
  await assert.rejects(adapter.postTurn(turn), /invalid event/);
  assert.equal((await adapter.postTurn({ ...turn, text: '修正内容' })).event, 88);
});

test('结果不明后再遇到 401 不得解除内容绑定，即使进程重启', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hub-pending-'));
  const client = fakeHubClient();
  let calls = 0;
  client.postEvent = async () => {
    if (++calls === 1) throw new Error('connection lost');
    throw Object.assign(new Error('unauthorized'), { status: 401 });
  };
  const config = { ...HUB_CONFIG, root };
  const turn = { sessionId: 's-1', turn: 2, project: 'p', text: '旧内容' };
  const make = () => new HubSchedulingSessionAdapter({ hubConfig: config, hubClient: client });
  await assert.rejects(make().postTurn(turn), /connection lost/);
  await assert.rejects(make().postTurn(turn), /unauthorized/);
  await assert.rejects(make().postTurn({ ...turn, text: '新内容' }), /内容.*不一致/);
  assert.equal(calls, 2);
});

test('控制台重启后仍拒绝用未确认轮次发送不同内容', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hub-pending-'));
  const client = fakeHubClient();
  let calls = 0;
  client.postEvent = async () => { calls++; throw new Error('connection lost'); };
  const config = { ...HUB_CONFIG, root };
  const turn = { sessionId: 's-1', turn: 2, project: 'p', text: '旧内容' };
  await assert.rejects(new HubSchedulingSessionAdapter({ hubConfig: config, hubClient: client }).postTurn(turn), /connection lost/);
  await assert.rejects(new HubSchedulingSessionAdapter({ hubConfig: config, hubClient: client }).postTurn({ ...turn, text: '新内容' }), /内容.*不一致|不同内容/);
  assert.equal(calls, 1);
});

test('同一调度会话不能并发发送两条消息', async () => {
  const client = fakeHubClient();
  const original = client.postEvent;
  let release;
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  let count = 0;
  client.postEvent = async (...args) => {
    if (++count === 2) { entered(); await blocked; }
    return original(...args);
  };
  const manager = newManager(new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client }));
  const session = await manager.start({ project: fixtureProject(), prompt: '初始消息' });
  const first = manager.send(session.id, '第一条');
  await waiting;
  try { await assert.rejects(manager.send(session.id, '第二条'), /发送.*进行|正在发送/); }
  finally { release(); await first; }
});

test('首轮投递响应丢失并重启后重试，不重复创建 Hub 事件', async () => {
  const home = archiveHome();
  const project = fixtureProject();
  const client = fakeHubClient();
  const events = new Map();
  client.postEvent = async (_config, event) => {
    if (events.has(event.id)) return { ...events.get(event.id), duplicate: true };
    const result = { event: 7184, routed: ['coord'], paused: [] };
    events.set(event.id, result);
    throw new Error('connection lost');
  };
  const make = () => newManager(new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: home }, hubClient: client }), { archiveRoot: home });
  await assert.rejects(make().start({ project, prompt: '只读验证' }), /connection lost/);
  const session = await make().start({ project, prompt: '只读验证' });
  assert.equal(session.kind, 'scheduling');
  assert.equal(events.size, 1);
});

test('同项目并发创建调度会话只启动一次，异文请求拒绝', async () => {
  const client = fakeHubClient();
  const original = client.postEvent;
  let release;
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  let calls = 0;
  client.postEvent = async (...args) => { calls++; entered(); await blocked; return original(...args); };
  const manager = newManager(new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client }));
  const project = fixtureProject();
  const first = manager.start({ project, prompt: '第一条' });
  await waiting;
  const same = manager.start({ project, prompt: '第一条' });
  try { await assert.rejects(manager.start({ project, prompt: '另一条' }), /创建.*进行|正在创建/); }
  finally { release(); }
  const [a, b] = await Promise.all([first, same]);
  assert.equal(a.id, b.id);
  assert.equal(calls, 1);
});

test('上下文资料无法写入时不得派发 Hub 事件', async () => {
  const home = archiveHome();
  writeFileSync(path.join(home, 'scheduling-context'), 'not a directory');
  const client = fakeHubClient();
  const manager = newManager(new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: home }, hubClient: client }), { archiveRoot: home });
  await assert.rejects(manager.start({ project: fixtureProject(), prompt: '初始消息' }), /资料|上下文/);
  assert.equal(client.calls.filter(call => call[0] === 'postEvent').length, 0);
});

test('工作区存档失败在首轮派发前拒绝，修复后复用投递标记', async () => {
  const home = archiveHome();
  const project = fixtureProject();
  writeFileSync(path.join(home, 'console-sessions'), 'not a directory');
  const client = fakeHubClient();
  const events = new Map();
  client.postEvent = async (_config, event) => {
    if (events.has(event.id)) return { ...events.get(event.id), duplicate: true };
    const result = { event: 7184, routed: ['coord'], paused: [] };
    events.set(event.id, result);
    return result;
  };
  const make = () => newManager(new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: home }, hubClient: client }), { archiveRoot: home });
  await assert.rejects(make().start({ project, prompt: '验证' }), /会话工作区/);
  assert.equal(events.size, 0, '无法保存工作区绑定时不得投递');
  const markers = readdirSync(path.join(home, 'scheduling-delivery')).filter(name => name.startsWith('start-'));
  assert.equal(markers.length, 1);
  const marker = JSON.parse(readFileSync(path.join(home, 'scheduling-delivery', markers[0]), 'utf8'));
  unlinkSync(path.join(home, 'console-sessions'));
  const started = await make().start({ project, prompt: '验证' });
  assert.equal(started.id, marker.id);
  assert.equal(events.size, 1);
});

test('已存档会话的残留首轮标记在关闭后不影响新会话', async () => {
  const home = archiveHome();
  const project = fixtureProject();
  const client = fakeHubClient();
  const make = () => newManager(new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: home }, hubClient: client }), { archiveRoot: home });
  const firstManager = make();
  const first = await firstManager.start({ project, prompt: '旧消息' });
  const { createHash } = await import('node:crypto');
  const marker = path.join(home, 'scheduling-delivery', `start-${createHash('sha256').update(project).digest('hex')}.json`);
  writeFileSync(marker, JSON.stringify({ id: first.id }));
  const restored = make();
  await restored.restoreFromHub();
  await restored.close(first.id);
  const second = await restored.start({ project, prompt: '新消息' });
  assert.notEqual(second.id, first.id);
});

test('Hub run state maps to console session status', () => {
  assert.equal(mapHubStateToStatus('running'), 'running');
  assert.equal(mapHubStateToStatus('queued'), 'running');
  assert.equal(mapHubStateToStatus('in_progress'), 'running');
  assert.equal(mapHubStateToStatus('done'), 'idle');
  assert.equal(mapHubStateToStatus('completed'), 'idle');
  assert.equal(mapHubStateToStatus('failed'), 'error');
  assert.equal(mapHubStateToStatus('cancelled'), 'error');
  assert.equal(mapHubStateToStatus(undefined), 'unknown', 'missing state must be reported as 待复核, not idle');
});

test('#100 nothing/refusal 词表补全：终态绝不映射 running，词表外保持 unknown 可读', () => {
  // 完成语义：nothing（本轮无事）与 done（有结果）都落到 idle，不再停在 unknown/待复核。
  assert.equal(mapHubStateToStatus('nothing'), 'idle', 'state=nothing 必须是完成语义 idle，不能停在 unknown/待复核');
  assert.equal(mapHubStateToStatus('done'), 'idle');
  assert.equal(mapHubStateToStatus('completed'), 'idle');
  assert.equal(mapHubStateToStatus('succeeded'), 'idle');
  // 运行中（词表权威值 claimed + 兼容别名）。
  assert.equal(mapHubStateToStatus('claimed'), 'running');
  assert.equal(mapHubStateToStatus('queued'), 'running');
  // 异常终态 → error；refusal/refused 是执行被拒的 error 词表。
  assert.equal(mapHubStateToStatus('failed'), 'error');
  assert.equal(mapHubStateToStatus('refusal'), 'error');
  assert.equal(mapHubStateToStatus('refused'), 'error');
  assert.equal(mapHubStateToStatus('cancelled'), 'error');
  // error_behavior：任何终态都不得映射成 running。
  for (const terminal of ['done', 'nothing', 'completed', 'succeeded', 'failed', 'refusal', 'refused', 'cancelled']) {
    assert.notEqual(mapHubStateToStatus(terminal), 'running', `${terminal} 是终态，绝不能映射成 running`);
  }
  // 未知值保持 unknown（视图可读为待复核），不得编造成完成或运行中。
  assert.equal(mapHubStateToStatus('some-new-hub-state'), 'unknown');
  assert.equal(mapHubStateToStatus(undefined), 'unknown');
});

test('#100 nothing 与 done 同为 idle 但文案区分「本轮无事」与「有结果」', () => {
  assert.equal(mapHubStateToStatus('nothing'), mapHubStateToStatus('done'), '两者同为完成语义 idle');
  assert.equal(hubStateCompletionText('nothing'), '本轮无事');
  assert.equal(hubStateCompletionText('done'), '已完成');
  assert.equal(hubStateCompletionText('refusal'), null, '异常终态不返回完成文案');
  assert.equal(hubStateCompletionText('running'), null, '运行中不返回完成文案');
});

test('#92 start saves the numeric event id and derives status/runId from GET runs[0]', async () => {
  const client = fakeHubClient();
  const home = archiveHome();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter, { archiveRoot: home });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮调度' });
  assert.equal(started.status, 'running');
  assert.equal(started.hubRunId, 6586);
  const reads = client.calls.filter(call => call[0] === 'readEvent');
  assert.deepEqual(reads.map(call => call[1]), [7184], 'readStatus must use the numeric Hub event id, not console:<uuid>:turn:1');
  const hubState = JSON.parse(readFileSync(path.join(home, 'console-sessions', `${started.id}.hub.json`), 'utf8'));
  assert.equal(hubState.lastEventId, 7184);
  assert.equal(hubState.runId, 6586);
  assert.equal(hubState.turn, 1);
});

test('#92 a done run maps to idle and a failed run maps to error at start', async () => {
  for (const [state, expected] of [['done', 'idle'], ['failed', 'error']]) {
    const client = fakeHubClient({ state });
    const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
    const started = await newManager(adapter).start({ project: gitProject('owner/demo'), prompt: 'x' });
    assert.equal(started.status, expected);
  }
});

test('#100 a nothing run lands as idle at start（回复没事可做的规则会话视图正确落地）', async () => {
  for (const [state, expectedStatus] of [['nothing', 'idle'], ['done', 'idle'], ['refusal', 'error']]) {
    const client = fakeHubClient({ state });
    const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
    const started = await newManager(adapter).start({ project: gitProject('owner/demo'), prompt: 'x' });
    assert.equal(started.status, expectedStatus, `state=${state} 的会话状态应正确落地`);
    assert.equal(started.statusText, ({ idle: '待命', error: '异常' })[expectedStatus], 'statusText 与终态一致，停在待复核即为回归');
  }
});

test('#92 a missing/failed GET keeps start usable but marks it 待复核, never running or idle', async () => {
  const client = fakeHubClient({ readError: new Error('hub down') });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter);
  const started = await manager.start({ project: fixtureProject(), prompt: '保留我' });
  assert.equal(started.status, 'unknown');
  assert.match(started.error, /hub down/);
  assert.equal(manager.list().length, 1, 'a failed status read must not make the session disappear');
});

test('scheduling start uses the Hub adapter and never spawns a private ACP process', async () => {
  const spawned = flagSpawn();
  const client = fakeHubClient();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = new SchedulingSessionManager({
    cwd: '/workspace/control-plane', adapterPath: '/fixed/codex-acp.js', spawnFn: spawned.fn, hubScheduling: adapter,
    archiveRoot: mkdtempSync(path.join(tmpdir(), 'hub-archive-')),
  });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮调度' });
  assert.equal(spawned.count, 0);
  assert.equal(started.agent, HUB_SCHEDULING_AGENT_LABEL);
  assert.match(started.hubSubject, /^scheduling:/);
  assert.equal(started.status, 'running');
  assert.equal(manager.list().length, 1);
  const posted = client.calls.filter(call => call[0] === 'postEvent');
  assert.equal(posted.length, 1);
  const firstText = JSON.parse(posted[0][1].detail).text;
  assert.match(firstText, /本轮完整资料.*；动手前先读它。$/);
  assert.ok(Buffer.byteLength(firstText, 'utf8') <= 3950);
  assert.match(firstText, /首轮调度|已截断/);
});

test('subsequent messages join the same Hub matter with a new turn', async () => {
  const spawned = flagSpawn();
  const client = fakeHubClient();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = new SchedulingSessionManager({ cwd: '/x', adapterPath: '/a.js', spawnFn: spawned.fn, hubScheduling: adapter });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  await manager.send(started.id, '第二轮重点看卡片');
  const posted = client.calls.filter(call => call[0] === 'postEvent').map(call => call[1]);
  assert.equal(posted.length, 2);
  assert.equal(posted[0].subject, posted[1].subject);
  assert.equal(posted[1].id, schedulingEventId(posted[1].subject.slice('scheduling:'.length), 2));
  assert.match(JSON.parse(posted[1].detail).text, /第二轮/);
  assert.equal(spawned.count, 0);
});

test('#92 a follow-up send refreshes status through GET, not the POST response', async () => {
  const client = fakeHubClient();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter);
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const before = client.calls.filter(call => call[0] === 'readEvent').length;
  const sent = await manager.send(started.id, '继续');
  assert.equal(sent.status, 'running');
  assert.equal(sent.hubRunId, 6586);
  assert.ok(client.calls.filter(call => call[0] === 'readEvent').length > before, 'send must reconcile via GET');
});

test('Hub unavailable preserves input and never falls back to ACP', async () => {
  const spawned = flagSpawn();
  const client = fakeHubClient({ postError: new Error('ECONNREFUSED') });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = new SchedulingSessionManager({ cwd: '/x', adapterPath: '/a.js', spawnFn: spawned.fn, hubScheduling: adapter });
  await assert.rejects(
    manager.start({ project: fixtureProject(), prompt: '检查当前调度' }),
    error => { assert.match(error.message, /中台|未接线|保留/); return true; },
  );
  assert.equal(spawned.count, 0);
  assert.equal(manager.list().length, 0, 'failed start must not register a phantom session');
});

test('unwired rule (Hub 404) returns a readable error, not an ACP fallback', async () => {
  const spawned = flagSpawn();
  const client = fakeHubClient({ postError: Object.assign(new Error('没有匹配的调度规则'), { status: 404 }) });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = new SchedulingSessionManager({ cwd: '/x', adapterPath: '/a.js', spawnFn: spawned.fn, hubScheduling: adapter });
  await assert.rejects(
    manager.start({ project: fixtureProject(), prompt: '检查' }),
    error => { assert.match(error.message, /规则|未接线|保留/); return true; },
  );
  assert.equal(spawned.count, 0);
});

test('interrupt maps to canceling the active Hub run without posting a new event', async () => {
  const client = fakeHubClient();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter);
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const before = client.calls.filter(call => call[0] === 'postEvent').length;
  await manager.send(started.id, '', { interrupt: true });
  assert.equal(client.calls.filter(call => call[0] === 'postEvent').length, before);
  assert.ok(client.calls.some(call => call[0] === 'cancelRun'), 'interrupt must cancel the active Hub run');
});

test('close stops new events and does not kill any local ACP process', async () => {
  const client = fakeHubClient();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter);
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const closed = await manager.close(started.id);
  assert.equal(closed.status, 'closed');
  assert.equal(manager.list().length, 0);
  const before = client.calls.filter(call => call[0] === 'postEvent').length;
  await assert.rejects(manager.send(started.id, '还会继续吗'), /不存在|关闭/);
  assert.equal(client.calls.filter(call => call[0] === 'postEvent').length, before);
  assert.ok(!client.calls.some(call => call[0] === 'cancelRun'), 'closing the console view does not kill the Hub run');
});

test('#92 restart recovery rebuilds scheduling views from console-sessions + GET runs[0]', async () => {
  const home = archiveHome();
  writeArchivedHubSession(home, {
    text: '控制台重启前的调度',
    hub: { sessionId: ARCHIVED_ID, subject: `scheduling:${ARCHIVED_ID}`, turn: 2, lastEventId: 7191, runId: null },
  });
  const client = fakeHubClient({ firstEventId: 7191, state: 'running', runId: 6592 });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter, { archiveRoot: home });
  await manager.restoreFromHub();
  const views = manager.list();
  assert.equal(views.length, 1);
  assert.equal(views[0].status, 'running');
  assert.equal(views[0].hubRunId, 6592, 'runId is derived from GET runs[0].run');
  assert.equal(views[0].project, gitProject('owner/demo'));
  assert.equal(views[0].agent, HUB_SCHEDULING_AGENT_LABEL);
  assert.equal(views[0].hubSubject, `scheduling:${ARCHIVED_ID}`);
  assert.deepEqual(client.calls.filter(call => call[0] === 'readEvent').map(call => call[1]), [7191]);
  assert.ok(!client.calls.some(call => call[0] === 'listMatters'), 'recovery must never call /v1/matters');
});

test('#92 recovery continues at the archived turn, not a duplicate id', async () => {
  const home = archiveHome();
  writeArchivedHubSession(home, {
    hub: { sessionId: ARCHIVED_ID, subject: `scheduling:${ARCHIVED_ID}`, turn: 3, lastEventId: 7184, runId: 6586 },
  });
  const client = fakeHubClient();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter, { archiveRoot: home });
  await manager.restoreFromHub();
  await manager.send(ARCHIVED_ID, '恢复后继续');
  const posted = client.calls.filter(call => call[0] === 'postEvent').map(call => call[1].id);
  assert.deepEqual(posted, [`console:${ARCHIVED_ID}:turn:4`]);
});

test('#92 a failed readStatus marks 待复核 and surfaces the error instead of faking running/idle', async () => {
  const home = archiveHome();
  writeArchivedHubSession(home, {
    hub: { sessionId: ARCHIVED_ID, subject: `scheduling:${ARCHIVED_ID}`, turn: 2, lastEventId: 7191, runId: null },
  });
  const client = fakeHubClient({ readError: new Error('hub down') });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter, { archiveRoot: home });
  await assert.rejects(manager.restoreFromHub(), /hub down/);
  const views = manager.list();
  assert.equal(views.length, 1, 'the archived session must still be listed');
  assert.equal(views[0].status, 'unknown');
  assert.match(views[0].error, /hub down/);
});

test('#92 a missing Hub archive sidecar is not an error and is a legacy archive, not an active 待复核 session (#96)', async () => {
  const home = archiveHome();
  writeArchivedHubSession(home, { text: '旧会话，无 Hub 凭据' }); // 只写通用存档，不写 .hub.json
  const client = fakeHubClient();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter, { archiveRoot: home });
  await manager.restoreFromHub(); // 不抛
  // #96：无合法 hub sidecar 的 ACP 时代旧存档只进历史区，不恢复成活跃/待复核视图。
  assert.equal(manager.list().length, 0);
  assert.equal((await manager.listArchived()).length, 1, 'the legacy archive stays visible in history');
  const sidecars = readdirSync(path.join(home, 'console-sessions')).filter(name => name.endsWith('.hub.json'));
  assert.equal(sidecars.length, 0, 'no hub sidecar may be fabricated for a legacy archive');
  assert.equal(client.calls.length, 0, 'no event id means no speculative GET');
});

test('normal and design sessions keep the existing ACP spawn path', async () => {
  const { PassThrough } = await import('node:stream');
  const makeProcess = () => {
    const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough();
    let buffer = '';
    const proc = { stdin, stdout, stderr, pid: 1, kill() { stdout.end(); } };
    const respond = (request, result) => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
    stdin.on('data', chunk => {
      buffer += chunk.toString();
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const request = JSON.parse(line);
        if (request.method === 'initialize') respond(request, { protocolVersion: 1, agentInfo: { name: 'fake' } });
        else if (request.method === 'session/new') respond(request, { sessionId: 'acp-1' });
        else if (request.method === 'session/set_mode') respond(request, {});
        else if (request.method === 'session/set_config_option') respond(request, { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] });
        else if (request.method === 'session/prompt') respond(request, { stopReason: 'end_turn' });
        else if (request.method === 'session/close') respond(request, {});
        else if (request.method === 'session/cancel') respond(request, {});
      }
    });
    return proc;
  };
  let spawned = 0;
  const client = fakeHubClient();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = new SchedulingSessionManager({ cwd: '/x', adapterPath: '/a.js', spawnFn: () => { spawned += 1; return makeProcess(); }, hubScheduling: adapter });
  const started = await manager.start({ kind: 'normal', project: gitProject('normal'), prompt: '普通会话' });
  assert.equal(spawned, 1, 'normal sessions must still use ACP');
  assert.equal(started.sessionId, 'acp-1');
  assert.equal(client.calls.length, 0, 'normal sessions must not touch the Hub scheduling adapter');
});

// ---- PR #74 返工回归 ----
test('F2 matterTurn still reads the max turn from legacy matter shapes', () => {
  assert.equal(matterTurn('s', {}), 1);
  assert.equal(matterTurn('s', { events: [{ id: 'console:s:turn:2' }, 'console:s:turn:5', { id: 'other' }] }), 5);
  assert.equal(matterTurn('s', { lastEventId: 'console:other:turn:9' }), 1);
});

test('F4 interrupt without a runId looks it up through GET runs, and errors without marking idle when unknown', async () => {
  const home = archiveHome();
  const found = fakeHubClient({ state: 'running', runId: 6592 });
  const manager = newManager(new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: found }), { archiveRoot: home });
  writeArchivedHubSession(home, {
    id: ARCHIVED_ID,
    hub: { sessionId: ARCHIVED_ID, subject: `scheduling:${ARCHIVED_ID}`, turn: 2, lastEventId: 7191, runId: null },
  });
  await manager.restoreFromHub();
  await manager.send(ARCHIVED_ID, '', { interrupt: true });
  assert.ok(found.calls.some(call => call[0] === 'cancelRun' && call[1] === 6592));

  const home2 = archiveHome();
  writeArchivedHubSession(home2, {
    id: ARCHIVED_ID,
    hub: { sessionId: ARCHIVED_ID, subject: `scheduling:${ARCHIVED_ID}`, turn: 2, lastEventId: 7191, runId: null },
  });
  const missing = fakeHubClient({ readError: new Error('nope') });
  const manager2 = newManager(new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: missing }), { archiveRoot: home2 });
  await assert.rejects(manager2.restoreFromHub(), /nope/);
  await assert.rejects(manager2.send(ARCHIVED_ID, '', { interrupt: true }), /run|状态/);
  assert.equal(manager2.list()[0].status, 'unknown', 'a failed run lookup must not mark the session running');
  assert.ok(!missing.calls.some(call => call[0] === 'cancelRun'));
});

test('F1 real createConsoleServer assembly restores scheduling views without /v1/matters', async () => {
  const { createServer } = await import('node:http');
  const { createConsoleServer } = await import('../src/server.mjs');
  const { listen, close } = await import('./helpers.mjs');
  const seen = [];
  const hub = createServer((req, res) => {
    seen.push(req.url);
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/v1/events/')) return res.end(JSON.stringify({ event: 7191, routed: true, paused: false, runs: [{ run: 6592, rule: '调度会话执行', state: 'running', attempts: 1, error: null, finishedAt: null, summary: '', events: [7191] }] }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  const root = archiveHome();
  writeArchivedHubSession(root, {
    hub: { sessionId: ARCHIVED_ID, subject: `scheduling:${ARCHIVED_ID}`, turn: 2, lastEventId: 7191, runId: null },
  });
  const server = createConsoleServer({ hubUrl: `http://127.0.0.1:${hub.address().port}`, ownerKey: 'k', sourceKey: 'sk', host: '127.0.0.1', root, rulesFile: path.join(root, 'rules.json') });
  try {
    const url = await listen(server);
    await server.restoreSchedulingSessions();
    const response = await fetch(`${url}/api/scheduling-sessions`, { headers: { host: '127.0.0.1' } });
    const sessions = await response.json();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].hubSubject, `scheduling:${ARCHIVED_ID}`);
    assert.equal(sessions[0].status, 'running');
    assert.ok(!seen.some(url => url.startsWith('/v1/matters')), 'no /v1/matters request may ever reach the Hub');
  } finally { await close(server); await new Promise(resolve => hub.close(resolve)); }
});

// #85：POST/GET /v1/events 必须用 source 密钥认证；其余 owner 调用不变；双密钥都要脱敏。
async function fakeAuthHub(handler) {
  const { createServer } = await import('node:http');
  const seen = [];
  const hub = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    res.setHeader('content-type', 'application/json');
    handler?.(req, res) || res.end(JSON.stringify({ event: 7184, duplicate: false, routed: true, paused: false }));
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  return { seen, hubUrl: `http://127.0.0.1:${hub.address().port}`, close: () => new Promise(resolve => hub.close(resolve)) };
}

test('#85 events POST/GET authenticate with the source key; owner calls keep the owner key', async () => {
  const { hubRequest } = await import('../src/hub.mjs');
  const hub = await fakeAuthHub();
  try {
    const config = { hubUrl: hub.hubUrl, ownerKey: 'owner-key', sourceKey: 'source-key' };
    await postSchedulingEvent(config, { id: 'e1', subject: 'scheduling:s', type: 'scheduling.message' });
    await readSchedulingEvent(config, 7184);
    await hubRequest(config, '/v1/state');
    assert.deepEqual(hub.seen.map(r => r.authorization), ['Bearer source-key', 'Bearer source-key', 'Bearer owner-key']);
  } finally { await hub.close(); }
});

test('#85 missing sourceKey fails closed with a readable error and never falls back to the owner key', async () => {
  const hub = await fakeAuthHub();
  try {
    const config = { hubUrl: hub.hubUrl, ownerKey: 'owner-key' };
    await assert.rejects(() => postSchedulingEvent(config, { id: 'e1' }), /source\.key/);
    await assert.rejects(() => readSchedulingEvent(config, 7184), /source\.key/);
    assert.equal(hub.seen.length, 0, 'no request may reach the Hub without a source key');
  } finally { await hub.close(); }
});

test('#85 adapter keeps input and spawns nothing when the source key is missing', async () => {
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: { hubUrl: 'http://127.0.0.1:9', ownerKey: 'owner-key' } });
  await assert.rejects(
    () => adapter.postTurn({ sessionId: 's-1', turn: 1, project: 'owner/demo', text: '保留我' }),
    error => error instanceof HubSchedulingError && /source\.key/.test(error.message) && /输入已保留/.test(error.message) && /未派生本地进程/.test(error.message),
  );
});

test('#85 both keys are redacted from Hub responses and errors', async () => {
  const hub = await fakeAuthHub((req, res) => {
    if (req.method === 'POST') { res.statusCode = 400; return res.end(JSON.stringify({ error: 'bad source-key and owner-key' })); }
    return res.end(JSON.stringify({ echo: ['owner-key', { k: 'x source-key y' }] }));
  });
  try {
    const config = { hubUrl: hub.hubUrl, ownerKey: 'owner-key', sourceKey: 'source-key' };
    await assert.rejects(() => postSchedulingEvent(config, { id: 'e1' }), error => !/source-key|owner-key/.test(error.message) && /已隐藏/.test(error.message));
    const read = await readSchedulingEvent(config, 7184);
    assert.doesNotMatch(JSON.stringify(read), /source-key|owner-key/);
  } finally { await hub.close(); }
});

test('#85 loadConsoleConfig exposes sourceKey from the source object and tolerates its absence', async () => {
  const { writeFileSync: w } = await import('node:fs');
  const { loadConsoleConfig } = await import('../src/config.mjs');
  const make = extra => {
    const root = mkdtempSync(path.join(tmpdir(), 'src-key-'));
    w(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'o', ...extra }));
    return loadConsoleConfig(root);
  };
  assert.equal(make({ source: { name: 'console', key: 'sk' } }).sourceKey, 'sk');
  assert.equal(make({}).sourceKey, null);
  assert.equal(make({ source: { name: 'console' } }).sourceKey, null);
  assert.equal(make({ source: 'sk' }).sourceKey, null, 'a bare string is not the documented shape');
});

// —— 空上下文守卫（P2 回归）——
function guardManager({ readState, runs = [{ run: 1, rule: '调度会话执行', state: 'done', summary: '' }] } = {}) {
  const client = fakeHubClient({ runs });
  if (readState) client.readState = readState;
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  return { client, manager: newManager(adapter, { hubReconcileMs: 0 }) };
}
const posts = client => client.calls.filter(call => call[0] === 'postEvent').length;

test('guard intercepts a bare 继续 when there is no conclusion, no active run and no open card', async () => {
  const { client, manager } = guardManager({ readState: async () => ({ runs: [], cards: [], lines: [] }) });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const before = posts(client);
  const sent = await manager.send(started.id, '继续');
  assert.equal(posts(client), before, '不得派发 Hub 事件');
  assert.match(sent.messages.at(-1).text, /没有可续接的上下文/);
});

test('guard lets 继续 through when reading Hub state fails (宁可放过，不误拦)', async () => {
  const { client, manager } = guardManager({ readState: async () => { throw new Error('hub down'); } });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const before = posts(client);
  await manager.send(started.id, '继续');
  assert.equal(posts(client), before + 1);
});

test('guard lets 继续 through while the first run is still active', async () => {
  const { client, manager } = guardManager({
    readState: async () => ({ runs: [], cards: [], lines: [] }),
    runs: [{ run: 1, rule: '调度会话执行', state: 'claimed', summary: '' }],
  });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const before = posts(client);
  await manager.send(started.id, '继续');
  assert.equal(posts(client), before + 1);
});

test('guard lets 继续 through when the matter has an open card', async () => {
  let subject = '';
  const { client, manager } = guardManager({ readState: async () => ({ runs: [], lines: [], cards: [{ id: 3, state: 'open', lane: subject, title: 't' }] }) });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  subject = started.hubSubject;
  const before = posts(client);
  await manager.send(started.id, '继续');
  assert.equal(posts(client), before + 1);
});

test('guard never reads Hub state for messages that are not bare continuations', async () => {
  let reads = 0;
  // run 保持进行中：对账不会为「记执行者」读 /v1/state，读数只来自本轮快照与守卫。
  const { manager } = guardManager({
    readState: async () => { reads += 1; return { runs: [], cards: [], lines: [] }; },
    runs: [{ run: 1, rule: '调度会话执行', state: 'claimed', summary: '' }],
  });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const baseline = reads;
  await manager.send(started.id, '看看 DAG 进度');
  assert.equal(reads - baseline, 1, '只为本轮快照读一次，守卫不再额外读');
});

test('serialized detail stays within 3950 code points for a long multi-line message (P1 回归)', async () => {
  const { client, manager } = guardManager({ readState: async () => ({ runs: [], cards: [], lines: [] }) });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  // 用户输入合法（< 4000 字），但 JSON 转义（换行、引号）与项目路径让序列化后的 detail 超出 Hub 上限。
  const text = Array.from({ length: 1200 }, () => '"\n').join('');
  assert.ok(text.length < 4000);
  assert.ok([...JSON.stringify({ project: 'x', text })].length > 3950, '夹具必须真能复现超限');
  await manager.send(started.id, text);
  const last = client.calls.filter(call => call[0] === 'postEvent').at(-1)[1];
  assert.ok([...last.detail].length <= 3950, `detail 码点数 ${[...last.detail].length}`);
  assert.match(JSON.parse(last.detail).text, /动手前先读它。$/);
});

test('first turn keeps the user request verbatim and moves the guardrails into the context file', async () => {
  const { client, manager } = guardManager({ readState: async () => ({ runs: [], cards: [], lines: [] }) });
  await manager.start({ project: fixtureProject(), prompt: '把卡片 7 推进完' });
  const first = JSON.parse(client.calls.find(call => call[0] === 'postEvent')[1].detail).text;
  assert.match(first, /^把卡片 7 推进完/);
  assert.doesNotMatch(first, /行为护栏/, '护栏不进事件正文');
  const file = first.match(/本轮完整资料[^：]*：(.+?)；动手前先读它/)[1];
  assert.match(readFileSync(file, 'utf8'), /行为护栏/);
});

// —— 回显完整回复、记录执行者、运行目录（冒烟发现的上下文丢失，回归）——
const codexOut = text => [
  JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
  JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }),
  JSON.stringify({ type: 'turn.completed', usage: {} }),
].join('\n');
function echoManager({ runs, stateRuns = [], stdout = null, runId = 6586 } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'hub-echo-home-'));
  if (stdout !== null) {
    mkdirSync(path.join(home, 'worker', 'runs', `${runId}-1`), { recursive: true });
    writeFileSync(path.join(home, 'worker', 'runs', `${runId}-1`, 'stdout-1.log'), stdout);
  }
  const client = fakeHubClient({ runs, runId });
  client.readState = async () => ({ runs: stateRuns, cards: [], lines: [] });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  return { home, client, manager: newManager(adapter, { archiveRoot: home, hubReconcileMs: 0 }) };
}
const finishedRun = (extra = {}) => [{ run: 6586, rule: '调度会话执行', state: 'done', summary: '[对齐门] 只有第一行', ...extra }];

test('finished run echoes the full final reply from the worker run dir, not just the first line', async () => {
  const full = '[对齐门] 卡片\n\n我是备用执行者，上一轮由 claude 执行。\n结论：只读汇报完成。\n\n```agent-autoloop\n{"events":[]}\n```';
  const { manager } = echoManager({ runs: finishedRun(), stdout: codexOut(full) });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const reply = manager.list().find(s => s.id === started.id).messages.filter(m => m.role === 'agent');
  assert.equal(reply.length, 1);
  assert.match(reply[0].text, /我是备用执行者[\s\S]*只读汇报完成/);
  assert.doesNotMatch(reply[0].text, /agent-autoloop/, '回执代码块不进转录');
});

test('falls back to the Hub summary when the run dir is unreadable, and never echoes a run still in progress', async () => {
  const fallback = echoManager({ runs: finishedRun({ summary: '中台一行摘要' }) });
  const a = await fallback.manager.start({ project: fixtureProject(), prompt: '首轮' });
  assert.equal(fallback.manager.list().find(s => s.id === a.id).messages.at(-1).text, '中台一行摘要');
  const running = echoManager({ runs: [{ run: 6586, rule: '调度会话执行', state: 'claimed', summary: '' }], stdout: codexOut('不该出现') });
  const b = await running.manager.start({ project: fixtureProject(), prompt: '首轮' });
  assert.equal(running.manager.list().find(s => s.id === b.id).messages.filter(m => m.role === 'agent').length, 0);
});

test('records the finishing executor in the sidecar so the next turn names it even after it pages out of /v1/state', async () => {
  const { home, client, manager } = echoManager({
    runs: finishedRun(), stdout: codexOut('第一轮结论'),
    stateRuns: [{ id: 6586, agent: 'claude', state: 'done', events: [] }],
  });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const sidecar = JSON.parse(readFileSync(path.join(home, 'console-sessions', `${started.id}.hub.json`), 'utf8'));
  assert.equal(sidecar.lastAgent, 'claude');
  client.readState = async () => ({ runs: [], cards: [], lines: [] }); // 旧轮次已翻出当前页
  await manager.send(started.id, '第二轮');
  const text = JSON.parse(client.calls.filter(call => call[0] === 'postEvent').at(-1)[1].detail).text;
  const file = text.match(/本轮完整资料[^：]*：(.+?)；动手前先读它/)[1];
  assert.match(readFileSync(file, 'utf8'), /上一轮执行者：claude/);
  assert.match(readFileSync(file, 'utf8'), /## 上一轮结论\n+第一轮结论/, '上一轮结论是完整回复，不是第一行');
});

test('context file lives under <runtime>/scheduling-context and the DAG section reads <runtime>/dag-runs root runs of this project', async () => {
  const project = fixtureProject();
  const { home, client, manager } = echoManager({ runs: [{ run: 6586, rule: '调度会话执行', state: 'claimed', summary: '' }] });
  mkdirSync(path.join(home, 'dag-runs'), { recursive: true });
  writeFileSync(path.join(home, 'dag-runs', 'a.json'), JSON.stringify({ nodeId: '__root__', runId: 'dagrun-a', planId: 'p1', status: 'running', project, updatedAt: '2026-11-19T01:00:00Z' }));
  writeFileSync(path.join(home, 'dag-runs', 'b.json'), JSON.stringify({ nodeId: 'n1', runId: 'dagrun-a-n1', planId: 'p1', status: 'running', project }));
  writeFileSync(path.join(home, 'dag-runs', 'c.json'), JSON.stringify({ nodeId: '__root__', runId: 'dagrun-other', planId: 'p2', status: 'running', project: '/elsewhere' }));
  await manager.start({ project, prompt: '首轮' });
  const text = JSON.parse(client.calls.find(call => call[0] === 'postEvent')[1].detail).text;
  const file = text.match(/本轮完整资料[^：]*：(.+?)；动手前先读它/)[1];
  assert.equal(path.dirname(file), path.join(home, 'scheduling-context'), '资料文件在运行目录，不在 console-sessions 下');
  const body = readFileSync(file, 'utf8');
  assert.match(body, /### DAG 运行[^\n]*（共 1 条）\n- dagrun-a｜p1｜running/);
  assert.doesNotMatch(body, /dagrun-other|dagrun-a-n1/, '只列本项目根 run');
});

test('P1-2 回归：本轮资料的状态快照按本会话 lane 可见自己的开放卡片，隔离他会话与他项目卡片', async () => {
  const project = fixtureProject();
  const { client, manager } = echoManager({ runs: [{ run: 6586, rule: '调度会话执行', state: 'claimed', summary: '' }] });
  const started = await manager.start({ project, prompt: '首轮' });
  client.readState = async () => ({
    runs: [],
    lines: [],
    cards: [
      { id: 901, title: '本会话的待决卡片', state: 'open', rule: '调度会话执行', lane: started.hubSubject },
      { id: 902, title: '别的会话卡片', state: 'open', rule: '调度会话执行', lane: 'scheduling:other-session' },
      { id: 903, title: '本会话但项目冲突', state: 'open', rule: '调度会话执行', lane: started.hubSubject, project: '/elsewhere' },
      { id: 904, title: '他项目的卡片', state: 'open', rule: 'other-dev', project: '/elsewhere' },
    ],
  });
  await manager.send(started.id, '第二轮');
  const text = JSON.parse(client.calls.filter(call => call[0] === 'postEvent').at(-1)[1].detail).text;
  const file = text.match(/本轮完整资料[^：]*：(.+?)；动手前先读它/)[1];
  const body = readFileSync(file, 'utf8');
  assert.match(body, /#901｜本会话的待决卡片/, '本会话 lane 的开放卡片必须出现在资料快照里');
  assert.doesNotMatch(body, /#902|#903|#904/, '他会话/他项目卡片不得泄漏进本会话资料');
});

test('a turn whose executor cannot be found clears lastAgent instead of keeping a stale one (P2)', async () => {
  const { home, client, manager } = echoManager({
    runs: finishedRun(), stdout: codexOut('第一轮'),
    stateRuns: [{ id: 6586, agent: 'claude', state: 'done', events: [] }],
  });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const sidecar = () => JSON.parse(readFileSync(path.join(home, 'console-sessions', `${started.id}.hub.json`), 'utf8'));
  assert.equal(sidecar().lastAgent, 'claude');
  // 第二轮结束，但 /v1/state 读不到它（读失败或已翻页）。
  client.readEvent = async (config, eventId) => ({ event: eventId, runs: [{ run: 6587, rule: '调度会话执行', state: 'done', summary: '第二轮' }] });
  client.readState = async () => { throw new Error('hub down'); };
  await manager.send(started.id, '第二轮');
  assert.equal(sidecar().lastAgent, null, '旧值不得冒充上一轮');
  // 第三轮：退回现场查找，按事项 subject 找到真实执行者。
  client.readState = async () => ({ cards: [], lines: [], runs: [{ id: 6587, agent: 'codex-full', state: 'done', events: [{ subject: started.hubSubject }] }] });
  await manager.send(started.id, '第三轮');
  const text = JSON.parse(client.calls.filter(call => call[0] === 'postEvent').at(-1)[1].detail).text;
  const file = text.match(/本轮完整资料[^：]*：(.+?)；动手前先读它/)[1];
  assert.match(readFileSync(file, 'utf8'), /上一轮执行者：codex-full/);
});

test('a stale reconcile of an older event never overwrites the newer turn (P2 race)', async () => {
  const { client, manager } = echoManager({ runs: [{ run: 6586, rule: '调度会话执行', state: 'claimed', summary: '' }] });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const firstEvent = 7184;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  client.readState = async () => { calls += 1; if (calls === 1) await gate; return { runs: [], cards: [], lines: [] }; };
  client.readEvent = async (config, eventId) => (eventId === firstEvent
    ? { event: eventId, runs: [{ run: 6586, rule: '调度会话执行', state: 'done', summary: '旧轮结束' }] }
    : { event: eventId, runs: [{ run: 6590, rule: '调度会话执行', state: 'claimed', summary: '' }] });
  manager.list(); // 后台对账旧事件：轮次已结束，卡在查执行者那一步
  await new Promise(resolve => setImmediate(resolve));
  await manager.send(started.id, '新一轮');
  release();
  await new Promise(resolve => setTimeout(resolve, 20));
  const view = manager.list().find(s => s.id === started.id);
  assert.equal(view.hubRunId, 6590, '旧对账不得把 runId 改回旧轮');
  assert.equal(view.status, 'running', '新一轮仍在跑，不得被旧对账改成 idle');
});

test('after an executor switch the context file carries the previous turn question, not just its answer (drill gap)', async () => {
  const { client, manager } = echoManager({
    runs: finishedRun(), stdout: codexOut('第一轮的回答'),
    stateRuns: [{ id: 6586, agent: 'codex-full', state: 'done', events: [] }],
  });
  const started = await manager.start({ project: fixtureProject(), prompt: '只凭记忆说出规则数' });
  await manager.send(started.id, '换人之后的一问');
  const text = JSON.parse(client.calls.filter(call => call[0] === 'postEvent').at(-1)[1].detail).text;
  const file = text.match(/本轮完整资料[^：]*：(.+?)；动手前先读它/)[1];
  const body = readFileSync(file, 'utf8');
  assert.match(body, /## 上一轮用户原话（完整）\n+只凭记忆说出规则数/);
  assert.match(body, /## 上一轮结论\n+第一轮的回答/);
  assert.doesNotMatch(body.split('## 上一轮用户原话（完整）')[1].split('##')[0], /换人之后的一问/, '本轮消息不得混进上一轮');
});

test('after an interrupted turn, or a send while the previous turn still runs, that unanswered question is handed over as the previous round (P2)', async () => {
  const { client, manager } = echoManager({ runs: finishedRun(), stdout: codexOut('第一轮的回答') });
  const started = await manager.start({ project: fixtureProject(), prompt: '第一问' });
  // 第二轮：发出后一直在跑（例如频限重试中），用户打断——转录里没有回答，会话回到待命。
  client.readEvent = async (config, eventId) => ({ event: eventId, runs: [{ run: 6590, rule: '调度会话执行', state: 'claimed', summary: '' }] });
  await manager.send(started.id, '第二问（被打断）');
  await manager.send(started.id, '', { interrupt: true });
  // 第三轮：可能已换执行者接手，必须看到第二问。
  await manager.send(started.id, '再试一次');
  const text = JSON.parse(client.calls.filter(call => call[0] === 'postEvent').at(-1)[1].detail).text;
  const file = text.match(/本轮完整资料[^：]*：(.+?)；动手前先读它/)[1];
  const body = readFileSync(file, 'utf8');
  assert.match(body, /## 上一轮用户原话（完整，未得到回答：失败、被打断或仍在执行）\n+第二问（被打断）/);
  assert.match(body, /## 最近一次得到的回答（属于更早一轮；上一轮未得到回答）\n+第一轮的回答/);
  assert.doesNotMatch(body.split('## 上一轮用户原话')[1].split('\n## ')[0], /再试一次/, '本轮消息不得混进上一轮');
});

test('notifyCardAnswered 按 card.lane 找到会话，发一条带答复原文的新轮次并写入转录', async () => {
  const client = fakeHubClient();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter, { hubReconcileMs: 0 });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const before = posts(client);
  const result = await manager.notifyCardAnswered({ card: { id: 9, title: '是否重试', lane: started.hubSubject }, answerText: '继续' });
  assert.ok(result, '命中会话应返回会话视图');
  assert.equal(posts(client), before + 1, '只发一条新事件');
  const last = client.calls.filter(call => call[0] === 'postEvent').at(-1)[1];
  assert.equal(last.subject, started.hubSubject, '必须落在同一事项上');
  assert.match(JSON.parse(last.detail).text, /用户已回答卡片 9《是否重试》：继续/);
  assert.ok(manager.list()[0].messages.some(message => message.role === 'user' && /用户已回答卡片 9/.test(message.text)), '转录里要看得见这次答复');
});

test('notifyCardAnswered 没有 lane、或 lane 没有对应活跃会话时返回 null 且不发事件', async () => {
  const client = fakeHubClient();
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter, { hubReconcileMs: 0 });
  await manager.start({ project: fixtureProject(), prompt: '首轮' });
  const before = posts(client);
  assert.equal(await manager.notifyCardAnswered({ card: { id: 1, title: 't' }, answerText: 'x' }), null);
  assert.equal(await manager.notifyCardAnswered({ card: { id: 1, title: 't', lane: 'scheduling:other' }, answerText: 'x' }), null);
  assert.equal(posts(client), before);
});

test('进行中的 Hub 会话暴露 turnStartedAt，终态后清空（界面据此显示「已运行」）', async () => {
  const client = fakeHubClient({ state: 'running' });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter, { hubReconcileMs: 0, now: () => new Date('2026-11-20T10:00:00Z') });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  assert.equal(started.turnStartedAt, '2026-11-20T10:00:00.000Z', '首轮开始时间');
  assert.equal(started.activity, '', 'Hub 会话没有逐步活动，不编造');

  const doneClient = fakeHubClient({ state: 'done' });
  const doneManager = newManager(new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: doneClient }), { hubReconcileMs: 0 });
  const finished = await doneManager.start({ project: fixtureProject(), prompt: '首轮' });
  assert.equal(finished.status, 'idle');
  assert.equal(finished.turnStartedAt, null, '本轮已结束不应再显示进行中');
});

// 流式回显（2026-11-25）：运行中的 Hub 会话从本机 worker stdout 回显部分输出到 liveText；
// failed/error 终态必须清 liveText（假气泡不残留，review P2-2/P3-3）。
test('运行中的 Hub 会话 list() 回显 stdout 部分输出到 liveText；failed 终态清除', async () => {
  const spawned = flagSpawn();
  const ov = { state: 'running' };
  const client = fakeHubClient(ov);
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = new SchedulingSessionManager({
    cwd: '/x', adapterPath: '/a.js', spawnFn: spawned.fn, hubScheduling: adapter,
    archiveRoot: mkdtempSync(path.join(tmpdir(), 'hub-live-')),
    hubReconcileMs: 0, // 强制每次 list() 都对账
  });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮调度' });
  // 中台 run id = fakeHubClient buildRun 默认 6586。
  const runDir = path.join(manager.runtimeRoot, 'worker', 'runs', '6586-1');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, 'stdout-1.log'), JSON.stringify({
    type: 'assistant', message: { content: [{ type: 'text', text: '部分输出：先看这里' }] },
  }));

  const live = manager.list().find(item => item.id === started.id);
  assert.equal(live.liveText, '部分输出：先看这里', '运行中的 Hub 会话必须把 stdout 部分输出回显到 liveText');

  // failed 终态：对账映射 error，liveText 必须清除（不依赖前端的假气泡防控）。
  ov.state = 'failed';
  manager.list(); // 触发对账（异步），等它落地
  await new Promise(resolve => setTimeout(resolve, 30));
  const dead = manager.list().find(item => item.id === started.id);
  assert.equal(dead.status, 'error');
  assert.equal(dead.liveText, '', 'failed/error 终态不得残留 liveText');
});

test('Hub 会话没有回复文字时仍显示最近工具活动，且不暴露命令内容', async () => {
  const ov = { state: 'running' };
  const client = fakeHubClient(ov);
  const manager = newManager(new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client }), { hubReconcileMs: 0 });
  const started = await manager.start({ project: fixtureProject(), prompt: '执行任务' });
  const dir = path.join(manager.runtimeRoot, 'worker', 'runs', '6586-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'stdout-1.log'), [
    JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
    JSON.stringify({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'secret-command', status: 'in_progress' } }),
  ].join('\n'));
  const live = manager.list().find(item => item.id === started.id);
  assert.equal(live.liveText, '');
  assert.match(live.activity, /执行命令/);
  assert.doesNotMatch(live.activity, /secret-command/);
  ov.state = 'failed';
  manager.list();
  await new Promise(resolve => setTimeout(resolve, 30));
  const failed = manager.list().find(item => item.id === started.id);
  assert.equal(failed.status, 'error');
  assert.equal(failed.activity, '');
});

// 另一台机器事故回归：事件入库但 routed 为空，会话一直「待复核」，主人以为卡死。
test('hubEventBlockedReason 只在 routed 为空且形状完整时给出终态原因', () => {
  assert.match(hubEventBlockedReason({ routed: [], paused: [], runs: [] }), /没有接 scheduling\.message 的规则/);
  assert.match(hubEventBlockedReason({ routed: [], paused: ['调度会话执行'], runs: [] }), /「调度会话执行」已暂停/);
  assert.equal(hubEventBlockedReason({ routed: ['调度会话执行'], paused: [], runs: [] }), null, '已路由、run 尚未生成：不是终态');
  assert.equal(hubEventBlockedReason({ routed: [], runs: [{ run: 1 }] }), null);
  assert.equal(hubEventBlockedReason({ routed: true, runs: [] }), null, '形状不明不下结论');
  assert.equal(hubEventBlockedReason(null), null);
});

test('未路由的调度消息：会话落 error 并明说原因，不再停在待复核', async () => {
  const client = fakeHubClient({ routed: [], paused: [], runs: [] });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const started = await newManager(adapter).start({ project: fixtureProject(), prompt: '没人接' });
  assert.equal(started.status, 'error');
  assert.equal(started.statusText, '异常');
  assert.match(started.error, /本轮没有派发：中台没有接 scheduling\.message 的规则/);
  assert.equal(started.turnStartedAt, null, '不再显示「正在响应」计时');
});

test('被暂停规则跳过的调度消息同样明说', async () => {
  const client = fakeHubClient({ routed: [], paused: ['调度会话执行'], runs: [] });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const started = await newManager(adapter).start({ project: fixtureProject(), prompt: '被暂停' });
  assert.equal(started.status, 'error');
  assert.match(started.error, /「调度会话执行」已暂停/);
});

test('被取消的轮次如实写「本轮已停止」', async () => {
  const client = fakeHubClient({ state: 'cancelled' });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const started = await newManager(adapter).start({ project: fixtureProject(), prompt: 'x' });
  assert.match(started.error, /本轮已停止/);
});

// 2026-12-03 7968e181 回归：发布轮次排队 55 分钟 + 两次「Operation not permitted」启动失败，界面看不到原因。
test('queuedActivityText：启动失败重试说原因', () => {
  const failed = { runId: 5, state: 'queued', attempts: 2, error: '/bin/sh: /x/bin/codex-pilot.sh: Operation not permitted\nmore' };
  assert.equal(queuedActivityText({ run: failed, nowMs: Date.parse('2026-12-03T06:00:00Z') }),
    '启动失败，等待第 3 次重试：/bin/sh: /x/bin/codex-pilot.sh: Operation not permitted');
  assert.equal(queuedActivityText({ run: { runId: 5, state: 'claimed', attempts: 2, error: 'x' } }), '', '已接单不再报排队');
});

// 2026-12-09 主人反馈：容量 5、只跑 2 个任务就排队，界面却说「worker 正在执行 2 个任务，空出后接单」，
// 把「同一会话上一轮没结束」说成容量不足。排队原因按可证实的顺序说，讲不清就只说在等。
test('queuedActivityText：容量够时按真实原因说排队，不把同会话串行说成容量不足', () => {
  const nowMs = Date.parse('2026-12-09T03:13:30Z');
  const sameSession = 'scheduling:e3b10ad3';
  const own = { runId: 12, state: 'queued', attempts: 0, error: null };
  assert.equal(queuedActivityText({ run: own, capacity: 5, nowMs, state: { runs: [
    { id: 10, rule: '调度会话执行', state: 'claimed', claimedAt: '2026-12-09T03:07:13Z', events: [{ subject: sameSession }] },
    { id: 11, rule: '部署健康服务到NAS', state: 'claimed', claimedAt: '2026-12-09T03:04:50Z', events: [{ subject: 'nas-deploy' }] },
    { id: 12, rule: '调度会话执行', state: 'queued', events: [{ subject: sameSession }] },
  ] } }), '排队中：这个会话的上一轮还在跑（已跑 6 分钟），跑完自动接');

  const ruleBusy = { runId: 23, state: 'queued', attempts: 0, error: null };
  assert.equal(queuedActivityText({ run: ruleBusy, capacity: 5, nowMs, state: { runs: [
    { id: 21, rule: 'PR独立审阅', state: 'claimed', claimedAt: '2026-12-09T03:10:00Z', events: [{ subject: 'pr-779' }] },
    { id: 23, rule: 'PR独立审阅', state: 'queued', events: [{ subject: 'pr-781' }] },
  ] } }), '排队中：规则「PR独立审阅」正在跑另一条（已跑 3 分钟），跑完自动接');

  const full = { runId: 31, state: 'queued', attempts: 0, error: null };
  assert.equal(queuedActivityText({ run: full, capacity: 3, nowMs, state: { runs: [
    { id: 30, rule: '规则甲', state: 'claimed', claimedAt: '2026-12-09T03:12:00Z' },
    { id: 29, rule: '规则乙', state: 'claimed', claimedAt: '2026-12-09T03:09:00Z' },
    { id: 28, rule: '规则丙', state: 'claimed', claimedAt: '2026-12-09T03:00:00Z' },
    { id: 31, rule: '规则丁', state: 'queued' },
  ] } }), '排队中：本机同时在跑 3 个任务（上限 3），等有空位');

  assert.equal(queuedActivityText({ run: full, capacity: 5, nowMs, state: { runs: [
    { id: 30, rule: '规则甲', state: 'claimed', claimedAt: '2026-12-09T03:12:00Z' },
    { id: 31, rule: '规则丁', state: 'queued' },
  ] } }), '排队中：等待本机 worker 接单');
  assert.equal(queuedActivityText({ run: full, state: null, nowMs }), '排队中：等待本机 worker 接单');
});

test('readHubRun 带出 attempts 与 error（Hub /v1/events runs[0] 真实字段）', () => {
  assert.deepEqual(readHubRun({ runs: [{ run: 7, state: 'queued', summary: null, attempts: 2, error: 'boom' }] }),
    { runId: 7, state: 'queued', summary: null, attempts: 2, error: 'boom' });
  assert.equal(readHubRun({ runs: [{ run: 7, state: 'queued', error: '' }] }).error, null);
});

test('排队中的 Hub 会话：活动行显示启动失败重试原因', async () => {
  const client = fakeHubClient({ runs: [{ run: 6586, rule: '调度会话执行', state: 'queued', attempts: 1, error: '/bin/sh: x.sh: Operation not permitted', summary: null }] });
  client.readState = async () => ({ runs: [] });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client });
  const manager = newManager(adapter);
  const started = await manager.start({ project: fixtureProject(), prompt: '发布' });
  assert.equal(started.status, 'running');
  const [listed] = manager.list();
  assert.equal(listed.activity, '启动失败，等待第 2 次重试：/bin/sh: x.sh: Operation not permitted');
});

// —— realtime-local：会话主路径只读本地 hub.db，单条事件对账仍走 /v1/events/<id> ——
test('realtime-local：HubSchedulingSessionAdapter.readState 读本地 hub.db（轮次含事件 subject、开放卡片、规则行），不调 /v1/state', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = mkdtempSync(path.join(tmpdir(), 'sched-local-db-'));
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  const put = (collection, key, data) => db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run(collection, String(key), JSON.stringify(data));
  const subject = 'scheduling:11111111-2222-3333-4444-555555555555';
  put('runs', 7001, { id: 7001, rule: '调度会话执行', agent: 'claude', state: 'done', created_at: '2026-12-20T01:00:00Z', claimed_at: '2026-12-20T01:00:01Z', finished_at: '2026-12-20T01:01:00Z', lane: subject });
  put('events', 9001, { id: 9001, type: 'scheduling.message', subject });
  put('run_events', '7001:9001', { run_id: 7001, event_id: 9001 });
  put('runs', 7002, { id: 7002, rule: '调度会话执行', agent: 'codex-full', state: 'claimed', created_at: '2026-12-20T01:02:00Z', claimed_at: '2026-12-20T01:02:01Z', lane: subject });
  put('cards', 88, { id: 88, state: 'open', title: '待确认', rule: '调度会话执行', lane: subject });
  db.close();
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [{ name: '调度会话执行', when: { types: ['scheduling.message'] }, agent: 'codex-full' }], agents: {} }));

  const client = fakeHubClient();
  client.readState = async () => { throw new Error('不应调用 HTTP /v1/state'); };
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root }, hubClient: client });
  const state = await adapter.readState();
  assert.deepEqual(state.runs.map(run => run.id), [7001, 7002]);
  assert.deepEqual(state.runs[0].events, [{ id: 9001, subject }]);
  assert.equal(state.cards.length, 1);
  assert.equal(state.cards[0].id, 88);
  assert.equal(state.lines[0].name, '调度会话执行');
  assert.deepEqual(state.lines[0].types, ['scheduling.message']);
  t.after(() => {
    closeLocalHubDbs(root);
    rmSync(root, { recursive: true, force: true });
  });
});

test('realtime-local：本地库损坏时 adapter.readState 显式抛 HubSchedulingError，不静默回退 /v1/state', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = mkdtempSync(path.join(tmpdir(), 'sched-broken-db-'));
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  db.exec('DROP TABLE projections; CREATE TABLE projections(wrong_column TEXT);');
  db.close();
  const client = fakeHubClient();
  client.readState = async () => ({ runs: [], cards: [], lines: [] });
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root }, hubClient: client });
  await assert.rejects(() => adapter.readState(), error => error instanceof HubSchedulingError);
  t.after(() => {
    closeLocalHubDbs(root);
    rmSync(root, { recursive: true, force: true });
  });
});

test('realtime-local：调度会话主路径（快照、后台唤醒轮次对账、单事件对账）只读本地 hub.db，/v1/events/<id> 保持可用', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const home = mkdtempSync(path.join(tmpdir(), 'sched-e2e-local-'));
  t.after(() => {
    closeLocalHubDbs(home);
    rmSync(home, { recursive: true, force: true });
  });
  const db = new DatabaseSync(path.join(home, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  db.close();
  writeFileSync(path.join(home, 'rules.json'), JSON.stringify({ rules: [{ name: '调度会话执行', when: { types: ['scheduling.message'] }, agent: 'codex-full' }], agents: {} }));

  const client = fakeHubClient({ runs: [{ run: 6586, rule: '调度会话执行', state: 'done', summary: '首轮回答' }] });
  client.readState = async () => { throw new Error('会话主路径不应调用 HTTP /v1/state'); };
  const adapter = new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: home }, hubClient: client });
  const manager = newManager(adapter, { archiveRoot: home, hubReconcileMs: 0 });
  const started = await manager.start({ project: fixtureProject(), prompt: '首轮' });
  assert.equal(started.status, 'idle');
  assert.ok(client.calls.some(call => call[0] === 'readEvent' && call[1] === 7184), '单条事件对账仍走 /v1/events/<id>');

  // 无模型巡检向同一 subject 写入后台唤醒轮次 6587（已结束）：list() 应从本地库对账进转录。
  const writer = new DatabaseSync(path.join(home, 'hub.db'));
  const put = (collection, key, data) => writer.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run(collection, String(key), JSON.stringify(data));
  put('runs', 6587, { id: 6587, rule: '调度会话执行', agent: 'agy', state: 'done', summary: '后台巡检唤醒结论', created_at: '2026-12-20T01:00:00Z', finished_at: '2026-12-20T01:01:00Z', lane: started.hubSubject });
  put('events', 9002, { id: 9002, type: 'dag.auto.notify', subject: started.hubSubject });
  put('run_events', '6587:9002', { run_id: 6587, event_id: 9002 });
  writer.close();

  manager.list();
  await new Promise(resolve => setTimeout(resolve, 30));
  const listed = manager.list().find(item => item.id === started.id);
  assert.ok(listed.messages.some(msg => msg.role === 'agent' && msg.text === '后台巡检唤醒结论'), '后台唤醒轮次应从本地库对账入转录');
  assert.equal(JSON.parse(readFileSync(path.join(home, 'console-sessions', `${started.id}.hub.json`), 'utf8')).lastAgent, 'agy');
});

test('shared-hub-db：HubSchedulingSessionAdapter 与其他 reader 共享单例，按 root 关闭互不影响且可重建', async t => {
  closeAllSharedHubDbs();
  const { DatabaseSync } = await import('node:sqlite');
  const makeHub = prefix => {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    const db = new DatabaseSync(path.join(dir, 'hub.db'));
    db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
    db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)')
      .run('cards', '1', JSON.stringify({ id: 1, state: 'open', title: '卡1', rule: '调度会话执行' }));
    db.close();
    writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ rules: [], agents: {} }));
    return dir;
  };
  const rootA = makeHub('sched-pool-a-');
  const rootB = makeHub('sched-pool-b-');
  t.after(() => {
    closeAllSharedHubDbs();
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  });

  const client = fakeHubClient();
  client.readState = async () => { throw new Error('不应调用 HTTP /v1/state'); };
  const adapterA = new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: rootA }, hubClient: client });
  const runsA = createUsageRunsReader(rootA);
  const runsB = createUsageRunsReader(rootB);

  const stateA = await adapterA.readState();
  assert.equal(stateA.cards.length, 1);
  await runsA(0, 10);
  assert.equal(sharedHubDbStats().count, 1, 'adapter 与 usageRunsReader 共享同一 hub.db 连接');

  await runsB(0, 10);
  assert.equal(sharedHubDbStats().count, 2);

  assert.equal(closeLocalHubDbs(rootA), true, '按 rootA 释放只关闭 rootA 句柄');
  assert.equal(sharedHubDbStats().count, 1, 'rootB 句柄不受 rootA 释放影响');

  // 释放后再读可安全重开，并通过 adapter.close() 释放
  assert.equal((await adapterA.readState()).cards.length, 1);
  assert.equal(sharedHubDbStats().count, 2);
  assert.equal(adapterA.close(), true);
  assert.equal(sharedHubDbStats().count, 1);
});
