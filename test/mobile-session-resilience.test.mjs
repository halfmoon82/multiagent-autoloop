// App 会话列表韧性（2026-12-09 主人：App 会话连接不稳、列表消失，要能自动恢复不用回电脑端）。
// 根因：隧道抖动时活跃会话读取失败，reader 按契约把 sessions 置 null，页面整表重绘成错误空态——
// 上一分钟还在的列表「消失」；且失败后只能手动点重试。本文件守纯逻辑：
// 最近成功快照的本地缓存（冷启动先显示旧列表）+ 失败自动退避重试。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SESSIONS_CACHE_PREFIX, sessionsCacheKey, readSessionsCache, writeSessionsCache, clearSessionsCaches,
  createLoadRetry,
} from '../mobile/app/www/pages/sessions.mjs';

const memoryStorage = () => {
  const map = new Map();
  return {
    get length() { return map.size; },
    key: i => [...map.keys()][i] ?? null,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
    map,
  };
};

const snapshot = (ids = ['a', 'b']) => ({
  sessions: ids.map(id => ({ id, title: `会话${id}`, project: '/p' })),
  archives: [{ id: 'old-1', title: '归档' }],
  currentId: ids[0] || null,
});

test('会话缓存：成功快照可写入并按 origin 读回', () => {
  const storage = memoryStorage();
  const ok = writeSessionsCache(storage, 'https://a.example', snapshot(), () => new Date('2026-12-09T01:00:00Z'));
  assert.equal(ok, true);
  const cached = readSessionsCache(storage, 'https://a.example');
  assert.equal(cached.at, '2026-12-09T01:00:00.000Z');
  assert.deepEqual(cached.snapshot.sessions.map(item => item.id), ['a', 'b']);
  assert.equal(cached.snapshot.currentId, 'a');
  assert.equal(readSessionsCache(storage, 'https://b.example'), null, '不同控制台地址互不可见');
});

test('会话缓存：读取失败态（sessions=null）不写入，坏数据读回 null', () => {
  const storage = memoryStorage();
  assert.equal(writeSessionsCache(storage, 'https://a.example', { sessions: null, archives: [] }), false, '失败态不得覆盖最近成功缓存');
  assert.equal(writeSessionsCache(storage, 'https://a.example', null), false);
  storage.setItem(sessionsCacheKey('https://a.example'), '不是JSON');
  assert.equal(readSessionsCache(storage, 'https://a.example'), null);
  storage.setItem(sessionsCacheKey('https://a.example'), JSON.stringify({ snapshot: { sessions: 'x' } }));
  assert.equal(readSessionsCache(storage, 'https://a.example'), null, 'shape 不符按无缓存处理');
});

test('会话缓存：存储不可用（隐私模式/配额）写入返回 false 不抛错', () => {
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); }, removeItem() { throw new Error('denied'); }, length: 0, key() { return null; } };
  assert.equal(writeSessionsCache(throwing, 'https://a.example', snapshot()), false);
  assert.equal(readSessionsCache(throwing, 'https://a.example'), null);
  assert.doesNotThrow(() => clearSessionsCaches(throwing));
});

test('会话缓存：解除绑定时按前缀清空，不误删其他键', () => {
  const storage = memoryStorage();
  writeSessionsCache(storage, 'https://a.example', snapshot());
  writeSessionsCache(storage, 'https://b.example', snapshot());
  storage.setItem('autoloop:other', 'keep');
  clearSessionsCaches(storage);
  assert.equal(readSessionsCache(storage, 'https://a.example'), null);
  assert.equal(readSessionsCache(storage, 'https://b.example'), null);
  assert.equal(storage.getItem('autoloop:other'), 'keep');
  assert.ok(sessionsCacheKey('x').startsWith(SESSIONS_CACHE_PREFIX));
});

test('自动重试：失败后按 3s/6s/12s 退避、封顶 30s，成功后复位', () => {
  const scheduled = [];
  let seq = 0;
  const timers = new Map();
  const retry = createLoadRetry({
    setTimeoutFn: (fn, ms) => { const id = ++seq; timers.set(id, fn); scheduled.push(ms); return id; },
    clearTimeoutFn: id => { timers.delete(id); },
  });
  const fire = () => { const [id, fn] = [...timers.entries()][0]; timers.delete(id); fn(); };
  assert.equal(retry.failure(() => {}), 3000);
  assert.equal(retry.failure(() => {}), null, '已有待发的重试不重复排期');
  fire();
  assert.equal(retry.failure(() => {}), 6000);
  fire();
  assert.equal(retry.failure(() => {}), 12000);
  fire();
  assert.equal(retry.failure(() => {}), 24000);
  fire();
  assert.equal(retry.failure(() => {}), 30000, '退避封顶 30s');
  fire();
  retry.success();
  assert.equal(retry.attempts(), 0);
  assert.equal(retry.pending(), false);
  assert.equal(retry.failure(() => {}), 3000, '成功后重新从 3s 起步');
  retry.cancel();
  assert.equal(retry.pending(), false);
  assert.deepEqual(scheduled, [3000, 6000, 12000, 24000, 30000, 3000]);
});

test('自动重试：cancel 后不再触发回调', () => {
  const timers = new Map();
  let seq = 0;
  let fired = 0;
  const retry = createLoadRetry({
    setTimeoutFn: (fn) => { const id = ++seq; timers.set(id, fn); return id; },
    clearTimeoutFn: id => { timers.delete(id); },
  });
  retry.failure(() => { fired += 1; });
  retry.cancel();
  timers.forEach(fn => fn());
  assert.equal(fired, 0);
});

test('横幅时间用本地时区格式化（审阅 P1-1：UTC 截串差 8 小时）', async () => {
  const { formatCacheTime } = await import('../mobile/app/www/pages/sessions.mjs');
  // POSIX 下运行时切 TZ 生效：东八区里 UTC 2026-12-09T00:30 必须显示 08:30；截 ISO 串的实现会得到 00:30。
  const prev = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  try {
    assert.equal(formatCacheTime('2026-12-09T00:30:00.000Z'), '08:30');
  } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
});

test('横幅时间：无效日期返回空串，由调用方退回「显示上次的列表」', async () => {
  const { formatCacheTime } = await import('../mobile/app/www/pages/sessions.mjs');
  assert.equal(formatCacheTime('不是日期'), '');
  assert.equal(formatCacheTime(''), '');
  assert.equal(formatCacheTime(undefined), '');
});
