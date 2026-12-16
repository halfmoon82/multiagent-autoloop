// #1064（decision-project-list-allowlist-20261215）项目显式登记表回归：
// ① 首次升级自动迁移既有项目（含本机 8 项目场景）到 approved-projects.json（0600 原子落盘），
//    此后新 git init 临时仓库、新增规则 cwd、.worktrees 均不进入 /api/projects、新建会话与新建 DAG 校验；
//    即便清空列表为 [] 也不重跑自动迁移；
// ② POST /api/projects 与 POST /api/mobile/projects（含远端失败保留本地）自动登记并立即可选；
// ③ scanProjectCandidates 只列未删有效仓库、不透明 candidateKey、过滤 .worktrees 与运行目录，勾选 candidateKeys 才加入，无候选可返回空态；
// ④ 移出有在途 DAG / 未关闭会话的项目先返回 409 在途摘要，confirmActive:true 后从列表移除，但磁盘文件、.git 与提交完好无损；
// ⑤ Mac desktopDevicePath / createDeviceView 与 App 设备接口可扫描候选加入和移出，传 raw path 被 400 拒绝并记录设备审计（auditFailure）；
// ⑥ 设计基线 verifier（Surface 4 approved-projects-registry 四个交互标记）通过。
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APPROVED_PROJECTS_FILE,
  MAX_SCAN_DIRS,
  MAX_SCAN_MS,
  discoverGitProjects,
  ensureApprovedProjectsRegistry,
  invalidateProjectsCache,
  scanProjectCandidates,
  scanProjectCandidatesSingleFlight,
  registerApprovedProjects,
  unregisterApprovedProject,
} from '../src/projects.mjs';
import { verify as verifySurface2Design } from '../docs/design/2026-12-16-mac-notify-and-reliability/verifier.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createDeviceView, desktopDevicePath } from '../desktop/src/device-view.mjs';
import { resolveWorkerLaunch } from '../src/console-acp-worker.mjs';
import { withStateLock, withStateLockAsync } from '../src/detour.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { migrateSessionWiring } from '../src/session-wiring-migration.mjs';
import { verify as verifyDesign } from '../docs/design/2026-12-15-plugin-and-dag-gate-ui/verifier.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = prefix => realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));

let savedAutoloopHome;
beforeEach(() => {
  savedAutoloopHome = process.env.AGENT_AUTOLOOP_HOME;
  delete process.env.AGENT_AUTOLOOP_HOME;
  invalidateProjectsCache();
});
afterEach(() => {
  if (savedAutoloopHome === undefined) delete process.env.AGENT_AUTOLOOP_HOME;
  else process.env.AGENT_AUTOLOOP_HOME = savedAutoloopHome;
  invalidateProjectsCache();
});

function initRealRepo(dir, files = { 'README.md': '# hello\n' }) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', '.'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'], { cwd: dir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function fakeGh(remotesDir, state = { fail: null, calls: [] }) {
  return async (args, { cwd } = {}) => {
    state.calls.push(args);
    if (state.fail) {
      const error = new Error(state.fail);
      error.stderr = state.fail;
      throw error;
    }
    if (args[0] === 'repo' && args[1] === 'view') return '{"visibility":"PRIVATE"}\n';
    const name = args[2];
    const bare = path.join(remotesDir, `${name}.git`);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    const targetCwd = cwd || args[args.indexOf('--source') + 1];
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: targetCwd });
    return `https://github.com/tester/${name}\n`;
  };
}

