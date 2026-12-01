// issue #452（主人 2026-12-01 定形态）：底部 Tab 栏「待办」项显示开放待办条数角标。
// 数据源 = 待办页既有开放卡片计数（与通知角标同一 open 口径，core 页 renderCurrent 推送），
// 0 条不显示、>99 封顶「99+」；不新建第二套计数、不新增轮询。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeNode } from './mobile-dag-ring-fake-dom.test.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');
const { formatTabBadge } = await import('../mobile/src/features/tab-badge/contract.mjs');
const { mountTabBadge } = await import('../mobile/src/features/tab-badge/index.mjs');
const { createDefaultHooks } = await import('../mobile/app/www/app.mjs');

test('formatTabBadge：0/负数/非数不显示；1..99 如实；>99 封顶 99+', () => {
  assert.equal(formatTabBadge(0), '');
  assert.equal(formatTabBadge(-3), '');
  assert.equal(formatTabBadge(NaN), '');
  assert.equal(formatTabBadge(undefined), '');
  assert.equal(formatTabBadge('2'), '2');
  assert.equal(formatTabBadge(1), '1');
  assert.equal(formatTabBadge(99), '99');
  assert.equal(formatTabBadge(100), '99+');
  assert.equal(formatTabBadge(12345), '99+');
});

test('mountTabBadge：按计数渲染角标，0 隐藏、>99 显示 99+，找不到挂点不抛错', () => {
  const badge = makeNode('span');
  badge.hidden = true;
  const tabBar = makeNode('nav');
  tabBar.querySelector = selector => (selector === '[data-tab-badge="todos"]' ? badge : null);
  const ctl = mountTabBadge(tabBar);
  ctl.setTodoBadge(3);
  assert.equal(badge.textContent, '3');
  assert.equal(badge.hidden, false);
  ctl.setTodoBadge(120);
  assert.equal(badge.textContent, '99+');
  ctl.setTodoBadge(0);
  assert.equal(badge.hidden, true, '0 条时角标隐藏');
  assert.doesNotThrow(() => mountTabBadge(null).setTodoBadge(5), '无 tab bar（如 Node 边界）降级为空操作');
});

test('index.html：待办 Tab 内预置角标挂点（默认隐藏），其他 Tab 不加', () => {
  const html = read('mobile/app/www/index.html');
  const tabBar = /<nav id="tab-bar"[\s\S]*?<\/nav>/.exec(html)?.[0] || '';
  const todos = /<button[^>]*data-tab="todos"[\s\S]*?<\/button>/.exec(tabBar)?.[0] || '';
  assert.match(todos, /<span class="tab-badge" data-tab-badge="todos" hidden><\/span>/);
  assert.equal((tabBar.match(/data-tab-badge/g) || []).length, 1, '只有待办 Tab 有角标');
});

test('styles.css：角标样式存在且 hidden 时不占位', () => {
  const css = read('mobile/app/www/styles.css');
  assert.match(css, /\.tab-bar \.tab-badge\s*\{/);
  assert.match(css, /\.tab-bar \.tab-badge\[hidden\]\s*\{\s*display:\s*none/);
});

test('app.mjs：默认钩子含 tabs.setTodoBadge；boot 装配角标并复用既有计数推送（不新增轮询）', () => {
  assert.equal(typeof createDefaultHooks().tabs?.setTodoBadge, 'function');
  const app = read('mobile/app/www/app.mjs');
  assert.match(app, /setTodoBadge/, 'boot 装配待办角标钩子');
  assert.match(app, /features\/tab-badge\/index\.mjs/, '角标渲染模块按需加载');
  assert.doesNotMatch(app, /setInterval[^)]*setTodoBadge/, '不得为角标新增轮询');
});

test('core 页：renderCurrent 把与通知角标同一个 open 计数推给 tabs.setTodoBadge', () => {
  const core = read('mobile/app/www/pages/core.mjs');
  assert.match(core, /notify\?\.setBadge\?\.?\(open\)/);
  assert.match(core, /tabs\?\.setTodoBadge\?\.?\(open\)/, 'Tab 角标与通知角标同源（badgeCount(open) 口径）');
});
