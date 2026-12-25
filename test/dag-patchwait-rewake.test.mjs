import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { ROOT_NODE } from '../src/dag-run.mjs';
import { sweepDagStalls, PATCH_WAIT_GRACE_MS, WAKE_COOLDOWN_MS, createSentStore, createWakeHistoryStore } from '../src/dag-stall.mjs';

const now = 1_800_000_000_000;
function fixture(patches = [], statusReason = '') {
  return {
    runId: 'r-patchwait-repeat', nodeId: ROOT_NODE, status: 'running', project: '/proj', planId: 'p-repeat',
    publish: { nodes: { 'integration-review': { state: 'waiting', waiting: {
      patchWait: true, runId: 'ir-1', parkedAt: now - PATCH_WAIT_GRACE_MS,
      at: now - PATCH_WAIT_GRACE_MS, patches, statusReason,
    } } } },
  };
}

for (const [name, patches, statusReason] of [
  ['尚未登记', [], '尚未登记修复 PR（patches 为空）'],
  ['等待合并', [{ prNumber: 901, waitRunId: 'ir-1', state: 'open' }], '等待修复 PR #901 按受审提交合入主干'],
  ['需要修改', [{ prNumber: 901, waitRunId: 'ir-1', state: 'open' }], '修复 PR #901 审阅结论为需要修改'],
  ['检查失败', [{ prNumber: 901, waitRunId: 'ir-1', state: 'open' }], '修复 PR #901 CI 失败 token=ghp_1234567890abcdef1234567890abcdef1234'],
]) {
  test(`patchWait 冷却后持续唤醒：${name}`, async () => {
    const run = fixture(patches, statusReason);
    const sent = new Set(); const lastWoke = new Map();
    const wakeHistory = createWakeHistoryStore();
    const posted = []; const post = async event => posted.push(event);
    for (const offset of [0, 31, 62]) {
      const at = now + offset * 60_000;
      await sweepDagStalls({ runs: [run], sent, lastWoke, wakeHistory, post, now: at });
      const count = posted.length;
      await sweepDagStalls({ runs: [run], sent, lastWoke, wakeHistory, post, now: at + WAKE_COOLDOWN_MS - 1 });
      assert.equal(posted.length, count, '冷却期内不能重复提醒');
    }
    assert.equal(posted.length, 3, '同一 since 在 0、31、62 分钟各唤醒一次');
    assert.equal(new Set(posted.map(e => e.id)).size, 3, '中台不能按固定 ID 吞掉后续提醒');
    for (const [i, event] of posted.entries()) {
      const text = JSON.parse(event.detail).text;
      assert.match(text, new RegExp(`第\\s*${i + 1}\\s*次提醒`));
      assert.match(text, new RegExp(`${[5, 36, 67][i]} 分钟`));
      assert.match(text, patches.length ? /#901/ : /尚未登记|无修复 PR 登记/);
      if (patches.length) assert.ok(text.includes(statusReason.split(' token=')[0]), '包含控制器最新补丁状态');
      assert.doesNotMatch(event.detail, /ghp_/, '补丁状态同样去敏');
      if (i < 2) assert.doesNotMatch(text, /需要换打法/);
    }
    assert.match(JSON.parse(posted[2].detail).text, /需要换打法/);
  });
}

test('patchWait 重启保留冷却、提醒次数，失败投递不消耗提醒', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'patchwait-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sentFile = path.join(dir, 'sent.json'); const historyFile = path.join(dir, 'history.json');
  const run = fixture(); const posted = [];
  const sweep = (at, post = async event => posted.push(event)) => sweepDagStalls({
    runs: [run], now: at, post, sent: createSentStore({ file: sentFile }),
    wakeHistory: createWakeHistoryStore({ file: historyFile }), lastWoke: new Map(),
  });
  await sweep(now);
  await sweep(now + WAKE_COOLDOWN_MS - 1);
  assert.equal(posted.length, 1);
  let failedId;
  const failed = await sweep(now + WAKE_COOLDOWN_MS, async event => { failedId = event.id; throw new Error('offline'); });
  assert.equal(failed.errors.length, 1);
  await sweep(now + WAKE_COOLDOWN_MS);
  assert.equal(posted.length, 2);
  assert.match(JSON.parse(posted[1].detail).text, /第\s*2\s*次提醒/);
  assert.notEqual(posted[0].id, posted[1].id);
  assert.equal(posted[1].id, failedId, '投递失败后重用同一事件 ID，避免响应丢失造成重复唤醒');
});

test('patchWait 有进展后清除无进展警告，离开等待后停止提醒', async () => {
  const run = fixture(); const sent = new Set(); const lastWoke = new Map();
  const wakeHistory = createWakeHistoryStore(); const posted = [];
  const sweep = at => sweepDagStalls({ runs: [run], now: at, sent, lastWoke, wakeHistory, post: async e => posted.push(e) });
  await sweep(now); await sweep(now + WAKE_COOLDOWN_MS); await sweep(now + 2 * WAKE_COOLDOWN_MS);
  assert.equal(posted.length, 3);
  const waiting = run.publish.nodes['integration-review'].waiting;
  run.publish.reworkPatches = { 'integration-review': [{ prNumber: 902, waitRunId: 'ir-1', state: 'open' }] };
  waiting.statusReason = '等待修复 PR #902 合入主干';
  await sweep(now + 3 * WAKE_COOLDOWN_MS);
  assert.equal(posted.length, 4);
  assert.match(JSON.parse(posted[3].detail).text, /#902/);
  assert.doesNotMatch(JSON.parse(posted[3].detail).text, /需要换打法/);
  run.publish.nodes['integration-review'].state = 'reviewing';
  await sweep(now + 4 * WAKE_COOLDOWN_MS);
  assert.equal(posted.length, 4);
});

test('普通错误停靠仍只唤醒一次', async () => {
  const run = fixture(); run.publish.nodes = { a: { state: 'blocked', lastError: 'oops', errorSince: now - 600_000 } };
  const sent = new Set(); const lastWoke = new Map(); const posted = [];
  for (const offset of [0, 31, 62]) {
    await sweepDagStalls({ runs: [run], now: now + offset * 60_000, sent, lastWoke, post: async e => posted.push(e) });
  }
  assert.equal(posted.length, 1);
  assert.equal(posted[0].id, `console:dag-stall:${run.runId}:a:${now - 600_000}`);
});

test('patchWait 兼容旧固定 ID，未提供历史存储时仍提示第三次换打法', async () => {
  const run = fixture(); const lastWoke = new Map(); const posted = [];
  const legacyId = `console:dag-stall:${run.runId}:integration-review:${now - PATCH_WAIT_GRACE_MS}`;
  const sent = new Set([legacyId]);
  for (const offset of [0, 31]) {
    await sweepDagStalls({ runs: [run], now: now + offset * 60_000, sent, lastWoke, post: async e => posted.push(e) });
  }
  assert.equal(posted.length, 2);
  assert.match(JSON.parse(posted[0].detail).text, /第\s*2\s*次提醒/);
  assert.match(JSON.parse(posted[1].detail).text, /第\s*3\s*次提醒/);
  assert.match(JSON.parse(posted[1].detail).text, /需要换打法/);
});
