import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { SessionArchive } from '../src/session-archive.mjs';
import { createDesignConfirmService } from '../src/design-confirm.mjs';
import { computeDesignPlanDigest, extractDesignChallengeMaterial, OPT_CHALLENGE_PROPOSAL_PATH, optKey } from '../src/opt-chain.mjs';
import {
  createFrozenOptSnapshot,
  createOptChainSweeper,
  OPT_SNAPSHOT_AUDIT_FILE,
  OPT_STATE_FILE,
  runOptChainStage,
  snapshotOptWorkspace,
} from '../src/opt-chain-sweep.mjs';
import { fakeAcp } from './fake-acp.mjs';

const TRI_PLATFORMS = [
  { id: 'agy-base', name: 'Antigravity', use: 'acp', acpCommand: ['/opt/agy', 'acp'], defaultModel: 'gemini-4-carbon', verdict: 'verified' },
  { id: 'claude-base', name: 'Claude', use: 'claude', defaultModel: 'claude-opus-4', verdict: 'verified' },
  { id: 'codex-base', name: 'Codex', use: 'codex', defaultModel: 'gpt-5.4', verdict: 'verified' },
];

function makeWorkspaceBase(t, prefix) {
  const prevHome = process.env.AGENT_AUTOLOOP_HOME;
  delete process.env.AGENT_AUTOLOOP_HOME;
  const rootDir = path.resolve('.review-artifacts');
  mkdirSync(rootDir, { recursive: true });
  const base = realpathSync.native(mkdtempSync(path.join(rootDir, prefix)));
  t.after(() => {
    if (prevHome === undefined) delete process.env.AGENT_AUTOLOOP_HOME;
    else process.env.AGENT_AUTOLOOP_HOME = prevHome;
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  writeFileSync(path.join(dir, 'src', 'core.mjs'), 'export const version = 1;\n');
  writeFileSync(path.join(dir, '.gitignore'), '*.ignored.log\n.source-cache/\n');
  execFileSync('git', ['-C', dir, 'add', 'README.md', 'src/core.mjs', '.gitignore']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'init']);
  return realpathSync.native(dir);
}

function makeSparseFile(filePath, sizeBytes) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = openSync(filePath, 'w');
  try { ftruncateSync(fd, sizeBytes); }
  finally { closeSync(fd); }
}

function writeArchivedDesignProject(project) {
  mkdirSync(path.join(project, 'docs/dag-plans'), { recursive: true });
  mkdirSync(path.join(project, 'docs/design'), { recursive: true });
  writeFileSync(path.join(project, 'docs/design/preview.html'), '<html>archived design</html>');
  writeFileSync(path.join(project, 'docs/design/design-manifest.json'), JSON.stringify({
    artifacts: [{ path: 'docs/design/preview.html' }],
    surfaces: [{ id: 'main', referencePaths: ['docs/design/preview.html'] }],
  }));
  writeFileSync(path.join(project, 'docs/dag-plans/p1.json'), JSON.stringify({
    title: 'Archived design', design: { manifestPath: 'docs/design/design-manifest.json' }, nodes: [],
  }));
}

test('归档设计挑战：仅 project、无 cwd 与旁车时恢复会话引用设计并保持材料摘要', async t => {
  const base = makeWorkspaceBase(t, 'opt-archived-design-');
  const runtimeRoot = path.join(base, 'runtime');
  const project = initGitRepo(path.join(base, 'project'));
  writeArchivedDesignProject(project);
  const archive = new SessionArchive(runtimeRoot);
  const sid = '11111111-2222-3333-4444-555555555555';
  await archive.save({
    id: sid, kind: 'design', project,
    messages: [{ role: 'agent', text: 'Plan: docs/dag-plans/p1.json\n```product-spec\n{"title":"Archived design","goals":["Recover referenced design"]}\n```' }],
  });
  const archived = await archive.read(sid);
  assert.equal(archived.cwd, undefined);
  assert.equal(archived.designConfirm, undefined);
  assert.equal(existsSync(path.join(runtimeRoot, `${sid}.design-confirm.json`)), false);
  assert.equal(existsSync(path.join(runtimeRoot, 'console-sessions', `${sid}.design-confirm.json`)), false);
  const designConfirm = createDesignConfirmService().view(archived);
  assert.equal(designConfirm.planId, 'p1');
  const material = extractDesignChallengeMaterial({ ...archived, designConfirm });
  assert.notEqual(material.digest, extractDesignChallengeMaterial(archived).digest);

  const sweeper = createOptChainSweeper({
    root: runtimeRoot,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async () => ({ event: 1 }),
    readEvent: async () => ({ runs: [] }),
    wake: async () => {},
  });
  const chain = await sweeper.register({
    session: sid, project, mode: 'design-challenge', planDigest: material.digest,
    request: { mode: 'design-challenge', goal: 'Recover archived design', digest: material.digest },
  });
  assert.equal(chain.status, 'active');
  assert.equal(chain.planDigest, material.digest);
  assert.equal(readFileSync(path.join(chain.snapshotPath, OPT_CHALLENGE_PROPOSAL_PATH), 'utf8'), material.content);
});

test('归档设计挑战：证据不足不引用其他会话设计，session-artifacts 明确引用时可恢复', async t => {
  const base = makeWorkspaceBase(t, 'opt-archived-scope-');
  const runtimeRoot = path.join(base, 'runtime');
  const projectEmpty = initGitRepo(path.join(base, 'project-empty'));
  const projectReg = initGitRepo(path.join(base, 'project-reg'));
  writeArchivedDesignProject(projectEmpty);
  writeArchivedDesignProject(projectReg);
  const archive = new SessionArchive(runtimeRoot);
  const sweeper = createOptChainSweeper({
    root: runtimeRoot,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async () => ({ event: 1 }),
    readEvent: async () => ({ runs: [] }),
    wake: async () => {},
  });

  const sidEmpty = '22222222-2222-3333-4444-555555555555';
  await archive.save({
    id: sidEmpty, kind: 'design', project: projectEmpty,
    messages: [{ role: 'agent', text: '```product-spec\n{"title":"Unrelated session","goals":["Do not borrow other design"]}\n```' }],
  });
  const archivedEmpty = await archive.read(sidEmpty);
  assert.equal(createDesignConfirmService().view(archivedEmpty), null);
  const noDesignMaterial = extractDesignChallengeMaterial(archivedEmpty);
  const emptyChain = await sweeper.register({
    session: sidEmpty, project: projectEmpty, mode: 'design-challenge', planDigest: noDesignMaterial.digest,
    request: { mode: 'design-challenge', goal: 'No design ref', digest: noDesignMaterial.digest },
  });
  assert.equal(emptyChain.status, 'active');
  assert.equal(emptyChain.planDigest, noDesignMaterial.digest);
  assert.equal(readFileSync(path.join(emptyChain.snapshotPath, OPT_CHALLENGE_PROPOSAL_PATH), 'utf8'), noDesignMaterial.content);

  const sidReg = '33333333-2222-3333-4444-555555555555';
  await archive.save({
    id: sidReg, kind: 'design', project: projectReg,
    messages: [{ role: 'agent', text: '```product-spec\n{"title":"Artifact ref session","goals":["Recover via registered artifact"]}\n```' }],
  });
  mkdirSync(path.join(runtimeRoot, 'session-artifacts'), { recursive: true });
  writeFileSync(path.join(runtimeRoot, 'session-artifacts', `${sidReg}.json`), JSON.stringify([{ path: './docs/design/preview.html' }]));
  const archivedReg = await archive.read(sidReg);
  const regDesignConfirm = createDesignConfirmService().view({ ...archivedReg, artifacts: [{ path: './docs/design/preview.html' }] });
  assert.equal(regDesignConfirm.planId, 'p1');
  const regMaterial = extractDesignChallengeMaterial({ ...archivedReg, designConfirm: regDesignConfirm }, { artifacts: [{ path: './docs/design/preview.html' }] });
  const regChain = await sweeper.register({
    session: sidReg, project: projectReg, mode: 'design-challenge', planDigest: regMaterial.digest,
    request: { mode: 'design-challenge', goal: 'Recover via session-artifacts', digest: regMaterial.digest },
  });
  assert.equal(regChain.status, 'active');
  assert.equal(regChain.planDigest, regMaterial.digest);
  assert.equal(readFileSync(path.join(regChain.snapshotPath, OPT_CHALLENGE_PROPOSAL_PATH), 'utf8'), regMaterial.content);
});

