import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { buildRelease, ReleaseError } from '../scripts/release.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function put(root, rel, content = 'x\n') {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function fakeSource() {
  const root = mkdtempSync(join(tmpdir(), 'release-src-'));
  put(root, 'package.json', JSON.stringify({ name: 'demo-console', version: '1.2.3' }));
  put(root, 'README.md', '# demo\n');
  put(root, 'LICENSE', 'MIT\n');
  put(root, 'src/server.mjs', 'export const ok = true;\n');
  put(root, 'public/index.html', '<html></html>\n');
  put(root, 'scripts/start.mjs', '#!/usr/bin/env node\n');
  put(root, 'examples/config.example.json', '{}\n');
  put(root, 'docs/install/playbook.md', '# playbook\n');
  put(root, 'docs/install/portable-agent-contract.md', '# contract\n');
  // 控制台运行时要用的移动端模块与 App 网页资源：发布包缺了它们，装出来的控制台起不来。
  put(root, 'mobile/src/features/device-sync/index.mjs', 'export const ok = true;\n');
  put(root, 'mobile/app/www/pages/sessions.mjs', 'export const page = true;\n');
  put(root, 'mobile/app/www/index.html', '<html></html>\n');
  return root;
}

function workdir() {
  return mkdtempSync(join(tmpdir(), 'release-out-'));
}

function assertFails(root, pattern) {
  const out = join(workdir(), 'rel');
  assert.throws(() => buildRelease({ sourceRoot: root, outDir: out }), (error) => {
    assert.ok(error instanceof ReleaseError, String(error));
    assert.match(error.message, pattern);
    return true;
  });
  assert.equal(existsSync(out), false, '失败不留产物目录');
  assert.deepEqual(readdirSync(dirname(out)), [], '失败不留临时半成品');
}

test('正常源：产物含应有内容、排除运行状态与上游内核，附带逐文件 sha256 manifest', () => {
  const root = fakeSource();
  put(root, 'app/kernel.mjs', 'upstream kernel\n');
  put(root, 'node_modules/dep/index.js', 'dep\n');
  put(root, 'config.json', '{"secret":1}\n');
  put(root, 'rules.json', '[]\n');
  put(root, 'examples/runtime.db', 'db');
  put(root, 'src/debug.log', 'log');
  put(root, 'docs/2026-11-26-agent-guided-release-prd.md', 'not shipped\n');
  const out = join(workdir(), 'rel');
  const result = buildRelease({ sourceRoot: root, outDir: out });
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  const paths = manifest.files.map((f) => f.path);
  assert.deepEqual(paths, [...paths].sort());
  for (const want of ['README.md', 'LICENSE', 'package.json', 'src/server.mjs', 'public/index.html',
    'scripts/start.mjs', 'examples/config.example.json', 'docs/install/playbook.md']) {
    assert.ok(paths.includes(want), `缺 ${want}`);
    assert.ok(existsSync(join(out, want)));
  }
  for (const banned of ['app/kernel.mjs', 'node_modules/dep/index.js', 'config.json', 'rules.json',
    'examples/runtime.db', 'src/debug.log', 'docs/2026-11-26-agent-guided-release-prd.md']) {
    assert.ok(!paths.includes(banned), `不应含 ${banned}`);
    assert.equal(existsSync(join(out, banned)), false);
  }
  assert.equal(result.fileCount, paths.length);
  assert.match(manifest.files[0].sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(manifest.attachments, [{ kind: 'apk', name: 'NoMoTo.apk', status: 'pending', sha256: null, size: null }]);
  assert.ok(statSync(join(out, 'scripts/start.mjs')).isFile());
});

test('发布包带上控制台运行必需的移动端模块，但不带 android 工程与构建产物', () => {
  const root = fakeSource();
  put(root, 'mobile/app/android/app/build.gradle', 'android decl\n');
  put(root, 'mobile/app/assets/public/app-version.json', '{"version":"1.0.0"}\n');
  put(root, 'mobile/app/node_modules/dep/index.js', 'dep\n');
  const out = join(workdir(), 'rel');
  buildRelease({ sourceRoot: root, outDir: out, tarball: true });
  const paths = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).files.map((f) => f.path);
  for (const want of ['mobile/src/features/device-sync/index.mjs', 'mobile/app/www/pages/sessions.mjs', 'mobile/app/www/index.html']) {
    assert.ok(paths.includes(want), `缺 ${want}`);
  }
  for (const banned of ['mobile/app/android/app/build.gradle', 'mobile/app/assets/public/app-version.json', 'mobile/app/node_modules/dep/index.js']) {
    assert.ok(!paths.includes(banned), `不应含 ${banned}`);
  }
});

test('守门：App 网页资源里再嵌套 app/ 段仍按内核拦', () => {
  const root = fakeSource();
  put(root, 'mobile/app/www/app/kernel.mjs', 'upstream\n');
  assertFails(root, /mobile\/app\/www\/app\/kernel\.mjs.*内核/);
});

