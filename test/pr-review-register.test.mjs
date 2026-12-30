// 手工登记 CLI「登记待审阅 PR」回归（#1504/#1222/#1500，PRD R3/R5）：
// 参数校验与退出码、同 head 有界重审 ID、默认去重语义、PR 终态与 DAG 分支预检、gh/Hub 失败如实报错不伪成功。
// 全部用假 execGh 与假 Hub/dispatcher，不打真实 gh、Hub、磁盘。
import test from 'node:test';
import assert from 'node:assert/strict';
import { isDagBranch, runPrReviewRegister } from '../scripts/pr-review-register.mjs';
import { MAX_SAME_HEAD_REREVIEWS, reviewRequestId } from '../src/pr-review-chain.mjs';

const REPO = 'halfmoon82/multiagent-autoloop'; // 旧名别名：canonicalizeRepo 归一为 halfmoon82/nomoto，事件 ID 应按归一名生成
const CANONICAL_REPO = 'halfmoon82/nomoto';
const PROJECT = '/w/demo-project';
const HEAD_SHA = 'a'.repeat(40);
const SESSION = 'sess-abc123';
const BASE_ARGS = ['--repo', REPO, '--pr', '652', '--session', SESSION];

function makeEnv(over = {}) {
  const prJson = { number: 652, state: 'OPEN', title: 'fix: x', isDraft: false, headRefName: 'feat/x', headRefOid: HEAD_SHA, ...over.pr };
  const posted = [];
  const recorded = [];
  const logs = [];
  const errors = [];
  let ghCalls = 0;
  const deps = {
    execGh: async () => { ghCalls += 1; return { stdout: JSON.stringify(prJson) }; },
    config: { root: '/fake-root', rulesFile: '/fake-rules.json' },
    rules: [{ name: 'PR独立审阅', cwd: PROJECT, when: { types: ['chain.pr.review'] } }],
    repoOf: async () => CANONICAL_REPO,
    postEvent: async event => { posted.push(event); return { event: 9001, duplicate: false }; },
    recordPr: (root, rec) => recorded.push({ root, ...rec }),
    resolveAuthorSession: async ({ session }) => ({ session }),
    normalizePrProject: p => p,
    cwd: PROJECT,
    log: text => logs.push(text),
    error: text => errors.push(text),
  };
  return { deps, posted, recorded, logs, errors, ghCalls: () => ghCalls };
}

const run = (env, extra = []) => runPrReviewRegister([...BASE_ARGS, ...extra], env.deps);

