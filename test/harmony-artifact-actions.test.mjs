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


// 假通道：preview-ticket 签发票据 + /download 按 Range 分块供字节（模拟单次响应 5MB 上限的中转）
function makeHtmlPreviewChannel(html, { total = null, ticket = 'tk-1', onDownload } = {}) {
  const CHUNK = 1024 * 1024;
  let body = new Uint8Array(new TextEncoder().encode(html));
  const realTotal = total ?? body.byteLength;
  if (realTotal > body.byteLength) {
    // 模拟更大的真实文件：按样本内容循环填满声明的 total，保证每个 Range 都能取到真实字节
    const grown = new Uint8Array(realTotal);
    for (let off = 0; off < realTotal; off += body.byteLength) {
      grown.set(body.subarray(0, Math.min(body.byteLength, realTotal - off)), off);
    }
    body = grown;
  }
  const calls = [];
  const maxBody = 5 * 1024 * 1024;
  const client = {
    fetchForConsole: async (consoleId, target, init) => {
      assert.equal(consoleId, 'peer_a');
      if (target.startsWith('/api/mobile/sessions/s1/preview-ticket')) {
        assert.equal(init?.method, 'POST', 'preview-ticket 必须走 POST 签发');
        calls.push([target, 'POST']);
        if (ticket === null) return new Response(JSON.stringify({}), { status: 200 });
        return new Response(JSON.stringify({ ticket }), { status: 200 });
      }
      assert.ok(target.startsWith('/api/mobile/sessions/s1/download?path='), `不得再请求 /mobile/preview，实际请求：${target}`);
      const range = String(init?.headers?.range ?? '');
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const end = m ? Math.min(Number(m[2]), realTotal - 1) : realTotal - 1;
      const slice = body.slice(start, end + 1);
      if (slice.byteLength > maxBody) throw new Error(`单次响应 ${slice.byteLength} 字节超过鸿蒙 http.request 5MB 上限`);
      calls.push([target, init?.method ?? 'GET', slice.byteLength]);
      if (onDownload) {
        const injected = onDownload(calls.length, start, realTotal);
        if (injected) return injected;
      }
      return new Response(slice, { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${realTotal}` } });
    },
  };
  return { client, calls };
}

test('原生桥 readArtifactPreview：HTML 产物签发票据后走 1MB 分块下载取正文（不再整包 /mobile/preview），标记 kind=html', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const html = '<!doctype html><html><body><h1>设计稿</h1></body></html>';
  const { client, calls } = makeHtmlPreviewChannel(html);
  const bridge = nativeMod.createNativeCapabilitiesBridge({ tunnelClient: client });
  const res = await bridge.readArtifactPreview({ isMainFrame: true, origin: 'nomoto://console' }, 'peer_a', { sessionId: 's1', path: 'docs/report.html' });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'html');
  assert.equal(res.mimeType, 'text/html');
  assert.equal(res.content, html);
  assert.deepEqual(calls, [
    ['/api/mobile/sessions/s1/preview-ticket?path=docs%2Freport.html', 'POST'],
    ['/api/mobile/sessions/s1/download?path=docs%2Freport.html', 'GET', Buffer.byteLength(html)],
  ]);
  assert.ok(!calls.some(([t]) => String(t).includes('/mobile/preview')), '必须不再请求 /mobile/preview');
});

test('原生桥 HTML 预览通道：413 超 20MB、下载分块失败、缺票据都拒绝渲染而不是把错误 JSON 当 HTML', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const frame = { isMainFrame: true, origin: 'nomoto://console' };
  const overCap = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async () => new Response(JSON.stringify({ error: '该 HTML 文件超过 20MB 在线预览上限', overCap: true }), { status: 413 }),
    },
  });
  const res413 = await overCap.readArtifactPreview(frame, 'peer_a', { sessionId: 's1', path: 'big.html' });
  assert.equal(res413.ok, false);
  assert.match(res413.error, /20MB/);

  // 票据放行但后续分块取正文失败（第 2 块 500）→ ok:false，不返回半成品 HTML
  const brokenChunk = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: makeHtmlPreviewChannel('x'.repeat(1024 * 1024 + 10), {
      onDownload: (n) => (n === 3 ? new Response(JSON.stringify({ error: 'boom' }), { status: 500 }) : undefined),
    }).client,
  });
  const resChunkFail = await brokenChunk.readArtifactPreview(frame, 'peer_a', { sessionId: 's1', path: 'page.htm' });
  assert.equal(resChunkFail.ok, false);
  assert.ok(resChunkFail.error, '分块失败必须给出错误');
  assert.ok(!resChunkFail.content, '分块失败不得返回 content');

  const noTicket = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async () => new Response(JSON.stringify({}), { status: 200 }),
    },
  });
  const resNoTicket = await noTicket.readArtifactPreview(frame, 'peer_a', { sessionId: 's1', path: 'page.html' });
  assert.equal(resNoTicket.ok, false);
  assert.match(resNoTicket.error, /预览凭证/);
});

test('原生桥 HTML 预览大文件：8MB HTML 经 1MB 分块取回（无单次响应超 5MB），正文逐字节相等；分块总量超 20MB 才拒绝', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const frame = { isMainFrame: true, origin: 'nomoto://console' };
  const CHUNK = 1024 * 1024;
  // 约 8MB HTML，且让多字节中文字符恰好横跨 1MB 分块边界（该字符占 3 字节，跨 1048576 处切分）
  const pad = '<div>填充内容</div>';
  const head = '<!doctype html><html><body><h1>大文件设计稿</h1><p>';
  const asciiPad = 'a'.repeat(CHUNK - 2 - Buffer.byteLength(head, 'utf8'));
  const straddled = head + asciiPad;
  assert.equal(Buffer.byteLength(straddled, 'utf8'), CHUNK - 2, '中文样本必须正好停在分块边界前 2 字节');
  assert.equal(Buffer.byteLength(`${straddled}中`, 'utf8'), CHUNK + 1, '该多字节字符必须被 1MB 边界切断');
  const padCount = Math.floor((7 * 1024 * 1024) / Buffer.byteLength(pad, 'utf8'));
  const html = `${straddled}中文内容跨分块边界</p>${pad.repeat(padCount)}</body></html>`;
  const htmlBytes = Buffer.byteLength(html, 'utf8');
  assert.ok(htmlBytes > 7.5 * 1024 * 1024 && htmlBytes < 9 * 1024 * 1024, `样本应为约 8MB HTML，实际 ${htmlBytes}`);
  const { client, calls } = makeHtmlPreviewChannel(html);
  const bridge = nativeMod.createNativeCapabilitiesBridge({ tunnelClient: client });
  const res = await bridge.readArtifactPreview(frame, 'peer_a', { sessionId: 's1', path: 'docs/huge.html' });
  assert.equal(res.ok, true, `8MB HTML 应能预览，实际：${res.error}`);
  assert.equal(res.kind, 'html');
  assert.equal(res.content, html, '解码后正文必须与原文逐字节相等');
  assert.equal(res.name, 'huge.html');
  const downloadCalls = calls.filter(([t]) => !String(t).includes('/preview-ticket'));
  assert.ok(downloadCalls.length >= 8, `8MB 至少分 8 块，实际 ${downloadCalls.length}`);
  for (const [, , size] of downloadCalls) {
    assert.ok(size <= CHUNK, `单次响应不得超过 1MB 分块，实际 ${size}`);
  }
  assert.ok(!calls.some(([t]) => String(t).includes('/mobile/preview')), '不得再请求 /mobile/preview');

  // 票据放行但实际文件 20MB+1：分块取回总量超预览上限时拒绝
  const previewCap = 20 * 1024 * 1024;
  const tooBig = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: makeHtmlPreviewChannel(html, { total: previewCap + 1, onDownload: () => undefined }).client,
  });
  const resTooBig = await tooBig.readArtifactPreview(frame, 'peer_a', { sessionId: 's1', path: 'docs/huge.html' });
  assert.equal(resTooBig.ok, false);
  assert.match(resTooBig.error, /20MB/);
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

test('ArkWeb 容器：控制台 Web 组件必须接 onErrorReceive（白屏可见化）与 onDownloadStart（页面内下载转原生保存），且 onLoadIntercept 放行 inline=1 预览', async () => {
  const { buildIndexPageArkTs } = await import('../scripts/build-harmony.mjs');
  const src = buildIndexPageArkTs();
  assert.match(src, /\.onErrorReceive\(/, '缺少 onErrorReceive，页面加载失败只会白屏');
  assert.match(src, /\.onDownloadStart\(/, '缺少 onDownloadStart，控制台内 <a download> 点击无反应');
  assert.match(src, /\.onLoadIntercept\(/, '缺少 onLoadIntercept，鸿蒙壳内普通下载导航无法转原生保存');
  assert.match(src, /onLoadIntercept[\s\S]{0,1000}getHarmonyQueryParam\([^)]*,\s*'inline'\)\s*===\s*'1'/, 'onLoadIntercept 必须放行 inline=1 内联预览（如 PDF iframe）');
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

test('大文件下载（#1275）：按 1MB Range 分块取回并逐块上报进度，避免整包单次响应撞上中转上限', () => {
  const src = readRepoText('harmony/entry/src/main/ets/NativeCapabilities.ets');
  assert.match(src, /ARTIFACT_DOWNLOAD_CHUNK_BYTES\s*=\s*1024 \* 1024/);
  assert.match(src, /'range':\s*`bytes=0-\$\{ARTIFACT_DOWNLOAD_CHUNK_BYTES - 1\}`/, '首块带 Range');
  assert.match(src, /res\.status !== 206[\s\S]{0,200}partial: false/, '对端不支持 Range（非 206）时按整包处理，其余走分块');
  assert.match(src, /parseContentRangeTotal\(readResponseHeader\(res, 'content-range'\)\)/, '从 content-range 读总大小');
  assert.match(src, /total > ARTIFACT_MAX_IN_MEMORY_BYTES/, '整包进内存的操作（分享/预览）分配前先校验内存保护上限');
  assert.doesNotMatch(src, /ARTIFACT_MAX_DOWNLOAD_BYTES/, '下载保存不再有大小上限常量');
  assert.match(src, /saveStreamToDownloadDir/, '下载保存走分块写盘');
  assert.match(src, /part\.status !== 206/, '后续块必须是 206，否则报错而非拼出残缺文件');
  assert.match(src, /onProgress\(filled, total\)/, '每块完成实时上报进度');
});

test('resolveUniqueFileName：下载目录内同名产物自动编号防覆盖（foo.html -> foo (1).html），无扩展名同样编号', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const takenHtml = new Set(['foo.html', 'foo (1).html']);
  assert.equal(nativeMod.resolveUniqueFileName('foo.html', (name) => takenHtml.has(name)), 'foo (2).html');
  const takenPlain = new Set(['notes']);
  assert.equal(nativeMod.resolveUniqueFileName('notes', (name) => takenPlain.has(name)), 'notes (1)');
  assert.equal(nativeMod.resolveUniqueFileName('fresh.md', () => false), 'fresh.md');
  assert.equal(nativeMod.resolveUniqueFileName('', () => false), 'download');
});

test('createArtifactSaveFn：DOWNLOAD 模式拉取应用下载目录（pickerMode=1、不设伪探针文件名）、URI 持久复用、跨实例隔离、目录失效重拉、权限取消返回 cancelled', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const nativeSrc = readRepoText('harmony/entry/src/main/ets/NativeCapabilities.ets');
  // SDK 里只有 DocumentPickerMode；写错名字要到真实编译才报错
  assert.match(nativeSrc, /picker\.DocumentPickerMode\?\.DOWNLOAD/);
  assert.match(nativeSrc, /new fileUri\.FileUri\(/, '真机 DOWNLOAD 目录写盘/判重必须经 fileUri.FileUri 转本地路径再交给 fileIo');
  assert.match(nativeSrc, /new picker\.DocumentViewPicker\(runtime\.abilityContext\)/, 'Stage 模型真机拉取 DOWNLOAD 目录需透传 abilityContext');

  const pickerCalls = [];
  const dirStore = {
    value: '',
    read: async () => dirStore.value,
    write: async (uri) => { dirStore.value = uri; },
  };
  const files = new Map();
  const keyOf = (dirUri, name) => nativeMod.joinArtifactFileUri(dirUri, name);
  const runtime = {
    documentPicker: {
      save: async (opts) => { pickerCalls.push(opts); return ['file://docs/storage/Download']; },
    },
    downloadDirStore: dirStore,
    fileOps: {
      exists: (dirUri, name) => files.has(keyOf(dirUri, name)),
      write: (dirUri, name, bytes) => { files.set(keyOf(dirUri, name), bytes.length); },
    },
  };
  const saver = nativeMod.createArtifactSaveFn(runtime);
  const first = await saver('report.html', new Uint8Array([1, 2, 3]), undefined);
  assert.equal(first.saved, true);
  assert.equal(pickerCalls.length, 1);
  assert.equal(pickerCalls[0].pickerMode, 1, 'DocumentPickerMode.DOWNLOAD 枚举值必须为 1');
  assert.equal(pickerCalls[0].newFileNames, undefined, 'DOWNLOAD 模式只设 pickerMode，不传伪探针 newFileNames');
  assert.equal(dirStore.value, 'file://docs/storage/Download/', '目录 URI 持久化写回存储');

  // 第二次保存复用已持久化目录（不再调 picker），同名文件自动编号
  const second = await saver('report.html', new Uint8Array([4]), undefined);
  assert.equal(pickerCalls.length, 1, 'URI 复用期间不得重新拉取目录');
  assert.equal(second.fileName, 'report (1).html');
  assert.equal(second.uri, 'file://docs/storage/Download/report (1).html');

  // options.downloadDirUri 优先于存储与缓存
  const third = await saver('a.txt', new Uint8Array([5]), { downloadDirUri: 'file://docs/storage/Other' });
  assert.equal(third.saved, true);
  assert.equal(pickerCalls.length, 1);

  // 独立 saver 实例之间不得串用模块级缓存 URI
  let isolatedPickerCalls = 0;
  const isolatedFiles = new Map();
  const isolatedSaver = nativeMod.createArtifactSaveFn({
    documentPicker: {
      save: async () => { isolatedPickerCalls += 1; return ['file://docs/storage/Isolated']; },
    },
    fileOps: {
      exists: (dirUri, name) => isolatedFiles.has(keyOf(dirUri, name)),
      write: (dirUri, name, bytes) => { isolatedFiles.set(keyOf(dirUri, name), bytes.length); },
    },
  });
  const isoRes = await isolatedSaver('solo.txt', new Uint8Array([9]), undefined);
  assert.equal(isoRes.saved, true);
  assert.equal(isolatedPickerCalls, 1, '独立实例不得复用其他实例缓存的目录 URI');
  assert.equal(isoRes.uri, 'file://docs/storage/Isolated/solo.txt');

  // 目录失效（写盘抛错）→ 丢弃旧 URI，重新拉取 DOWNLOAD 模式目录并重试
  let storeUri = 'file://docs/storage/Stale';
  let fetchCount = 0;
  const runtime2 = {
    documentPicker: {
      save: async () => { fetchCount += 1; return ['file://docs/storage/Fresh']; },
    },
    downloadDirStore: {
      read: async () => storeUri,
      write: async (uri) => { storeUri = uri; },
    },
    fileOps: {
      exists: () => false,
      write: (dirUri) => {
        if (dirUri.startsWith('file://docs/storage/Stale')) throw new Error('EACCES: stale dir');
      },
    },
  };
  const res2 = await nativeMod.createArtifactSaveFn(runtime2)('x.bin', new Uint8Array([1]), undefined);
  assert.equal(res2.saved, true);
  assert.equal(fetchCount, 1, '目录失效后应重新拉取一次 DOWNLOAD 目录');
  assert.equal(storeUri, 'file://docs/storage/Fresh/');

  // 权限取消/目录不可得：picker 返回空 → cancelled，不抛死
  const runtime3 = {
    documentPicker: { save: async () => [] },
    fileOps: { exists: () => false, write: () => {} },
  };
  const res3 = await nativeMod.createArtifactSaveFn(runtime3)('y.bin', new Uint8Array([1]), undefined);
  assert.equal(res3.saved, false);
  assert.equal(res3.cancelled, true);
});

test('downloadArtifact 进度通道：1MB Range 分块连续上报 downloading -> saving -> done（带 savedPath/downloadId）', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const frame = { isMainFrame: true, origin: 'nomoto://console' };
  const CHUNK = 1024 * 1024;
  const total = CHUNK * 2 + 512 * 1024;
  const body = new Uint8Array(total);
  const events = [];
  let fetchCount = 0;
  const bridge = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async (_consoleId, target, init) => {
        assert.ok(target.startsWith('/api/mobile/sessions/s1/download?path='));
        fetchCount += 1;
        const range = String(init?.headers?.range ?? '');
        const m = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = m ? Number(m[1]) : 0;
        const end = m ? Math.min(Number(m[2]), total - 1) : total - 1;
        return new Response(body.slice(start, end + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${total}` },
        });
      },
    },
    saveArtifactImpl: async (fileName) => ({ saved: true, fileName, uri: `file://docs/storage/Download/${fileName}` }),
    onDownloadProgress: (event) => { events.push(event); },
  });
  const res = await bridge.downloadArtifact(frame, 'peer_a', { sessionId: 's1', path: 'big.bin' });
  assert.equal(res.ok, true);
  assert.equal(res.saved, true);
  assert.equal(res.bytes, total);
  assert.equal(fetchCount, 3, '2.5MB 应按 1MB 分 3 块');
  assert.equal(res.downloadId, nativeMod.buildArtifactDownloadId('peer_a', 's1', 'big.bin'));
  assert.equal(res.downloadId, nativeMod.buildArtifactDownloadId('peer_a', 's1', 'big.bin'), 'downloadId 必须稳定可复现');
  assert.deepEqual(events.map((e) => e.phase), ['downloading', 'downloading', 'downloading', 'downloading', 'saving', 'done']);
  assert.deepEqual(events.map((e) => e.loadedBytes), [0, CHUNK, CHUNK * 2, total, total, total]);
  assert.equal(events[0].totalBytes, 0, '下载开始即刻推送初始 0% 进度，避免首块等待期间无反馈');
  assert.ok(events.slice(1).every((e) => e.totalBytes === total));
  assert.ok(events.every((e) => e.downloadId === res.downloadId && e.consoleId === 'peer_a' && e.sessionId === 's1' && e.path === 'big.bin'));
  assert.equal(events[5].percent, 100);
  assert.equal(events[5].savedPath, res.savedPath);
  assert.equal(res.savedPath, 'file://docs/storage/Download/big.bin');
});