test('① 首次升级自动迁移既有 8 个项目到 approved-projects.json（0600），此后临时仓库、规则 cwd 与 .worktrees 不混入且清空后不重跑迁移', async t => {
  const runtimeHome = tmp('ap-home-');
  const projectsRoot = tmp('ap-root-');
  t.after(() => {
    rmSync(runtimeHome, { recursive: true, force: true });
    rmSync(projectsRoot, { recursive: true, force: true });
  });

  // 模拟升级前本机既有 8 个项目 + .worktrees 链接副本 + 运行目录自身仓库
  const initialNames = [
    'ActionLoop_MCP', 'ai-marketing-platform', 'CFO', 'FDE',
    'loacl-token-mcp', 'local', 'MCP A2A', 'multiagent-autoloop',
  ];
  for (const name of initialNames) {
    mkdirSync(path.join(projectsRoot, name, '.git'), { recursive: true });
  }
  // 运行目录自身及内部副本不得迁入
  mkdirSync(path.join(runtimeHome, '.git'), { recursive: true });
  mkdirSync(path.join(runtimeHome, 'app', '.git'), { recursive: true });
  // .worktrees 链接工作区不得迁入
  const mainRepo = path.join(projectsRoot, 'multiagent-autoloop');
  mkdirSync(path.join(mainRepo, '.git', 'worktrees', 'slot-1'), { recursive: true });
  const wtInside = path.join(mainRepo, '.worktrees', 'slot-1');
  mkdirSync(wtInside, { recursive: true });
  writeFileSync(path.join(wtInside, '.git'), `gitdir: ${path.join(mainRepo, '.git', 'worktrees', 'slot-1')}\n`);
  const wtSibling = path.join(projectsRoot, 'multiagent-autoloop-slot-1');
  mkdirSync(wtSibling, { recursive: true });
  writeFileSync(path.join(wtSibling, '.git'), `gitdir: ${path.join(mainRepo, '.git', 'worktrees', 'slot-1')}\n`);

  const registryFile = path.join(runtimeHome, APPROVED_PROJECTS_FILE);
  const preview = discoverGitProjects({
    roots: [projectsRoot, runtimeHome],
    home: runtimeHome,
    exclude: [runtimeHome],
    rules: [{ name: 'dag-slot', cwd: wtInside }],
  });
  assert.equal(preview.length, 8);
  assert.equal(existsSync(registryFile), false, '只读 discoverGitProjects 不直接落盘登记表');

  await ensureApprovedProjectsRegistry({
    roots: [projectsRoot, runtimeHome],
    home: runtimeHome,
    exclude: [runtimeHome],
  }, {
    rules: [{ name: 'dag-slot', cwd: wtInside }],
  });
  const migrated = discoverGitProjects({
    roots: [projectsRoot, runtimeHome],
    home: runtimeHome,
    exclude: [runtimeHome],
    rules: [{ name: 'dag-slot', cwd: wtInside }],
  });
  assert.equal(migrated.length, 8);
  assert.deepEqual(
    migrated.map(p => p.name).sort(),
    [...initialNames].sort(),
  );

  assert.equal(existsSync(registryFile), true, 'approved-projects.json 必须落盘');
  if (process.platform !== 'win32') {
    assert.equal(statSync(registryFile).mode & 0o777, 0o600, '登记表文件权限必须是 0600');
  }
  const saved = JSON.parse(readFileSync(registryFile, 'utf8'));
  assert.equal(saved.schema, 1);
  assert.equal(saved.projects.length, 8);
  assert.ok(saved.projects.every(p => p.source === 'migrated'));

  // 迁移完成后：Agent 在扫描根下新 git init 的临时仓库、新增规则 cwd、新增 .worktrees 均不得进入列表
  const scratchRepo = path.join(projectsRoot, 'agent-scratch-eval');
  mkdirSync(path.join(scratchRepo, '.git'), { recursive: true });
  const ruleRepo = path.join(projectsRoot, 'rogue-rule-repo');
  mkdirSync(path.join(ruleRepo, '.git'), { recursive: true });

  const afterScratch = discoverGitProjects({
    roots: [projectsRoot],
    home: runtimeHome,
    exclude: [runtimeHome],
    rules: [{ name: 'rogue', cwd: ruleRepo }, { name: 'wt', cwd: wtInside }],
  });
  assert.equal(afterScratch.some(p => p.name === 'agent-scratch-eval'), false);
  assert.equal(afterScratch.some(p => p.name === 'rogue-rule-repo'), false);
  assert.equal(afterScratch.length, 8);

  // console-acp-worker 不改动其源码文件，自动继承显式登记表：未登记的项目根外调度仓库不被放行
  const outsideRogue = tmp('ap-outside-rogue-');
  t.after(() => rmSync(outsideRogue, { recursive: true, force: true }));
  mkdirSync(path.join(outsideRogue, '.git'), { recursive: true });
  const rulesFile = path.join(runtimeHome, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    agents: {
      codex: { name: 'Codex', use: 'codex', command: ['codex'], access: 'edit' },
      bridge: { name: 'Bridge', use: 'console-acp', command: ['console-session', 'codex'], access: 'edit' },
    },
    rules: [{ name: 'rogue-outside', cwd: outsideRogue }],
  }));
  assert.throws(
    () => resolveWorkerLaunch({ root: runtimeHome, rulesFile, projectRoots: [projectsRoot] }, {
      cwd: outsideRogue,
      scheduling: true,
      command: ['console-session', 'codex'],
    }),
    /worker cwd must be a Git workspace/,
    'console-acp-worker 经 discoverGitProjects 自动拒绝未登记的规则 cwd',
  );

  // 逐个清空全部已登记项目后列表保持 []，绝不重跑自动迁移
  for (const name of initialNames) {
    await unregisterApprovedProject({ root: runtimeHome, projectRoots: [projectsRoot] }, path.join(projectsRoot, name));
  }
  const emptied = discoverGitProjects({ roots: [projectsRoot], home: runtimeHome, exclude: [runtimeHome] });
  assert.deepEqual(emptied, [], '全部移出后保持空列表，不得重跑迁移');
});

