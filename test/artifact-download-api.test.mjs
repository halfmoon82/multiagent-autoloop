import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConsoleServer } from '../src/server.mjs';
import { MAX_BYTES, MAX_HTML_PREVIEW_BYTES, readArtifact, resolveDownload } from '../src/artifacts.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { SchedulingSessionError } from '../src/scheduling-session.mjs';
import { listen, close } from './helpers.mjs';

async function closeServer(server) {
  server.closeAllConnections?.();
  await close(server);
}

// 会话管理器假件：用真实 resolveDownload/readArtifact 做路径校验，验证 server 的流式输出与响应头。
function stubManager(cwd) {
  return {
    async list() { return []; },
    async listArchived() { return []; },
    dispose() {},
    async readSessionArtifact(id, relPath) {
      if (id !== 'one') throw new SchedulingSessionError('调度会话不存在', { status: 404 });
      try { return readArtifact(cwd, relPath); }
      catch (error) { throw new SchedulingSessionError(error.message, { status: /越界|不支持|过大/.test(error.message) ? 400 : 404 }); }
    },
    async resolveSessionDownload(id, relPath) {
      if (id !== 'one') throw new SchedulingSessionError('调度会话不存在', { status: 404 });
      try { return resolveDownload(cwd, relPath); }
      catch (error) { throw new SchedulingSessionError(error.message, { status: /越界|不支持|过大/.test(error.message) ? 400 : 404 }); }
    },
  };
}