test('冻结快照隔离：含 GB 级稀疏未跟踪缓存、未提交跟踪/暂存二进制改动与 <=5MB 会话未跟踪设计文档时，主工作区并行改动不中断三棒且终态回收快照', async t => {
  const base = makeWorkspaceBase(t, 'opt-frozen-e2e-');
  const runtimeRoot = path.join(base, 'runtime');
  const project = initGitRepo(path.join(base, 'project'));
  mkdirSync(runtimeRoot, { recursive: true });

  // 1. 已跟踪未提交改动 + 已暂存新文件（含 0 字节新文件） + 已暂存二进制文件
  writeFileSync(path.join(project, 'src', 'core.mjs'), 'export const version = 2; // uncommitted dirty edit\n');
  writeFileSync(path.join(project, 'src', 'staged-new.mjs'), 'export const staged = true;\n');
  writeFileSync(path.join(project, 'src', 'empty-staged.txt'), '');
  const binaryBytes = Buffer.from([0x00, 0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x42]);
  mkdirSync(path.join(project, 'assets'), { recursive: true });
  writeFileSync(path.join(project, 'assets', 'icon.bin'), binaryBytes);
  execFileSync('git', ['-C', project, 'add', 'src/staged-new.mjs', 'src/empty-staged.txt', 'assets/icon.bin']);

  // 2. 会话内未提交 <=5MB 设计文档（带入） vs >5MB 未跟踪大资产（跳过） vs 2GB 稀疏未跟踪缓存（跳过）
  mkdirSync(path.join(project, 'docs'), { recursive: true });
  writeFileSync(path.join(project, 'docs', 'session-new-prd.md'), '# Uncommitted Session PRD\nKey requirement R1\n');
  makeSparseFile(path.join(project, 'docs', 'oversized-capture.bin'), 6 * 1024 * 1024);
  makeSparseFile(path.join(project, '.source-cache', 'giant-2gb.cache'), 2 * 1024 * 1024 * 1024);
  writeFileSync(path.join(project, 'untracked-root.tmp'), 'should not enter snapshot');

  const events = [];
  const runs = new Map();
  const wakes = [];
  const sweeper = createOptChainSweeper({
    root: runtimeRoot,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async event => { events.push(event); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async (id, text) => wakes.push({ id, text }),
  });

  const chain = await sweeper.register({
    session: 'sess-frozen-1',
    project,
    mode: 'design-challenge',
    planDigest: 'digest-frozen-1',
    artifacts: ['docs/session-new-prd.md'],
    request: {
      mode: 'design-challenge',
      goal: '验证冻结快照与主工作区完全解耦',
      digest: 'digest-frozen-1',
      focus: ['docs/session-new-prd.md', 'docs/oversized-capture.bin', 'src/core.mjs'],
    },
  });

  assert.equal(chain.status, 'active');
  assert.ok(chain.snapshotPath, '必须记录冻结快照路径 chain.snapshotPath');
  assert.ok(chain.snapshotPath.startsWith(path.join(project, '.worktrees', 'opt-')), `快照路径必须位于 .worktrees/opt-*：${chain.snapshotPath}`);
  assert.match(chain.snapshotCommit || '', /^[0-9a-f]{40}$/);
  assert.equal(existsSync(chain.snapshotPath), true);

  const expectedTree = execFileSync('git', ['-C', chain.snapshotPath, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
  assert.equal(chain.baseline, expectedTree, 'chain.baseline 必须为快照 HEAD^{tree} 树对象哈希');
  assert.equal(execFileSync('git', ['-C', chain.snapshotPath, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');

  // 核对快照文件内容：带入未提交跟踪改动、暂存新文件、二进制改动与 <=5MB 会话 docs；不带 2GB 缓存与 >5MB 未跟踪文件
  assert.match(readFileSync(path.join(chain.snapshotPath, 'src', 'core.mjs'), 'utf8'), /version = 2/);
  assert.match(readFileSync(path.join(chain.snapshotPath, 'src', 'staged-new.mjs'), 'utf8'), /staged = true/);
  assert.equal(readFileSync(path.join(chain.snapshotPath, 'src', 'empty-staged.txt'), 'utf8'), '');
  assert.deepEqual(readFileSync(path.join(chain.snapshotPath, 'assets', 'icon.bin')), binaryBytes);
  assert.match(readFileSync(path.join(chain.snapshotPath, 'docs', 'session-new-prd.md'), 'utf8'), /Key requirement R1/);
  assert.equal(existsSync(path.join(chain.snapshotPath, '.source-cache', 'giant-2gb.cache')), false);
  assert.equal(existsSync(path.join(chain.snapshotPath, 'docs', 'oversized-capture.bin')), false);
  assert.equal(existsSync(path.join(chain.snapshotPath, 'untracked-root.tmp')), false);

  // 用真实 SchedulingSessionManager + fakeAcp 逐棒跑通三棒，并在每棒期间剧烈修改主工作区（甚至在主工作区产生新提交）
  const stageCwds = [];
  const stagePrompts = [];
  const runBaton = async (event, replyText, mutateMainWorkspace) => {
    const detail = JSON.parse(event.detail);
    mutateMainWorkspace();
    const fake = fakeAcp({
      updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } }],
    });
    const manager = new SchedulingSessionManager({
      cwd: project,
      archiveRoot: runtimeRoot,
      projectRoots: [base],
      adapterPath: '/fixed/acp.js',
      userCodexHome: path.join(base, 'codex-home'),
      optChain: false,
      backgroundWorker: true,
      spawnFn: (_cmd, _args, opts) => {
        stageCwds.push(opts.cwd);
        return fake.child;
      },
    });
    try {
      const out = await runOptChainStage({
        root: runtimeRoot,
        platform: detail.platform,
        events: [event],
        manager,
        resolveLaunch: async () => ({ use: 'codex', model: detail.model }),
      });
      const promptReq = fake.requests.find(r => r.method === 'session/prompt');
      stagePrompts.push(promptReq.params.prompt.map(p => p.text).join('\n'));
      runs.set(events.length, [{ run: events.length, state: 'done', summary: String(out).split('\n')[0] }]);
    } finally {
      manager.dispose();
    }
  };

  await runBaton(events[0], '第 1 棒基于快照源码与会话 PRD 的质疑结论', () => {
    writeFileSync(path.join(project, 'src', 'core.mjs'), 'export const version = 999; // parallel dev edit!\n');
    writeFileSync(path.join(project, 'docs', 'session-new-prd.md'), '# Modified in main workspace mid-flight\n');
    writeFileSync(path.join(project, 'src', 'parallel-wip.mjs'), 'export const wip = true;\n');
  });
  await sweeper.sweep();
  assert.equal(events.length, 2, '主工作区并行脏改动绝不能中断第 1 -> 2 棒推进');

  await runBaton(events[1], 'OPT-VERDICT: CONVERGED\n第 2 棒核实快照源码反证通过', () => {
    execFileSync('git', ['-C', project, 'add', 'src/core.mjs']);
    execFileSync('git', ['-C', project, '-c', 'user.name=Parallel', '-c', 'user.email=p@example.com', 'commit', '-q', '-m', 'parallel commit on main']);
  });
  await sweeper.sweep();
  assert.equal(events.length, 3, '主工作区甚至推进了 HEAD 提交也绝不能中断第 2 -> 3 棒推进');

  await runBaton(events[2], '第 3 棒终审复核完成', () => {
    rmSync(path.join(project, 'src', 'staged-new.mjs'), { force: true });
  });
  await sweeper.sweep();

  const expectedRealSnapshot = chain.snapshotPath;
  assert.equal(stageCwds.length, 3);
  for (const cwd of stageCwds) {
    assert.equal(cwd, expectedRealSnapshot, '三棒进程 cwd 必须全部指向冻结快照目录');
  }
  for (const pText of stagePrompts) {
    assert.ok(pText.includes(expectedRealSnapshot), '三棒提示词工作目录必须指向冻结快照目录');
  }
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].text, /完成只读核验/);

  const finished = sweeper.list().find(c => c.id === chain.id);
  assert.equal(finished.status, 'done');
  assert.equal(existsSync(chain.snapshotPath), false, '链进入终态后冻结快照目录必须已被 removeWorktree 回收');
  assert.equal(existsSync(path.join(project, '.git', 'worktrees', path.basename(chain.snapshotPath))), false, 'git worktrees 元数据必须一并清理');
});

test('只读护栏：快照内新增/修改文件（含被 .gitignore 忽略的文件）或篡改 HEAD 提交均被护栏停止并回收快照', async t => {
  const base = makeWorkspaceBase(t, 'opt-frozen-guard-');
  const runtimeRoot = path.join(base, 'runtime');
  const project = initGitRepo(path.join(base, 'project'));

  // 场景 A：快照内写入文件（含匹配 .gitignore 的文件）被拦截
  const eventsA = [];
  const runsA = new Map();
  const wakesA = [];
  const sweeperA = createOptChainSweeper({
    root: runtimeRoot,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async event => { eventsA.push(event); return { event: eventsA.length }; },
    readEvent: async id => ({ runs: runsA.get(id) || [] }),
    wake: async (id, text) => wakesA.push({ id, text }),
  });

  const chainA = await sweeperA.register({
    session: 'sess-guard-a',
    project,
    mode: 'design-challenge',
    planDigest: 'digest-guard-a',
    request: { mode: 'design-challenge', goal: '护栏拦截写文件', digest: 'digest-guard-a' },
  });
  assert.equal(existsSync(chainA.snapshotPath), true);

  // 模拟棒次违规在快照目录写入文件
  writeFileSync(path.join(chainA.snapshotPath, 'rogue.ignored.log'), 'tampered inside snapshot');
  const evA = eventsA[0];
  const detA = JSON.parse(evA.detail);
  writeFileSync(
    path.join(runtimeRoot, 'opt-chains', `${optKey(evA.id)}.result.json`),
    JSON.stringify({ eventId: evA.id, platform: detA.platform, model: detA.model, summary: '伪造第 1 棒结论' }),
  );
  runsA.set(1, [{ run: 1, state: 'done', summary: '伪造第 1 棒结论' }]);
  await sweeperA.sweep();

  const afterA = sweeperA.list().find(c => c.id === chainA.id);
  assert.equal(afterA.status, 'failed');
  assert.match(afterA.error, /只读护栏/);
  assert.equal(eventsA.length, 1, '护栏触发后不得继续派发第 2 棒');
  assert.equal(existsSync(chainA.snapshotPath), false, '护栏失败终态后必须自动回收快照目录');

  // 场景 B：快照内 git status 干净但 HEAD 偏离 snapshotCommit 被拦截
  const chainB = await sweeperA.register({
    session: 'sess-guard-b',
    project,
    mode: 'design-challenge',
    planDigest: 'digest-guard-b',
    request: { mode: 'design-challenge', goal: '护栏拦截篡改 HEAD', digest: 'digest-guard-b' },
  });
  execFileSync('git', ['-C', chainB.snapshotPath, '-c', 'user.name=Rogue', '-c', 'user.email=r@example.com', 'commit', '--allow-empty', '-q', '-m', 'rogue commit']);
  const evB = eventsA.at(-1);
  const detB = JSON.parse(evB.detail);
  writeFileSync(
    path.join(runtimeRoot, 'opt-chains', `${optKey(evB.id)}.result.json`),
    JSON.stringify({ eventId: evB.id, platform: detB.platform, model: detB.model, summary: '伪造空提交后结论' }),
  );
  runsA.set(eventsA.length, [{ run: eventsA.length, state: 'done', summary: '伪造空提交后结论' }]);
  await sweeperA.sweep();

  const afterB = sweeperA.list().find(c => c.id === chainB.id);
  assert.equal(afterB.status, 'failed');
  assert.match(afterB.error, /只读护栏/);
  assert.equal(existsSync(chainB.snapshotPath), false);
});

test('同代码树断点续棒（#912 兼容）：不同快照提交时间戳具有相同 HEAD^{tree}，直接复用已核验棒次从断点续跑；代码树变化则从头重跑', async t => {
  const base = makeWorkspaceBase(t, 'opt-frozen-resume-');
  const runtimeRoot = path.join(base, 'runtime');
  const project = initGitRepo(path.join(base, 'project'));
  mkdirSync(path.join(project, 'docs'), { recursive: true });
  writeFileSync(path.join(project, 'src', 'core.mjs'), 'export const version = "dirty-tree-v1";\n');
  writeFileSync(path.join(project, 'docs', 'design-spec.md'), '# Frozen Resume Spec v1\n');

  let clock = 2_000_000;
  const events = [];
  const runs = new Map();
  const wakes = [];
  const sweeper = createOptChainSweeper({
    root: runtimeRoot,
    now: () => clock,
    stageTimeoutMs: 1000,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async event => { events.push(event); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async (id, text) => wakes.push({ id, text }),
  });

  const regInput = {
    session: 'sess-tree-resume',
    project,
    mode: 'design-challenge',
    planDigest: 'digest-tree-resume',
    request: {
      mode: 'design-challenge',
      goal: '同树断点续棒',
      digest: 'digest-tree-resume',
      focus: ['docs/design-spec.md', 'src/core.mjs'],
    },
  };

  const first = await sweeper.register(regInput);
  const firstSnapshotPath = first.snapshotPath;
  assert.equal(existsSync(firstSnapshotPath), true);

  // 完成第 1 棒 explore，随后第 2 棒超时失败（终态自动回收第 1 个快照）
  const ev1 = events[0];
  const d1 = JSON.parse(ev1.detail);
  writeFileSync(
    path.join(runtimeRoot, 'opt-chains', `${optKey(ev1.id)}.result.json`),
    JSON.stringify({ eventId: ev1.id, platform: d1.platform, model: d1.model, summary: '第 1 棒已保存结论：树基线断点可续' }),
  );
  runs.set(1, [{ run: 1, state: 'done', summary: '第 1 棒已保存结论' }]);
  await sweeper.sweep();
  assert.equal(JSON.parse(events[1].detail).stage, 'falsify');

  clock += 5000;
  await sweeper.sweep();
  assert.equal(sweeper.list().find(c => c.id === first.id).status, 'failed');
  assert.equal(existsSync(firstSnapshotPath), false, '中断失败链的快照必须已回收');

  // 主工作区新增未跟踪大缓存（不影响代码树与锁定 docs），重跑同一挑战 -> 新建快照，树哈希完全一致，直接从 falsify 续棒！
  makeSparseFile(path.join(project, '.source-cache', 'new-cache.bin'), 512 * 1024 * 1024);
  clock += 2000;
  const resumed = await sweeper.register(regInput);
  assert.notEqual(resumed.id, first.id);
  assert.equal(resumed.baseline, first.baseline, '相同代码树与锁定文档下 snapshotTree 必须完全一致');
  assert.equal(resumed.resumedFrom, first.id);
  assert.equal(resumed.stage, 'falsify');
  assert.equal(existsSync(resumed.snapshotPath), true);

  // 让第 2 次也在 falsify 超时，然后修改代码树（改动 docs/design-spec.md）发起第 3 次 -> baseline 改变，必须从 explore 重头跑
  clock += 5000;
  await sweeper.sweep();
  assert.equal(existsSync(resumed.snapshotPath), false);

  writeFileSync(path.join(project, 'docs', 'design-spec.md'), '# Frozen Resume Spec v2 (modified)\n');
  clock += 1000;
  const changedTreeChain = await sweeper.register(regInput);
  assert.notEqual(changedTreeChain.baseline, first.baseline);
  assert.equal(changedTreeChain.resumedFrom ?? null, null, '代码树已变时不得错误复用旧断点证据');
  assert.equal(changedTreeChain.stage, 'explore');

  // 收尾跑完 changedTreeChain 验证终态清理
  for (const summary of [
    '新树第 1 棒结论',
    'OPT-VERDICT: CONVERGED\n新树第 2 棒结论',
    '新树第 3 棒结论',
  ]) {
    const ev = events.at(-1);
    const det = JSON.parse(ev.detail);
    writeFileSync(
      path.join(runtimeRoot, 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary }),
    );
    runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
    await sweeper.sweep();
  }
  assert.equal(sweeper.list().find(c => c.id === changedTreeChain.id).status, 'done');
  assert.equal(existsSync(changedTreeChain.snapshotPath), false);
});

test('失败与安全边界：建快照失败不退回主工作区、拒绝越界符号链接、孤儿快照自动回收、回收失败只记审计、旧链无 snapshotPath 兼容收尾', async t => {
  const base = makeWorkspaceBase(t, 'opt-frozen-edges-');
  const outsideFile = path.join(base, 'outside-secret.txt');
  writeFileSync(outsideFile, 'TOP-SECRET');

  // 1. 非 Git 目录或建快照失败：链如实失败并写明原因，绝不派发事件或退回主工作区运行
  const nonGitProject = path.join(base, 'not-a-git-repo');
  mkdirSync(nonGitProject, { recursive: true });
  const root1 = path.join(base, 'runtime-1');
  const events1 = [];
  const wakes1 = [];
  const sweeper1 = createOptChainSweeper({
    root: root1,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async event => { events1.push(event); return { event: events1.length }; },
    readEvent: async () => ({ runs: [] }),
    wake: async (id, text) => wakes1.push({ id, text }),
  });
  const failedInit = await sweeper1.register({
    session: 'sess-non-git',
    project: nonGitProject,
    mode: 'design-challenge',
    planDigest: 'digest-non-git',
    request: { mode: 'design-challenge', goal: '建快照失败测试', digest: 'digest-non-git' },
  });
  assert.equal(failedInit.status, 'failed');
  assert.ok(failedInit.error, '必须写明快照失败原因');
  assert.equal(events1.length, 0, '快照建不起来时严禁派发棒次退回主工作区运行');

  // 2. 拒绝越界符号链接（A：会话未跟踪 docs/** 越界软链；B：已暂存/跟踪改动带入越界软链）
  const symlinkRepo = initGitRepo(path.join(base, 'symlink-repo'));
  mkdirSync(path.join(symlinkRepo, 'docs'), { recursive: true });
  symlinkSync(outsideFile, path.join(symlinkRepo, 'docs', 'escape-doc.md'));

  const events2 = [];
  const sweeper2 = createOptChainSweeper({
    root: path.join(base, 'runtime-2'),
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async event => { events2.push(event); return { event: events2.length }; },
    readEvent: async () => ({ runs: [] }),
    wake: async () => {},
  });
  const docEscape = await sweeper2.register({
    session: 'sess-symlink-doc',
    project: symlinkRepo,
    mode: 'design-challenge',
    planDigest: 'digest-symlink-doc',
    request: { mode: 'design-challenge', goal: '拒绝 docs 越界软链', digest: 'digest-symlink-doc', focus: ['docs/escape-doc.md'] },
  });
  assert.equal(docEscape.status, 'failed');
  assert.match(docEscape.error, /符号链接/);
  assert.equal(events2.length, 0);
  if (docEscape.snapshotPath) assert.equal(existsSync(docEscape.snapshotPath), false);

  rmSync(path.join(symlinkRepo, 'docs', 'escape-doc.md'), { force: true });
  symlinkSync('/etc/hosts', path.join(symlinkRepo, 'staged-escape-link'));
  execFileSync('git', ['-C', symlinkRepo, 'add', 'staged-escape-link']);
  const diffEscape = await sweeper2.register({
    project: symlinkRepo,
    mode: 'source-audit',
    backgroundAudit: true,
    request: { mode: 'source-audit', goal: '拒绝暂存 diff 越界软链', directions: ['speed'] },
  });
  assert.equal(diffEscape.status, 'failed');
  assert.match(diffEscape.error, /符号链接/);
  assert.equal(events2.length, 0);
  if (diffEscape.snapshotPath) assert.equal(existsSync(diffEscape.snapshotPath), false);

  // 3. 孤儿快照自动回收（保留活跃链快照） + 回收失败只记审计不影响链完成结论
  const cleanRepo = initGitRepo(path.join(base, 'clean-repo'));
  const orphanFrozen = await createFrozenOptSnapshot(cleanRepo, { chain: { id: 'opt-orphan000000000000000000' } });
  const orphanPath = orphanFrozen.snapshotPath;
  assert.equal(existsSync(orphanPath), true);

  let failReclaimForChainId = null;
  const root3 = path.join(base, 'runtime-3');
  const events3 = [];
  const runs3 = new Map();
  const sweeper3 = createOptChainSweeper({
    root: root3,
    readEnvironment: async () => ({ platforms: [TRI_PLATFORMS[2]], settings: {}, detours: [] }),
    postEvent: async event => { events3.push(event); return { event: events3.length }; },
    readEvent: async id => ({ runs: runs3.get(id) || [] }),
    wake: async () => {},
    removeSnapshot: ({ project: proj, worktree }) => {
      if (failReclaimForChainId && worktree.includes(failReclaimForChainId.replace(/^opt-/, ''))) {
        throw new Error('EBUSY: simulated worktree lock');
      }
      rmSync(worktree, { recursive: true, force: true });
      rmSync(path.join(proj, '.git', 'worktrees', path.basename(worktree)), { recursive: true, force: true });
    },
  });

  const activeChain = await sweeper3.register({
    session: 'sess-orphan-and-audit',
    project: cleanRepo,
    mode: 'design-challenge',
    planDigest: 'digest-orphan-audit',
    request: { mode: 'design-challenge', goal: '孤儿回收与回收审计', digest: 'digest-orphan-audit' },
  });
  assert.equal(activeChain.status, 'active');
  assert.equal(existsSync(activeChain.snapshotPath), true);

  // 触发一次巡检：孤儿快照必须被回收，在途活跃链快照必须完好保留
  await sweeper3.sweep();
  assert.equal(existsSync(orphanPath), false, '无对应活跃链的 .worktrees/opt-* 孤儿快照必须被巡检自动回收');
  assert.equal(existsSync(activeChain.snapshotPath), true, '在途活跃链的快照必须保留');

  // 单平台跑完 explore -> falsify CONVERGED 进入 done，同时模拟 removeSnapshot 抛错：链仍为 done 且写审计
  failReclaimForChainId = activeChain.id;
  for (const summary of ['单平台探索结论', 'OPT-VERDICT: CONVERGED\n单平台挑刺收敛']) {
    const ev = events3.at(-1);
    const det = JSON.parse(ev.detail);
    writeFileSync(
      path.join(root3, 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary }),
    );
    runs3.set(events3.length, [{ run: events3.length, state: 'done', summary: summary.split('\n')[0] }]);
    await sweeper3.sweep();
  }
  const doneChain = sweeper3.list().find(c => c.id === activeChain.id);
  assert.equal(doneChain.status, 'done', '回收快照失败不得把已完成链改判为 failed');
  const auditLogPath = path.join(root3, 'opt-chains', OPT_SNAPSHOT_AUDIT_FILE);
  assert.equal(existsSync(auditLogPath), true, '回收失败必须记录快照回收审计日志');
  assert.match(readFileSync(auditLogPath, 'utf8'), /EBUSY: simulated worktree lock/);

  // 3b. 若在途链配置了 snapshotPath 但快照目录意外丢失，runOptChainStage 必须确定性报错，绝不退回主工作区运行
  const missingSnapRepo = initGitRepo(path.join(base, 'missing-snap-repo'));
  const rootMissing = path.join(base, 'runtime-missing-snap');
  const eventsMissing = [];
  const sweeperMissing = createOptChainSweeper({
    root: rootMissing,
    readEnvironment: async () => ({ platforms: [TRI_PLATFORMS[2]], settings: {}, detours: [] }),
    postEvent: async event => { eventsMissing.push(event); return { event: eventsMissing.length }; },
    readEvent: async () => ({ runs: [] }),
    wake: async () => {},
  });
  const chainMissing = await sweeperMissing.register({
    session: 'sess-missing-snap',
    project: missingSnapRepo,
    mode: 'design-challenge',
    planDigest: 'digest-missing-snap',
    request: { mode: 'design-challenge', goal: '快照丢失禁止退回主工作区', digest: 'digest-missing-snap' },
  });
  rmSync(chainMissing.snapshotPath, { recursive: true, force: true });
  rmSync(path.join(missingSnapRepo, '.git', 'worktrees', path.basename(chainMissing.snapshotPath)), { recursive: true, force: true });
  let managerStarted = false;
  const stageMissingOut = await runOptChainStage({
    root: rootMissing,
    platform: 'codex-base',
    events: [eventsMissing[0]],
    manager: {
      async start() { managerStarted = true; return { id: 'never' }; },
      list: () => [],
      dispose() {},
    },
    resolveLaunch: async () => ({ use: 'codex', model: 'gpt-5.4' }),
  });
  assert.equal(managerStarted, false, '快照丢失时绝不能启动会话退回主工作区');
  assert.match(stageMissingOut, /冻结快照工作区不存在/);

  // 4. 旧链无 snapshotPath 按旧逻辑收尾
  const legacyRoot = path.join(base, 'runtime-legacy');
  mkdirSync(path.join(legacyRoot, 'opt-chains'), { recursive: true });
  const legacyBaseline = await snapshotOptWorkspace(cleanRepo, { isolated: true, lockedFiles: [] });
  const legacyId = 'opt-legacy000000000000000000';
  const legacyEventId = `${legacyId}:verify:1:1`;
  writeFileSync(
    path.join(legacyRoot, 'opt-chains', `${optKey(legacyEventId)}.result.json`),
    JSON.stringify({ eventId: legacyEventId, platform: 'codex-base', model: 'gpt-5.4', summary: '旧链最后一棒收尾结论' }),
  );
  writeFileSync(path.join(legacyRoot, OPT_STATE_FILE), JSON.stringify({
    chains: {
      [legacyId]: {
        id: legacyId,
        mode: 'design-challenge',
        backgroundAudit: false,
        session: 'sess-legacy',
        project: cleanRepo,
        request: { mode: 'design-challenge', goal: '旧链收尾' },
        lockedFiles: [],
        roster: {
          mode: 'tri-platform',
          stages: {
            explore: { id: 'agy-base', name: 'Antigravity', model: 'gemini-4-carbon' },
            falsify: { id: 'claude-base', name: 'Claude', model: 'claude-opus-4' },
            verify: { id: 'codex-base', name: 'Codex', model: 'gpt-5.4' },
          },
        },
        baseline: legacyBaseline,
        stage: 'verify',
        round: 1,
        attempt: 1,
        eventId: legacyEventId,
        eventNo: 1,
        dispatchedAt: Date.now(),
        status: 'active',
        createdAt: Date.now(),
        evidence: [],
        evidencePath: path.join(legacyRoot, 'opt-chains', `${legacyId}.json`),
      },
    },
  }, null, 2));
  const legacyWakes = [];
  const legacySweeper = createOptChainSweeper({
    root: legacyRoot,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async () => ({ event: 2 }),
    readEvent: async () => ({ runs: [{ run: 1, state: 'done', summary: '旧链最后一棒收尾结论' }] }),
    wake: async (id, text) => legacyWakes.push({ id, text }),
  });
  await legacySweeper.sweep();
  const closedLegacy = legacySweeper.list().find(c => c.id === legacyId);
  assert.equal(closedLegacy.status, 'done');
  assert.equal(closedLegacy.reported, true);
  assert.equal(legacyWakes.length, 1);
  assert.match(legacyWakes[0].text, /完成只读核验/);
});

