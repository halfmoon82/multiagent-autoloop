// 中台慢请求计时：只写一行日志，证据用于排查卡顿；不额外请求中台。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { hubRequest } from '../src/hub.mjs';

test('超过阈值记一行慢请求日志，路径不带查询串', async t => {
  const server = http.createServer((req, res) => {
    req.resume();
    setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }, 60);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = { hubUrl: `http://127.0.0.1:${server.address().port}`, ownerKey: 'o', sourceKey: 's' };
  const lines = [];
  const original = console.warn;
  console.warn = line => lines.push(String(line));
  process.env.HUB_SLOW_LOG_MS = '20';
  try { await hubRequest(config, '/v1/state?before=9'); } finally { console.warn = original; delete process.env.HUB_SLOW_LOG_MS; }
  const hubLines = lines.filter(line => line.startsWith('[hub] 慢请求'));
  assert.equal(hubLines.length, 1);
  assert.match(hubLines[0], /GET \/v1\/state \d+ms/);
  assert.ok(!hubLines[0].includes('before=9'), '查询串不进日志');
});

test('正常请求不打扰日志', async t => {
  const server = http.createServer((req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = { hubUrl: `http://127.0.0.1:${server.address().port}`, ownerKey: 'o', sourceKey: 's' };
  const lines = [];
  const original = console.warn;
  console.warn = line => lines.push(String(line));
  try { await hubRequest(config, '/v1/state'); } finally { console.warn = original; }
  assert.equal(lines.filter(line => line.startsWith('[hub] 慢请求')).length, 0);
});
