import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureBillingSnapshot, readBillingSnapshot } from '../src/billing-snapshot.mjs';

test('执行快照固定当时的配置，不因后续更改而重算，也不接受工作区外的路径', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'billing-snapshot-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = path.join(root, 'worker', 'runs', '42-1');
  mkdirSync(run, { recursive: true });
  const contextFile = path.join(run, 'context.json');
  writeFileSync(contextFile, '{}');
  const settings = path.join(root, 'platform-models.json');
  writeFileSync(settings, JSON.stringify({ billingByPlatform: { codex: 'pay-as-you-go' } }));
  assert.deepEqual(captureBillingSnapshot({ root, contextFile, platform: 'codex' }), { platform: 'codex', mode: 'pay-as-you-go' });
  writeFileSync(settings, JSON.stringify({ billingByPlatform: { codex: 'subscription' } }));
  assert.deepEqual(captureBillingSnapshot({ root, contextFile, platform: 'codex' }), { platform: 'codex', mode: 'pay-as-you-go' });
  assert.equal(readBillingSnapshot(run).mode, 'pay-as-you-go');
  assert.equal(captureBillingSnapshot({ root, contextFile, platform: 'other' }), null);
  assert.equal(readBillingSnapshot(run), null);
  assert.throws(() => captureBillingSnapshot({ root, contextFile: path.join(root, 'context.json'), platform: 'codex' }));
});

test('未配置平台时快照记录未知，损坏快照不伪装成套餐或零费用', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'billing-unknown-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = path.join(root, 'worker', 'runs', '43-1');
  mkdirSync(run, { recursive: true });
  const contextFile = path.join(run, 'context.json');
  writeFileSync(contextFile, '{}');
  assert.equal(captureBillingSnapshot({ root, contextFile, platform: 'other' }).mode, 'unknown');
  writeFileSync(path.join(run, 'billing-snapshot.json'), '{');
  assert.equal(readBillingSnapshot(run), null);
});
