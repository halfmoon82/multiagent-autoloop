// publish：commit-pr / verify / merge 在真实 git（本地 bare 远端）+ 假 gh 上的行为。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRunStore, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';
import { createSlotRuntime } from '../src/dag-slots.mjs';
import { createPublisher, PublishError } from '../src/dag-publish.mjs';
import { designContractDigest } from '../src/design-baseline.mjs';
import { ensureMirror } from '../src/dag-mirror.mjs';
import { makeRepo, sh } from './helpers-git.mjs';
import { dagReviewHolder } from '../src/review-claim.mjs';
import { verifyDesign as verifyDesignModule } from '../src/design-verify.mjs';
import { computeEnvContractDigest, computeVerifyCacheKey, verifyCacheFileName, resolveVerifyBudget } from '../src/verify-budget.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const node = (id, files) => ({ id, depends_on: [], contract: { files } });
async function boot({ actions = ALLOWED_ACTIONS, designBaseline = null, designInScope = false, verifyDesign, ui = false, aFiles = null, readToken = async () => 'test-gh-token', approvedVerifiers = null, setupProject = null, testRunner = async () => ({ exitCode: 0, summary: '1 passed' }) } = {}) {
  const { project, remote } = makeRepo();
  if (setupProject) setupProject({ project, remote });
  if (approvedVerifiers) {
    const primaryPath = 'docs/design/demo/verify.mjs'; const fallbackPath = 'docs/design/demo/fallback.mjs';
    for (const [file, source] of [[primaryPath, approvedVerifiers.primary], [fallbackPath, approvedVerifiers.fallback]]) {
      mkdirSync(path.dirname(path.join(project, file)), { recursive: true }); writeFileSync(path.join(project, file), source);
      designBaseline.manifest.artifacts.push({ path: file, sha256: sha256(source) }); designBaseline.readOnlyPaths.push(file);
    }
    designBaseline.manifest.verifierPath = primaryPath; designBaseline.manifest.fallbackVerifierPath = fallbackPath;
    sh(project, 'add', primaryPath, fallbackPath); sh(project, 'commit', '-qm', 'approved verifier pair'); sh(project, 'push', '-q', 'origin', 'main');
  }
  const storeDirectory = mkdtempSync(path.join(tmpdir(), 'dag-pub-'));
  const store = createRunStore({ directory: storeDirectory });
  const mirror = await ensureMirror({ root: storeDirectory, remoteUrl: remote, baseBranch: 'main' });
  const root = store.createRun({
    project, remoteUrl: remote, mirrorPath: mirror.mirrorPath, baseBranch: mirror.baseBranch, baseCommit: mirror.baseCommit,
    planId: 'p', planDigest: 'd', confirmedActionIds: [...actions], confirm: true, nodeId: ROOT_NODE, role: 'dev',
    nodes: [{ ...node('a', aFiles || (designInScope ? ['src/a.mjs', 'docs/design/demo/design-manifest.json'] : ['src/a.mjs'])), contract: { files: aFiles || (designInScope ? ['src/a.mjs', 'docs/design/demo/design-manifest.json'] : ['src/a.mjs']), ...(ui ? { design: { surfaceIds: ['overview'], states: ['normal'], interactions: ['open'] } } : {}) } }, node('b', ['src/b.mjs'])], designBaseline,
  });
  const rt = createSlotRuntime({ project: mirror.mirrorPath, gitDir: mirror.mirrorPath, runId: root.runId });
  await rt.ensureSlots();
  const prepared = await rt.prepare({ slot: 1, nodeId: 'a', branch: 'feat/a', base: 'refs/heads/main' });
  store.updateRun(root.runId, { publish: { nodes: { a: { prepareBase: prepared.baseCommit } } } });
  const gh = { prs: new Map(), merged: [], async createPr(a) { const url = `https://gh/pr/${this.prs.size + 1}`; this.prs.set(url, { head: a.branch, sha: null }); return url; },
    async findPr(a) { return [...this.prs].find(([, p]) => p.head === a.branch)?.[0] ?? null; },
    async prHead(url) { return this.prs.get(url).sha; }, async mergePr(url) { this.merged.push(url); return {}; },
    closed: [], async closePr(url, a) { this.closed.push([url, a.comment]); },
    states: new Map(), async prState(url) { return this.states.get(url) ?? { state: 'OPEN', mergeCommit: null }; } };
  // budgets：runTests 收到的定档上下文（含 budget 对象），供断言 failClosed / reasons 等只进定档不进摘要的字段。
  const tests = []; const budgets = []; const runTests = async (cwd, options) => { tests.push(cwd); budgets.push(options); return testRunner(cwd); };
  const publisherOptions = { store, rootRunId: root.runId, rt, gh, runTests, verifyDesign, baseRef: 'refs/heads/main', readToken };
  const pub = createPublisher(publisherOptions);
  const ctx = { nodeId: 'a', slot: 1, branch: 'feat/a', worktree: rt.slotPath(1), runId: root.runId, base: prepared.baseCommit };
  const write = (rel, c) => { mkdirSync(path.dirname(path.join(ctx.worktree, rel)), { recursive: true }); writeFileSync(path.join(ctx.worktree, rel), c); };
  const evidenceDir = path.join(storeDirectory, 'design-evidence', root.runId, 'a');
  return { project, remote, store, root, rt, gh, pub, ctx, write, tests, budgets, mirror, evidenceDir, publisherOptions };
}

test('commitPr：只提交文件范围内改动，推送分支，创建 PR 并回传 SHA；重复调用幂等', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'export const a = 1;\n');
  const first = await t.pub.commitPr(t.ctx);
  assert.equal(first.commit, sh(t.rt.slotPath(1), 'rev-parse', 'HEAD'));
  assert.equal(sh(t.remote, 'rev-parse', 'feat/a'), first.commit, '已推送到远端分支');
  t.gh.prs.get(first.prUrl).sha = first.commit;
  const again = await t.pub.commitPr(t.ctx);
  assert.deepEqual(again, first); assert.equal(t.gh.prs.size, 1, 'PR 复用');
});



test('commitPr：工作区切到最新 main、相对 main 零提交 → NOTHING_TO_PUBLISH，不建 PR', async () => {
  // 2026-12-09 dagrun-mxfvl2jd：只读复核把工作区切到最新 main 后，HEAD 不等于冻结 base 却与 main 零差异，
  // 控制器把「分支无独立提交」当成可发布，gh pr create 报 No commits between main and branch 并每 tick 重抛。
  const t = await boot();
  writeFileSync(path.join(t.project, 'moved.txt'), 'main moved\n');
  sh(t.project, 'add', 'moved.txt');
  sh(t.project, 'commit', '-qm', 'main moved');
  sh(t.project, 'push', '-q', 'origin', 'main');
  sh(t.rt.slotPath(1), 'fetch', '-q', t.remote, 'main');
  sh(t.rt.slotPath(1), 'reset', '--hard', 'FETCH_HEAD');
  await assert.rejects(t.pub.commitPr(t.ctx), /没有任何提交/);
  assert.equal(t.gh.prs.size, 0, '相对 main 零提交时不应创建 PR');
});

test('commitPr：快照未授权 push-branch/create-pr 时拒绝', async () => {
  const t = await boot({ actions: ['worktree', 'run-tests'] });
  t.write('src/a.mjs', 'x\n');
  await assert.rejects(t.pub.commitPr(t.ctx), /未授权|授权/);
  assert.throws(() => sh(t.remote, 'rev-parse', 'feat/a'));
});

test('verify：在槽位跑离线测试并回传证据；前后槽位状态变化记录', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'x\n'); await t.pub.commitPr(t.ctx);
  const ver = await t.pub.verify({ ...t.ctx, commit: 'whatever' });
  assert.equal(ver.ok, true); assert.equal(t.tests[0], t.ctx.worktree);
  assert.equal(ver.tests.exitCode, 0);
});

test('verify：干净精确 SHA 的成功测试持久缓存，新 publisher 命中，不同 SHA 重跑', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'first\n'); const firstPr = await t.pub.commitPr(t.ctx);
  const first = await t.pub.verify({ ...t.ctx, commit: firstPr.commit });
  const cached = await createPublisher(t.publisherOptions).verify({ ...t.ctx, commit: firstPr.commit });
  assert.equal(t.tests.length, 1, '相同干净 SHA 不得再调用 runTests');
  assert.deepEqual(cached.tests, first.tests);
  assert.equal(cached.slotStateChanged, false);
  t.write('src/a.mjs', 'second\n'); const secondPr = await t.pub.commitPr(t.ctx);
  await t.pub.verify({ ...t.ctx, commit: secondPr.commit });
  assert.equal(t.tests.length, 2, '新 SHA 必须实跑');
  await t.pub.verify({ ...t.ctx, commit: firstPr.commit });
  assert.equal(t.tests.length, 3, 'HEAD 与 commit 不同，即使有旧缓存也必须实跑');
});