test('②③④ 服务端全链路：未登记仓库不可开会话/DAG，新建项目自动登记，候选勾选加入，在途 409 提醒与非破坏性移出', async t => {
  const data = tmp('ap-srv-data-');
  const projectsRoot = tmp('ap-srv-proj-');
  const remotes = tmp('ap-srv-rem-');
  t.after(() => {
    for (const d of [data, projectsRoot, remotes]) rmSync(d, { recursive: true, force: true });
  });

  const existingPath = path.join(projectsRoot, 'existing-alpha');
  const existingHead = initRealRepo(existingPath, {
    'README.md': '# existing-alpha\n',
    'src/important.txt': 'DO NOT DELETE ME\n',
  });
  const rulesFile = path.join(data, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));

  const activeSessions = [];
  const sessionsFake = {
    async list() { return activeSessions; },
    async listArchived() { return []; },
    async start({ kind, prompt, project }) {
      const rec = { id: `sess-${activeSessions.length + 1}`, kind, prompt, project, cwd: project, status: 'running' };
      activeSessions.push(rec);
      return rec;
    },
    async close(id) {
      const hit = activeSessions.find(s => s.id === id);
      if (hit) hit.status = 'closed';
      return hit;
    },
  };
  const activeDags = [];
  const dagServiceFake = {
    list() { return activeDags; },
    listSlim() { return activeDags; },
    creations() { return []; },
    preflight(project, planId) { return { project, planId, checks: [{ id: 'ok', ok: true }] }; },
    async preview(project, planId) { return { project, planId, nodes: [] }; },
  };

  const ghState = { fail: null, calls: [] };
  const hub = await fakeHub((req, res) => json(res, { runs: [], cards: [], lines: [], totals: {}, spending: {} }));
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'secret-owner',
    host: '127.0.0.1',
    root: data,
    rulesFile,
    projectRoots: [projectsRoot],
    projectsRoot,
    userHome: null,
    projectCreateGh: fakeGh(remotes, ghState),
    dagService: dagServiceFake,
  }, sessionsFake);
  const base = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  const post = async (pathname, body) => {
    const res = await fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-request': '1' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  // 1. 初次请求 /api/projects 迁移 existing-alpha
  const initialRes = await fetch(`${base}/api/projects`);
  assert.equal(initialRes.status, 200);
  const initialData = await initialRes.json();
  assert.deepEqual(initialData.projects.map(p => p.name), ['existing-alpha']);

  // 2. Agent 自建临时仓库 + 新规则 cwd 不进入 /api/projects，且不能新建会话或读取 DAG 预检
  const unapprovedPath = path.join(projectsRoot, 'open-factory-demo');
  initRealRepo(unapprovedPath);
  writeFileSync(rulesFile, JSON.stringify({
    sources: {}, agents: {}, rules: [{ name: 'unapproved-rule', cwd: unapprovedPath }],
  }));

  const afterTemp = await (await fetch(`${base}/api/projects`)).json();
  assert.deepEqual(afterTemp.projects.map(p => p.name), ['existing-alpha']);

  const rejectSess = await post('/api/scheduling-sessions', {
    project: unapprovedPath, prompt: '试图在未批准项目开会话', kind: 'normal',
  });
  assert.equal(rejectSess.status, 400);

  const rejectDag = await fetch(`${base}/api/dag-preflight?project=${encodeURIComponent(unapprovedPath)}&planId=demo`);
  assert.equal(rejectDag.status, 400);

  // 3. POST /api/projects 新建项目（含远端失败保留本地）均自动登记并立即可选
  const created = await post('/api/projects', { name: 'nomoto-created' });
  assert.equal(created.status, 201);
  ghState.fail = 'gh offline';
  const remoteFailed = await post('/api/projects', { name: 'nomoto-local-kept' });
  assert.equal(remoteFailed.status, 502);
  ghState.fail = null;

  const afterCreate = await (await fetch(`${base}/api/projects`)).json();
  assert.deepEqual(
    afterCreate.projects.map(p => p.name).sort(),
    ['existing-alpha', 'nomoto-created', 'nomoto-local-kept'],
  );

  // 4. GET /api/projects/candidates 扫描出未登记的 open-factory-demo（带不透明 candidateKey）
  const listOnly = await (await fetch(`${base}/api/projects/candidates?scan=0`)).json();
  assert.deepEqual(listOnly.candidates, []);
  assert.equal(listOnly.scanStats, null);
  assert.equal(listOnly.registered.length, 3);
  const candRes = await fetch(`${base}/api/projects/candidates`);
  assert.equal(candRes.status, 200);
  const candBody = await candRes.json();
  const demoCand = candBody.candidates.find(c => c.name === 'open-factory-demo');
  assert.ok(demoCand, '应扫描出未登记候选 open-factory-demo');
  assert.equal(demoCand.alreadyRegistered, false);
  assert.match(demoCand.candidateKey, /^proj_[a-f0-9]{24}$/);
  assert.equal(candBody.candidates.some(c => c.name === 'existing-alpha'), false, '候选列表只返回尚未纳入工作台的仓库');
  assert.equal(candBody.truncated, false);
  assert.ok(typeof candBody.scanStats?.visitedDirs === 'number');

  // 传 raw path 给 import-candidates 被 400 拒绝
  const rawImport = await post('/api/projects/import-candidates', { path: unapprovedPath });
  assert.equal(rawImport.status, 400);

  // 勾选 candidateKeys 后正式进入列表并可创建会话
  const imported = await post('/api/projects/import-candidates', { candidateKeys: [demoCand.candidateKey] });
  assert.equal(imported.status, 200);
  assert.equal(imported.body.added.length, 1);
  assert.equal(imported.body.added[0].name, 'open-factory-demo');

  const okSess = await post('/api/scheduling-sessions', {
    project: unapprovedPath, prompt: '批准后正常开会话', kind: 'normal',
  });
  assert.equal(okSess.status, 201);

  // 此时再次扫描候选：所有有效仓库均已登记（前端展示无未登记候选空态）
  const candAfterImport = await (await fetch(`${base}/api/projects/candidates`)).json();
  assert.equal(candAfterImport.candidates.filter(c => !c.alreadyRegistered).length, 0);

  // 5. 移出有在途 DAG + 活跃会话的项目：先 409 返回在途统计，confirmActive:true 后成功移出，磁盘与 .git 分毫未损
  await post('/api/scheduling-sessions', {
    project: existingPath, prompt: '在途调度会话', kind: 'scheduling',
  });
  activeDags.push({ runId: 'dagrun-active-1', project: existingPath, status: 'claimed' });

  const warnRemove = await post('/api/projects/remove', { project: existingPath });
  assert.equal(warnRemove.status, 409);
  assert.equal(warnRemove.body.requiresConfirm, true);
  assert.equal(warnRemove.body.active.activeDagRuns, 1);
  assert.equal(warnRemove.body.active.activeSessions, 1);
  assert.ok(
    (await (await fetch(`${base}/api/projects`)).json()).projects.some(p => p.path === existingPath),
    '未确认移出前项目仍在列表中',
  );

  const confirmedRemove = await post('/api/projects/remove', { project: existingPath, confirmActive: true });
  assert.equal(confirmedRemove.status, 200);
  const afterRemove = await (await fetch(`${base}/api/projects`)).json();
  assert.equal(afterRemove.projects.some(p => p.path === existingPath), false, '确认移出后从列表消失');
  assert.ok(afterRemove.excludedProjects.includes(existingPath), '已移出路径列入 excludedProjects 防止前端旧记录回流');

  // 磁盘目录、业务文件、.git 与提交 SHA 100% 完好无损
  assert.equal(existsSync(path.join(existingPath, '.git')), true);
  assert.equal(readFileSync(path.join(existingPath, 'src/important.txt'), 'utf8'), 'DO NOT DELETE ME\n');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: existingPath, encoding: 'utf8' }).trim(), existingHead);
});

