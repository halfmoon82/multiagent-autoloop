import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TTL_MS, createReviewClaims, parseClaims, claimMarker, hubReviewHolder, parseHubReviewHolder, parseReviewRunHolder, parseLegacyPrReviewHolder } from '../src/review-claim.mjs';

// 占位有效期是操作手感的一部分：3 小时曾让一次挂死的审阅把作者卡了三个半小时，
// 2026-12-15 定为 30 分钟。锁住它，免得顺手改回去没人发现。
test('默认占位有效期是 30 分钟', () => {
  assert.equal(DEFAULT_TTL_MS, 30 * 60_000);
});

// 假 gh：内存里维护 PR 的 head 与评论列表，按调用顺序给评论打服务器时间。
function fakeGh({ head = 'aaa1111', comments = [], clock = { t: Date.parse('2026-11-19T03:00:00Z') } } = {}) {
  const state = { head, comments: [...comments], merged: null, calls: [] };
  const runner = async (cmd, args) => {
    state.calls.push(args);
    if (args[0] === 'pr' && args[1] === 'view') {
      return { stdout: JSON.stringify({ headRefOid: state.head, state: state.merged ? 'MERGED' : 'OPEN', comments: state.comments }) };
    }
    if (args[0] === 'pr' && args[1] === 'comment') {
      clock.t += 1000;
      state.comments.push({ body: args[args.indexOf('--body') + 1], createdAt: new Date(clock.t).toISOString() });
      return { stdout: '' };
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      const match = args[args.indexOf('--match-head-commit') + 1];
      if (match !== state.head) throw new Error('head moved');
      state.merged = { args };
      return { stdout: '' };
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { state, runner, clock };
}
const at = iso => ({ now: () => Date.parse(iso) });

test('无人占位时 claim 成功并记录审阅时的 head', async () => {
  const gh = fakeGh();
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:05Z') });
  const result = await claims.claim({ pr: '116', holder: 'codex-a' });
  assert.equal(result.ok, true);
  assert.equal(result.head, 'aaa1111');
  assert.equal(parseClaims(gh.state.comments, Date.parse('2026-11-19T03:00:05Z')).active.holder, 'codex-a');
});

test('他人占位有效期内 claim 失败，不发评论、不合并', async () => {
  const gh = fakeGh({ comments: [{ body: claimMarker({ holder: 'claude-b', head: 'aaa1111', state: 'active' }), createdAt: '2026-11-19T02:50:00Z' }] });
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:00Z') });
  const result = await claims.claim({ pr: '116', holder: 'codex-a' });
  assert.deepEqual([result.ok, result.reason, result.holder], [false, 'held', 'claude-b']);
  assert.equal(gh.state.comments.length, 1);
});

test('同时抢占：以服务器时间先到者为准，后到者回读后判输', async () => {
  const gh = fakeGh();
  // 两方都先读到“空闲”，再各自发评论：模拟竞态。
  const claimsA = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:10Z') });
  const claimsB = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:10Z') });
  const [a, b] = await Promise.all([claimsA.claim({ pr: '116', holder: 'codex-a' }), claimsB.claim({ pr: '116', holder: 'claude-b' })]);
  const winners = [a, b].filter(r => r.ok);
  assert.equal(winners.length, 1, '只能有一方拿到占位');
  const loser = [a, b].find(r => !r.ok);
  assert.equal(loser.reason, 'held');
});

test('占位超过有效期视为放弃，他人可接手', async () => {
  const gh = fakeGh({ comments: [{ body: claimMarker({ holder: 'claude-b', head: 'aaa1111', state: 'active' }), createdAt: '2026-11-18T20:00:00Z' }] });
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:00Z'), ttlMs: 3 * 3600_000 });
  assert.equal((await claims.claim({ pr: '116', holder: 'codex-a' })).ok, true);
});

test('release 后他人可占位；非持有者的 release 不生效', async () => {
  const gh = fakeGh();
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:30Z') });
  await claims.claim({ pr: '116', holder: 'codex-a' });
  await claims.release({ pr: '116', holder: 'claude-b' });
  assert.equal((await claims.claim({ pr: '116', holder: 'claude-b' })).ok, false, '别人的 release 不能解开 codex-a 的占位');
  await claims.release({ pr: '116', holder: 'codex-a' });
  assert.equal((await claims.claim({ pr: '116', holder: 'claude-b' })).ok, true);
});

test('merge 必须持有占位：未占位拒绝合并', async () => {
  const gh = fakeGh({ comments: [{ body: claimMarker({ holder: 'codex-a', head: 'aaa1111', state: 'active' }), createdAt: '2026-11-19T02:59:00Z' }] });
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:00Z') });
  const result = await claims.merge({ pr: '116', holder: 'claude-b', head: 'aaa1111' });
  assert.deepEqual([result.ok, result.reason, result.holder], [false, 'not-holder', 'codex-a']);
  assert.equal(gh.state.merged, null);
});

test('merge 时 head 已变（审完后又有新提交）拒绝合并', async () => {
  const gh = fakeGh();
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:30Z') });
  await claims.claim({ pr: '116', holder: 'codex-a' });
  gh.state.head = 'bbb2222';
  const result = await claims.merge({ pr: '116', holder: 'codex-a', head: 'aaa1111' });
  assert.deepEqual([result.ok, result.reason], [false, 'head-moved']);
  assert.equal(gh.state.merged, null);
});

test('持有者 merge：按审过的 head squash 合并并释放占位', async () => {
  const gh = fakeGh();
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:30Z') });
  await claims.claim({ pr: '116', holder: 'codex-a' });
  const result = await claims.merge({ pr: '116', holder: 'codex-a', head: 'aaa1111', deleteBranch: true });
  assert.equal(result.ok, true);
  const args = gh.state.merged.args;
  assert.ok(args.includes('--squash') && args.includes('--delete-branch'));
  assert.equal(args[args.indexOf('--match-head-commit') + 1], 'aaa1111');
  assert.equal(parseClaims(gh.state.comments, Date.parse('2026-11-19T03:01:00Z')).active, null);
});

test('同一持有者重复 claim 视为续期，不被自己挡住', async () => {
  const gh = fakeGh();
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:30Z') });
  assert.equal((await claims.claim({ pr: '116', holder: 'codex-a' })).ok, true);
  assert.equal((await claims.claim({ pr: '116', holder: 'codex-a' })).ok, true);
});

test('非法输入：PR 号、持有者、repo 格式不合法直接报错，不调用 gh', async () => {
  const gh = fakeGh();
  const claims = createReviewClaims({ runner: gh.runner });
  await assert.rejects(claims.claim({ pr: '116; rm -rf /', holder: 'a' }));
  await assert.rejects(claims.claim({ pr: '116', holder: 'a b' }));
  await assert.rejects(claims.claim({ pr: '116', holder: 'a', repo: 'not a repo' }));
  assert.equal(gh.state.calls.length, 0);
});

test('伪造的普通评论文字不会被当成占位', () => {
  const comments = [{ body: 'review-claim holder=evil', createdAt: '2026-11-19T02:59:00Z' }];
  assert.equal(parseClaims(comments, Date.parse('2026-11-19T03:00:00Z')).active, null);
});

test('CLI：被他人占位时退出码 3，参数错误退出码 1', async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(path.join(tmpdir(), 'review-claim-'));
  const body = JSON.stringify(claimMarker({ holder: 'claude-b', head: 'aaa1111', state: 'active' }));
  const view = JSON.stringify({ headRefOid: 'aaa1111', state: 'OPEN', comments: [{ body: JSON.parse(body), createdAt: new Date().toISOString() }] });
  writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\n[ "$2" = view ] && cat <<'JSON'\n${view}\nJSON\nexit 0\n`);
  chmodSync(path.join(dir, 'gh'), 0o755);
  const { fileURLToPath } = await import('node:url');
  const script = fileURLToPath(new URL('../scripts/review-claim.mjs', import.meta.url));
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const held = spawnSync(process.execPath, [script, 'claim', '--pr', '116', '--holder', 'codex-a'], { env, encoding: 'utf8' });
  assert.equal(held.status, 3, held.stderr);
  assert.equal(JSON.parse(held.stdout).holder, 'claude-b');
  const bad = spawnSync(process.execPath, [script, 'claim', '--pr', 'x', '--holder', 'codex-a'], { env, encoding: 'utf8' });
  assert.equal(bad.status, 1);
});

test('文档示例的持有者标识都能通过校验，含中文的标识被拒', async () => {
  const gh = fakeGh();
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:30Z') });
  for (const holder of ['codex-9f94e800', 'claude-8932a769', 'hub-pr-review-7712']) {
    assert.equal((await createReviewClaims({ runner: fakeGh().runner, ...at('2026-11-19T03:00:30Z') }).claim({ pr: '1', holder })).ok, true, holder);
  }
  await assert.rejects(claims.claim({ pr: '1', holder: 'hub-PR独立审阅' }));
});

test('旧占位过期后同一持有者再占，不能带着过期前的开始时间插队', () => {
  const t = iso => ({ createdAt: iso });
  const comments = [
    { body: claimMarker({ holder: 'codex-a', head: 'aaa1111', state: 'active' }), ...t('2026-11-19T00:00:00Z') },
    { body: claimMarker({ holder: 'claude-b', head: 'aaa1111', state: 'active' }), ...t('2026-11-19T04:00:01Z') },
    { body: claimMarker({ holder: 'codex-a', head: 'aaa1111', state: 'active' }), ...t('2026-11-19T04:00:02Z') },
  ];
  assert.equal(parseClaims(comments, Date.parse('2026-11-19T04:00:05Z')).active.holder, 'claude-b');
});

test('抢输后仍在排队的记录可由本人 release 清掉', async () => {
  const gh = fakeGh({ comments: [
    { body: claimMarker({ holder: 'claude-b', head: 'aaa1111', state: 'active' }), createdAt: '2026-11-19T02:59:00Z' },
    { body: claimMarker({ holder: 'codex-a', head: 'aaa1111', state: 'active' }), createdAt: '2026-11-19T02:59:30Z' },
  ] });
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:00Z') });
  assert.equal((await claims.release({ pr: '116', holder: 'codex-a' })).ok, true);
  assert.equal(parseClaims(gh.state.comments, Date.parse('2026-11-19T03:00:30Z')).live.some(h => h.holder === 'codex-a'), false);
});

test('合并报错但 PR 已被他人按别的提交合并：不报成功', async () => {
  const gh = fakeGh();
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:30Z') });
  await claims.claim({ pr: '116', holder: 'codex-a' });
  const original = gh.runner;
  const runner = async (cmd, args) => {
    if (args[1] === 'merge') { gh.state.head = 'ccc3333'; gh.state.merged = { args }; throw new Error('already merged'); }
    return original(cmd, args);
  };
  const result = await createReviewClaims({ runner, ...at('2026-11-19T03:00:40Z') }).merge({ pr: '116', holder: 'codex-a', head: 'aaa1111' });
  assert.deepEqual([result.ok, result.reason], [false, 'merged-by-other']);
});

test('合并成功但释放评论失败：仍报合并成功并带 warning', async () => {
  const gh = fakeGh();
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:30Z') });
  await claims.claim({ pr: '116', holder: 'codex-a' });
  const original = gh.runner;
  const runner = async (cmd, args) => {
    if (args[1] === 'comment') throw new Error('network down');
    return original(cmd, args);
  };
  const result = await createReviewClaims({ runner, ...at('2026-11-19T03:00:40Z') }).merge({ pr: '116', holder: 'codex-a', head: 'aaa1111' });
  assert.equal(result.ok, true);
  assert.match(result.warning, /释放占位评论失败/);
});

test('CI 检查未跑完或失败时拒绝合并；全绿或无检查才合并', async () => {
  const cases = [
    [[{ status: 'IN_PROGRESS', conclusion: '' , name: 'test' }], 'checks-pending'],
    [[{ status: 'COMPLETED', conclusion: 'FAILURE', name: 'test' }], 'checks-failed'],
    [[{ state: 'PENDING', context: 'ci/legacy' }], 'checks-pending'],
    [[{ status: 'COMPLETED', conclusion: 'SUCCESS', name: 'test' }, { status: 'COMPLETED', conclusion: 'SKIPPED', name: 'x' }], null],
  ];
  for (const [rollup, reason] of cases) {
    const gh = fakeGh();
    const original = gh.runner;
    const runner = async (cmd, args) => {
      const out = await original(cmd, args);
      if (args[1] === 'view') { const v = JSON.parse(out.stdout); v.statusCheckRollup = rollup; return { stdout: JSON.stringify(v) }; }
      return out;
    };
    const claims = createReviewClaims({ runner, ...at('2026-11-19T03:00:30Z') });
    await claims.claim({ pr: '116', holder: 'codex-a' });
    const result = await claims.merge({ pr: '116', holder: 'codex-a', head: 'aaa1111' });
    if (reason) { assert.deepEqual([result.ok, result.reason], [false, reason]); assert.equal(gh.state.merged, null); }
    else assert.equal(result.ok, true);
  }
});

// ---- merge-cleanup：删分支失败兜底（node merge-cleanup / issue #480）----
// 假 gh：覆盖 claim/merge/comment/view + api DELETE，记录每次调用，可注入删分支失败次数。
function fakeCleanupGh({ branch = 'feat/merge-cleanup', deleteFailures = 0, mergeActuallyMerges = true, headOwner = 'owner', baseOwner = 'owner' } = {}) {
  const state = {
    head: 'aaa1111', merged: false, branch, comments: [], calls: [],
    deleteAttempts: 0, deleteFailures, mergeActuallyMerges,
  };
  state.comments.push({ body: claimMarker({ holder: 'codex-a', head: 'aaa1111', state: 'active' }), createdAt: new Date().toISOString() });
  const runner = async (cmd, args) => {
    state.calls.push([cmd, args]);
    if (args[0] === 'pr' && args[1] === 'view') {
      // gh 2.86.0 的 pr view --json 没有 repository 字段；mock 不得伪造它掩盖真实缺陷。
      const fields = String(args[args.indexOf('--json') + 1] || '').split(',');
      if (fields.includes('repository')) throw new Error('error: Unknown JSON field: repository');
      return { stdout: JSON.stringify({
        headRefOid: state.head, state: state.merged ? 'MERGED' : 'OPEN', comments: state.comments, statusCheckRollup: [],
        headRefName: state.branch,
        headRepositoryOwner: { login: headOwner },
        isCrossRepository: headOwner !== baseOwner,
      }) };
    }
    if (args[0] === 'pr' && args[1] === 'comment') {
      state.comments.push({ body: args[args.indexOf('--body') + 1], createdAt: new Date().toISOString() });
      return { stdout: '' };
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      if (state.mergeActuallyMerges) state.merged = true;
      return { stdout: '' };
    }
    if (args[0] === 'api' && args[1] === '-X' && args[2] === 'DELETE') {
      state.deleteAttempts++;
      if (state.deleteAttempts <= state.deleteFailures) throw new Error('error: could not delete ref (branch is checked out in a worktree)');
      return { stdout: '' };
    }
    throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
  };
  return { state, runner };
}
const cleanupApi = () => import('../scripts/review-claim.mjs');

test('merge-cleanup：删除偶发失败时重试并在成功次数内清掉分支', async () => {
  const { mergeWithCleanup } = await cleanupApi();
  const gh = fakeCleanupGh({ deleteFailures: 2 });
  const result = await mergeWithCleanup({ pr: '116', holder: 'codex-a', head: 'aaa1111', deleteBranch: true, repo: 'owner/repo' }, { runner: gh.runner, delay: 0, attempts: 3 });
  assert.equal(result.ok, true);
  assert.equal(result.cleanup.status, 'deleted');
  assert.equal(result.cleanup.attempts, 3);
  assert.equal(gh.state.deleteAttempts, 3);
  // 删分支由本脚本控制，核心 merge 不再带 --delete-branch，避免双重删除与含糊告警。
  const mergeCall = gh.state.calls.find(([, a]) => a[1] === 'merge')[1];
  assert.equal(mergeCall.includes('--delete-branch'), false);
});

test('merge-cleanup：删除全部重试失败仍 merge 成功，登记在案并带后续处置指引', async () => {
  const { mergeWithCleanup, parseCleanupMarkers } = await cleanupApi();
  const gh = fakeCleanupGh({ deleteFailures: 99 });
  const result = await mergeWithCleanup({ pr: '116', holder: 'codex-a', head: 'aaa1111', deleteBranch: true, repo: 'owner/repo' }, { runner: gh.runner, delay: 0, attempts: 3 });
  assert.equal(result.ok, true, '删分支失败不影响 merge 结果');
  assert.equal(result.cleanup.status, 'pending');
  assert.equal(result.cleanup.registered, true);
  assert.equal(result.cleanup.attempts, 3);
  assert.match(result.cleanup.guide, /删除未成功/);
  assert.match(result.cleanup.guide, /删分支|refs\/heads/);
  const records = parseCleanupMarkers(gh.state.comments);
  assert.equal(records.length, 1, '失败登记为可查询的一条清单记录');
  assert.deepEqual([records[0].pr, records[0].branch, records[0].status], ['116', 'feat/merge-cleanup', 'pending']);
});

test('merge-cleanup：未确认合并时不做删分支（守住禁删远端分支纪律）', async () => {
  const { mergeWithCleanup } = await cleanupApi();
  const gh = fakeCleanupGh({ mergeActuallyMerges: false });
  const result = await mergeWithCleanup({ pr: '116', holder: 'codex-a', head: 'aaa1111', deleteBranch: true, repo: 'owner/repo' }, { runner: gh.runner, delay: 0, attempts: 3 });
  assert.equal(result.ok, true);
  assert.equal(result.cleanup.status, 'skipped');
  assert.equal(gh.state.deleteAttempts, 0, 'PR 未确认 MERGED，绝不删远端分支');
  assert.equal(gh.state.calls.some(([, a]) => a[0] === 'api'), false);
});

test('merge-cleanup：保护分支（main）不删，登记说明跳过', async () => {
  const { mergeWithCleanup } = await cleanupApi();
  const gh = fakeCleanupGh({ branch: 'main' });
  const result = await mergeWithCleanup({ pr: '116', holder: 'codex-a', head: 'aaa1111', deleteBranch: true, repo: 'owner/repo' }, { runner: gh.runner, delay: 0, attempts: 3 });
  assert.equal(result.ok, true);
  assert.equal(result.cleanup.status, 'skipped');
  assert.equal(gh.state.deleteAttempts, 0);
});

test('merge-cleanup：fork 源分支不自动删（只删本仓库已合并 PR 的源分支）', async () => {
  const { mergeWithCleanup } = await cleanupApi();
  const gh = fakeCleanupGh({ headOwner: 'forker', baseOwner: 'owner' });
  const result = await mergeWithCleanup({ pr: '116', holder: 'codex-a', head: 'aaa1111', deleteBranch: true, repo: 'owner/repo' }, { runner: gh.runner, delay: 0, attempts: 3 });
  assert.equal(result.ok, true);
  assert.equal(result.cleanup.status, 'skipped');
  assert.equal(gh.state.deleteAttempts, 0);
});

test('merge-cleanup：分支已被删（404/不存在）视为清理完成', async () => {
  const { mergeWithCleanup } = await cleanupApi();
  const gh = fakeCleanupGh();
  const original = gh.runner;
  const runner = async (cmd, args) => {
    if (args[0] === 'api') throw new Error('error: Reference does not exist');
    return original(cmd, args);
  };
  const result = await mergeWithCleanup({ pr: '116', holder: 'codex-a', head: 'aaa1111', deleteBranch: true, repo: 'owner/repo' }, { runner, delay: 0, attempts: 3 });
  assert.equal(result.ok, true);
  assert.equal(result.cleanup.status, 'deleted');
  assert.equal(result.cleanup.attempts, 1);
});

test('merge-cleanup：清单标记可往返解析，普通评论不会被当成登记记录', () => {
  const cleanupApiSync = cleanupApi();
  return cleanupApiSync.then(({ cleanupMarker, parseCleanupMarkers }) => {
    const rec = { pr: '116', branch: 'feat/x', head: 'aaa1111', repo: 'owner/repo', attempts: 3, errors: ['boom'], at: '2026-12-02T03:00:00Z', status: 'pending' };
    const comments = [
      { body: 'review-claim-cleanup feat/x（普通文字，不算记录）', createdAt: '2026-12-02T03:00:00Z' },
      { body: cleanupMarker(rec), createdAt: '2026-12-02T03:00:01Z' },
    ];
    const parsed = parseCleanupMarkers(comments);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].branch, 'feat/x');
    assert.deepEqual(parsed[0].errors, ['boom']);
  });
});

test('merge-cleanup：清理查询不再请求 gh 2.86.0 不支持的 repository 字段（Unknown JSON field 回归）', async () => {
  const { mergeWithCleanup, parseCleanupMarkers } = await cleanupApi();
  const gh = fakeCleanupGh({ deleteFailures: 0 });
  const result = await mergeWithCleanup({ pr: '116', holder: 'codex-a', head: 'aaa1111', deleteBranch: true, repo: 'owner/repo' }, { runner: gh.runner, delay: 0, attempts: 3 });
  assert.equal(result.ok, true);
  assert.equal(result.cleanup.status, 'deleted');
  assert.equal(gh.state.deleteAttempts, 1);
  const viewArgs = gh.state.calls.map(([, a]) => a).find(a => a[0] === 'pr' && a[1] === 'view' && String(a[a.indexOf('--json') + 1] || '').includes('headRefName'));
  assert.ok(viewArgs, '清理查询应请求 headRefName 等 gh 支持的字段');
  const fields = String(viewArgs[viewArgs.indexOf('--json') + 1]).split(',');
  assert.equal(fields.includes('repository'), false, 'gh pr view --json 不支持 repository 字段');
  assert.ok(fields.includes('state') && fields.includes('headRefName'));
  assert.equal(parseCleanupMarkers(gh.state.comments).length, 0, '删除成功无需登记');
});

test('merge-cleanup：pr view 网络失败同样走登记而非抛错，报告含失败原因', async () => {
  const { mergeWithCleanup } = await cleanupApi();
  const gh = fakeCleanupGh({ deleteFailures: 0 });
  const original = gh.runner;
  const runner = async (cmd, args) => {
    // 核心 merge 的 view 只请求 headRefOid,state,comments,statusCheckRollup；清理查询带 isCrossRepository。
    if (args[0] === 'pr' && args[1] === 'view' && String(args[args.indexOf('--json') + 1] || '').includes('isCrossRepository')) {
      throw new Error('network down');
    }
    return original(cmd, args);
  };
  const result = await mergeWithCleanup({ pr: '116', holder: 'codex-a', head: 'aaa1111', deleteBranch: true, repo: 'owner/repo' }, { runner, delay: 0, attempts: 3 });
  assert.equal(result.ok, true);
  assert.equal(result.cleanup.status, 'pending');
  assert.equal(result.cleanup.registered, true);
  assert.equal(gh.state.deleteAttempts, 0);
  assert.match(result.cleanup.guide, /network down/);
});

test('Hub 审阅持有者标识：生成与解析真实 runId/attempt，拒绝误把单段 PR 号或手工持有者当 runId（#938）', async () => {
  assert.equal(hubReviewHolder(7012, 2), 'hub-pr-review-7012-2');
  assert.deepEqual(parseHubReviewHolder('hub-pr-review-7012-2'), {
    holder: 'hub-pr-review-7012-2',
    runId: '7012',
    attempt: 2,
  });
  assert.deepEqual(parseHubReviewHolder('hub-pr-review-rv1-1'), {
    holder: 'hub-pr-review-rv1-1',
    runId: 'rv1',
    attempt: 1,
  });
  assert.equal(parseHubReviewHolder('hub-pr-review-42'), null, '旧式只拼单段 PR 号的标识不得误解析成 Hub runId');
  assert.equal(parseHubReviewHolder('codex-9f94e800'), null);
  assert.equal(parseHubReviewHolder('hub-dag-review-node'), null);
  assert.equal(parseHubReviewHolder(''), null);

  const gh = fakeGh({
    head: 'def5678',
    comments: [{ body: claimMarker({ holder: 'hub-pr-review-7012-2', head: 'def5678', state: 'active' }), createdAt: '2026-11-19T02:58:00Z' }],
  });
  const claims = createReviewClaims({ runner: gh.runner, ...at('2026-11-19T03:00:00Z') });
  const inspected = await claims.inspect({ pr: '116', repo: 'owner/repo' });
  assert.equal(inspected.state, 'OPEN');
  assert.equal(inspected.head, 'def5678');
  assert.equal(inspected.active?.holder, 'hub-pr-review-7012-2');
  assert.equal(inspected.live.length, 1);

  // 同一 Hub runId 的更高 attempt 重试时可自动接替已死的低 attempt 占位；不同 runId 或低 attempt 仍被拒。
  const lower = await claims.claim({ pr: '116', repo: 'owner/repo', holder: 'hub-pr-review-7012-1' });
  assert.deepEqual(lower, { ok: false, reason: 'held', holder: 'hub-pr-review-7012-2' });
  const otherRun = await claims.claim({ pr: '116', repo: 'owner/repo', holder: 'hub-pr-review-7099-3' });
  assert.deepEqual(otherRun, { ok: false, reason: 'held', holder: 'hub-pr-review-7012-2' });
  const retry = await claims.claim({ pr: '116', repo: 'owner/repo', holder: 'hub-pr-review-7012-3' });
  assert.equal(retry.ok, true, '同 runId 更高 attempt 重试必须自动接替已结束的低 attempt 占位');
  assert.equal((await claims.inspect({ pr: '116', repo: 'owner/repo' })).active?.holder, 'hub-pr-review-7012-3');
});

// #1504/#1222：严格识别 run 型占位（hub-run / raw-run）与旧式单段 PR 号占位（legacy-pr），互不越界。
test('审阅占位解析：parseReviewRunHolder 严格识别 hub-run/raw-run，parseLegacyPrReviewHolder 只认旧式单段 PR 号', () => {
  // hub-run：hub-pr-review-<runId>-<attempt>，runId 与 attempt 都必须是正整数（无前导零）。
  assert.deepEqual(parseReviewRunHolder('hub-pr-review-7012-2'), { kind: 'hub-run', runId: 7012, attempt: 2 });
  assert.deepEqual(parseReviewRunHolder('hub-pr-review-1-1'), { kind: 'hub-run', runId: 1, attempt: 1 });
  // raw-run：run-<runId>-<attempt>（#1504 直接以 run 标识占位的形态）。
  assert.deepEqual(parseReviewRunHolder('run-8899-1'), { kind: 'raw-run', runId: 8899, attempt: 1 });
  // 非法形态一律 null，绝不误判。
  assert.equal(parseReviewRunHolder('hub-pr-review-42'), null, '旧式单段 PR 号不是 run 型占位');
  assert.equal(parseReviewRunHolder('hub-pr-review-rv1-1'), null, 'runId 非正整数不认');
  assert.equal(parseReviewRunHolder('run-abc-1'), null);
  assert.equal(parseReviewRunHolder('run-007-1'), null, 'runId 带前导零不认');
  assert.equal(parseReviewRunHolder('run-1-0'), null, 'attempt 为 0 不认');
  assert.equal(parseReviewRunHolder('run-1'), null);
  assert.equal(parseReviewRunHolder('hub-dag-node'), null);
  assert.equal(parseReviewRunHolder('codex-9f94e800'), null);
  assert.equal(parseReviewRunHolder(''), null);
  assert.equal(parseReviewRunHolder(null), null);
  assert.equal(parseReviewRunHolder(undefined), null);

  // legacy-pr：只认旧式单段 hub-pr-review-<prNumber>（#1222）。
  assert.deepEqual(parseLegacyPrReviewHolder('hub-pr-review-42'), { kind: 'legacy-pr', prNumber: 42 });
  assert.equal(parseLegacyPrReviewHolder('hub-pr-review-7012-2'), null, '两段式是 run 型占位，不是 legacy');
  assert.equal(parseLegacyPrReviewHolder('hub-pr-review-0'), null, 'PR 号必须为正整数');
  assert.equal(parseLegacyPrReviewHolder('hub-pr-review-042'), null);
  assert.equal(parseLegacyPrReviewHolder('run-42-1'), null);
  assert.equal(parseLegacyPrReviewHolder('hub-dag-node'), null);
  assert.equal(parseLegacyPrReviewHolder(''), null);
  assert.equal(parseLegacyPrReviewHolder(null), null);

  // 向后兼容：parseHubReviewHolder 旧行为完全不变（旧式单段仍返回 null）。
  assert.equal(parseHubReviewHolder('hub-pr-review-42'), null);
  assert.deepEqual(parseHubReviewHolder('hub-pr-review-7012-2'), { holder: 'hub-pr-review-7012-2', runId: '7012', attempt: 2 });
});
