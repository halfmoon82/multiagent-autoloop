import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, utimesSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { listArtifacts, readArtifact, snapshotArtifacts, diffArtifactSnapshots } from '../src/artifacts.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';
import { fixtureProject } from './session-project-fixture.mjs';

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

test('listArtifacts 深度 3 内列出所有文件类型（不再按扩展名白名单过滤），排除隐藏/VCS/依赖/worktree 目录', () => {
  const root = fixture();
  const files = listArtifacts(root);
  const names = files.map(file => file.path).sort();
  assert.deepEqual(names, ['README.md', 'docs/dashboard.html', 'docs/deep.txt', 'docs/report.md']);
  assert.ok(files.every(file => typeof file.size === 'number' && typeof file.at === 'string'));
});

test('listArtifacts with since keeps only files touched after session start, newest first', () => {
  const root = fixture();
  const old = new Date('2026-01-01T00:00:00Z');
  for (const rel of ['README.md', 'docs/report.md', 'docs/dashboard.html', 'docs/deep.txt']) utimesSync(path.join(root, rel), old, old);
  writeFileSync(path.join(root, 'docs', 'session-plan.md'), '# 本会话计划\n');
  writeFileSync(path.join(root, 'summary.html'), '<p>本会话总结</p>');
  utimesSync(path.join(root, 'docs', 'session-plan.md'), new Date('2026-11-19T03:00:00Z'), new Date('2026-11-19T03:00:00Z'));
  utimesSync(path.join(root, 'summary.html'), new Date('2026-11-19T04:00:00Z'), new Date('2026-11-19T04:00:00Z'));
  const files = listArtifacts(root, { since: '2026-11-19T02:00:00.000Z' });
  assert.deepEqual(files.map(file => file.path), ['summary.html', 'docs/session-plan.md']);
});

