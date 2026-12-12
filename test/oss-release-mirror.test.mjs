import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  MAX_ASSET_BYTES,
  MirrorError,
  createLocalOssStore,
  parseReleaseTag,
  streamSha256,
  syncSingleRelease,
  validateReleaseNotes,
} from '../scripts/lib/oss-release-mirror.mjs';
import { runMirrorCli } from '../scripts/oss-release-mirror.mjs';
import { buildRelease } from '../scripts/release.mjs';

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeFakeGithubStore() {
  const releases = new Map();
  const uploadCalls = [];
  let failNextUpload = null;
  let corruptAssetOnRead = null;
  let tamperNotesOnRead = null;

  return {
    releases,
    uploadCalls,
    setFailNextUpload(err) { failNextUpload = err; },
    setCorruptAssetOnRead(name, bytes) { corruptAssetOnRead = { name, bytes: Buffer.from(bytes) }; },
    setTamperNotesOnRead(body) { tamperNotesOnRead = body; },
    async getRelease(tag) {
      const rel = releases.get(tag);
      if (!rel) return null;
      return {
        tag,
        draft: Boolean(rel.draft),
        prerelease: Boolean(rel.prerelease),
        body: tamperNotesOnRead ?? rel.body,
        htmlUrl: `https://github.com/halfmoon82/nomoto/releases/tag/${tag}`,
        assets: [...rel.assets.values()].map(a => ({
          name: a.name,
          size: a.data.length,
          downloadUrl: `https://github.com/halfmoon82/nomoto/releases/download/${tag}/${a.name}`,
        })),
      };
    },
    async upsertRelease({ tag, body }) {
      const existing = releases.get(tag) || { tag, draft: false, prerelease: false, body: '', assets: new Map() };
      existing.body = body;
      releases.set(tag, existing);
      return { tag, htmlUrl: `https://github.com/halfmoon82/nomoto/releases/tag/${tag}` };
    },
    async uploadAsset({ tag, name, openStream }) {
      uploadCalls.push({ tag, name });
      if (failNextUpload) {
        const err = failNextUpload;
        failNextUpload = null;
        throw err;
      }
      const chunks = [];
      for await (const chunk of openStream()) chunks.push(Buffer.from(chunk));
      const data = Buffer.concat(chunks);
      const rel = releases.get(tag);
      rel.assets.set(name, { name, data });
      return { name, size: data.length };
    },
    async openAssetStream({ tag, name }) {
      const rel = releases.get(tag);
      const asset = rel?.assets.get(name);
      if (!asset) throw new Error(`missing github asset ${tag}/${name}`);
      if (corruptAssetOnRead && corruptAssetOnRead.name === name) {
        return Readable.from([corruptAssetOnRead.bytes]);
      }
      return Readable.from([asset.data]);
    },
  };
}

const VALID_NOTES = [
  '### 新增',
  '- 支持 GitHub Releases 与自有 OSS 单版本流式增量双端同步校验。',
  '',
  '### 修复',
  '- 修复旧版镜像将全历史版本一次性读入内存导致超限中断的问题。',
].join('\n');

test('parseReleaseTag：严格区分 v / app-v / desktop-v 三条产品线并拦截非法或预发布 tag', () => {
  assert.deepEqual(parseReleaseTag('v2.0.0'), { tag: 'v2.0.0', kind: 'console', prefix: 'v', version: '2.0.0' });
  assert.deepEqual(parseReleaseTag('app-v2.0.0'), { tag: 'app-v2.0.0', kind: 'app', prefix: 'app-v', version: '2.0.0' });
  assert.deepEqual(parseReleaseTag('desktop-v2.1.0'), { tag: 'desktop-v2.1.0', kind: 'desktop', prefix: 'desktop-v', version: '2.1.0' });

  for (const bad of ['', '2.0.0', 'v2.0', 'v2.0.0-beta.1', 'app-v1.0.0-rc1', 'desktop-2.0.0', 'other-v1.0.0', '../v1.0.0']) {
    assert.throws(() => parseReleaseTag(bad), MirrorError, `应拒绝非法 tag: ${bad}`);
  }
});