test('⑤ Mac deviceView 与 App 设备接口：候选脱敏、按 candidateKeys 加入、在途提醒移出、传 raw path 400 拒绝并记设备审计', async t => {
  const data = tmp('ap-dev-data-');
  const projectsRoot = tmp('ap-dev-proj-');
  t.after(() => {
    rmSync(data, { recursive: true, force: true });
    rmSync(projectsRoot, { recursive: true, force: true });
  });

  // 映射白名单检查
  assert.equal(desktopDevicePath('GET', '/api/projects/candidates'), '/api/mobile/projects/candidates');
  assert.equal(desktopDevicePath('POST', '/api/projects/import-candidates'), '/api/mobile/projects/import-candidates');
  assert.equal(desktopDevicePath('POST', '/api/projects/remove'), '/api/mobile/projects/remove');

  const keepRepo = path.join(projectsRoot, 'local');
  const candidateRepo = path.join(projectsRoot, 'open-factory-demo');
  initRealRepo(keepRepo, { 'keep.txt': 'safe\n' });
  const rulesFile = path.join(data, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));

  const deviceAuth = createDeviceStore({ file: path.join(data, 'device-auth.json') });
  const { device, deviceToken } = deviceAuth.bindDevice({
    token: deviceAuth.createBinding('admin').token,
    name: 'Owner Mac & Phone',
    platform: 'macos',
  });

  const activeDags = [{ runId: 'dagrun-local-1', project: keepRepo, status: 'claimed' }];
  const server = createConsoleServer({
    ownerKey: 'owner-k',
    host: '127.0.0.1',
    root: data,
    rulesFile,
    projectRoots: [projectsRoot],
    projectsRoot,
    userHome: null,
    deviceAuth,
    dagService: { list: () => activeDags, listSlim: () => activeDags, creations: () => [] },
  }, { list: async () => [], listArchived: async () => [] });
  const origin = await listen(server);
  t.after(() => close(server));

  // 初次读取迁移 keepRepo，随后主机出现未登记候选 candidateRepo
  await fetch(`${origin}/api/projects`);
  initRealRepo(candidateRepo);

  const authHeaders = { 'x-device-token': deviceToken, 'x-console-request': '1' };
  const postHeaders = { ...authHeaders, 'content-type': 'application/json' };

  // 1. 未授权 401
  assert.equal((await fetch(`${origin}/api/mobile/projects/candidates`, {
    headers: { 'x-console-request': '1' },
  })).status, 401);

  // 2. 通过 Mac createDeviceView 扫描候选：不泄露未批准候选的宿主机绝对路径
  const macHandler = createDeviceView({
    bindingStore: {
      getConsole: id => (id === 'c1' ? { id: 'c1', origin } : null),
      getDeviceToken: id => (id === 'c1' ? deviceToken : null),
    },
    consoleId: 'c1',
    canAccess: () => true,
  });

  const macScanRes = await macHandler(new Request('nomoto://console/api/projects/candidates', { method: 'GET' }));
  assert.equal(macScanRes.status, 200);
  const macScan = await macScanRes.json();
  const cand = macScan.candidates.find(c => c.name === 'open-factory-demo');
  assert.ok(cand);
  assert.equal(cand.path, undefined, '设备侧候选绝不回显宿主机绝对路径');
  assert.equal(JSON.stringify(macScan.candidates).includes(projectsRoot), false, '候选列表不含宿主机根目录绝对路径');

  // 3. 远程设备提交 raw path / 多余字段一律 400 并记录 auditFailure
  for (const badPayload of [
    { path: candidateRepo },
    { candidateKeys: [cand.candidateKey], path: candidateRepo },
    { candidateKeys: [candidateRepo] },
    { candidateKeys: ['proj_000000000000000000000000'] },
  ]) {
    const badRes = await fetch(`${origin}/api/mobile/projects/import-candidates`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify(badPayload),
    });
    assert.equal(badRes.status, 400, `应 400 拒绝载荷：${JSON.stringify(badPayload)}`);
  }
  const failAudits = deviceAuth.listAudit().filter(a => a.action === 'project.import.candidates' && a.result === 'failed');
  assert.equal(failAudits.length, 4, '每次非法路径/候选注入尝试均须记录设备失败审计');

  // 4. Mac deviceView 正常按 candidateKeys 导入成功并留审计
  const macImportRes = await macHandler(new Request('nomoto://console/api/projects/import-candidates', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ candidateKeys: [cand.candidateKey] }),
  }));
  assert.equal(macImportRes.status, 200);
  const okImportAudit = deviceAuth.listAudit().find(a => a.action === 'project.import.candidates' && a.result === 'ok');
  assert.ok(okImportAudit && okImportAudit.byDevice === device.id);

  // 5. 远程移出：传 raw path 字段 400 + auditFailure；有在途 DAG 时先 409，confirmActive:true 后 200 移出且不删文件
  const badRemove = await fetch(`${origin}/api/mobile/projects/remove`, {
    method: 'POST',
    headers: postHeaders,
    body: JSON.stringify({ path: keepRepo }),
  });
  assert.equal(badRemove.status, 400);

  const macWarnRemove = await macHandler(new Request('nomoto://console/api/projects/remove', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: keepRepo }),
  }));
  assert.equal(macWarnRemove.status, 409);
  const warnPayload = await macWarnRemove.json();
  assert.equal(warnPayload.requiresConfirm, true);
  assert.equal(warnPayload.active.activeDagRuns, 1);

  const macOkRemove = await macHandler(new Request('nomoto://console/api/projects/remove', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: keepRepo, confirmActive: true }),
  }));
  assert.equal(macOkRemove.status, 200);
  assert.equal(existsSync(path.join(keepRepo, 'keep.txt')), true, '远程移出绝不删主机文件');
  assert.equal(existsSync(path.join(keepRepo, '.git')), true, '远程移出绝不删主机 .git');
  const removeAudit = deviceAuth.listAudit().find(a => a.action === 'project.remove' && a.result === 'ok');
  assert.ok(removeAudit && removeAudit.byDevice === device.id);
});

test('⑥ 设计基线 verifier：approved-projects-registry 四个交互标记全部命中且采集矩阵齐全', async t => {
  const evidenceDir = tmp('ap-design-ev-');
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'docs/design/2026-12-15-plugin-and-dag-gate-ui/design-manifest.json'), 'utf8'));
  const result = await verifyDesign({
    worktree: ROOT,
    evidenceDir,
    contract: { surfaceIds: ['approved-projects-registry'] },
    designBaseline: { manifest },
  });
  assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
  assert.deepEqual(
    result.checks.map(c => [c.id, c.ok]),
    [
      ['explicit-approved-projects-store', true],
      ['add-existing-project-candidates', true],
      ['remove-project-non-destructive-confirm', true],
      ['remote-project-candidates-guard', true],
    ],
  );
  assert.equal(result.captures.length, 10, '2 viewports × 5 states = 10 captures');
});

