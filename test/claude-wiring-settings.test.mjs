import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClaudeNativeMeta } from '../src/scheduling-session.mjs';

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