test('verify：未暂存、未跟踪、仅 index 变化与文件模式变化均不复用缓存', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'clean\n'); const pr = await t.pub.commitPr(t.ctx);
  const verify = () => t.pub.verify({ ...t.ctx, commit: pr.commit });
  await verify();
  t.write('src/a.mjs', 'dirty\n'); await verify();
  t.write('src/a.mjs', 'clean\n');
  t.write('untracked.txt', 'new\n'); await verify();
  rmSync(path.join(t.ctx.worktree, 'untracked.txt'));
  t.write('src/a.mjs', 'staged\n'); sh(t.ctx.worktree, 'add', 'src/a.mjs');
  t.write('src/a.mjs', 'clean\n'); await verify();
  sh(t.ctx.worktree, 'reset', '-q', 'HEAD', '--', 'src/a.mjs');
  sh(t.ctx.worktree, 'update-index', '--chmod=+x', 'src/a.mjs'); await verify();
  assert.equal(t.tests.length, 5, '任何未提交状态都要实跑');
});

test('verify：失败、测试写脏工作区或测试切换 HEAD 均不产生成功缓存', async (testContext) => {
  for (const mode of ['failure', 'dirty', 'head-change']) {
    await testContext.test(mode, async () => {
      let once = true;
      const t = await boot({ testRunner: async cwd => {
        if (once) {
          once = false;
          if (mode === 'failure') return { exitCode: 1, summary: 'failed' };
          if (mode === 'dirty') writeFileSync(path.join(cwd, 'generated.txt'), 'test output');
          if (mode === 'head-change') sh(cwd, 'checkout', '-q', 'HEAD^');
        }
        return { exitCode: 0, summary: 'passed' };
      } });
      t.write('src/a.mjs', 'clean\n'); const pr = await t.pub.commitPr(t.ctx);
      await t.pub.verify({ ...t.ctx, commit: pr.commit });
      if (mode === 'dirty') rmSync(path.join(t.ctx.worktree, 'generated.txt'));
      if (mode === 'head-change') sh(t.ctx.worktree, 'checkout', '-q', pr.commit);
      await t.pub.verify({ ...t.ctx, commit: pr.commit });
      await t.pub.verify({ ...t.ctx, commit: pr.commit });
      assert.equal(t.tests.length, 2, '无效首次结果必须重跑，之后才可缓存');
    });
  }
});

test('verify：损坏、SHA 错配或非零退出缓存 fail closed 重跑', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'clean\n'); const pr = await t.pub.commitPr(t.ctx);
  const cache = path.join(t.store.directory, 'test-results', t.root.runId, 'a', `${pr.commit}.json`);
  const verify = () => t.pub.verify({ ...t.ctx, commit: pr.commit });
  await verify();
  assert.ok(existsSync(cache), '通过结果应原子写到运行目录');
  const valid = JSON.parse(readFileSync(cache, 'utf8'));
  for (const contents of ['{broken', JSON.stringify({ ...valid, commit: 'b'.repeat(40) }), JSON.stringify({ ...valid, tests: { exitCode: 1 } })]) {
    writeFileSync(cache, contents); await verify();
  }
  assert.equal(t.tests.length, 4);
  await verify(); assert.equal(t.tests.length, 4, '修复缓存后可复用');
});

test('verify：缓存路径结构损坏时仍实跑测试', async (testContext) => {
  for (const mode of ['record-directory', 'parent-file']) {
    await testContext.test(mode, async () => {
      const t = await boot();
      t.write('src/a.mjs', 'clean\n'); const pr = await t.pub.commitPr(t.ctx);
      const verify = () => t.pub.verify({ ...t.ctx, commit: pr.commit });
      await verify();
      const directory = path.join(t.store.directory, 'test-results', t.root.runId, 'a');
      const cache = path.join(directory, `${pr.commit}.json`);
      if (mode === 'record-directory') {
        rmSync(cache); mkdirSync(cache);
      } else {
        rmSync(directory, { recursive: true }); writeFileSync(directory, 'broken cache path');
      }
      assert.equal((await verify()).ok, true);
      assert.equal((await verify()).ok, true);
      assert.equal(t.tests.length, 3, '损坏缓存不能阻止实跑或被复用');
    });
  }
});

test('verify：已有成功缓存后，强制实跑失败必须使旧成功记录失效', async () => {
  let exitCode = 0;
  const t = await boot({ testRunner: async () => ({ exitCode }) });
  t.write('src/a.mjs', 'clean\n'); const pr = await t.pub.commitPr(t.ctx);
  const verify = () => t.pub.verify({ ...t.ctx, commit: pr.commit });
  await verify();
  t.write('untracked.txt', 'dirty\n'); exitCode = 1;
  assert.equal((await verify()).ok, false);
  rmSync(path.join(t.ctx.worktree, 'untracked.txt'));
  exitCode = 0; await verify();
  assert.equal(t.tests.length, 3, '恢复干净后不得复用失败前的旧成功缓存');
});

test('merge：远端 PR head 与已审 SHA 不一致拒绝；一致则合并，快照未授权 squash-merge 拒绝', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'x\n');
  const pr = await t.pub.commitPr(t.ctx);
  t.gh.prs.get(pr.prUrl).sha = 'deadbeef';
  await assert.rejects(t.pub.merge({ ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, ...mergeConclusions(pr.commit) }), /head/);
  assert.equal(t.gh.merged.length, 0);
  t.gh.prs.get(pr.prUrl).sha = pr.commit;
  const out = await t.pub.merge({ ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, ...mergeConclusions(pr.commit) });
  assert.ok(out.mergeCommit); assert.deepEqual(t.gh.merged, [pr.prUrl]);
  const noMerge = await boot({ actions: ['worktree', 'push-branch', 'create-pr'] });
  await assert.rejects(noMerge.pub.merge({ ...noMerge.ctx, prUrl: 'u', commit: 'c' }), /squash-merge|授权/);
});

test('merge 拒绝未登记的 PR（publish 只处理 run.json 登记的 PR）', async () => {
  const t = await boot();
  await assert.rejects(t.pub.merge({ ...t.ctx, prUrl: 'https://gh/pr/999', commit: 'c' }), /未登记/);
});

test('commitPr：同节点换分支发新 PR 时关闭旧 PR 并注明被替代；已 merged/他节点 PR 不动；未授权则保留', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'export const a = 1;\n');
  const first = await t.pub.commitPr(t.ctx);
  t.store.registerPr(t.root.runId, 'b', 'https://gh/pr/other');
  t.write('src/a.mjs', 'export const a = 2;\n');
  const second = await t.pub.commitPr({ ...t.ctx, branch: 'feat/a-att2' });
  assert.notEqual(second.prUrl, first.prUrl);
  assert.deepEqual(t.gh.closed.map(c => c[0]), [first.prUrl]);
  assert.match(t.gh.closed[0][1], new RegExp(second.prUrl.replace(/[/.]/g, '.')));
  const prs = t.store.getRun(t.root.runId).prs;
  assert.equal(prs.find(p => p.prUrl === first.prUrl).state, 'closed');
  assert.equal(prs.find(p => p.prUrl === first.prUrl).supersededBy, second.prUrl);
  assert.equal(prs.find(p => p.prUrl === 'https://gh/pr/other').state, 'open');
  await t.pub.commitPr({ ...t.ctx, branch: 'feat/a-att2' });
  assert.equal(t.gh.closed.length, 1, '重复调用幂等');
});

test('commitPr：旧 PR 已被外部合并时不报错，按真实状态登记 merged（2026-12-14 audit-opt-3 回归）', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'export const a = 1;\n');
  const first = await t.pub.commitPr(t.ctx);
  // 旧 PR 在 DAG 之外被合并（通用 PR 巡检/调度会话手工合并）：登记仍是 open，gh pr close 会报错。
  t.gh.states.set(first.prUrl, { state: 'MERGED', mergeCommit: 'beef' });
  t.write('src/a.mjs', 'export const a = 2;\n');
  const second = await t.pub.commitPr({ ...t.ctx, branch: 'feat/a-att2' });
  assert.notEqual(second.prUrl, first.prUrl);
  assert.equal(t.gh.closed.length, 0, '已合并的旧 PR 不再调 close');
  const prs = t.store.getRun(t.root.runId).prs;
  assert.equal(prs.find(p => p.prUrl === first.prUrl).state, 'merged');
  assert.equal(prs.find(p => p.prUrl === first.prUrl).mergeCommit, 'beef');
});

test('commitPr：快照未授权 close-superseded-pr 时旧 PR 保留', async () => {
  const t = await boot({ actions: ALLOWED_ACTIONS.filter(a => a !== 'close-superseded-pr') });
  t.write('src/a.mjs', 'export const a = 1;\n'); await t.pub.commitPr(t.ctx);
  t.write('src/a.mjs', 'export const a = 2;\n'); await t.pub.commitPr({ ...t.ctx, branch: 'feat/a-att2' });
  assert.equal(t.gh.closed.length, 0);
});

test('merge：fetch 失败即报错，不回退本地 baseRef tip', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'export const a = 1;\n');
  const pr = await t.pub.commitPr(t.ctx); t.gh.prs.get(pr.prUrl).sha = pr.commit;
  const realGit = t.rt.git; t.rt.git = async (cwd, args) => { if (args[0] === 'fetch') throw new Error('network down'); return realGit(cwd, args); };
  await assert.rejects(t.pub.merge({ ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, ...mergeConclusions(pr.commit) }), /network down/);
});

