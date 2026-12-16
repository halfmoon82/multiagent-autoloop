import test from 'node:test';
import assert from 'node:assert/strict';
import { createConsoleServer, SERVER_KEEP_ALIVE_TIMEOUT_MS, SERVER_HEADERS_TIMEOUT_MS } from '../src/server.mjs';

test('控制台 HTTP 服务保活配置平衡：keepAliveTimeout 75s 且 headersTimeout 大于它', async t => {
  assert.equal(SERVER_KEEP_ALIVE_TIMEOUT_MS, 75_000);
  assert.ok(SERVER_HEADERS_TIMEOUT_MS > SERVER_KEEP_ALIVE_TIMEOUT_MS);
  const server = createConsoleServer({ host: '127.0.0.1', port: 0, projectRoots: [] }, false);
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  assert.equal(server.keepAliveTimeout, SERVER_KEEP_ALIVE_TIMEOUT_MS);
  assert.equal(server.headersTimeout, SERVER_HEADERS_TIMEOUT_MS);
});
