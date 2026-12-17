// #857 / #879：原 DAG 整合审阅两阶段多补丁返工、独立复审与合并闭环
// - 上游已合并业务节点保持 accepted 吸收态不变，不取消原根 run、不另建替代 run；
// - 普通同提交等远端 CI 转绿（p0/p1/p2 全为 0 + dueAt）与跨 PR 补丁等待解耦；
// - integration-review 发现 P0–P2 进入补丁等待初始化 patches:[]，主干无关提交不误触发 patch-merged；
// - 经 scripts/sched-action.mjs 的 dag.register_patch 登记 1..N 张隔离修复 PR（默认派回原开发者，改派须记 reassignedReason，
//   绑定项目活跃调度会话走 PR 审阅链）；仅当活跃登记补丁 >0 且全部按精确 reviewedHeadSha 合入主干后挂入根 run.prs[] 并在原 run 复审收口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkNode, setup } from './dag-fakes.mjs';
import { ROOT_NODE } from '../src/dag-run.mjs';
import { INTEGRATION_PATCH_POLL_MS, extractApprovedShaFromComments, reviveNode } from '../src/dag-controller.mjs';
import { SchedActionError, runSchedActions } from '../src/sched-action.mjs';
import { claimMarker } from '../src/review-claim.mjs';
import { SessionArchive } from '../src/session-archive.mjs';
import { generatedPrRules } from '../src/pr-review-chain.mjs';
import { SWEEP_STATE_FILE } from '../src/pr-review-sweep.mjs';
import { main as schedActionMain, runExtendedSchedActions } from '../scripts/sched-action.mjs';

const IR = 'integration-review';
const REPO = 'halfmoon82/multiagent-autoloop';
const ACTIVE_SESSION = 'c48ac214-4fca-4a34-89d1-60fe8e9e420b';
const OTHER_PROJECT_SESSION = '11111111-2222-4333-8444-555555555555';

const irNode = (deps = ['a', 'b']) => ({
  ...mkNode(IR, deps),
  integration_review: true,
  contract: { ...mkNode(IR).contract, files: [] },
});

function rig({ devTargets = { a: 'coord-acp-codex-tier-standard', b: 'coord-acp-claude-tier-standard' }, inspectPatch = null } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'dag-rework-home-'));
  const s = setup([mkNode('a'), mkNode('b'), irNode()]);
  s.home = home;
  s.main = '1111111111111111111111111111111111111111';
  const origDispatch = s.hub.dispatch.bind(s.hub);
  s.hub.dispatch = async req => {
    const out = await origDispatch(req);
    const agent = req.run.role === 'dev' ? devTargets[req.run.nodeId] : null;
    return agent ? { ...out, target: { platform: agent.includes('claude') ? 'claude' : 'codex', agent, model: 'test-model' } } : out;
  };
  const prepare = s.rt.prepare;
  s.rt.prepare = async a => {
    const r = await prepare(a);
    return a.base === 'origin/main' ? { ...r, baseCommit: s.main } : r;
  };
  s.publisher.baseline = async () => {
    s.publisher.calls.push(['baseline', s.main]);
    return { head: s.main };
  };
  if (inspectPatch) s.publisher.inspectPatch = inspectPatch;
  const merge = s.publisher.merge;
  s.publisher.merge = async a => {
    const r = await merge(a);
    s.main = `222222222222222222222222222222222222222${a.nodeId === 'a' ? 'a' : 'b'}`;
    return { mergeCommit: s.main };
  };
  const commitPr = s.publisher.commitPr;
  s.publisher.commitPr = async a => {
    if (a.nodeId !== IR) return commitPr(a);
    s.publisher.calls.push(['commitPr', a.nodeId]);
    const e = new Error('no commits');
    e.code = 'NOTHING_TO_PUBLISH';
    throw e;
  };
  return s;
}

const dispatches = (s, id, role = 'dev') => s.hub.dispatched.filter(d => d.run.nodeId === id && d.run.role === role);
const rootRuns = s => s.store.listRuns().filter(r => r.nodeId === ROOT_NODE);

async function mergeBusinessNodes(s) {
  await s.ctl.tick();
  s.claimAll();
  s.receipt('a', 'dev', 'done');
  s.receipt('b', 'dev', 'done');
  await s.ctl.tick();
  s.claimAll();
  s.receipt('a', 'review', 'accepted');
  s.receipt('b', 'review', 'accepted');
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'accepted');
  assert.equal(s.ctl.snapshot().nodes.b.state, 'accepted');
  assert.equal(dispatches(s, IR).length, 1, '业务节点全部 accepted 后派发 integration-review');
  s.claimAll();
}