// ---- #67 execution-grants：执行层拒绝未选高风险动作 ----
import { buildGrantRecord as buildGrantRecordForPub, canExecuteAction as canExecForPub } from '../src/dag-run.mjs';

test('requireOptionalGrant：执行层按授权记录拒绝未选高风险动作，即使快照有该目录项', async () => {
  const t = await boot();
  // 标准动作授权记录 default 无 deploy，执行层拒绝
  assert.equal(canExecForPub(t.store.getRun(t.root.runId).authorizationSnapshot, 'deploy').reason, 'HIGH_RISK_NOT_SELECTED');
  assert.throws(() => t.pub.requireOptionalGrant('deploy', '部署'), /未选高风险动作|拒绝/);
  // 选中后执行层放行
  const grant = buildGrantRecordForPub({ project: 'p', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], selectedOptionalActions: ['deploy'], planOptionalActions: ['deploy'] });
  assert.equal(canExecForPub(grant, 'deploy').ok, true);
});

test('commitPr：设计清单、批准记录和参考产物始终只读，即使误加入节点 scope', async () => {
  const designBaseline = { designDigest: 'a'.repeat(64), readOnlyPaths: ['docs/design/demo/design-manifest.json', 'docs/design/demo/reference.png', 'docs/prd/demo/design-approval.json'] };
  const t = await boot({ designBaseline, designInScope: true });
  t.write('src/a.mjs', 'ok\n');
  t.write('docs/design/demo/design-manifest.json', 'changed\n');
  t.write('docs/design/demo/reference.png', 'changed\n');
  t.write('docs/prd/demo/design-approval.json', 'changed\n');
  await assert.rejects(t.pub.commitPr(t.ctx), error => error.code === 'DESIGN_BASELINE_READONLY');
  assert.throws(() => sh(t.remote, 'rev-parse', 'feat/a'));
});

const uiDesign = () => ({
  designDigest: 'a'.repeat(64), manifestPath: 'docs/design/demo/design-manifest.json',
  manifest: { schema: 1, designId: 'demo', artifacts: [{ path: 'docs/design/demo/reference.png', sha256: 'b'.repeat(64) }], surfaces: [{ id: 'overview', route: '/', viewports: ['1440x900'], states: ['normal'], interactions: ['open'], referencePaths: ['docs/design/demo/reference.png'] }] },
  readOnlyPaths: ['docs/design/demo/design-manifest.json', 'docs/design/demo/reference.png'],
});
const evidenceFor = (root, commit, over = {}, evidenceDir = null) => {
  const evidence = {
    commit, designDigest: root.designBaseline.designDigest,
    contractDigest: designContractDigest({ designDigest: root.designBaseline.designDigest, contract: root.nodes[0].contract.design }),
    checks: [{ surfaceId: 'overview', kind: 'interaction', id: 'open', ok: true }],
  };
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true });
    const capture = path.join(evidenceDir, `overview-${commit}.png`);
    writeFileSync(capture, `capture:${commit}`);
    evidence.captures = [{ surfaceId: 'overview', viewport: '1440x900', state: 'normal', path: capture }];
  }
  return { ...evidence, ...over };
};

function mergeConclusions(commit, designConformance) {
  return {
    codeReviewAccepted: true,
    codeReviewEvidence: { source: 'independent-review', runId: 'review-fixture', commit },
    ...(designConformance === undefined ? {} : { designConformance }),
  };
}

test('verify：非 UI 节点完全不调用设计 verifier', async () => {
  let calls = 0;
  const t = await boot({ verifyDesign: async () => { calls++; throw new Error('must not run'); } });
  t.write('src/a.mjs', 'x\n'); await t.pub.commitPr(t.ctx);
  const result = await t.pub.verify({ ...t.ctx, commit: 'sha' });
  assert.equal(result.ok, true); assert.equal(calls, 0);
  assert.equal(result.designEvidence, undefined);
});

test('verify：UI 节点只跑定向 checks，visualDiffs 默认不形成硬失败', async () => {
  const designBaseline = uiDesign(); let received;
  const verifyDesign = async input => {
    received = input;
    return { ok: true, evidence: { ...evidenceFor(input.designBaseline ? { designBaseline, nodes: [{ contract: { design: input.contract } }] } : null, input.commit, {}, input.evidenceDir), visualDiffs: [{ surfaceId: 'overview', ok: false, note: 'review-only' }] } };
  };
  const t = await boot({ designBaseline, ui: true, verifyDesign });
  t.write('src/a.mjs', 'x\n'); const pr = await t.pub.commitPr(t.ctx);
  const result = await t.pub.verify({ ...t.ctx, commit: pr.commit });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(received.contract.surfaceIds[0], 'overview');
  assert.equal(result.designEvidence.visualDiffs[0].ok, false);
});

test('verify：UI 缺 verifier 属设施错误；定向断言失败才返回实现失败', async () => {
  const missing = await boot({ designBaseline: uiDesign(), ui: true });
  missing.write('src/a.mjs', 'x\n'); const missingPr = await missing.pub.commitPr(missing.ctx);
  await assert.rejects(missing.pub.verify({ ...missing.ctx, commit: missingPr.commit }), error => error.code === 'DESIGN_VERIFIER_UNAVAILABLE');
  const failing = await boot({ designBaseline: uiDesign(), ui: true, verifyDesign: async input => ({ ok: false, evidence: evidenceFor({ designBaseline: uiDesign(), nodes: [{ contract: { design: input.contract } }] }, input.commit, { checks: [{ surfaceId: 'overview', kind: 'interaction', id: 'open', ok: true }, { surfaceId: 'overview', kind: 'layout', id: 'normal', ok: false }] }, input.evidenceDir) }) });
  failing.write('src/a.mjs', 'x\n'); const failingPr = await failing.pub.commitPr(failing.ctx);
  const result = await failing.pub.verify({ ...failing.ctx, commit: failingPr.commit });
  assert.equal(result.ok, true, '定向 checks 只记录，节点继续由测试结果决定');
  assert.equal(result.designEvidence.checks.find(check => check.kind === 'layout').ok, false);
  assert.equal(result.designStatus, 'deviation');
  assert.match(result.designEvidenceWarning || '', /未全部通过/);
  const noEvidence = await boot({ designBaseline: uiDesign(), ui: true, verifyDesign: async () => ({ ok: true }) });
  noEvidence.write('src/a.mjs', 'x\n'); const ne = await noEvidence.pub.commitPr(noEvidence.ctx);
  await assert.rejects(
    noEvidence.pub.verify({ ...noEvidence.ctx, commit: ne.commit }),
    error => error.code === 'DESIGN_EVIDENCE_INCOMPLETE' && /缺少设计验证证据|未返回证据/.test(error.message),
  );
});

test('verify：knownDeviations 是有效设计偏差证据，不误判为设施故障', async () => {
  const designBaseline = uiDesign();
  const t = await boot({
    designBaseline, ui: true,
    verifyDesign: async input => ({ ok: true, evidence: evidenceFor({ designBaseline, nodes: [{ contract: { design: input.contract } }] }, input.commit, { knownDeviations: [{ id: 'spacing', status: 'open' }] }, input.evidenceDir) }),
  });
  t.write('src/a.mjs', 'x\n'); const pr = await t.pub.commitPr(t.ctx);
  const result = await t.pub.verify({ ...t.ctx, commit: pr.commit });
  assert.equal(result.ok, true);
  assert.equal(result.designEvidence.knownDeviations.length, 1);
  assert.match(result.designEvidenceWarning || '', /knownDeviations/);
});

test('merge：缺证据或身份错位进入补验，不在 merge 重跑浏览器', async () => {
  let verifyCalls = 0;
  const designBaseline = uiDesign();
  const t = await boot({ designBaseline, ui: true, verifyDesign: async input => { verifyCalls++; return { ok: true, evidence: evidenceFor({ designBaseline, nodes: [{ contract: { design: input.contract } }] }, input.commit, {}, input.evidenceDir) }; } });
  t.write('src/a.mjs', 'x\n'); const pr = await t.pub.commitPr(t.ctx); t.gh.prs.get(pr.prUrl).sha = pr.commit;
  await assert.rejects(t.pub.merge({ ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, ...mergeConclusions(pr.commit) }), error => error.code === 'DESIGN_EVIDENCE_INCOMPLETE');
  const evidence = evidenceFor(t.store.getRun(t.root.runId), pr.commit, {}, t.evidenceDir);
  t.gh.merged.length = 0;
  await assert.rejects(t.pub.merge({ ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, evidence: { ...evidence, designDigest: 'c'.repeat(64) }, ...mergeConclusions(pr.commit, true) }), error => error.code === 'DESIGN_EVIDENCE_INCOMPLETE');
  assert.equal(t.gh.merged.length, 0);
  const merged = await t.pub.merge({ ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, evidence, ...mergeConclusions(pr.commit, true) });
  assert.ok(merged.mergeCommit);
  assert.equal(t.gh.merged.length, 1);
  assert.equal(verifyCalls, 0, 'merge 不得重跑浏览器验证');
});

