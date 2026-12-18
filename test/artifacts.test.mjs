import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { listArtifacts, readArtifact, snapshotArtifacts, diffArtifactSnapshots } from '../src/artifacts.mjs';

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'artifacts-'));
  mkdirSync(path.join(root, 'docs', 'nested'), { recursive: true });
  writeFileSync(path.join(root, 'README.md'), '# 项目说明\n');
  writeFileSync(path.join(root, 'docs', 'report.md'), '# 报告\n');
  writeFileSync(path.join(root, 'docs', 'dashboard.html'), '<h1>看板</h1>');
  writeFileSync(path.join(root, 'docs', 'deep.txt'), '不是产物');
  mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(path.join(root, 'node_modules', 'pkg', 'readme.md'), '# 依赖文档\n');
  mkdirSync(path.join(root, '.worktrees', 'w1'), { recursive: true });
  writeFileSync(path.join(root, '.worktrees', 'w1', 'draft.md'), '# 草稿\n');
  mkdirSync(path.join(root, '.git'), { recursive: true });
  writeFileSync(path.join(root, '.git', 'note.md'), '# git\n');
  mkdirSync(path.join(root, 'd1', 'd2', 'd3'), { recursive: true });
  writeFileSync(path.join(root, 'd1', 'd2', 'd3', 'toodeep.md'), '# 太深\n');
  mkdirSync(path.join(root, '.hidden-dir'), { recursive: true });
  writeFileSync(path.join(root, '.hidden-dir', 'secret.md'), '# 秘密\n');
  writeFileSync(path.join(root, '.dotfile.md'), '# 点文件\n');
  return root;
}

test('listArtifacts finds md/html files within depth, excluding VCS/dependency/worktree dirs', () => {
  const root = fixture();
  const files = listArtifacts(root);
  const names = files.map(file => file.path).sort();
  assert.deepEqual(names, ['README.md', 'docs/dashboard.html', 'docs/report.md']);
  assert.ok(files.every(file => typeof file.size === 'number' && typeof file.at === 'string'));
});

test('listArtifacts with since keeps only files touched after session start, newest first', () => {
  const root = fixture();
  const old = new Date('2026-01-01T00:00:00Z');
  for (const rel of ['README.md', 'docs/report.md', 'docs/dashboard.html']) utimesSync(path.join(root, rel), old, old);
  writeFileSync(path.join(root, 'docs', 'session-plan.md'), '# 本会话计划\n');
  writeFileSync(path.join(root, 'summary.html'), '<p>本会话总结</p>');
  utimesSync(path.join(root, 'docs', 'session-plan.md'), new Date('2026-11-19T03:00:00Z'), new Date('2026-11-19T03:00:00Z'));
  utimesSync(path.join(root, 'summary.html'), new Date('2026-11-19T04:00:00Z'), new Date('2026-11-19T04:00:00Z'));
  const files = listArtifacts(root, { since: '2026-11-19T02:00:00.000Z' });
  assert.deepEqual(files.map(file => file.path), ['summary.html', 'docs/session-plan.md']);
});