function makeSchedContext(actions, { subject = `scheduling:${ACTIVE_SESSION}` } = {}) {
  return {
    events: actions.map((item, idx) => ({
      id: `sched-ev-${idx}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      type: 'sched.command',
      subject,
      summary: 'register rework patch',
      detail: JSON.stringify(item),
    })),
    answers: [],
    timers: [],
    waiting: [],
    open: [],
    decided: [],
  };
}

test('普通同提交 CI 等待与补丁等待解耦：anchor=upstream 且 p0..p2 全 0 时按 dueAt 正常恢复并收口', async () => {
  const node = { ...mkNode(IR), integration_review: true };
  node.contract.files = [];
  const s = setup([node]);
  s.publisher.baseline = async () => ({ head: 'origin/main' });
  s.publisher.commitPr = async () => {
    const e = new Error('no commits');
    e.code = 'NOTHING_TO_PUBLISH';
    throw e;
  };

  await s.ctl.tick();
  s.claimAll();
  const dueAt = new Date(s.clock.t + 60_000).toISOString();
  s.receipt(IR, 'dev', 'waiting', {
    detail: {
      anchor: 'upstream',
      reason: 'Waiting for CI checks on the current main commit',
      dueAt,
      p0: 0, p1: 0, p2: 0, p3: 0,
    },
  });

  const parked = await s.ctl.tick();
  const waiting = parked.nodes[IR].waiting;
  assert.equal(parked.nodes[IR].state, 'waiting');
  assert.ok(!waiting.patchWait, '无 P0–P2 阻断项时不得误入 patchWait');
  assert.equal(waiting.dueAt, dueAt, '保留普通等待 dueAt');

  s.clock.t += 61_000;
  await s.ctl.tick();
  assert.equal(s.hub.dispatched.length, 2, 'CI 等待到期后在同一主干提交上正常恢复派审');
  assert.equal(s.runOf(IR).attemptReason, 'waiting-due');

  s.claimAll();
  s.receipt(IR, 'dev', 'done', { detail: { p0: 0, p1: 0, p2: 0, p3: 0, tests: 'CI 全绿，整合复核通过' } });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes[IR].state, 'accepted');
  assert.equal(s.store.getRun(s.root.runId).status, 'done');
});

test('零登记补丁等待守卫与 #1139 主干前推自动复审：未推进时手工误 revive 报错，零登记且主干前推后按 upstream-main-advanced 自动复审而非 patch-merged', async () => {
  const s = rig();
  await mergeBusinessNodes(s);
  const reviewedMain = s.main;

  s.receipt(IR, 'dev', 'waiting', {
    detail: {
      anchor: 'upstream',
      head: reviewedMain,
      p0: 0, p1: 1, p2: 0, p3: 1,
      reason: 'P1：a 与 b 接口字段不一致（责任节点 a），等待在隔离 worktree 开 PR 提交并合入主干',
    },
  });
  const parked = await s.ctl.tick();
  const ir = parked.nodes[IR];
  assert.equal(ir.state, 'waiting');
  assert.equal(ir.waiting.anchor, 'upstream');
  assert.equal(ir.waiting.reviewedBase, reviewedMain);
  assert.equal(ir.waiting.anchorMainSha, reviewedMain);
  assert.deepEqual(ir.waiting.patches, [], '进入补丁等待时初始化 patches:[]');
  assert.match(ir.waiting.statusReason || '', /dag\.register_patch/, '进入补丁等待时 statusReason 即给出 dag.register_patch 登记指引');
  assert.match(ir.waiting.statusReason || '', new RegExp(`\\.worktrees/rework-${s.root.runId}`), 'statusReason 指明隔离 worktree 命名规范');
  assert.equal(ir.waiting.dueAtMs, null);
  assert.equal(ir.slot, null);
  assert.deepEqual(parked.progress.map(p => [p.nodeId, p.to]), [[IR, 'waiting']]);

  // 主干尚未前推且 patches 为空时保持等待；手工误发 blocked-resolved revive 必须同步报错并给出 dag.register_patch 指引。
  for (let i = 0; i < 2; i++) {
    s.clock.t += INTEGRATION_PATCH_POLL_MS + 1000;
    await s.ctl.tick();
  }
  assert.equal(dispatches(s, IR).length, 1, '主干未前推且未登记补丁时保持等待');
  assert.equal(s.ctl.snapshot().nodes[IR].state, 'waiting');
  assert.match(s.ctl.snapshot().nodes[IR].waiting.statusReason || '', /未登记|patches/);
  assert.match(s.ctl.snapshot().nodes[IR].waiting.statusReason || '', /dag\.register_patch/);

  assert.throws(
    () => s.ctl.revive(IR, 'blocked-resolved', { evidence: '尝试手工唤醒' }),
    err => err?.name === 'DagRunError' && err.code === 'PATCH_REGISTRATION_REQUIRED' && /dag\.register_patch/.test(err.message),
    'patches 为空时 blocked-resolved revive 必须同步抛 PATCH_REGISTRATION_REQUIRED 并提示 dag.register_patch',
  );
  assert.equal(s.ctl.snapshot().nodes[IR].todo, null, '同步拒绝后不留静默待办');
  await s.ctl.tick();
  assert.equal(dispatches(s, IR).length, 1, '补丁未登记且主干未推进时手工 revive 不得误触发复审');
  assert.equal(s.ctl.snapshot().nodes[IR].state, 'waiting');

  // #1139：链外修复合入远端 main 且无未合入已登记补丁 → 下轮 tick 自动按 upstream-main-advanced 在最新 main 复审（不冒充 patch-merged）。
  s.main = '3333333333333333333333333333333333333333';
  await s.ctl.tick();
  assert.equal(dispatches(s, IR).length, 2, '零登记 patchWait 在主干越过 anchorMainSha 后自动复活重审');
  assert.equal(s.runOf(IR).attemptReason, 'upstream-main-advanced');
  assert.equal(s.ctl.snapshot().nodes[IR].prepareBase, s.main);
  assert.equal(s.store.getRun(s.root.runId).prs.filter(p => p.kind === 'rework-patch').length, 0, '不伪造 rework-patch 合入记录');
  assert.equal(s.ctl.snapshot().nodes.a.state, 'accepted', '已 accepted 节点不回退');
  assert.equal(s.ctl.snapshot().nodes.b.state, 'accepted', '已 accepted 节点不回退');
});

test('两阶段双补丁 PR 闭环：默认派回原开发者与改派留痕、绑定项目活跃调度会话登记审阅链、拦截部分合入与 SHA 不匹配、全部精确受审 SHA 合入后挂入 root.prs[] 并在原根 run 复审收口', async () => {
  const remotePrs = new Map([
    [901, { number: 901, state: 'OPEN', title: 'fix(a): align contract field', isDraft: false, headRefName: 'fix/rework-a', headSha: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111', mergeCommit: null }],
    [902, { number: 902, state: 'OPEN', title: 'fix(b): align consumer payload', isDraft: false, headRefName: 'fix/rework-b', headSha: 'bbbb1111bbbb1111bbbb1111bbbb1111bbbb1111', mergeCommit: null }],
  ]);

  const s = rig({
    inspectPatch: async patch => {
      const pr = remotePrs.get(patch.prNumber);
      return {
        state: pr.state === 'MERGED' ? 'merged' : 'open',
        merged: pr.state === 'MERGED',
        headSha: pr.headSha,
        reviewedHeadSha: patch.reviewedHeadSha,
        mergeCommit: pr.mergeCommit,
      };
    },
  });
  await mergeBusinessNodes(s);
  const reviewedMain = s.main;

  // 准备项目活跃调度会话存档 + 项目 PR 独立审阅规则
  const archive = new SessionArchive(s.home);
  await archive.save({
    id: ACTIVE_SESSION,
    kind: 'scheduling',
    project: '/proj',
    endStatus: 'active',
    updatedAt: '2026-12-11T10:00:00.000Z',
    messages: [{ role: 'user', text: '推进原 DAG 返工', at: '2026-12-11T10:00:00.000Z' }],
  });
  await archive.save({
    id: OTHER_PROJECT_SESSION,
    kind: 'scheduling',
    project: '/other-proj',
    endStatus: 'active',
    updatedAt: '2026-12-11T10:05:00.000Z',
    messages: [],
  });
  const rules = generatedPrRules({ project: '/proj', source: 'local', reviewTo: 'reviewer', reworkTo: 'reworker' });
  const postedReviewEvents = [];

  // integration-review 报 P1 + P2 进入补丁等待
  s.receipt(IR, 'dev', 'waiting', {
    detail: {
      anchor: 'upstream',
      head: reviewedMain,
      p0: 0, p1: 1, p2: 1, p3: 1,
      reason: 'P1（节点 a）与 P2（节点 b）契约字段不一致',
    },
  });
  await s.ctl.tick();

  // 阶段 1：经受控动作 dag.register_patch 登记两张隔离修复 PR（a 默认派回原开发者；b 因频限改派并记录 reassignedReason）
  const phase1 = await runExtendedSchedActions({
    root: s.home,
    store: s.store,
    rules,
    repoOf: async proj => (proj === '/proj' ? REPO : null),
    lookupPr: async ({ pr }) => remotePrs.get(Number(pr)) || null,
    hub: async (pathname, opts) => {
      if (pathname === '/v1/events') {
        postedReviewEvents.push(opts.body);
        return { event: 700 + postedReviewEvents.length };
      }
      return {};
    },
    context: makeSchedContext([
      {
        action: 'dag.register_patch',
        runId: s.root.runId,
        targetNodeId: 'a',
        prNumber: 901,
        prUrl: `https://github.com/${REPO}/pull/901`,
        worktree: `/proj/.worktrees/rework-${s.root.runId}-a`,
      },
      {
        action: 'dag.register_patch',
        runId: s.root.runId,
        targetNodeId: 'b',
        prNumber: 902,
        prUrl: `https://github.com/${REPO}/pull/902`,
        assignedDeveloper: 'coord-acp-antigravity-tier-heavy',
        reassignedReason: '原开发者 claude 频限冷却中，改派 antigravity',
        worktree: `/proj/.worktrees/rework-${s.root.runId}-b`,
      },
    ]),
  });

  assert.equal(phase1.failed.length, 0, `阶段 1 登记应全部成功：${JSON.stringify(phase1.results)}`);
  assert.equal(postedReviewEvents.length, 2, '两张修复 PR 均已投递 Hub PR 独立审阅链');
  for (const ev of postedReviewEvents) {
    const detail = JSON.parse(ev.detail);
    assert.equal(detail.authorSession, ACTIVE_SESSION, '审阅事件必须绑定项目活跃调度会话');
    assert.equal(detail.project, '/proj');
  }
  const sweepTrack = JSON.parse(readFileSync(path.join(s.home, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(sweepTrack.prs[`${REPO}#fix/rework-a`]?.session, ACTIVE_SESSION);
  assert.equal(sweepTrack.prs[`${REPO}#fix/rework-b`]?.session, ACTIVE_SESSION);

  const patchesAfterPhase1 = s.ctl.snapshot().nodes[IR].waiting.patches;
  assert.equal(patchesAfterPhase1.length, 2);
  assert.deepEqual(
    patchesAfterPhase1.map(p => ({
      targetNodeId: p.targetNodeId,
      prNumber: p.prNumber,
      originalDeveloper: p.originalDeveloper,
      assignedDeveloper: p.assignedDeveloper,
      reassignedReason: p.reassignedReason,
      reviewedHeadSha: p.reviewedHeadSha,
      state: p.state,
    })),
    [
      {
        targetNodeId: 'a',
        prNumber: 901,
        originalDeveloper: 'coord-acp-codex-tier-standard',
        assignedDeveloper: 'coord-acp-codex-tier-standard',
        reassignedReason: null,
        reviewedHeadSha: null,
        state: 'open',
      },
      {
        targetNodeId: 'b',
        prNumber: 902,
        originalDeveloper: 'coord-acp-claude-tier-standard',
        assignedDeveloper: 'coord-acp-antigravity-tier-heavy',
        reassignedReason: '原开发者 claude 频限冷却中，改派 antigravity',
        reviewedHeadSha: null,
        state: 'open',
      },
    ],
  );

  // 时序门禁 1：仅第 1 张补丁（#901）按受审 SHA 合入主干，#902 仍未审完合入 → 不得提前唤醒！
  remotePrs.set(901, {
    ...remotePrs.get(901),
    state: 'MERGED',
    mergeCommit: '4444444444444444444444444444444444444441',
  });
  s.main = '4444444444444444444444444444444444444441';
  await runExtendedSchedActions({
    root: s.home,
    store: s.store,
    rules,
    context: makeSchedContext([{
      action: 'dag.register_patch',
      runId: s.root.runId,
      targetNodeId: 'a',
      prNumber: 901,
      prUrl: `https://github.com/${REPO}/pull/901`,
      reviewedHeadSha: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
      state: 'merged',
    }]),
  });
  s.clock.t += INTEGRATION_PATCH_POLL_MS + 1000;
  await s.ctl.tick();
  assert.equal(dispatches(s, IR).length, 1, '双补丁仅合入 1 张时严禁提前复审');
  assert.equal(s.ctl.snapshot().nodes[IR].state, 'waiting');
  assert.match(s.ctl.snapshot().nodes[IR].waiting.statusReason || '', /902/);

  // 时序门禁 2：#902 登记了受审 SHA，但远端实际合入的是未经审阅的新提交（SHA 不匹配）→ 保持等待并写明原因！
  remotePrs.set(902, {
    ...remotePrs.get(902),
    state: 'MERGED',
    headSha: 'bbbb9999unreviewed9999bbbb9999bbbb9999bb',
    mergeCommit: '4444444444444444444444444444444444444442',
  });
  s.main = '4444444444444444444444444444444444444442';
  await runExtendedSchedActions({
    root: s.home,
    store: s.store,
    rules,
    context: makeSchedContext([{
      action: 'dag.register_patch',
      runId: s.root.runId,
      targetNodeId: 'b',
      prNumber: 902,
      prUrl: `https://github.com/${REPO}/pull/902`,
      reviewedHeadSha: 'bbbb1111bbbb1111bbbb1111bbbb1111bbbb1111',
      state: 'reviewed',
    }]),
  });
  s.clock.t += INTEGRATION_PATCH_POLL_MS + 1000;
  await s.ctl.tick();
  assert.equal(dispatches(s, IR).length, 1, '修复 PR 实际 SHA 与 reviewedHeadSha 不匹配时严禁唤醒');
  assert.equal(s.ctl.snapshot().nodes[IR].state, 'waiting');
  assert.match(s.ctl.snapshot().nodes[IR].waiting.statusReason || '', /SHA|不一致|不匹配/);

  // 阶段 2 完成：#902 新提交补过独立审阅，reviewedHeadSha 与实际合入 SHA 精确一致 → 挂入 root.prs[] 并在原根 run 复审！
  const finalMain = '5555555555555555555555555555555555555555';
  remotePrs.set(902, {
    ...remotePrs.get(902),
    state: 'MERGED',
    headSha: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
    mergeCommit: finalMain,
  });
  s.main = finalMain;
  await runExtendedSchedActions({
    root: s.home,
    store: s.store,
    rules,
    context: makeSchedContext([{
      action: 'dag.register_patch',
      runId: s.root.runId,
      targetNodeId: 'b',
      prNumber: 902,
      prUrl: `https://github.com/${REPO}/pull/902`,
      reviewedHeadSha: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
      state: 'merged',
    }]),
  });

  s.clock.t += INTEGRATION_PATCH_POLL_MS + 1000;
  await s.ctl.tick();
  assert.equal(dispatches(s, IR).length, 2, '双补丁均按精确 reviewedHeadSha 合入主干后触发原节点复审');
  const rerun = s.runOf(IR);
  assert.equal(rerun.attemptReason, 'patch-merged');
  assert.equal(rerun.generation, 1, '补丁等待不烧重试次数、不升代');
  assert.equal(s.ctl.snapshot().nodes[IR].prepareBase, finalMain, '复审基于包含两张补丁的最新主干');
  assert.match(dispatches(s, IR)[1].prompt, /整合审阅返工口径/, '派发提示包含整合审阅返工口径');

  // 根 run.prs[] 已挂入两张修复 PR 且保留原业务节点 PR
  const prs = s.store.getRun(s.root.runId).prs;
  const patchPrs = prs.filter(p => p.kind === 'rework-patch');
  assert.equal(patchPrs.length, 2, '两张已合入修复 PR 均挂入根 run.prs[]');
  assert.deepEqual(patchPrs.map(p => [p.nodeId, p.prNumber, p.state, p.reviewedHeadSha]), [
    ['a', 901, 'merged', 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111'],
    ['b', 902, 'merged', 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222'],
  ]);

  // 原根 run 复审通过并收口（仅剩 P3 不阻塞）
  s.claimAll();
  s.receipt(IR, 'dev', 'done', { detail: { head: finalMain, p0: 0, p1: 0, p2: 0, p3: 1, tests: '双补丁合入后全量测试通过，仅剩 1 项 P3' } });
  await s.ctl.tick();

  const finalRoot = s.store.getRun(s.root.runId);
  assert.equal(s.ctl.snapshot().nodes[IR].state, 'accepted');
  assert.equal(finalRoot.status, 'done', '原根 run 正常收口为 done');
  assert.equal(rootRuns(s).length, 1, '全程只有 1 个根 run，未另起炉灶');
  assert.equal(Boolean(finalRoot.publish?.cancelRequested), false, '原根 run 未被取消');
  for (const id of ['a', 'b']) {
    assert.equal(s.ctl.snapshot().nodes[id].state, 'accepted', `上游业务节点 ${id} 始终保持 accepted 吸收态`);
    assert.equal(dispatches(s, id, 'dev').length, 1, `上游业务节点 ${id} 未回退重派 dev`);
    assert.equal(dispatches(s, id, 'review').length, 1, `上游业务节点 ${id} 未回退重派 review`);
  }
});

test('受控登记护栏与 CLI 入口：拒绝改派缺原因、缺本项目的活跃调度会话、主工作区非隔离路径，且废弃补丁不误唤醒', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'dag-rework-cli-'));
  const dagDir = path.join(home, 'dag-runs');
  const { createRunStore, ALLOWED_ACTIONS } = await import('../src/dag-run.mjs');
  const { createController } = await import('../src/dag-controller.mjs');
  const { FakeHub, fakeRt, fakeWip, fakePublisher } = await import('./dag-fakes.mjs');

  const store = createRunStore({ directory: dagDir });
  const nodes = [mkNode('a'), mkNode('b'), irNode()];
  const root = store.createRun({
    project: '/proj', planId: 'p-guard', planDigest: 'd-guard',
    confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
    nodeId: ROOT_NODE, role: 'dev', nodes, remoteUrl: `https://github.com/${REPO}.git`,
  });
  const hub = new FakeHub();
  const origDispatch = hub.dispatch.bind(hub);
  hub.dispatch = async req => ({ ...(await origDispatch(req)), target: { platform: 'codex', agent: 'codex-orig-a', model: 'm' } });
  const rt = fakeRt('/proj');
  let mainHead = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const origPrep = rt.prepare;
  rt.prepare = async a => ({ ...(await origPrep(a)), baseCommit: a.base === 'origin/main' ? mainHead : a.base });
  const wip = fakeWip();
  const publisher = fakePublisher();
  publisher.baseline = async () => ({ head: mainHead });
  publisher.commitPr = async a => {
    if (a.nodeId === IR) { const e = new Error('no commits'); e.code = 'NOTHING_TO_PUBLISH'; throw e; }
    return { prUrl: `https://github.com/${REPO}/pull/${a.nodeId === 'a' ? 10 : 11}`, commit: `sha-${a.nodeId}` };
  };
  const clock = { t: 1_700_000_000_000 };
  const ctl = createController({ store, rootRunId: root.runId, hub, rt, wip, publisher, now: () => clock.t });
  const runOf = (id, role = 'dev') => store.listRuns().filter(r => r.nodeId === id && r.role === role).at(-1);
  const claimAll = () => { for (const d of hub.dispatched) if (hub.runs.get(d.id).status === 'queued') hub.set(d.id, { status: 'claimed' }); };
  const receipt = (id, role, outcome, over = {}) => {
    const r = runOf(id, role);
    hub.set(r.hub.hubRunId, { status: 'done' });
    store.advance(r.runId, { advanceId: r.expectedAdvanceId, runId: r.runId, nodeId: id, role, generation: r.generation, attempt: r.attempt, outcome, ...over });
  };

  await ctl.tick(); claimAll();
  receipt('a', 'dev', 'done'); receipt('b', 'dev', 'done'); await ctl.tick();
  claimAll(); receipt('a', 'review', 'accepted'); receipt('b', 'review', 'accepted'); await ctl.tick();
  claimAll();
  receipt(IR, 'dev', 'waiting', { detail: { anchor: 'upstream', head: mainHead, p0: 0, p1: 1, p2: 0, p3: 0, reason: 'P1 on a' } });
  await ctl.tick();

  // 1. 尚无 /proj 的活跃调度会话（只有别的项目的活跃调度会话）→ 拒绝登记
  const archive = new SessionArchive(home);
  await archive.save({ id: OTHER_PROJECT_SESSION, kind: 'scheduling', project: '/other-proj', endStatus: 'active', messages: [] });
  const rules = generatedPrRules({ project: '/proj', source: 'local', reviewTo: 'reviewer', reworkTo: 'reworker' });
  const noSession = await runExtendedSchedActions({
    root: home, store, rules,
    context: makeSchedContext([{ action: 'dag.register_patch', runId: root.runId, targetNodeId: 'a', prNumber: 910, prUrl: `https://github.com/${REPO}/pull/910` }], { subject: 'scheduling:none' }),
  });
  assert.equal(noSession.results[0].ok, false);
  assert.match(noSession.results[0].result.error, /活跃.*调度会话/);

  // 补上 /proj 的活跃调度会话后，验证改派缺 reassignedReason 与使用共享主工作区均被拒绝
  await archive.save({ id: ACTIVE_SESSION, kind: 'scheduling', project: '/proj', endStatus: 'active', messages: [] });
  const badChecks = await runExtendedSchedActions({
    root: home, store, rules,
    repoOf: async () => REPO,
    lookupPr: async ({ pr }) => ({ number: pr, state: 'OPEN', title: 'fix', isDraft: false, headRefName: `fix/p-${pr}`, headSha: 'cccc1111cccc1111cccc1111cccc1111cccc1111' }),
    hub: async () => ({ event: 1 }),
    context: makeSchedContext([
      { action: 'dag.register_patch', runId: root.runId, targetNodeId: 'a', prNumber: 911, prUrl: `https://github.com/${REPO}/pull/911`, assignedDeveloper: 'claude-other' },
      { action: 'dag.register_patch', runId: root.runId, targetNodeId: 'a', prNumber: 912, prUrl: `https://github.com/${REPO}/pull/912`, worktree: '/proj' },
    ]),
  });
  assert.equal(badChecks.results[0].ok, false);
  assert.match(badChecks.results[0].result.error, /reassignedReason/);
  assert.equal(badChecks.results[1].ok, false);
  assert.match(badChecks.results[1].result.error, /worktree|主工作区/);
  for (const input of [
    { prNumber: 915, prUrl: `https://github.com/${REPO}/pull/916` },
    { prNumber: 915, prUrl: 'https://github.com/another/project/pull/915' },
    { prNumber: 915, worktree: '/other/.worktrees/rework' },
  ]) {
    assert.throws(() => store.validateReworkPatch(root.runId, { targetNodeId: 'a', ...input }), /PR|工作区/);
  }

  // 2. 通过 CLI main() 登记补丁 #913 → 后关闭废弃（closed）且主干前进 → 无活跃补丁不得误唤醒
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:9', owner: 'o', source: { name: 'local', key: 'k' } }));
  writeFileSync(path.join(home, 'rules.json'), JSON.stringify({ rules }));
  const ctxFile = path.join(home, 'ctx-cli.json');
  writeFileSync(ctxFile, JSON.stringify(makeSchedContext([
    { action: 'dag.register_patch', runId: root.runId, targetNodeId: 'a', prNumber: 913, prUrl: `https://github.com/${REPO}/pull/913`, state: 'closed' },
  ])));
  const cliRes = await schedActionMain({ env: { AGENT_AUTOLOOP_HOME: home, AGENT_AUTOLOOP_CONTEXT: ctxFile } });
  assert.equal(cliRes.ok, true);
  assert.equal(ctl.snapshot().nodes[IR].waiting.patches[0].state, 'closed');

  mainHead = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  clock.t += INTEGRATION_PATCH_POLL_MS + 1000;
  await ctl.tick();
  assert.equal(hub.dispatched.filter(d => d.run.nodeId === IR).length, 1, '已登记补丁均已 closed 时活跃补丁为 0，不得唤醒复审');
  assert.match(ctl.snapshot().nodes[IR].waiting.statusReason || '', /活跃/);

  // 真实 CLI 登记与远端合入取证分开；缺镜像时登记上报不能提前唤醒。
  const { spawnSync } = await import('node:child_process');
  const ctx914 = path.join(home, 'ctx-914.json');
  ctl.registerPatch({
    targetNodeId: 'a',
    prNumber: 914,
    prUrl: `https://github.com/${REPO}/pull/914`,
    headSha: 'cccc1111cccc1111cccc1111cccc1111cccc1111',
    state: 'open',
    sessionId: ACTIVE_SESSION,
  });
  writeFileSync(ctx914, JSON.stringify(makeSchedContext([
    {
      action: 'dag.register_patch',
      runId: root.runId,
      targetNodeId: 'a',
      prNumber: 914,
      prUrl: `https://github.com/${REPO}/pull/914`,
      reviewedHeadSha: 'cccc2222cccc2222cccc2222cccc2222cccc2222',
      state: 'merged',
    },
  ])));
  const proc = spawnSync(process.execPath, [path.resolve('scripts/sched-action.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_AUTOLOOP_HOME: home, AGENT_AUTOLOOP_CONTEXT: ctx914 },
  });
  assert.equal(proc.status, 0, `CLI 子进程应退出 0：${proc.stderr || proc.stdout}`);
  assert.match(proc.stdout, /已执行 1 个调度动作：dag\.register_patch/);

  await ctl.tick();
  assert.equal(hub.dispatched.filter(d => d.run.nodeId === IR).length, 1, '缺失可信镜像时不能仅凭登记状态复审');
  assert.match(ctl.snapshot().nodes[IR].waiting.statusReason || '', /镜像/);
  const approved = 'cccc2222cccc2222cccc2222cccc2222cccc2222';
  publisher.inspectPatch = async () => ({ merged: true, headSha: approved, reviewedHeadSha: approved, mergeCommit: mainHead });
  clock.t += INTEGRATION_PATCH_POLL_MS;
  await ctl.tick();
  assert.equal(hub.dispatched.filter(d => d.run.nodeId === IR).length, 2, '替代活跃补丁 #914 按新受审 SHA 合入后立即触发复审');
  const mergedPatchPrs = store.getRun(root.runId).prs.filter(p => p.kind === 'rework-patch');
  assert.deepEqual(mergedPatchPrs.map(p => p.prNumber), [914], '仅活跃合入补丁 #914 挂入 root.prs[]，已 closed 的 #913 不误挂');
});

test('仅有 P3 发现：integration-review 回报 done 直接验收收口，不进入补丁等待', async () => {
  const s = rig();
  await mergeBusinessNodes(s);
  s.receipt(IR, 'dev', 'done', { detail: { head: s.main, p0: 0, p1: 0, p2: 0, p3: 2, tests: '仅 2 项 P3 已记已知后续' } });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes[IR].state, 'accepted');
  assert.equal(s.store.getRun(s.root.runId).status, 'done');
});

