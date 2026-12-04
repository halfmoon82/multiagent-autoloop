import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { discoverGitProjects, findProject } from '../src/projects.mjs';
import { initSessionProject } from './session-project-fixture.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { listen, close } from './helpers.mjs';

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'projects-fixture-'));
  initSessionProject(path.join(root, 'alpha'));
  mkdirSync(path.join(root, 'plain-dir'));
  initSessionProject(path.join(root, '.hidden'));
  initSessionProject(path.join(root, 'node_modules', 'pkg'));
  initSessionProject(path.join(root, 'group', 'sub', 'beta'));
  initSessionProject(path.join(root, 'deep1', 'deep2', 'deep3', 'deep4', 'gamma'));
  return root;
}

test('discovers git repos under roots up to depth 4, skipping hidden and node_modules', () => {
  const root = fixture();
  const projects = discoverGitProjects({ roots: [root] });
  const names = projects.map(project => project.name);
  assert.deepEqual(names, ['alpha', 'beta']);
  assert.ok(projects.every(project => project.path.startsWith(root)));
  for (const project of projects) {
    const gitRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: project.path, encoding: 'utf8' }).trim();
    assert.equal(realpathSync.native(gitRoot), realpathSync.native(project.path));
  }
});

test('allows repos whose path contains whitespace', () => {
  const root = fixture();
  initSessionProject(path.join(root, 'my project'));
  const projects = discoverGitProjects({ roots: [root] });
  assert.ok(projects.some(project => project.name === 'my project'));
});

test('skips transient probe, rehearsal and workflow-state directories', () => {
  const root = fixture();
  for (const name of ['vibe-handoff-probe', 'vibe-rehearsal-r4', 'vga-fix-workflow-state', '旧库-待删-20261027']) initSessionProject(path.join(root, name));
  const projects = discoverGitProjects({ roots: [root] });
  for (const name of ['vibe-handoff-probe', 'vibe-rehearsal-r4', 'vga-fix-workflow-state', '旧库-待删-20261027']) assert.ok(!projects.some(project => project.name === name), name);
});

test('skips dated work directories and keeps distinct repos with the same name', () => {
  const root = fixture();
  initSessionProject(path.join(root, '2026-08-17', 'an-z', 'work', 'stale'));
  initSessionProject(path.join(root, 'holder', 'alpha'));
  const projects = discoverGitProjects({ roots: [root] });
  assert.ok(!projects.some(project => project.name === 'stale'));
  assert.deepEqual(projects.filter(project => project.name === 'alpha').map(project => project.path).sort(), [path.join(root, 'alpha'), path.join(root, 'holder', 'alpha')].sort());
});

test('keeps distinct Git repositories with the same basename and deduplicates canonical paths', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'projects-collisions-'));
  const first = path.join(root, 'one', 'repo');
  const second = path.join(root, 'two', 'repo');
  initSessionProject(first);
  initSessionProject(second);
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
  initSessionProject(path.join(root, 'spaced rule'));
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
    initSessionProject(real);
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

test('skips linked git worktrees, timestamped agent workspaces and the console runtime home', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'projects-worktree-'));
  try {
    const main = path.join(root, 'main-repo');
    initSessionProject(main);
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '--allow-empty', '-m', 'fixture'], { cwd: main });
    const worktree = path.join(root, 'main-repo-feature');
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--quiet', '--detach', worktree], { cwd: main });
    const submodule = path.join(root, 'with-sub');
    mkdirSync(path.join(root, '.metadata'));
    execFileSync('git', ['init', '--quiet', '--separate-git-dir', path.join(root, '.metadata', 'with-sub'), submodule]);
    initSessionProject(path.join(root, 'WorkBuddy AI', '2026-10-08-10-01-17', 'cloned'));
    const home = path.join(root, 'runtime-home');
    initSessionProject(path.join(home, 'app'));
    const projects = discoverGitProjects({ roots: [root], exclude: [home] });
    assert.deepEqual(projects.map(project => project.name), ['main-repo', 'with-sub']);
    const ruled = discoverGitProjects({ roots: [root], exclude: [home], rules: [{ name: 'r', cwd: worktree }] });
    assert.ok(ruled.some(project => project.path === worktree), '规则显式指向的 worktree 仍保留');
    assert.ok(discoverGitProjects({ roots: [worktree] }).some(project => project.path === worktree), '显式根目录的 worktree 保留');
    const lonely = mkdtempSync(path.join(tmpdir(), 'projects-lonely-'));
    const lonelyTree = path.join(lonely, 'checkout');
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--quiet', '--detach', lonelyTree], { cwd: main });
    assert.ok(discoverGitProjects({ roots: [lonely] }).some(project => project.path === lonelyTree), '主仓库不在列表时 worktree 照常列出');
    rmSync(lonely, { recursive: true, force: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
