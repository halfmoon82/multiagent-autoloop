// Mac 桌面端 Chrome 式下载栏全状态、重名加序号、Finder/打开、多控制台合并、持久化与 30 天/100 项裁剪回归测试（#905 / #928）
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDeviceStore } from '../../src/device-auth.mjs';
import { loadDesignManifest } from '../../src/design-baseline.mjs';
import { classifyArtifactPreview, resolveInlineDownload } from '../../src/archive-artifacts.mjs';
import { createBindingStore } from '../src/binding-store.mjs';
import { createDeviceView } from '../src/device-view.mjs';
import {
  DOWNLOAD_RETENTION_DAYS,
  MAX_DOWNLOAD_ENTRIES,
  createDownloadManager,
  formatDownloadBytes,
  formatDownloadSpeed,
  formatDownloadStatusText,
  isRetryableConsoleDownloadUrl,
  resolveUniqueSavePath,
  sanitizeDownloadFilename,
  summarizeDownloads,
} from '../src/downloads.mjs';
import { createDesktopApp } from '../src/main.mjs';
import { createPreloadApi } from '../src/preload.mjs';
import { createShellController } from '../src/shell.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '..');

function makeTempDir(prefix = 'nomoto-downloads-test-') {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(`enc:${Buffer.from(String(text), 'utf8').toString('base64')}`, 'utf8'),
    decryptString: buf => Buffer.from(String(buf).slice(4), 'base64').toString('utf8'),
  };
}

function createFakeDownloadItem({
  filename = '验收报告.pdf',
  url = 'nomoto://console/api/scheduling-sessions/s1/download?path=report.pdf',
  mimeType = 'application/pdf',
  totalBytes = 1024 * 1024,
  receivedBytes = 0,
} = {}) {
  const listeners = new Map();
  let savePath = '';
  let received = receivedBytes;
  let total = totalBytes;
  let cancelled = false;
  let done = false;

  const emit = (event, ...args) => {
    const list = [...(listeners.get(event) || [])];
    for (const entry of list) {
      if (entry.once) {
        const arr = listeners.get(event) || [];
        const idx = arr.indexOf(entry);
        if (idx >= 0) arr.splice(idx, 1);
      }
      entry.fn(...args);
    }
  };

  const item = {
    getFilename: () => filename,
    getURL: () => url,
    getMimeType: () => mimeType,
    getTotalBytes: () => total,
    getReceivedBytes: () => received,
    getSavePath: () => savePath,
    setSavePath(target) {
      savePath = target;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push({ fn, once: false });
    },
    once(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push({ fn, once: true });
    },
    cancel() {
      cancelled = true;
      if (!done) {
        done = true;
        emit('done', {}, 'cancelled');
      }
    },
    // 测试辅助方法
    _setProgress(nextReceived, nextTotal = total) {
      received = nextReceived;
      total = nextTotal;
      emit('updated', {}, 'progressing');
    },
    _interrupt() { emit('updated', {}, 'interrupted'); },
    _complete(content = 'file-body') {
      if (done) return;
      if (savePath) {
        mkdirSync(path.dirname(savePath), { recursive: true });
        writeFileSync(savePath, content);
        received = Buffer.byteLength(content);
        if (total <= 0) total = received;
      }
      done = true;
      emit('done', {}, 'completed');
    },
    _fail(state = 'interrupted') {
      if (done) return;
      done = true;
      emit('done', {}, state);
    },
    _wasCancelled: () => cancelled,
  };
  return item;
}