test('审阅占位合并取证与阻断护栏：识别 review-claim 合并后释放证据、拦截审阅释放后私自合并，且 done 误带 P0–P2 时拒绝提前验收', async () => {
  const head = 'dddd1111dddd1111dddd1111dddd1111dddd1111';
  // 1. review-claim.mjs merge：先合并（mergedAt），后写 state=released 占位释放评论 → 提取受审 SHA
  const mergedComments = [
    { body: claimMarker({ holder: 'hub-pr-review-1', head, state: 'active' }), createdAt: '2026-12-11T10:00:00.000Z' },
    { body: claimMarker({ holder: 'hub-pr-review-1', head, state: 'released' }), createdAt: '2026-12-11T10:05:02.000Z' },
  ];
  assert.equal(
    extractApprovedShaFromComments(mergedComments, head, { merged: true, mergedAt: '2026-12-11T10:05:00.000Z' }),
    head,
    'review-claim merge 在合并后写入的同 head released 评论应识别为受审合入证据',
  );

  // 2. 审阅发现问题先 release（10:01），之后有人在 10:10 未经复审私自合并 → 不得认作受审合入
  const unreviewedMergeComments = [
    { body: claimMarker({ holder: 'hub-pr-review-2', head, state: 'active' }), createdAt: '2026-12-11T10:00:00.000Z' },
    { body: 'P1: missing validation', createdAt: '2026-12-11T10:00:30.000Z' },
    { body: claimMarker({ holder: 'hub-pr-review-2', head, state: 'released' }), createdAt: '2026-12-11T10:01:00.000Z' },
  ];
  assert.equal(
    extractApprovedShaFromComments(unreviewedMergeComments, head, { merged: true, mergedAt: '2026-12-11T10:01:02.000Z' }),
    null,
    '合并前已释放的占位不得误判为 review-claim 受审合入',
  );

  // 3. integration-review 误报 outcome=done 但 detail 含 p1>0 时，不得误判 accepted，必须转入补丁等待
  const s = rig();
  await mergeBusinessNodes(s);
  s.receipt(IR, 'dev', 'done', {
    detail: { head: s.main, p0: 0, p1: 1, p2: 0, p3: 0, reason: 'P1：节点 a 漏校验' },
  });
  const snap = await s.ctl.tick();
  assert.equal(snap.nodes[IR].state, 'waiting', '带 P0–P2 阻断项的 done 回执必须转入补丁等待，严禁直接 accepted');
  assert.equal(snap.nodes[IR].waiting?.patchWait, true);
  assert.deepEqual(snap.nodes[IR].waiting?.patches, []);
  assert.notEqual(s.store.getRun(s.root.runId).status, 'done');

  // 4. integration-review 报 waiting(anchor=upstream, 无 dueAt) 且漏写 p0..p2 数值字段、理由含“开 PR”时，亦进入补丁等待而非降级 failed
  const s2 = rig();
  await mergeBusinessNodes(s2);
  s2.receipt(IR, 'dev', 'waiting', {
    detail: { anchor: 'upstream', head: s2.main, reason: 'P2：节点 b 字段缺失，需在隔离 worktree 开 PR 修复' },
  });
  const snap2 = await s2.ctl.tick();
  assert.equal(snap2.nodes[IR].state, 'waiting');
  assert.equal(snap2.nodes[IR].waiting?.patchWait, true);
});

