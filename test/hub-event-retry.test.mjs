// 派发超时不再直接判「投递结果不明」：中台以 (source,key) 幂等去重，
// 超时后重发同一事件是安全核查——命中重复说明第一次已入库，按已投递处理。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { postSchedulingEvent } from '../src/hub.mjs';

const EVENT = { id: 'console:s-1:turn:1', subject: 'scheduling:s-1', type: 'scheduling.message', summary: 'hi', detail: '{}' };

async function fakeHub(handler) {
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); handler(req, res, hits.length); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = { hubUrl: `http://127.0.0.1:${server.address().port}`, ownerKey: 'owner-k', sourceKey: 'source-k' };
  return { config, hits, close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }) };
}

test('首次超时、重发命中幂等去重：返回既有事件，按已投递处理', async t => {
  const hub = await fakeHub((req, res, nth) => {
    req.resume();
    if (nth === 1) return; // 第一次不回应，模拟中台忙到超时
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ event: 7, duplicate: true, routed: ['调度会话执行'], paused: [] }));
  });
  t.after(hub.close);
  const result = await postSchedulingEvent(hub.config, EVENT, { timeout: 80 });
  assert.equal(result.event, 7);
  assert.equal(result.duplicate, true);
  assert.deepEqual(result.routed, ['调度会话执行']);
  assert.equal(hub.hits.length, 2, '超时后只补发一次');
});

test('确定性拒绝（4xx）不补发，避免给中台加无谓请求', async t => {
  const hub = await fakeHub((req, res) => {
    req.resume();
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end('{"error":"事件格式不对"}');
  });
  t.after(hub.close);
  await assert.rejects(() => postSchedulingEvent(hub.config, EVENT, { timeout: 500 }), /事件格式不对/);
  assert.equal(hub.hits.length, 1);
});

test('两次都没应答：如实抛错，不伪造已投递', async t => {
  const hub = await fakeHub(() => {});
  t.after(hub.close);
  await assert.rejects(() => postSchedulingEvent(hub.config, EVENT, { timeout: 80 }), /连不上 Autoloop 中台/);
  assert.equal(hub.hits.length, 2);
});