test('validateReleaseNotes：强制包含非空「新增」与「修复」说明，并拦截凭据与个人路径', () => {
  const ok = validateReleaseNotes(VALID_NOTES);
  assert.match(ok.sha256, /^[0-9a-f]{64}$/);

  assert.throws(() => validateReleaseNotes('v2.0.0'), /新增|修复/);
  assert.throws(() => validateReleaseNotes('### 新增\n- 新功能\n\n### 修复\n'), /修复/);
  assert.throws(() => validateReleaseNotes('### 新增\n\n### 修复\n- 修了问题'), /新增/);
  const fakePath = `/${'Users'}/alice/secret/project`;
  assert.throws(() => validateReleaseNotes(`### 新增\n- 路径 ${fakePath}\n### 修复\n- 修复问题`), /本机路径|敏感/);
});

test('流式 300MB 上限守门：超过 300MB 的流在读取中途立即阻断，不整包缓冲进内存', async () => {
  assert.equal(MAX_ASSET_BYTES, 300 * 1024 * 1024);
  let produced = 0;
  const chunk = Buffer.alloc(1024 * 1024, 0x61); // 1 MiB
  const hugeStream = new Readable({
    read() {
      if (produced >= 305) {
        this.push(null);
        return;
      }
      produced += 1;
      this.push(chunk);
    },
  });

  await assert.rejects(
    () => streamSha256(hugeStream, { maxBytes: MAX_ASSET_BYTES, label: 'oversized.dmg' }),
    err => err instanceof MirrorError && err.code === 'ASSET_TOO_LARGE'
  );
  assert.ok(produced <= 302, `应在刚超 300MB 时立刻中止流读取，实际读取块数=${produced}`);
});

