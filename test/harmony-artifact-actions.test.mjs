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
  const { artifactFileKind, formatArtifactSize, buildArtifactPreviewSrcdoc } = await importShell();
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
  const srcdoc = buildArtifactPreviewSrcdoc('<!doctype html><html><head><title>T</title></head><body>hi</body></html>');
  assert.match(srcdoc, /http-equiv="Content-Security-Policy"/);
  assert.match(srcdoc, /default-src 'none'/);
  assert.match(srcdoc, /<title>T<\/title><\/head><body>hi<\/body>/);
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


test('原生桥 readArtifactPreview：HTML 产物经 /file 读取并标记为 kind=html，供壳层 srcdoc 渲染', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const html = '<!doctype html><html><body><h1>设计稿</h1></body></html>';
  const bridge = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async (consoleId, target) => {
        assert.equal(consoleId, 'peer_a');
        assert.equal(target, '/api/mobile/sessions/s1/file?path=docs%2Freport.html');
        return new Response(JSON.stringify({ name: 'report.html', content: html }), { status: 200 });
      },
    },
  });
  const res = await bridge.readArtifactPreview({ isMainFrame: true, origin: 'nomoto://console' }, 'peer_a', { sessionId: 's1', path: 'docs/report.html' });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'html');
  assert.equal(res.mimeType, 'text/html');
  assert.equal(res.content, html);
});

test('壳页面 HTML 产物预览：经原生桥按 consoleId 拉取 HTML 并用 sandbox srcdoc 渲染，不依赖 nomoto:// scheme handler', async () => {
  const bridgeCalls = [];
  const created = [];
  const els = new Map();
  const makeEl = id => {
    const el = {
      id, hidden: false, textContent: '', value: '', scrollTop: 0, dataset: {}, children: [],
      attrs: {}, listeners: {}, style: {},
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(type, fn) { this.listeners[type] = fn; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      removeAttribute(k) { delete this.attrs[k]; },
      appendChild(child) { this.children.push(child); return child; },
      append(...kids) { this.children.push(...kids); },
      replaceChildren() { this.children = []; },
      remove() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    created.push(el);
    return el;
  };
  const fakeDoc = {
    getElementById: id => (els.get(id) || els.set(id, makeEl(id)).get(id)),
    documentElement: { dataset: {} },
    createElement: tag => makeEl(`tag:${tag}`),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const fakeWin = {
    innerWidth: 800,
    addEventListener() {},
    setInterval() {},
    nomotoHarmonyShell: {
      getShellState: () => ({ unlocked: true, activeConsoleId: 'peer_a', tabs: [{ consoleId: 'peer_a', title: '控制台A', routeState: 'direct' }] }),
      getActiveConsoleId: () => 'peer_a',
      listDownloads: async () => ({ files: [{ name: 'report.html', path: 'docs/report.html', sessionId: 's1', size: 128 }] }),
      readArtifactPreview: async (consoleId, input) => {
        bridgeCalls.push([consoleId, input]);
        return { ok: true, kind: 'html', mimeType: 'text/html', content: '<!doctype html><html><head></head><body><h1>预览正文</h1></body></html>' };
      },
    },
  };
  const prev = { document: globalThis.document, window: globalThis.window };
  globalThis.document = fakeDoc;
  globalThis.window = fakeWin;
  try {
    fakeDoc.getElementById('downloads-popup').hidden = true;
    const mod = await import(`../harmony/entry/src/main/resources/rawfile/shell.mjs?html-srcdoc=${Date.now()}-${Math.random()}`);
    assert.equal(typeof mod.buildArtifactPreviewSrcdoc, 'function');
    await els.get('btn-downloads').listeners.click();
    const listEl = els.get('downloads-list');
    const row = listEl.children[0];
    const actions = row.children[2];
    const previewBtn = actions.children[0];
    assert.equal(previewBtn.textContent, '预览');
    await previewBtn.listeners.click();
    const frame = els.get('artifact-preview-frame');
    assert.equal(els.get('artifact-preview-panel').hidden, false);
    assert.deepEqual(bridgeCalls, [['peer_a', { sessionId: 's1', path: 'docs/report.html' }]]);
    assert.equal(frame.hidden, false);
    assert.equal(frame.getAttribute('src'), null, '壳 WebView 未注册 nomoto scheme handler，不得给 iframe 设置 nomoto:// src');
    assert.match(frame.srcdoc, /http-equiv="Content-Security-Policy"/);
    assert.match(frame.srcdoc, /预览正文/);
  } finally {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
  }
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
  assert.match(src, /\.onLoadIntercept\(/, '缺少 onLoadIntercept，鸿蒙壳内普通下载导航无法转原生保存');
  assert.match(src, /onLoadIntercept[\s\S]{0,1000}getShellBridge\(\)\.downloadArtifact\(tab\.consoleId/);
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

test('DOM 固化：鸿蒙壳控制台下拉只在选项变化时重建，编辑中的绑定码不被状态同步覆盖', () => {
  const src = readRepoText('harmony/entry/src/main/resources/rawfile/shell.mjs');
  assert.match(src, /document\.activeElement\s*!==\s*consoleSelect/, '聚焦的控制台下拉不得被状态同步打断');
  assert.match(src, /if \(optionsSig !== consoleOptionsSig\)[\s\S]*?consoleSelect\.replaceChildren\(\.\.\.options\)[\s\S]*?consoleOptionsSig = optionsSig/, '下拉选项只随控制台列表变化重建');
  assert.match(src, /document\.activeElement\s*!==\s*bindInput/, '绑定码输入框聚焦编辑时不得被 pendingBindUri 覆盖');
  assert.match(src, /listEl\.scrollTop\s*=\s*prevScrollTop/, '下载列表重绘后应恢复滚动位置');
});

test('大文件下载（#1275）：按 Range 分块取回，避免整包单次响应撞上中转上限', () => {
  const src = readRepoText('harmony/entry/src/main/ets/NativeCapabilities.ets');
  assert.match(src, /ARTIFACT_DOWNLOAD_CHUNK_BYTES\s*=\s*8 \* 1024 \* 1024/);
  assert.match(src, /'range':\s*`bytes=0-\$\{ARTIFACT_DOWNLOAD_CHUNK_BYTES - 1\}`/, '首块带 Range');
  assert.match(src, /res\.status === 206/, '对端支持 Range 时走分块');
  assert.match(src, /parseContentRangeTotal\(readResponseHeader\(res, 'content-range'\)\)/, '从 content-range 读总大小');
  assert.match(src, /total > ARTIFACT_MAX_DOWNLOAD_BYTES/, '分配整块内存前先校验 300MB 上限');
  assert.match(src, /part\.status !== 206/, '后续块必须是 206，否则报错而非拼出残缺文件');
});

test('键盘遮挡（#1272）：鸿蒙外屏文本框聚焦时收起 fixed 底部导航', () => {
  const topbar = readRepoText('public/harmony-topbar.mjs');
  const css = readRepoText('public/harmony-topbar.css');
  assert.match(topbar, /addEventListener\('focusin'[\s\S]*?setAttribute\('data-keyboard-open', '1'\)/);
  assert.match(topbar, /addEventListener\('focusout'[\s\S]*?removeAttribute\('data-keyboard-open'\)/);
  assert.match(css, /html\[data-shell="harmony"\]\[data-fold-mode="outer"\]\[data-keyboard-open\] \.navigation\{display:none\}/);
});
