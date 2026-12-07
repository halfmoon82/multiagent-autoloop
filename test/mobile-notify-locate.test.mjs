// notify-direct：点通知定位（design:notify-locate-highlight）与已处理提示（design:notify-handled-hint）。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as notifyIndex from '../mobile/src/features/notifications/index.mjs';
import { mount } from '../mobile/app/www/pages/notify.mjs';

const flush = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

function el(tag = 'div', attrs = {}) {
  const classes = new Set();
  return {
    tag, attrs, children: [], className: '', textContent: '', scrolled: 0, removed: false,
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), has: c => classes.has(c) },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    addEventListener() {},
    replaceChildren(...kids) { this.children = kids; },
    appendChild(kid) { this.children.push(kid); return kid; },
    scrollIntoView() { this.scrolled += 1; },
    remove() { this.removed = true; },
  };
}

function setup({ cards = [], sessions = [], cardEls = [], apiFails = false } = {}) {
  const root = el();
  const body = el('body');
  const doc = {
    body,
    getElementById: id => (id === 'notify-root' ? root : null),
    createElement: tag => el(tag),
    querySelectorAll: () => cardEls,
  };
  const listeners = {};
  const tabs = [];
  const win = {
    AutoloopNotify: { takeLaunchRoute: () => '' },
    AutoloopNav: { selectTab: name => tabs.push(name) },
    location: { origin: 'https://auto.example' },
    addEventListener: (type, fn) => { listeners[type] = fn; },
    removeEventListener() {},
  };
  const ctx = {
    state: { phase: 'unlocked', connection: 'online', needsBind: false, canShowMain: () => true },
    hooks: { notify: {} },
    client: {
      tokenStore: { get: async () => 't' },
      api: async name => {
        if (apiFails) throw new Error('boom');
        return name === 'sessions' ? sessions : { cards, nodeEvents: [] };
      },
    },
  };
  mount(ctx, { doc, win, feature: notifyIndex, initialRefresh: false, setTimer: () => 1, clearTimer() {} });
  const open = detail => listeners['autoloop:notify-open']({ detail });
  const hints = () => body.children.filter(c => c.className === 'notify-handled-hint');
  const pushOpen = detail => listeners['autoloop:push-open']({ detail });
  return { open, pushOpen, tabs, hints, body };
}

test('跨控制台推送落到待办后定位指定卡片', async () => {
  const target = el('div', { 'data-card-id': 'c1' });
  const t = setup({ cards: [{ id: 'c1', state: 'open' }], cardEls: [target] });
  t.pushOpen({ page: 'todos', cardId: 'c1' });
  await flush(20);
  assert.deepEqual(t.tabs, ['todos']);
  assert.equal(target.scrolled, 1);
  assert.equal(target.classList.has('notify-highlight'), true);
});

test('待办通知：卡存在 → 切到待办、滚动到该卡并高亮，约 2 秒后撤销', async () => {
  const target = el('div', { 'data-card-id': 'c1' });
  const other = el('div', { 'data-card-id': 'c2' });
  const t = setup({ cards: [{ id: 'c1', state: 'open' }], cardEls: [other, target] });
  t.open({ page: 'todos', cardId: 'c1' });
  await flush(20);
  assert.deepEqual(t.tabs, ['todos']);
  assert.equal(target.scrolled, 1);
  assert.equal(target.classList.has('notify-highlight'), true);
  assert.equal(other.classList.has('notify-highlight'), false);
  assert.equal(t.hints().length, 0);
  await flush(2050);
  assert.equal(target.classList.has('notify-highlight'), false, '高亮 2 秒后撤销');
});

test('待办通知：卡已处理 → 停在待办并提示「这条请求已处理」，不报错不高亮', async () => {
  const stale = el('div', { 'data-card-id': 'c1' });
  const t = setup({ cards: [{ id: 'c1', state: 'answered' }], cardEls: [stale] });
  t.open({ page: 'todos', cardId: 'c1' });
  await flush(20);
  assert.deepEqual(t.tabs, ['todos']);
  assert.equal(t.hints().length, 1);
  assert.equal(t.hints()[0].textContent, '这条请求已处理');
  assert.equal(stale.classList.has('notify-highlight'), false);
});

test('待办通知：卡已不在列表 → 同样提示已处理', async () => {
  const t = setup({ cards: [] });
  t.open({ page: 'todos', cardId: 'gone' });
  await flush(20);
  assert.equal(t.hints().length, 1);
});

test('待办通知：读取失败降级为打开待我处理列表，不抛错不丢通知', async () => {
  const t = setup({ apiFails: true });
  t.open({ page: 'todos', cardId: 'c1' });
  await flush(20);
  assert.ok(t.tabs.includes('todos'));
  assert.equal(t.hints().length, 0);
});

test('会话通知：会话在 → 切到会话并交付 sessionId；会话已关闭 → 提示已处理', async () => {
  const t = setup({ sessions: [{ id: 's1' }] });
  t.open({ page: 'session', sessionId: 's1' });
  await flush(20);
  assert.deepEqual(t.tabs, ['sessions']);
  assert.equal(t.hints().length, 0);

  const closed = setup({ sessions: [] });
  closed.open({ page: 'session', sessionId: 's9' });
  await flush(20);
  assert.equal(closed.hints().length, 1);
});

test('多条通知连续点击：提示逐条出现互不覆盖', async () => {
  const t = setup({ cards: [] });
  t.open({ page: 'todos', cardId: 'a' });
  t.open({ page: 'todos', cardId: 'b' });
  await flush(30);
  assert.equal(t.hints().length, 2);
});
