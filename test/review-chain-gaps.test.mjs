// 审阅链两个缺口（2026-12-07 实证）：
// 1) CLI 登记的 PR 不进巡检跟踪表 → CHANGES 结论无人串返工（PR #701 卡一夜）；
// 2) /v1/state 冷读随 runs 表增长超过默认 5s 超时 → 控制台误报「连不上 Autoloop 中台」。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerPrForReview, recordRegisteredPr, mergeExternalTables, SWEEP_STATE_FILE } from '../src/pr-review-sweep.mjs';
import { hubRequest, resetHubStateCache } from '../src/hub.mjs';

test('registerPrForReview 返回分支名，供登记方写巡检跟踪表', async () => {
  const posted = [];
  const result = await registerPrForReview({
    repo: 'owner/name', pr: 7, session: 'sess-1', project: '/p',
    rules: [{ name: 'PR独立审阅', when: { source: 'local', types: ['chain.pr.review'] }, to: 'claude', cwd: '/p' }],
    repoOf: async () => 'owner/name',
    lookupPr: async () => ({ number: 7, state: 'OPEN', title: 't', isDraft: false, headRefName: 'feat/x', headSha: 'abc123' }),
    postEvent: async event => { posted.push(event); return {}; },
  });
  assert.equal(result.registered, true);
  assert.equal(result.branch, 'feat/x');
  assert.equal(posted.length, 1);
});

test('recordRegisteredPr 写入与巡检同形的跟踪条目；重复登记幂等', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'chain-gap-'));
  try {
    const ok = recordRegisteredPr(root, { repo: 'owner/name', pr: 701, branch: 'feat/quota-failover', session: 'sess-1', project: '/p', round: 1, at: 1000 });
    assert.equal(ok, true);
    const state = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
    assert.deepEqual(state.prs['owner/name#feat/quota-failover'], { number: 701, repo: 'owner/name', session: 'sess-1', project: '/p', branch: 'feat/quota-failover', round: 1, at: 1000 });
    // 幂等：同分支同 PR 不覆盖既有条目
    recordRegisteredPr(root, { repo: 'owner/name', pr: 701, branch: 'feat/quota-failover', session: 'other', round: 2, at: 2000 });
    const again = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
    assert.equal(again.prs['owner/name#feat/quota-failover'].session, 'sess-1');
    // 缺分支不写（返回 false，不炸）
    assert.equal(recordRegisteredPr(root, { repo: 'owner/name', pr: 702, branch: null }), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('mergeExternalTables 只补巡检不知道的条目，不覆盖巡检自己的状态', () => {
  const state = { prs: { 'o/n#a': { number: 1, round: 2 } }, reported: { 'run-1': { pr: 1 } } };
  mergeExternalTables(state, {
    prs: { 'o/n#a': { number: 1, round: 1 }, 'o/n#b': { number: 2, round: 1 } },
    reported: { 'run-1': { pr: 999 }, 'run-2': { pr: 2 } },
    unrouted: { x: 1 },
  });
  assert.equal(state.prs['o/n#a'].round, 2, '巡检自己的条目不被外部旧值覆盖');
  assert.equal(state.prs['o/n#b'].number, 2, 'CLI 运行期间写入的登记被并回');
  assert.equal(state.reported['run-1'].pr, 1);
  assert.equal(state.reported['run-2'].pr, 2);
  assert.equal(state.unrouted, undefined, '只合并 prs/reported 两张表');
});

test('/v1/state 冷读超过旧默认 5s 不再误判连不上（新默认 30s）；显式 timeout 仍生效', async t => {
  resetHubStateCache();
  const server = http.createServer((req, res) => {
    setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }, 5200);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = { hubUrl: `http://127.0.0.1:${server.address().port}`, ownerKey: 'k', sourceKey: 's' };
  const state = await hubRequest(config, '/v1/state', { cacheMs: 0 });
  assert.equal(state.ok, true, '5.2s 的冷读在旧默认 5s 下必超时，新默认应通过');
  await assert.rejects(() => hubRequest(config, '/v1/state', { cacheMs: 0, timeout: 1000 }), /连不上 Autoloop 中台/, '调用方显式 timeout 优先');
});
