import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { close, listen } from './helpers.mjs';

test('test server cleanup closes idle keep-alive sockets promptly', async () => {
  const server = http.createServer((_req, res) => { res.write('o'); setTimeout(() => res.end('k'), 100); });
  server.keepAliveTimeout = 10_000;
  const origin = await listen(server);
  let timer;
  try {
    const response = await fetch(origin);
    const result = await Promise.race([
      close(server).then(() => 'closed'),
      new Promise(resolve => { timer = setTimeout(() => resolve('timed-out'), 500); }),
    ]);
    const body = await response.text();
    assert.equal(body, 'ok');
    assert.equal(result, 'closed');
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
  }
});