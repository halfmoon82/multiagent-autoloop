import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { close, listen } from './helpers.mjs';

test('test server cleanup closes idle keep-alive sockets promptly', async () => {
  const server = http.createServer((_req, res) => { res.write('o'); setTimeout(() => res.end('k'), 100); });
  server.keepAliveTimeout = 10_000;
  const origin = await listen(server);
  const response = await fetch(origin);
  const result = await Promise.race([
    close(server).then(() => 'closed'),
    new Promise(resolve => setTimeout(() => resolve('timed-out'), 500)),
  ]);
  await response.text();
  server.closeAllConnections();
  assert.equal(result, 'closed');
});
