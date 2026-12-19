// 鸿蒙壳层产物下载与预览、ArkWeb 容器错误可见性的边界回归测试（RED -> GREEN）
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const readRepoText = rel => readFileSync(path.join(repoRoot, rel), 'utf8');

async function importShell() {
  return import(`../harmony/entry/src/main/resources/rawfile/shell.mjs?artifact-actions=${Date.now()}-${Math.random()}`);
}
async function importArkTs(relPath) {
  const { compileArkTsSource } = await import('../scripts/build-harmony.mjs');
  const jsCode = compileArkTsSource(readRepoText(relPath), relPath);
  return import(`data:text/javascript;base64,${Buffer.from(jsCode, 'utf8').toString('base64')}`);
}

test('产物类型识别：HTML、图片、文本、PDF、视频、安装包/压缩包分类正确，大小格式化正确', async () => {
  const { artifactFileKind, formatArtifactSize, buildArtifactPreviewUrl } = await importShell();
  assert.equal(artifactFileKind('docs/report.html'), 'html');
  assert.equal(artifactFileKind('docs/a.md'), 'text');
  assert.equal(artifactFileKind('docs/a.markdown'), 'text');
  assert.equal(artifactFileKind('docs/pic.PNG'), 'image');
  assert.equal(artifactFileKind('docs/a.pdf'), 'pdf');
  assert.equal(artifactFileKind('docs/a.mp4'), 'video');
  assert.equal(artifactFileKind('hap/nomoto-harmony-2.4.0.app'), 'binary');
  assert.equal(artifactFileKind('hap/nomoto-harmony-2.4.0.app.sha256'), 'binary');
  assert.equal(formatArtifactSize(0), '0 B');
  assert.equal(formatArtifactSize(1536), '1.5 KB');
  assert.equal(buildArtifactPreviewUrl('sess 1', 'docs/a b.html'),
    'nomoto://console/api/scheduling-sessions/sess%201/preview?path=docs%2Fa%20b.html');
});

test('壳控制器：downloadArtifact 与 readArtifactPreview 透传到原生桥', async () => {
  const { createHarmonyShellController } = await importShell();
  const calls = [];
  const ctrl = createHarmonyShellController({
    bridge: {
      downloadArtifact: async (consoleId, input) => { calls.push(['dl', consoleId, input]); return { ok: true, saved: true, fileName: 'a.zip' }; },
      readArtifactPreview: async (consoleId, input) => { calls.push(['pv', consoleId, input]); return { ok: true, kind: 'text', content: '# hi' }; },
    },
  });
  const dl = await ctrl.downloadArtifact('peer_a', 's1', 'docs/a.zip');
  const pv = await ctrl.readArtifactPreview('peer_a', 's1', 'docs/a.md');
  assert.equal(dl.saved, true);
  assert.equal(pv.content, '# hi');
  assert.deepEqual(calls, [
    ['dl', 'peer_a', { sessionId: 's1', path: 'docs/a.zip' }],
    ['pv', 'peer_a', { sessionId: 's1', path: 'docs/a.md' }],
  ]);
});

