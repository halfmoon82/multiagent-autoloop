// app-session-refresh-fix 节点回归：
// 1) 回前台刷新：visibilitychange / resume / pageshow 统一触发；在途闸挂死后可被接管，旧拍迟到收尾不放开新拍的闸；
// 2) 单请求短超时：挂起的 fetch（不响应 abort）也必须在 ≤ 超时内落定为网络失败；
// 3) 启动计时线：各阶段耗时有记录、地址脱敏、不含凭证；
// 4) 源码接线（静态口径）：会话页回前台强制拉取、定时器唯一、首屏三路并行；app 壳登记各启动阶段。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REQUEST_TIMEOUT_MS, fetchWithTimeout, redactAddress, createStartupTimeline, createInflightGate,
  attachForegroundResume, createMobileClient, createTokenStore,
} from '../mobile/app/www/shell.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(REPO, rel), 'utf8');

function fakeTarget() {
  const handlers = new Map();
  return {
    visibilityState: 'visible', hidden: false,
    addEventListener(type, fn) { handlers.set(type, [...(handlers.get(type) || []), fn]); },
    removeEventListener(type, fn) { handlers.set(type, (handlers.get(type) || []).filter(item => item !== fn)); },
    fire(type) { for (const fn of handlers.get(type) || []) fn(); },
    count(type) { return (handlers.get(type) || []).length; },
  };
}

test('回前台：visibilitychange 可见 / resume / pageshow 都触发；隐藏态不触发；可解绑', () => {
  const doc = fakeTarget(); const win = fakeTarget();
  let n = 0;
  const off = attachForegroundResume({ win, doc, onForeground: () => { n += 1; } });
  doc.hidden = true; doc.visibilityState = 'hidden'; doc.fire('visibilitychange');
  assert.equal(n, 0, '切到后台不触发');
  doc.hidden = false; doc.visibilityState = 'visible'; doc.fire('visibilitychange');
  win.fire('resume'); doc.fire('resume'); win.fire('pageshow');
  assert.equal(n, 4);
  off();
  doc.fire('visibilitychange'); win.fire('resume'); win.fire('pageshow');
  assert.equal(n, 4, '解绑后不再触发');
  assert.equal(doc.count('visibilitychange') + win.count('resume') + win.count('pageshow'), 0);
});

test('在途闸：占用期间拒绝新拍；挂死超时后可接管；force 直接接管；旧拍迟到收尾不放开新拍的闸', () => {
  let t = 1000;
  const gate = createInflightGate({ staleMs: 5000, now: () => t });
  const a = gate.begin();
  assert.ok(a);
  assert.equal(gate.begin(), null, '上一拍未回，不发下一拍');
  t += 6000;
  const b = gate.begin();
  assert.ok(b, '挂死超过 staleMs 后允许接管');
  gate.end(a); // 旧拍迟到收尾
  assert.equal(gate.busy(), true, '旧拍收尾不得放开新拍的闸');
  assert.equal(gate.begin(), null);
  const c = gate.begin({ force: true });
  assert.ok(c, '回前台 force 直接接管');
  gate.end(c);
  assert.equal(gate.busy(), false);
});

test('单请求超时：挂起且不响应 abort 的 fetch 也在超时内落定为失败，signal 被中止', async () => {
  let seenSignal = null;
  const hang = (_url, init) => { seenSignal = init.signal; return new Promise(() => {}); };
  const started = Date.now();
  await assert.rejects(fetchWithTimeout(hang, 60)('https://x.test/'), /timeout/);
  assert.ok(Date.now() - started < 1000);
  assert.equal(seenSignal.aborted, true);
  assert.equal(REQUEST_TIMEOUT_MS <= 8000, true, '默认超时 ≤ 8s');
  const ok = await fetchWithTimeout(async () => ({ ok: true }), 60)('https://x.test/');
  assert.equal(ok.ok, true);
});