test('GET /download 以 attachment 流式返回二进制，字节一致、带 nosniff，中文文件名走 filename*', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'dl-'));
  mkdirSync(path.join(cwd, 'work', 'apk'), { recursive: true });
  const bytes = Buffer.from(Array.from({ length: 70000 }, (_, i) => i % 256));
  writeFileSync(path.join(cwd, 'work', 'apk', '控制台.apk'), bytes);
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'k' }, stubManager(cwd));
  const url = await listen(server);
  try {
    const response = await fetch(`${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('work/apk/控制台.apk')}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('content-length'), String(bytes.length));
    const disposition = response.headers.get('content-disposition');
    assert.match(disposition, /^attachment;/);
    assert.ok(disposition.includes(`filename*=UTF-8''${encodeURIComponent('控制台.apk')}`));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes, '下载内容必须与原文件逐字节一致');
  } finally { await closeServer(server); rmSync(cwd, { recursive: true, force: true }); }
});

test('GET /download 拒绝越界、不存在的会话，且不泄露绝对路径', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'dl-'));
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'k' }, stubManager(cwd));
  const url = await listen(server);
  try {
    const traversal = await fetch(`${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('../../etc/hosts')}`);
    assert.equal(traversal.status, 400);
    await traversal.text();
    const missing = await fetch(`${url}/api/scheduling-sessions/one/download?path=none.apk`);
    assert.equal(missing.status, 404);
    assert.ok(!(await missing.text()).includes(cwd), '错误信息不得带出绝对路径');
    const noSession = await fetch(`${url}/api/scheduling-sessions/ghost/download?path=a.apk`);
    assert.equal(noSession.status, 404);
    await noSession.text();
  } finally { await closeServer(server); rmSync(cwd, { recursive: true, force: true }); }
});

test('GET /download?inline=1 只对图片/PDF 内联渲染，apk 即使带 inline 也强制下载', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'dl-inline-'));
  mkdirSync(path.join(cwd, 'work'), { recursive: true });
  writeFileSync(path.join(cwd, 'work', 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(path.join(cwd, 'work', '方案.pdf'), Buffer.from('%PDF-1.4'));
  writeFileSync(path.join(cwd, 'work', 'app.apk'), 'apk');
  writeFileSync(path.join(cwd, 'work', 'clip.mp4'), Buffer.from([0, 0, 0, 24]));
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'k' }, stubManager(cwd));
  const url = await listen(server);
  try {
    const image = await fetch(`${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('work/pic.png')}&inline=1`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.match(image.headers.get('content-disposition'), /^inline;/);
    assert.equal(image.headers.get('x-frame-options'), 'DENY');
    await image.arrayBuffer();
    const pdf = await fetch(`${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('work/方案.pdf')}&inline=1`);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.match(pdf.headers.get('content-disposition'), /^inline;/);
    // PDF 预览要放进同源 iframe：只有 PDF 放行 frame，否则会被 X-Frame-Options/CSP 拦成空白。
    assert.equal(pdf.headers.get('x-frame-options'), 'SAMEORIGIN', 'PDF 预览要能放进同源 iframe');
    assert.match(pdf.headers.get('content-security-policy'), /frame-ancestors 'self'/);
    await pdf.arrayBuffer();
    const apk = await fetch(`${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('work/app.apk')}&inline=1`);
    assert.equal(apk.headers.get('content-type'), 'application/octet-stream');
    assert.match(apk.headers.get('content-disposition'), /^attachment;/, '不可渲染类型不允许内联');
    assert.equal(apk.headers.get('x-frame-options'), 'DENY', '非 PDF 不得放宽 frame 限制');
    await apk.arrayBuffer();
    const video = await fetch(`${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('work/clip.mp4')}&inline=1`);
    assert.equal(video.headers.get('content-type'), 'video/mp4', '视频产物内联播放');
    assert.match(video.headers.get('content-disposition'), /^inline;/);
    assert.equal(video.headers.get('x-frame-options'), 'DENY', '视频不放进 iframe');
    await video.arrayBuffer();
    const pdfDownload = await fetch(`${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('work/方案.pdf')}`);
    assert.equal(pdfDownload.headers.get('x-frame-options'), 'DENY', '未带 inline 的 PDF 仍禁止嵌入');
    await pdfDownload.arrayBuffer();
  } finally { await closeServer(server); rmSync(cwd, { recursive: true, force: true }); }
});

function setupMediaFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'dl-media-range-'));
  const cwd = path.join(root, 'session-cwd');
  const project = path.join(root, 'demo');
  mkdirSync(path.join(cwd, 'work'), { recursive: true });
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(path.join(project, 'docs', 'dag-plans'), { recursive: true });
  mkdirSync(path.join(root, 'dag-runs'), { recursive: true });

  const mp4Bytes = Buffer.from(Array.from({ length: 128 }, (_, i) => (i * 19 + 7) % 256));
  const mp3Bytes = Buffer.from(Array.from({ length: 96 }, (_, i) => (i * 13 + 3) % 256));
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="10" height="10"/></svg>');
  const htmlBytes = Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>');

  writeFileSync(path.join(cwd, 'work', 'clip.mp4'), mp4Bytes);
  writeFileSync(path.join(cwd, 'work', 'voice.mp3'), mp3Bytes);
  writeFileSync(path.join(cwd, 'work', 'tone.wav'), Buffer.from('RIFF....WAVE'));
  writeFileSync(path.join(cwd, 'work', 'memo.m4a'), Buffer.from('ftypM4A '));
  writeFileSync(path.join(cwd, 'work', 'sample.aac'), Buffer.from([0xff, 0xf1, 0x50, 0x80]));
  writeFileSync(path.join(cwd, 'work', 'clip.ogg'), Buffer.from('OggS'));
  writeFileSync(path.join(cwd, 'work', 'lossless.flac'), Buffer.from('fLaC'));
  writeFileSync(path.join(cwd, 'work', 'icon.svg'), svgBytes);
  writeFileSync(path.join(cwd, 'work', 'page.html'), htmlBytes);

  writeFileSync(path.join(project, 'docs', 'clip.mp4'), mp4Bytes);
  writeFileSync(path.join(project, 'docs', 'icon.svg'), svgBytes);
  writeFileSync(path.join(project, 'docs', 'dag-plans', 'plan-a.json'), JSON.stringify({
    plan_id: 'plan-a', title: '媒体计划',
    nodes: [{ id: 'n1', contract: { files: ['docs/clip.mp4', 'docs/icon.svg'] } }],
  }));
  writeFileSync(path.join(root, 'dag-runs', 'dagrun-fin.json'), JSON.stringify({
    runId: 'dagrun-fin', planId: 'plan-a', nodeId: '__root__', project, status: 'done',
    createdAt: '2026-12-20T01:00:00Z', updatedAt: '2026-12-20T02:00:00Z',
    nodes: [{ id: 'n1', contract: { files: ['docs/clip.mp4', 'docs/icon.svg'] } }],
    publish: { nodes: { n1: { state: 'accepted' } } },
  }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));

  const deviceAuth = createDeviceStore();
  const binding = deviceAuth.createBinding('admin', { origin: 'http://127.0.0.1' });
  const { deviceToken } = deviceAuth.bindDevice({ token: binding.token, name: 'mac-test', platform: 'macos' });

  const server = createConsoleServer(
    { hubUrl: 'http://127.0.0.1:1', ownerKey: 'k', deviceAuth, root, rulesFile: path.join(root, 'rules.json'), projectRoots: [root] },
    stubManager(cwd),
  );
  t.after(async () => {
    await closeServer(server);
    rmSync(root, { recursive: true, force: true });
  });
  return { server, deviceToken, taskId: `dag:${project}:plan-a`, mp4Bytes, mp3Bytes, svgBytes };
}

test('网页会话、网页归档、设备归档与设备会话四条下载路由均支持单段 Range（206/416/If-Range），设备会话支持内联', async t => {
  const { server, deviceToken, taskId, mp4Bytes } = setupMediaFixture(t);
  const url = await listen(server);
  const authHeaders = { 'x-device-token': deviceToken, 'x-console-request': '1' };

  const routes = [
    { name: '网页会话', target: `${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('work/clip.mp4')}&inline=1`, headers: {}, checkHead: true },
    { name: '网页归档', target: `${url}/api/archive/download?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('docs/clip.mp4')}&inline=1`, headers: {}, checkHead: true },
    { name: '设备归档', target: `${url}/api/mobile/archive/download?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('docs/clip.mp4')}&inline=1`, headers: authHeaders, checkHead: true },
    { name: '设备会话', target: `${url}/api/mobile/sessions/one/download?path=${encodeURIComponent('work/clip.mp4')}&inline=1`, headers: authHeaders, checkHead: false },
  ];

  for (const route of routes) {
    const full = await fetch(route.target, { headers: route.headers });
    assert.equal(full.status, 200, `${route.name} 完整下载应为 200`);
    assert.equal(full.headers.get('accept-ranges'), 'bytes', `${route.name} 应声明 accept-ranges: bytes`);
    assert.equal(full.headers.get('content-type'), 'video/mp4', `${route.name} inline=1 应返回 video/mp4`);
    assert.match(full.headers.get('content-disposition'), /^inline;/, `${route.name} inline=1 应为 inline`);
    const etag = full.headers.get('etag');
    assert.ok(etag, `${route.name} 应返回 etag`);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), mp4Bytes);

    const slice = await fetch(route.target, { headers: { ...route.headers, range: 'bytes=10-29' } });
    assert.equal(slice.status, 206, `${route.name} 拖动进度 Range 应返回 206`);
    assert.equal(slice.headers.get('content-type'), 'video/mp4', `${route.name} 206 保持 video/mp4`);
    assert.match(slice.headers.get('content-disposition'), /^inline;/, `${route.name} 206 保持 inline`);
    assert.equal(slice.headers.get('content-range'), `bytes 10-29/${mp4Bytes.length}`);
    assert.equal(slice.headers.get('content-length'), '20');
    assert.deepEqual(Buffer.from(await slice.arrayBuffer()), mp4Bytes.subarray(10, 30), `${route.name} 206 字节必须精确一致`);

    const openEnd = await fetch(route.target, { headers: { ...route.headers, range: 'bytes=100-' } });
    assert.equal(openEnd.status, 206);
    assert.equal(openEnd.headers.get('content-range'), `bytes 100-${mp4Bytes.length - 1}/${mp4Bytes.length}`);
    assert.deepEqual(Buffer.from(await openEnd.arrayBuffer()), mp4Bytes.subarray(100));

    const suffix = await fetch(route.target, { headers: { ...route.headers, range: 'bytes=-12' } });
    assert.equal(suffix.status, 206, `${route.name} 后缀 Range 应返回 206`);
    assert.equal(suffix.headers.get('content-range'), `bytes ${mp4Bytes.length - 12}-${mp4Bytes.length - 1}/${mp4Bytes.length}`);
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), mp4Bytes.subarray(mp4Bytes.length - 12));

    const outOfBounds = await fetch(route.target, { headers: { ...route.headers, range: `bytes=${mp4Bytes.length}-` } });
    assert.equal(outOfBounds.status, 416, `${route.name} 越界 Range 应返回 416`);
    assert.equal(outOfBounds.headers.get('content-range'), `bytes */${mp4Bytes.length}`);
    await outOfBounds.arrayBuffer();

    const reversed = await fetch(route.target, { headers: { ...route.headers, range: 'bytes=40-20' } });
    assert.equal(reversed.status, 416, `${route.name} 倒置 Range 应返回 416`);
    assert.equal(reversed.headers.get('content-range'), `bytes */${mp4Bytes.length}`);
    await reversed.arrayBuffer();

    const staleIfRange = await fetch(route.target, { headers: { ...route.headers, range: 'bytes=0-15', 'if-range': '"stale-etag"' } });
    assert.equal(staleIfRange.status, 200, `${route.name} If-Range 不匹配应回退 200`);
    assert.deepEqual(Buffer.from(await staleIfRange.arrayBuffer()), mp4Bytes);

    if (route.checkHead) {
      const head = await fetch(route.target, { method: 'HEAD', headers: { ...route.headers, range: 'bytes=0-9' } });
      assert.equal(head.status, 206);
      assert.equal(head.headers.get('content-range'), `bytes 0-9/${mp4Bytes.length}`);
      assert.equal(head.headers.get('content-length'), '10');
      assert.equal((await head.arrayBuffer()).byteLength, 0);
    }
  }

  // 设备会话不带 inline=1 时仍走 attachment 下载
  const mobileAttach = await fetch(`${url}/api/mobile/sessions/one/download?path=${encodeURIComponent('work/clip.mp4')}`, { headers: authHeaders });
  assert.equal(mobileAttach.status, 200);
  assert.equal(mobileAttach.headers.get('content-type'), 'application/octet-stream');
  assert.match(mobileAttach.headers.get('content-disposition'), /^attachment;/);
  await mobileAttach.arrayBuffer();
});

test('内联类型表支持音频（网页与设备会话均返回对应 audio MIME 与 206 Range）', async t => {
  const { server, deviceToken, mp3Bytes } = setupMediaFixture(t);
  const url = await listen(server);
  const audioCases = [
    ['work/voice.mp3', 'audio/mpeg'],
    ['work/tone.wav', 'audio/wav'],
    ['work/memo.m4a', 'audio/mp4'],
    ['work/sample.aac', 'audio/aac'],
    ['work/clip.ogg', 'audio/ogg'],
    ['work/lossless.flac', 'audio/flac'],
  ];

  for (const [rel, expectedMime] of audioCases) {
    const webRes = await fetch(`${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent(rel)}&inline=1`);
    assert.equal(webRes.status, 200);
    assert.equal(webRes.headers.get('content-type'), expectedMime);
    assert.match(webRes.headers.get('content-disposition'), /^inline;/);
    await webRes.arrayBuffer();

    const mobileRes = await fetch(`${url}/api/mobile/sessions/one/download?path=${encodeURIComponent(rel)}&inline=1`, {
      headers: { 'x-device-token': deviceToken, 'x-console-request': '1' },
    });
    assert.equal(mobileRes.status, 200);
    assert.equal(mobileRes.headers.get('content-type'), expectedMime);
    assert.match(mobileRes.headers.get('content-disposition'), /^inline;/);
    await mobileRes.arrayBuffer();
  }

  const mp3Range = await fetch(`${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('work/voice.mp3')}&inline=1`, {
    headers: { range: 'bytes=8-23' },
  });
  assert.equal(mp3Range.status, 206);
  assert.equal(mp3Range.headers.get('content-type'), 'audio/mpeg');
  assert.deepEqual(Buffer.from(await mp3Range.arrayBuffer()), mp3Bytes.subarray(8, 24));

  const mp3Download = await fetch(`${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('work/voice.mp3')}`);
  assert.equal(mp3Download.headers.get('content-type'), 'application/octet-stream');
  assert.match(mp3Download.headers.get('content-disposition'), /^attachment;/);
  await mp3Download.arrayBuffer();
});

test('SVG 只按图片显示、不作为 HTML 执行；HTML 产物走下载回退不直接内联', async t => {
  const { server, deviceToken, taskId, svgBytes } = setupMediaFixture(t);
  const url = await listen(server);
  const authHeaders = { 'x-device-token': deviceToken, 'x-console-request': '1' };

  const svgInlineTargets = [
    { target: `${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('work/icon.svg')}&inline=1`, headers: {} },
    { target: `${url}/api/mobile/sessions/one/download?path=${encodeURIComponent('work/icon.svg')}&inline=1`, headers: authHeaders },
    { target: `${url}/api/archive/download?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('docs/icon.svg')}&inline=1`, headers: {} },
  ];
  for (const item of svgInlineTargets) {
    const res = await fetch(item.target, { headers: item.headers });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/svg+xml');
    assert.match(res.headers.get('content-disposition'), /^inline;/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    const csp = res.headers.get('content-security-policy') || '';
    assert.match(csp, /\bsandbox\b/, 'SVG 必须带 sandbox');
    assert.doesNotMatch(csp, /allow-scripts/, 'SVG 不允许脚本执行');
    assert.match(csp, /script-src 'none'/);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), svgBytes);
  }

  // 不带 inline=1 时按附件下载
  const svgAttach = await fetch(`${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('work/icon.svg')}`);
  assert.equal(svgAttach.status, 200);
  assert.equal(svgAttach.headers.get('content-type'), 'application/octet-stream');
  assert.match(svgAttach.headers.get('content-disposition'), /^attachment;/);
  await svgAttach.arrayBuffer();

  // SVG 绝不能经由 HTML 预览路由作为 text/html 执行
  const forbiddenPreviewTargets = [
    { url: `${url}/api/scheduling-sessions/one/preview?path=${encodeURIComponent('work/icon.svg')}`, method: 'GET', headers: {} },
    { url: `${url}/api/archive/preview?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('docs/icon.svg')}`, method: 'GET', headers: {} },
    { url: `${url}/api/mobile/archive/preview?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('docs/icon.svg')}`, method: 'GET', headers: authHeaders },
    { url: `${url}/api/mobile/sessions/one/preview-ticket?path=${encodeURIComponent('work/icon.svg')}`, method: 'POST', headers: { ...authHeaders, 'content-type': 'application/json' }, body: '{}' },
  ];
  for (const item of forbiddenPreviewTargets) {
    const res = await fetch(item.url, { method: item.method, headers: item.headers, body: item.body });
    assert.equal(res.status, 400, `${item.url} 不得把 SVG 当 HTML 预览执行`);
    assert.doesNotMatch(res.headers.get('content-type') || '', /^text\/html/i);
    await res.text();
  }

  // HTML 产物在 /download?inline=1 下回退为 attachment，不直接内联执行
  const htmlDownload = await fetch(`${url}/api/scheduling-sessions/one/download?path=${encodeURIComponent('work/page.html')}&inline=1`);
  assert.equal(htmlDownload.status, 200);
  assert.equal(htmlDownload.headers.get('content-type'), 'application/octet-stream');
  assert.match(htmlDownload.headers.get('content-disposition'), /^attachment;/);
  await htmlDownload.arrayBuffer();
});

test('HTML 预览采用 20MB 独立上限、保留纯文本 500KB、CSP 放行 img-src data: 且 iframe 异常不返回裸 JSON', async t => {
  assert.equal(MAX_BYTES, 500 * 1024, '纯文本读取上限须保持 500KB');
  assert.equal(MAX_HTML_PREVIEW_BYTES, 20 * 1024 * 1024, 'HTML 预览独立上限须为 20MB');

  const root = mkdtempSync(path.join(tmpdir(), 'html-preview-20mb-'));
  const cwd = path.join(root, 'session-cwd');
  const project = path.join(root, 'demo');
  mkdirSync(path.join(cwd, 'work'), { recursive: true });
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(path.join(project, 'docs', 'dag-plans'), { recursive: true });
  mkdirSync(path.join(root, 'dag-runs'), { recursive: true });

  const onePxPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const twoMbHtml = `<!doctype html><html><body><h1>2MB 对照稿</h1><img src="data:image/png;base64,${onePxPngB64}"><!-- ${'A'.repeat(2 * 1024 * 1024)} --></body></html>`;
  const over20MbHtml = `<!doctype html><html><body>${'B'.repeat(20 * 1024 * 1024 + 2048)}</body></html>`;
  const bigTxt = 'T'.repeat(600 * 1024);

  writeFileSync(path.join(cwd, 'work', 'design-2mb.html'), twoMbHtml);
  writeFileSync(path.join(cwd, 'work', 'huge-21mb.html'), over20MbHtml);
  writeFileSync(path.join(cwd, 'work', 'big.txt'), bigTxt);
  writeFileSync(path.join(project, 'docs', 'design-2mb.html'), twoMbHtml);
  writeFileSync(path.join(project, 'docs', 'huge-21mb.html'), over20MbHtml);

  writeFileSync(path.join(project, 'docs', 'dag-plans', 'plan-html.json'), JSON.stringify({
    plan_id: 'plan-html', title: 'HTML 预览计划',
    nodes: [{ id: 'n1', contract: { files: ['docs/design-2mb.html', 'docs/huge-21mb.html'] } }],
  }));
  writeFileSync(path.join(root, 'dag-runs', 'dagrun-html.json'), JSON.stringify({
    runId: 'dagrun-html', planId: 'plan-html', nodeId: '__root__', project, status: 'done',
    createdAt: '2026-12-27T01:00:00Z', updatedAt: '2026-12-27T02:00:00Z',
    nodes: [{ id: 'n1', contract: { files: ['docs/design-2mb.html', 'docs/huge-21mb.html'] } }],
    publish: { nodes: { n1: { state: 'accepted' } } },
  }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));

  const deviceAuth = createDeviceStore();
  const binding = deviceAuth.createBinding('admin', { origin: 'http://127.0.0.1' });
  const { deviceToken } = deviceAuth.bindDevice({ token: binding.token, name: 'mac-html', platform: 'macos' });
  const authHeaders = { 'x-device-token': deviceToken, 'x-console-request': '1' };

  const server = createConsoleServer(
    { hubUrl: 'http://127.0.0.1:1', ownerKey: 'k', deviceAuth, root, rulesFile: path.join(root, 'rules.json'), projectRoots: [root] },
    stubManager(cwd),
  );
  t.after(async () => { await closeServer(server); rmSync(root, { recursive: true, force: true }); });
  const url = await listen(server);
  const taskId = `dag:${project}:plan-html`;

  // 1. 纯文本 /file 仍受 500KB 限制
  const bigTxtRes = await fetch(`${url}/api/scheduling-sessions/one/file?path=${encodeURIComponent('work/big.txt')}`);
  assert.equal(bigTxtRes.status, 400, '纯文本 /file 超 500KB 须保持拦截');
  await bigTxtRes.text();

  // 2. 2MB 含 base64 图片 HTML 在四条预览链路均返回 200 且 CSP 含 img-src data:
  const previewTargets = [
    { name: '网页会话 /preview', target: `${url}/api/scheduling-sessions/one/preview?path=${encodeURIComponent('work/design-2mb.html')}`, headers: {} },
    { name: '网页归档 /api/archive/preview', target: `${url}/api/archive/preview?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('docs/design-2mb.html')}`, headers: {} },
    { name: '设备归档 /api/mobile/archive/preview', target: `${url}/api/mobile/archive/preview?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('docs/design-2mb.html')}`, headers: authHeaders },
  ];
  for (const item of previewTargets) {
    const head = await fetch(item.target, { method: 'HEAD', headers: item.headers });
    assert.equal(head.status, 200, `${item.name} HEAD 应返回 200`);
    assert.match(head.headers.get('content-type') || '', /^text\/html/i);
    assert.equal((await head.arrayBuffer()).byteLength, 0);

    const res = await fetch(item.target, { headers: item.headers });
    assert.equal(res.status, 200, `${item.name} 2MB HTML 应返回 200`);
    const csp = res.headers.get('content-security-policy') || '';
    assert.match(csp, /img-src data:/, `${item.name} CSP 须包含 img-src data:`);
    assert.match(csp, /sandbox allow-scripts/, `${item.name} CSP 须保持沙箱`);
    assert.match(csp, /default-src 'none'/, `${item.name} CSP 须禁外网`);
    const body = await res.text();
    assert.match(body, /2MB 对照稿/);
  }

  // 3. 移动票据签发 + /mobile/preview 兑换支持 2MB HTML
  const ticketRes = await fetch(`${url}/api/mobile/sessions/one/preview-ticket?path=${encodeURIComponent('work/design-2mb.html')}`, {
    method: 'POST', headers: { ...authHeaders, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(ticketRes.status, 200, '2MB HTML 签发预览票据应返回 200');
  const { url: mobilePreviewUrl } = await ticketRes.json();
  const redeemed = await fetch(`${url}${mobilePreviewUrl}`);
  assert.equal(redeemed.status, 200, '2MB HTML 兑换 /mobile/preview 应返回 200');
  assert.match(redeemed.headers.get('content-security-policy') || '', /img-src data:/);
  assert.match(await redeemed.text(), /2MB 对照稿/);

  // 4. 超 20MB HTML 在全部四条预览链路均拒绝（413）
  const overTicket = await fetch(`${url}/api/mobile/sessions/one/preview-ticket?path=${encodeURIComponent('work/huge-21mb.html')}`, {
    method: 'POST', headers: { ...authHeaders, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(overTicket.status, 413, '超 20MB HTML 签发预览票据须返回 413');
  assert.match((await overTicket.json()).error, /20MB/);

  const overSessionJson = await fetch(`${url}/api/scheduling-sessions/one/preview?path=${encodeURIComponent('work/huge-21mb.html')}`);
  assert.equal(overSessionJson.status, 413, '超 20MB HTML 会话预览须返回 413');
  assert.match((await overSessionJson.json()).error, /20MB/);

  const overArchiveJson = await fetch(`${url}/api/archive/preview?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('docs/huge-21mb.html')}`);
  assert.equal(overArchiveJson.status, 413, '超 20MB HTML 归档预览须返回 413');
  assert.match((await overArchiveJson.json()).error, /20MB/);

  // 5. iframe / HTML 导航请求遇到错误（超 20MB / 失效路径 / 无效票据）返回友好错误 HTML，绝不输出裸 JSON
  const iframeHeaders = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'sec-fetch-dest': 'iframe' };
  const htmlErrCases = [
    { name: '会话超 20MB', target: `${url}/api/scheduling-sessions/one/preview?path=${encodeURIComponent('work/huge-21mb.html')}`, expectedStatus: 413 },
    { name: '会话缺失文件', target: `${url}/api/scheduling-sessions/one/preview?path=${encodeURIComponent('work/missing.html')}`, expectedStatus: 404 },
    { name: '归档超 20MB', target: `${url}/api/archive/preview?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('docs/huge-21mb.html')}`, expectedStatus: 413 },
    { name: '移动失效票据', target: `${url}/mobile/preview?ticket=${'a'.repeat(48)}`, expectedStatus: 404 },
  ];
  for (const c of htmlErrCases) {
    const res = await fetch(c.target, { headers: iframeHeaders });
    assert.equal(res.status, c.expectedStatus, `${c.name} 状态码`);
    assert.match(res.headers.get('content-type') || '', /^text\/html/i, `${c.name} iframe 导航异常须返回 text/html`);
    assert.match(res.headers.get('content-security-policy') || '', /\bsandbox\b/);
    const html = await res.text();
    assert.match(html, /<!doctype html>/i, `${c.name} 须返回可读错误页`);
    assert.doesNotMatch(html.trim(), /^\{/, `${c.name} 绝不向 iframe 输出裸 JSON`);
  }
});

test('鸿蒙 NomotoSchemeHandler：HTML 预览支持 HEAD 预检、拦截超 20MB/上游误返 JSON 且 iframe 导航绝不输出裸 JSON', async () => {
  const { readFileSync } = await import('node:fs');
  const { compileArkTsSource } = await import('../scripts/build-harmony.mjs');
  const relPath = 'harmony/entry/src/main/ets/NomotoSchemeHandler.ets';
  const jsCode = compileArkTsSource(readFileSync(relPath, 'utf8'), relPath);
  const scheme = await import(`data:text/javascript;base64,${Buffer.from(jsCode, 'utf8').toString('base64')}`);

  const forwarded = [];
  const handler = scheme.createNomotoSchemeHandler({
    consoleId: 'c-hm',
    getFoldMode: () => 'inner',
    canAccess: () => true,
    getDeviceToken: () => 'tok-hm',
    readStaticAsset: () => null,
    forwardApi: async (targetPath, init) => {
      forwarded.push({ targetPath, method: init.method });
      if (targetPath.includes('huge.html')) {
        return { status: 413, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: '该 HTML 文件超过 20MB 在线预览上限，请下载后查看' }) };
      }
      if (targetPath.includes('json-leak.html') && targetPath.includes('/preview-ticket')) {
        return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: 'tkt-json' }) };
      }
      if (targetPath.startsWith('/api/mobile/sessions/s1/download?path=json-leak.html')) {
        return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'upstream raw json' }) };
      }
      if (targetPath.includes('/preview-ticket')) {
        return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: 'tkt-2mb' }) };
      }
      if (targetPath.startsWith('/api/mobile/sessions/s1/download?path=design-2mb.html')) {
        const html = '<h1>2MB 鸿蒙预览</h1><img src="data:image/png;base64,AAAA">';
        const buf = Buffer.from(html, 'utf8');
        if (init.headers?.range) {
          return {
            status: 206,
            headers: { 'content-type': 'application/octet-stream', 'content-range': `bytes 0-${buf.byteLength - 1}/${buf.byteLength}` },
            body: '',
            bodyBytes: new Uint8Array(buf),
          };
        }
        return { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: '', bodyBytes: new Uint8Array(buf) };
      }
      return { status: 404, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'not found' }) };
    },
  });

  // HEAD 预检只换票据不拉取正文
  const headRes = await handler({
    url: 'nomoto://console/api/scheduling-sessions/s1/preview?path=design-2mb.html',
    method: 'HEAD',
    isMainFrame: false,
    headers: { accept: 'application/json, text/html' },
  });
  assert.equal(headRes.status, 200);
  assert.match(headRes.headers['content-type'], /^text\/html/i);
  assert.equal(headRes.body, '');
  assert.equal(forwarded.some(f => f.targetPath.startsWith('/mobile/preview')), false);

  // iframe 导航正常返回 200 + img-src data: CSP
  const okRes = await handler({
    url: 'nomoto://console/api/scheduling-sessions/s1/preview?path=design-2mb.html',
    method: 'GET',
    isMainFrame: false,
    headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe' },
  });
  assert.equal(okRes.status, 200);
  assert.match(okRes.headers['content-security-policy'], /img-src data:/);
  assert.match(okRes.headers['content-security-policy'], /sandbox allow-scripts/);

  // iframe 导航遇 413 超 20MB / 上游 200 误返 JSON 均返回可读 HTML 错误页，杜绝裸 JSON
  const overRes = await handler({
    url: 'nomoto://console/api/scheduling-sessions/s1/preview?path=huge.html',
    method: 'GET',
    isMainFrame: false,
    headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe' },
  });
  assert.equal(overRes.status, 413);
  assert.match(overRes.headers['content-type'], /^text\/html/i);
  assert.match(overRes.body, /20MB/);
  assert.doesNotMatch(overRes.body.trim(), /^\{/);

  const leakRes = await handler({
    url: 'nomoto://console/api/scheduling-sessions/s1/preview?path=json-leak.html',
    method: 'GET',
    isMainFrame: false,
    headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe' },
  });
  assert.equal(leakRes.status, 502);
  assert.match(leakRes.headers['content-type'], /^text\/html/i);
  assert.match(leakRes.body, /未返回 HTML 预览内容/);
  assert.doesNotMatch(leakRes.body.trim(), /^\{/);

  // SVG 仍被拦截
  const svgRes = await handler({
    url: 'nomoto://console/api/scheduling-sessions/s1/preview?path=icon.svg',
    method: 'GET',
    isMainFrame: false,
    headers: { accept: 'application/json' },
  });
  assert.equal(svgRes.status, 400);
  assert.match(svgRes.headers['content-type'], /^application\/json/i);
});