test('下载暂时中断时恢复已有任务，保留已下载字节', async t => {
  const dir = makeTempDir('resume-download-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let resumeCalls = 0;
  const item = createFakeDownloadItem({ receivedBytes: 400, totalBytes: 1000 });
  item.canResume = () => true;
  item.resume = () => { resumeCalls += 1; };
  const manager = createDownloadManager({ downloadsDir: dir, canResume: () => true });
  const record = manager.handleWillDownload(item, { consoleId: 'con-a' });
  item._interrupt();
  assert.equal(manager.getDownload(record.id).status, 'failed');
  assert.equal((await manager.retryDownload(record.id)).ok, true);
  assert.equal(resumeCalls, 1);
  assert.equal(manager.getDownload(record.id).receivedBytes, 400);
});

test('中断下载在设备锁定或解绑时不得恢复，解绑会取消底层任务', async t => {
  const dir = makeTempDir('resume-auth-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let resumeCalls = 0;
  const item = createFakeDownloadItem({ receivedBytes: 400, totalBytes: 1000 });
  item.canResume = () => true;
  item.resume = () => { resumeCalls += 1; };
  const manager = createDownloadManager({ downloadsDir: dir, canResume: () => false });
  const record = manager.handleWillDownload(item, { consoleId: 'con-a' });
  item._interrupt();
  assert.equal((await manager.retryDownload(record.id)).ok, false);
  assert.equal(resumeCalls, 0);
  manager.cancelDownloadsForConsole('con-a');
  assert.equal(item._wasCancelled(), true);
});

async function startFakeConsoleServer({ name = '主力控制台' } = {}) {
  const deviceAuth = createDeviceStore();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const readJson = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    };
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === 'POST' && url.pathname === '/api/mobile/bind') {
        return send(201, deviceAuth.bindDevice(await readJson()));
      }
      if (url.pathname.startsWith('/api/mobile/')) {
        const token = req.headers['x-device-token'];
        if (!token || !deviceAuth.isAuthorizedToken(token)) return send(401, { error: 'unauthorized' });
        const device = deviceAuth.touch(token);
        if (req.method === 'GET' && url.pathname === '/api/mobile/session') return send(200, { device, consoleName: name, secure: true });
        if (req.method === 'POST' && url.pathname === '/api/mobile/revoke') {
          const revoked = deviceAuth.revokeDevice(device.id);
          return send(200, { device: revoked });
        }
        if (req.method === 'GET' && url.pathname === '/api/mobile/api/state') return send(200, { cards: [], nodeEvents: [], runs: [] });
        if (req.method === 'GET' && url.pathname === '/api/mobile/api/sessions') return send(200, { sessions: [] });
        if (req.method === 'GET' && url.pathname === '/api/mobile/api/dag-runs') return send(200, { runs: [], creations: [] });
        if (req.method === 'GET' && url.pathname === '/api/mobile/api/source-audits') return send(200, { active: [], pendingCards: [], history: [] });
        return send(404, { error: 'not found' });
      }
      send(404, { error: 'not found' });
    } catch (error) {
      send(error.status || 500, { error: error.message || 'internal error' });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    createBinding: (opts = {}) => deviceAuth.createBinding('admin', { origin, ...opts }),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function createFakeElectron({ userDataDir, downloadsDir }) {
  const notifications = [];
  const shownInFolder = [];
  const openedPaths = [];
  const ipcHandlers = new Map();
  const partitions = new Map();
  const views = [];
  let mainWindowInstance = null;

  const ensurePartition = name => {
    if (!partitions.has(name)) {
      const listeners = new Map();
      partitions.set(name, {
        name,
        protocol: { handle() {} },
        on(event, fn) {
          if (!listeners.has(event)) listeners.set(event, []);
          listeners.get(event).push(fn);
        },
        emit(event, ...args) {
          for (const fn of listeners.get(event) || []) fn(...args);
        },
        async clearStorageData() {},
        async clearCache() {},
        async clearAuthCache() {},
      });
    }
    return partitions.get(name);
  };

  class FakeNotification {
    static isSupported() { return true; }
    constructor(options = {}) {
      this.options = options;
      this.listeners = new Map();
      this.shown = false;
      notifications.push(this);
    }
    on(event, fn) {
      if (!this.listeners.has(event)) this.listeners.set(event, []);
      this.listeners.get(event).push(fn);
    }
    emit(event, ...args) {
      for (const fn of this.listeners.get(event) || []) fn(...args);
    }
    show() { this.shown = true; }
  }

  class FakeBrowserWindow {
    constructor() {
      this.visible = true;
      this.focused = true;
      this.destroyed = false;
      this.listeners = new Map();
      this.sentMessages = [];
      this.contentView = { addChildView() {}, removeChildView() {} };
      this.webContents = {
        send: (channel, payload) => { this.sentMessages.push({ channel, payload }); },
        isDestroyed: () => this.destroyed,
        setWindowOpenHandler() {},
        on() {},
      };
      mainWindowInstance = this;
    }
    on(event, fn) {
      if (!this.listeners.has(event)) this.listeners.set(event, []);
      this.listeners.get(event).push(fn);
    }
    emit(event, ...args) {
      for (const fn of this.listeners.get(event) || []) fn(...args);
    }
    getContentBounds() { return { x: 0, y: 0, width: 1360, height: 860 }; }
    isVisible() { return this.visible; }
    isFocused() { return this.visible && this.focused; }
    isMinimized() { return false; }
    isDestroyed() { return this.destroyed; }
    show() { this.visible = true; }
    hide() { this.visible = false; this.focused = false; }
    focus() { this.focused = true; }
    restore() { this.visible = true; }
    loadFile() {}
  }

  class FakeWebContentsView {
    constructor(opts = {}) {
      this.partition = opts?.webPreferences?.partition || '';
      this.visible = false;
      this.bounds = null;
      this.downloadedUrls = [];
      this.webContents = {
        on() {},
        loadURL: async () => {},
        isDestroyed: () => false,
        send() {},
        setWindowOpenHandler() {},
        downloadURL: url => {
          this.downloadedUrls.push(url);
          const sess = ensurePartition(this.partition);
          const item = createFakeDownloadItem({
            filename: '重试产物.zip',
            url,
            totalBytes: 4096,
          });
          sess.emit('will-download', {}, item, this.webContents);
          return item;
        },
      };
      views.push(this);
    }
    setVisible(v) { this.visible = Boolean(v); }
    setBounds(b) { this.bounds = b; }
  }

  class FakeTray {
    constructor() { this.destroyed = false; }
    setTitle() {}
    setToolTip() {}
    setContextMenu() {}
    on() {}
    destroy() { this.destroyed = true; }
  }

  const electron = {
    BrowserWindow: FakeBrowserWindow,
    WebContentsView: FakeWebContentsView,
    Tray: FakeTray,
    Notification: FakeNotification,
    Menu: {
      buildFromTemplate: template => ({ template }),
      setApplicationMenu() {},
    },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize() { return this; }, setTemplateImage() {} }) },
    session: { fromPartition: ensurePartition },
    shell: {
      openExternal: async () => {},
      showItemInFolder: target => { shownInFolder.push(target); },
      openPath: async target => { openedPaths.push(target); return ''; },
    },
    ipcMain: {
      handle(channel, fn) { ipcHandlers.set(channel, fn); },
    },
    app: {
      on() {},
      quit() {},
      focus() {},
      getPath: name => {
        if (name === 'downloads') return downloadsDir;
        if (name === 'userData') return userDataDir;
        return tmpdir();
      },
      dock: { setIcon() {} },
    },
  };

  return {
    electron,
    notifications,
    shownInFolder,
    openedPaths,
    ipcHandlers,
    partitions,
    views,
    getMainWindow: () => mainWindowInstance,
  };
}