test('原生桥白名单与实现：必须暴露 downloadArtifact / readArtifactPreview，且拒绝越界路径', async () => {
  const abilityMod = await importArkTs('harmony/entry/src/main/ets/EntryAbility.ets');
  assert.ok(abilityMod.SHELL_PROXY_METHODS.includes('downloadArtifact'), 'SHELL_PROXY_METHODS 缺少 downloadArtifact');
  assert.ok(abilityMod.SHELL_PROXY_METHODS.includes('readArtifactPreview'), 'SHELL_PROXY_METHODS 缺少 readArtifactPreview');

  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  for (const bad of ['../secret.md', 'docs/../../x', '/etc/passwd', 'docs\\a.md', 'docs/%2e%2e/x']) {
    assert.throws(() => nativeMod.validateArtifactActionInput({ sessionId: 's1', path: bad }), /INVALID_ARTIFACT_PATH/);
  }
  assert.throws(() => nativeMod.validateArtifactActionInput({ sessionId: '../s1', path: 'docs/a.md' }), /INVALID_ARTIFACT_SESSION/);
  const ok = nativeMod.validateArtifactActionInput({ sessionId: 's1', path: 'docs/a b.png' });
  assert.equal(ok.path, 'docs/a b.png');

  const saved = [];
  const bridge = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async (consoleId, target) => {
        assert.equal(consoleId, 'peer_a');
        assert.ok(target.startsWith('/api/mobile/sessions/s1/download?path='));
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      },
    },
    saveArtifactImpl: async (fileName, bytes) => { saved.push({ fileName, size: bytes.length }); return { saved: true, fileName }; },
  });
  const frame = { isMainFrame: true, origin: 'nomoto://console' };
  const res = await bridge.downloadArtifact(frame, 'peer_a', { sessionId: 's1', path: 'docs/a.zip' });
  assert.equal(res.saved, true);
  assert.deepEqual(saved, [{ fileName: 'a.zip', size: 4 }]);
  await assert.rejects(() => bridge.downloadArtifact(frame, 'peer_a', { sessionId: 's1', path: '../x.zip' }), /INVALID_ARTIFACT_PATH/);
});

test('ArkWeb 容器：控制台 Web 组件必须接 onErrorReceive（白屏可见化）与 onDownloadStart（页面内下载转原生保存）', async () => {
  const { buildIndexPageArkTs } = await import('../scripts/build-harmony.mjs');
  const src = buildIndexPageArkTs();
  assert.match(src, /\.onErrorReceive\(/, '缺少 onErrorReceive，页面加载失败只会白屏');
  assert.match(src, /\.onDownloadStart\(/, '缺少 onDownloadStart，控制台内 <a download> 点击无反应');
});

test('壳页面 DOM：下载弹窗为每个产物渲染可点的「预览」「下载」按钮，而非纯文本', async () => {
  const shellSrc = readRepoText('harmony/entry/src/main/resources/rawfile/shell.mjs');
  const htmlSrc = readRepoText('harmony/entry/src/main/resources/rawfile/shell.html');
  assert.match(htmlSrc, /id="artifact-preview-panel"[^>]*hidden/, '缺少默认隐藏的产物预览浮层');
  assert.match(shellSrc, /renderDownloadsList/, '下载列表应抽成可复用的 renderDownloadsList 以便重试与刷新');
  assert.doesNotMatch(
    shellSrc,
    /row\.textContent\s*=\s*String\(item\?\.path\s*\|\|\s*item\?\.name\s*\|\|\s*''\)/,
    '下载列表不得再把产物渲染成无按钮的纯文本行',
  );
});

test('鸿蒙品牌图标：构建脚本优先读取鸿蒙专属 app_icon.png（定稿闭合 O 环 + 居中 N+M），不回退到旧蓝色双斜 T', async () => {
  const { loadBrandIconPng } = await import('../scripts/build-harmony.mjs');
  const { createHash } = await import('node:crypto');
  const committed = readFileSync(path.join(repoRoot, 'harmony/AppScope/resources/base/media/app_icon.png'));
  const built = loadBrandIconPng(repoRoot);
  assert.equal(
    createHash('sha256').update(built).digest('hex'),
    createHash('sha256').update(committed).digest('hex'),
    'loadBrandIconPng 必须返回鸿蒙专属定稿图标',
  );
});

test('DOM 固化：鸿蒙壳层标签栏按键复用不整棵重建，编辑中的绑定码不被状态同步覆盖', () => {
  const src = readRepoText('harmony/entry/src/main/resources/rawfile/shell.mjs');
  assert.match(src, /tabsList\.children/, '标签栏应复用已有子节点');
  assert.doesNotMatch(src, /tabsList\.replaceChildren\(\)/, '标签栏不得每次状态同步都 replaceChildren');
  assert.match(src, /document\.activeElement\s*!==\s*bindInput/, '绑定码输入框聚焦编辑时不得被 pendingBindUri 覆盖');
  assert.match(src, /listEl\.scrollTop\s*=\s*prevScrollTop/, '下载列表重绘后应恢复滚动位置');
});