test('⑦ P1/P2 回归：只读路径（doctor / migrateSessionWiring dryRun / discoverGitProjects）零写入，已持状态锁时首次发现与 --maintenance 升级迁移不死锁且请求路径不阻塞事件循环', async t => {
  const workDir = tmp('ap-lock-ro-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const runtimeHome = path.join(workDir, 'runtime');
  const projectsRoot = path.join(workDir, 'projects');
  const projAlpha = path.join(projectsRoot, 'alpha-service');
  initRealRepo(projAlpha);
  mkdirSync(path.join(runtimeHome, 'app', 'bin'), { recursive: true });
  writeFileSync(path.join(runtimeHome, 'app', 'bin', 'agent-autoloop.ts'), '// stub\n');

  const configJson = {
    url: 'http://127.0.0.1:1',
    owner: 'k',
    worker: { name: 'local', capacity: 4 },
    source: { name: 'console', key: 'test-key' },
    projectRoots: [projectsRoot],
    projectsRoot,
  };
  const pair = { primary: 'codex', fallback: 'claude' };
  const settingsJson = {
    enabled: false,
    roles: { coord: pair, dev: pair, review: { primary: 'claude', fallback: 'codex' } },
    sessions: { coord: { tier: 'standard' } },
    platforms: {},
  };
  const rulesJson = {
    sources: { console: {} },
    agents: {
      codex: { name: 'Codex', worker: 'local', use: 'codex', model: 'gpt-5' },
      claude: { name: 'Claude', worker: 'local', use: 'claude', model: 'sonnet' },
    },
    rules: [
      { name: 'coord', when: { source: 'console', types: ['scheduling.message'] }, to: 'codex', cwd: ROOT, prompt: 'x' },
    ],
  };
  writeFileSync(path.join(runtimeHome, 'config.json'), JSON.stringify(configJson));
  writeFileSync(path.join(runtimeHome, 'platform-models.json'), JSON.stringify(settingsJson));
  writeFileSync(path.join(runtimeHome, 'rules.json'), JSON.stringify(rulesJson));

  const registryFile = path.join(runtimeHome, APPROVED_PROJECTS_FILE);
  const snapshotRuntimeFiles = () => {
    const out = [];
    const walk = dir => {
      for (const entry of ['config.json', 'platform-models.json', 'rules.json', APPROVED_PROJECTS_FILE, '.console-state.lock']) {
        const p = path.join(dir, entry);
        if (existsSync(p)) out.push(`${entry}:${statSync(p).size}`);
      }
    };
    walk(runtimeHome);
    return out.sort();
  };
  const beforeSnap = snapshotRuntimeFiles();

  // P2-a: migrateSessionWiring dryRun（不传 --project / projects）零写入，不得生成 approved-projects.json
  const dryResult = await migrateSessionWiring({
    root: runtimeHome,
    consoleDir: ROOT,
    dryRun: true,
  });
  assert.deepEqual(dryResult.projects, [projAlpha]);
  assert.equal(existsSync(registryFile), false, 'migrateSessionWiring dryRun 不得落盘 approved-projects.json');
  assert.deepEqual(snapshotRuntimeFiles(), beforeSnap, 'dryRun 后运行目录零改动');

  // P2-b: runDoctor local 阶段零写入，不得生成 approved-projects.json
  const consoleHtml = '<title>NoMoTo</title><script type="module" src="/app.mjs"></script>';
  const hubState = { now: '2026-12-15T00:00:00Z', totals: {}, lines: [], agents: [], runs: [], cards: [] };
  const fakeDoctorFetch = async reqUrl => new Response(
    new URL(reqUrl).pathname === '/api/state' ? JSON.stringify(hubState) : consoleHtml,
    { headers: { 'content-type': new URL(reqUrl).pathname === '/api/state' ? 'application/json' : 'text/html' } },
  );
  await runDoctor({
    phase: 'local',
    home: runtimeHome,
    fetch: fakeDoctorFetch,
    projectRootProbe: () => ({ exists: true, gitRoot: true }),
  });
  assert.equal(existsSync(registryFile), false, 'doctor 只读自检不得落盘 approved-projects.json');
  assert.deepEqual(snapshotRuntimeFiles(), beforeSnap, 'doctor 后运行目录零改动');

  // P1-a: 已持有同步/异步状态锁时首次调用 discoverGitProjects 与 scanProjectCandidates 不死锁且零写入
  const inSyncLock = withStateLock({ root: runtimeHome }, () => discoverGitProjects({
    roots: [projectsRoot],
    home: runtimeHome,
    exclude: [runtimeHome],
  }), { timeoutMs: 300 });
  assert.deepEqual(inSyncLock.map(p => p.path), [projAlpha]);

  const inAsyncLock = await withStateLockAsync({ root: runtimeHome }, async () => ({
    discovered: discoverGitProjects({ roots: [projectsRoot], home: runtimeHome, exclude: [runtimeHome], userHome: null }),
    scan: scanProjectCandidates({ roots: [projectsRoot], home: runtimeHome, exclude: [runtimeHome], userHome: null }),
  }), { timeoutMs: 300 });
  assert.deepEqual(inAsyncLock.discovered.map(p => p.path), [projAlpha]);
  assert.deepEqual(inAsyncLock.scan.candidates, [], 'alpha-service 在未落盘有效初始视图中已纳入，候选仅返回未纳入仓库');
  assert.equal(inAsyncLock.scan.truncated, false);
  assert.equal(existsSync(registryFile), false, '纯发现/候选扫描不得在锁内偷写 approved-projects.json');

  // P1-b: migrateSessionWiring --maintenance（不传 projects，内部已持状态锁调 planSessionWiring → discoverGitProjects）不死锁
  const applied = await migrateSessionWiring({
    root: runtimeHome,
    consoleDir: ROOT,
    maintenance: true,
    assertOffline: async () => {},
    check: async () => {},
  });
  assert.equal(applied.changed, true);

  // P1-c: 请求路径首次迁移使用异步锁，并发持锁时不通过 Atomics.wait 阻塞事件循环
  assert.equal(existsSync(registryFile), false);
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [], totals: {}, spending: {} }));
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'k',
    host: '127.0.0.1',
    root: runtimeHome,
    rulesFile: path.join(runtimeHome, 'rules.json'),
    projectRoots: [projectsRoot],
    projectsRoot,
  }, false);
  const base = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  let timerDelayMs = 0;
  let releaseHolder;
  const lockReady = new Promise(resolve => {
    withStateLockAsync({ root: runtimeHome }, async () => {
      resolve();
      await new Promise(r => { releaseHolder = r; });
    });
  });
  await lockReady;
  const t0 = Date.now();
  const timerCheck = new Promise(resolve => setTimeout(() => {
    timerDelayMs = Date.now() - t0;
    releaseHolder();
    resolve();
  }, 40));
  const [res] = await Promise.all([fetch(`${base}/api/projects`), timerCheck]);
  assert.equal(res.status, 200);
  assert.ok(timerDelayMs < 500, `事件循环不得被同步锁卡住（实际定时器耗时 ${timerDelayMs}ms）`);
  assert.equal(existsSync(registryFile), true, '异步锁释放后首次 /api/projects 完成迁移落盘');
});