function makeStreamBridge(nativeMod, { total, failAtOffset = -1, abortAtOffset = -1, events = [], diskOps = {} } = {}) {
  const CHUNK = 1024 * 1024;
  const disk = { files: new Map(), maxChunk: 0, removed: [] };
  const fetches = [];
  const bridge = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async (_id, _target, init) => {
        const m = /^bytes=(\d+)-(\d+)$/.exec(String(init?.headers?.range ?? ''));
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), total - 1);
        fetches.push(start);
        if (start === failAtOffset) return new Response('boom', { status: 502 });
        if (start === abortAtOffset) {
          return { status: 206, headers: new Headers({ 'content-range': `bytes ${start}-${end}/${total}` }), arrayBuffer: async () => { throw new Error('network reset'); } };
        }
        return new Response(new Uint8Array(end - start + 1).fill(start / CHUNK % 251), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${total}` },
        });
      },
    },
    documentPicker: { save: async () => { disk.pickerCalls = (disk.pickerCalls || 0) + 1; return ['file://docs/storage/Download/']; } },
    downloadDirStore: { read: async () => 'file://docs/storage/Download/', write: async () => {} },
    artifactFileOps: {
      exists: (_dir, name) => disk.files.has(name),
      write: (_dir, name, bytes) => { disk.maxChunk = Math.max(disk.maxChunk, bytes.byteLength); disk.files.set(name, { size: bytes.byteLength, first: bytes[0], last: bytes[bytes.byteLength - 1] }); },
      append: (_dir, name, bytes) => { disk.maxChunk = Math.max(disk.maxChunk, bytes.byteLength); const f = disk.files.get(name); f.size += bytes.byteLength; f.last = bytes[bytes.byteLength - 1]; },
      remove: (_dir, name) => { disk.removed.push(name); disk.files.delete(name); },
      ...diskOps,
    },
    onDownloadProgress: (event) => { events.push(event); },
  });
  return { bridge, disk, fetches };
}

test('downloadArtifact 分块写盘：>300MB 文件逐块追加落盘、不设大小上限，内存只占一块（1MB）', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const frame = { isMainFrame: true, origin: 'nomoto://console' };
  const CHUNK = 1024 * 1024;
  const total = 301 * CHUNK + 512 * 1024;
  const events = [];
  const { bridge, disk, fetches } = makeStreamBridge(nativeMod, { total, events });
  const res = await bridge.downloadArtifact(frame, 'peer_a', { sessionId: 's1', path: 'movie.mp4' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.bytes, total);
  assert.equal(res.savedPath, 'file://docs/storage/Download/movie.mp4');
  assert.equal(disk.files.get('movie.mp4').size, total, '落盘总字节等于文件大小');
  assert.ok(disk.maxChunk <= CHUNK, `任一次写盘不超过 1MB，实际 ${disk.maxChunk}`);
  assert.equal(fetches.length, 302, '首块 + 301 块，每块一次 Range 请求');
  assert.deepEqual(fetches.slice(0, 3), [0, CHUNK, 2 * CHUNK], '按偏移顺序取块');
  assert.equal(events.at(-1).phase, 'done');
  assert.equal(events.at(-1).loadedBytes, total);
  assert.ok(events.some((e) => e.phase === 'downloading' && e.loadedBytes > 300 * CHUNK), '进度越过 300MB 继续上报');
});

test('downloadArtifact 分块写盘：中途分块失败删除半成品并带回「下载失败」原因，不留残缺文件', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const frame = { isMainFrame: true, origin: 'nomoto://console' };
  const CHUNK = 1024 * 1024;
  const events = [];
  const { bridge, disk } = makeStreamBridge(nativeMod, { total: 5 * CHUNK, failAtOffset: 3 * CHUNK, events });
  const res = await bridge.downloadArtifact(frame, 'peer_a', { sessionId: 's1', path: 'broken.bin' });
  assert.equal(res.ok, false);
  assert.match(res.error, /下载失败（分块 502）/);
  assert.deepEqual(disk.removed, ['broken.bin'], '半成品被清理');
  assert.equal(disk.files.size, 0);
  assert.equal(events.at(-1).phase, 'error');
});

test('downloadArtifact 分块写盘：分块响应体读取中途网络异常 → 报下载失败、清理半成品，不重取保存目录、不从头重下', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const frame = { isMainFrame: true, origin: 'nomoto://console' };
  const CHUNK = 1024 * 1024;
  const events = [];
  const { bridge, disk, fetches } = makeStreamBridge(nativeMod, { total: 6 * CHUNK, abortAtOffset: 4 * CHUNK, events });
  const res = await bridge.downloadArtifact(frame, 'peer_a', { sessionId: 's1', path: 'drop.bin' });
  assert.equal(res.ok, false);
  assert.match(res.error, /下载失败（分块读取中断）/);
  assert.deepEqual(disk.removed, ['drop.bin'], '半成品被清理');
  assert.equal(disk.files.size, 0);
  assert.equal(disk.pickerCalls || 0, 0, '网络错误不得触发重新选择下载目录');
  assert.deepEqual(fetches, [0, CHUNK, 2 * CHUNK, 3 * CHUNK, 4 * CHUNK], '不得从首块重新下载');
  assert.equal(events.at(-1).phase, 'error');
});

test('downloadArtifact 分块写盘：同名文件自动编号；文件接口缺少 append 时退回整包保存', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const frame = { isMainFrame: true, origin: 'nomoto://console' };
  const CHUNK = 1024 * 1024;
  const first = makeStreamBridge(nativeMod, { total: 3 * CHUNK });
  first.disk.files.set('dup.bin', { size: 1 });
  const ok = await first.bridge.downloadArtifact(frame, 'peer_a', { sessionId: 's1', path: 'dup.bin' });
  assert.equal(ok.ok, true);
  assert.equal(ok.fileName, 'dup (1).bin');
  assert.equal(first.disk.files.get('dup.bin').size, 1, '旧文件不被覆盖');

  // 自定义文件接口没有 append：退回整包保存（文件在内存保护上限内仍能保存），不写出残缺文件。
  const noAppend = makeStreamBridge(nativeMod, { total: 3 * CHUNK, diskOps: { append: undefined } });
  const fallback = await noAppend.bridge.downloadArtifact(frame, 'peer_a', { sessionId: 's1', path: 'x.bin' });
  assert.equal(fallback.ok, true);
  assert.equal(noAppend.disk.files.get('x.bin').size, 3 * CHUNK, '整包一次写入完整内容');
});

test('downloadArtifact 边界：注入整包保存器时仍有内存保护、下载失败与保存取消都走 error 进度事件且不卡死', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const frame = { isMainFrame: true, origin: 'nomoto://console' };

  // 整包保存器（注入/测试用）需要整个文件进内存：首块 content-range 超过内存保护上限时立即报错，不再继续拉块
  let hugeFetchCount = 0;
  const hugeEvents = [];
  const hugeBridge = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async () => {
        hugeFetchCount += 1;
        const total = 300 * 1024 * 1024 + 1024;
        return new Response(new Uint8Array(16), {
          status: 206,
          headers: { 'content-range': `bytes 0-15/${total}` },
        });
      },
    },
    saveArtifactImpl: async (fileName) => ({ saved: true, fileName }),
    onDownloadProgress: (event) => { hugeEvents.push(event); },
  });
  const hugeRes = await hugeBridge.downloadArtifact(frame, 'peer_a', { sessionId: 's1', path: 'huge.bin' });
  assert.equal(hugeRes.ok, false);
  assert.match(hugeRes.error, /文件过大/);
  assert.equal(hugeFetchCount, 1, '超限后不得继续分块下载');
  assert.equal(hugeEvents.at(-1).phase, 'error');

  // 下载失败（404）→ error 事件
  const failEvents = [];
  const failBridge = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async () => new Response('not found', { status: 404 }),
    },
    onDownloadProgress: (event) => { failEvents.push(event); },
  });
  const failRes = await failBridge.downloadArtifact(frame, 'peer_a', { sessionId: 's1', path: 'gone.zip' });
  assert.equal(failRes.ok, false);
  assert.equal(failEvents.at(-1).phase, 'error');
  assert.ok(failEvents.at(-1).error);

  // 保存被取消 → cancelled 结果 + error 进度事件，不卡死
  const cancelEvents = [];
  const cancelBridge = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    },
    saveArtifactImpl: async () => ({ saved: false, cancelled: true, error: 'SAVE_ARTIFACT_CANCELLED' }),
    onDownloadProgress: (event) => { cancelEvents.push(event); },
  });
  const cancelRes = await cancelBridge.downloadArtifact(frame, 'peer_a', { sessionId: 's1', path: 'keep.zip' });
  assert.equal(cancelRes.ok, false);
  assert.equal(cancelRes.cancelled, true);
  assert.deepEqual(cancelEvents.map((e) => e.phase), ['downloading', 'downloading', 'saving', 'error']);
  assert.equal(cancelEvents.at(-1).error, 'SAVE_ARTIFACT_CANCELLED');
});

test('键盘遮挡（#1272）：鸿蒙外屏文本框聚焦时收起 fixed 底部导航', () => {
  const topbar = readRepoText('public/harmony-topbar.mjs');
  const css = readRepoText('public/harmony-topbar.css');
  assert.match(topbar, /addEventListener\('focusin'[\s\S]*?setAttribute\('data-keyboard-open', '1'\)/);
  assert.match(topbar, /addEventListener\('focusout'[\s\S]*?removeAttribute\('data-keyboard-open'\)/);
  assert.match(css, /html\[data-shell="harmony"\]\[data-fold-mode="outer"\]\[data-keyboard-open\] \.navigation\{display:none\}/);
});

test('底部下载进度浮层：原生下载抽屉与事件推送统一渲染百分比/大小/分享/重试/关闭', async () => {
  const els = new Map();
  const winListeners = new Map();
  const makeEl = (id) => {
    const attrs = new Map();
    const el = {
      id,
      hidden: id === 'download-progress-dock' || id === 'downloads-popup' || id === 'device-prefs-panel' || id === 'artifact-preview-panel',
      disabled: false,
      textContent: '',
      value: '',
      style: {},
      dataset: {},
      children: [],
      listeners: {},
      classList: { toggle() {} },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(type, fn) { this.listeners[type] = fn; },
      replaceChildren(...nodes) { this.children = nodes; },
      appendChild(node) { this.children.push(node); },
      append(...nodes) { this.children.push(...nodes); },
    };
    return el;
  };
  const fakeDoc = {
    documentElement: { dataset: {} },
    activeElement: null,
    getElementById(id) {
      if (!els.has(id)) els.set(id, makeEl(id));
      return els.get(id);
    },
    createElement(tag) { return makeEl(`el:${tag}:${Math.random()}`); },
  };

  let downloadCalls = 0;
  const shareCalls = [];
  let cleared = 0;
  const openCalls = [];
  let nextOpenOutcome = { ok: true, opened: true, fileName: 'report.html' };
  let nextDownloadOutcome = { ok: false, cancelled: true, error: 'SAVE_ARTIFACT_CANCELLED' };
  const fakeWin = {
    innerWidth: 416,
    addEventListener(type, fn) { winListeners.set(type, fn); },
    nomotoHarmonyShell: {
      getActiveConsoleId: () => 'peer_a',
      getShellState: () => ({
        unlocked: true,
        startupReady: true,
        startupGuideNeeded: false,
        activeConsoleId: 'peer_a',
        tabs: [{ consoleId: 'peer_a', title: '主机 A', offline: false }],
        downloadProgress: null,
      }),
      setShellOverlayExpanded: () => ({ ok: true, shellOverlayExpanded: false }),
      getNotificationPermission: async () => ({ ok: true, enabled: true }),
      getLatestDownloadProgress: () => null,
      clearDownloadProgress: () => { cleared += 1; },
      downloadArtifact: async (consoleId, input) => {
        downloadCalls += 1;
        return nextDownloadOutcome;
      },
      openArtifact: async (input) => {
        openCalls.push(input);
        return nextOpenOutcome;
      },
      shareArtifact: async (consoleId, input) => {
        shareCalls.push([consoleId, input]);
        return { ok: true, shared: true, fileName: 'report.html' };
      },
    },
  };

  const prev = { document: globalThis.document, window: globalThis.window };
  globalThis.document = fakeDoc;
  globalThis.window = fakeWin;
  try {
    const mod = await import(`../harmony/entry/src/main/resources/rawfile/shell.mjs?dl-progress=${Date.now()}-${Math.random()}`);
    assert.equal(typeof mod.formatDownloadProgressView, 'function');
    const onProgress = winListeners.get('nomoto:download-progress');
    assert.equal(typeof onProgress, 'function', '壳页必须订阅 nomoto:download-progress 事件');

    // 1) 下载中进度展示：百分比、已下/总大小与进度条宽度
    onProgress({
      detail: {
        downloadId: 'dl-1',
        consoleId: 'peer_a',
        sessionId: 's1',
        path: 'docs/report.html',
        fileName: 'report.html',
        loadedBytes: 1400 * 1024,
        totalBytes: 2048 * 1024,
        percent: 68,
        phase: 'downloading',
      },
    });
    assert.equal(els.get('download-progress-dock').hidden, false);
    assert.equal(els.get('download-progress-dock').dataset.phase, 'downloading');
    assert.equal(els.get('download-progress-fill').style.width, '68%');
    assert.equal(els.get('download-progress-bar').getAttribute('aria-valuenow'), '68');
    assert.match(els.get('download-progress-meta').textContent, /68%/);
    assert.equal(els.get('btn-download-progress-open').hidden, true);
    assert.equal(els.get('btn-download-progress-share').hidden, true);
    assert.equal(els.get('btn-download-progress-retry').hidden, true);

    // 2) 取消/失败：明确提示且可点击重试
    onProgress({
      detail: {
        downloadId: 'dl-1',
        consoleId: 'peer_a',
        sessionId: 's1',
        path: 'docs/report.html',
        fileName: 'report.html',
        loadedBytes: 1400 * 1024,
        totalBytes: 2048 * 1024,
        percent: 68,
        phase: 'error',
        error: 'SAVE_ARTIFACT_CANCELLED',
      },
    });
    assert.equal(els.get('download-progress-dock').dataset.phase, 'error');
    assert.match(els.get('download-progress-title').textContent, /取消/);
    assert.equal(els.get('btn-download-progress-retry').hidden, false);
    assert.equal(els.get('btn-download-progress-close').hidden, false);

    // 点击重试后恢复成功态
    nextDownloadOutcome = { ok: true, saved: true, fileName: 'report.html', savedPath: 'file://docs/Download/report.html', bytes: 2048 * 1024 };
    await els.get('btn-download-progress-retry').listeners.click();
    assert.equal(downloadCalls, 1);
    assert.equal(els.get('download-progress-dock').dataset.phase, 'done');
    assert.equal(els.get('download-progress-title').textContent, '已保存到下载');
    assert.equal(els.get('download-progress-fill').style.width, '100%');
    assert.equal(els.get('btn-download-progress-open').hidden, false);
    assert.equal(els.get('btn-download-progress-share').hidden, false);

    // 3) 完成后支持直接打开、分享与关闭
    await els.get('btn-download-progress-open').listeners.click();
    assert.deepEqual(openCalls, [{ uri: 'file://docs/Download/report.html', fileName: 'report.html' }]);
    assert.match(els.get('download-progress-hint').textContent, /已打开|系统应用/);
    nextOpenOutcome = { ok: false, opened: false, error: 'OPEN_ARTIFACT_NO_APP' };
    await els.get('btn-download-progress-open').listeners.click();
    assert.match(els.get('download-progress-hint').textContent, /分享/);
    await els.get('btn-download-progress-share').listeners.click();
    assert.deepEqual(shareCalls, [['peer_a', { sessionId: 's1', path: 'docs/report.html' }]]);
    els.get('btn-download-progress-close').listeners.click();
    assert.equal(cleared, 1);
    assert.equal(els.get('download-progress-dock').hidden, true);
  } finally {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
  }
});

test('openArtifactUri：校验 file:// URI、按扩展名解析 MIME 并调用 startAbility(viewData + 只读 URI 授权)', async () => {
  const nativeMod = await importArkTs('harmony/entry/src/main/ets/NativeCapabilities.ets');
  assert.equal(typeof nativeMod.openArtifactUri, 'function');

  const started = [];
  const fakeContext = {
    startAbility: async (want) => { started.push(want); },
  };

  // HTML 文件 -> text/html + FLAG_AUTH_READ_URI_PERMISSION
  const htmlRes = await nativeMod.openArtifactUri(
    'file://docs/storage/Users/currentUser/Download/demo.html',
    'demo.html',
    '',
    { abilityContext: fakeContext },
  );
  assert.equal(htmlRes.ok, true);
  assert.equal(htmlRes.opened, true);
  assert.equal(htmlRes.mimeType, 'text/html');
  assert.equal(started.length, 1);
  assert.equal(started[0].action, 'ohos.want.action.viewData');
  assert.equal(started[0].uri, 'file://docs/storage/Users/currentUser/Download/demo.html');
  assert.equal(started[0].type, 'text/html');
  assert.equal(started[0].flags, 0x00000001);

  // PDF / PNG / MD / 未知扩展名 MIME 映射
  await nativeMod.openArtifactUri('file://docs/a.pdf', 'a.pdf', '', { abilityContext: fakeContext });
  await nativeMod.openArtifactUri('file://docs/a.png', 'a.png', '', { abilityContext: fakeContext });
  await nativeMod.openArtifactUri('file://docs/a.md', 'a.md', '', { abilityContext: fakeContext });
  await nativeMod.openArtifactUri('file://docs/a.unknownext', 'a.unknownext', '', { abilityContext: fakeContext });
  assert.deepEqual(started.slice(1).map((w) => w.type), ['application/pdf', 'image/png', 'text/plain', 'application/octet-stream']);

  // 非 file:// URI 硬拦截，不得传给 startAbility
  for (const badUri of ['', 'https://evil.example/a.html', 'javascript:alert(1)', 'autoloop://bind?token=x']) {
    const blocked = await nativeMod.openArtifactUri(badUri, 'demo.html', '', { abilityContext: fakeContext });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.opened, false);
    assert.equal(blocked.error, 'INVALID_OPEN_URI');
  }
  assert.equal(started.length, 5);

  // 无能力匹配/拉起失败返回可读错误码
  const noApp = await nativeMod.openArtifactUri('file://docs/demo.html', 'demo.html', '', {
    abilityContext: {
      startAbility: async () => {
        const err = new Error('no matching ability');
        err.code = 16000001;
        throw err;
      },
    },
  });
  assert.equal(noApp.ok, false);
  assert.equal(noApp.opened, false);
  assert.equal(noApp.error, 'OPEN_ARTIFACT_NO_APP');
});