test('双端流式增量同步：支持 v / app-v / desktop-v，回读 SHA-256 与说明一致后原子更新 catalog.json 与稳定入口，补发旧版本不降级 latest', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oss-mirror-ok-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const srcDir = join(dir, 'src');
  const ossDir = join(dir, 'oss');
  const stateFile = join(dir, 'state', 'mirror-state.json');
  mkdirSync(srcDir, { recursive: true });

  const githubStore = makeFakeGithubStore();
  const ossStore = createLocalOssStore(ossDir);

  // 1) 控制台 v2.0.0
  const tarBuf = Buffer.from('console-tarball-v2.0.0-payload');
  const manifestBuf = Buffer.from('{"name":"multiagent-autoloop","version":"2.0.0"}\n');
  const sumsBuf = Buffer.from(`${sha256Hex(tarBuf)}  multiagent-autoloop-2.0.0.tar.gz\n${sha256Hex(manifestBuf)}  manifest.json\n`);
  const tarPath = join(srcDir, 'multiagent-autoloop-2.0.0.tar.gz');
  const manifestPath = join(srcDir, 'manifest.json');
  const sumsPath = join(srcDir, 'SHA256SUMS-2.0.0');
  writeFileSync(tarPath, tarBuf);
  writeFileSync(manifestPath, manifestBuf);
  writeFileSync(sumsPath, sumsBuf);

  const resConsole = await syncSingleRelease({
    tag: 'v2.0.0',
    notes: VALID_NOTES,
    assets: [tarPath, manifestPath, sumsPath],
    githubStore,
    ossStore,
    stateFile,
    now: () => '2026-12-11T12:00:00.000Z',
  });
  assert.equal(resConsole.ok, true);
  assert.equal(resConsole.kind, 'console');
  assert.equal(resConsole.switchedLatest, true);

  // 2) Android app-v2.0.0
  const apkBuf = Buffer.from('signed-apk-binary-v2.0.0');
  const apkShaBuf = Buffer.from(`${sha256Hex(apkBuf)}  nomoto-2026-12-09-v2.0.0.apk\n`);
  const apkPath = join(srcDir, 'nomoto-2026-12-09-v2.0.0.apk');
  const apkShaPath = join(srcDir, 'nomoto-2026-12-09-v2.0.0.apk.sha256');
  writeFileSync(apkPath, apkBuf);
  writeFileSync(apkShaPath, apkShaBuf);

  await syncSingleRelease({
    tag: 'app-v2.0.0',
    notes: VALID_NOTES,
    assets: [apkPath, apkShaPath],
    githubStore,
    ossStore,
    stateFile,
    now: () => '2026-12-11T12:05:00.000Z',
  });

  // 3) macOS desktop-v2.1.0
  const dmgBuf = Buffer.from('apple-silicon-dmg-v2.1.0');
  const dmgShaBuf = Buffer.from(`${sha256Hex(dmgBuf)}  NoMoTo-2.1.0-arm64.dmg\n`);
  const dmgPath = join(srcDir, 'NoMoTo-2.1.0-arm64.dmg');
  const dmgShaPath = join(srcDir, 'NoMoTo-2.1.0-arm64.dmg.sha256');
  writeFileSync(dmgPath, dmgBuf);
  writeFileSync(dmgShaPath, dmgShaBuf);

  await syncSingleRelease({
    tag: 'desktop-v2.1.0',
    notes: VALID_NOTES,
    assets: [dmgPath, dmgShaPath],
    githubStore,
    ossStore,
    stateFile,
    now: () => '2026-12-11T12:10:00.000Z',
  });

  // 4) 补发历史版本 v1.9.9：应入库 catalog.releases，但绝不能将 latest.console 从 2.0.0 降级
  const oldTarBuf = Buffer.from('console-tarball-v1.9.9');
  const oldSumsBuf = Buffer.from(`${sha256Hex(oldTarBuf)}  multiagent-autoloop-1.9.9.tar.gz\n`);
  const oldTarPath = join(srcDir, 'multiagent-autoloop-1.9.9.tar.gz');
  const oldSumsPath = join(srcDir, 'SHA256SUMS-1.9.9');
  writeFileSync(oldTarPath, oldTarBuf);
  writeFileSync(oldSumsPath, oldSumsBuf);

  const resBackfill = await syncSingleRelease({
    tag: 'v1.9.9',
    notes: VALID_NOTES,
    assets: [oldTarPath, oldSumsPath],
    githubStore,
    ossStore,
    stateFile,
    now: () => '2026-12-11T12:15:00.000Z',
  });
  assert.equal(resBackfill.switchedLatest, false);

  const catalog = JSON.parse(readFileSync(join(ossDir, 'catalog.json'), 'utf8'));
  assert.equal(catalog.latest.console.tag, 'v2.0.0');
  assert.equal(catalog.latest.app.tag, 'app-v2.0.0');
  assert.equal(catalog.latest.desktop.tag, 'desktop-v2.1.0');
  assert.equal(catalog.releases.length, 4);

  const latestConsoleAlias = JSON.parse(readFileSync(join(ossDir, 'releases/latest/console.json'), 'utf8'));
  assert.equal(latestConsoleAlias.tag, 'v2.0.0');
  assert.deepEqual(readFileSync(join(ossDir, 'releases/v2.0.0/multiagent-autoloop-2.0.0.tar.gz')), tarBuf);
});