test('⑧ P2 回归：AGENT_AUTOLOOP_HOME 指向已有 approved-projects.json 的目录时，test/projects.test.mjs 仍全绿且外部登记表零改动', t => {
  const foreignHome = tmp('ap-env-home-');
  const foreignRepos = tmp('ap-env-repos-');
  t.after(() => {
    rmSync(foreignHome, { recursive: true, force: true });
    rmSync(foreignRepos, { recursive: true, force: true });
  });
  const seededRepo = path.join(foreignRepos, 'seeded-only-repo');
  mkdirSync(path.join(seededRepo, '.git'), { recursive: true });
  const registryFile = path.join(foreignHome, APPROVED_PROJECTS_FILE);
  const seededJson = `${JSON.stringify({
    schema: 1,
    updatedAt: '2026-12-15T00:00:00.000Z',
    projects: [{ path: seededRepo, name: 'seeded-only-repo', aliases: [], source: 'migrated', addedAt: '2026-12-15T00:00:00.000Z' }],
  }, null, 2)}\n`;
  writeFileSync(registryFile, seededJson, { mode: 0o600 });

  const run = spawnSync(process.execPath, ['--test', path.join(ROOT, 'test/projects.test.mjs')], {
    cwd: ROOT,
    env: { ...process.env, AGENT_AUTOLOOP_HOME: foreignHome },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(run.status, 0, `projects.test.mjs 在 AGENT_AUTOLOOP_HOME 指向已有登记表时应全绿:\n${run.stdout}\n${run.stderr}`);
  assert.equal(readFileSync(registryFile, 'utf8'), seededJson, '外部 AGENT_AUTOLOOP_HOME/approved-projects.json 不得被测试改写');
});

test('⑨ P1 回归：首次迁移与未落盘只读视图不收 roots 外的控制面仓库（规则 cwd 指向控制台仓库），但保留 roots 外被业务规则引用的项目；不依赖当前检出位置', async t => {
  const workDir = tmp('ap-ctrl-plane-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  const runtimeHome = path.join(workDir, 'runtime');
  const projectsRoot = path.join(workDir, 'projects');
  const projAlpha = path.join(projectsRoot, 'alpha-service');
  initRealRepo(projAlpha);
  mkdirSync(path.join(runtimeHome, 'app'), { recursive: true });
  // 控制面仓库建在临时目录（非 .worktrees 路径），模拟主检出 / CI 中控制台规则 cwd 指向的控制台仓库
  const consoleRepo = path.join(workDir, 'console-checkout');
  initRealRepo(consoleRepo, {
    'package.json': JSON.stringify({ name: 'multiagent-autoloop' }),
    'src/server.mjs': '// stub\n',
  });
  const outsideBiz = path.join(workDir, 'outside-biz');
  initRealRepo(outsideBiz);
  const rules = [
    { name: 'coord', when: { source: 'console', types: ['scheduling.message'] }, to: 'codex', cwd: consoleRepo, prompt: 'x' },
    { name: 'biz', when: { source: 'console', types: ['task.run'] }, to: 'codex', cwd: outsideBiz, prompt: 'x' },
  ];
  const options = { roots: [projectsRoot], home: runtimeHome, exclude: [runtimeHome], rules };
  const registryFile = path.join(runtimeHome, APPROVED_PROJECTS_FILE);

  const expected = workDir.split(path.sep).includes('.worktrees') ? [projAlpha] : [projAlpha, outsideBiz];
  assert.deepEqual(discoverGitProjects(options).map(p => p.path), expected, '未落盘只读视图不得收控制面仓库或 .worktrees 内的规则目录');
  assert.equal(existsSync(registryFile), false);

  await ensureApprovedProjectsRegistry({ roots: [projectsRoot], home: runtimeHome, exclude: [runtimeHome] }, { rules });
  const saved = JSON.parse(readFileSync(registryFile, 'utf8'));
  assert.deepEqual(saved.projects.map(p => p.path), expected, '首次迁移快照不得收控制面仓库或 .worktrees 内的规则目录');
});

test('⑩ 有界只读本地扫描（#1103）：安全代码目录与编码工具记录发现、~/Desktop 硬排除、EPERM 跳过计数、>400 目录截断、单飞复用、仅列未纳入与状态锁内零重扫', async t => {
  const workDir = tmp('ap-bounded-scan-');
  const strayTmp = tmp('ap-stray-tmp-');
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(strayTmp, { recursive: true, force: true });
  });

  assert.equal(MAX_SCAN_DIRS, 400);
  assert.equal(MAX_SCAN_MS, 800);

  const runtimeHome = path.join(workDir, 'runtime');
  const configuredRoot = path.join(workDir, 'configured-root');
  const fakeUserHome = path.join(workDir, 'user-home');
  mkdirSync(runtimeHome, { recursive: true });
  mkdirSync(configuredRoot, { recursive: true });
  mkdirSync(fakeUserHome, { recursive: true });

  // 1) 已登记仓库（不得出现在 candidates）
  const registeredRepo = path.join(configuredRoot, 'already-in-nomoto');
  initRealRepo(registeredRepo);
  await ensureApprovedProjectsRegistry({ roots: [configuredRoot], home: runtimeHome, exclude: [runtimeHome] });

  // 2) 安全代码目录（~/Developer、~/Documents/Codex、~/Code/team/sub）与编码工具记录（~/.codex、~/.claude/projects）
  const devRepo = path.join(fakeUserHome, 'Developer', 'mac-helper');
  const docRepo = path.join(fakeUserHome, 'Documents', 'Codex', 'doc-agent');
  const deepSafeRepo = path.join(fakeUserHome, 'Code', 'org', 'team', 'deep-ok'); // depth 3 under ~/Code
  const tooDeepRepo = path.join(fakeUserHome, 'Code', 'a', 'b', 'c', 'too-deep-4'); // depth 4 under ~/Code -> 超限不扫
  const codexRecordedRepo = path.join(fakeUserHome, 'external-safe', 'codex-recorded');
  const claudeRecordedRepo = path.join(fakeUserHome, 'external-safe', 'claude-recorded');
  const ruleRecordedRepo = path.join(fakeUserHome, 'external-safe', 'rule-recorded');
  for (const repo of [devRepo, docRepo, deepSafeRepo, tooDeepRepo, codexRecordedRepo, claudeRecordedRepo, ruleRecordedRepo]) {
    initRealRepo(repo);
  }

  // 硬排除目录：~/Desktop、~/Downloads、~/Library、~/.Trash、.worktrees 独立仓库及未配置的临时目录 strayTmp
  const standaloneWorktreeRepo = path.join(fakeUserHome, 'external-safe', '.worktrees', 'standalone-wt-repo');
  for (const forbidden of [
    path.join(fakeUserHome, 'Desktop', 'secret-desktop-repo'),
    path.join(fakeUserHome, 'Downloads', 'dl-repo'),
    path.join(fakeUserHome, 'Library', 'Mobile Documents', 'icloud-repo'),
    path.join(fakeUserHome, '.Trash', 'trashed-repo'),
    standaloneWorktreeRepo,
    path.join(strayTmp, 'ephemeral-tmp-repo'),
  ]) {
    initRealRepo(forbidden);
  }

  // ~/.codex 与 ~/.claude/projects 记录（含指向 ~/Desktop、.worktrees 和临时目录的脏记录，必须同样被硬排除）
  mkdirSync(path.join(fakeUserHome, '.codex'), { recursive: true });
  writeFileSync(
    path.join(fakeUserHome, '.codex', 'config.toml'),
    `[projects."${codexRecordedRepo}"]\ntrust_level = "trusted"\n[projects."${standaloneWorktreeRepo}"]\ntrust_level = "trusted"\n[projects."${path.join(fakeUserHome, 'Desktop', 'secret-desktop-repo')}"]\ntrust_level = "trusted"\n[projects."${path.join(strayTmp, 'ephemeral-tmp-repo')}"]\ntrust_level = "trusted"\n`,
  );
  mkdirSync(path.join(fakeUserHome, '.claude', 'projects', '-ext-claude-recorded'), { recursive: true });
  writeFileSync(
    path.join(fakeUserHome, '.claude', 'projects', '-ext-claude-recorded', 'sessions-index.json'),
    JSON.stringify({ originalPath: claudeRecordedRepo }),
  );

  // 模拟 EPERM 目录跳过计数（不中断同级扫描）及软链指向 ~/Desktop 的逃逸拦截
  const lockedDir = path.join(fakeUserHome, 'Projects', 'locked-folder');
  const unlockedSibling = path.join(fakeUserHome, 'Projects', 'sibling-repo');
  const brokenRepo = path.join(fakeUserHome, 'Projects', 'missing-gitdir');
  mkdirSync(lockedDir, { recursive: true });
  initRealRepo(unlockedSibling);
  mkdirSync(brokenRepo);
  writeFileSync(path.join(brokenRepo, '.git'), 'gitdir: ../removed-gitdir\n');
  symlinkSync(path.join(fakeUserHome, 'Desktop'), path.join(fakeUserHome, 'src'));

  let epermInjected = 0;
  const customReaddir = (target, opts) => {
    if (path.resolve(target) === path.resolve(lockedDir)) {
      epermInjected += 1;
      const err = new Error('operation not permitted');
      err.code = 'EPERM';
      throw err;
    }
    if (path.resolve(target).startsWith(path.resolve(path.join(fakeUserHome, 'Desktop')))) {
      throw new Error('FATAL: 绝不允许读取 ~/Desktop 触发 macOS TCC 弹窗');
    }
    return readdirSync(target, opts);
  };

  const scanRes = scanProjectCandidates({
    roots: [configuredRoot],
    home: runtimeHome,
    exclude: [runtimeHome],
    userHome: fakeUserHome,
    rules: [{ name: 'r1', cwd: ruleRecordedRepo }],
    readdirImpl: customReaddir,
  });

  assert.equal(scanRes.truncated, false);
  assert.ok(epermInjected >= 1);
  assert.ok(scanRes.scanStats.skippedPermissionCount >= 1, 'EPERM 必须计入 skippedPermissionCount');
  const foundNames = scanRes.candidates.map(c => c.name).sort();
  assert.deepEqual(foundNames, [
    'claude-recorded',
    'codex-recorded',
    'deep-ok',
    'doc-agent',
    'mac-helper',
    'rule-recorded',
    'sibling-repo',
  ]);
  assert.equal(scanRes.candidates.some(c => c.name === 'already-in-nomoto'), false, '已纳入项目不得返回');
  assert.equal(scanRes.candidates.some(c => c.name === 'secret-desktop-repo'), false, '~/Desktop 必须硬排除');
  assert.equal(scanRes.candidates.some(c => c.name === 'ephemeral-tmp-repo'), false, '未配置临时目录必须排除');
  assert.equal(scanRes.candidates.some(c => c.name === 'too-deep-4'), false, '主目录安全目录超过深度 3 不得扫描');

  // 状态锁内零重扫：registerApprovedProjects 只用内存预解析真实路径校验，绝不在锁内调用目录遍历
  const pickedKeys = scanRes.candidates.slice(0, 2).map(c => c.candidateKey);
  let readdirCallsDuringRegister = 0;
  const regOutcome = await registerApprovedProjects(
    {
      roots: [configuredRoot],
      home: runtimeHome,
      exclude: [runtimeHome],
      readdirImpl: () => {
        readdirCallsDuringRegister += 1;
        throw new Error('禁止在 registerApprovedProjects 状态锁内遍历目录');
      },
    },
    pickedKeys,
    { source: 'imported', onlyCandidateKeys: true },
  );
  assert.equal(readdirCallsDuringRegister, 0, '状态锁内目录遍历次数必须严格为 0');
  assert.equal(regOutcome.added.length, 2);

  // > 400 目录硬预算截断：创建 420 个普通子目录，触发 MAX_SCAN_DIRS = 400 立即截断并返回 truncated: true
  const hugeRoot = path.join(workDir, 'huge-root');
  mkdirSync(hugeRoot, { recursive: true });
  for (let i = 0; i < 420; i += 1) {
    mkdirSync(path.join(hugeRoot, `dir-${String(i).padStart(3, '0')}`));
  }
  initRealRepo(path.join(hugeRoot, 'dir-001', 'early-repo'));
  const truncatedRes = scanProjectCandidates({
    roots: [hugeRoot],
    home: runtimeHome,
    exclude: [runtimeHome],
    userHome: null,
  });
  assert.equal(truncatedRes.truncated, true, '>400 目录必须立即截断返回 truncated: true');
  assert.ok(truncatedRes.scanStats.visitedDirs <= 400, `访问目录数不得超过 400，实际 ${truncatedRes.scanStats.visitedDirs}`);

  const shallowRoot = path.join(workDir, 'shallow-repos');
  for (let i = 0; i < 401; i += 1) {
    mkdirSync(path.join(shallowRoot, `repo-${i}`, '.git'), { recursive: true });
  }
  const shallowScan = scanProjectCandidates({ roots: [shallowRoot], home: runtimeHome, userHome: null });
  assert.equal(shallowScan.truncated, true, '找到 Git 标记的浅层仓库也须计入目录预算');
  assert.ok(shallowScan.scanStats.visitedDirs <= MAX_SCAN_DIRS);
  assert.ok(shallowScan.candidates.length < MAX_SCAN_DIRS);

  // 单飞复用：并发同源异步扫描共享同一在途 Promise，底层遍历仅执行 1 次
  let asyncDirReads = 0;
  const slowAsyncReaddir = async (target, opts) => {
    asyncDirReads += 1;
    await new Promise(r => setTimeout(r, 5));
    return readdirSync(target, opts);
  };
  const [sf1, sf2] = await Promise.all([
    scanProjectCandidatesSingleFlight({ roots: [configuredRoot], home: runtimeHome, exclude: [runtimeHome], userHome: null, asyncReaddirImpl: slowAsyncReaddir }),
    scanProjectCandidatesSingleFlight({ roots: [configuredRoot], home: runtimeHome, exclude: [runtimeHome], userHome: null, asyncReaddirImpl: slowAsyncReaddir }),
  ]);
  assert.deepEqual(sf1.candidates, sf2.candidates);
  assert.equal(asyncDirReads, 1, '并发同源单飞扫描只应读取根目录 1 次');

  const deadlineScan = await scanProjectCandidatesSingleFlight({
    roots: [configuredRoot],
    home: runtimeHome,
    userHome: null,
    asyncReaddirImpl: () => new Promise(() => {}),
  });
  assert.equal(deadlineScan.truncated, true);
  assert.equal(deadlineScan.scanStats.visitedDirs, 1, '慢目录达到时间上限后返回已有结果');

  // 登记表写入后立即发起的新扫描不得复用变更前的在途旧扫描快照
  const freshRepo = path.join(configuredRoot, 'fresh-import-race');
  initRealRepo(freshRepo);
  let releaseStaleScan;
  const staleGate = new Promise(resolve => { releaseStaleScan = resolve; });
  let gatedCalls = 0;
  const stalePromise = scanProjectCandidatesSingleFlight({
    roots: [configuredRoot],
    home: runtimeHome,
    exclude: [runtimeHome],
    userHome: null,
    asyncReaddirImpl: async (target, opts) => {
      gatedCalls += 1;
      await staleGate;
      return readdirSync(target, opts);
    },
  });
  const preKey = scanProjectCandidates({ roots: [configuredRoot], home: runtimeHome, exclude: [runtimeHome], userHome: null })
    .candidates.find(c => c.name === 'fresh-import-race')?.candidateKey;
  assert.ok(preKey);
  await registerApprovedProjects({ roots: [configuredRoot], home: runtimeHome, exclude: [runtimeHome] }, [preKey], { source: 'imported', onlyCandidateKeys: true });
  const postImportScanPromise = scanProjectCandidatesSingleFlight({
    roots: [configuredRoot],
    home: runtimeHome,
    exclude: [runtimeHome],
    userHome: null,
  });
  releaseStaleScan();
  const [, postImportScan] = await Promise.all([stalePromise, postImportScanPromise]);
  assert.equal(gatedCalls, 1);
  assert.equal(postImportScan.candidates.some(c => c.name === 'fresh-import-race'), false, '导入写入登记表后的新扫描不得复用变更前在途结果');
});

test('⑪ 设计基线 verifier：project-scan-local-import 四个交互标记全部命中且无禁用文案', async t => {
  const evidenceDir = tmp('ap-s2-design-ev-');
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'docs/design/2026-12-16-mac-notify-and-reliability/design-manifest.json'), 'utf8'));
  const result = await verifySurface2Design({
    worktree: ROOT,
    evidenceDir,
    contract: { surfaceIds: ['project-scan-local-import'] },
    designBaseline: { manifest },
  });
  assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
  assert.deepEqual(
    result.checks.map(c => [c.id, c.ok]),
    [
      ['click-scan-local-projects', true],
      ['multi-select-one-click-import', true],
      ['auto-wire-on-import', true],
      ['bounded-local-scan-budget', true],
    ],
  );
  assert.equal(result.captures.length, 8, '2 viewports × 4 states = 8 captures');
});

