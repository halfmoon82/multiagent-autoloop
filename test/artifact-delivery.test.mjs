// 产物落盘保证：产物类节点收口（合并）前必须在主 checkout 核验产物；缺失/校验和不一致不收口并唤醒调度会话。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRunStore, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';
import { createController, declaredArtifacts, checkArtifactDelivery } from '../src/dag-controller.mjs';
import { FakeHub, fakeRt, fakeWip, fakePublisher } from './dag-fakes.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const artNode = () => ({ id: 'apk', depends_on: [], status: 'pending',
  contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/x.mjs', 'apk/app.apk'] } });

function build(node = artNode()) {
  const project = mkdtempSync(path.join(tmpdir(), 'art-proj-'));
  const directory = mkdtempSync(path.join(tmpdir(), 'art-ctl-'));
  const store = createRunStore({ directory });
  const root = store.createRun({ project, planId: 'p1', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: [node] });
  const hub = new FakeHub(); const rt = fakeRt(project); const publisher = fakePublisher();
  const ctl = createController({ store, rootRunId: root.runId, hub, rt, wip: fakeWip(), publisher, now: () => 1_000_000_000_000 });
  const runOf = role => store.listRuns().filter(r => r.nodeId === 'apk' && r.role === role).sort((a, b) => a.generation - b.generation || a.attempt - b.attempt).at(-1);
  const receipt = (role, outcome, over = {}) => {
    const run = runOf(role);
    if (run.hub?.hubRunId) hub.set(run.hub.hubRunId, { status: 'done' });
    return store.advance(run.runId, { advanceId: run.expectedAdvanceId, runId: run.runId, nodeId: 'apk', role, generation: run.generation, attempt: run.attempt, outcome, ...over });
  };
  const claimAll = () => { for (const d of hub.dispatched) if (hub.runs.get(d.id).status === 'queued') hub.set(d.id, { status: 'claimed' }); };
  const put = (rel, bytes) => { const f = path.join(project, rel); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, bytes); };
  // 推到「审阅通过、待合并」前一刻的 tick。
  const toReviewed = async () => {
    await ctl.tick(); claimAll(); receipt('dev', 'done'); await ctl.tick();
    claimAll(); receipt('review', 'accepted'); await ctl.tick();
  };
  return { project, store, hub, publisher, ctl, runOf, receipt, claimAll, put, toReviewed };
}

test('声明提取：contract.artifacts + contract.files 里的产物类文件 + 回执 detail.artifacts；无产物不受影响', () => {
  assert.deepEqual(declaredArtifacts(artNode()), ['apk/app.apk']);
  assert.deepEqual(declaredArtifacts({ contract: { files: ['src/a.mjs'] } }), []);
  assert.deepEqual(declaredArtifacts({ contract: { artifacts: ['out/a.bin'], files: ['x.zip', 'x.zip.sha256'] } }, { artifacts: ['dist/b.dmg'] }).sort(), ['dist/b.dmg', 'out/a.bin', 'x.zip']);
});

test('checkArtifactDelivery：缺失/校验和不一致/越界/读盘异常均不通过；齐全返回路径大小 sha256', () => {
  const s = build();
  s.put('apk/app.apk', 'hello');
  const ok = checkArtifactDelivery(s.project, ['apk/app.apk']);
  assert.equal(ok.ok, true); assert.deepEqual(ok.evidence[0], { path: 'apk/app.apk', size: 5, sha256: sha('hello') });
  assert.equal(checkArtifactDelivery(s.project, ['apk/none.apk']).problems[0].kind, 'missing');
  s.put('apk/app.apk.sha256', `${sha('hello')}  app.apk\n`);
  assert.equal(checkArtifactDelivery(s.project, ['apk/app.apk']).evidence[0].verified, true);
  s.put('apk/app.apk.sha256', `${sha('other')}  app.apk\n`);
  assert.equal(checkArtifactDelivery(s.project, ['apk/app.apk']).problems[0].kind, 'sha256-mismatch');
  assert.equal(checkArtifactDelivery(s.project, ['../etc/passwd']).problems[0].kind, 'path-outside-project');
  assert.equal(checkArtifactDelivery(s.project, ['/etc/passwd']).problems[0].kind, 'path-outside-project');
  const boom = { existsSync: () => true, statSync: () => { throw new Error('EIO'); }, readFileSync: () => '' };
  const failed = checkArtifactDelivery(s.project, ['apk/app.apk'], { fs: boom });
  assert.equal(failed.ok, false); assert.equal(failed.problems[0].kind, 'read-error');
});

