import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConsoleConfig } from '../src/config.mjs';

test('loads local hub paths and keeps the owner credential server-side', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-config-'));
  mkdirSync(path.join(root, 'app', 'bin'), { recursive: true });
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'private-owner-key' }));
  const config = loadConsoleConfig(root);
  assert.equal(config.hubUrl, 'http://127.0.0.1:3350');
  assert.equal(config.ownerKey, 'private-owner-key');
  assert.equal(config.rulesFile, path.join(root, 'rules.json'));
  assert.equal(config.cliPath, path.join(root, 'app', 'bin', 'agent-autoloop.ts'));
  assert.equal(config.root, root);
  rmSync(root, { recursive: true, force: true });
});

test('loads persisted project roots before environment roots and projectsRoot, preserving paths with spaces', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-config-'));
  const original = process.env.AUTOLOOP_PROJECT_ROOTS;
  const configFile = path.join(root, 'config.json');
  const persistedA = path.join(root, 'persisted project a');
  const persistedB = path.join(root, 'persisted project b');
  const envOnly = path.join(root, 'environment project');
  const projectsRoot = path.join(root, 'new projects');
  try {
    writeFileSync(configFile, JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'key', projectsRoot, projectRoots: [persistedA, persistedB] }));
    process.env.AUTOLOOP_PROJECT_ROOTS = `${persistedA}:${envOnly}`;
    assert.deepEqual(loadConsoleConfig(root).projectRoots, [persistedA, persistedB, envOnly, projectsRoot]);
  } finally {
    if (original === undefined) delete process.env.AUTOLOOP_PROJECT_ROOTS;
    else process.env.AUTOLOOP_PROJECT_ROOTS = original;
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects a missing root or incomplete config with a readable error', () => {
  assert.throws(() => loadConsoleConfig(''), /AGENT_AUTOLOOP_HOME/);
  const root = mkdtempSync(path.join(tmpdir(), 'console-config-'));
  writeFileSync(path.join(root, 'config.json'), '{}');
  assert.throws(() => loadConsoleConfig(root), /config.json/);
});

test('huaweiPush：config.json 未内嵌时回退运行目录 huawei-push.json（oauth 字段映射）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-config-'));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'k' }));
  writeFileSync(path.join(root, 'huawei-push.json'), JSON.stringify({ appId: '120051629', oauthClientId: 'oc-id', oauthClientSecret: 'oc-secret' }));
  const config = loadConsoleConfig(root);
  assert.equal(config.huaweiPush.clientId, 'oc-id');
  assert.equal(config.huaweiPush.clientSecret, 'oc-secret');
  assert.equal(config.huaweiPush.appId, '120051629');
});

test('huaweiPush：config.json 内嵌优先；huawei-push.json 缺失或损坏回退 null', () => {
  const embedded = mkdtempSync(path.join(tmpdir(), 'console-config-'));
  writeFileSync(path.join(embedded, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'k', huaweiPush: { clientId: 'a', clientSecret: 'b' } }));
  writeFileSync(path.join(embedded, 'huawei-push.json'), JSON.stringify({ oauthClientId: 'x', oauthClientSecret: 'y' }));
  assert.equal(loadConsoleConfig(embedded).huaweiPush.clientId, 'a');

  const missing = mkdtempSync(path.join(tmpdir(), 'console-config-'));
  writeFileSync(path.join(missing, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'k' }));
  assert.equal(loadConsoleConfig(missing).huaweiPush, null);

  const broken = mkdtempSync(path.join(tmpdir(), 'console-config-'));
  writeFileSync(path.join(broken, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'k' }));
  writeFileSync(path.join(broken, 'huawei-push.json'), 'not json');
  assert.equal(loadConsoleConfig(broken).huaweiPush, null);
});

test('worker.capacity 只用于把排队原因说准：正安全整数透出，缺失或非法给 null', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-config-'));
  const file = path.join(root, 'config.json');
  mkdirSync(path.join(root, 'app', 'bin'), { recursive: true });
  try {
    for (const [capacity, expected] of [[5, 5], [4, 4], [undefined, null], [0, null], [-1, null], [1.5, null], ['4', null]]) {
      writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'key', worker: capacity === undefined ? {} : { capacity } }));
      assert.equal(loadConsoleConfig(root).workerCapacity, expected, `capacity=${capacity}`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
