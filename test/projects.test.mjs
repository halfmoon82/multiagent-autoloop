import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { APPROVED_PROJECTS_FILE, discoverGitProjects, ensureApprovedProjectsRegistry, findProject, invalidateProjectsCache } from '../src/projects.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { listen, close } from './helpers.mjs';

const tempDirs = [];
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
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'projects-fixture-'));
  tempDirs.push(root);
  mkdirSync(path.join(root, 'alpha', '.git'), { recursive: true });
  mkdirSync(path.join(root, 'plain-dir'));
  mkdirSync(path.join(root, '.hidden', '.git'), { recursive: true });
  mkdirSync(path.join(root, 'node_modules', 'pkg', '.git'), { recursive: true });
  mkdirSync(path.join(root, 'group', 'sub', 'beta', '.git'), { recursive: true });
  mkdirSync(path.join(root, 'deep1', 'deep2', 'deep3', 'deep4', 'gamma', '.git'), { recursive: true });
  return root;
}

test('discovers git repos under roots up to depth 4, skipping hidden and node_modules', () => {
  const root = fixture();
  const projects = discoverGitProjects({ roots: [root] });
  const names = projects.map(project => project.name);
  assert.deepEqual(names, ['alpha', 'beta']);
  assert.ok(projects.every(project => project.path.startsWith(root)));
});

test('allows repos whose path contains whitespace', () => {
  const root = fixture();
  mkdirSync(path.join(root, 'my project', '.git'), { recursive: true });
  const projects = discoverGitProjects({ roots: [root] });
  assert.ok(projects.some(project => project.name === 'my project'));
});

test('skips transient probe, rehearsal and workflow-state directories', () => {
  const root = fixture();
  for (const name of ['vibe-handoff-probe', 'vibe-rehearsal-r4', 'vga-fix-workflow-state', '旧库-待删-20261027']) mkdirSync(path.join(root, name, '.git'), { recursive: true });
  const projects = discoverGitProjects({ roots: [root] });
  for (const name of ['vibe-handoff-probe', 'vibe-rehearsal-r4', 'vga-fix-workflow-state', '旧库-待删-20261027']) assert.ok(!projects.some(project => project.name === name), name);
});

test('skips dated work directories and keeps distinct repos with the same name', () => {
  const root = fixture();
  mkdirSync(path.join(root, '2026-08-17', 'an-z', 'work', 'stale', '.git'), { recursive: true });
  mkdirSync(path.join(root, 'holder', 'alpha', '.git'), { recursive: true });
  const projects = discoverGitProjects({ roots: [root] });
  assert.ok(!projects.some(project => project.name === 'stale'));
  assert.deepEqual(projects.filter(project => project.name === 'alpha').map(project => project.path).sort(), [path.join(root, 'alpha'), path.join(root, 'holder', 'alpha')].sort());
});