test('readArtifact 读取任意文本文件（含 .txt 纯文本回退），拒绝越界、绝对路径逃逸与二进制文件', () => {
  const root = fixture();
  const content = readArtifact(root, 'docs/report.md');
  assert.match(content.content, /# 报告/);
  assert.equal(content.name, 'report.md');
  const txt = readArtifact(root, 'docs/deep.txt');
  assert.equal(txt.content, '不是产物');
  assert.equal(txt.name, 'deep.txt');
  // 含 NUL 字节的二进制文件不支持文本读取
  writeFileSync(path.join(root, 'docs', 'blob.bin'), Buffer.from([0x50, 0x41, 0x52, 0x31, 0x00, 0x01]));
  assert.throws(() => readArtifact(root, 'docs/blob.bin'), /不支持/);
  assert.throws(() => readArtifact(root, '../outside.md'), /越界/);
  assert.throws(() => readArtifact(root, '/etc/passwd'), /越界/);
  assert.throws(() => readArtifact(root, 'missing.md'), /不存在/);
  // 符号链接逃逸同样被拒
  symlinkSync('/etc/passwd', path.join(root, 'docs', 'evil.md'));
  assert.throws(() => readArtifact(root, 'docs/evil.md'), /越界/);
});

import {
  resolveDownload,
  validateArtifactPath,
  registerSessionArtifact,
  resolveSessionArtifacts,
  DOWNLOAD_EXTENSIONS,
  MAX_DOWNLOAD_BYTES,
  MAX_FILES,
  MAX_DEPTH,
} from '../src/artifacts.mjs';

function binFixture() {
  const root = fixture();
  mkdirSync(path.join(root, 'work', 'apk'), { recursive: true });
  writeFileSync(path.join(root, 'work', 'apk', 'app.apk'), Buffer.from([0x50, 0x4b, 3, 4]));
  writeFileSync(path.join(root, 'work', 'apk', 'app.apk.sha256'), 'abc  app.apk\n');
  writeFileSync(path.join(root, 'docs', 'shot.png'), Buffer.from([0x89, 0x50]));
  // 全类型产物：parquet / exe / mp3 / 无扩展名 Makefile 也须被发现
  writeFileSync(path.join(root, 'work', 'data.parquet'), Buffer.from([0x50, 0x41, 0x52, 0x31]));
  writeFileSync(path.join(root, 'work', 'tool.exe'), Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
  writeFileSync(path.join(root, 'docs', 'voice.mp3'), Buffer.from([0x49, 0x44, 0x33]));
  writeFileSync(path.join(root, 'Makefile'), 'all:\n\techo build\n');
  return root;
}

test('listArtifacts 不再按扩展名白名单过滤：apk/png/parquet/exe/mp3/无扩展名与 txt 均可列出并标 kind', () => {
  const root = binFixture();
  const files = listArtifacts(root);
  const byPath = Object.fromEntries(files.map(file => [file.path, file]));
  assert.equal(byPath['work/apk/app.apk'].kind, 'file');
  assert.equal(byPath['docs/shot.png'].kind, 'file');
  assert.equal(byPath['work/data.parquet'].kind, 'file');
  assert.equal(byPath['work/tool.exe'].kind, 'file');
  assert.equal(byPath['docs/voice.mp3'].kind, 'file');
  assert.equal(byPath['Makefile'].kind, 'file', '无扩展名文件同样算产物');
  assert.equal(byPath['docs/report.md'].kind, 'doc');
  assert.equal(byPath['work/apk/app.apk.sha256'].kind, 'file', '.sha256 作为安装包配套校验文件可下载');
  assert.ok(byPath['docs/deep.txt'], 'txt 也是产物（全类型口径）');
});

test('snapshotArtifacts 与 validateArtifactPath 与 registerSessionArtifact 接受 parquet/exe/mp3/无扩展名文件', () => {
  const root = binFixture();
  const snap = snapshotArtifacts(root);
  for (const rel of ['work/data.parquet', 'work/tool.exe', 'docs/voice.mp3', 'Makefile', 'docs/deep.txt']) {
    assert.ok(snap.has(rel), `快照须包含 ${rel}`);
    const ok = validateArtifactPath(root, rel);
    assert.ok(ok, `${rel} 须通过 validateArtifactPath`);
  }
  const regRoot = mkdtempSync(path.join(tmpdir(), 'artifacts-reg-'));
  for (const rel of ['work/data.parquet', 'work/tool.exe', 'docs/voice.mp3', 'Makefile']) {
    const entry = registerSessionArtifact({ root: regRoot, sessionId: 'sess-types', cwd: root, path: rel });
    assert.equal(entry.path, rel, `${rel} 须可显式登记`);
    assert.equal(entry.explicit, true);
  }
  assert.equal(resolveDownload(root, 'work/data.parquet').size, 4);
  assert.equal(resolveDownload(root, 'work/tool.exe').size, 4);
  assert.equal(resolveDownload(root, 'docs/voice.mp3').size, 3);
  assert.ok(resolveDownload(root, 'Makefile').size > 0);
  assert.equal(resolveDownload(root, 'docs/deep.txt').name, 'deep.txt');
});

test('resolveDownload 返回真实路径与大小，拒绝越界、符号链接逃逸、隐藏/排除/超深与过大文件，放行全类型', () => {
  const root = binFixture();
  const ok = resolveDownload(root, 'work/apk/app.apk');
  assert.equal(ok.name, 'app.apk');
  assert.equal(ok.size, 4);
  assert.equal(resolveDownload(root, 'docs/deep.txt').name, 'deep.txt');
  assert.throws(() => resolveDownload(root, '../outside.apk'), /越界/);
  assert.throws(() => resolveDownload(root, '/etc/hosts'), /越界/);
  assert.throws(() => resolveDownload(root, 'missing.apk'), /不存在/);
  symlinkSync('/bin/ls', path.join(root, 'work', 'evil.apk'));
  assert.throws(() => resolveDownload(root, 'work/evil.apk'), /越界/);
  assert.throws(() => resolveDownload(root, 'work/apk/app.apk', { maxBytes: 3 }), /过大/);
  assert.ok(DOWNLOAD_EXTENSIONS.has('.apk') && MAX_DOWNLOAD_BYTES === Number.POSITIVE_INFINITY, '下载不设大小上限');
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

  const allListed = listArtifacts(root);
  assert.ok(allListed.some(f => f.path === 'hap/nomoto-harmony-1.0.0-arm64.hap'), '全类型口径下默认列表同样包含 .hap');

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

  // 跨会话汇总全类型口径：不再按白名单过滤 .hap/.sha256
  const sessionList = [{ id: 'sess-hm', cwd: root, task: '构建鸿蒙包' }];
  assert.ok(listSessionArtifacts(sessionList).some(f => f.path === 'hap/nomoto-harmony-1.0.0-arm64.hap'));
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

  const allRes = await fetch(`${baseUrl}/api/artifacts`);
  assert.equal(allRes.status, 200);
  const allBody = await allRes.json();
  assert.ok(allBody.files.some(f => f.path === 'hap/nomoto-harmony-2.3.1-arm64.hap'), '全类型口径下 /api/artifacts 默认列出 .hap');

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

test('五处资格判断统一：隐藏/排除目录/超深/符号链接/macOS .app 目录在扫描、快照、登记、读取、下载全部拒绝', () => {
  const root = binFixture();
  writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
  mkdirSync(path.join(root, 'hap', 'MacApp.app', 'Contents'), { recursive: true });
  writeFileSync(path.join(root, 'hap', 'MacApp.app', 'Contents', 'Info.plist'), '<plist/>');
  symlinkSync(path.join(root, 'README.md'), path.join(root, 'docs', 'link.md'));

  const listed = new Set(listArtifacts(root).map(f => f.path));
  const snap = snapshotArtifacts(root);
  const forbidden = [
    '.env',
    '.dotfile.md',
    '.hidden-dir/secret.md',
    'node_modules/pkg/readme.md',
    '.worktrees/w1/draft.md',
    '.git/note.md',
    'd1/d2/d3/toodeep.md',
    'docs/link.md',
    'hap/MacApp.app',
    'hap/MacApp.app/Contents/Info.plist',
  ];
  for (const rel of forbidden) {
    assert.equal(listed.has(rel), false, `listArtifacts 不得列出 ${rel}`);
    assert.equal(snap.has(rel), false, `snapshotArtifacts 不得收录 ${rel}`);
    assert.throws(() => validateArtifactPath(root, rel), /越界|深度|隐藏|排除|不允许|不存在|符号链接/, `validateArtifactPath 须拒绝 ${rel}`);
    assert.throws(() => readArtifact(root, rel), /越界|深度|隐藏|排除|不允许|不存在|符号链接/, `readArtifact 须拒绝 ${rel}`);
    assert.throws(() => resolveDownload(root, rel), /越界|深度|隐藏|排除|不允许|不存在|符号链接/, `resolveDownload 须拒绝 ${rel}`);
  }
  // 无扩展名纯文本文件支持 readArtifact 纯文本预览回退
  const makefile = readArtifact(root, 'Makefile');
  assert.match(makefile.content, /echo build/);
});

test('先归属过滤、再显式交付优先排序、最后截断 50 项；共享目录下并行会话互不串产物', async () => {
  const { listSessionArtifacts } = await import('../src/artifacts.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'artifacts-order-'));
  const regRoot = mkdtempSync(path.join(tmpdir(), 'artifacts-order-reg-'));
  mkdirSync(path.join(root, 'out'), { recursive: true });

  // 显式交付物时间更早，再写入 55 个更新时间更晚的普通产物
  const explicitRel = 'out/explicit-delivery.parquet';
  writeFileSync(path.join(root, explicitRel), Buffer.from([0x50, 0x41, 0x52, 0x31]));
  const older = new Date('2026-12-01T00:00:00Z');
  utimesSync(path.join(root, explicitRel), older, older);
  registerSessionArtifact({ root: regRoot, sessionId: 'sess-50', cwd: root, path: explicitRel, label: '显式交付', at: older.toISOString() });

  const tracked = [];
  for (let i = 1; i <= 55; i += 1) {
    const rel = `out/item-${String(i).padStart(2, '0')}.bin`;
    writeFileSync(path.join(root, rel), `data-${i}`);
    const t = new Date(Date.parse('2026-12-20T00:00:00Z') + i * 1000);
    utimesSync(path.join(root, rel), t, t);
    tracked.push({ path: rel, size: 7, at: t.toISOString(), kind: 'file' });
  }

  const resolved = resolveSessionArtifacts({
    session: { id: 'sess-50', cwd: root, artifacts: tracked },
    root: regRoot,
  });
  assert.equal(resolved.length, MAX_FILES, '最终截断到 50 项');
  assert.equal(resolved[0].path, explicitRel, '超过 50 项时显式交付排在最前，不被挤出');
  assert.equal(resolved[0].explicit, true);
  assert.equal(resolved[1].path, 'out/item-55.bin', '其余按修改时间倒序保留最新');

  // 旧会话（无 artifacts 数组，走回退扫描）：先按 since 归属过滤，再排序，最后截断 50
  const fallback = listArtifacts(root, { since: '2026-12-20T00:00:10Z' });
  assert.equal(fallback.length, 46, '先按 since 过滤掉早于起点项，剩余 46 项全部保留');
  assert.equal(fallback[0].path, 'out/item-55.bin', '先排序后截断，最新项排最前');

  // 共享目录下两个并行会话互不串产物（含 .parquet/.exe/.mp3/无扩展名）
  writeFileSync(path.join(root, 'a.parquet'), 'p');
  writeFileSync(path.join(root, 'b.exe'), 'e');
  writeFileSync(path.join(root, 'c.mp3'), 'm');
  writeFileSync(path.join(root, 'README'), 'r');
  const nowIso = new Date().toISOString();
  const sA = { id: 's-a', cwd: root, task: 'A', artifacts: [{ path: 'a.parquet', at: nowIso }, { path: 'README', at: nowIso }] };
  const sB = { id: 's-b', cwd: root, task: 'B', artifacts: [{ path: 'b.exe', at: nowIso }, { path: 'c.mp3', at: nowIso }] };
  const listA = resolveSessionArtifacts({ session: sA, root: regRoot });
  const listB = resolveSessionArtifacts({ session: sB, root: regRoot });
  assert.deepEqual(listA.map(f => f.path).sort(), ['README', 'a.parquet']);
  assert.deepEqual(listB.map(f => f.path).sort(), ['b.exe', 'c.mp3']);
  assert.equal(listA.some(f => f.path === 'b.exe' || f.path === 'c.mp3'), false);
  assert.equal(listB.some(f => f.path === 'a.parquet' || f.path === 'README'), false);

  const cross = listSessionArtifacts([
    { id: 'sess-50', cwd: root, task: '显式', artifacts: tracked },
    sA,
  ], { root: regRoot });
  assert.equal(cross.length, MAX_FILES);
  assert.equal(cross[0].path, explicitRel, '跨会话汇总同样显式交付优先');
});

test('默认配置下 >300MB 稀疏大文件可列出、不标超限、resolveDownload 放行', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'artifacts-big-'));
  const big = path.join(root, 'movie.mp4');
  writeFileSync(big, '');
  truncateSync(big, 301 * 1024 * 1024);
  const item = listArtifacts(root).find(f => f.path === 'movie.mp4');
  assert.ok(item, '大文件被列出');
  assert.equal(item.overDownloadLimit, false);
  assert.equal(resolveDownload(root, 'movie.mp4').size, 301 * 1024 * 1024);
});

test('超下载上限文件照常列出并标 overDownloadLimit，resolveDownload 拒绝下载', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'artifacts-limit-'));
  writeFileSync(path.join(root, 'small.parquet'), '1234');
  writeFileSync(path.join(root, 'huge.bin'), Buffer.alloc(32, 0x41));
  const listed = listArtifacts(root, { maxDownloadBytes: 10 });
  const byPath = Object.fromEntries(listed.map(f => [f.path, f]));
  assert.equal(byPath['small.parquet'].overDownloadLimit, false);
  assert.equal(byPath['huge.bin'].overDownloadLimit, true, '超限文件照常列出并标 overDownloadLimit');
  const snap = snapshotArtifacts(root, { maxDownloadBytes: 10 });
  assert.equal(snap.get('huge.bin').overDownloadLimit, true);
  assert.equal(snap.get('small.parquet').overDownloadLimit, false);
  const resolved = resolveSessionArtifacts({
    session: { id: 's-lim', cwd: root, artifacts: [{ path: 'huge.bin' }, { path: 'small.parquet' }] },
    maxDownloadBytes: 10,
  });
  assert.equal(resolved.find(f => f.path === 'huge.bin').overDownloadLimit, true);
  assert.equal(resolved.find(f => f.path === 'small.parquet').overDownloadLimit, false);
  assert.throws(() => resolveDownload(root, 'huge.bin', { maxBytes: 10 }), /过大/);
});

