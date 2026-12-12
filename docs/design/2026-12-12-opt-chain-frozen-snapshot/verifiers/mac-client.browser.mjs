// 本地设计原型浏览器回归；不连接真实控制台，不调用系统通知或文件操作。
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync } from 'node:fs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
mkdirSync(`${root}.worktree-local/tmp`, { recursive: true });
process.env.TMPDIR = `${root}.worktree-local/tmp`;
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
const errors = [], network = [];
page.on('pageerror', error => errors.push(error.message));
page.on('request', request => { if (/^https?:/.test(request.url())) network.push(request.url()); });
let checks = 0;
const check = (value, message) => { assert.ok(value, message); checks++; };
const click = async action => page.evaluate(value => document.querySelector(`[data-action="${value}"]`).click(), action);
const state = async () => page.evaluate(() => window.prototypeModel.state);
try {
  await page.goto(pathToFileURL(`${root}docs/2026-12-12-mac-client-design.html`).href);
  check(await page.locator('[data-action="toggle-download-list"]').count(), '下载入口必须是可点击控件');
  await click('toggle-download-list');
  check(await page.locator('#downloads-popup').isHidden(), '收起下载列表');
  await click('toggle-download-list');
  check(await page.locator('#downloads-popup').isVisible(), '展开下载列表');
  await page.keyboard.press('Escape');
  check(await page.locator('#downloads-popup').isHidden(), 'Esc 收起');
  await click('toggle-download-list');
  await click('fail-download');
  check((await state()).downloads[0].status === 'failed', '下载中转失败');
  await click('retry-download');
  await click('complete-download');
  check((await state()).downloads[0].status === 'completed', '下载中转完成');
  await click('open-file');
  check((await page.locator('#toast').innerText()).includes('模拟打开'), '打开文件只显示模拟提示');
  await click('reveal-in-finder');
  check((await page.locator('#toast').innerText()).includes('Finder'), 'Finder 提示');
  await click('delete-file');
  check(await page.locator('[data-file-id="report"] [data-action="open-file"]').isDisabled(), '文件删除后禁用打开');
  await click('retry-download');
  check((await state()).downloads.some(file => file.id === 'assets' && file.status === 'downloading'), '失败重试');
  await click('cancel-download');
  check((await state()).downloads.some(file => file.status === 'cancelled'), '取消下载');
  await click('clear-list');
  check((await state()).downloads.every(file => file.status === 'downloading'), '清理保留进行中');
  await click('finish-all');
  await click('clear-list');
  check((await page.locator('#downloads-popup').innerText()).includes('还没有下载内容'), '空列表');
  for (const value of ['granted', 'denied', 'unknown']) {
    await page.selectOption('#permission-mode', value);
    check((await state()).permission === value, `权限 ${value}`);
    check(await page.locator('#permission-warning').isVisible() === (value !== 'granted'), '权限提示如实显隐');
  }
  await click('open-system-notification-settings');
  check((await page.locator('#system-banner').innerText()).includes('系统通知设置'), '系统设置模拟横幅');
  await click('send-test-notification');
  check((await page.locator('#system-banner').innerText()).includes('声音'), '测试通知含声音标记');
  await page.selectOption('#executor-mode', 'missing');
  check(!(await page.locator('#executor-detail').innerText()).includes('Fable'), '缺失时不得保留伪造模型');
  await page.selectOption('#executor-mode', 'reported');
  check((await page.locator('#executor-detail').innerText()).includes('Fable'), '恢复真实上报样例');
  for (const client of ['web', 'mobile', 'mac']) {
    await page.evaluate(value => document.querySelector(`[data-client-option="${value}"]`).click(), client);
    check((await state()).client === client, `三端切换 ${client}`);
    await click('reset-card');
    await click('answer-card');
    check((await page.locator('#answer-status').innerText()).includes('已提交，等会话接手'), `${client} 即时反馈`);
    await page.waitForFunction(() => window.prototypeModel.state.card.status === 'answered');
    check((await page.locator('#answer-status').innerText()).includes('已回答：先完成验收'), `${client} 三秒确认`);
    check((await page.locator('#pending-badge').innerText()) === '待作答 0', `${client} 已答卡片立即扣减待作答角标`);
    await click('answer-card');
    check((await page.locator('#toast').innerText()).includes('这张卡已经回答过了'), '重复回答明示');
    await click('takeover-card');
    check(await page.locator('#decision-card').isHidden(), '会话接手后收起');
  }
  await click('reset-card');
  await page.check('#fail-request');
  await click('answer-card');
  check((await state()).card.status === 'submitting', '失败也先乐观提交');
  await page.waitForFunction(() => window.prototypeModel.state.card.status === 'pending');
  check((await page.locator('#answer-status').innerText()).includes('连接中断'), '失败回滚带原因');
  check((await page.locator('#project-name').innerText()) === 'FDE', '项目标签来自卡片项目');
  await click('successful-refresh');
  check(await page.locator('#stale-error').isHidden(), '成功刷新清除旧报错');
  await click('reset-card');
  await click('dismiss-error');
  check(await page.locator('#stale-error').isHidden(), '手动关闭旧报错');
  await click('close-banner');
  await click('reset-downloads');
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => document.querySelector('[data-client-option="mac"]').click());
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px 页面无横向溢出`);
    check(await page.evaluate(() => [...document.querySelectorAll('button')].filter(el => el.getClientRects().length).every(el => el.scrollWidth <= el.clientWidth + 1)), `${width}px 按钮文字不溢出`);
    await page.screenshot({ path: `${root}.worktree-local/prototype-${width}.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.reload();
  await page.screenshot({ path: `${root}docs/2026-12-12-mac-client-design.png`, fullPage: true });
  check(errors.length === 0, `浏览器错误：${errors}`);
  check(network.length === 0, '原型不得发网络请求');
  console.log(`PASS interactive prototype: ${checks} assertions; desktop/mobile screenshots exported; 0 network requests`);
} finally { await context.close(); await browser.close(); }
