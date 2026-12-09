import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readSessionCloseoutSetting, saveSessionCloseoutSetting } from '../src/config.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { loadConsoleConfig } from '../src/config.mjs';
import { listen, close } from './helpers.mjs';

const script = fileURLToPath(new URL('../scripts/session-closeout-scan.mjs', import.meta.url));
const root = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'closeout-setting-'));
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:9', owner: 'test', keep: 42 }));
  return dir;
};

test('设置缺省开启，关闭持久化且只修改指定字段，非法输入不写入', async () => {
  const dir = root();
  assert.equal(readSessionCloseoutSetting(dir), true);
  await saveSessionCloseoutSetting({ root: dir }, false);
  assert.equal(readSessionCloseoutSetting(dir), false);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'config.json'))).keep, 42);
  await assert.rejects(saveSessionCloseoutSetting({ root: dir }, 'false'));
  assert.equal(readSessionCloseoutSetting(dir), false);
  await saveSessionCloseoutSetting({ root: dir }, true);
  assert.equal(readSessionCloseoutSetting(dir), true);
});

test('关闭后 CLI 在连接控制台或 Hub 前退出', async () => {
  const dir = root();
  await saveSessionCloseoutSetting({ root: dir }, false);
  const out = await promisify(execFile)(process.execPath, [script, '--console', 'http://127.0.0.1:9', '--json'], { env: { ...process.env, AGENT_AUTOLOOP_HOME: dir } });
  assert.equal(JSON.parse(out.stdout).disabled, true);
  assert.doesNotMatch(out.stderr, /连不上控制台/);
});

test('损坏的设置不能被误显示为关闭', () => {
  const dir = root();
  writeFileSync(path.join(dir, 'config.json'), '{');
  assert.throws(() => readSessionCloseoutSetting(dir));
});

test('网页设置接口校验请求并持久化状态', async () => {
  const dir = root();
  const server = createConsoleServer(loadConsoleConfig(dir));
  const url = await listen(server);
  try {
    assert.equal((await (await fetch(`${url}/api/session-closeout-setting`)).json()).enabled, true);
    const headers = { 'content-type': 'application/json', 'x-console-request': '1', origin: url };
    assert.equal((await fetch(`${url}/api/session-closeout-setting`, { method: 'PUT', headers, body: JSON.stringify({ enabled: 'false' }) })).status, 400);
    assert.equal((await fetch(`${url}/api/session-closeout-setting`, { method: 'PUT', headers, body: JSON.stringify({ enabled: false }) })).status, 200);
    assert.equal((await (await fetch(`${url}/api/session-closeout-setting`)).json()).enabled, false);
  } finally { await close(server); }
});
