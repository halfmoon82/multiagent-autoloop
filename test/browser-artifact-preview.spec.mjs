// 全屏产物预览浏览器回归（DAG 节点 preview-fullscreen）：
// 覆盖网页（1440×900）、Mac 设备视图（desktop/src/device-view.mjs）、鸿蒙内外屏（850×601 / 416×608）
// 与安卓 App（mobile/app/www/pages/artifacts.mjs + artifacts.css）的全类型全屏预览、顶栏、Range 206、
// 缩放、HTML 沙箱、可执行文件不运行、离开/折叠自动停播与 App CSP media-src。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { readArtifact, resolveDownload } from '../src/artifacts.mjs';
import { createDeviceView } from '../desktop/src/device-view.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const WORKSPACE_TMP = path.join(process.cwd(), '.tmp');
mkdirSync(WORKSPACE_TMP, { recursive: true });
const root = mkdtempSync(path.join(WORKSPACE_TMP, 'preview-fullscreen-'));

// 合法 1×1 PNG（避免图片解码报错）
const ONE_PX_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf00000201010018dd8d2b0000000049454e44ae426082',
  'hex',
);
const FAKE_MP4 = Buffer.concat([Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'), Buffer.alloc(4096, 0x22)]);
const FAKE_M4A = Buffer.concat([Buffer.from('00000018667479704d344120000000004d34412069736f6d', 'hex'), Buffer.alloc(2048, 0x33)]);
const FAKE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#0f3d2e"/></svg>';
const FAKE_HTML = '<!doctype html><html><body><h1>全屏沙箱稿</h1><script>document.body.dataset.ran="1";try{window.top.document.documentElement.dataset.pwned="1"}catch{}</script></body></html>';
const FAKE_HTML_2MB = `<!doctype html><html><body><h1>2MB 图文稿</h1><img id="embedded-img" src="data:image/png;base64,${ONE_PX_PNG.toString('base64')}" alt="截图"><!-- ${'X'.repeat(2 * 1024 * 1024)} --></body></html>`;
const FAKE_HTML_OVER_20MB = `<!doctype html><html><body>${'Z'.repeat(20 * 1024 * 1024 + 2048)}</body></html>`;
const FAKE_EXE = Buffer.from('MZ\x90\x00not-executed-binary');
const FAKE_HAP = Buffer.from('PK\x03\x04harmony-package-bytes');

async function verifyDesktopDeviceView() {
  const bindingStore = {
    getConsole: id => (id === 'c1' ? { id: 'c1', origin: 'https://console.example.com' } : null),
    getDeviceToken: id => (id === 'c1' ? 'dev-token-123' : null),
  };
  const view = createDeviceView({
    bindingStore,
    consoleId: 'c1',
    canAccess: () => true,
    fetchImpl: async (url, init = {}) => {
      const target = String(url);
      if (target.includes('/preview-ticket')) {
        return Response.json({ ticket: 't-html-1', url: '/mobile/preview?ticket=t-html-1' });
      }
      if (target.includes('/api/mobile/sessions/s1/download?path=page.html')) {
        return new Response(FAKE_HTML, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      if (target.includes('/download') && String(init?.headers?.range || '').startsWith('bytes=')) {
        return new Response(FAKE_MP4.subarray(0, 16), {
          status: 206,
          headers: {
            'content-type': 'video/mp4',
            'content-range': `bytes 0-15/${FAKE_MP4.length}`,
            'accept-ranges': 'bytes',
            'content-length': '16',
          },
        });
      }
      return Response.json({ ok: true });
    },
  });

  const indexRes = await view(new Request('nomoto://console/index.html'));
  assert.equal(indexRes.status, 200);
  const csp = indexRes.headers.get('content-security-policy') || '';
  assert.match(csp, /media-src[^;]*'self'/, 'Mac device-view CSP media-src 须允许 self');
  assert.match(csp, /media-src[^;]*nomoto:\/\/console/, 'Mac device-view CSP media-src 须允许控制台协议源');
  assert.match(csp, /media-src[^;]*blob:/, 'Mac device-view CSP media-src 须允许 blob:');
  await indexRes.text();

  const htmlRes = await view(new Request('nomoto://console/api/scheduling-sessions/s1/preview?path=page.html'));
  assert.equal(htmlRes.status, 200);
  const htmlCsp = htmlRes.headers.get('content-security-policy') || '';
  assert.match(htmlCsp, /sandbox allow-scripts/, 'Mac HTML 预览须保持沙箱');
  assert.match(htmlCsp, /media-src[^;]*data:[^;]*blob:/, 'Mac HTML 预览 CSP media-src 须允许内联媒体');
  await htmlRes.text();

  const rangeRes = await view(new Request('nomoto://console/api/scheduling-sessions/s1/download?path=clip.mp4&inline=1', {
    headers: { range: 'bytes=0-15' },
  }));
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-type'), 'video/mp4');
  assert.equal(rangeRes.headers.get('content-disposition'), null);
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), FAKE_MP4.subarray(0, 16));
}

async function verifyWebAndHarmony(browser) {
  const projDir = path.join(root, 'proj');
  mkdirSync(path.join(projDir, '.git'), { recursive: true });
  mkdirSync(path.join(projDir, 'out'), { recursive: true });
  writeFileSync(path.join(projDir, 'out', 'clip.mp4'), FAKE_MP4);
  writeFileSync(path.join(projDir, 'out', 'voice.m4a'), FAKE_M4A);
  writeFileSync(path.join(projDir, 'out', 'photo.png'), ONE_PX_PNG);
  writeFileSync(path.join(projDir, 'out', 'diagram.svg'), FAKE_SVG);
  writeFileSync(path.join(projDir, 'out', 'page.html'), FAKE_HTML);
  writeFileSync(path.join(projDir, 'out', 'design-2mb.html'), FAKE_HTML_2MB);
  writeFileSync(path.join(projDir, 'out', 'huge-21mb.html'), FAKE_HTML_OVER_20MB);
  writeFileSync(path.join(projDir, 'out', 'tool.exe'), FAKE_EXE);
  writeFileSync(path.join(projDir, 'out', 'app.hap'), FAKE_HAP);

  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    sources: { local: { name: '本机' } },
    rules: [{ name: '预览验证', when: { cron: '0 9 * * *' }, to: 'fake', cwd: projDir, prompt: 'test', resume: false }],
    elsewhere: [],
  }));

  const artifactFiles = [
    { path: 'out/clip.mp4', name: 'clip.mp4', size: FAKE_MP4.length, at: '2026-12-22T01:00:00Z', kind: 'file' },
    { path: 'out/voice.m4a', name: 'voice.m4a', size: FAKE_M4A.length, at: '2026-12-22T01:01:00Z', kind: 'file' },
    { path: 'out/photo.png', name: 'photo.png', size: ONE_PX_PNG.length, at: '2026-12-22T01:02:00Z', kind: 'file' },
    { path: 'out/diagram.svg', name: 'diagram.svg', size: Buffer.byteLength(FAKE_SVG), at: '2026-12-22T01:03:00Z', kind: 'file' },
    { path: 'out/page.html', name: 'page.html', size: Buffer.byteLength(FAKE_HTML), at: '2026-12-22T01:04:00Z', kind: 'doc' },
    { path: 'out/design-2mb.html', name: 'design-2mb.html', size: Buffer.byteLength(FAKE_HTML_2MB), at: '2026-12-22T01:04:10Z', kind: 'doc' },
    { path: 'out/huge-21mb.html', name: 'huge-21mb.html', size: Buffer.byteLength(FAKE_HTML_OVER_20MB), at: '2026-12-22T01:04:20Z', kind: 'doc' },
    { path: 'out/missing.html', name: 'missing.html', size: 128, at: '2026-12-22T01:04:30Z', kind: 'doc' },
    { path: 'out/tool.exe', name: 'tool.exe', size: FAKE_EXE.length, at: '2026-12-22T01:05:00Z', kind: 'file' },
    { path: 'out/app.hap', name: 'app.hap', size: FAKE_HAP.length, at: '2026-12-22T01:06:00Z', kind: 'file' },
  ];
  const sessionRecord = {
    id: 'sess-preview',
    kind: 'scheduling',
    status: 'idle',
    busy: false,
    statusText: '待命',
    cwd: projDir,
    project: projDir,
    prompt: '全屏预览测试会话',
    messages: [{ role: 'user', text: '测试产物预览', at: '2026-12-22T00:00:00Z' }],
    createdAt: '2026-12-22T00:00:00Z',
    updatedAt: '2026-12-22T01:06:00Z',
  };
  const schedulingSessions = {
    async list() { return [sessionRecord]; },
    async listArchived() { return []; },
    async listSessionArtifacts(id) {
      assert.equal(id, 'sess-preview');
      return artifactFiles;
    },
    async readSessionArtifact(id, relPath) {
      assert.equal(id, 'sess-preview');
      try {
        return readArtifact(projDir, relPath);
      } catch (error) {
        const err = new Error(error.message);
        err.status = /越界|不支持|过大/.test(error.message) ? 400 : 404;
        throw err;
      }
    },
    async resolveSessionDownload(id, relPath) {
      assert.equal(id, 'sess-preview');
      return resolveDownload(projDir, relPath);
    },
    dispose() {},
  };

  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state'
    ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] }
    : { ok: true }));
  const consoleServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'k',
    rulesFile: path.join(root, 'rules.json'),
    root,
    projectRoots: [root],
  }, schedulingSessions);
  const url = await listen(consoleServer);

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    await page.addInitScript(() => {
      window.__pauseCount = 0;
      const origPause = HTMLMediaElement.prototype.pause;
      HTMLMediaElement.prototype.pause = function patchedPause(...args) {
        window.__pauseCount += 1;
        return origPause.apply(this, args);
      };
    });

    await page.goto(url, { waitUntil: 'load' });
    await page.getByRole('button', { name: '会话管理', exact: false }).click();
    await page.getByRole('button', { name: '产物', exact: true }).click();
    await page.getByRole('button', { name: '预览 out/clip.mp4' }).waitFor({ timeout: 5000 });
    for (const rel of ['out/clip.mp4', 'out/voice.m4a', 'out/photo.png', 'out/diagram.svg', 'out/page.html', 'out/tool.exe', 'out/app.hap']) {
      assert.equal(await page.locator(`button[data-action="artifact-view"][data-path="${rel}"]`).count(), 1, `会话产物面板须为 ${rel} 提供预览入口`);
    }

    // 1. 视频全屏预览 + Range 206 + 倍速 + 退出停播
    await page.locator('button[data-action="artifact-view"][data-path="out/clip.mp4"]').click();
    await page.locator('#artifact-dialog[open]').waitFor({ timeout: 5000 });
    const videoInfo = await page.evaluate(async () => {
      const dialog = document.getElementById('artifact-dialog');
      const rect = dialog.getBoundingClientRect();
      const video = dialog.querySelector('video.artifact-video');
      const back = document.getElementById('artifact-dialog-back');
      const title = document.getElementById('artifact-title');
      const dl = document.getElementById('artifact-dialog-download');
      const share = document.getElementById('artifact-dialog-share');
      const rate15 = [...dialog.querySelectorAll('.artifact-rate-btn')].find(b => b.textContent.trim() === '1.5x');
      if (rate15) rate15.click();
      const rangeResp = await fetch(video.getAttribute('src'), { headers: { Range: 'bytes=0-15' } });
      return {
        fullscreen: dialog.dataset.fullscreen,
        width: rect.width,
        height: rect.height,
        vw: window.innerWidth,
        vh: window.innerHeight,
        backText: back?.textContent?.trim() || '',
        titleText: title?.textContent?.trim() || '',
        dlText: dl?.textContent?.trim() || '',
        shareText: share?.textContent?.trim() || '',
        hasVideo: Boolean(video),
        controls: Boolean(video?.controls),
        playbackRate: video?.playbackRate,
        rangeStatus: rangeResp.status,
        rangeContentType: rangeResp.headers.get('content-type') || '',
      };
    });
    assert.equal(videoInfo.fullscreen, '1');
    assert.ok(videoInfo.width >= videoInfo.vw - 2 && videoInfo.height >= videoInfo.vh - 2, `视频预览须全屏打开，实际 ${videoInfo.width}x${videoInfo.height} vs ${videoInfo.vw}x${videoInfo.vh}`);
    assert.match(videoInfo.backText, /返回/);
    assert.equal(videoInfo.titleText, 'clip.mp4');
    assert.equal(videoInfo.dlText, '下载');
    assert.equal(videoInfo.shareText, '分享');
    assert.equal(videoInfo.hasVideo, true);
    assert.equal(videoInfo.controls, true);
    assert.equal(videoInfo.playbackRate, 1.5, '倍速按钮须调整 video.playbackRate');
    assert.equal(videoInfo.rangeStatus, 206, '视频进度拖动依赖服务端 206 Range 响应');
    assert.match(videoInfo.rangeContentType, /^video\/mp4/);

    const pausesBeforeBack = await page.evaluate(() => window.__pauseCount);
    await page.locator('#artifact-dialog-back').click();
    await page.locator('#artifact-dialog').waitFor({ state: 'hidden', timeout: 5000 });
    const pausesAfterBack = await page.evaluate(() => window.__pauseCount);
    assert.ok(pausesAfterBack > pausesBeforeBack, '离开预览须自动暂停视频');

    await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
    await page.locator('button[data-action="artifact-view"][data-path="out/tool.exe"]').click();
    await page.locator('#artifact-dialog[open]').waitFor();
    assert.equal(await page.textContent('#artifact-dialog-share'), 'Share');
    assert.match(await page.locator('#artifact-body').textContent(), /Executable or installer files do not run in preview/);
    assert.match(await page.locator('#artifact-body').textContent(), /tool\.exe/);
    await page.locator('#artifact-dialog-back').click();
    await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));

    // 2. 鸿蒙内屏（850×601）→ 外屏折叠（416×608）停播与全屏顶栏
    await page.evaluate(() => { document.documentElement.dataset.shell = 'harmony'; });
    await page.setViewportSize({ width: 850, height: 601 });
    await page.locator('button[data-action="artifact-view"][data-path="out/clip.mp4"]').click();
    await page.locator('#artifact-dialog[open]').waitFor({ timeout: 5000 });
    const pausesBeforeFold = await page.evaluate(() => window.__pauseCount);
    await page.setViewportSize({ width: 416, height: 608 });
    await page.waitForTimeout(150);
    const foldCheck = await page.evaluate(() => {
      const dialog = document.getElementById('artifact-dialog');
      const rect = dialog.getBoundingClientRect();
      return {
        pauseCount: window.__pauseCount,
        width: rect.width,
        height: rect.height,
        vw: window.innerWidth,
        vh: window.innerHeight,
        backVisible: getComputedStyle(document.getElementById('artifact-dialog-back')).display !== 'none',
        shareVisible: getComputedStyle(document.getElementById('artifact-dialog-share')).display !== 'none',
      };
    });
    assert.ok(foldCheck.pauseCount > pausesBeforeFold, '鸿蒙从内屏折叠到外屏时须自动暂停媒体');
    assert.ok(foldCheck.width >= foldCheck.vw - 2 && foldCheck.height >= foldCheck.vh - 2, '鸿蒙外屏预览须全屏');
    assert.equal(foldCheck.backVisible, true);
    assert.equal(foldCheck.shareVisible, true);
    await page.locator('#artifact-dialog-back').click();
    await page.locator('#artifact-dialog').waitFor({ state: 'hidden', timeout: 5000 });

    // 恢复桌面常规视口
    await page.evaluate(() => { delete document.documentElement.dataset.shell; });
    await page.setViewportSize({ width: 1440, height: 900 });

    // 3. 音频卡片播放器 + 倍速 + 离开停播
    await page.locator('button[data-action="artifact-view"][data-path="out/voice.m4a"]').click();
    await page.locator('#artifact-dialog[open]').waitFor({ timeout: 5000 });
    const audioInfo = await page.evaluate(async () => {
      const dialog = document.getElementById('artifact-dialog');
      const card = dialog.querySelector('.artifact-audio-card');
      const audio = dialog.querySelector('audio.artifact-audio');
      const rate125 = [...dialog.querySelectorAll('.artifact-rate-btn')].find(b => b.textContent.trim() === '1.25x');
      if (rate125) rate125.click();
      const rangeResp = await fetch(audio.getAttribute('src'), { headers: { Range: 'bytes=0-15' } });
      return {
        hasCard: Boolean(card),
        hasAudio: Boolean(audio),
        controls: Boolean(audio?.controls),
        playbackRate: audio?.playbackRate,
        rangeStatus: rangeResp.status,
      };
    });
    assert.equal(audioInfo.hasCard, true, '音频须使用卡片播放器');
    assert.equal(audioInfo.hasAudio, true);
    assert.equal(audioInfo.controls, true);
    assert.equal(audioInfo.playbackRate, 1.25);
    assert.equal(audioInfo.rangeStatus, 206);
    const audioPausesBefore = await page.evaluate(() => window.__pauseCount);
    await page.locator('#artifact-dialog-back').click();
    await page.locator('#artifact-dialog').waitFor({ state: 'hidden', timeout: 5000 });
    assert.ok(await page.evaluate(() => window.__pauseCount) > audioPausesBefore, '离开音频预览须自动暂停');

    // 4. 图片缩放 + SVG 只按 <img> 渲染
    await page.locator('button[data-action="artifact-view"][data-path="out/photo.png"]').click();
    await page.locator('#artifact-dialog[open]').waitFor({ timeout: 5000 });
    const imgZoom = await page.evaluate(() => {
      const dialog = document.getElementById('artifact-dialog');
      const img = dialog.querySelector('img.artifact-image');
      const zoomIn = dialog.querySelector('.artifact-zoom-in');
      const zoomReset = dialog.querySelector('.artifact-zoom-reset');
      const initial = Number(img?.dataset.zoom || '1');
      zoomIn?.click();
      const afterIn = Number(img?.dataset.zoom || '1');
      zoomReset?.click();
      const afterReset = Number(img?.dataset.zoom || '1');
      return { hasImg: Boolean(img), initial, afterIn, afterReset };
    });
    assert.equal(imgZoom.hasImg, true);
    assert.equal(imgZoom.initial, 1);
    assert.ok(imgZoom.afterIn > 1, '图片放大按钮须增大缩放倍数');
    assert.equal(imgZoom.afterReset, 1, '重置按钮须恢复 1x');
    await page.locator('#artifact-dialog-back').click();
    await page.locator('#artifact-dialog').waitFor({ state: 'hidden', timeout: 5000 });

    await page.locator('button[data-action="artifact-view"][data-path="out/diagram.svg"]').click();
    await page.locator('#artifact-dialog[open]').waitFor({ timeout: 5000 });
    const svgCheck = await page.evaluate(() => {
      const dialog = document.getElementById('artifact-dialog');
      return {
        imgCount: dialog.querySelectorAll('img.artifact-image').length,
        iframeCount: dialog.querySelectorAll('iframe').length,
      };
    });
    assert.equal(svgCheck.imgCount, 1, 'SVG 须按 <img> 渲染');
    assert.equal(svgCheck.iframeCount, 0, 'SVG 不得按 HTML iframe 渲染');
    await page.locator('#artifact-dialog-back').click();
    await page.locator('#artifact-dialog').waitFor({ state: 'hidden', timeout: 5000 });

    // 5. HTML 全屏且仍在沙箱
    await page.locator('button[data-action="artifact-view"][data-path="out/page.html"]').click();
    await page.locator('#artifact-dialog[open]').waitFor({ timeout: 5000 });
    const htmlCheck = await page.evaluate(() => {
      const dialog = document.getElementById('artifact-dialog');
      const frame = dialog.querySelector('iframe.artifact-frame');
      const rect = frame?.getBoundingClientRect();
      return {
        sandbox: frame?.getAttribute('sandbox') || '',
        src: frame?.getAttribute('src') || '',
        height: rect?.height || 0,
        vh: window.innerHeight,
        pwned: document.documentElement.dataset.pwned || '',
      };
    });
    assert.equal(htmlCheck.sandbox, 'allow-scripts', 'HTML 预览须保留 allow-scripts 且禁止 allow-same-origin');
    assert.match(htmlCheck.src, /\/preview\?path=/);
    assert.ok(htmlCheck.height >= htmlCheck.vh * 0.7, `HTML 预览 iframe 须全屏展开（height=${htmlCheck.height}, vh=${htmlCheck.vh}）`);
    assert.equal(htmlCheck.pwned, '');
    await page.locator('#artifact-dialog-back').click();
    await page.locator('#artifact-dialog').waitFor({ state: 'hidden', timeout: 5000 });

    // 5b. 2MB 含 base64 图片 HTML：不发多余 /file 请求，正常渲染图文且内嵌图片解码成功
    const fileRequests = [];
    const onReq = req => { if (req.url().includes('/file?')) fileRequests.push(req.url()); };
    page.on('request', onReq);
    await page.locator('button[data-action="artifact-view"][data-path="out/design-2mb.html"]').click();
    await page.locator('#artifact-dialog[open]').waitFor({ timeout: 5000 });
    let twoMbFrame = null;
    for (let i = 0; i < 20 && !twoMbFrame; i += 1) {
      twoMbFrame = page.frames().find(fr => (fr.url() || '').includes('design-2mb.html'));
      if (!twoMbFrame) await page.waitForTimeout(150);
    }
    assert.ok(twoMbFrame, '2MB HTML iframe 须加载成功');
    await twoMbFrame.waitForFunction(() => {
      const img = document.getElementById('embedded-img');
      return Boolean(img && img.complete && img.naturalWidth > 0);
    }, null, { timeout: 5000 });
    const twoMbText = await twoMbFrame.evaluate(() => document.body.innerText); // atomic-ok: frame 内单次读取文本
    assert.match(twoMbText, /2MB 图文稿/);
    assert.equal(fileRequests.length, 0, 'HTML 预览不得再发多余的 500KB 受限 /file 请求');
    page.off('request', onReq);
    await page.locator('#artifact-dialog-back').click();
    await page.locator('#artifact-dialog').waitFor({ state: 'hidden', timeout: 5000 });

    // 5c. 超 20MB 与缺失 HTML：展示友好错误卡 + 下载按钮，不挂载 iframe、不出现裸 JSON
    for (const badPath of ['out/huge-21mb.html', 'out/missing.html']) {
      await page.locator(`button[data-action="artifact-view"][data-path="${badPath}"]`).click();
      await page.locator('#artifact-dialog[open]').waitFor({ timeout: 5000 });
      const errView = await page.evaluate(() => {
        const dialog = document.getElementById('artifact-dialog');
        return {
          iframeCount: dialog.querySelectorAll('iframe').length,
          text: dialog.querySelector('#artifact-body')?.innerText || '',
          hasDownloadBtn: Boolean(dialog.querySelector('#artifact-body button.artifact-other-download')),
        };
      });
      assert.equal(errView.iframeCount, 0, `${badPath} 异常不得挂载 iframe`);
      assert.equal(errView.hasDownloadBtn, true, `${badPath} 异常须提供下载按钮`);
      assert.doesNotMatch(errView.text, /"error"\s*:/, `${badPath} 绝不显示裸 JSON`);
      if (badPath.includes('huge')) assert.match(errView.text, /20MB/);
      await page.locator('#artifact-dialog-back').click();
      await page.locator('#artifact-dialog').waitFor({ state: 'hidden', timeout: 5000 });
    }

    // 6. .exe / .hap 其他类型卡片：只给下载、用系统打开、分享，不运行
    for (const fileName of ['tool.exe', 'app.hap']) {
      await page.locator(`button[data-action="artifact-view"][data-path="out/${fileName}"]`).click();
      await page.locator('#artifact-dialog[open]').waitFor({ timeout: 5000 });
      const otherCheck = await page.evaluate(() => {
        const dialog = document.getElementById('artifact-dialog');
        const card = dialog.querySelector('.artifact-other-card');
        return {
          hasCard: Boolean(card),
          hasIcon: Boolean(card?.querySelector('.artifact-other-icon')),
          nameText: card?.querySelector('.artifact-other-name')?.textContent?.trim() || '',
          metaText: card?.querySelector('.artifact-other-meta')?.textContent?.trim() || '',
          actions: [...(card?.querySelectorAll('.artifact-other-actions button') || [])].map(b => b.textContent.trim()),
          iframes: dialog.querySelectorAll('iframe').length,
          media: dialog.querySelectorAll('video, audio').length,
        };
      });
      assert.equal(otherCheck.hasCard, true, `${fileName} 须展示不可预览卡片`);
      assert.equal(otherCheck.hasIcon, true, `${fileName} 须显示类型图标`);
      assert.equal(otherCheck.nameText, fileName);
      assert.ok(otherCheck.metaText.length > 0, `${fileName} 须展示大小/说明`);
      assert.deepEqual(otherCheck.actions, ['下载', '用系统打开', '分享']);
      assert.equal(otherCheck.iframes, 0, `${fileName} 不得用 iframe 执行`);
      assert.equal(otherCheck.media, 0);
      await page.locator('#artifact-dialog-back').click();
      await page.locator('#artifact-dialog').waitFor({ state: 'hidden', timeout: 5000 });
    }

    assert.equal(errors.length, 0, `Web/Harmony 不得有脚本错误：${errors.join('; ')}`);
  } finally {
    await page.close();
    await close(consoleServer);
    await close(hub.server);
  }
}