test('单端失败保留稳定入口并支持幂等补发；任一端回读 SHA-256 或说明不一致均拒绝切稳定入口', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oss-mirror-fail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const srcDir = join(dir, 'src');
  const ossDir = join(dir, 'oss');
  const stateFile = join(dir, 'mirror-state.json');
  mkdirSync(srcDir, { recursive: true });

  const githubStore = makeFakeGithubStore();
  const ossStore = createLocalOssStore(ossDir);

  // 先发布稳定基线 v2.0.0
  const v200Buf = Buffer.from('stable-v2.0.0');
  const v200Path = join(srcDir, 'multiagent-autoloop-2.0.0.tar.gz');
  const v200Sha = join(srcDir, 'SHA256SUMS-2.0.0');
  writeFileSync(v200Path, v200Buf);
  writeFileSync(v200Sha, `${sha256Hex(v200Buf)}  multiagent-autoloop-2.0.0.tar.gz\n`);
  await syncSingleRelease({ tag: 'v2.0.0', notes: VALID_NOTES, assets: [v200Path, v200Sha], githubStore, ossStore, stateFile });

  // 准备 v2.1.0：模拟 OSS 已写入或 GitHub 上传中途失败
  const v210Buf = Buffer.from('next-v2.1.0-tarball');
  const v210Path = join(srcDir, 'multiagent-autoloop-2.1.0.tar.gz');
  const v210Sha = join(srcDir, 'SHA256SUMS-2.1.0');
  writeFileSync(v210Path, v210Buf);
  writeFileSync(v210Sha, `${sha256Hex(v210Buf)}  multiagent-autoloop-2.1.0.tar.gz\n`);

  // 包装 ossStore 使其首次上传第二个文件时报错（GitHub 已全部成功）
  let failOssOnce = true;
  const flakyOssStore = {
    ...ossStore,
    async putStream(args) {
      if (failOssOnce && args.relPath.endsWith('SHA256SUMS-2.1.0')) {
        failOssOnce = false;
        throw new Error('simulated OSS network reset');
      }
      return ossStore.putStream(args);
    },
  };

  githubStore.uploadCalls.length = 0;
  await assert.rejects(
    () => syncSingleRelease({ tag: 'v2.1.0', notes: VALID_NOTES, assets: [v210Path, v210Sha], githubStore, ossStore: flakyOssStore, stateFile }),
    /OSS|network reset/
  );

  // 验证稳定入口仍停留在 v2.0.0，未被切换！
  const catalogAfterFail = JSON.parse(readFileSync(join(ossDir, 'catalog.json'), 'utf8'));
  assert.equal(catalogAfterFail.latest.console.tag, 'v2.0.0');
  const savedState = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(savedState.tags['v2.1.0'].status, 'partial_failed');
  assert.equal(githubStore.uploadCalls.length, 2);

  // 幂等重跑补发：GitHub 已有同 SHA-256 资产不重复上传，只补传 OSS 缺口并完成切换
  const retryRes = await syncSingleRelease({ tag: 'v2.1.0', notes: VALID_NOTES, assets: [v210Path, v210Sha], githubStore, ossStore: flakyOssStore, stateFile });
  assert.equal(retryRes.ok, true);
  assert.equal(githubStore.uploadCalls.length, 2, 'GitHub 已校验通过的同字节资产幂等跳过重传');
  const catalogAfterRetry = JSON.parse(readFileSync(join(ossDir, 'catalog.json'), 'utf8'));
  assert.equal(catalogAfterRetry.latest.console.tag, 'v2.1.0');

  // 模拟 v2.2.0 回读时端侧字节被篡改：必须拒绝切换稳定入口
  const v220Buf = Buffer.from('next-v2.2.0-tarball');
  const v220Path = join(srcDir, 'multiagent-autoloop-2.2.0.tar.gz');
  const v220Sha = join(srcDir, 'SHA256SUMS-2.2.0');
  writeFileSync(v220Path, v220Buf);
  writeFileSync(v220Sha, `${sha256Hex(v220Buf)}  multiagent-autoloop-2.2.0.tar.gz\n`);
  githubStore.setCorruptAssetOnRead('multiagent-autoloop-2.2.0.tar.gz', 'tampered-bytes');

  await assert.rejects(
    () => syncSingleRelease({ tag: 'v2.2.0', notes: VALID_NOTES, assets: [v220Path, v220Sha], githubStore, ossStore, stateFile }),
    err => err instanceof MirrorError && err.code === 'VERIFICATION_MISMATCH'
  );
  assert.equal(JSON.parse(readFileSync(join(ossDir, 'catalog.json'), 'utf8')).latest.console.tag, 'v2.1.0');

  // 模拟回读时两端发布说明不一致：同样拒绝切换稳定入口
  githubStore.setCorruptAssetOnRead(null, '');
  corruptReset(githubStore);
  githubStore.setTamperNotesOnRead('### 新增\n- 被篡改的不同说明\n### 修复\n- 不一致');
  await assert.rejects(
    () => syncSingleRelease({ tag: 'v2.2.0', notes: VALID_NOTES, assets: [v220Path, v220Sha], githubStore, ossStore, stateFile }),
    err => err instanceof MirrorError && err.code === 'VERIFICATION_MISMATCH'
  );
  assert.equal(JSON.parse(readFileSync(join(ossDir, 'catalog.json'), 'utf8')).latest.console.tag, 'v2.1.0');
  assert.equal(existsSync(join(ossDir, 'releases/latest/console.json')), true);
});