test('readArtifact reads a file and rejects traversal, absolute escape and unknown extensions', () => {
  const root = fixture();
  const content = readArtifact(root, 'docs/report.md');
  assert.match(content.content, /# 报告/);
  assert.equal(content.name, 'report.md');
  assert.throws(() => readArtifact(root, '../outside.md'), /越界/);
  assert.throws(() => readArtifact(root, '/etc/passwd'), /越界/);
  assert.throws(() => readArtifact(root, 'docs/deep.txt'), /不支持/);
  assert.throws(() => readArtifact(root, 'missing.md'), /不存在/);
  // 符号链接逃逸同样被拒
  symlinkSync('/etc/passwd', path.join(root, 'docs', 'evil.md'));
  assert.throws(() => readArtifact(root, 'docs/evil.md'), /越界/);
});

import { resolveDownload, DOWNLOAD_EXTENSIONS, MAX_DOWNLOAD_BYTES } from '../src/artifacts.mjs';

function binFixture() {
  const root = fixture();
  mkdirSync(path.join(root, 'work', 'apk'), { recursive: true });
  writeFileSync(path.join(root, 'work', 'apk', 'app.apk'), Buffer.from([0x50, 0x4b, 3, 4]));
  writeFileSync(path.join(root, 'work', 'apk', 'app.apk.sha256'), 'abc  app.apk\n');
  writeFileSync(path.join(root, 'docs', 'shot.png'), Buffer.from([0x89, 0x50]));
  return root;
}

test('listArtifacts 默认只列文档（手机产物页口径不变），includeFiles 才带二进制交付物并标 kind', () => {
  const root = binFixture();
  assert.ok(listArtifacts(root).every(file => /\.(md|html)$/.test(file.path)), '默认口径不得出现 apk/png');
  const files = listArtifacts(root, { includeFiles: true });
  const byPath = Object.fromEntries(files.map(file => [file.path, file.kind]));
  assert.equal(byPath['work/apk/app.apk'], 'file');
  assert.equal(byPath['docs/shot.png'], 'file');
  assert.equal(byPath['docs/report.md'], 'doc');
  assert.equal(byPath['work/apk/app.apk.sha256'], 'file', '.sha256 作为安装包配套校验文件可下载');
  assert.equal(byPath['docs/deep.txt'], undefined, 'txt 仍不算产物');
});

test('resolveDownload 返回真实路径与大小，拒绝越界、符号链接逃逸、未知类型、过大文件', () => {
  const root = binFixture();
  const ok = resolveDownload(root, 'work/apk/app.apk');
  assert.equal(ok.name, 'app.apk');
  assert.equal(ok.size, 4);
  assert.throws(() => resolveDownload(root, '../outside.apk'), /越界/);
  assert.throws(() => resolveDownload(root, '/etc/hosts'), /越界/);
  assert.throws(() => resolveDownload(root, 'docs/deep.txt'), /不支持/);
  assert.throws(() => resolveDownload(root, 'missing.apk'), /不存在/);
  symlinkSync('/bin/ls', path.join(root, 'work', 'evil.apk'));
  assert.throws(() => resolveDownload(root, 'work/evil.apk'), /越界/);
  assert.throws(() => resolveDownload(root, 'work/apk/app.apk', { maxBytes: 3 }), /过大/);
  assert.ok(DOWNLOAD_EXTENSIONS.has('.apk') && MAX_DOWNLOAD_BYTES >= 100 * 1024 * 1024);
});

test('snapshotArtifacts 与 diffArtifactSnapshots 只报告快照后新增或改动的产物', () => {
  const root = fixture();
  const before = snapshotArtifacts(root);
  writeFileSync(path.join(root, 'docs', 'new.md'), '# 新报告\n');
  const touched = path.join(root, 'docs', 'report.md');
  writeFileSync(touched, '# 报告（修改后）\n');
  const later = new Date(Date.now() + 5000);
  utimesSync(touched, later, later);
  const after = snapshotArtifacts(root);
  const changed = diffArtifactSnapshots(before, after);
  assert.deepEqual(changed.map(file => file.path), ['docs/new.md', 'docs/report.md']);
  assert.ok(changed.every(file => file.kind === 'doc' && typeof file.at === 'string'));
  assert.deepEqual(diffArtifactSnapshots(after, after), [], '两次快照无变化时差异为空');
  assert.equal(after.has('node_modules/pkg/readme.md'), false, '依赖目录不进快照');
  assert.equal(after.has('.worktrees/w1/draft.md'), false, '工作区目录不进快照');
});

test('根级 hap/ 下 .hap/.app(单文件)/.sha256 发现与下载，拒绝目录型 macOS .app 与越界软链', async () => {
  const { readFileSync } = await import('node:fs');
  const { listSessionArtifacts, validateArtifactPath } = await import('../src/artifacts.mjs');
  const gitignore = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  assert.match(gitignore, /^\/hap\/\s*$/m, '.gitignore 须忽略根级 /hap/ 构建产物目录');

  const root = fixture();
  mkdirSync(path.join(root, 'hap'), { recursive: true });
  writeFileSync(path.join(root, 'hap', 'nomoto-harmony-1.0.0-arm64.hap'), Buffer.from([0x50, 0x4b, 3, 4, 1]));
  writeFileSync(path.join(root, 'hap', 'nomoto-harmony-1.0.0-arm64.hap.sha256'), `${'a'.repeat(64)}  nomoto-harmony-1.0.0-arm64.hap\n`);
  writeFileSync(path.join(root, 'hap', 'nomoto-harmony-1.0.0.app'), Buffer.from([0x50, 0x4b, 3, 4, 2]));
  // 目录型 macOS .app bundle（非单文件）必须被排除与拒绝
  mkdirSync(path.join(root, 'hap', 'NoMoToMac.app', 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(path.join(root, 'hap', 'NoMoToMac.app', 'Contents', 'MacOS', 'NoMoTo'), 'mach-o');

  const docsOnly = listArtifacts(root);
  assert.equal(docsOnly.some(f => f.path.startsWith('hap/')), false, '默认 includeFiles=false 不列出二进制包');

  const withFiles = listArtifacts(root, { includeFiles: true });
  const paths = withFiles.map(f => f.path);
  assert.ok(paths.includes('hap/nomoto-harmony-1.0.0-arm64.hap'));
  assert.ok(paths.includes('hap/nomoto-harmony-1.0.0-arm64.hap.sha256'));
  assert.ok(paths.includes('hap/nomoto-harmony-1.0.0.app'));
  assert.equal(paths.some(p => p.includes('NoMoToMac.app')), false, 'macOS .app 目录不得被当作单文件列出');

  assert.equal(resolveDownload(root, 'hap/nomoto-harmony-1.0.0-arm64.hap').size, 5);
  assert.equal(resolveDownload(root, 'hap/nomoto-harmony-1.0.0.app').size, 5);
  assert.ok(resolveDownload(root, 'hap/nomoto-harmony-1.0.0-arm64.hap.sha256').size > 64);
  assert.throws(() => resolveDownload(root, 'hap/NoMoToMac.app'), /不存在|不支持/);
  assert.throws(() => validateArtifactPath(root, 'hap/NoMoToMac.app', { includeFiles: true }), /不存在/);
  symlinkSync('/bin/ls', path.join(root, 'hap', 'escape.hap'));
  assert.throws(() => resolveDownload(root, 'hap/escape.hap'), /越界/);

  // 跨会话汇总 includeFiles: true 与 server.mjs includeFiles=1 透传
  const sessionList = [{ id: 'sess-hm', cwd: root, task: '构建鸿蒙包' }];
  assert.equal(listSessionArtifacts(sessionList).some(f => f.path.endsWith('.hap')), false);
  const aggregated = listSessionArtifacts(sessionList, { includeFiles: true });
  assert.ok(aggregated.some(f => f.path === 'hap/nomoto-harmony-1.0.0-arm64.hap' && f.kind === 'file' && f.sessionId === 'sess-hm'));
  assert.ok(aggregated.some(f => f.path === 'hap/nomoto-harmony-1.0.0-arm64.hap.sha256' && f.kind === 'file'));
});

test('server 跨会话产物/下载查询支持 includeFiles=1 透传 listSessionArtifacts 二进制汇总', async t => {
  const { rmSync, realpathSync } = await import('node:fs');
  const { createConsoleServer } = await import('../src/server.mjs');
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const { close, fakeHub, json, listen } = await import('./helpers.mjs');

  const runtimeRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'hm-art-srv-')));
  const projRoot = fixture();
  mkdirSync(path.join(projRoot, 'hap'), { recursive: true });
  writeFileSync(path.join(projRoot, 'hap', 'nomoto-harmony-2.3.1-arm64.hap'), Buffer.from('hap-binary'));
  writeFileSync(path.join(projRoot, 'hap', 'nomoto-harmony-2.3.1-arm64.hap.sha256'), `${'b'.repeat(64)}  nomoto-harmony-2.3.1-arm64.hap\n`);
  writeFileSync(path.join(runtimeRoot, 'rules.json'), JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [], spending: {}, totals: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(runtimeRoot, 'device-auth.json') });
  const sessions = {
    async list() { return [{ id: 's-hm-1', cwd: projRoot, title: '打包 Pura X Max 安装包' }]; },
    async listArchived() { return []; },
    dispose() {},
  };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root: runtimeRoot,
    rulesFile: path.join(runtimeRoot, 'rules.json'), deviceAuth,
  }, sessions);
  const baseUrl = await listen(server);
  t.after(async () => {
    await close(server);
    await close(hub.server);
    rmSync(runtimeRoot, { recursive: true, force: true });
    rmSync(projRoot, { recursive: true, force: true });
  });

  const docsRes = await fetch(`${baseUrl}/api/artifacts`);
  assert.equal(docsRes.status, 200);
  const docsBody = await docsRes.json();
  assert.equal(docsBody.files.some(f => f.path.endsWith('.hap')), false, '默认不含二进制包');

  const binRes = await fetch(`${baseUrl}/api/artifacts?includeFiles=1`);
  assert.equal(binRes.status, 200);
  const binBody = await binRes.json();
  assert.ok(binBody.files.some(f => f.path === 'hap/nomoto-harmony-2.3.1-arm64.hap' && f.kind === 'file'));
  assert.ok(binBody.files.some(f => f.path === 'hap/nomoto-harmony-2.3.1-arm64.hap.sha256' && f.kind === 'file'));

  const bound = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Pura', platform: 'HarmonyOS NEXT' });
  const mobRes = await fetch(`${baseUrl}/api/mobile/artifacts?includeFiles=1`, {
    headers: { 'x-device-token': bound.deviceToken },
  });
  assert.equal(mobRes.status, 200);
  const mobBody = await mobRes.json();
  assert.ok(mobBody.files.some(f => f.path === 'hap/nomoto-harmony-2.3.1-arm64.hap' && f.sessionId === 's-hm-1'));
});