test('APK 只进附件清单（记录 sha256），不拷进发布目录', () => {
  const root = fakeSource();
  const apkDir = workdir();
  writeFileSync(join(apkDir, 'NoMoTo-1.0.apk'), 'apkbytes');
  const out = join(workdir(), 'rel');
  buildRelease({ sourceRoot: root, outDir: out, apk: join(apkDir, 'NoMoTo-1.0.apk') });
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.attachments[0].status, 'present');
  assert.equal(manifest.attachments[0].size, 8);
  assert.match(manifest.attachments[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(existsSync(join(out, 'NoMoTo-1.0.apk')), false);
});

test('确定性：两次构建 manifest 与 tarball 字节一致，且可重入覆盖旧产物', () => {
  const root = fakeSource();
  const base = workdir();
  const a = buildRelease({ sourceRoot: root, outDir: join(base, 'a'), tarball: true });
  const b = buildRelease({ sourceRoot: root, outDir: join(base, 'b'), tarball: true });
  assert.equal(readFileSync(join(base, 'a/manifest.json'), 'utf8'), readFileSync(join(base, 'b/manifest.json'), 'utf8'));
  assert.equal(a.manifestSha256, b.manifestSha256);
  assert.deepEqual(readFileSync(a.tarball), readFileSync(b.tarball));
  const again = buildRelease({ sourceRoot: root, outDir: join(base, 'a'), tarball: true });
  assert.equal(again.manifestSha256, a.manifestSha256);
  assert.deepEqual(readdirSync(base).sort(), ['a', 'a.tar.gz', 'b', 'b.tar.gz']);
  const tar = gunzipSync(readFileSync(a.tarball));
  assert.match(tar.toString('latin1'), /demo-console-1\.2\.3\/src\/server\.mjs/);
});

test('源文件变化 → manifest 变化', () => {
  const root = fakeSource();
  const base = workdir();
  const a = buildRelease({ sourceRoot: root, outDir: join(base, 'a') });
  put(root, 'src/server.mjs', 'export const ok = false;\n');
  const b = buildRelease({ sourceRoot: root, outDir: join(base, 'b') });
  assert.notEqual(a.manifestSha256, b.manifestSha256);
});

test('守门：混入上游内核文件即失败并列出命中文件', () => {
  const root = fakeSource();
  put(root, 'src/app/kernel.mjs', 'upstream\n');
  assertFails(root, /src\/app\/kernel\.mjs.*内核/);
});

test('守门：私钥与 token 内容即失败', () => {
  for (const [rel, content, label] of [
    ['src/a.mjs', `-----BEGIN ${'RSA '}PRIVATE KEY-----\nabc\n`, /私钥/],
    ['src/b.mjs', `const t = '${'ghp_'}${'a'.repeat(30)}';\n`, /GitHub token/],
    ['src/c.mjs', `const k = '${'sk-'}${'b'.repeat(30)}';\n`, /API key/]
  ]) {
    const root = fakeSource();
    put(root, rel, content);
    assertFails(root, new RegExp(`${rel.replace('.', '\\.')}.*${label.source}`));
  }
});

test('守门：本机绝对路径即失败', () => {
  const root = fakeSource();
  put(root, 'src/w.mjs', `const p = '/${'Users'}/someone/.local/bin/tool';\n`);
  assertFails(root, /src\/w\.mjs.*本机路径/);
});

test('守门：密钥文件即失败，.env.example 放行', () => {
  const root = fakeSource();
  put(root, 'examples/.env.example', 'KEY=\n');
  put(root, 'examples/server.pem', 'pem');
  assertFails(root, /examples\/server\.pem.*密钥文件/);
  rmSync(join(root, 'examples/server.pem'));
  buildRelease({ sourceRoot: root, outDir: join(workdir(), 'rel') });
});

test('守门：符号链接即失败', () => {
  const root = fakeSource();
  symlinkSync('/etc/hosts', join(root, 'src/link.txt'));
  assertFails(root, /src\/link\.txt.*符号链接/);
});

test('守门：多处命中一次性全部列出', () => {
  const root = fakeSource();
  put(root, 'src/app/k.mjs', 'k\n');
  put(root, 'src/w.mjs', `'/${'Users'}/x/y'\n`);
  assertFails(root, /src\/app\/k\.mjs[\s\S]*src\/w\.mjs/);
});

test('缺少必需内容（LICENSE、docs/install）即失败并说明', () => {
  const root = fakeSource();
  rmSync(join(root, 'LICENSE'));
  rmSync(join(root, 'docs/install'), { recursive: true });
  assertFails(root, /缺少必需内容：LICENSE、docs\/install/);
});

test('失败不破坏已有产物（原子就位）', () => {
  const root = fakeSource();
  const out = join(workdir(), 'rel');
  buildRelease({ sourceRoot: root, outDir: out });
  const before = readFileSync(join(out, 'manifest.json'), 'utf8');
  put(root, 'src/app/k.mjs', 'k\n');
  assert.throws(() => buildRelease({ sourceRoot: root, outDir: out }), ReleaseError);
  assert.equal(readFileSync(join(out, 'manifest.json'), 'utf8'), before);
  assert.deepEqual(readdirSync(dirname(out)), ['rel']);
});

test('CLI：守门失败退出码 1 且 stderr 列出命中文件；成功退出码 0', () => {
  const root = fakeSource();
  const out = join(workdir(), 'rel');
  const ok = spawnSync('node', [join(REPO, 'scripts/release.mjs'), '--source', root, '--out', out], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /发布包已生成/);
  put(root, 'src/app/k.mjs', 'k\n');
  const bad = spawnSync('node', [join(REPO, 'scripts/release.mjs'), '--source', root, '--out', join(workdir(), 'x')], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /src\/app\/k\.mjs/);
  const cleanRoot = fakeSource();
  for (const flag of ['source', 'out', 'notes', 'previous-tag', 'notes-file', 'apk', 'dmg']) {
    const args = flag === 'source'
      ? [join(REPO, 'scripts/release.mjs'), '--source', '--tarball']
      : [join(REPO, 'scripts/release.mjs'), '--source', cleanRoot, `--${flag}`, '--tarball'];
    const missingVal = spawnSync('node', args, { encoding: 'utf8' });
    assert.equal(missingVal.status, 1);
    assert.match(missingVal.stderr, new RegExp(`命令行参数 --${flag} 缺少对应值`));
  }
});

test('发布脚本自身可通过守门（不含触发自身规则的字面量），package.json 有 release 入口', () => {
  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.release, 'node scripts/release.mjs');
  const root = fakeSource();
  put(root, 'scripts/release.mjs', readFileSync(join(REPO, 'scripts/release.mjs'), 'utf8'));
  buildRelease({ sourceRoot: root, outDir: join(workdir(), 'rel') });
});

