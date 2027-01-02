import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildClaudeNativeMeta, readClaudeSettingsEnv } from '../src/scheduling-session.mjs';

test('Claude 会话 wired 时把代理 ANTHROPIC_BASE_URL 放进 --settings 层（压过 ~/.claude/settings.json 的 env）', () => {
  const meta = buildClaudeNativeMeta({ use: 'claude', wired: true, baseUrl: 'http://127.0.0.1:44462/bili/https://api.anthropic.com' });
  assert.deepEqual(meta._meta.claudeCode.options.settings.env, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:44462/bili/https://api.anthropic.com' });
  assert.deepEqual(meta._meta.claudeCode.emitRawSDKMessages, [{ type: 'assistant' }]);
});

test('未 wired 的 Claude 会话不注入 settings（保持原样直连）；非 claude 返回空对象', () => {
  const meta = buildClaudeNativeMeta({ use: 'claude', wired: false, baseUrl: 'http://x' });
  assert.equal(meta._meta.claudeCode.options, undefined);
  assert.deepEqual(buildClaudeNativeMeta({ use: 'codex', wired: true, baseUrl: 'x' }), {});
});

test('readClaudeSettingsEnv 读 ~/.claude/settings.json 的 env（含用户中转 ANTHROPIC_BASE_URL）；缺失/坏文件返回空对象', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'claude-settings-'));
  try {
    assert.deepEqual(readClaudeSettingsEnv(home), {});
    mkdirSync(path.join(home, '.claude'), { recursive: true });
    writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: ' https://relay.example.com ' } }));
    assert.equal(readClaudeSettingsEnv(home).ANTHROPIC_BASE_URL.trim(), 'https://relay.example.com');
    writeFileSync(path.join(home, '.claude', 'settings.json'), '{bad json');
    assert.deepEqual(readClaudeSettingsEnv(home), {});
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('buildClaudeNativeMeta 的 baseUrl 先 trim 再用', () => {
  const meta = buildClaudeNativeMeta({ use: 'claude', wired: true, baseUrl: '  http://127.0.0.1:1/bili/https://relay.example.com  ' });
  assert.equal(meta._meta.claudeCode.options.settings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1/bili/https://relay.example.com');
});