test('keeps distinct Git repositories with the same basename and deduplicates canonical paths', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'projects-collisions-'));
  const first = path.join(root, 'one', 'repo');
  const second = path.join(root, 'two', 'repo');
  mkdirSync(path.join(first, '.git'), { recursive: true });
  mkdirSync(path.join(second, '.git'), { recursive: true });
  try {
    const projects = discoverGitProjects({ roots: [root, path.join(root, 'one')] });
    assert.deepEqual(projects.filter(project => project.name === 'repo').map(project => project.path).sort(), [first, second].sort());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('merges rule workdirs that are git repos even without roots', () => {
  const root = fixture();
  const projects = discoverGitProjects({ roots: [], rules: [{ name: 'r1', cwd: path.join(root, 'plain-dir') }, { name: 'r2', cwd: path.join(root, 'alpha') }] });
  assert.deepEqual(projects.map(project => project.name), ['alpha']);
});

test('merges rule workdirs whose path contains whitespace', () => {
  const root = fixture();
  mkdirSync(path.join(root, 'spaced rule', '.git'), { recursive: true });
  const projects = discoverGitProjects({ roots: [], rules: [{ name: 'spaced', cwd: path.join(root, 'spaced rule') }] });
  assert.deepEqual(projects.map(project => project.name), ['spaced rule']);
});

test('GET /api/projects lists discovered git projects', async () => {
  const root = fixture();
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const config = { hubUrl: 'http://127.0.0.1:1', ownerKey: 'server-secret', host: '127.0.0.1', projectRoots: [root], rulesFile };
  const server = createConsoleServer(config, { list: async () => [], start: async () => { throw new Error('unused'); }, close: async () => { throw new Error('unused'); } });
  const url = await listen(server);
  try {
    const response = await fetch(`${url}/api/projects`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.projects.map(project => project.name), ['alpha', 'beta']);
  } finally { await close(server); }
});

test('lists one project per real directory: symlinked or moved paths become aliases, rule path stays primary', async () => {
  const { symlinkSync } = await import('node:fs');
  const root = mkdtempSync(path.join(tmpdir(), 'projects-alias-'));
  try {
    const real = path.join(root, 'moved', 'app');
    mkdirSync(path.join(real, '.git'), { recursive: true });
    const link = path.join(root, 'desk-app');
    symlinkSync(real, link, 'dir');
    const projects = discoverGitProjects({ roots: [root], rules: [{ name: 'r', cwd: link }] });
    const apps = projects.filter(project => project.name === 'desk-app' || project.name === 'app');
    assert.equal(apps.length, 1);
    assert.equal(apps[0].path, link);
    assert.deepEqual(apps[0].aliases, [real]);
    assert.equal(findProject(projects, real), apps[0]);
    assert.equal(findProject(projects, link), apps[0]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('skips linked git worktrees, timestamped agent workspaces and the console runtime home', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'projects-worktree-'));
  try {
    const main = path.join(root, 'main-repo');
    mkdirSync(path.join(main, '.git', 'worktrees', 'feature'), { recursive: true });
    const worktree = path.join(root, 'main-repo-feature');
    mkdirSync(worktree);
    writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'feature')}\n`);
    const submodule = path.join(root, 'with-sub');
    mkdirSync(submodule);
    writeFileSync(path.join(submodule, '.git'), 'gitdir: ../other/.git/modules/with-sub\n');
    mkdirSync(path.join(root, 'WorkBuddy AI', '2026-10-08-10-01-17', 'cloned', '.git'), { recursive: true });
    const home = path.join(root, 'runtime-home');
    mkdirSync(path.join(home, 'app', '.git'), { recursive: true });
    const projects = discoverGitProjects({ roots: [root], exclude: [home] });
    assert.deepEqual(projects.map(project => project.name), ['main-repo', 'with-sub']);
    assert.equal(existsSync(path.join(home, APPROVED_PROJECTS_FILE)), false, '只读发现不落盘 approved-projects.json');
    // 一次性升级迁移写入 runtime-home/approved-projects.json 后，新增规则 cwd、.worktrees 与临时 git 仓库均不再自动并入列表
    await ensureApprovedProjectsRegistry({ roots: [root], exclude: [home] });
    assert.equal(existsSync(path.join(home, APPROVED_PROJECTS_FILE)), true);
    mkdirSync(path.join(root, 'agent-temp-repo', '.git'), { recursive: true });
    const ruleRepo = path.join(root, 'unapproved-rule-repo');
    mkdirSync(path.join(ruleRepo, '.git'), { recursive: true });
    const ruled = discoverGitProjects({
      roots: [root],
      exclude: [home],
      rules: [{ name: 'r-wt', cwd: worktree }, { name: 'r-new', cwd: ruleRepo }],
    });
    assert.deepEqual(ruled.map(project => project.name), ['main-repo', 'with-sub'], '登记表落盘后不再自动并入新仓库、规则 cwd 或 .worktrees');
    assert.ok(discoverGitProjects({ roots: [worktree] }).some(project => project.path === worktree), '显式根目录的 worktree 保留');
    const lonely = mkdtempSync(path.join(tmpdir(), 'projects-lonely-'));
    const lonelyTree = path.join(lonely, 'checkout');
    mkdirSync(lonelyTree);
    writeFileSync(path.join(lonelyTree, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'feature')}\n`);
    assert.ok(discoverGitProjects({ roots: [lonely] }).some(project => project.path === lonelyTree), '主仓库不在列表时 worktree 照常列出');
    rmSync(lonely, { recursive: true, force: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('isolates explicit no-home discovery and rootless console server when AGENT_AUTOLOOP_HOME already has approved-projects.json', async () => {
  const root = fixture();
  const foreignHome = mkdtempSync(path.join(tmpdir(), 'projects-foreign-home-'));
  const foreignRoot = mkdtempSync(path.join(tmpdir(), 'projects-foreign-repos-'));
  tempDirs.push(foreignHome, foreignRoot);
  const foreignRepo = path.join(foreignRoot, 'foreign-approved');
  mkdirSync(path.join(foreignRepo, '.git'), { recursive: true });
  const registryPath = path.join(foreignHome, APPROVED_PROJECTS_FILE);
  const initialRegistry = `${JSON.stringify({
    schema: 1,
    updatedAt: '2026-12-15T00:00:00.000Z',
    projects: [{ path: foreignRepo, name: 'foreign-approved', aliases: [], source: 'migrated', addedAt: '2026-12-15T00:00:00.000Z' }],
    removed: [path.join(root, 'alpha')],
  }, null, 2)}\n`;
  writeFileSync(registryPath, initialRegistry, { mode: 0o600 });
  process.env.AGENT_AUTOLOOP_HOME = foreignHome;

  assert.deepEqual(
    discoverGitProjects({ roots: [root] }).map(project => project.name),
    ['foreign-approved'],
    '未传 home/root/exclude 时默认回退读取 AGENT_AUTOLOOP_HOME 登记表',
  );
  assert.deepEqual(
    discoverGitProjects({ roots: [root], exclude: [] }).map(project => project.name),
    ['alpha', 'beta'],
    '显式 exclude: [] 不得回退读取 AGENT_AUTOLOOP_HOME 登记表',
  );
  assert.deepEqual(
    discoverGitProjects({ roots: [root], home: null }).map(project => project.name),
    ['alpha', 'beta'],
    '显式 home: null 不得回退读取 AGENT_AUTOLOOP_HOME 登记表',
  );

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const server = createConsoleServer(
    { hubUrl: 'http://127.0.0.1:1', ownerKey: 'server-secret', host: '127.0.0.1', projectRoots: [root], rulesFile },
    { list: async () => [], start: async () => { throw new Error('unused'); }, close: async () => { throw new Error('unused'); } },
  );
  const url = await listen(server);
  try {
    const res = await fetch(`${url}/api/projects`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.projects.map(project => project.name), ['alpha', 'beta']);
    assert.deepEqual(body.excludedProjects, []);

    const candRes = await fetch(`${url}/api/projects/candidates`);
    assert.equal(candRes.status, 200);
    const candBody = await candRes.json();
    assert.deepEqual(candBody.candidates.map(item => item.name), ['alpha', 'beta']);
    assert.ok(candBody.candidates.every(item => item.alreadyRegistered === false));

    const removeRes = await fetch(`${url}/api/projects/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-request': '1' },
      body: JSON.stringify({ project: path.join(root, 'alpha') }),
    });
    assert.equal(removeRes.status, 503);
    assert.equal(readFileSync(registryPath, 'utf8'), initialRegistry, '无 config.root 的服务端不得改写外部 AGENT_AUTOLOOP_HOME 登记表');
  } finally {
    await close(server);
  }
});
