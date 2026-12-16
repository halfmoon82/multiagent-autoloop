import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classifyHttp, makeEdgeLookup, decide, runOnce, probeEdge } from '../scripts/cloudflared-watchdog.mjs';

const T0 = Date.parse('2026-12-16T07:00:00Z');
const MIN = 60 * 1000;
const restarts = r => r.actions.filter(a => a.type === 'restart');

test('classifyHttp: 仅 1033 判隧道故障；源站 502/401/404 均判隧道在线', () => {
  assert.equal(classifyHttp(530, { 'cf-ray': 'abc' }, '<title>error code: 1033</title>').kind, 'tunnel-down');
  assert.equal(classifyHttp(502, { 'cf-ray': 'abc', server: 'cloudflare' }, 'Bad gateway').kind, 'healthy');
  assert.equal(classifyHttp(401, { server: 'cloudflare' }, '').kind, 'healthy');
  assert.equal(classifyHttp(404, {}, '').kind, 'healthy');
});

test('makeEdgeLookup: 强制解析到 DoH 边缘 IP，绕过本机 hosts/反代截获', () => {
  const lookup = makeEdgeLookup('172.67.153.119');
  lookup('auto.socialmore.net', { all: true }, (err, addrs) => {
    assert.equal(err, null);
    assert.deepEqual(addrs, [{ address: '172.67.153.119', family: 4 }]);
  });
});

test('probeEdge: 读到 4 KB 即断开，不下载大响应体', async () => {
  let destroyed = false;
  const res = new EventEmitter();
  res.statusCode = 200; res.headers = { 'cf-ray': 'x' };
  res.destroy = () => { destroyed = true; };
  res.resume = () => {};
  const req = new EventEmitter();
  req.destroy = () => {};
  req.end = () => {};
  const out = await probeEdge({ host: 'example.com', edgeIp: '1.2.3.4', requestImpl: (_opts, cb) => { queueMicrotask(() => { cb(res); res.emit('data', Buffer.alloc(4096, 'a')); res.emit('data', Buffer.alloc(65536, 'b')); }); return req; } });
  assert.equal(out.kind, 'healthy');
  assert.equal(destroyed, true);
});

test('decide: 连续 2 轮失败才重启，健康后重置计数', () => {
  const r1 = decide(null, { t1: { kind: 'tunnel-down', reason: '1033' } }, T0);
  assert.equal(restarts(r1).length, 0);
  const r2 = decide(r1.state, { t1: { kind: 'tunnel-down', reason: '1033' } }, T0 + 3 * MIN);
  assert.equal(restarts(r2).length, 1);
  const r3 = decide(r2.state, { t1: { kind: 'healthy', reason: 'HTTP 200' } }, T0 + 6 * MIN);
  assert.equal(r3.state.tunnels.t1.fails, 0);
  assert.equal(r3.state.tunnels.t1.restartCount, 0);
});

test('decide: 全网网络错误不触发任何重启', () => {
  const results = { a: { kind: 'network-error', reason: 'timeout' }, b: { kind: 'network-error', reason: 'timeout' } };
  const r1 = decide(null, results, T0);
  const r2 = decide(r1.state, results, T0 + 3 * MIN);
  assert.equal(restarts(r2).length, 0);
  assert.equal(r2.state.tunnels.a.phase, 'wan-down');
});

test('decide: 递增退避（15m→30m）与 3 次后熔断 6 小时，全局每小时最多 3 次', () => {
  let st = null;
  st = decide(st, { a: { kind: 'tunnel-down' } }, T0).state;
  let r = decide(st, { a: { kind: 'tunnel-down' } }, T0 + 3 * MIN); // 第 1 次重启 @ +3m，冷却 15m
  assert.equal(restarts(r).length, 1);
  st = r.state;
  r = decide(st, { a: { kind: 'tunnel-down' } }, T0 + 17 * MIN); // 距 +3m 仅 14m，仍在冷却
  assert.equal(restarts(r).length, 0);
  st = r.state;
  r = decide(st, { a: { kind: 'tunnel-down' } }, T0 + 19 * MIN); // 距 +3m 满 16m -> 第 2 次重启，冷却 30m
  assert.equal(restarts(r).length, 1);
  st = r.state;
  for (let i = 0; i < 9; i++) st = decide(st, { a: { kind: 'tunnel-down' } }, T0 + (22 + i * 3) * MIN).state; // 到 +46m，距 +19m 满 27m 仍冷却
  assert.equal(st.tunnels.a.phase, 'cooldown');
  r = decide(st, { a: { kind: 'tunnel-down' } }, T0 + 50 * MIN); // 距 +19m 满 31m -> 第 3 次重启并熔断 6h
  assert.equal(restarts(r).length, 1);
  assert.equal(r.state.tunnels.a.circuitUntil, T0 + 50 * MIN + 6 * 60 * MIN);
  r = decide(r.state, { a: { kind: 'tunnel-down' } }, T0 + 70 * MIN);
  assert.equal(restarts(r).length, 0);
});

test('runOnce: 进程消失仅触发 1 次受限重启，状态文件小巧且日志不刷屏', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-watchdog-'));
  try {
    const restarted = [];
    const config = { tunnels: [{ id: 'demo', label: 'com.example.demo', configPath: '/fake/demo.yml', probeHost: 'demo.example.com' }] };
    const deps = {
      isRunning: async () => false,
      restart: async label => { restarted.push(label); return { ok: true }; },
    };
    for (let i = 0; i < 5; i++) {
      await runOnce({ config, stateFile: path.join(dir, 'state.json'), logFile: path.join(dir, 'watchdog.log'), now: T0 + i * 3 * MIN, deps });
    }
    assert.deepEqual(restarted, ['com.example.demo']);
    assert.ok(statSync(path.join(dir, 'state.json')).size < 4096);
    const lines = readFileSync(path.join(dir, 'watchdog.log'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('decide: 单隧道连续网络超时（跨境站点段劣化）不重启隧道，仅边缘明确 1033 才重启', () => {
  let st = null;
  for (let i = 0; i < 5; i++) {
    const r = decide(st, { a: { kind: 'network-error', reason: 'timeout' }, b: { kind: 'healthy', status: 200 } }, T0 + i * 3 * MIN);
    assert.equal(restarts(r).length, 0);
    st = r.state;
  }
  assert.equal(st.tunnels.a.phase, 'unreachable');
});

test('CLI 入口：脚本路径含中文和空格时仍会执行（--once 写出 state.json）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wd-调度 空格-'));
  try {
    const src = fileURLToPath(new URL('../scripts/', import.meta.url));
    const dir = path.join(root, '看门狗');
    mkdirSync(dir, { recursive: true });
    execFileSync('cp', ['-R', src + '.', dir]);
    const cfg = path.join(root, 'c.json');
    writeFileSync(cfg, JSON.stringify({ tunnels: [] }));
    execFileSync(process.execPath, [path.join(dir, 'cloudflared-watchdog.mjs'), '--once', '--config', cfg], { stdio: 'pipe', timeout: 20000 });
    assert.ok(existsSync(path.join(root, 'state.json')), 'state.json 应被写出');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