test('正常登记：投递事件、写跟踪表，仓库名按 canonicalizeRepo 归一（旧名别名 → 归一 ID）', async () => {
  const env = makeEnv();
  const { exitCode } = await run(env);
  assert.equal(exitCode, 0);
  assert.equal(env.posted.length, 1);
  const event = env.posted[0];
  assert.equal(event.type, 'chain.pr.review');
  assert.equal(event.subject, 'pr-652');
  assert.equal(event.id, reviewRequestId({ repo: CANONICAL_REPO, pr: 652, head: HEAD_SHA }), 'ID 用归一仓库名，且不带重审后缀');
  assert.ok(!event.id.includes(':r'), '未带 --rereview 的普通登记不生成 :r<轮次> ID');
  assert.equal(JSON.parse(event.detail).headSha, HEAD_SHA);
  assert.equal(env.recorded.length, 1, '登记成功要写巡检跟踪表');
  assert.equal(env.recorded[0].pr, 652);
  assert.equal(env.recorded[0].session, SESSION);
  assert.match(env.logs.join('\n'), /已登记审阅：.*PR #652/);
});

test('未带 --rereview 的重复登记：同 PR 同 head 生成同一事件 ID（Hub 幂等去重），第二次如实报重复', async () => {
  const env = makeEnv();
  const first = await run(env);
  assert.equal(first.exitCode, 0);
  env.deps.postEvent = async event => { env.posted.push(event); return { event: 9002, duplicate: true }; };
  const second = await run(env);
  assert.equal(second.exitCode, 0);
  assert.equal(env.posted.length, 2);
  assert.equal(env.posted[0].id, env.posted[1].id, '重复登记必须保持同 ID，靠中台幂等去重而不是造新事件');
  assert.match(env.logs[1], /中台已有同一条，按重复处理/);
});

test('--rereview 1 / --rereview 3：生成新 :r1/:r3 ID 并携带轮次与原因；--rereview-round 别名等价', async () => {
  const env = makeEnv();
  const { exitCode } = await run(env, ['--rereview', '1', '--reason', 'CI 已修复，要求重审']);
  assert.equal(exitCode, 0);
  const event = env.posted[0];
  assert.ok(event.id.endsWith(':r1'), `重审 ID 应带 :r1 后缀，实际 ${event.id}`);
  assert.equal(event.id, reviewRequestId({ repo: CANONICAL_REPO, pr: 652, head: HEAD_SHA, rereviewRound: 1 }));
  assert.notEqual(event.id, reviewRequestId({ repo: CANONICAL_REPO, pr: 652, head: HEAD_SHA }), '重审 ID 必须不同于普通登记 ID，才不会被去重吞掉');
  const detail = JSON.parse(event.detail);
  assert.equal(detail.rereviewRound, 1);
  assert.equal(detail.rereviewReason, 'CI 已修复，要求重审');
  assert.equal(env.recorded.length, 1, '重审同样写跟踪表（CHANGES 返工要串）');
  assert.match(env.logs[0], /同 head 重审第 1\/3 轮/);

  const env3 = makeEnv();
  const third = await run(env3, ['--rereview-round', '3']);
  assert.equal(third.exitCode, 0);
  assert.ok(env3.posted[0].id.endsWith(':r3'));
  const detail3 = JSON.parse(env3.posted[0].detail);
  assert.equal(detail3.rereviewRound, 3);
  assert.equal(detail3.rereviewReason, undefined, '未给 --reason 时不写该字段');
  assert.match(env3.logs[0], /同 head 重审第 3\/3 轮/);
});

test('--rereview 非法值（0/超限/非数字/小数/缺值）：非零退出，不查 PR、不投 Hub', async () => {
  for (const bad of ['0', String(MAX_SAME_HEAD_REREVIEWS + 1), 'abc', '2.5', '']) {
    const env = makeEnv();
    const argv = bad === '' ? [...BASE_ARGS, '--rereview'] : [...BASE_ARGS, '--rereview', bad];
    const { exitCode } = await runPrReviewRegister(argv, env.deps);
    assert.equal(exitCode, 1, `--rereview ${bad || '<缺值>'} 应以退出码 1 拒绝`);
    assert.equal(env.ghCalls(), 0, '非法轮次在 CLI 层拒绝，不该发起 gh 查询');
    assert.equal(env.posted.length, 0, '非法轮次不向 Hub 投事件');
    assert.match(env.errors.join('\n'), /--rereview 轮次非法/);
  }
});

test('MERGED / CLOSED 终态 PR 拒绝登记：非零退出、不投 Hub（#1222/PRD R5）', async () => {
  for (const state of ['MERGED', 'CLOSED']) {
    const env = makeEnv({ pr: { state } });
    const { exitCode } = await run(env);
    assert.equal(exitCode, 2, `${state} 属不可登记，退出码 2`);
    assert.equal(env.posted.length, 0, '终态 PR 不得再塞进审阅链');
    assert.match(env.errors.join('\n'), new RegExp(`${state}.*终态`));
    assert.equal(env.recorded.length, 0);
  }
});

test('DAG 节点分支 PR 默认拒绝（防重复审阅占位），--allow-dag 显式放行；重审路径同受约束', async () => {
  assert.ok(isDagBranch('feat/dag-dagrun-my9gbhlu-882468d5-review-reliability'));
  assert.ok(isDagBranch('feat/dag-abc-123'), 'feat/dag-<rootRunId>-<nodeId> 短形式也算');
  assert.equal(isDagBranch('feat/normal-branch'), false);
  assert.equal(isDagBranch(null), false);

  const dagBranch = 'feat/dag-dagrun-my9gbhlu-882468d5-review-reliability';
  const env = makeEnv({ pr: { headRefName: dagBranch } });
  const { exitCode } = await run(env);
  assert.equal(exitCode, 2);
  assert.equal(env.posted.length, 0, 'DAG 分支默认不投通用审阅事件');
  assert.match(env.errors.join('\n'), /DAG 专属审阅/);

  const allowed = makeEnv({ pr: { headRefName: dagBranch } });
  const ok = await run(allowed, ['--allow-dag']);
  assert.equal(ok.exitCode, 0);
  assert.equal(allowed.posted.length, 1, '--allow-dag 显式放行后正常投递');

  const rereviewDag = makeEnv({ pr: { headRefName: dagBranch } });
  const rejected = await run(rereviewDag, ['--rereview', '2']);
  assert.equal(rejected.exitCode, 2, '重审路径同样先过 DAG 预检');
  assert.equal(rereviewDag.posted.length, 0);
  const rereviewAllowed = makeEnv({ pr: { headRefName: dagBranch } });
  const passed = await run(rereviewAllowed, ['--rereview', '2', '--allow-dag']);
  assert.equal(passed.exitCode, 0);
  assert.ok(rereviewAllowed.posted[0].id.endsWith(':r2'));
});

test('gh 查询失败：报错可见且非零退出，不伪报成功', async () => {
  const env = makeEnv();
  env.deps.execGh = async () => { throw new Error('gh: HTTP 404: Could not resolve to a Pull Request'); };
  const { exitCode } = await run(env);
  assert.equal(exitCode, 2);
  assert.equal(env.posted.length, 0);
  assert.match(env.errors.join('\n'), /查 PR 失败/);
  assert.equal(env.logs.length, 0, '失败时不得打印「已登记」');
});

test('Hub 投递失败：普通与重审路径都报错可见且非零退出，不伪报成功', async () => {
  const env = makeEnv();
  env.deps.postEvent = async () => { throw new Error('hub connect ECONNREFUSED'); };
  const normal = await run(env);
  assert.equal(normal.exitCode, 1);
  assert.match(env.errors.join('\n'), /投递失败：hub connect ECONNREFUSED/);
  assert.equal(env.logs.length, 0);

  const env2 = makeEnv();
  env2.deps.postEvent = async () => { throw new Error('hub 500'); };
  const rereview = await run(env2, ['--rereview', '1']);
  assert.equal(rereview.exitCode, 1);
  assert.match(env2.errors.join('\n'), /投递失败/);
  assert.equal(env2.logs.length, 0, '投递失败不得打印登记成功');
});

test('既有参数兼容：缺 --session 退出码 1；--round 透传进事件 detail', async () => {
  const env = makeEnv();
  const noSession = await runPrReviewRegister(['--repo', REPO, '--pr', '652'], env.deps);
  assert.equal(noSession.exitCode, 1);
  assert.match(env.errors.join('\n'), /--session/);
  assert.equal(env.ghCalls(), 0);

  const env2 = makeEnv();
  const { exitCode } = await run(env2, ['--round', '2']);
  assert.equal(exitCode, 0);
  assert.equal(JSON.parse(env2.posted[0].detail).round, 2);
});


test('--rereview 复用项目远端与规则路由：远端不匹配/未接入规则拒绝，非 chain 规则按 route.reviewType/subject 投递', async () => {
  const mismatch = makeEnv();
  mismatch.deps.repoOf = async () => 'o/other';
  const rejected = await run(mismatch, ['--rereview', '1']);
  assert.equal(rejected.exitCode, 2, '重审路径必须同样校验项目远端与 --repo 一致');
  assert.equal(mismatch.posted.length, 0);
  assert.match(mismatch.errors.join('\n'), /远端（o\/other）不是/);

  const noRule = makeEnv();
  noRule.deps.rules = [];
  const missing = await run(noRule, ['--rereview', '2']);
  assert.equal(missing.exitCode, 2, '未接入审阅规则的项目不得绕过路由投递重审');
  assert.equal(noRule.posted.length, 0);
  assert.match(noRule.errors.join('\n'), /尚未接入审阅规则/);

  const custom = makeEnv();
  custom.deps.rules = [{ name: '自定义审阅', cwd: PROJECT, when: { source: 'local', types: ['myrpc.pr.review'] } }];
  const ok = await run(custom, ['--rereview', '2', '--reason', 'CI 绿']);
  assert.equal(ok.exitCode, 0);
  assert.equal(custom.posted.length, 1);
  const event = custom.posted[0];
  assert.equal(event.type, 'myrpc.pr.review', '重审必须沿用规则声明的 reviewType，不得硬编码 chain.pr.review');
  assert.equal(event.subject, 'myrpc-pr-652', '重审必须沿用规则声明的 subject 约定');
  assert.ok(event.id.endsWith(':r2'));
  const detail = JSON.parse(event.detail);
  assert.equal(detail.rereviewRound, 2);
  assert.equal(detail.rereviewReason, 'CI 绿');
});