test('文件名清理与重名自动加 (1)(2)：防路径穿越并避免并发下载撞名覆盖', t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(sanitizeDownloadFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeDownloadFilename('   '), 'download');
  assert.equal(sanitizeDownloadFilename('交付说明.pdf'), '交付说明.pdf');

  // 首次无碰撞
  const p0 = resolveUniqueSavePath(dir, '验收报告.pdf');
  assert.equal(path.basename(p0), '验收报告.pdf');
  writeFileSync(p0, 'first');

  // 磁盘已有同名 -> (1)
  const p1 = resolveUniqueSavePath(dir, '验收报告.pdf');
  assert.equal(path.basename(p1), '验收报告 (1).pdf');
  writeFileSync(p1, 'second');

  // 磁盘已有原名和 (1) -> (2)
  const p2 = resolveUniqueSavePath(dir, '验收报告.pdf');
  assert.equal(path.basename(p2), '验收报告 (2).pdf');

  // 并发占位（尚未写盘）也不能分配同一路径
  const reserved = new Set([p2]);
  const p3 = resolveUniqueSavePath(dir, '验收报告.pdf', { reservedPaths: reserved });
  assert.equal(path.basename(p3), '验收报告 (3).pdf');

  // 无扩展名文件同样加序号
  const noExt0 = resolveUniqueSavePath(dir, 'README');
  writeFileSync(noExt0, 'r0');
  const noExt1 = resolveUniqueSavePath(dir, 'README');
  assert.equal(path.basename(noExt1), 'README (1)');
});