test('merge：失败 checks 返回正常设计返工信号，不合并', async () => {
  const designBaseline = uiDesign();
  const t = await boot({ designBaseline, ui: true, verifyDesign: async () => { throw new Error('not called'); } });
  t.write('src/a.mjs', 'x\n'); const pr = await t.pub.commitPr(t.ctx); t.gh.prs.get(pr.prUrl).sha = pr.commit;
  const evidence = evidenceFor(t.store.getRun(t.root.runId), pr.commit, { checks: [{ surfaceId: 'overview', kind: 'interaction', id: 'open', ok: true }, { surfaceId: 'overview', kind: 'layout', id: 'normal', ok: false }] }, t.evidenceDir);
  await assert.rejects(t.pub.merge({ ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, evidence, ...mergeConclusions(pr.commit, true) }), error => error.code === 'DESIGN_DEVIATION');
  assert.equal(t.gh.merged.length, 0);
});

test('commitPr：越界文件只汇报、不阻断', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'ok\n'); t.write('src/b.mjs', 'not mine\n');
  const out = await t.pub.commitPr(t.ctx);
  assert.deepEqual(out.outOfScope, ['src/b.mjs']);
  assert.equal(sh(t.remote, 'rev-parse', 'feat/a'), out.commit, '越界也照常推送，由 PR 审阅兜底');
});

test('verify：设计 verifier 造成的槽位变化同样被记录', async () => {
  const designBaseline = uiDesign();
  const verifyDesign = async input => {
    writeFileSync(path.join(input.worktree, 'src', 'a.mjs'), 'verifier mutation\n');
    return { ok: true, evidence: evidenceFor({ designBaseline, nodes: [{ contract: { design: input.contract } }] }, input.commit, {}, input.evidenceDir) };
  };
  const t = await boot({ designBaseline, ui: true, verifyDesign });
  t.write('src/a.mjs', 'x\n'); const pr = await t.pub.commitPr(t.ctx);
  const result = await t.pub.verify({ ...t.ctx, commit: pr.commit });
  assert.equal(result.slotStateChanged, true);
});

test('commitPr：worker 先提交的范围外文件被汇报，但不再阻断推送', async () => {
  const t = await boot();
  t.write('src/b.mjs', 'not mine\n');
  sh(t.ctx.worktree, 'add', 'src/b.mjs'); sh(t.ctx.worktree, 'commit', '-qm', 'worker precommit');
  const out = await t.pub.commitPr(t.ctx);
  assert.deepEqual(out.outOfScope, ['src/b.mjs']);
  assert.equal(sh(t.remote, 'rev-parse', 'feat/a'), out.commit);
});

test('commitPr：worker 先提交的设计只读文件仍拒绝，不推送不建 PR', async () => {
  const t = await boot({ designBaseline: uiDesign(), ui: true });
  t.write('docs/design/demo/reference.png', 'changed\n');
  sh(t.ctx.worktree, 'add', 'docs/design/demo/reference.png'); sh(t.ctx.worktree, 'commit', '-qm', 'worker precommit design');
  await assert.rejects(t.pub.commitPr(t.ctx), error => error.code === 'DESIGN_BASELINE_READONLY');
  assert.throws(() => sh(t.remote, 'rev-parse', 'feat/a'));
});

test('verify：UI verifier 执行前槽位 HEAD 必须等于待验证 commit', async () => {
  const designBaseline = uiDesign();
  const verifyDesign = async input => evidenceFor({ designBaseline, nodes: [{ contract: { design: input.contract } }] }, input.commit);
  const t = await boot({ designBaseline, ui: true, verifyDesign });
  t.write('src/a.mjs', 'x\n'); const pr = await t.pub.commitPr(t.ctx);
  t.write('src/a.mjs', 'post-commit\n'); sh(t.ctx.worktree, 'add', 'src/a.mjs'); sh(t.ctx.worktree, 'commit', '-qm', 'post commit');
  await assert.rejects(t.pub.verify({ ...t.ctx, commit: pr.commit }), error => error.code === 'DESIGN_WORKTREE_HEAD_MISMATCH');
});

test('verify：UI verifier 执行前槽位必须干净', async () => {
  const designBaseline = uiDesign();
  const verifyDesign = async input => evidenceFor({ designBaseline, nodes: [{ contract: { design: input.contract } }] }, input.commit);
  const t = await boot({ designBaseline, ui: true, verifyDesign });
  t.write('src/a.mjs', 'x\n'); const pr = await t.pub.commitPr(t.ctx);
  t.write('src/a.mjs', 'dirty after commit\n');
  await assert.rejects(t.pub.verify({ ...t.ctx, commit: pr.commit }), error => error.code === 'DESIGN_WORKTREE_DIRTY');
});

test('commitPr：worker 移动 origin/main 也按冻结 base 汇报越界文件', async () => {
  const t = await boot();
  const frozenBase = sh(t.project, 'rev-parse', 'main');
  t.write('secret/extra.txt', 'out of scope\n');
  sh(t.ctx.worktree, 'add', 'secret/extra.txt'); sh(t.ctx.worktree, 'commit', '-qm', 'out of scope');
  const moved = sh(t.ctx.worktree, 'rev-parse', 'HEAD');
  sh(t.mirror.mirrorPath, 'update-ref', 'refs/heads/main', moved);
  t.write('src/a.mjs', 'in scope\n');
  sh(t.ctx.worktree, 'add', 'src/a.mjs'); sh(t.ctx.worktree, 'commit', '-qm', 'in scope');
  const out = await t.pub.commitPr({ ...t.ctx, base: frozenBase });
  assert.deepEqual(out.outOfScope, ['secret/extra.txt'], '越界判定仍基于冻结 base');
  assert.equal(sh(t.remote, 'rev-parse', 'feat/a'), out.commit);
});

test('commitPr rejects symbolic base refs such as origin/main', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'x\n');
  await assert.rejects(t.pub.commitPr({ ...t.ctx, base: 'origin/main' }), error => error.code === 'BASE_NOT_COMMIT');
  assert.throws(() => sh(t.remote, 'rev-parse', 'feat/a'));
});