test('2.4.2 版本号与多端真实性：控制台根包与锁文件同步 2.4.2，不伪造未发布的桌面端版本', () => {
  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8'));
  const desktopPkg = JSON.parse(readFileSync(join(REPO, 'desktop/package.json'), 'utf8'));
  assert.equal(pkg.version, '2.4.2');
  assert.equal(lock.version, '2.4.2');
  assert.equal(lock.packages?.['']?.version, '2.4.2');
  assert.equal(desktopPkg.version, '2.4.1', '不得伪造尚未发布的 Mac 桌面端 2.4.2 版本');
});

test('发行说明与附件守门：生成并校验 release-notes-<version>.md，非法说明或缺失显式附件即失败且不留半成品', () => {
  const root = fakeSource();
  const base = workdir();
  const out = join(base, 'rel');
  const validNotes = '## 新增\n- 支持官方跨网中转地址固定约束。\n\n## 修复\n- 修复设计会话认证环境接线问题。\n';

  const built = buildRelease({
    sourceRoot: root,
    outDir: out,
    tarball: true,
    sha256sums: true,
    notes: validNotes,
    previousTag: 'v1.2.2',
  });
  assert.equal(built.releaseNotes, join(base, 'release-notes-1.2.3.md'));
  assert.match(built.notesSha256, /^[0-9a-f]{64}$/);
  assert.match(readFileSync(built.releaseNotes, 'utf8'), /## 新增[\s\S]*## 修复/);

  // 控制台 2.4.2 内置发行说明生成与 CLI 参数贯通
  put(root, 'package.json', JSON.stringify({ name: 'multiagent-autoloop', version: '2.4.2' }));
  const cliBase = workdir();
  const cliOut = join(cliBase, 'multiagent-autoloop-2.4.2');
  const cli = spawnSync('node', [
    join(REPO, 'scripts/release.mjs'),
    '--source', root,
    '--out', cliOut,
    '--tarball',
    '--sha256sums',
    '--release-notes',
    '--previous-tag', 'v2.4.1',
    '--json',
  ], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const cliJson = JSON.parse(cli.stdout);
  assert.equal(cliJson.manifest.version, '2.4.2');
  assert.equal(existsSync(cliJson.releaseNotes), true);
  const generatedNotes = readFileSync(cliJson.releaseNotes, 'utf8');
  assert.match(generatedNotes, /## 新增/);
  assert.match(generatedNotes, /## 修复/);
  assert.doesNotMatch(generatedNotes, /DMG.*自身更新|Mac.*自更新/);

  // 非法说明（缺「修复」段或含本机路径或 previousTag 不早于当前版本）必须原子失败，不留半成品
  for (const badOpts of [
    { notes: '只写了新增没有修复段', previousTag: 'v2.4.1' },
    { notes: `## 新增\n- 路径 /${'Users'}/alice/secret\n## 修复\n- 修好了`, previousTag: 'v2.4.1' },
    { notes: validNotes, previousTag: 'v2.4.2' },
    { apk: join(cliBase, 'missing-2.4.2.apk') },
    { dmg: join(cliBase, 'missing-2.4.2.dmg') },
  ]) {
    const failBase = workdir();
    assert.throws(
      () => buildRelease({ sourceRoot: root, outDir: join(failBase, 'bad'), tarball: true, sha256sums: true, ...badOpts }),
      ReleaseError
    );
    assert.deepEqual(readdirSync(failBase), [], '校验失败不得留下任何半成品文件或目录');
  }
});