function corruptReset(store) {
  store.setCorruptAssetOnRead('__none__', '');
}

test('CLI 与发布打包守门：未带 --confirm-publish 拒绝真实发布，--dry-run 与 --refresh-stats 及本仓 release.mjs 全量守门通过', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oss-mirror-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) 真实本仓库源码（含新增 scripts/lib/* 与 nomoto-site/index.html）通过 release.mjs 敏感词与内核路径守门，并生成 SHA256SUMS
  const relOut = join(dir, 'rel', 'nomoto-2.0.0');
  const dmgFake = join(dir, 'NoMoTo-2.0.0-arm64.dmg');
  writeFileSync(dmgFake, 'dmg-binary-stub');
  const built = buildRelease({
    sourceRoot: join(import.meta.dirname, '..'),
    outDir: relOut,
    tarball: true,
    dmg: dmgFake,
    sha256sums: true,
  });
  assert.equal(existsSync(built.tarball), true);
  assert.equal(existsSync(built.sha256sums), true);
  assert.equal(built.manifest.attachments.find(a => a.kind === 'dmg')?.status, 'present');

  // 2) CLI --dry-run 本地流式校验通过，不触发网络同步
  const dry = await runMirrorCli([
    '--dry-run',
    '--tag', 'v2.0.0',
    '--previous-tag', 'v1.9.0',
    '--notes', VALID_NOTES,
    '--asset', built.tarball,
    '--asset', built.sha256sums,
  ]);
  assert.equal(dry.ok, true);
  assert.equal(dry.mode, 'dry-run');
  assert.equal(dry.assets.length, 2);

  // 3) CLI 未显式传 --confirm-publish 时拒绝真实发布（防误触线上发布门禁）
  await assert.rejects(
    () => runMirrorCli(['--tag', 'v2.0.0', '--notes', VALID_NOTES, '--asset', built.tarball, '--asset', built.sha256sums]),
    err => err instanceof MirrorError && err.code === 'PUBLISH_CONFIRMATION_REQUIRED'
  );

  // 4) CLI --refresh-stats 串通 SQLite 全站去重与落地页静态回写
  const siteCopy = join(dir, 'index.html');
  writeFileSync(siteCopy, readFileSync(join(import.meta.dirname, '../scripts/lib/nomoto-site/index.html'), 'utf8'));
  const logPath = join(dir, 'oss.log');
  writeFileSync(logPath, '203.0.113.77 - - [12/Dec/2026:10:00:00 +0800] "GET /releases/v2.0.0/multiagent-autoloop-2.0.0.tar.gz HTTP/1.1" 200 1024 "-" "curl"\n');
  const refreshed = await runMirrorCli([
    '--refresh-stats',
    '--db', join(dir, 'stats.sqlite'),
    '--secret-file', join(dir, 'hmac.secret'),
    '--log-file', logPath,
    '--site-html', siteCopy,
  ]);
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.summary.uniqueIps, 1);
  assert.match(readFileSync(siteCopy, 'utf8'), /累计已有 <strong>1<\/strong> 个独立 IP/);
});