test('产物缺失：不合并、节点 blocked 并进入唤醒进度，PR 保留', async () => {
  const s = build();
  await s.toReviewed();
  const snap = s.ctl.snapshot();
  assert.equal(snap.nodes.apk.state, 'blocked'); assert.equal(snap.nodes.apk.blockedReason, 'artifact-missing');
  assert.equal(s.publisher.calls.filter(c => c[0] === 'merge').length, 0, '不收口、不合并');
  assert.match(snap.nodes.apk.artifactIssue.problems[0].path, /app\.apk/);
});

test('产物缺失的那一轮 tick 的 progress 含 blocked 迁移（经既有唤醒通道叫调度会话）', async () => {
  const s = build();
  await s.ctl.tick(); s.claimAll(); s.receipt('dev', 'done'); await s.ctl.tick();
  s.claimAll(); s.receipt('review', 'accepted');
  const snap = await s.ctl.tick();
  assert.ok(snap.progress.some(p => p.nodeId === 'apk' && p.to === 'blocked'));
});

test('校验和不一致：同样不收口', async () => {
  const s = build();
  s.put('apk/app.apk', 'real'); s.put('apk/app.apk.sha256', `${sha('stale')}\n`);
  await s.toReviewed();
  assert.equal(s.ctl.snapshot().nodes.apk.state, 'blocked');
  assert.equal(s.publisher.calls.filter(c => c[0] === 'merge').length, 0);
});

test('产物齐：正常合并收口并记录交付证据', async () => {
  const s = build();
  s.put('apk/app.apk', 'real'); s.put('apk/app.apk.sha256', `${sha('real')}  app.apk\n`);
  await s.toReviewed();
  const snap = s.ctl.snapshot();
  assert.equal(snap.nodes.apk.state, 'accepted');
  assert.equal(s.publisher.calls.filter(c => c[0] === 'merge').length, 1);
  assert.equal(snap.nodes.apk.artifactEvidence[0].sha256, sha('real'));
});

test('无产物声明的节点不受影响，照常合并', async () => {
  const s = build({ id: 'apk', depends_on: [], status: 'pending', contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/x.mjs'] } });
  await s.toReviewed();
  assert.equal(s.ctl.snapshot().nodes.apk.state, 'accepted');
});

test('回执 detail.artifacts 声明的产物同样被核验', async () => {
  const s = build({ id: 'apk', depends_on: [], status: 'pending', contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/x.mjs'] } });
  await s.ctl.tick(); s.claimAll(); s.receipt('dev', 'done', { detail: { artifacts: ['apk/late.apk'] } }); await s.ctl.tick();
  s.claimAll(); s.receipt('review', 'accepted'); await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.apk.state, 'blocked');
});

test('复活后只重做交付：派发 prompt 带上次问题；补齐产物且无新提交时回到审阅并最终合并', async () => {
  const s = build();
  await s.toReviewed();
  assert.equal(s.ctl.snapshot().nodes.apk.state, 'blocked');
  s.ctl.revive('apk', 'blocked-resolved', { evidence: 'redo delivery' });
  await s.ctl.tick();
  const redo = s.hub.last('apk');
  assert.match(redo.prompt, /只重做交付步骤/);
  assert.match(redo.prompt, /产物落盘（强制）/);
  // 重做：产物已落地，但没有新提交可发
  s.put('apk/app.apk', 'real');
  s.publisher.commitPr = async () => { const e = new Error('nothing'); e.code = 'NOTHING_TO_PUBLISH'; throw e; };
  s.claimAll(); s.receipt('dev', 'done'); await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.apk.state, 'review');
  s.claimAll(); s.receipt('review', 'accepted'); await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.apk.state, 'accepted');
});

test('产物节点的首次派发 prompt 强制产物落主 checkout 并写交付证据', async () => {
  const s = build();
  await s.ctl.tick();
  const p = s.hub.last('apk').prompt;
  assert.ok(p.includes(s.project)); assert.match(p, /产物落盘（强制）/); assert.match(p, /sha256/);
});