test('will-download 全状态流转：downloading/completed/failed/cancelled/file-deleted/空列表、速度与清除保留进行中项', async t => {
  const dir = makeTempDir();
  const downloadsDir = path.join(dir, 'Downloads');
  mkdirSync(downloadsDir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let nowMs = Date.parse('2026-12-12T10:00:00.000Z');
  const shownInFolder = [];
  const openedPaths = [];
  const completedNotifications = [];
  const retriedCalls = [];
  let language = 'zh';

  const manager = createDownloadManager({
    getLanguage: () => language,
    downloadsDir,
    storePath: path.join(dir, 'downloads.json'),
    now: () => nowMs,
    progressThrottleMs: 0,
    shell: {
      showItemInFolder: p => { shownInFolder.push(p); },
      openPath: async p => { openedPaths.push(p); return ''; },
    },
    onCompleted: record => { completedNotifications.push(record); },
    onRetry: async record => {
      retriedCalls.push(record);
      return { ok: true };
    },
  });

  // 空列表状态
  assert.deepEqual(manager.getSnapshot().items, []);
  assert.equal(manager.getSnapshot().activeCount, 0);

  // 1) 下载中 -> 进度与速度 -> 完成
  const item1 = createFakeDownloadItem({
    filename: '项目交付包.zip',
    url: 'nomoto://console/api/scheduling-sessions/s1/download?path=bundle.zip',
    totalBytes: 1000 * 1024,
  });
  const rec1 = manager.handleWillDownload(item1, { consoleId: 'con-a', consoleName: '主力控制台' });
  language = 'en';
  assert.match(manager.getSnapshot().items[0].statusText, /Downloading/);
  assert.equal(manager.getSnapshot().items[0].consoleName, '主力控制台');
  language = 'zh';
  assert.equal(rec1.status, 'downloading');
  assert.equal(rec1.consoleName, '主力控制台');
  assert.equal(item1.getSavePath(), path.join(downloadsDir, '项目交付包.zip'));

  nowMs += 1000;
  item1._setProgress(500 * 1024, 1000 * 1024);
  const midSnap = manager.getSnapshot();
  assert.equal(midSnap.activeCount, 1);
  assert.equal(Math.round(midSnap.totalProgress * 100), 50);
  assert.ok(midSnap.items[0].speedBytesPerSec > 0, '应计算下载速度');
  assert.match(formatDownloadStatusText(midSnap.items[0]), /下载中/);
  assert.match(formatDownloadBytes(500 * 1024), /KB/);
  assert.match(formatDownloadSpeed(500 * 1024), /\/s/);

  nowMs += 1000;
  item1._complete('zip-content-bytes');
  assert.equal(completedNotifications.length, 1);
  assert.equal(completedNotifications[0].id, rec1.id);
  assert.equal(completedNotifications[0].status, 'completed');

  // 打开文件 & 在 Finder 中显示
  const openRes = await manager.openDownload(rec1.id);
  assert.equal(openRes.ok, true);
  assert.equal(openedPaths[0], rec1.savePath);

  const revealRes = manager.revealDownload(rec1.id);
  assert.equal(revealRes.ok, true);
  assert.equal(shownInFolder[0], rec1.savePath);

  // 原文件移走/删除 -> 状态立即更新为 file-deleted 并禁用打开与 Finder 显示
  unlinkSync(rec1.savePath);
  const openDeleted = await manager.openDownload(rec1.id);
  assert.equal(openDeleted.ok, false);
  assert.equal(openDeleted.code, 'FILE_DELETED');
  assert.equal(manager.getDownload(rec1.id).status, 'file-deleted');
  assert.match(formatDownloadStatusText(manager.getDownload(rec1.id)), /文件已删除/);

  const revealDeleted = manager.revealDownload(rec1.id);
  assert.equal(revealDeleted.ok, false);
  assert.equal(revealDeleted.code, 'FILE_DELETED');

  // 2) 下载失败 -> 如实显示失败原因 -> 重试
  nowMs += 2000;
  const item2 = createFakeDownloadItem({
    filename: '设计素材.zip',
    url: 'nomoto://console/api/scheduling-sessions/s2/download?path=assets.zip',
    totalBytes: 2048,
  });
  const rec2 = manager.handleWillDownload(item2, { consoleId: 'con-b', consoleName: '测试控制台' });
  item2._fail('interrupted');
  const failedRec = manager.getDownload(rec2.id);
  assert.equal(failedRec.status, 'failed');
  assert.ok(failedRec.error.length > 0, '失败必须记录如实原因');
  assert.match(formatDownloadStatusText(failedRec), /失败/);

  const retryRes = await manager.retryDownload(rec2.id);
  assert.equal(retryRes.ok, true);
  assert.equal(retriedCalls.length, 1);

  // 3) 下载取消
  nowMs += 2000;
  const item3 = createFakeDownloadItem({
    filename: '测试记录.csv',
    url: 'nomoto://console/api/scheduling-sessions/s3/download?path=records.csv',
    totalBytes: 4096,
  });
  const rec3 = manager.handleWillDownload(item3, { consoleId: 'con-b', consoleName: '测试控制台' });
  const cancelRes = manager.cancelDownload(rec3.id);
  assert.equal(cancelRes.ok, true);
  assert.equal(item3._wasCancelled(), true);
  assert.equal(manager.getDownload(rec3.id).status, 'cancelled');

  // 4) 进行中项 + 清除列表（必须保留进行中项，清除其余终态项）
  nowMs += 2000;
  const item4 = createFakeDownloadItem({
    filename: '进行中大文件.tar',
    url: 'nomoto://console/api/scheduling-sessions/s4/download?path=big.tar',
    totalBytes: 10 * 1024 * 1024,
  });
  const rec4 = manager.handleWillDownload(item4, { consoleId: 'con-a', consoleName: '主力控制台' });
  assert.equal(manager.getSnapshot().items.length, 4);

  manager.clearCompleted();
  const afterClear = manager.getSnapshot();
  assert.equal(afterClear.items.length, 1);
  assert.equal(afterClear.items[0].id, rec4.id);
  assert.equal(afterClear.items[0].status, 'downloading');

  // 打开下载文件夹
  const folderRes = await manager.openDownloadsFolder();
  assert.equal(folderRes.ok, true);
  assert.equal(openedPaths.at(-1), downloadsDir);
});

test('跨重启持久化、100 项上限、30 天裁剪、重启孤儿下载转失败与文件删除校验', t => {
  const dir = makeTempDir();
  const downloadsDir = path.join(dir, 'Downloads');
  const storePath = path.join(dir, 'downloads.json');
  mkdirSync(downloadsDir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(MAX_DOWNLOAD_ENTRIES, 100);
  assert.equal(DOWNLOAD_RETENTION_DAYS, 30);

  const baseNow = Date.parse('2026-12-12T12:00:00.000Z');
  const dayMs = 24 * 60 * 60 * 1000;

  // 写入 115 条：含 1 条 35 天前过期项、1 条未完成孤儿 downloading、1 条已删磁盘文件 completed、112 条近几天有效项
  const keepFile = path.join(downloadsDir, 'keep-0.txt');
  writeFileSync(keepFile, 'ok');
  const missingFile = path.join(downloadsDir, 'gone.txt');

  const seedItems = [
    {
      id: 'dl-expired',
      filename: 'expired.zip',
      originalFilename: 'expired.zip',
      savePath: keepFile,
      consoleId: 'con-a',
      consoleName: '主力控制台',
      url: 'nomoto://console/api/scheduling-sessions/s/download?path=expired.zip',
      status: 'completed',
      receivedBytes: 10,
      totalBytes: 10,
      startedAt: new Date(baseNow - 35 * dayMs).toISOString(),
      updatedAt: new Date(baseNow - 35 * dayMs).toISOString(),
      finishedAt: new Date(baseNow - 35 * dayMs).toISOString(),
    },
    {
      id: 'dl-orphan-active',
      filename: 'interrupted-on-quit.zip',
      originalFilename: 'interrupted-on-quit.zip',
      savePath: path.join(downloadsDir, 'interrupted-on-quit.zip'),
      consoleId: 'con-a',
      consoleName: '主力控制台',
      url: 'nomoto://console/api/scheduling-sessions/s/download?path=orphan.zip',
      status: 'downloading',
      receivedBytes: 512,
      totalBytes: 1024,
      startedAt: new Date(baseNow - 1000).toISOString(),
      updatedAt: new Date(baseNow - 1000).toISOString(),
      finishedAt: null,
    },
    {
      id: 'dl-missing-disk',
      filename: 'gone.txt',
      originalFilename: 'gone.txt',
      savePath: missingFile,
      consoleId: 'con-b',
      consoleName: '测试控制台',
      url: 'nomoto://console/api/scheduling-sessions/s/download?path=gone.txt',
      status: 'completed',
      receivedBytes: 20,
      totalBytes: 20,
      startedAt: new Date(baseNow - 2000).toISOString(),
      updatedAt: new Date(baseNow - 2000).toISOString(),
      finishedAt: new Date(baseNow - 2000).toISOString(),
    },
  ];
  for (let i = 0; i < 112; i += 1) {
    seedItems.push({
      id: `dl-recent-${i}`,
      filename: `file-${i}.txt`,
      originalFilename: `file-${i}.txt`,
      savePath: keepFile,
      consoleId: i % 2 === 0 ? 'con-a' : 'con-b',
      consoleName: i % 2 === 0 ? '主力控制台' : '测试控制台',
      url: `nomoto://console/api/scheduling-sessions/s/download?path=file-${i}.txt`,
      status: 'completed',
      receivedBytes: 2,
      totalBytes: 2,
      startedAt: new Date(baseNow - (i + 3) * 60_000).toISOString(),
      updatedAt: new Date(baseNow - (i + 3) * 60_000).toISOString(),
      finishedAt: new Date(baseNow - (i + 3) * 60_000).toISOString(),
    });
  }
  writeFileSync(storePath, JSON.stringify({ schema: 1, items: seedItems }, null, 2));

  const reloaded = createDownloadManager({
    downloadsDir,
    storePath,
    now: () => baseNow,
  });
  const items = reloaded.getSnapshot().items;
  assert.equal(items.length, 100, '跨重启必须裁剪至最近 100 项');
  assert.equal(items.some(item => item.id === 'dl-expired'), false, '超过 30 天的记录必须裁剪');
  const orphan = items.find(item => item.id === 'dl-orphan-active');
  assert.ok(orphan);
  assert.equal(orphan.status, 'failed', '重启残留的 downloading 项必须转为 failed');
  assert.ok(orphan.error.includes('重启') || orphan.error.includes('中断'));

  const deleted = items.find(item => item.id === 'dl-missing-disk');
  assert.ok(deleted);
  assert.equal(deleted.status, 'file-deleted', '重启加载时已删除的本地文件必须标为 file-deleted');

  // 重试 URL 安全校验：仅允许 nomoto://console/...，不新增外网域名白名单，且拒绝编码穿越
  assert.equal(isRetryableConsoleDownloadUrl('nomoto://console/api/scheduling-sessions/s1/download?path=a.pdf'), true);
  assert.equal(isRetryableConsoleDownloadUrl('nomoto://console/api/scheduling-sessions/s1/%2e%2e/download'), false);
  assert.equal(isRetryableConsoleDownloadUrl('nomoto://console/api/scheduling-sessions/s1%2fdownload'), false);
  assert.equal(isRetryableConsoleDownloadUrl('https://evil.example.com/a.exe'), false);
  assert.equal(isRetryableConsoleDownloadUrl('http://127.0.0.1:50761/api/download'), false);
  assert.equal(isRetryableConsoleDownloadUrl('file:///etc/passwd'), false);
  assert.equal(isRetryableConsoleDownloadUrl('blob:nomoto://console/123'), false);

  // 乱序/最旧在前的持久化记录加载裁剪时必须保留最新的 100 项，不得误留最旧项
  const unsortedStorePath = path.join(dir, 'downloads-unsorted.json');
  const oldestFirst = [];
  for (let i = 0; i < 110; i += 1) {
    const ts = new Date(baseNow - (110 - i) * 60_000).toISOString();
    oldestFirst.push({
      id: `dl-ord-${i}`,
      filename: `ord-${i}.txt`,
      originalFilename: `ord-${i}.txt`,
      savePath: keepFile,
      consoleId: 'con-a',
      consoleName: '主力控制台',
      url: `nomoto://console/api/scheduling-sessions/s/download?path=ord-${i}.txt`,
      status: 'completed',
      receivedBytes: 2,
      totalBytes: 2,
      startedAt: ts,
      updatedAt: ts,
      finishedAt: ts,
    });
  }
  writeFileSync(unsortedStorePath, JSON.stringify({ schema: 1, items: oldestFirst }, null, 2));
  const sortedMgr = createDownloadManager({ downloadsDir, storePath: unsortedStorePath, now: () => baseNow });
  const sortedItems = sortedMgr.getSnapshot().items;
  assert.equal(sortedItems.length, 100);
  assert.equal(sortedItems[0].id, 'dl-ord-109', '应保留最新条目 dl-ord-109');
  assert.equal(sortedItems.some(item => item.id === 'dl-ord-0'), false, '最旧条目 dl-ord-0 应被裁剪');
});

test('多控制台合并展示、完成走统一通知中心提醒、IPC 权限隔离与浮层遮挡处理', async t => {
  const dir = makeTempDir();
  const downloadsDir = path.join(dir, 'Downloads');
  mkdirSync(downloadsDir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const serverA = await startFakeConsoleServer({ name: '主力控制台' });
  const serverB = await startFakeConsoleServer({ name: '测试控制台' });
  t.after(async () => {
    await serverA.close();
    await serverB.close();
  });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: conA } = await bindingStore.bindConsole({
    bindCode: serverA.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '主力控制台',
  });
  const { console: conB } = await bindingStore.bindConsole({
    bindCode: serverB.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '测试控制台',
  });

  const fake = createFakeElectron({ userDataDir: dir, downloadsDir });
  const app = createDesktopApp({
    bindingStore,
    electron: fake.electron,
    pollIntervalMs: 0,
    authenticate: async () => true,
    checkNotificationPermission: () => 'granted',
    dataDir: dir,
  });
  await app.start();
  await app.unlock();

  // 打开两台控制台标签
  app.tabManager.openTab(conA.id);
  app.tabManager.openTab(conB.id);
  const sessA = fake.partitions.get(conA.partition);
  const sessB = fake.partitions.get(conB.partition);
  assert.ok(sessA && sessB);

  // 两台控制台分别触发 will-download，合并在同一列表并标注来源
  const itemA = createFakeDownloadItem({
    filename: '验收报告.pdf',
    url: 'nomoto://console/api/scheduling-sessions/sa/download?path=report.pdf',
    totalBytes: 1000,
  });
  sessA.emit('will-download', {}, itemA);

  const itemB = createFakeDownloadItem({
    filename: '验收报告.pdf',
    url: 'nomoto://console/api/scheduling-sessions/sb/download?path=report.pdf',
    totalBytes: 2000,
  });
  sessB.emit('will-download', {}, itemB);

  let snap = app.getStateSnapshot();
  assert.equal(snap.downloads.items.length, 2);
  assert.equal(snap.downloads.activeCount, 2);
  assert.deepEqual(
    snap.downloads.items.map(i => i.consoleName).sort(),
    ['主力控制台', '测试控制台'],
  );
  // 同名下载并发占位应自动加 (1)
  assert.deepEqual(
    snap.downloads.items.map(i => i.filename).sort(),
    ['验收报告 (1).pdf', '验收报告.pdf'],
  );

  // 完成下载 -> 走统一通知中心提醒（带声音且写入投递记录）
  itemA._complete('pdf-bytes');
  assert.equal(fake.notifications.length, 1, '下载完成必须通过统一通知中心发送原生提醒');
  assert.match(fake.notifications[0].options.title, /下载完成/);
  assert.match(fake.notifications[0].options.subtitle, /主力控制台/);
  assert.equal(fake.notifications[0].options.silent, false);
  assert.ok(fake.notifications[0].options.sound);
  assert.equal(app.getDeliveryLog().at(-1)?.kind, 'download-complete');

  // 点击完成通知：聚焦主窗口并自动打开下载列表
  fake.notifications[0].emit('click');
  assert.equal(app.getStateSnapshot().downloads.panelOpen, true);

  // 打开下载浮层时隐藏 WebContentsView 防原生视图遮挡弹窗；关闭后恢复显示
  const activeView = fake.views.find(v => v.partition === conB.partition);
  assert.equal(activeView.visible, false, '下载列表展开时应隐藏 WebContentsView 防止遮挡弹窗');

  const mainSender = { sender: fake.getMainWindow().webContents };
  const closePanelHandler = fake.ipcHandlers.get('desktop:set-downloads-panel-open');
  await closePanelHandler(mainSender, false);
  assert.equal(app.getStateSnapshot().downloads.panelOpen, false);
  assert.equal(activeView.visible, true, '下载列表收起后应立即恢复 WebContentsView');

  // 控制台视图越权调用下载管理 IPC 必须被拒绝
  const fakeConsoleSender = { sender: activeView.webContents };
  await assert.rejects(
    async () => fake.ipcHandlers.get('desktop:get-downloads')(fakeConsoleSender),
    /仅桌面壳主窗口允许调用该管理接口/,
  );

  // 失败后通过 IPC 触发重试：经来源控制台 webContents.downloadURL 重启下载并复用条目
  itemB._fail('interrupted');
  const failedItemB = app.getStateSnapshot().downloads.items.find(i => i.consoleId === conB.id);
  assert.equal(failedItemB.status, 'failed');
  const retryRes = await fake.ipcHandlers.get('desktop:retry-download')(mainSender, failedItemB.id);
  assert.equal(retryRes.ok, true);
  assert.equal(activeView.downloadedUrls.at(-1), 'nomoto://console/api/scheduling-sessions/sb/download?path=report.pdf');
  assert.equal(app.getStateSnapshot().downloads.items.length, 2, '重试应复用原下载条目而非堆叠重复项');
  assert.equal(app.getStateSnapshot().downloads.items.find(i => i.id === failedItemB.id).status, 'downloading');

  // Preload 边界检查：仅 nomotoShell 暴露下载 API，nomotoDesktop 绝不暴露
  const invoked = [];
  const ipcRenderer = { invoke: (ch, ...a) => { invoked.push([ch, ...a]); return Promise.resolve({ ok: true }); }, on() {} };
  const consolePreload = createPreloadApi({ ipcRenderer, isShell: false });
  assert.equal(consolePreload.nomotoShell, undefined);
  assert.equal(consolePreload.nomotoDesktop.getDownloads, undefined);
  assert.equal(consolePreload.nomotoDesktop.openDownload, undefined);

  const shellPreload = createPreloadApi({ ipcRenderer, isShell: true });
  const ctrl = createShellController({ api: shellPreload.nomotoShell });
  await ctrl.setDownloadsPanelOpen(true);
  await ctrl.cancelDownload('dl-1');
  await ctrl.retryDownload('dl-1');
  await ctrl.openDownload('dl-1');
  await ctrl.revealDownload('dl-1');
  await ctrl.openDownloadsFolder();
  await ctrl.clearDownloads();
  assert.deepEqual(invoked.map(x => x[0]), [
    'desktop:set-downloads-panel-open',
    'desktop:cancel-download',
    'desktop:retry-download',
    'desktop:open-download',
    'desktop:reveal-download',
    'desktop:open-downloads-folder',
    'desktop:clear-downloads',
  ]);

  // 打开下载面板前把磁盘文件删掉 -> 打开面板立即刷新状态为 file-deleted 并落盘
  const completedItem = app.getStateSnapshot().downloads.items.find(i => i.status === 'completed');
  assert.ok(completedItem);
  unlinkSync(completedItem.savePath);
  await fake.ipcHandlers.get('desktop:set-downloads-panel-open')(mainSender, true);
  assert.equal(
    app.getStateSnapshot().downloads.items.find(i => i.id === completedItem.id).status,
    'file-deleted',
    '打开下载列表应实时发现已删除文件并标为 file-deleted',
  );
  const persistedAfterDelete = JSON.parse(readFileSync(path.join(dir, 'downloads.json'), 'utf8'));
  assert.equal(
    persistedAfterDelete.items.find(i => i.id === completedItem.id).status,
    'file-deleted',
    '文件删除状态更新必须同步落盘',
  );
  await fake.ipcHandlers.get('desktop:set-downloads-panel-open')(mainSender, false);

  // 确认汇总函数统计准确
  const summary = summarizeDownloads([
    { status: 'downloading', receivedBytes: 300, totalBytes: 1000 },
    { status: 'downloading', receivedBytes: 200, totalBytes: 1000 },
    { status: 'completed', receivedBytes: 500, totalBytes: 500 },
  ]);
  assert.equal(summary.activeCount, 2);
  assert.equal(summary.totalProgress, 0.25);
  assert.equal(summary.hasIndeterminate, false);

  // 服务端撤销 / unbindAndCleanup 必须取消该控制台在途下载，且已解绑控制台不得弹出完成通知
  const notifCountBeforeUnbind = fake.notifications.length;
  await app.notifier.unbindAndCleanup(conB.id);
  const afterUnbindB = app.getStateSnapshot().downloads.items.find(i => i.id === failedItemB.id);
  assert.equal(afterUnbindB.status, 'cancelled', '解绑/撤销后该控制台在途下载必须自动取消');
  const suppressed = app.notifier.notifyDownloadCompleted({
    id: 'dl-unbound-late',
    filename: 'late.pdf',
    consoleId: conB.id,
    consoleName: '测试控制台',
    totalBytes: 128,
  });
  assert.equal(suppressed, false, '已解绑控制台不得补发下载完成通知');
  assert.equal(fake.notifications.length, notifCountBeforeUnbind);
});

test('设计基线 mac-download-panel 实现校验器通过且保持 shell.html CSP connect-src none 与零 innerHTML', async t => {
  const evidenceDir = makeTempDir('nomoto-download-design-');
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));

  const shellHtml = readFileSync(path.join(desktopRoot, 'src/shell.html'), 'utf8');
  assert.match(shellHtml, /connect-src 'none'/);
  assert.match(shellHtml, /id="btn-downloads"/);
  assert.match(shellHtml, /id="downloads-popup"/);

  const shellJs = readFileSync(path.join(desktopRoot, 'src/shell.mjs'), 'utf8');
  assert.equal(/\.innerHTML\s*=/.test(shellJs), false, 'shell.mjs 严禁使用 innerHTML 赋值');

  const { manifest } = loadDesignManifest({
    projectRoot: repoRoot,
    manifestPath: 'docs/design/2026-12-12-opt-chain-frozen-snapshot/design-manifest.json',
  });
  const { verify } = await import(pathToFileURL(path.join(repoRoot, manifest.verifierPath)).href);
  const result = await verify({
    contract: { surfaceIds: ['mac-download-panel'] },
    designBaseline: { manifest },
    evidenceDir,
    worktree: repoRoot,
    mode: 'implementation',
    commit: 'test',
    approvedSamples: [],
  });
  assert.equal(result.ok, true, JSON.stringify(result.checks.filter(c => !c.ok), null, 2));
});

