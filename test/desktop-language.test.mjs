import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { createBindingStore } from '../desktop/src/binding-store.mjs';
import { createPreloadApi } from '../desktop/src/preload.mjs';
import { createShellController, decodeQrFromTextList } from '../desktop/src/shell.mjs';
import { formatDownloadStatusText } from '../desktop/src/downloads.mjs';
import { setLang } from '../mobile/src/core/i18n.mjs';

test('桌面下载状态翻译固定句式并保留错误原文', () => {
  assert.equal(formatDownloadStatusText({ status: 'failed', error: '用户原文' }, 'en'), 'Failed · 用户原文');
  assert.equal(formatDownloadStatusText({ status: 'completed' }, 'en'), 'Complete');
  assert.equal(formatDownloadStatusText({ status: 'cancelled' }, 'zh'), '已取消');
});

test('桌面绑定校验按语言显示错误并保留错误码', async () => {
  const previous = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  try {
    setLang('en');
    assert.equal(decodeQrFromTextList([]).error, 'NO_QR');
    assert.match(decodeQrFromTextList([]).message, /QR code/);
    assert.match(decodeQrFromTextList(['invalid']).message, /valid NoMoTo binding code/);
    const controller = createShellController({ api: {} });
    await assert.rejects(controller.submitBind({ bindCode: '' }), /binding code/);
    setLang('zh');
    assert.match(decodeQrFromTextList([]).message, /未在图片中识别到二维码/);
  } finally { setLang('zh'); globalThis.localStorage = previous; }
});

test('桌面语言设置持久化并拒绝未知语言', async () => {
  const base = path.resolve('.tmp');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, 'desktop-language-'));
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() };
  try {
    const store = createBindingStore({ dir, safeStorage });
    await store.load();
    assert.equal(store.getSettings().language, 'zh');
    store.setSettings({ language: 'en' });
    store.setSettings({ language: 'invalid' });
    const reloaded = createBindingStore({ dir, safeStorage });
    await reloaded.load();
    assert.equal(reloaded.getSettings().language, 'en');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('桌面预加载只向控制台传递合法的语言变更', () => {
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = async () => null;
  const { nomotoDesktop, nomotoShell } = createPreloadApi({ ipcRenderer, isShell: false });
  const seen = [];
  const unsubscribe = nomotoDesktop.onLanguageChange(value => seen.push(value));
  ipcRenderer.emit('desktop:language', {}, 'en');
  ipcRenderer.emit('desktop:language', {}, 'invalid');
  unsubscribe();
  ipcRenderer.emit('desktop:language', {}, 'zh');
  assert.deepEqual(seen, ['en']);
  assert.equal(nomotoShell, undefined);
});
