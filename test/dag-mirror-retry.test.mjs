import test from 'node:test';
import assert from 'node:assert/strict';
import { isTransientFetchError } from '../src/dag-mirror.mjs';

// 2026-12-10 事故：直连 GitHub 抖动导致 dag.create 卡在镜像同步。
// 重试只应对网络类错误生效，确定性错误（仓库不存在/鉴权）必须立即失败。
test('网络类错误被判为可重试', () => {
  const transient = [
    'fatal: unable to access \'https://github.com/x/y.git/\': Could not resolve host: github.com',
    'fatal: unable to access \'https://github.com/x/y.git/\': Failed to connect to github.com port 443 after 75013 ms: Couldn\'t connect to server',
    'error: RPC failed; curl 56 Recv failure: Operation timed out',
    'fatal: the remote end hung up unexpectedly\nfatal: early EOF',
    'TLS handshake timeout',
  ];
  for (const msg of transient) assert.equal(isTransientFetchError(new Error(msg)), true, msg);
});

test('确定性错误不重试', () => {
  const permanent = [
    'remote: Repository not found.',
    'fatal: Authentication failed for \'https://github.com/x/y.git/\'',
    'fatal: couldn\'t find remote ref refs/heads/main',
  ];
  for (const msg of permanent) assert.equal(isTransientFetchError(new Error(msg)), false, msg);
});