test('Mac device-view 与服务端共用预览类型/回退判定：支持音频与视频 Range 206/416，SVG 只按图片显示不作 HTML 执行', async () => {
  const mediaPayload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
  const view = createDeviceView({
    bindingStore: {
      getConsole: () => ({ origin: 'http://127.0.0.1:50761' }),
      getDeviceToken: () => 'tok-media',
    },
    consoleId: 'con-media',
    canAccess: () => true,
    fetchImpl: async (targetUrl, init = {}) => {
      const range = init.headers?.range || '';
      if (range === 'bytes=9999-') {
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${mediaPayload.length}`, 'accept-ranges': 'bytes' } });
      }
      if (range === 'bytes=4-11') {
        return new Response(mediaPayload.subarray(4, 12), {
          status: 206,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': '8',
            'content-range': `bytes 4-11/${mediaPayload.length}`,
            'accept-ranges': 'bytes',
            etag: '"v1"',
          },
        });
      }
      return new Response(mediaPayload, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(mediaPayload.length),
          'accept-ranges': 'bytes',
          'content-disposition': 'attachment; filename="item"',
        },
      });
    },
  });

  // 1. 音频 & 视频 inline=1 + Range 206 / 越界 416 与服务端共享判定一致
  for (const [file, expectedMime] of [['clip.mp4', 'video/mp4'], ['voice.mp3', 'audio/mpeg'], ['tone.wav', 'audio/wav'], ['pic.png', 'image/png']]) {
    assert.equal(resolveInlineDownload(file, { inline: true }).contentType, expectedMime);
    const res = await view(new Request(`nomoto://console/api/scheduling-sessions/s1/download?path=${encodeURIComponent(file)}&inline=1`, {
      headers: { range: 'bytes=4-11' },
    }));
    assert.equal(res.status, 206, `${file} Range 应透传 206`);
    assert.equal(res.headers.get('content-type'), expectedMime);
    assert.equal(res.headers.get('content-range'), `bytes 4-11/${mediaPayload.length}`);
    assert.equal(res.headers.get('content-disposition'), null, `${file} 内联不应返回 attachment`);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), mediaPayload.subarray(4, 12));
  }

  const outOfRange = await view(new Request('nomoto://console/api/scheduling-sessions/s1/download?path=clip.mp4&inline=1', {
    headers: { range: 'bytes=9999-' },
  }));
  assert.equal(outOfRange.status, 416);
  assert.equal(outOfRange.headers.get('content-range'), `bytes */${mediaPayload.length}`);
  await outOfRange.arrayBuffer();

  // 2. SVG 只按图片显示，带严格禁脚本 sandbox CSP，绝不作为 HTML 预览执行
  assert.equal(classifyArtifactPreview('diagram.svg').kind, 'image');
  assert.equal(classifyArtifactPreview('diagram.svg').htmlExecutable, false);
  const svgInline = await view(new Request('nomoto://console/api/scheduling-sessions/s1/download?path=diagram.svg&inline=1'));
  assert.equal(svgInline.status, 200);
  assert.equal(svgInline.headers.get('content-type'), 'image/svg+xml');
  assert.equal(svgInline.headers.get('x-frame-options'), 'DENY');
  const svgCsp = svgInline.headers.get('content-security-policy') || '';
  assert.match(svgCsp, /\bsandbox\b/);
  assert.doesNotMatch(svgCsp, /allow-scripts/);
  assert.match(svgCsp, /script-src 'none'/);
  await svgInline.arrayBuffer();

  const svgAttach = await view(new Request('nomoto://console/api/scheduling-sessions/s1/download?path=diagram.svg'));
  assert.equal(svgAttach.headers.get('content-type'), 'application/octet-stream');
  assert.match(svgAttach.headers.get('content-disposition'), /^attachment/);
  await svgAttach.arrayBuffer();

  const svgPreview = await view(new Request('nomoto://console/api/scheduling-sessions/s1/preview?path=diagram.svg'));
  assert.equal(svgPreview.status, 400, 'Mac /preview 必须拒绝 SVG，不得按 HTML 执行');
  assert.doesNotMatch(svgPreview.headers.get('content-type') || '', /^text\/html/i);
  await svgPreview.text();

  // 3. HTML / APK 在 /download?inline=1 下回退为 attachment
  for (const file of ['page.html', 'app.apk']) {
    assert.equal(resolveInlineDownload(file, { inline: true }).inline, false);
    const res = await view(new Request(`nomoto://console/api/scheduling-sessions/s1/download?path=${encodeURIComponent(file)}&inline=1`));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.match(res.headers.get('content-disposition'), /^attachment/);
    await res.arrayBuffer();
  }
});
