// 网页版语音输入浏览器回归：真实 Chromium + 假麦克风 + 假转写命令。
// 验证：按钮出现在三处输入框、录音→转写→文字写入输入框且不自动发送、环境不满足时给出提示。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

const FAKE_WHISPER = `#!/bin/sh
OUT=""; INPUT="$1"
while [ $# -gt 0 ]; do if [ "$1" = "--output_dir" ]; then OUT="$2"; fi; shift; done
BASE="$(basename "$INPUT")"; BASE="\${BASE%.*}"
printf ' 账单 API 的依赖 \\n' > "$OUT/$BASE.txt"
`;

const record = () => ({
  id: 'v1', sessionId: 'acp-v1', kind: 'scheduling', agent: 'Codex ACP', status: 'idle', statusText: '待命', prompt: '继续',
  messages: [{ role: 'user', text: '继续', at: '2026-12-05T00:00:00Z' }, { role: 'agent', text: '好的。', at: '2026-12-05T00:00:01Z' }],
  liveText: '', busy: false, queue: [], queued: [], queuedCount: 0, createdAt: '2026-12-05T00:00:00Z', updatedAt: '2026-12-05T00:00:00Z',
});

async function open(t, { engine = true, launchArgs = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'web-voice-browser-'));
  const repo = path.join(root, 'alpha'); mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, rules: [], elsewhere: [] }));
  const script = path.join(root, 'fake-whisper.sh');
  writeFileSync(script, FAKE_WHISPER); chmodSync(script, 0o755);
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state'
    ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] } : { ok: true }));
  const sent = [];
  const sessions = {
    async list() { return [structuredClone({ ...record(), cwd: repo, project: repo })]; },
    async listArchived() { return []; },
    async send(id, text) { sent.push(text); return { ...record() }; },
    dispose() {},
  };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [root],
    whisper: { path: engine ? script : path.join(root, 'missing'), model: 'small', timeoutMs: 15000, cooldownMs: 0, tmpRoot: root },
  }, sessions);
  const url = await listen(server);
  const profile = mkdtempSync(path.join(tmpdir(), 'web-voice-profile-'));
  const args = launchArgs ? ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] : [];
  const context = await chromium.launchPersistentContext(profile, { headless: true, args, permissions: launchArgs ? ['microphone'] : [], viewport: { width: 1440, height: 900 } });
  t.after(async () => { await context.close(); await close(server); await close(hub.server); rmSync(profile, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(url, { waitUntil: 'load' });
  await page.locator('[data-view="sessions"]').click();
  await page.locator('form[data-action="session-message"][data-id="v1"]').waitFor();
  return { page, errors, sent };
}

test('网页浏览器：会话输入框有麦克风按钮；录音→转写→文字写入输入框，且不自动发送', { skip: browserSkip }, async t => {
  const { page, errors, sent } = await open(t);
  const mic = page.locator('form[data-action="session-message"] button.voice-mic');
  assert.equal(await mic.count(), 1);
  const input = page.locator('form[data-action="session-message"] textarea[name="message"]');
  await input.fill('看一下');
  await input.press('End');
  await mic.click();
  await page.waitForFunction(() => document.querySelector('button.voice-mic')?.classList.contains('rec'));
  assert.match(await page.locator('.voice-status').innerText(), /录音中/);
  await page.evaluate(() => {
    const form = document.querySelector('form[data-action="session-message"]');
    form.replaceWith(form.cloneNode(true));
  });
  await page.waitForTimeout(600);
  await mic.click();
  await page.waitForFunction(() => document.querySelector('form[data-action="session-message"] textarea[name="message"]')?.value.includes('账单 API'), null, { timeout: 15000 });
  assert.equal(await input.inputValue(), '看一下 账单 API 的依赖');
  assert.equal(await mic.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(sent, [], '转写结果只进输入框，不得自动发送');
  assert.deepEqual(errors, []);
});

test('网页浏览器：新建会话首轮提示词框也有麦克风按钮，且指向该输入框', { skip: browserSkip }, async t => {
  const { page } = await open(t);
  const mic = page.locator('#new-session-dialog button.voice-mic');
  assert.equal(await mic.count(), 1);
  assert.equal(await mic.getAttribute('data-voice-target'), 'new-session-request');
});

test('网页浏览器：服务端没有转写工具时，点击麦克风显示安装提示，键盘输入不受影响', { skip: browserSkip }, async t => {
  const { page, errors } = await open(t, { engine: false });
  const mic = page.locator('form[data-action="session-message"] button.voice-mic');
  await mic.click();
  const hint = page.locator('.voice-hint:not([hidden])');
  await hint.waitFor();
  assert.match(await hint.innerText(), /没有检测到语音转写工具/);
  assert.match(await hint.innerText(), /whisper\.path/);
  const input = page.locator('form[data-action="session-message"] textarea[name="message"]');
  await input.fill('手动输入');
  assert.equal(await input.inputValue(), '手动输入');
  await hint.locator('.voice-hint-close').click();
  assert.equal(await page.locator('.voice-hint:not([hidden])').count(), 0);
  assert.deepEqual(errors, []);
});

test('网页浏览器：麦克风权限被拒绝时提示如何开启', { skip: browserSkip }, async t => {
  const { page } = await open(t, { launchArgs: false });
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => { throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }); };
    navigator.mediaDevices.enumerateDevices = async () => [{ kind: 'audioinput' }];
  });
  await page.locator('form[data-action="session-message"] button.voice-mic').click();
  const hint = page.locator('.voice-hint:not([hidden])');
  await hint.waitFor();
  assert.match(await hint.innerText(), /麦克风权限被拒绝/);
});