test('补丁等待 revive 同步门禁与登记指引（复审 P2 回归）：空补丁与全关闭补丁同步拒绝 dag.revive 返回 ok:false，有活跃合入补丁或 change-approach 正常放行', async () => {
  const patchSha = 'eeee1111eeee1111eeee1111eeee1111eeee1111';
  let remoteMerged = false;
  const s = rig({
    inspectPatch: async patch => ({
      state: remoteMerged ? 'merged' : 'open',
      merged: remoteMerged,
      headSha: patchSha,
      reviewedHeadSha: remoteMerged ? patchSha : patch.reviewedHeadSha,
      mergeCommit: remoteMerged ? s.main : null,
    }),
  });
  await mergeBusinessNodes(s);
  s.receipt(IR, 'dev', 'waiting', {
    detail: { anchor: 'upstream', head: s.main, p0: 0, p1: 0, p2: 1, p3: 0, reason: 'P2：节点 a 返回字段缺默认值' },
  });
  await s.ctl.tick();

  // 1. 模拟调度会话收到单次 waiting 唤醒后直接发 sched.command dag.revive(blocked-resolved)：必须返回 ok:false 并携带完整 dag.register_patch 指引
  const consoleCall = async (_pathname, { body }) => {
    try {
      return reviveNode(s.store, s.store.getRun(s.root.runId), body.nodeId, body.reason, { evidence: body.evidence });
    } catch (error) {
      throw new SchedActionError(error.message, { status: 400, permanent: true });
    }
  };
  const emptyRevive = await runSchedActions({
    root: s.home,
    fetch: consoleCall,
    context: makeSchedContext([{
      action: 'dag.revive',
      runId: s.root.runId,
      nodeId: IR,
      reason: 'blocked-resolved',
      evidence: '尝试按普通等待唤醒',
    }]),
  });
  assert.equal(emptyRevive.results[0].ok, false, 'patches 为空时 dag.revive 必须返回 ok:false，防止调度会话误判恢复导致整链停摆');
  assert.match(emptyRevive.results[0].result.error, /dag\.register_patch/);
  assert.ok(emptyRevive.results[0].result.error.length <= 280, '错误指引须在 sched-action 300 字截断预算内完整可见');

  // 2. 已登记补丁全部被标为 closed / superseded（无活跃补丁）时，blocked-resolved 同样同步报错并写明指引
  s.ctl.registerPatch({
    targetNodeId: 'a',
    prNumber: 920,
    prUrl: `https://github.com/${REPO}/pull/920`,
    state: 'closed',
  });
  assert.throws(
    () => s.ctl.revive(IR, 'blocked-resolved', { evidence: '旧补丁已关，未登记新补丁' }),
    err => err?.name === 'DagRunError' && err.code === 'PATCH_REGISTRATION_REQUIRED' && /活跃.*dag\.register_patch/.test(err.message),
  );
  await s.ctl.tick(); // 登记册变化后下一 tick 即核对并写明状态原因（revive 报错本身不写节点状态）
  assert.match(s.ctl.snapshot().nodes[IR].waiting.statusReason || '', /活跃.*dag\.register_patch/);

  // 3. 登记活跃补丁 #921 且远端已按受审 SHA 合入主干后，未满 5 分钟轮询间隔时手工 dag.revive(blocked-resolved) 立即核验通过并唤醒复审
  s.ctl.registerPatch({
    targetNodeId: 'a',
    prNumber: 921,
    prUrl: `https://github.com/${REPO}/pull/921`,
    headSha: patchSha,
    state: 'open',
  });
  remoteMerged = true;
  s.main = '6666666666666666666666666666666666666666';
  const activeRevive = s.ctl.revive(IR, 'blocked-resolved', { evidence: '修复 PR #921 已受审合入，立即触发核验' });
  assert.equal(activeRevive.nodeId, IR);
  await s.ctl.tick();
  assert.equal(dispatches(s, IR).length, 2, '有活跃补丁且远端受审合入时，手工 revive 立即通过 runTodo 核验并派发复审');
  assert.equal(s.runOf(IR).attemptReason, 'patch-merged');

  // 4. 空 patches 下显式 change-approach 换打法重派仍允许放行
  s.claimAll();
  s.receipt(IR, 'dev', 'waiting', {
    detail: { anchor: 'upstream', head: s.main, p0: 0, p1: 0, p2: 1, p3: 0, reason: 'P2：需换打法重核' },
  });
  await s.ctl.tick();
  assert.deepEqual(s.ctl.snapshot().nodes[IR].waiting.patches, []);
  const approachRevive = s.ctl.revive(IR, 'change-approach', { evidence: '调度侧显式换打法重核' });
  assert.equal(approachRevive.reason, 'change-approach');
  await s.ctl.tick();
  assert.equal(dispatches(s, IR).length, 3, 'change-approach 不受空补丁阻塞');
  assert.equal(s.runOf(IR).attemptReason, 'change-approach');
});