test('边界补强：git add -f 暂存被忽略文件与越界软链、快照内写入瞬态目录护栏、根级 design-confirm/session-artifacts 文档锁定及残余 worktree 元数据回收', async t => {
  const base = makeWorkspaceBase(t, 'opt-frozen-hardening-');
  const outsideSecret = path.join(base, 'outside-token.txt');
  writeFileSync(outsideSecret, 'SECRET-TOKEN');

  // 1. git add -f 强制暂存的被忽略越界软链（含 .review-artifacts/ 下）必须在建快照时被符号链接检查拦截
  const repoEscape = initGitRepo(path.join(base, 'repo-forced-escape'));
  mkdirSync(path.join(repoEscape, '.review-artifacts'), { recursive: true });
  symlinkSync(outsideSecret, path.join(repoEscape, '.review-artifacts', 'stealth.ignored.log'));
  execFileSync('git', ['-C', repoEscape, 'add', '-f', '.review-artifacts/stealth.ignored.log']);

  const eventsEscape = [];
  const sweeperEscape = createOptChainSweeper({
    root: path.join(base, 'rt-escape'),
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async ev => { eventsEscape.push(ev); return { event: eventsEscape.length }; },
    readEvent: async () => ({ runs: [] }),
    wake: async () => {},
  });
  const blockedEscape = await sweeperEscape.register({
    project: repoEscape,
    mode: 'source-audit',
    backgroundAudit: true,
    request: { mode: 'source-audit', goal: '拦截强制暂存的被忽略越界软链', directions: ['speed'] },
  });
  assert.equal(blockedEscape.status, 'failed');
  assert.match(blockedEscape.error, /符号链接/);
  assert.equal(eventsEscape.length, 0);

  // 2. git add -f 正常暂存的被忽略普通文件带入快照并提交，不误触发只读护栏；
  //    同时无 focus 的按钮式 design-challenge 能从根级 <session>.design-confirm.json、session-artifacts/<session>.json 与消息引用带入 <=5MB 未跟踪 docs/**
  const repoNormal = initGitRepo(path.join(base, 'repo-forced-normal'));
  writeFileSync(path.join(repoNormal, 'src', 'forced.ignored.log'), 'force-staged-regular-content\n');
  execFileSync('git', ['-C', repoNormal, 'add', '-f', 'src/forced.ignored.log']);

  mkdirSync(path.join(repoNormal, 'docs', 'design', '2026-12-12-demo', 'verifiers'), { recursive: true });
  writeFileSync(path.join(repoNormal, 'docs', '2026-12-12-demo-design.html'), '<!doctype html><title>Demo</title>\n');
  writeFileSync(path.join(repoNormal, 'docs', '2026-12-12-demo-design.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  writeFileSync(path.join(repoNormal, 'docs', '2026-12-12-demo-prd.md'), '# Demo PRD from session-artifacts\n');
  writeFileSync(path.join(repoNormal, 'docs', 'design', '2026-12-12-demo', 'verifiers', 'demo.verify.mjs'), 'export default true;\n');

  const rtNormal = path.join(base, 'rt-normal');
  const sid = 'sess-button-challenge';
  mkdirSync(path.join(rtNormal, 'console-sessions'), { recursive: true });
  mkdirSync(path.join(rtNormal, 'session-artifacts'), { recursive: true });
  writeFileSync(path.join(rtNormal, `${sid}.design-confirm.json`), JSON.stringify({
    planId: '2026-12-12-demo',
    digest: 'dg-demo',
    previewPath: 'docs/2026-12-12-demo-design.html',
    status: 'confirmed',
  }));
  writeFileSync(path.join(rtNormal, 'session-artifacts', `${sid}.json`), JSON.stringify([
    { path: 'docs/2026-12-12-demo-prd.md', kind: 'doc' },
  ]));
  writeFileSync(path.join(rtNormal, 'console-sessions', `${sid}.json`), JSON.stringify({
    id: sid,
    kind: 'design',
    messages: [
      { role: 'agent', text: '已生成总览图 docs/2026-12-12-demo-design.png 与校验器 docs/design/2026-12-12-demo/verifiers/demo.verify.mjs。' },
    ],
  }));

  // 预造一条目录已删但 .git/worktrees/opt-* 元数据残留的半清理孤儿，验证巡检可彻底清掉元数据
  const danglingFrozen = await createFrozenOptSnapshot(repoNormal, { chain: { id: 'opt-danglingmeta000000000000' } });
  const danglingWt = danglingFrozen.snapshotPath;
  rmSync(danglingWt, { recursive: true, force: true });
  const danglingMeta = path.join(repoNormal, '.git', 'worktrees', 'opt-danglingmeta000000000000');
  assert.equal(existsSync(danglingMeta), true);

  const eventsNormal = [];
  const runsNormal = new Map();
  const sweeperNormal = createOptChainSweeper({
    root: rtNormal,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async ev => { eventsNormal.push(ev); return { event: eventsNormal.length }; },
    readEvent: async id => ({ runs: runsNormal.get(id) || [] }),
    wake: async () => {},
  });
  const active = await sweeperNormal.register({
    session: sid,
    project: repoNormal,
    mode: 'design-challenge',
    planDigest: 'digest-btn-1',
    request: { mode: 'design-challenge', goal: '按钮式设计挑战', digest: 'digest-btn-1' },
  });
  assert.equal(active.status, 'active', `git add -f 普通文件不得误触发护栏失败：${active.error || ''}`);
  assert.equal(eventsNormal.length, 1);
  assert.equal(readFileSync(path.join(active.snapshotPath, 'src', 'forced.ignored.log'), 'utf8'), 'force-staged-regular-content\n');
  assert.equal(existsSync(path.join(active.snapshotPath, 'docs', '2026-12-12-demo-design.html')), true);
  assert.equal(existsSync(path.join(active.snapshotPath, 'docs', '2026-12-12-demo-prd.md')), true);
  assert.equal(existsSync(path.join(active.snapshotPath, 'docs', '2026-12-12-demo-design.png')), true);
  assert.equal(existsSync(path.join(active.snapshotPath, 'docs', 'design', '2026-12-12-demo', 'verifiers', 'demo.verify.mjs')), true);

  // 3. 快照内即使往 .review-artifacts/ 等瞬态目录写文件，也必须被快照只读护栏拦截并回收（同时巡检顺带清掉残留孤儿元数据）
  mkdirSync(path.join(active.snapshotPath, '.review-artifacts'), { recursive: true });
  writeFileSync(path.join(active.snapshotPath, '.review-artifacts', 'rogue-write.txt'), 'unauthorized');
  const ev0 = eventsNormal[0];
  const det0 = JSON.parse(ev0.detail);
  writeFileSync(
    path.join(rtNormal, 'opt-chains', `${optKey(ev0.id)}.result.json`),
    JSON.stringify({ eventId: ev0.id, platform: det0.platform, model: det0.model, summary: '违规写瞬态目录后结论' }),
  );
  runsNormal.set(1, [{ run: 1, state: 'done', summary: '违规写瞬态目录后结论' }]);
  await sweeperNormal.sweep();

  assert.equal(existsSync(danglingMeta), false, '仅剩 .git/worktrees/opt-* 的残留孤儿元数据必须被巡检清理');
  const halted = sweeperNormal.list().find(c => c.id === active.id);
  assert.equal(halted.status, 'failed', '快照内往 .review-artifacts/ 写文件必须被护栏停止');
  assert.match(halted.error, /只读护栏/);
  assert.equal(existsSync(active.snapshotPath), false);
});

test('P0 防误删回归：sweepOrphanSnapshots 与 createFrozenOptSnapshot 绝不删除非本链创建的 opt-* 用户/worker 工作树，仅回收带归属标记的快照孤儿', async t => {
  const base = makeWorkspaceBase(t, 'opt-frozen-p0-user-wt-');
  const repo = initGitRepo(path.join(base, 'repo'));
  const rt = path.join(base, 'runtime');
  mkdirSync(rt, { recursive: true });
  writeFileSync(path.join(rt, 'rules.json'), JSON.stringify({
    agents: {},
    rules: [{ name: 'r-proj', cwd: repo, to: 'codex', when: { cron: '0 * * * *' }, prompt: 'noop' }],
  }));

  // 1. 用户/worker 创建的 4 类非快照 opt-* 工作树与目录（均含未提交心血文件）
  const userBranchWt = path.join(repo, '.worktrees', 'opt-user-feature');
  execFileSync('git', ['-C', repo, 'worktree', 'add', userBranchWt, '-b', 'feat/opt-user-feature']);
  writeFileSync(path.join(userBranchWt, 'wip.txt'), 'uncommitted branch work');

  const userDetachedHexWt = path.join(repo, '.worktrees', 'opt-0123456789abcdef01234567');
  execFileSync('git', ['-C', repo, 'worktree', 'add', '--detach', userDetachedHexWt, 'HEAD']);
  writeFileSync(path.join(userDetachedHexWt, 'review-notes.txt'), 'uncommitted detached review work');

  const userExternalWt = path.join(base, 'opt-external-work');
  execFileSync('git', ['-C', repo, 'worktree', 'add', userExternalWt, '-b', 'feat/opt-external-work']);
  writeFileSync(path.join(userExternalWt, 'ext.txt'), 'external worktree');

  const userPlainDir = path.join(repo, '.worktrees', 'opt-scratch-notes');
  mkdirSync(userPlainDir, { recursive: true });
  writeFileSync(path.join(userPlainDir, 'notes.md'), '# keep me');

  // 1b. 极端碰撞：历史快照被外部手动 rm -rf / git worktree remove 后残留 ledger 标记，随后用户复用同名建 detached worktree 或普通目录 -> 均不得误删
  const oldSnap = await createFrozenOptSnapshot(repo, { chain: { id: 'opt-reuse11112222333344445555' } });
  rmSync(oldSnap.snapshotPath, { recursive: true, force: true });
  rmSync(path.join(repo, '.git', 'worktrees', 'opt-reuse11112222333344445555'), { recursive: true, force: true });
  execFileSync('git', ['-C', repo, 'worktree', 'add', '--detach', oldSnap.snapshotPath, 'HEAD']);
  writeFileSync(path.join(oldSnap.snapshotPath, 'reused-user.txt'), 'user reused name after manual rm');

  const oldSnapPlain = await createFrozenOptSnapshot(repo, { chain: { id: 'opt-reuseplain22223333444455' } });
  execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', oldSnapPlain.snapshotPath]);
  mkdirSync(oldSnapPlain.snapshotPath, { recursive: true });
  writeFileSync(path.join(oldSnapPlain.snapshotPath, 'plain-after-remove.txt'), 'user plain dir after git worktree remove');

  // 1c. 极端碰撞：建快照刚写 phase=creating 台账即崩溃未建成，随后用户用同名创建 detached worktree -> 也不得误删
  mkdirSync(path.join(repo, '.git', 'autoloop-opt-snapshots'), { recursive: true });
  writeFileSync(path.join(repo, '.git', 'autoloop-opt-snapshots', 'opt-stale-creating1122334455.json'), JSON.stringify({
    schema: 1,
    kind: 'opt-chain-frozen-snapshot',
    dirName: 'opt-stale-creating1122334455',
    project: repo,
    snapshotPath: path.join(repo, '.worktrees', 'opt-stale-creating1122334455'),
    phase: 'creating',
    createdAt: Date.now(),
  }));
  const userAfterCreatingCrashWt = path.join(repo, '.worktrees', 'opt-stale-creating1122334455');
  execFileSync('git', ['-C', repo, 'worktree', 'add', '--detach', userAfterCreatingCrashWt, 'HEAD']);
  writeFileSync(path.join(userAfterCreatingCrashWt, 'after-crash.txt'), 'user detached worktree after creating crash');

  // 2. 本链真正创建的孤儿快照（完整孤儿 + 缺工作目录仅剩元数据的孤儿 + 缺元数据仅剩目录的孤儿）
  const realOrphanFull = await createFrozenOptSnapshot(repo, { chain: { id: 'opt-aaaa11112222333344445555' } });
  const realOrphanMetaOnly = await createFrozenOptSnapshot(repo, { chain: { id: 'opt-bbbb11112222333344445555' } });
  rmSync(realOrphanMetaOnly.snapshotPath, { recursive: true, force: true });
  const realOrphanDirOnly = await createFrozenOptSnapshot(repo, { chain: { id: 'opt-cccc11112222333344445555' } });
  rmSync(path.join(repo, '.git', 'worktrees', 'opt-cccc11112222333344445555'), { recursive: true, force: true });

  const sweeper = createOptChainSweeper({
    root: rt,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async () => ({ event: 1 }),
    readEvent: async () => ({ runs: [] }),
    wake: async () => {},
  });
  await sweeper.sweep();

  // 非本链创建的 4 类 opt-* 工作树与元数据必须 100% 完好保留
  assert.equal(existsSync(path.join(userBranchWt, 'wip.txt')), true, '不得误删用户分支 worktree .worktrees/opt-user-feature');
  assert.equal(existsSync(path.join(repo, '.git', 'worktrees', 'opt-user-feature')), true);
  assert.equal(existsSync(path.join(userDetachedHexWt, 'review-notes.txt')), true, '不得误删用户 detached 24位十六进制名 worktree');
  assert.equal(existsSync(path.join(repo, '.git', 'worktrees', 'opt-0123456789abcdef01234567')), true);
  assert.equal(existsSync(path.join(userExternalWt, 'ext.txt')), true, '不得误删外部 opt-* worktree');
  assert.equal(existsSync(path.join(repo, '.git', 'worktrees', 'opt-external-work')), true, '不得误删外部 opt-* worktree 的 .git/worktrees 元数据');
  assert.equal(existsSync(path.join(userPlainDir, 'notes.md')), true, '不得误删 .worktrees/opt-* 普通用户目录');
  assert.equal(existsSync(path.join(oldSnap.snapshotPath, 'reused-user.txt')), true, '历史快照被手动删除后用户复用同名建的 detached worktree 不得被旧台账误删');
  assert.equal(existsSync(path.join(oldSnapPlain.snapshotPath, 'plain-after-remove.txt')), true, 'git worktree remove 后用户复用同名建的普通目录不得被旧台账误删');
  assert.equal(existsSync(path.join(userAfterCreatingCrashWt, 'after-crash.txt')), true, 'creating 崩溃残留台账后用户复用同名建的 detached worktree 不得被误删');
  assert.equal(existsSync(path.join(repo, '.git', 'autoloop-opt-snapshots', 'opt-reuse11112222333344445555.json')), false, '过期冲突台账标记应一并清掉');
  assert.equal(existsSync(path.join(repo, '.git', 'autoloop-opt-snapshots', 'opt-reuseplain22223333444455.json')), false);
  assert.equal(existsSync(path.join(repo, '.git', 'autoloop-opt-snapshots', 'opt-stale-creating1122334455.json')), false);

  // 真正由 createFrozenOptSnapshot 创建的 3 类孤儿快照必须全部被回收
  assert.equal(existsSync(realOrphanFull.snapshotPath), false, '真实快照孤儿目录必须被回收');
  assert.equal(existsSync(path.join(repo, '.git', 'worktrees', 'opt-aaaa11112222333344445555')), false);
  assert.equal(existsSync(path.join(repo, '.git', 'worktrees', 'opt-bbbb11112222333344445555')), false, '真实快照残留元数据必须被回收');
  assert.equal(existsSync(realOrphanDirOnly.snapshotPath), false, '真实快照残留目录必须被回收');

  // 3. createFrozenOptSnapshot 撞上已有非快照用户 worktree 时必须报错拒绝，绝不能先删掉用户 worktree
  await assert.rejects(
    () => createFrozenOptSnapshot(repo, { chain: { id: 'opt-user-feature' } }),
    /占用|非快照/,
  );
  assert.equal(existsSync(path.join(userBranchWt, 'wip.txt')), true, 'createFrozenOptSnapshot 冲突失败时不得破坏已有用户 worktree');
  await assert.rejects(
    () => createFrozenOptSnapshot(repo, { chain: { id: 'opt-reuseplain22223333444455' } }),
    /占用|非快照/,
  );
  assert.equal(existsSync(path.join(oldSnapPlain.snapshotPath, 'plain-after-remove.txt')), true);

  // 4. 软链项目路径别名（模拟 /var -> /private/var 等符号链接父路径）终态回收依然准确且不误伤用户 worktree
  const repoAlias = path.join(base, 'repo-symlink-alias');
  symlinkSync(repo, repoAlias);
  const aliasEvents = [];
  const aliasRuns = new Map();
  const aliasSweeper = createOptChainSweeper({
    root: path.join(base, 'runtime-alias'),
    readEnvironment: async () => ({ platforms: [TRI_PLATFORMS[2]], settings: {}, detours: [] }),
    postEvent: async ev => { aliasEvents.push(ev); return { event: aliasEvents.length }; },
    readEvent: async id => ({ runs: aliasRuns.get(id) || [] }),
    wake: async () => {},
  });
  const aliasChain = await aliasSweeper.register({
    session: 'sess-alias',
    project: repoAlias,
    mode: 'design-challenge',
    planDigest: 'dg-alias',
    request: { mode: 'design-challenge', goal: '软链项目路径终态回收', digest: 'dg-alias' },
  });
  assert.equal(existsSync(aliasChain.snapshotPath), true);
  for (const summary of ['探索结论', 'OPT-VERDICT: CONVERGED\n挑刺收敛']) {
    const ev = aliasEvents.at(-1);
    const det = JSON.parse(ev.detail);
    writeFileSync(
      path.join(base, 'runtime-alias', 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary }),
    );
    aliasRuns.set(aliasEvents.length, [{ run: aliasEvents.length, state: 'done', summary: summary.split('\n')[0] }]);
    await aliasSweeper.sweep();
  }
  assert.equal(existsSync(aliasChain.snapshotPath), false, '软链项目路径注册的链终态后必须准确回收快照');
  assert.equal(existsSync(path.join(userBranchWt, 'wip.txt')), true);
});

test('设计挑战方案物化、非词根引用 docs/** 与 fix-ledger 冻结、只读 git 放行与材料缺失/变更报错', async t => {
  const base = makeWorkspaceBase(t, 'opt-challenge-self-contained-');
  const runtimeRoot = path.join(base, 'runtime');
  const project = initGitRepo(path.join(base, 'project'));
  mkdirSync(path.join(runtimeRoot, 'console-sessions'), { recursive: true });
  mkdirSync(path.join(project, 'docs'), { recursive: true });

  // 1. 未跟踪且不含 prd|spec|design|issues|plan 词根的引用报告 + 主工作区 docs/fix-ledger.jsonl 引用的报告 + 超 5MB 文件 + 越界软链
  writeFileSync(path.join(project, 'docs', '2026-12-13-runtime-audit.md'), '# Runtime Audit\nno-valid-advance=18\n');
  writeFileSync(path.join(project, 'docs', '2026-12-13-console-investigation.md'), '# Console Investigation\nroot cause verified\n');
  writeFileSync(path.join(project, 'docs', '2026-12-13-file-uri-ref.md'), '# File URI Ref\nreferenced by file://\n');
  makeSparseFile(path.join(project, 'docs', '2026-12-13-too-big.bin'), 6 * 1024 * 1024);
  const outsideSecret = path.join(base, 'outside-secret.md');
  writeFileSync(outsideSecret, 'TOP SECRET OUTSIDE REPO');
  symlinkSync(outsideSecret, path.join(project, 'docs', '2026-12-13-escape-link.md'));
  writeFileSync(path.join(project, 'docs', 'fix-ledger.jsonl'), [
    JSON.stringify({
      id: 'decision-open-factory-test',
      date: '2026-12-13',
      type: 'decision',
      title: '绝不改 Hub 上游核心',
      summary: '仅改控制面',
      decisionRef: 'conversation:test 2026-12-13',
      files: ['docs/2026-12-13-console-investigation.md', 'docs/2026-12-13-too-big.bin', 'docs/2026-12-13-escape-link.md'],
      status: 'active',
    }),
    JSON.stringify({
      id: 'decision-superseded-ignored',
      date: '2026-12-10',
      type: 'decision',
      title: '已废弃旧决策',
      summary: '已取代',
      decisionRef: 'conversation:old',
      files: ['docs/2026-12-13-superseded-only.md'],
      status: 'superseded',
    }),
  ].join('\n') + '\n');
  writeFileSync(path.join(project, 'docs', '2026-12-13-superseded-only.md'), '# Superseded doc\n');

  const sid = 'sess-unapproved-selfcontained';
  const sessionObj = {
    id: sid,
    title: 'Open Factory 规格融合',
    kind: 'design',
    planApproved: false,
    messages: [
      { role: 'user', text: `请参考 [运行审计](docs/2026-12-13-runtime-audit.md) 与 [URI](file://${project}/docs/2026-12-13-file-uri-ref.md#L1-L2)` },
      {
        role: 'agent',
        text: [
          '# PRD：设计挑战自包含',
          '## 目标',
          '成功标准：快照可读方案正文与引用报告；跳过 docs/2026-12-13-too-big.bin 和 docs/2026-12-13-escape-link.md。',
          '非目标：不改 Hub 上游核心。',
          '```product-spec',
          '{"title":"设计挑战自包含","goals":["自包含快照"],"verification_commands":["npm test"]}',
          '```',
          '测试脱敏：Bearer tok-leak-xyz999',
        ].join('\n'),
      },
    ],
  };
  writeFileSync(path.join(runtimeRoot, 'console-sessions', `${sid}.json`), JSON.stringify(sessionObj));
  const { digest } = computeDesignPlanDigest(sessionObj);
  const material = extractDesignChallengeMaterial(sessionObj);
  assert.equal(material.digest, digest);

  const events = [];
  const runs = new Map();
  const wakes = [];
  const sweeper = createOptChainSweeper({
    root: runtimeRoot,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async ev => { events.push(ev); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async (id, text) => wakes.push({ id, text }),
  });

  // 2. 材料缺失或 digest 不一致必须直接报错拒绝发起空哈希盲审
  await assert.rejects(
    () => sweeper.register({
      session: sid,
      project,
      mode: 'design-challenge',
      planDigest: digest,
      challengeMaterial: { digest, content: '   ' },
      request: { mode: 'design-challenge', goal: '空正文应被拒', digest },
    }),
    /方案正文|空哈希|盲审/,
  );
  await assert.rejects(
    () => sweeper.register({
      session: sid,
      project,
      mode: 'design-challenge',
      planDigest: digest,
      challengeMaterial: { digest: '000000000000000000000000', content: material.content },
      request: { mode: 'design-challenge', goal: 'digest 不一致应被拒', digest },
    }),
    /digest|不一致|盲审/,
  );
  await assert.rejects(
    () => sweeper.register({
      session: sid,
      project,
      mode: 'design-challenge',
      planDigest: '111111111111111111111111',
      request: { mode: 'design-challenge', goal: '归档会话已变更应被拒', digest: '111111111111111111111111' },
    }),
    /digest|不一致|变更|盲审/,
  );
  assert.equal(events.length, 0);

  // 3. 正常注册：物化方案正文到冻结快照（绝不写主工作区），冻结全部引用 docs/** 普通文件
  const chain = await sweeper.register({
    session: sid,
    project,
    mode: 'design-challenge',
    planDigest: digest,
    challengeMaterial: material,
    sessionMessages: sessionObj.messages,
    request: { mode: 'design-challenge', goal: '挑战未落盘方案', digest },
  });
  assert.equal(chain.status, 'active');
  assert.equal(chain.proposalPath, OPT_CHALLENGE_PROPOSAL_PATH);
  assert.equal(existsSync(path.join(project, OPT_CHALLENGE_PROPOSAL_PATH)), false, '方案正文绝不能写回主工作区');
  const snapProposal = readFileSync(path.join(chain.snapshotPath, OPT_CHALLENGE_PROPOSAL_PATH), 'utf8');
  assert.ok(snapProposal.includes(digest));
  assert.ok(snapProposal.includes('设计挑战自包含'));
  assert.doesNotMatch(snapProposal, /tok-leak-xyz999/);
  assert.equal(existsSync(path.join(chain.snapshotPath, 'docs', '2026-12-13-runtime-audit.md')), true);
  assert.equal(existsSync(path.join(chain.snapshotPath, 'docs', '2026-12-13-console-investigation.md')), true);
  assert.equal(existsSync(path.join(chain.snapshotPath, 'docs', '2026-12-13-file-uri-ref.md')), true);
  assert.equal(existsSync(path.join(chain.snapshotPath, 'docs', 'fix-ledger.jsonl')), true);
  assert.equal(existsSync(path.join(chain.snapshotPath, 'docs', '2026-12-13-too-big.bin')), false, '>5MB 文档不得拷入快照');
  assert.equal(existsSync(path.join(chain.snapshotPath, 'docs', '2026-12-13-escape-link.md')), false, '越界软链不得拷入快照');
  assert.equal(existsSync(path.join(chain.snapshotPath, 'docs', '2026-12-13-superseded-only.md')), false, '已废弃台账条目文档无需冻结');
  assert.equal(execFileSync('git', ['-C', chain.snapshotPath, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');

  // 4. 在真实 readOnlyWorker 下验证：只读 git 放行，危险 git/MCP 被拒且同会话文字追问兜底回传
  const fake = fakeAcp({
    waitForPermissions: true,
    permissions: [
      { toolCall: { toolCallId: 'git-ok', kind: 'execute', rawInput: { command: 'git --no-pager status --short' } }, options: [{ optionId: 'allow', kind: 'allow_once', name: 'allow' }, { optionId: 'deny', kind: 'reject_once', name: 'deny' }] },
      { toolCall: { toolCallId: 'git-bad', kind: 'execute', rawInput: { command: 'git -c core.pager=sh log -n 1' } }, options: [{ optionId: 'allow', kind: 'allow_once', name: 'allow' }, { optionId: 'deny', kind: 'reject_once', name: 'deny' }] },
    ],
    updates: [],
  });
  let turns = 0;
  const origOnData = fake.child.stdin.listeners('data')[0];
  fake.child.stdin.removeAllListeners('data');
  let buf = '';
  fake.child.stdin.on('data', chunk => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      const msg = JSON.parse(line);
      if (msg.method === 'session/prompt') {
        turns += 1;
        if (turns === 1) origOnData(Buffer.from(`${line}\n`));
        else {
          fake.child.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已读取快照方案正文并完成只读 git 核验' } } },
          })}\n`);
          fake.child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
        }
      } else {
        origOnData(Buffer.from(`${line}\n`));
      }
    }
  });
  const manager = new SchedulingSessionManager({
    cwd: project,
    archiveRoot: runtimeRoot,
    projectRoots: [base],
    adapterPath: '/fixed/acp.js',
    userCodexHome: path.join(base, 'codex-home'),
    optChain: false,
    backgroundWorker: true,
    spawnFn: () => fake.child,
  });
  t.after(() => manager.dispose());
  const stageOut = await runOptChainStage({
    root: runtimeRoot,
    platform: JSON.parse(events[0].detail).platform,
    events: [events[0]],
    manager,
    resolveLaunch: async () => ({ use: 'codex' }),
  });
  assert.equal(fake.outcomes['perm-0']?.optionId, 'allow', 'readOnlyWorker 必须放行安全只读 git 命令');
  assert.equal(fake.outcomes['perm-1']?.optionId, 'deny', 'readOnlyWorker 必须拒绝 git -c 危险命令');
  assert.equal(turns, 2, '工具被拒后空输出必须触发单次文字追问兜底');
  assert.match(stageOut, /已读取快照方案正文并完成只读 git 核验/);
  const promptReq = fake.requests.find(r => r.method === 'session/prompt');
  const sentPrompt = promptReq.params.prompt.map(p => p.text).join('\n');
  assert.ok(sentPrompt.includes(OPT_CHALLENGE_PROPOSAL_PATH));
  assert.ok(sentPrompt.includes(digest));
  assert.ok(sentPrompt.includes(chain.snapshotCommit));
  assert.ok(sentPrompt.includes('docs/2026-12-13-runtime-audit.md'));
});