test('客户端：请求挂起超时后按网络失败处理并通知重连；计时线记录脱敏地址且不含凭证', async () => {
  const timeline = createStartupTimeline();
  let transport = 0;
  const tokenStore = createTokenStore(); await tokenStore.set('secret-device-token');
  const hang = () => new Promise(() => {});
  const slow = createMobileClient({ base: 'https://192.168.31.7:50761', tokenStore, fetchImpl: hang, timeoutMs: 50, timeline, onTransportError: () => { transport += 1; } });
  await assert.rejects(slow.api('state'), error => error.code === 'NETWORK');
  assert.equal(transport, 1);
  const fine = createMobileClient({ base: 'https://console.example.com', tokenStore, timeline,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ runs: [] }) }) });
  await fine.api('state');
  const entries = timeline.entries().filter(item => item.stage === 'request');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].ok, false);
  assert.equal(entries[0].addr, '192.168.*.*');
  assert.equal(entries[1].ok, true);
  assert.equal(entries[1].addr, '*.example.com');
  assert.ok(entries.every(item => typeof item.ms === 'number'));
  assert.ok(!JSON.stringify(timeline.entries()).includes('secret-device-token'), '计时线不含凭证');
  assert.ok(!JSON.stringify(timeline.entries()).includes('50761'), '计时线不含端口/路径');
});

test('地址脱敏：IPv4 保留前两段、域名保留末两段、非法/IPv6 不泄露', () => {
  assert.equal(redactAddress('https://10.1.2.3:8443/mobile/api/state?x=1'), '10.1.*.*');
  assert.equal(redactAddress('https://a.b.tunnel.example.com/x'), '*.example.com');
  assert.equal(redactAddress('https://[::1]:1/'), 'ipv6');
  assert.equal(redactAddress('not a url'), 'addr');
});

test('启动计时线：mark/span 记录阶段、耗时与成败，条数有上限，sink 异常不影响启动', async () => {
  let t = 0; const seen = [];
  const tl = createStartupTimeline({ now: () => t, sink: e => { seen.push(e.stage); throw new Error('sink boom'); }, limit: 3 });
  t = 10; tl.mark('boot');
  await tl.span('storage-load', async () => { t = 40; });
  await assert.rejects(tl.span('connect-probe', async () => { t = 100; throw new Error('x'); }));
  t = 120; tl.mark('first-render');
  const list = tl.entries();
  assert.equal(list.length, 3, '超过上限丢最旧');
  assert.deepEqual(list.map(e => e.stage), ['storage-load', 'connect-probe', 'first-render']);
  assert.equal(list[0].ms, 30); assert.equal(list[0].ok, true);
  assert.equal(list[1].ok, false);
  assert.equal(list[2].at, 120);
  assert.deepEqual(seen, ['boot', 'storage-load', 'connect-probe', 'first-render']);
});

test('源码接线：会话页回前台强制拉取且定时器唯一、首屏并行、读取带超时', () => {
  const src = read('mobile/app/www/pages/sessions.mjs');
  assert.match(src, /attachForegroundResume\(\{[\s\S]*?startDetailPolling\(\);\s*void refreshDetail\(\{ force: true \}\)/);
  assert.match(src, /function startDetailPolling\(\) \{\s*stopDetailPolling\(\);/, '重排前先停旧定时器');
  assert.match(src, /Promise\.all\(\[\s*ctx\.client\.api\('projects'\)[\s\S]*?ctx\.client\.api\('state'\)[\s\S]*?reader\.load\(/);
  assert.match(src, /fetchImpl: fetchWithTimeout\(null\)/);
  assert.doesNotMatch(src, /let refreshing = false/, '裸布尔闸已换成可接管的在途闸');
});

test('源码接线：app 壳登记启动各阶段并暴露读取口', () => {
  const src = read('mobile/app/www/app.mjs');
  for (const stage of ['boot', 'unlock-verify', 'storage-load', 'token-read', 'connect-probe', 'first-render']) {
    assert.ok(src.includes(`'${stage}'`), `缺少阶段 ${stage}`);
  }
  assert.match(src, /window\.__autoloopStartup = /);
  assert.match(src, /createMobileClient\(\{[^}]*timeline: startup/);
});
