// 中台健康巡检：只读文件体量与 /healthz 内存应答，绝不读 /v1/state 或写中台——
// 巡检本身不能成为新的负担（2026-12-17 主人要求）。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { evaluateHubHealth, patrol } from '../scripts/hub-health-patrol.mjs';

const GB = 1024 * 1024 * 1024;

test('健康判定：体量与应答决定等级', () => {
  assert.equal(evaluateHubHealth({ healthzOk: true, healthzMs: 40, dbBytes: 757 * 1024 * 1024, walBytes: 57 * 1024 * 1024 }).level, 'normal');
  assert.equal(evaluateHubHealth({ healthzOk: true, healthzMs: 40, walBytes: 300 * 1024 * 1024 }).level, 'warn');
  assert.equal(evaluateHubHealth({ healthzOk: true, healthzMs: 40, dbBytes: 1.6 * GB }).level, 'warn');
  assert.equal(evaluateHubHealth({ healthzOk: false, healthzMs: 2001 }).level, 'critical');
  assert.equal(evaluateHubHealth({ healthzOk: true, healthzMs: 40, dbBytes: 2.1 * GB }).level, 'critical');
  assert.equal(evaluateHubHealth({ healthzOk: true, healthzMs: 40, walBytes: 600 * 1024 * 1024 }).level, 'critical');
});

test('巡检只打 /healthz，不碰 /v1/state，等级变化落一行日志', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'hub-health-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'logs'), { recursive: true });
  writeFileSync(path.join(root, 'hub.db'), 'x');
  writeFileSync(path.join(root, 'hub.db-wal'), 'y');
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const healthzUrl = `http://127.0.0.1:${server.address().port}/healthz`;

  const first = await patrol({ root, healthzUrl });
  assert.equal(first.level, 'normal');
  assert.deepEqual(hits, ['/healthz'], '只访问健康检查，不读状态接口');
  const state = JSON.parse(readFileSync(path.join(root, 'hub-health.json'), 'utf8'));
  assert.equal(state.level, 'normal');

  const second = await patrol({ root, healthzUrl });
  assert.equal(second.previousLevel, 'normal');
  const log = readFileSync(path.join(root, 'logs', 'hub-health.log'), 'utf8').trim().split('\n');
  assert.equal(log.length, 1, '等级没变不重复记日志');
  assert.ok(existsSync(path.join(root, 'hub-health.json')));
});

test('中台不应答时判 critical 并留原因', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'hub-health-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const record = await patrol({ root, healthzUrl: 'http://127.0.0.1:1/healthz' });
  assert.equal(record.level, 'critical');
  assert.match(record.reasons.join('；'), /没有应答/);
});