test('commitPr does not execute Git clean filters configured by worker', async () => {
  const t = await boot();
  const marker = path.join(tmpdir(), `commit-filter-${process.pid}.txt`);
  const script = path.join(tmpdir(), `commit-filter-${process.pid}.sh`);
  writeFileSync(script, `#!/bin/sh\nprintf 'filter-ran\\n' > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
  mkdirSync(path.join(t.project, '.git', 'info'), { recursive: true });
  writeFileSync(path.join(t.project, '.git', 'info', 'attributes'), 'src/a.mjs filter=bad\n');
  sh(t.project, 'config', 'filter.bad.clean', script);
  try {
    t.write('src/a.mjs', 'export const a = 1;\n');
    await t.pub.commitPr(t.ctx);
    assert.equal(existsSync(marker), false, 'commitPr 不得执行 clean filter');
  } finally { rmSync(marker, { force: true }); rmSync(script, { force: true }); }
});

test('commitPr requires the base frozen in the server-side root run', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'x\n');
  const other = sh(t.project, 'commit-tree', sh(t.project, 'rev-parse', 'main^{tree}'), '-m', 'other');
  await assert.rejects(t.pub.commitPr({ ...t.ctx, base: other }), error => error.code === 'BASE_MISMATCH');
  assert.throws(() => sh(t.remote, 'rev-parse', 'feat/a'));
});

test('commitPr pushes to the remote URL frozen in the root run, not worker-modified origin', async () => {
  const t = await boot();
  const evil = `${t.remote}-evil`;
  sh(path.dirname(t.remote), 'init', '-q', '--bare', evil);
  sh(t.project, 'remote', 'set-url', 'origin', evil);
  t.write('src/a.mjs', 'export const a = 1;\n');
  const pr = await t.pub.commitPr(t.ctx);
  assert.equal(sh(t.remote, 'rev-parse', 'feat/a'), pr.commit);
  assert.throws(() => sh(evil, 'rev-parse', 'feat/a'));
});

test('commitPr：凭据/CI/发布脚本类敏感路径仍然硬拦', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'ok\n');
  t.write('.github/workflows/ci.yml', 'name: ci\n');
  await assert.rejects(t.pub.commitPr(t.ctx), error => error.code === 'SENSITIVE_PATH');
  assert.throws(() => sh(t.remote, 'rev-parse', 'feat/a'));
});

test('commitPr：worker 合并进来的 main 改动不算节点改动（main 改过 CI 也不误报敏感路径）', async () => {
  const t = await boot();
  // main 在冻结 base 之后自行改了 CI 配置（真实链上每天都会发生）
  mkdirSync(path.join(t.project, '.github/workflows'), { recursive: true });
  writeFileSync(path.join(t.project, '.github/workflows/ci.yml'), 'name: ci\n');
  sh(t.project, 'add', '.github/workflows/ci.yml'); sh(t.project, 'commit', '-qm', 'ci by main'); sh(t.project, 'push', '-q', 'origin', 'main');
  // 节点只改自己范围里的文件，再把 main 合进来
  t.write('src/a.mjs', 'export const a = 1;\n');
  const wt = t.ctx.worktree;
  sh(wt, 'add', 'src/a.mjs'); sh(wt, 'commit', '-qm', 'node change');
  sh(wt, 'fetch', '-q', t.remote, 'main');
  sh(wt, 'merge', '--no-edit', 'FETCH_HEAD');
  const out = await t.pub.commitPr(t.ctx);
  assert.ok(out.commit, '合过 main 的分支照常发布');
  assert.deepEqual((out.outOfScope || []).filter(file => file.startsWith('.github/')), [], 'main 的 CI 改动不记成节点越界');
  // 节点自己动手改受保护路径仍要拦，即便 main 也改过同一目录
  t.write('.github/workflows/node-added.yml', 'name: n\n');
  await assert.rejects(t.pub.commitPr(t.ctx), error => error.code === 'SENSITIVE_PATH');
});

test('commitPr：取不到 main 分叉点时退回冻结 base 并回报 warnings（不采信本地 ref）', async () => {
  const t = await boot();
  const real = t.rt.git.bind(t.rt);
  t.rt.git = async (cwd, args, opts) => { if (args[0] === 'fetch') throw new Error('offline'); return real(cwd, args, opts); };
  t.write('src/a.mjs', 'export const a = 1;\n');
  const out = await t.pub.commitPr(t.ctx);
  assert.ok(out.commit, 'fetch 失败不阻断发布，按冻结 base 比对');
  assert.match((out.warnings || []).join('|'), /退回冻结 base（fetch-failed）/);
});

test('commitPr：凭据类永远拦；.env.example 与显式声明的受保护路径放行', async () => {
  const creds = await boot();
  creds.write('src/a.mjs', 'ok\n'); creds.write('src/i18n/en.key', 'k\n');
  await assert.rejects(creds.pub.commitPr(creds.ctx), error => error.code === 'SENSITIVE_PATH', '范围外的 .key 仍拦');
  const i18n = await boot({ aFiles: ['src/'] });
  i18n.write('src/i18n/en.key', 'k\n');
  assert.ok((await i18n.pub.commitPr(i18n.ctx)).commit, '显式声明目录下的 .key 放行（i18n 等资源文件）');
  const env = await boot();
  env.write('src/a.mjs', 'ok\n'); env.write('.env.example', 'A=1\n');
  const out = await env.pub.commitPr(env.ctx);
  assert.ok(out.commit, '.env.example 是模板，不是凭据');
  const scoped = await boot({ aFiles: ['src/a.mjs', '.github/workflows/dag.yml'] });
  scoped.write('src/a.mjs', 'ok\n'); scoped.write('.github/workflows/dag.yml', 'name: dag\n');
  const scopedOut = await scoped.pub.commitPr(scoped.ctx);
  assert.ok(scopedOut.commit, '显式写进节点范围的受保护路径放行');
});

test('merge：PR 被其他审阅方占位时暂缓合并（可重试错误），本节点 DAG 审阅占位或无占位才合并', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'export const a = 2;\n');
  const pr = await t.pub.commitPr(t.ctx);
  t.gh.prs.get(pr.prUrl).sha = pr.commit;
  t.gh.claimHolder = async () => 'codex-9f94e800';
  await assert.rejects(t.pub.merge({ ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, ...mergeConclusions(pr.commit) }), err => err instanceof PublishError && err.code === 'REVIEW_CLAIMED' && /codex-9f94e800/.test(err.message));
  assert.deepEqual(t.gh.merged, [], '他人占位时不得合并');
  t.gh.claimHolder = async () => dagReviewHolder('a');
  await t.pub.merge({ ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, ...mergeConclusions(pr.commit) });
  assert.deepEqual(t.gh.merged, [pr.prUrl], '本节点 DAG 审阅自己的占位不挡合并');
});

test('merge：占位已释放（无有效占位）时照常合并', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'export const a = 3;\n');
  const pr = await t.pub.commitPr(t.ctx);
  t.gh.prs.get(pr.prUrl).sha = pr.commit;
  t.gh.claimHolder = async () => null;
  await t.pub.merge({ ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, ...mergeConclusions(pr.commit) });
  assert.deepEqual(t.gh.merged, [pr.prUrl]);
});

// ---- push 凭据：临时 askpass 脚本（GIT_ASKPASS）+ token 不落盘不进日志 ----
test('commitPr：push 带 GIT_ASKPASS，调用期间脚本存在且含 token，结束后脚本与临时目录删除', async () => {
  const token = 'ghp_askpasstest123';
  const t = await boot({ readToken: async () => token });
  t.write('src/a.mjs', 'export const a = 1;\n');
  let scriptPath = null, modeDuring = null;
  const realGit = t.rt.git;
  t.rt.git = async (cwd, args, opts) => {
    if (args[0] === 'push') {
      scriptPath = opts?.env?.GIT_ASKPASS;
      assert.ok(scriptPath, 'push 必须带 GIT_ASKPASS');
      assert.equal(existsSync(scriptPath), true, '调用期间脚本存在');
      assert.match(readFileSync(scriptPath, 'utf8'), new RegExp(token), '脚本内容包含 token');
      modeDuring = lstatSync(scriptPath).mode & 0o777;
      assert.equal(lstatSync(path.dirname(scriptPath)).mode & 0o777, 0o700, '临时目录 0700');
      assert.equal(JSON.stringify({ cwd, args, opts }).includes(token), false, 'token 不得出现在 git 调用参数/环境值里');
    }
    return realGit(cwd, args, opts);
  };
  const out = await t.pub.commitPr(t.ctx);
  assert.ok(out.commit);
  assert.equal(modeDuring, 0o700, '脚本 0700');
  assert.equal(existsSync(scriptPath), false, '结束后脚本已删除');
  assert.equal(existsSync(path.dirname(scriptPath)), false, '结束后临时目录已删除');
});

test('commitPr：readToken 失败抛可读 PublishError 且不含 token，不推送不建 PR', async () => {
  const leak = 'ghp_DO_NOT_LEAK_xyz';
  const failing = await boot({ readToken: async () => { throw new Error(`gh auth failed for ${leak}`); } });
  failing.write('src/a.mjs', 'x\n');
  await assert.rejects(failing.pub.commitPr(failing.ctx), error => {
    assert.equal(error.name, 'PublishError');
    assert.equal(error.code, 'PUBLISH_TOKEN_UNAVAILABLE');
    assert.equal(String(error.message).includes(leak), false, '错误信息不得含 token');
    return true;
  });
  assert.throws(() => sh(failing.remote, 'rev-parse', 'feat/a'), '未推送');
  const empty = await boot({ readToken: async () => '' });
  empty.write('src/a.mjs', 'x\n');
  await assert.rejects(empty.pub.commitPr(empty.ctx), error => error.code === 'PUBLISH_TOKEN_UNAVAILABLE');
});

test('fetchHead：把远端分支 tip 取回控制器 mirror 并返回精确 SHA', async () => {
  const b = await boot();
  sh(b.project, 'checkout', '-q', '-b', 'feat/rebased');
  writeFileSync(path.join(b.project, 'new.txt'), 'x\n');
  sh(b.project, 'add', '-A'); sh(b.project, 'commit', '-qm', 'rebased');
  sh(b.project, 'push', '-q', 'origin', 'feat/rebased');
  const head = sh(b.project, 'rev-parse', 'HEAD');
  assert.equal(await b.pub.fetchHead({ nodeId: 'a', branch: 'feat/rebased' }), head);
  assert.equal(sh(b.mirror.mirrorPath, 'rev-parse', 'refs/dag-head/a'), head, '取回到控制器自有 ref');
  await assert.rejects(b.pub.fetchHead({ nodeId: 'a', branch: '--upload-pack=evil' }), /分支名/);
});

test('baseline：把远端 main 推进同步到控制器 mirror（后续节点不落在陈旧基底）', async () => {
  const b = await boot();
  writeFileSync(path.join(b.project, 'after.txt'), 'y\n');
  sh(b.project, 'add', '-A'); sh(b.project, 'commit', '-qm', 'advance main');
  sh(b.project, 'push', '-q', 'origin', 'main');
  const tip = sh(b.project, 'rev-parse', 'HEAD');
  assert.notEqual(sh(b.mirror.mirrorPath, 'rev-parse', 'refs/heads/main'), tip, '前置：mirror 仍是旧 main');
  await b.pub.baseline({ nodeId: 'a', mergeCommit: tip });
  assert.equal(sh(b.mirror.mirrorPath, 'rev-parse', 'refs/heads/main'), tip, 'baseline 后 mirror main 跟上远端');
});


function completeUiEvidence(root, commit, evidenceDir, over = {}) {
  mkdirSync(evidenceDir, { recursive: true });
  const capture = path.join(evidenceDir, `overview-${commit}.png`);
  writeFileSync(capture, `capture:${commit}`);
  return {
    commit, designDigest: root.designBaseline.designDigest,
    contractDigest: designContractDigest({ designDigest: root.designBaseline.designDigest, contract: root.nodes[0].contract.design }),
    checks: [{ surfaceId: 'overview', kind: 'interaction', id: 'open', ok: true }],
    captures: [{ surfaceId: 'overview', viewport: '1440x900', state: 'normal', path: capture }],
    ...over,
  };
}

test('verify：同 SHA 完整证据命中缓存；证据目录丢失重建，不同 SHA 绝不复用', async () => {
  const designBaseline = uiDesign(); let calls = 0; const seenDirectories = [];
  const t = await boot({ designBaseline, ui: true, verifyDesign: async input => {
    calls++; seenDirectories.push(input.evidenceDir);
    return { ok: true, status: 'pass', evidence: completeUiEvidence({ designBaseline, nodes: [{ contract: { design: input.contract } }] }, input.commit, input.evidenceDir) };
  } });
  t.write('src/a.mjs', 'first\n'); const firstPr = await t.pub.commitPr(t.ctx);
  const first = await t.pub.verify({ ...t.ctx, commit: firstPr.commit });
  const cached = await t.pub.verify({ ...t.ctx, commit: firstPr.commit });
  assert.equal(calls, 1, '同 SHA 完整缓存不得再次启动 verifier');
  assert.equal(first.designStatus, 'pass');
  assert.equal(cached.designEvidenceCache, 'hit');
  assert.equal(cached.designEvidence.commit, firstPr.commit);
  writeFileSync(cached.designEvidence.captures[0].path, 'tampered-cache');
  const afterTamper = await t.pub.verify({ ...t.ctx, commit: firstPr.commit });
  assert.equal(calls, 2, 'capture hash 变化的缓存不得复用');
  assert.match(readFileSync(afterTamper.designEvidence.captures[0].path, 'utf8'), new RegExp(firstPr.commit));
  rmSync(t.evidenceDir, { recursive: true, force: true });
  const recovered = await t.pub.verify({ ...t.ctx, commit: firstPr.commit });
  assert.equal(calls, 3, '缓存与 captures 丢失后必须重建');
  assert.equal(recovered.designEvidenceCache, 'rebuilt');
  t.write('src/a.mjs', 'second\n'); const secondPr = await t.pub.commitPr(t.ctx);
  assert.notEqual(secondPr.commit, firstPr.commit);
  const second = await t.pub.verify({ ...t.ctx, commit: secondPr.commit });
  assert.equal(calls, 4, '不同 SHA 不得复用缓存');
  assert.equal(second.designEvidence.commit, secondPr.commit);
  assert.notEqual(seenDirectories[3], seenDirectories[0], '不同 SHA 的 captures 必须隔离');
});

test('verify/merge：部分 captures 或缺文件属于 incomplete，不得验收或合并', async () => {
  const designBaseline = uiDesign();
  const t = await boot({ designBaseline, ui: true, verifyDesign: async input => ({
    ok: true, evidence: completeUiEvidence({ designBaseline, nodes: [{ contract: { design: input.contract } }] }, input.commit, input.evidenceDir, { captures: [] }),
  }) });
  t.write('src/a.mjs', 'partial\n'); const pr = await t.pub.commitPr(t.ctx); t.gh.prs.get(pr.prUrl).sha = pr.commit;
  await assert.rejects(t.pub.verify({ ...t.ctx, commit: pr.commit }), error => {
    assert.equal(error.code, 'DESIGN_EVIDENCE_INCOMPLETE');
    assert.equal(error.status, 'incomplete');
    return true;
  });
  const partial = completeUiEvidence(t.store.getRun(t.root.runId), pr.commit, t.evidenceDir, { captures: [] });
  await assert.rejects(t.pub.merge({ ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, evidence: partial, ...mergeConclusions(pr.commit, true) }), error => error.code === 'DESIGN_EVIDENCE_INCOMPLETE');
  assert.deepEqual(t.gh.merged, []);
});

test('verify：设施异常显式为 infrastructure-error，不转成 worker 实现失败', async () => {
  const designBaseline = uiDesign();
  const t = await boot({ designBaseline, ui: true, verifyDesign: async () => {
    const error = new Error('browser missing'); error.code = 'DESIGN_EVIDENCE_INFRASTRUCTURE'; error.status = 'infrastructure-error'; throw error;
  } });
  t.write('src/a.mjs', 'infra\n'); const pr = await t.pub.commitPr(t.ctx);
  await assert.rejects(t.pub.verify({ ...t.ctx, commit: pr.commit }), error => {
    assert.ok(error instanceof PublishError, 'publisher 必须统一设施错误分类');
    assert.equal(error.code, 'DESIGN_EVIDENCE_INFRASTRUCTURE');
    assert.equal(error.status, 'infrastructure-error');
    assert.equal(error.ok, undefined, '设施异常不得伪装成 tests/deviation 的 ok=false');
    return true;
  });
});


const partialDeviationVerifier = `export async function verify() {
  return { ok: false,
    checks: [{ surfaceId: 'overview', kind: 'interaction', id: 'open', ok: true }, { surfaceId: 'overview', kind: 'layout', id: 'normal', ok: false }],
    knownDeviations: [{ id: 'spacing', status: 'open' }], captures: [] };
}
`;
const greenFallbackVerifier = `import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
export async function capture({ evidenceDir }) {
  mkdirSync(evidenceDir, { recursive: true }); const file = path.join(evidenceDir, 'complete.png'); writeFileSync(file, 'complete');
  return { ok: true,
    checks: [{ surfaceId: 'overview', kind: 'interaction', id: 'open', ok: true }, { surfaceId: 'overview', kind: 'layout', id: 'normal', ok: true }],
    knownDeviations: [], captures: [{ surfaceId: 'overview', viewport: '1440x900', state: 'normal', path: file }] };
}
`;
async function deviationFallbackBoot() {
  const designBaseline = uiDesign();
  const t = await boot({ designBaseline, ui: true, verifyDesign: verifyDesignModule, approvedVerifiers: { primary: partialDeviationVerifier, fallback: greenFallbackVerifier } });
  t.write('src/a.mjs', 'deviation-with-partial-captures\n'); const pr = await t.pub.commitPr(t.ctx); t.gh.prs.get(pr.prUrl).sha = pr.commit;
  return { t, pr };
}

test('rework1 verify/cache：主 ok:false/失败 checks/knownDeviations + 部分 captures 不得被全绿 fallback 覆盖', async () => {
  const { t } = await deviationFallbackBoot();
  const first = await t.pub.verify({ ...t.ctx, commit: t.ctx.commit || sh(t.ctx.worktree, 'rev-parse', 'HEAD') });
  assert.equal(first.designStatus, 'deviation');
  assert.equal(first.designEvidence.verifierOk, false);
  assert.equal(first.designEvidence.checks.some(check => check.ok === false), true, '必须保留主侧失败 checks');
  assert.equal(first.designEvidence.knownDeviations.length, 1, '必须保留主侧 knownDeviations');
  assert.equal(first.designEvidence.coverage.complete, true, 'fallback 可以补全 captures');
  const cached = await t.pub.verify({ ...t.ctx, commit: first.designEvidence.commit });
  assert.equal(cached.designEvidenceCache, 'hit');
  assert.equal(cached.designStatus, 'deviation', 'deviation 缓存也不得变成 pass');
  assert.equal(cached.designEvidence.checks.some(check => check.ok === false), true);
});

test('rework1 merge：fallback 补全 captures 后仍按主偏差拒绝合并', async () => {
  const { t, pr } = await deviationFallbackBoot();
  const verified = await t.pub.verify({ ...t.ctx, commit: pr.commit });
  await assert.rejects(t.pub.merge({ ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, evidence: verified.designEvidence, ...mergeConclusions(pr.commit, true) }), error => {
    assert.equal(error.code, 'DESIGN_DEVIATION'); assert.equal(error.status, 'deviation'); return true;
  });
  assert.deepEqual(t.gh.merged, []);
});

// ---- #257：publisher 输出显式结论，merge 只接受同 SHA 的独立有效结论 ----
test('conformance verify：返回独立 designConformance 与证据身份，knownDeviations 映射批准合同项', async () => {
  const designBaseline = uiDesign();
  const t = await boot({ designBaseline, ui: true, verifyDesign: async input => ({
    ok: true, status: 'pass', evidence: evidenceFor({ designBaseline, nodes: [{ contract: { design: input.contract } }] }, input.commit, {}, input.evidenceDir),
  }) });
  t.write('src/a.mjs', 'pass\n'); const pr = await t.pub.commitPr(t.ctx);
  const passed = await t.pub.verify({ ...t.ctx, commit: pr.commit });
  assert.equal(passed.designConformance, true);
  assert.deepEqual(passed.designEvidenceIdentity, {
    source: 'publisher.verify', commit: pr.commit, designDigest: designBaseline.designDigest,
    contractDigest: designContractDigest({ designDigest: designBaseline.designDigest, contract: t.root.nodes[0].contract.design }), status: 'pass',
  });

  const deviation = await boot({ designBaseline, ui: true, verifyDesign: async input => ({
    ok: true, status: 'deviation', evidence: evidenceFor({ designBaseline, nodes: [{ contract: { design: input.contract } }] }, input.commit, { knownDeviations: [{ id: 'spacing', status: 'open' }] }, input.evidenceDir),
  }) });
  deviation.write('src/a.mjs', 'deviation\n'); const deviationPr = await deviation.pub.commitPr(deviation.ctx);
  const failed = await deviation.pub.verify({ ...deviation.ctx, commit: deviationPr.commit });
  assert.equal(failed.designConformance, false);
  assert.equal(failed.designEvidence.knownDeviations[0].contractItem.surfaceId, 'overview');
});

test('conformance merge：缺失/跨 SHA 代码审阅、缺设计结论都拒绝；同 SHA 两项有效结论才合并', async () => {
  const designBaseline = uiDesign();
  const t = await boot({ designBaseline, ui: true, verifyDesign: async () => { throw new Error('merge 不得重跑设计语义验证'); } });
  t.write('src/a.mjs', 'merge\n'); const pr = await t.pub.commitPr(t.ctx); t.gh.prs.get(pr.prUrl).sha = pr.commit;
  const evidence = evidenceFor(t.store.getRun(t.root.runId), pr.commit, {}, t.evidenceDir);
  const review = { source: 'independent-review', runId: 'review-1', commit: pr.commit };
  const input = { ...t.ctx, prUrl: pr.prUrl, commit: pr.commit, evidence };
  await assert.rejects(t.pub.merge({ ...input, designConformance: true }), error => error.code === 'CODE_REVIEW_REQUIRED');
  await assert.rejects(t.pub.merge({ ...input, codeReviewAccepted: true, codeReviewEvidence: { ...review, commit: 'b'.repeat(40) }, designConformance: true }), error => error.code === 'CODE_REVIEW_REQUIRED');
  await assert.rejects(t.pub.merge({ ...input, codeReviewAccepted: true, codeReviewEvidence: review }), error => error.code === 'DESIGN_CONFORMANCE_REQUIRED');
  assert.deepEqual(t.gh.merged, []);
  const merged = await t.pub.merge({ ...input, codeReviewAccepted: true, codeReviewEvidence: review, designConformance: true });
  assert.ok(merged.mergeCommit);
  assert.deepEqual(t.gh.merged, [pr.prUrl]);
});

// ---- verify-budget 发布器层：commitPr().changedFiles 与精确三元组缓存契约（Spec §2.3）----

test('commitPr：回传排序去重的 changedFiles；新建提交与复用已有提交/PR 均准确', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'export const a = 1;\n');
  const first = await t.pub.commitPr(t.ctx);
  assert.deepEqual(first.changedFiles, ['src/a.mjs'], '新建提交须回传 base..HEAD 真实改动文件');
  // 复用路径：同分支重推、复用已有 PR，changedFiles 必须一致且不破坏幂等。
  const again = await t.pub.commitPr(t.ctx);
  assert.deepEqual(again.changedFiles, ['src/a.mjs']);
  assert.equal(again.commit, first.commit);
  assert.equal(t.gh.prs.size, 1, 'PR 复用');
  // 追加第二个改动文件后 changedFiles 累积且排序去重。
  t.write('src/a.mjs', 'export const a = 2;\n');
  t.write('src/b.mjs', 'export const b = 1;\n');
  const next = await t.pub.commitPr({ ...t.ctx, branch: 'feat/a-att2' });
  assert.deepEqual(next.changedFiles, ['src/a.mjs', 'src/b.mjs'], 'changedFiles 排序去重');
});

test('verify：成功结果附带 verifyTier/command/envContractDigest/changedFiles/cached/durationMs/verifiedAt/verifiedSummary', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'x\n'); const pr = await t.pub.commitPr(t.ctx);
  const ver = await t.pub.verify({ ...t.ctx, commit: pr.commit });
  assert.equal(ver.verifyTier, 'V1', 'src/a.mjs 普通文件归 V1 档');
  assert.equal(typeof ver.command, 'string');
  assert.equal(ver.envContractDigest, computeEnvContractDigest({ repoRoot: t.ctx.worktree }));
  assert.deepEqual(ver.changedFiles, ['src/a.mjs']);
  assert.equal(ver.cached, false, '首次实跑不得标记命中缓存');
  assert.equal(typeof ver.durationMs, 'number');
  assert.equal(typeof ver.verifiedAt, 'string');
  const summary = JSON.parse(ver.verifiedSummary);
  assert.deepEqual(Object.keys(summary).sort(), ['changedFiles', 'command', 'commit', 'envContractDigest', 'verifiedAt', 'verifyTier']);
  assert.equal(summary.commit, pr.commit);
  assert.equal(summary.verifyTier, 'V1');
  assert.deepEqual(summary.changedFiles, ['src/a.mjs']);
});

test('verify：精确 (commit, verifyTier, envContractDigest) 三元组缓存命中，新 publisher 复用', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'first\n'); const pr = await t.pub.commitPr(t.ctx);
  const first = await t.pub.verify({ ...t.ctx, commit: pr.commit });
  assert.equal(first.cached, false);
  const cached = await createPublisher(t.publisherOptions).verify({ ...t.ctx, commit: pr.commit });
  assert.equal(cached.cached, true, '同三元组须命中缓存');
  assert.equal(t.tests.length, 1, '命中缓存不得再调用 runTests');
  assert.deepEqual(cached.tests, first.tests);
});

test('verify：envContractDigest 变化（改 package.json）使同 commit 缓存失效', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'clean\n'); const pr = await t.pub.commitPr(t.ctx);
  await t.pub.verify({ ...t.ctx, commit: pr.commit });
  assert.equal(t.tests.length, 1);
  // 改动 env 契约输入（package.json）后，即使 commit/verifyTier 不变，envContractDigest 变化必须重跑。
  t.write('package.json', JSON.stringify({ name: 'mutated', scripts: {} }, null, 2));
  await t.pub.commitPr({ ...t.ctx, branch: 'feat/a-att2' }); // 产生新 commit 提交 package.json，但用显式 verifyBudget 固定档位
  const mutatedDigest = computeEnvContractDigest({ repoRoot: t.ctx.worktree });
  const result = await t.pub.verify({ ...t.ctx, commit: pr.commit, verifyBudget: { verifyTier: 'V1', command: 'npm test', changedFiles: ['src/a.mjs'], reasons: [], failClosed: false } });
  assert.equal(result.envContractDigest, mutatedDigest, 'env 摘要须反映变更后环境');
  assert.equal(t.tests.length, 2, 'env 变更须强制重跑，不得复用旧缓存');
  assert.equal(result.cached, false);
});

test('verify：严禁跨档复用——同 commit 在 V1/V2 档位下各自独立缓存，互不命中', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'clean\n'); const pr = await t.pub.commitPr(t.ctx);
  const v1Budget = { verifyTier: 'V1', command: 'npm test', changedFiles: ['src/a.mjs'], reasons: [], failClosed: false };
  const v2Budget = { verifyTier: 'V2', command: 'npm test && node test/browser.spec.mjs', changedFiles: ['public/app.mjs'], reasons: ['v2-ui-file:public/app.mjs'], failClosed: false };
  const first = await t.pub.verify({ ...t.ctx, commit: pr.commit, verifyBudget: v1Budget });
  assert.equal(first.verifyTier, 'V1');
  assert.equal(first.cached, false);
  assert.equal(t.tests.length, 1);
  // 同 commit 换 V2 档：必须实跑，不得拿 V1 缓存当 V2 用。
  const second = await t.pub.verify({ ...t.ctx, commit: pr.commit, verifyBudget: v2Budget });
  assert.equal(second.verifyTier, 'V2');
  assert.equal(second.cached, false, 'V2 不得复用 V1 缓存');
  assert.equal(t.tests.length, 2, '跨档必须实跑');
  // 回到 V1：仍可命中它自己的缓存（键不同但三元组全等）。
  const back = await t.pub.verify({ ...t.ctx, commit: pr.commit, verifyBudget: v1Budget });
  assert.equal(back.verifyTier, 'V1');
  assert.equal(back.cached, true, 'V1 自己的缓存可复用');
  assert.equal(t.tests.length, 2, 'V1 复用不增 runTests');
});

test('verify：rmSync-before-run——非命中实跑前清除旧成功缓存，失败不残留可复用记录', async () => {
  let exitCode = 0;
  const t = await boot({ testRunner: async () => ({ exitCode }) });
  t.write('src/a.mjs', 'clean\n'); const pr = await t.pub.commitPr(t.ctx);
  const budget = { verifyTier: 'V1', command: 'npm test', changedFiles: ['src/a.mjs'], reasons: [], failClosed: false };
  await t.pub.verify({ ...t.ctx, commit: pr.commit, verifyBudget: budget });
  assert.equal(t.tests.length, 1);
  // 制造脏工作区并让测试失败：强制实跑前必须 rmSync 清掉旧成功缓存，失败后不得留下可复用记录。
  t.write('untracked.txt', 'dirty\n'); exitCode = 1;
  const failed = await t.pub.verify({ ...t.ctx, commit: pr.commit, verifyBudget: budget });
  assert.equal(failed.ok, false);
  assert.equal(failed.cached, false, '失败不得标记缓存命中');
  rmSync(path.join(t.ctx.worktree, 'untracked.txt'));
  exitCode = 0;
  await t.pub.verify({ ...t.ctx, commit: pr.commit, verifyBudget: budget });
  assert.equal(t.tests.length, 3, '失败后恢复干净不得复用失败前的旧成功缓存，必须实跑');
});

test('verify：脏工作区（未提交改动）不命中缓存，须实跑', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'clean\n'); const pr = await t.pub.commitPr(t.ctx);
  const budget = { verifyTier: 'V1', command: 'npm test', changedFiles: ['src/a.mjs'], reasons: [], failClosed: false };
  await t.pub.verify({ ...t.ctx, commit: pr.commit, verifyBudget: budget });
  assert.equal(t.tests.length, 1);
  // 工作区变脏：不满足干净工作区前提，必须实跑且不落成功缓存。
  t.write('src/a.mjs', 'dirty\n');
  const dirty = await t.pub.verify({ ...t.ctx, commit: pr.commit, verifyBudget: budget });
  assert.equal(dirty.cached, false, '脏工作区不得命中缓存');
  assert.equal(t.tests.length, 2, '脏工作区必须实跑');
});

test('重命名反例：高相似度 git mv 时 diff 必须列出新旧双路径，V3 门禁档不得被重命名检测降级为 V1', async () => {
  // 内容足够长且完全一致：不加 --no-renames 时 git 会识别为 rename，--name-only 只输出新路径 src/web.mjs。
  const body = Array.from({ length: 200 }, (_, i) => `export const fn${i} = () => ${i} * 2;\n`).join('');
  // base 提交必须已含 src/server.mjs，重命名才构成 R100 对，diff 才能隐藏旧路径。
  const t = await boot({ setupProject: ({ project }) => {
    mkdirSync(path.join(project, 'src'), { recursive: true });
    writeFileSync(path.join(project, 'src/server.mjs'), body);
    sh(project, 'add', 'src/server.mjs'); sh(project, 'commit', '-qm', 'add server entry'); sh(project, 'push', '-q', 'origin', 'main');
  } });
  const wt = t.ctx.worktree;
  sh(wt, 'mv', 'src/server.mjs', 'src/web.mjs'); sh(wt, 'commit', '-qm', 'rename server to web');
  const sha = sh(wt, 'rev-parse', 'HEAD');

  // 反例 1（budgetFor :158 committed 路径）：base 有效时取 base..HEAD 差异定档。
  const withBase = await t.pub.verify({ ...t.ctx, commit: sha });
  assert.ok(withBase.changedFiles.includes('src/server.mjs'), '重命名旧路径必须出现在 changedFiles');
  assert.ok(withBase.changedFiles.includes('src/web.mjs'));
  assert.equal(withBase.verifyTier, 'V3', 'src/server.mjs 属 V3 门禁路径，不得被重命名检测隐藏而降档');

  // 反例 2（budgetFor :170 sha^..sha 单提交回读路径）：base 非法时回落提交自身差异，强制实跑避免缓存遮蔽。
  const single = await t.pub.verify({ ...t.ctx, base: '', commit: sha, allowCache: false });
  assert.ok(single.changedFiles.includes('src/server.mjs'), 'sha^..sha 回读也必须列出重命名旧路径');
  assert.equal(single.verifyTier, 'V3');

  // 反例 3（commitPr changedFiles 路径）：回传的 changedFiles 同样必须含新旧双路径。
  const pr = await t.pub.commitPr(t.ctx);
  assert.ok(pr.changedFiles.includes('src/server.mjs'), 'commitPr changedFiles 必须含重命名旧路径');
  assert.ok(pr.changedFiles.includes('src/web.mjs'));
});

test('verify：非 Node 项目已验证摘要保留真实探测 command，且排除浏览器套件显式进摘要', async () => {
  const t = await boot({ testRunner: async () => ({ exitCode: 0, command: 'python3 -m pytest -q' }) });
  t.write('src/a.mjs', 'non-node\n'); const pr = await t.pub.commitPr(t.ctx);
  const nonNodeVer = await t.pub.verify({
    ...t.ctx,
    commit: pr.commit,
    verifyBudget: { verifyTier: 'V1', command: '', projectKind: 'nonNode', changedFiles: ['app.py'], reasons: ['non-node-project:fallback'], failClosed: false },
  });
  assert.equal(nonNodeVer.command, 'python3 -m pytest -q');
  assert.equal(JSON.parse(nonNodeVer.verifiedSummary).command, 'python3 -m pytest -q');

  const excluded = [{ suite: 'test/browser-notebooklm.spec.mjs', reason: 'isolated-temp-home-chrome-keychain' }];
  const uiVer = await t.pub.verify({
    ...t.ctx,
    commit: pr.commit,
    allowCache: false,
    verifyBudget: {
      verifyTier: 'V2',
      command: 'npm run test:base && node test/browser.spec.mjs',
      changedFiles: ['public/views.mjs'],
      reasons: ['v2-ui-file:public/views.mjs', 'browser-suite-excluded:test/browser-notebooklm.spec.mjs:isolated-temp-home-chrome-keychain'],
      excludedBrowserSuites: excluded,
      failClosed: false,
    },
  });
  assert.deepEqual(uiVer.excludedBrowserSuites, excluded);
  assert.deepEqual(JSON.parse(uiVer.verifiedSummary).excludedBrowserSuites, excluded);
});

// ── 变基降级缺陷：控制器审阅后变基会删除 n.actualChangedFiles、把 prepareBase 记成节点 commit，
// 再以 base==commit 且不带 changedFiles 调 verify。若定档仍信任 base，base..HEAD 差成空集，
// 只剩 declaredFiles 定档，越界改的门禁文件（src/server.mjs）被静默降档 V3→V1。
test('verify：变基后 base==commit 且未传 changedFiles，按可信主线 merge-base 重算实际改动仍定 V3', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'export const a = 1;\n');
  t.write('src/server.mjs', 'export const server = 1;\n'); // 越界：V3 门禁路径
  const pr = await t.pub.commitPr(t.ctx);
  assert.ok(pr.changedFiles.includes('src/server.mjs'), '前置：commitPr 已把越界门禁文件算进改动');

  // 主线前进后把分支变基：新 head 仍是同一批改动，但 base==commit 会让 base..HEAD 差成空集。
  writeFileSync(path.join(t.project, 'main-note.md'), 'main moved\n');
  sh(t.project, 'add', 'main-note.md'); sh(t.project, 'commit', '-qm', 'main moved'); sh(t.project, 'push', '-q', 'origin', 'main');
  sh(t.ctx.worktree, 'fetch', '-q', t.remote, 'main');
  sh(t.ctx.worktree, 'rebase', '-q', 'FETCH_HEAD');
  const rebased = sh(t.ctx.worktree, 'rev-parse', 'HEAD');
  assert.notEqual(rebased, pr.commit, '前置：变基已重写 head');
  // 与生产一致：控制器状态即 run 快照，变基重审后冻结 prepareBase 也是节点 commit。
  const nodes = t.store.getRun(t.root.runId).publish.nodes;
  t.store.updateRun(t.root.runId, { publish: { nodes: { ...nodes, a: { ...nodes.a, prepareBase: rebased } } } });

  const ver = await t.pub.verify({ ...t.ctx, commit: rebased, base: rebased, allowCache: false });
  assert.equal(ver.verifyTier, 'V3', '越界门禁改动不得因 base==commit 被降档');
  assert.ok(ver.changedFiles.includes('src/server.mjs'), '复验摘要必须含越界门禁文件');
  assert.ok(ver.changedFiles.includes('src/a.mjs'));
  assert.equal(t.budgets.at(-1).budget.failClosed, false, '可信主线可用时不是 fail-closed');
});

test('verify：可信主线取不到（fetch 失败）时 fail-closed 定 V3，不按声明降档', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'export const a = 1;\n'); const pr = await t.pub.commitPr(t.ctx);
  rmSync(t.remote, { recursive: true, force: true }); // 主线不可达
  const ver = await t.pub.verify({ ...t.ctx, commit: pr.commit, base: pr.commit, allowCache: false });
  assert.equal(ver.verifyTier, 'V3', '取不到可信主线不得按声明降档');
  const budget = t.budgets.at(-1).budget;
  assert.equal(budget.failClosed, true);
  assert.match(budget.reasons.join(' '), /fetch-failed/, 'reason 须说明是主线取不到');
});

test('verify：merge-base 等于 HEAD（无独立提交）时 fail-closed 定 V3，不按声明降档', async () => {
  const t = await boot();
  const head = sh(t.ctx.worktree, 'rev-parse', 'HEAD'); // 工作区停在 main，无独立提交
  const ver = await t.pub.verify({ ...t.ctx, commit: head, base: head, allowCache: false });
  assert.equal(ver.verifyTier, 'V3');
  const budget = t.budgets.at(-1).budget;
  assert.equal(budget.failClosed, true);
  assert.match(budget.reasons.join(' '), /empty-diff/);
});

test('verify：调用方传入的 verifyBudget 缺 changedFiles 时不得直接采信，按可信主线 merge-base 重算定档', async () => {
  const t = await boot();
  t.write('src/a.mjs', 'export const a = 1;\n');
  t.write('src/server.mjs', 'export const server = 1;\n'); // 越界：V3 门禁路径
  const pr = await t.pub.commitPr(t.ctx);
  const ver = await t.pub.verify({
    ...t.ctx, commit: pr.commit, base: pr.commit, allowCache: false,
    verifyBudget: { verifyTier: 'V1', command: 'npm test', reasons: [], failClosed: false },
  });
  assert.equal(ver.verifyTier, 'V3', '空定档依据不得直接采信，须按重算的实际改动定档');
  assert.ok(ver.changedFiles.includes('src/server.mjs'), '重算的已提交差异必须含越界门禁文件');
  assert.equal(t.budgets.at(-1).budget.failClosed, false, '主线可达时按重算定档，不是 fail-closed');
});
