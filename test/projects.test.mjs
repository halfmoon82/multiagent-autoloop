import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { discoverGitProjects } from '../src/projects.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { listen, close } from './helpers.mjs';

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'projects-fixture-'));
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
