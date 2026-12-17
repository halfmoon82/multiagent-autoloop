// 首轮投递超时：会话立刻登记为「投递确认中」，用户在几秒内拿到结果，
// 后台再用同一事件补发核实（中台幂等去重），不再出现「结果不明」被 409 拦住、或会话看不见。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fixtureProject } from './session-project-fixture.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { HubSchedulingSessionAdapter, HubSchedulingError } from '../src/hub-scheduling-session.mjs';
import { isUnconfirmedDispatch } from '../src/scheduling-session.mjs';

const HUB_CONFIG = { hubUrl: 'http://127.0.0.1:9', ownerKey: 'owner-key', sourceKey: 'source-key' };
const timeoutError = () => Object.assign(new Error('The operation was aborted due to timeout'), { status: 502 });

async function waitFor(condition, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (condition()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

function managerWith(client, extra = {}) {
  return new SchedulingSessionManager({
    cwd: '/x', adapterPath: '/a.js', spawnFn: () => { throw new Error('不得派生本地 ACP'); },
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: client }),
    archiveRoot: mkdtempSync(path.join(tmpdir(), 'dispatch-pending-')),
    dispatchConfirmDelays: [5, 20], ...extra,
  });
}

test('超时后立刻返回「投递确认中」，后台补发核实后转为运行中', async () => {
  let posts = 0;
  const client = {
    async postEvent() { posts += 1; if (posts <= 2) throw timeoutError(); return { event: 7001, duplicate: true, routed: ['调度会话执行'], paused: [] }; },
    async readEvent(config, id) { return { event: id, routed: true, paused: false, runs: [{ run: 9001, rule: '调度会话执行', state: 'claimed', attempts: 0, error: null }] }; },
  };
  const manager = managerWith(client);
  const before = Date.now();
  const started = await manager.start({ project: fixtureProject(), prompt: '按接力文档继续' });
  assert.ok(Date.now() - before < 1000, '用户不应在请求里等中台');
  assert.equal(started.deliveryPending, true);
  assert.equal(started.statusText, '投递确认中');
  assert.equal(posts, 1, '返回时只发了一次，补发在后台进行');

  const confirmed = await waitFor(() => { const item = manager.list()[0]; return item && !item.deliveryPending; });
  assert.ok(confirmed, '后台补发应在短时间内完成确认');
  const listed = manager.list()[0];
  assert.equal(posts, 3, '后台按同一事件补发；命中幂等去重即确认');
  assert.equal(listed.status, 'running');
  assert.equal(listed.statusText, '运行中');
});

test('确认期间再次新建同一项目会被拦成「已有进行中的调度会话」，不会建第二条', async () => {
  const client = {
    async postEvent() { throw timeoutError(); },
    async readEvent() { return { event: 1, routed: [], runs: [] }; },
  };
  const manager = managerWith(client, { dispatchConfirmDelays: [] });
  const project = fixtureProject();
  await manager.start({ project, prompt: '先建一条' });
  await assert.rejects(manager.start({ project, prompt: '再来一条' }), /已有进行中的调度会话/);
  assert.equal(manager.list().length, 1);
});

test('连不上中台（确定没有答复的错误类型之外）仍是确定性失败，不登记会话', async () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { status: 502 });
  const manager = managerWith({ async postEvent() { throw refused; }, async readEvent() { return {}; } });
  await assert.rejects(manager.start({ project: fixtureProject(), prompt: '连不上' }), /开启调度会话失败/);
  assert.equal(manager.list().length, 0);
});

test('只有超时类 502 才算「可能已入库」', () => {
  assert.equal(isUnconfirmedDispatch(new HubSchedulingError('连不上 Autoloop 中台：The operation was aborted due to timeout', { status: 502 })), true);
  assert.equal(isUnconfirmedDispatch(new HubSchedulingError('connect ECONNREFUSED', { status: 502 })), false);
  assert.equal(isUnconfirmedDispatch(new HubSchedulingError('没有匹配的调度规则', { status: 404 })), false);
});