test('共享工作目录里的两条会话只能直接读取和下载各自的产物', async () => {
  const root = binFixture();
  const manager = new SchedulingSessionManager({ cwd: root, hubScheduling: false });
  const legacyStart = '2026-12-01T00:00:00Z';
  manager.sessions.set('one', { id: 'one', cwd: root, artifacts: [{ path: 'Makefile' }] });
  manager.sessions.set('two', { id: 'two', cwd: root, artifacts: [{ path: 'work/tool.exe' }] });
  manager.sessions.set('legacy', { id: 'legacy', cwd: root, startedAt: legacyStart });
  utimesSync(path.join(root, 'README.md'), new Date('2026-01-01'), new Date('2026-01-01'));
  assert.equal((await manager.readSessionArtifact('one', 'Makefile')).name, 'Makefile');
  assert.equal((await manager.resolveSessionDownload('two', 'work/tool.exe')).size, 4);
  await assert.rejects(manager.readSessionArtifact('two', 'Makefile'), { status: 404 });
  await assert.rejects(manager.resolveSessionDownload('one', 'work/tool.exe'), { status: 404 });
  assert.deepEqual(await manager.listSessionArtifacts('legacy'), [], '共享目录没有会话清单时，不回退至整个目录');
  await assert.rejects(manager.resolveSessionDownload('legacy', 'work/tool.exe'), { status: 404 });
  manager.sessions.delete('one');
  manager.sessions.delete('two');
  await assert.rejects(manager.resolveSessionDownload('legacy', 'README.md'), { status: 404 });
  assert.equal((await manager.resolveSessionDownload('legacy', 'Makefile')).name, 'Makefile');
});