test('⑦ 软链接与带斜杠的规则路径归并进已登记项目 aliases，不产生重复项目', async t => {
  const runtimeHome = tmp('ap-alias-home-');
  const projectsRoot = tmp('ap-alias-root-');
  const outside = tmp('ap-alias-out-');
  t.after(() => { for (const d of [runtimeHome, projectsRoot, outside]) rmSync(d, { recursive: true, force: true }); });

  const realRepo = path.join(outside, 'g个人健康', 'health-service-core');
  initRealRepo(realRepo);
  const linkRepo = path.join(projectsRoot, 'health-service-core');
  symlinkSync(realRepo, linkRepo, 'dir');
  await ensureApprovedProjectsRegistry({ roots: [projectsRoot], home: runtimeHome, exclude: [runtimeHome] }, { rules: [{ name: 'init', cwd: linkRepo }] });
  invalidateProjectsCache();

  const rules = [
    { name: 'r-link', cwd: linkRepo },
    { name: 'r-slash', cwd: realRepo + '/' },
  ];
  const projects = discoverGitProjects({ roots: [projectsRoot], home: runtimeHome, exclude: [runtimeHome], rules });
  assert.equal(projects.length, 1, '软链接与带斜杠路径不得产生重复项目');
  assert.equal(projects[0].path, linkRepo);
  assert.ok(projects[0].aliases.includes(realRepo), `规则中的软链接真身路径应记入 aliases：${JSON.stringify(projects[0])}`);
});
