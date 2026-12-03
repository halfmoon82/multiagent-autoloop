// 回归（2026-12-03 主人真机）：运行状态小字行在长对话里不得被 flex 压扁。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../mobile/app/www/pages/sessions.css', import.meta.url), 'utf8');

test('.sessions-run-status 声明 flex:none（带 overflow:hidden 的 flex 子项否则会被压到 0 高）', () => {
  const rule = /\.sessions-run-status\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, '找到样式规则');
  assert.match(rule[1], /flex:\s*none/);
  assert.match(rule[1], /overflow:\s*hidden/);
});