async function verifyMobileApp(browser) {
  const pageSource = readFileSync(new URL('../mobile/app/www/pages/artifacts.mjs', import.meta.url), 'utf8');
  const cssSource = readFileSync(new URL('../mobile/app/www/pages/artifacts.css', import.meta.url), 'utf8');
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    await page.route('https://test.local/artifacts.mjs', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: pageSource }));
    for (const [url, file] of [['https://test.local/i18n.mjs', '../mobile/app/www/i18n.mjs'], ['https://test.local/src/core/i18n.mjs', '../mobile/src/core/i18n.mjs'], ['https://test.local/src/core/i18n-en.mjs', '../mobile/src/core/i18n-en.mjs']]) {
      await page.route(url, route => route.fulfill({ status: 200, contentType: 'text/javascript', body: readFileSync(new URL(file, import.meta.url), 'utf8') }));
    }
    for (const name of ['index.mjs', 'browser.mjs', 'contract.mjs', 'page.mjs', 'views.mjs']) {
      await page.route(`https://test.local/src/features/artifacts/${name}`, route => route.fulfill({
        status: 200,
        contentType: 'text/javascript',
        body: readFileSync(new URL(`../mobile/src/features/artifacts/${name}`, import.meta.url), 'utf8'),
      }));
    }
    await page.route('https://console.example.com/api/mobile/sessions/s1/download*', route => {
      const reqUrl = new URL(route.request().url());
      const rel = reqUrl.searchParams.get('path') || '';
      if (rel.endsWith('.mp4')) return route.fulfill({ status: 206, contentType: 'video/mp4', headers: { 'accept-ranges': 'bytes', 'content-range': `bytes 0-15/${FAKE_MP4.length}` }, body: FAKE_MP4.subarray(0, 16) });
      if (rel.endsWith('.m4a')) return route.fulfill({ status: 206, contentType: 'audio/mp4', headers: { 'accept-ranges': 'bytes', 'content-range': `bytes 0-15/${FAKE_M4A.length}` }, body: FAKE_M4A.subarray(0, 16) });
      if (rel.endsWith('.svg')) return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: FAKE_SVG });
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: FAKE_EXE });
    });

    await page.route('https://test.local/app.html', route => route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${cssSource}</style></head><body><main><div id="page-artifacts" class="page" data-page="artifacts"></div></main></body></html>`,
    }));
    await page.goto('https://test.local/app.html');
    await page.evaluate(async pngBase64 => {
      window.__mobilePauses = 0;
      const origPause = HTMLMediaElement.prototype.pause;
      HTMLMediaElement.prototype.pause = function patchedPause(...args) {
        window.__mobilePauses += 1;
        return origPause.apply(this, args);
      };
      window.AutoloopConsoleBase = 'https://console.example.com';
      const mod = await import('https://test.local/artifacts.mjs');
      const F = await import('https://test.local/src/features/artifacts/index.mjs');
      const items = [
        { id: 's1:out/clip.mp4', name: 'clip.mp4', path: 'out/clip.mp4', sessionId: 's1', task: '媒体', size: 4120 },
        { id: 's1:out/voice.m4a', name: 'voice.m4a', path: 'out/voice.m4a', sessionId: 's1', task: '媒体', size: 2072 },
        { id: 's1:out/photo.png', name: 'photo.png', path: 'out/photo.png', sessionId: 's1', task: '图片', size: 120 },
        { id: 's1:out/diagram.svg', name: 'diagram.svg', path: 'out/diagram.svg', sessionId: 's1', task: '矢量', size: 120 },
        { id: 's1:out/page.html', name: 'page.html', path: 'out/page.html', sessionId: 's1', task: '网页', size: 300 },
        { id: 's1:out/huge-21mb.html', name: 'huge-21mb.html', path: 'out/huge-21mb.html', sessionId: 's1', task: '超大网页', size: 21 * 1024 * 1024 },
        { id: 's1:out/broken.html', name: 'broken.html', path: 'out/broken.html', sessionId: 's1', task: '失效网页', size: 2 * 1024 * 1024 },
        { id: 's1:out/tool.exe', name: 'tool.exe', path: 'out/tool.exe', sessionId: 's1', task: '工具', size: 4096 },
        { id: 's1:out/app.hap', name: 'app.hap', path: 'out/app.hap', sessionId: 's1', task: '安装包', size: 8192 },
      ];
      window.__shareCalls = [];
      window.__openCalls = [];
      const ctx = {
        hooks: {
          artifacts: () => Promise.resolve(items),
          selectTab() {}, pushView() {}, popView() {},
          download: () => Promise.resolve({ started: true }),
          share: payload => { window.__shareCalls.push(payload); return Promise.resolve({ ok: true }); },
          openExternal: payload => { window.__openCalls.push(payload); return Promise.resolve({ ok: true }); },
        },
        client: {
          sessionArtifactHtml: (_sid, rel) => {
            if (String(rel).includes('broken.html')) return Promise.reject(new Error('产物不存在或已移出会话目录'));
            return Promise.resolve('<!doctype html><html><body><h1>Mobile HTML</h1></body></html>');
          },
          sessionArtifactFile: async (_sid, rel) => {
            if (rel.endsWith('.png')) return { name: 'photo.png', mimeType: 'image/png', content: pngBase64 };
            return { name: rel, content: 'text' };
          },
        },
        state: {},
      };
      mod.mount(ctx, { feature: F });
    }, ONE_PX_PNG.toString('base64'));

    await page.waitForSelector('.artifacts-row');

    // CSP media-src 须允许控制台来源
    const cspMeta = await page.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') || '');
    assert.match(cspMeta, /media-src[^;]*https:\/\/console\.example\.com/, `App 内 CSP media-src 须允许控制台来源，实际：${cspMeta}`);

    // 1. Mobile mp4 全屏 + 顶栏 + 倍速 + 退出与折叠停播
    await page.locator('.artifacts-row', { hasText: 'clip.mp4' }).click();
    const mobileVideo = await page.evaluate(() => {
      const reader = document.querySelector('.artifacts-reader');
      const rect = reader.getBoundingClientRect();
      const video = reader.querySelector('video');
      const rate15 = [...reader.querySelectorAll('.artifacts-rate-btn')].find(b => b.textContent.trim() === '1.5x');
      if (rate15) rate15.click();
      return {
        fullscreen: reader.dataset.fullscreen,
        width: rect.width,
        height: rect.height,
        backText: reader.querySelector('.artifacts-topbar-back')?.textContent?.trim() || '',
        titleText: reader.querySelector('.artifacts-reader-title')?.textContent?.trim() || '',
        hasDownload: Boolean(reader.querySelector('.artifacts-download')),
        shareText: reader.querySelector('.artifacts-topbar-share')?.textContent?.trim() || '',
        hasVideo: Boolean(video),
        controls: Boolean(video?.controls),
        playbackRate: video?.playbackRate,
      };
    });
    assert.equal(mobileVideo.fullscreen, '1');
    assert.ok(mobileVideo.width >= 388 && mobileVideo.height >= 840, `安卓视频预览须全屏，实际 ${mobileVideo.width}x${mobileVideo.height}`);
    assert.match(mobileVideo.backText, /返回/);
    assert.equal(mobileVideo.titleText, 'clip.mp4');
    assert.equal(mobileVideo.hasDownload, true);
    assert.equal(mobileVideo.shareText, '分享');
    assert.equal(mobileVideo.hasVideo, true);
    assert.equal(mobileVideo.controls, true);
    assert.equal(mobileVideo.playbackRate, 1.5);

    // 展开→折叠停播
    await page.setViewportSize({ width: 960, height: 700 });
    await page.waitForSelector('.artifacts-layout');
    const pausesBeforeMobileFold = await page.evaluate(() => window.__mobilePauses);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(previous => window.__mobilePauses > previous && !document.querySelector('.artifacts-layout'), pausesBeforeMobileFold);

    const pausesBeforeMobileBack = await page.evaluate(() => window.__mobilePauses);
    await page.locator('.artifacts-topbar-back').click();
    assert.ok(await page.evaluate(() => window.__mobilePauses) > pausesBeforeMobileBack, '点返回离开预览须暂停视频');

    // 2. Mobile m4a 音频卡片
    await page.locator('.artifacts-row', { hasText: 'voice.m4a' }).click();
    const mobileAudio = await page.evaluate(() => {
      const reader = document.querySelector('.artifacts-reader');
      const card = reader.querySelector('.artifacts-audio-card');
      const audio = reader.querySelector('audio');
      return { hasCard: Boolean(card), hasAudio: Boolean(audio), controls: Boolean(audio?.controls) };
    });
    assert.equal(mobileAudio.hasCard, true);
    assert.equal(mobileAudio.hasAudio, true);
    assert.equal(mobileAudio.controls, true);
    const audioPauseBefore = await page.evaluate(() => window.__mobilePauses);
    await page.locator('.artifacts-topbar-back').click();
    assert.ok(await page.evaluate(() => window.__mobilePauses) > audioPauseBefore, '离开音频预览须自动暂停');

    // 3. Mobile png 缩放 & svg 只用 img
    await page.locator('.artifacts-row', { hasText: 'photo.png' }).click();
    await page.locator('.artifacts-preview-toggle').click();
    await page.waitForFunction(() => {
      const img = document.querySelector('.artifacts-preview-image');
      return img && (img.getAttribute('src') || '').startsWith('data:image/png');
    }, null, { timeout: 3000 });
    const pngZoom = await page.evaluate(() => {
      const img = document.querySelector('.artifacts-preview-image');
      document.querySelector('.artifacts-zoom-in')?.click();
      return Number(img?.dataset.zoom || '1');
    });
    assert.ok(pngZoom > 1, '安卓图片预览须支持缩放');
    await page.locator('.artifacts-topbar-back').click();

    await page.locator('.artifacts-row', { hasText: 'diagram.svg' }).click();
    const svgMobile = await page.evaluate(() => ({
      imgCount: document.querySelectorAll('.artifacts-reader img.artifacts-preview-image').length,
      iframeCount: document.querySelectorAll('.artifacts-reader iframe').length,
    }));
    assert.equal(svgMobile.imgCount, 1, '安卓 SVG 须用 <img> 渲染');
    assert.equal(svgMobile.iframeCount, 0, '安卓 SVG 不得走 iframe');
    await page.locator('.artifacts-topbar-back').click();

    // 4. Mobile html 全屏沙箱
    await page.locator('.artifacts-row', { hasText: 'page.html' }).click();
    await page.locator('.artifacts-preview-toggle').click();
    await page.waitForFunction(() => {
      const f = document.querySelector('.artifacts-preview-frame');
      return f && !f.closest('.artifacts-preview').hidden && (f.getAttribute('srcdoc') || '').includes('Mobile HTML') && !f.getAttribute('src');
    }, null, { timeout: 3000 });
    const htmlMobile = await page.evaluate(() => {
      const f = document.querySelector('.artifacts-preview-frame');
      const rect = f.getBoundingClientRect();
      return { sandbox: f.getAttribute('sandbox') || '', height: rect.height, vh: window.innerHeight };
    });
    assert.equal(htmlMobile.sandbox, 'allow-scripts');
    assert.ok(htmlMobile.height >= htmlMobile.vh * 0.6, `安卓 HTML 预览须全屏高度（${htmlMobile.height}/${htmlMobile.vh}）`);
    await page.locator('.artifacts-topbar-back').click();

    // 4b. Mobile 超 20MB HTML 与失效 HTML：展示友好错误态 + 下载按钮，绝不向 iframe 写入裸 JSON
    await page.locator('.artifacts-row', { hasText: 'huge-21mb.html' }).click();
    const hugeMobile = await page.evaluate(() => ({
      iframes: document.querySelectorAll('.artifacts-reader iframe').length,
      text: document.querySelector('.artifacts-reader')?.innerText || '',
      hasDownload: Boolean(document.querySelector('.artifacts-preview-download')),
    }));
    assert.equal(hugeMobile.iframes, 0, '安卓超 20MB HTML 不得创建 iframe');
    assert.match(hugeMobile.text, /20MB/);
    assert.equal(hugeMobile.hasDownload, true, '安卓超 20MB HTML 须提供下载按钮');
    await page.locator('.artifacts-topbar-back').click();

    await page.locator('.artifacts-row', { hasText: 'broken.html' }).click();
    await page.locator('.artifacts-preview-toggle').click();
    await page.waitForSelector('.artifacts-preview-error', { timeout: 3000 });
    const brokenMobile = await page.evaluate(() => {
      const f = document.querySelector('.artifacts-preview-frame');
      return {
        src: f?.getAttribute('src') || '',
        hidden: Boolean(f?.closest('.artifacts-preview')?.hidden),
        errText: document.querySelector('.artifacts-preview-error')?.innerText || '',
        hasDownload: Boolean(document.querySelector('.artifacts-preview-error .artifacts-preview-download')),
      };
    });
    assert.equal(brokenMobile.src, '', '安卓预览失败不得向 iframe 写入地址');
    assert.equal(brokenMobile.hidden, true);
    assert.match(brokenMobile.errText, /不存在|预览/);
    assert.doesNotMatch(brokenMobile.errText, /"error"\s*:/);
    assert.equal(brokenMobile.hasDownload, true);
    await page.locator('.artifacts-topbar-back').click();

    // 5. Mobile .exe / .hap 不可预览卡片
    for (const fileName of ['tool.exe', 'app.hap']) {
      await page.locator('.artifacts-row', { hasText: fileName }).click();
      const other = await page.evaluate(() => {
        const card = document.querySelector('.artifacts-other-card');
        return {
          hasCard: Boolean(card),
          hasIcon: Boolean(card?.querySelector('.artifacts-other-icon')),
          nameText: card?.querySelector('.artifacts-other-name')?.textContent?.trim() || '',
          sizeText: card?.querySelector('.artifacts-other-size')?.textContent?.trim() || '',
          actions: [...(card?.querySelectorAll('.artifacts-other-actions button') || [])].map(b => b.textContent.trim()),
          iframes: document.querySelectorAll('.artifacts-reader iframe').length,
        };
      });
      assert.equal(other.hasCard, true, `安卓 ${fileName} 须显示卡片`);
      assert.equal(other.hasIcon, true);
      assert.equal(other.nameText, fileName);
      assert.ok(other.sizeText.length > 0);
      assert.deepEqual(other.actions, ['下载', '用系统打开', '分享']);
      assert.equal(other.iframes, 0);
      await page.locator('.artifacts-topbar-back').click();
    }

    assert.equal(errors.length, 0, `Mobile App 不得有脚本错误：${errors.join('; ')}`);
  } finally {
    await page.close();
  }
}

let browser;
try {
  await verifyDesktopDeviceView();
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  await verifyWebAndHarmony(browser);
  await verifyMobileApp(browser);
  console.log('PASS browser-artifact-preview: desktop CSP+Range, web+harmony fullscreen media/audio/image-zoom/svg/html/other, mobile fullscreen+CSP');
} finally {
  if (browser) await browser.close();
  rmSync(root, { recursive: true, force: true });
}