test('共享目录的同名文件被另一会话更新后，旧会话不再列出或读取新版本', async () => {
  const root = fixture();
  const file = 'docs/report.md';
  const manager = new SchedulingSessionManager({ cwd: root, hubScheduling: false });
  manager.sessions.set('first', { id: 'first', cwd: root, artifacts: [{ path: file, ...snapshotArtifacts(root).get(file) }] });
  assert.deepEqual((await manager.listSessionArtifacts('first')).map(item => item.path), [file]);

  writeFileSync(path.join(root, file), '# 第二个会话的新版本\n');
  manager.sessions.set('second', { id: 'second', cwd: root, artifacts: [{ path: file, ...snapshotArtifacts(root).get(file) }] });
  assert.deepEqual(await manager.listSessionArtifacts('first'), []);
  await assert.rejects(manager.readSessionArtifact('first', file), { status: 404 });
  await assert.rejects(manager.resolveSessionDownload('first', file), { status: 404 });
  assert.equal((await manager.readSessionArtifact('second', file)).content, '# 第二个会话的新版本\n');
});

test('显式登记后同名文件被另一会话更新，旧登记不能读取或下载新版本', async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'artifact-shared-explicit-'));
  const root = mkdtempSync(path.join(tmpdir(), 'artifact-shared-registry-'));
  const manager = new SchedulingSessionManager({ hubScheduling: false, archiveRoot: root });
  t.after(() => { manager.dispose(); rmSync(cwd, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const file = 'delivery';
  const target = path.join(cwd, file);
  manager.sessions.set('first', { id: 'first', cwd, artifacts: [] });
  manager.sessions.set('second', { id: 'second', cwd, artifacts: [] });
  writeFileSync(target, '旧文件');
  registerSessionArtifact({ root, sessionId: 'first', cwd, path: file });
  writeFileSync(target, '新会话的文件');
  registerSessionArtifact({ root, sessionId: 'second', cwd, path: file });
  assert.deepEqual(await manager.listSessionArtifacts('first'), []);
  await assert.rejects(manager.readSessionArtifact('first', file), { status: 404 });
  await assert.rejects(manager.resolveSessionDownload('first', file), { status: 404 });
  assert.equal((await manager.readSessionArtifact('second', file)).content, '新会话的文件');
});

test('共享工作目录的重叠轮次只认该会话已确认的文件修改', async t => {
  const cwd = fixtureProject('artifact-overlapping-turns');
  const root = mkdtempSync(path.join(tmpdir(), 'artifact-overlapping-registry-'));
  const first = fakeAcp({ manualPrompt: true });
  const second = fakeAcp({ manualPrompt: true });
  const adapters = [first, second];
  const manager = new SchedulingSessionManager({ hubScheduling: false, archiveRoot: root, adapterPath: '/fixed/codex-acp.js', spawnFn: () => adapters.shift().child });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const a = await manager.start({ kind: 'normal', project: cwd, prompt: '交付报表' });
  await waitFor(() => first.pendingPrompts.length === 1);
  const b = await manager.start({ kind: 'scheduling', project: cwd, prompt: '交付音频' });
  await waitFor(() => second.pendingPrompts.length === 1);
  const write = (adapter, file) => {
    const target = path.join(cwd, file);
    writeFileSync(target, `内容：${file}`);
    const update = { sessionUpdate: 'tool_call', toolCallId: file, title: '写入产物', kind: 'edit', status: 'completed', locations: [{ path: target }] };
    adapter.child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update } })}\n`);
  };
  write(first, 'report.parquet');
  write(second, 'audio.mp3');
  writeFileSync(path.join(cwd, 'delivery'), '显式交付');
  registerSessionArtifact({ root, sessionId: b.id, cwd, path: 'delivery' });
  first.finishNextPrompt();
  await waitFor(() => manager.list().find(session => session.id === a.id)?.status === 'idle');
  second.finishNextPrompt();
  await waitFor(() => manager.list().find(session => session.id === b.id)?.status === 'idle');
  assert.deepEqual((await manager.listSessionArtifacts(a.id)).map(file => file.path), ['report.parquet']);
  assert.deepEqual((await manager.listSessionArtifacts(b.id)).map(file => file.path), ['delivery', 'audio.mp3']);
  await assert.rejects(manager.resolveSessionDownload(a.id, 'audio.mp3'), { status: 404 });
  await assert.rejects(manager.resolveSessionDownload(b.id, 'report.parquet'), { status: 404 });
});

test('网页 renderArtifactPanel 列出全类型产物并可下载，大文件同样可下载（无大小上限）', async () => {
  const { renderArtifactPanel } = await import('../public/views.mjs');
  const makeNode = (tag) => {
    const node = {
      tagName: String(tag).toUpperCase(),
      className: '',
      _text: '',
      title: '',
      type: '',
      disabled: false,
      dataset: {},
      attrs: {},
      children: [],
      classList: { add(...cls) { node.className = `${node.className} ${cls.join(' ')}`.trim(); } },
      get textContent() { return this._text; },
      set textContent(v) { this._text = String(v ?? ''); },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      append(...kids) { this.children.push(...kids); },
    };
    return node;
  };
  const collectNodes = (node, out = []) => {
    out.push(node);
    for (const c of node.children || []) if (c && typeof c === 'object') collectNodes(c, out);
    return out;
  };
  const prevDoc = globalThis.document;
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  const { setLang } = await import('../public/i18n.mjs');
  setLang('en');
  globalThis.document = {
    createElement: makeNode,
    createTextNode: text => ({ textContent: String(text ?? '') }),
  };
  try {
    const panel = renderArtifactPanel('sess-web', {
      sessionId: 'sess-web',
      files: [
        { path: 'data/table.parquet', name: 'table.parquet', size: 1024, kind: 'file' },
        { path: 'bin/tool.exe', name: 'tool.exe', size: 2048, kind: 'file' },
        { path: 'audio/clip.mp3', name: 'clip.mp3', size: 4096, kind: 'file' },
        { path: 'Makefile', name: 'Makefile', size: 256, kind: 'file' },
        { path: 'dump/giant.bin', name: 'giant.bin', size: 301 * 1024 * 1024, kind: 'file', overDownloadLimit: true },
      ],
    });
    const rows = panel.children.filter(n => n.className.includes('artifact-row'));
    assert.equal(rows.length, 5, '5 个产物（含超限文件）全部列出');
    for (let i = 0; i < 4; i += 1) {
      const btns = collectNodes(rows[i]).filter(n => n.tagName === 'BUTTON');
      const dl = btns.find(b => b.dataset.action === 'artifact-download');
      assert.ok(dl, `第 ${i + 1} 项提供下载按钮`);
      assert.equal(dl.disabled, false);
    }
    // 下载不限大小：即便旧记录残留 overDownloadLimit:true，301MB 文件也必须可下载、不标「超过上限」。
    const bigRow = rows[4];
    assert.doesNotMatch(collectNodes(bigRow).map(n => n.textContent || '').join(' '), /超过上限/);
    const bigDl = collectNodes(bigRow).filter(n => n.tagName === 'BUTTON').find(b => b.dataset.action === 'artifact-download');
    assert.ok(bigDl && bigDl.disabled === false, '大文件下载按钮可用');
    assert.equal(bigDl.textContent, 'Download');
    const missing = renderArtifactPanel('sess-web', { files: [{ path: '用户报告.pdf', size: 12, missing: true }] });
    assert.match(collectNodes(missing).map(n => n.textContent || '').join(' '), /用户报告\.pdf.*File no longer in workspace/);
    // 全端中文小标签兜底：未传 label 时前端同样补齐中文类型标签
    const tags = rows.map(r => collectNodes(r).find(n => n.className.includes('artifact-tag'))?.textContent || '');
    assert.deepEqual(tags, ['File', 'Installer', 'Audio', 'File', 'File']);
    const labels = renderArtifactPanel('sess-web', { files: [
      { path: 'auto.pdf', size: 1, label: 'PDF 文档', labelSource: 'inferred' },
      { path: 'custom.pdf', size: 1, label: 'PDF 文档', labelSource: 'explicit' },
    ] });
    assert.deepEqual(labels.children.map(row => collectNodes(row).find(n => n.className.includes('artifact-tag')).textContent), ['PDF document', 'PDF 文档']);
  } finally {
    globalThis.document = prevDoc;
    setLang('zh');
    globalThis.localStorage = prevStorage;
  }
});

test('inferDefaultArtifactLabel 与 validateArtifactLabel：中文类型兜底与 32 字纯文本校验（#1614）', async () => {
  const {
    inferDefaultArtifactLabel,
    validateArtifactLabel,
    MAX_ARTIFACT_LABEL_LENGTH,
    listSessionArtifacts,
  } = await import('../src/artifacts.mjs');

  assert.equal(MAX_ARTIFACT_LABEL_LENGTH, 32);
  assert.equal(inferDefaultArtifactLabel({ path: 'docs/plan.md' }), '文档');
  assert.equal(inferDefaultArtifactLabel({ path: 'docs/notes.txt' }), '文档');
  assert.equal(inferDefaultArtifactLabel({ path: 'docs/preview.html' }), '网页预览');
  assert.equal(inferDefaultArtifactLabel({ path: 'docs/spec.PDF' }), 'PDF 文档');
  assert.equal(inferDefaultArtifactLabel({ path: 'assets/keyframe.png' }), '图片');
  assert.equal(inferDefaultArtifactLabel({ path: 'assets/diagram.svg' }), '图片');
  assert.equal(inferDefaultArtifactLabel({ path: 'output/demo.mp4' }), '视频');
  assert.equal(inferDefaultArtifactLabel({ path: 'audio/clip.mp3' }), '音频');
  assert.equal(inferDefaultArtifactLabel({ path: 'apk/NoMoTo.apk' }), '安装包');
  assert.equal(inferDefaultArtifactLabel({ path: 'hap/app.hap' }), '安装包');
  assert.equal(inferDefaultArtifactLabel({ path: 'out/bundle.zip' }), '压缩包');
  assert.equal(inferDefaultArtifactLabel({ path: 'docs/budget.xlsx' }), '办公文档');
  assert.equal(inferDefaultArtifactLabel({ path: 'Makefile' }), '文件');
  assert.equal(inferDefaultArtifactLabel({ path: 'docs/r.md', source: 'dag-final-report' }), 'DAG 终态交付报告');

  assert.equal(validateArtifactLabel('  升级方案稿  '), '升级方案稿');
  assert.equal(validateArtifactLabel('一'.repeat(32)), '一'.repeat(32));
  assert.throws(() => validateArtifactLabel(''), /不能为空/);
  assert.throws(() => validateArtifactLabel('   '), /不能为空/);
  assert.throws(() => validateArtifactLabel('一'.repeat(33)), /32/);
  assert.throws(() => validateArtifactLabel('第一行\n第二行'), /纯文本/);
  assert.throws(() => validateArtifactLabel('<b>加粗</b>'), /纯文本/);
  assert.throws(() => validateArtifactLabel(12345), /纯文本|字符串|不能为空/);

  const cwd = mkdtempSync(path.join(tmpdir(), 'artifact-labels-resolve-'));
  const regRoot = mkdtempSync(path.join(tmpdir(), 'artifact-labels-reg-'));
  try {
    mkdirSync(path.join(cwd, 'docs'), { recursive: true });
    mkdirSync(path.join(cwd, 'assets'), { recursive: true });
    mkdirSync(path.join(cwd, 'output'), { recursive: true });
    writeFileSync(path.join(cwd, 'docs', 'upgrade.md'), '# 升级方案\n');
    writeFileSync(path.join(cwd, 'docs', 'preview.html'), '<h1>预览</h1>');
    writeFileSync(path.join(cwd, 'assets', 'frame.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(path.join(cwd, 'output', 'demo.mp4'), Buffer.from([0x00, 0x00, 0x00, 0x18]));

    registerSessionArtifact({
      root: regRoot,
      sessionId: 'sess-label-1',
      cwd,
      path: 'docs/upgrade.md',
      label: '升级方案稿',
      source: 'session-explicit',
    });

    const resolved = resolveSessionArtifacts({
      session: {
        id: 'sess-label-1',
        cwd,
        artifacts: [
          { path: 'docs/upgrade.md' },
          { path: 'docs/preview.html' },
          { path: 'assets/frame.png' },
          { path: 'output/demo.mp4' },
        ],
      },
      root: regRoot,
    });
    const byPath = Object.fromEntries(resolved.map(item => [item.path, item.label]));
    assert.equal(byPath['docs/upgrade.md'], '升级方案稿', '显式说明优先');
    assert.equal(byPath['docs/preview.html'], '网页预览', '无显式说明自动兜底网页预览');
    assert.equal(byPath['assets/frame.png'], '图片', '无显式说明自动兜底图片');
    assert.equal(byPath['output/demo.mp4'], '视频', '无显式说明自动兜底视频');
    assert.equal(resolved.find(item => item.path === 'docs/upgrade.md').labelSource, 'explicit');
    assert.equal(resolved.find(item => item.path === 'docs/preview.html').labelSource, 'inferred');

    const cross = listSessionArtifacts([{
      id: 'sess-label-1',
      cwd,
      task: '样片验收',
      artifacts: [{ path: 'docs/upgrade.md' }, { path: 'docs/preview.html' }],
    }], { root: regRoot });
    const crossByPath = Object.fromEntries(cross.map(item => [item.path, item.label]));
    assert.equal(crossByPath['docs/upgrade.md'], '升级方案稿');
    assert.equal(crossByPath['docs/preview.html'], '网页预览');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(regRoot, { recursive: true, force: true });
  }
});

test('POST /api/scheduling-sessions/:id/artifacts/register 受控登记与安全边界（#1614）', async t => {
  const { createConsoleServer } = await import('../src/server.mjs');
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const { fakeHub, json, listen, close } = await import('./helpers.mjs');

  const root = mkdtempSync(path.join(tmpdir(), 'artifact-reg-api-root-'));
  const cwd = mkdtempSync(path.join(tmpdir(), 'artifact-reg-api-cwd-'));
  mkdirSync(path.join(cwd, 'docs'), { recursive: true });
  mkdirSync(path.join(cwd, 'assets'), { recursive: true });
  mkdirSync(path.join(cwd, 'a', 'b', 'c'), { recursive: true });
  mkdirSync(path.join(cwd, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(path.join(cwd, 'docs', 'upgrade-plan.md'), '# 升级方案\n');
  writeFileSync(path.join(cwd, 'docs', 'preview.html'), '<h1>网页预览</h1>');
  writeFileSync(path.join(cwd, 'assets', 'keyframe.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(path.join(cwd, 'a', 'b', 'c', 'too-deep.md'), '# deep\n');
  writeFileSync(path.join(cwd, '.hidden.md'), '# hidden\n');
  writeFileSync(path.join(cwd, 'node_modules', 'pkg', 'dep.md'), '# dep\n');
  symlinkSync('/etc/passwd', path.join(cwd, 'docs', 'escape.md'));

  const manager = new SchedulingSessionManager({ hubScheduling: false, archiveRoot: root });
  manager.sessions.set('sess-live', {
    id: 'sess-live',
    kind: 'normal',
    cwd,
    project: cwd,
    status: 'idle',
    busy: false,
    messages: [],
    queue: [],
    artifacts: [
      { path: 'docs/upgrade-plan.md', ...snapshotArtifacts(cwd).get('docs/upgrade-plan.md') },
      { path: 'docs/preview.html', ...snapshotArtifacts(cwd).get('docs/preview.html') },
    ],
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  });
  manager.sessions.set('sess-closed', {
    id: 'sess-closed',
    kind: 'normal',
    cwd,
    project: cwd,
    status: 'closed',
    closed: true,
    busy: false,
    messages: [],
    queue: [],
    artifacts: [],
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  });

  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'server-secret',
    host: '127.0.0.1',
    publicHost: 'remote.example.test',
    root,
    deviceAuth,
    projectRoots: [cwd],
  }, manager);
  const base = await listen(server);
  t.after(async () => {
    manager.dispose();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  const postReg = (sid, payload, extraHeaders = {}) => fetch(`${base}/api/scheduling-sessions/${encodeURIComponent(sid)}/artifacts/register`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-console-request': '1',
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });

  // 1. 正常登记：自定义说明生效，且未登记的同会话产物自动带中文类型标签；预览与下载不破坏
  const okRes = await postReg('sess-live', { path: 'docs/upgrade-plan.md', label: '升级方案稿', source: 'assistant' });
  assert.equal(okRes.status, 200);
  const okData = await okRes.json();
  assert.equal(okData.ok, true);
  assert.equal(okData.artifact.label, '升级方案稿');
  assert.equal(okData.artifact.path, 'docs/upgrade-plan.md');
  assert.equal(okData.artifact.explicit, true);

  const okRes2 = await postReg('sess-live', { path: 'assets/keyframe.png', label: '首帧样片' });
  assert.equal(okRes2.status, 200);

  const listed = await (await fetch(`${base}/api/scheduling-sessions/sess-live/artifacts`)).json();
  const byPath = Object.fromEntries(listed.files.map(item => [item.path, item.label]));
  assert.equal(byPath['docs/upgrade-plan.md'], '升级方案稿');
  assert.equal(byPath['assets/keyframe.png'], '首帧样片');
  assert.equal(byPath['docs/preview.html'], '网页预览');

  const cross = await (await fetch(`${base}/api/artifacts`)).json();
  const crossByPath = Object.fromEntries(cross.files.map(item => [item.path, item.label]));
  assert.equal(crossByPath['docs/upgrade-plan.md'], '升级方案稿');
  assert.equal(crossByPath['docs/preview.html'], '网页预览');

  // 已有预览/下载完好
  const readRes = await fetch(`${base}/api/scheduling-sessions/sess-live/file?path=docs%2Fupgrade-plan.md`);
  assert.equal(readRes.status, 200);
  assert.match((await readRes.json()).content, /# 升级方案/);
  const dlRes = await fetch(`${base}/api/scheduling-sessions/sess-live/download?path=assets%2Fkeyframe.png`);
  assert.equal(dlRes.status, 200);

  // 2. 安全边界拦截：缺请求头 / 跨站 Origin / 转发头 / 移动端路由 / 非 JSON
  const noHeader = await fetch(`${base}/api/scheduling-sessions/sess-live/artifacts/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'docs/upgrade-plan.md', label: '无头' }),
  });
  assert.equal(noHeader.status, 403);

  const badOrigin = await postReg('sess-live', { path: 'docs/upgrade-plan.md', label: '跨站' }, { origin: 'https://evil.example' });
  assert.equal(badOrigin.status, 403);

  const forwarded = await postReg('sess-live', { path: 'docs/upgrade-plan.md', label: '远程转发' }, { 'x-forwarded-for': '203.0.113.10' });
  assert.equal(forwarded.status, 403);

  const mobilePost = await fetch(`${base}/api/mobile/scheduling-sessions/sess-live/artifacts/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1' },
    body: JSON.stringify({ path: 'docs/upgrade-plan.md', label: '移动端越权' }),
  });
  assert.ok([401, 403, 404].includes(mobilePost.status), `移动端不得暴露登记路由，实际 ${mobilePost.status}`);

  // 3. 会话归属校验：不存在 / 已关闭 / body.sessionId 冒充
  assert.equal((await postReg('sess-missing', { path: 'docs/upgrade-plan.md', label: '不存在' })).status, 404);
  assert.equal((await postReg('sess-closed', { path: 'docs/upgrade-plan.md', label: '已关闭' })).status, 409);
  assert.equal((await postReg('sess-live', { sessionId: 'sess-other', path: 'docs/upgrade-plan.md', label: '冒充' })).status, 403);

  // 4. 3 层工作区安全路径边界校验：越界 / 绝对路径 / 符号链接 / 超深度 / 隐藏 / 排除目录 / 不存在
  for (const badPath of ['../outside.md', '/etc/passwd', 'docs/escape.md', 'a/b/c/too-deep.md', '.hidden.md', 'node_modules/pkg/dep.md']) {
    const res = await postReg('sess-live', { path: badPath, label: '越界路径' });
    assert.equal(res.status, 400, `应拒绝非法路径 ${badPath}，实际 ${res.status}`);
  }
  assert.equal((await postReg('sess-live', { path: 'docs/not-found.md', label: '缺失' })).status, 404);

  // 5. 纯文本标签长度与来源校验
  assert.equal((await postReg('sess-live', { path: 'docs/upgrade-plan.md', label: '' })).status, 400);
  assert.equal((await postReg('sess-live', { path: 'docs/upgrade-plan.md', label: '字'.repeat(33) })).status, 400);
  assert.equal((await postReg('sess-live', { path: 'docs/upgrade-plan.md', label: '第一行\n第二行' })).status, 400);
  assert.equal((await postReg('sess-live', { path: 'docs/upgrade-plan.md', label: '<script>alert(1)</script>' })).status, 400);
  assert.equal((await postReg('sess-live', { path: 'docs/upgrade-plan.md', label: '伪造报告', source: 'dag-final-report' })).status, 400);
  assert.equal((await postReg('sess-live', { path: 'docs/upgrade-plan.md', label: '非法来源', source: 'untrusted' })).status, 400);
});

test('手机端 pages/artifacts.mjs 统一展示服务端显式中文说明与自动类型兜底标签（#1614）', async () => {
  const { mount } = await import('../mobile/app/www/pages/artifacts.mjs');
  const { setLang } = await import('../mobile/app/www/i18n.mjs');
  const artifactsFeature = await import('../mobile/src/features/artifacts/index.mjs');
  const makeFakeEl = (tag = 'div') => ({
    tag,
    children: [],
    _text: '',
    hidden: false,
    dataset: {},
    attrs: {},
    listeners: {},
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v ?? ''); this.children = []; },
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    click() { for (const fn of this.listeners.click || []) fn({ target: this }); },
  });
  const root = makeFakeEl('div');
  const doc = {
    getElementById(id) { return id === 'page-artifacts' ? root : null; },
    createElement(tag) { return makeFakeEl(tag); },
  };
  const win = { innerWidth: 390, location: { origin: 'https://auto.example' }, addEventListener() {}, removeEventListener() {} };
  const pdfDir = mkdtempSync(path.join(tmpdir(), 'artifact-i18n-projection-'));
  writeFileSync(path.join(pdfDir, 'auto.pdf'), 'auto');
  writeFileSync(path.join(pdfDir, 'custom.pdf'), 'custom');
  const projected = resolveSessionArtifacts({ session: {
    id: 's1', cwd: pdfDir,
    artifacts: [{ path: 'auto.pdf' }, { path: 'custom.pdf' }],
    explicitArtifacts: [{ path: 'custom.pdf', label: 'PDF 文档' }],
  } });
  const pdfRows = ['auto.pdf', 'custom.pdf'].map(name => projected.find(item => item.path === name));
  assert.deepEqual(pdfRows.map(row => row.labelSource), ['inferred', 'explicit']);
  const rawList = [
    { id: 's1:docs/upgrade.md', path: 'docs/upgrade.md', name: 'upgrade.md', size: 2048, at: '2027-01-01T00:00:00Z', sessionId: 's1', task: '回归验收', label: '升级方案稿' },
    { id: 's1:docs/preview.html', path: 'docs/preview.html', name: 'preview.html', size: 1024, at: '2027-01-01T00:00:00Z', sessionId: 's1', task: '回归验收' },
    { id: 's1:apk/NoMoTo.apk', path: 'apk/NoMoTo.apk', name: 'NoMoTo.apk', size: 4096, at: '2027-01-01T00:00:00Z', sessionId: 's1', task: '回归验收' },
    ...pdfRows.map(row => ({ ...row, id: `s1:${row.path}`, sessionId: 's1' })),
  ];
  const hooks = { artifacts: () => rawList, selectTab() {}, pushView() {}, popView() {}, download() { return Promise.resolve({ started: true }); } };
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  let dispose = mount({ client: {}, state: {}, hooks }, { doc, win, feature: artifactsFeature });
  try {
    const collect = (node, out = []) => {
      out.push(node);
      for (const child of node.children || []) collect(child, out);
      return out;
    };
    const rows = collect(root).filter(n => n.tag === 'button' && (n.attrs.class || '').includes('artifacts-row'));
    assert.equal(rows.length, 5);
    assert.deepEqual(rows.map(r => r.getAttribute('data-artifact-label')), ['升级方案稿', '网页预览', '安装包', 'PDF 文档', 'PDF 文档']);
    assert.deepEqual(
      rows.map(r => (r.children.find(c => (c.attrs.class || '').includes('artifact-tag'))?.textContent || '')),
      ['升级方案稿', '网页预览', '安装包', 'PDF 文档', 'PDF 文档'],
    );
    // 点开阅读页时元信息也保留自定义中文说明
    rows[0].click();
    const meta = collect(root).find(n => (n.attrs.class || '').includes('artifacts-reader-meta'));
    assert.ok(meta && meta.textContent.includes('升级方案稿'), `阅读页元信息应包含显式标签，实际：${meta?.textContent}`);
    dispose();
    setLang('en');
    dispose = mount({ client: {}, state: {}, hooks }, { doc, win, feature: artifactsFeature });
    const englishRows = collect(root).filter(n => n.tag === 'button' && (n.attrs.class || '').includes('artifacts-row'));
    assert.deepEqual(englishRows.slice(-2).map(row => row.getAttribute('data-artifact-label')), ['PDF document', 'PDF 文档']);
  } finally {
    dispose();
    setLang('zh');
    globalThis.localStorage = previousStorage;
    rmSync(pdfDir, { recursive: true, force: true });
  }
});