test('登记册与控制器 tick 互不覆盖（第二代复审 P2 回归）：tick 进行中登记的第二张修复 PR 不丢、空转 tick 不重写根 run、两张都合入才复审', async () => {
  const merged = new Set([931]);
  let midTick = null;
  const s = rig({
    inspectPatch: async p => {
      if (midTick) { const fn = midTick; midTick = null; fn(); }
      const sha = `${String(p.prNumber).repeat(14)}`.slice(0, 40);
      return merged.has(p.prNumber)
        ? { state: 'merged', merged: true, headSha: sha, reviewedHeadSha: sha, mergeCommit: null }
        : { state: 'open', merged: false, headSha: sha, reviewedHeadSha: sha, mergeCommit: null };
    },
  });
  await mergeBusinessNodes(s);
  s.receipt(IR, 'dev', 'waiting', { detail: { anchor: 'upstream', head: s.main, p0: 0, p1: 0, p2: 2, p3: 0, reason: 'P2：a、b 各一处' } });
  await s.ctl.tick();
  const patch = (targetNodeId, prNumber) => ({ targetNodeId, prNumber, prUrl: `https://github.com/${REPO}/pull/${prNumber}` });
  s.ctl.registerPatch(patch('a', 931));
  s.main = '4444444444444444444444444444444444444444';
  // 控制器正在核对 #931（tick 已读过根 run）时，调度动作在另一进程登记 #932。
  midTick = () => s.ctl.registerPatch(patch('b', 932));
  await s.ctl.tick();
  assert.equal(dispatches(s, IR).length, 1, '第一张已合入时并发登记第二张，必须继续等待');
  assert.equal(s.store.getRun(s.root.runId).prs.filter(p => p.kind === 'rework-patch').length, 0);
  assert.deepEqual(s.store.getRun(s.root.runId).publish.reworkPatches[IR].map(p => p.prNumber), [931, 932], 'tick 落盘不得覆盖进行中登记的修复 PR');
  assert.deepEqual(s.ctl.snapshot().nodes[IR].waiting.patches.map(p => p.prNumber), [931, 932]);

  // 只合入先登记的一张：后登记的 #932 仍在等，不得复审。
  s.clock.t += INTEGRATION_PATCH_POLL_MS + 1000;
  await s.ctl.tick();
  assert.equal(dispatches(s, IR).length, 1);
  assert.match(s.ctl.snapshot().nodes[IR].waiting.statusReason, /932/);

  // 轮询间隔内的空转 tick 不重写根 run（updatedAt 不动），与主干 persist 口径一致。
  const before = s.store.getRun(s.root.runId).updatedAt;
  await new Promise(resolve => setTimeout(resolve, 5));
  await s.ctl.tick();
  assert.equal(s.store.getRun(s.root.runId).updatedAt, before);

  merged.add(932);
  s.clock.t += INTEGRATION_PATCH_POLL_MS + 1000;
  await s.ctl.tick();
  assert.equal(dispatches(s, IR).length, 2, '全部活跃修复 PR 合入后在原根 run 复审');
  assert.equal(s.runOf(IR).attemptReason, 'patch-merged');
  assert.equal(rootRuns(s).length, 1);
  assert.deepEqual(s.store.getRun(s.root.runId).prs.filter(p => p.kind === 'rework-patch').map(p => p.prNumber), [931, 932]);
});
