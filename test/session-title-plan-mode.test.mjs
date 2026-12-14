// 会话标题摘要的 Claude 参数：必须无工具、无 plan 模式（plan 模式会让模型回计划而不是标题）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { titleCommandArgs } from '../src/session-title.mjs';

test('标题摘要调用不带 --permission-mode plan，且工具被禁用', () => {
  const args = titleCommandArgs('claude-haiku-5-5');
  assert.ok(args.includes('--print'));
  assert.ok(args.includes('--tools'));
  assert.equal(args[args.indexOf('--tools') + 1], '', '必须显式禁用全部工具');
  assert.equal(args.includes('--permission-mode'), false, 'plan 模式会让模型回答计划而不是标题');
  assert.ok(args.includes('--system-prompt'));
  assert.equal(args[args.indexOf('--model') + 1], 'claude-haiku-5-5');
  const prompt = args[args.indexOf('--system-prompt') + 1];
  assert.match(prompt, /不提问/, '必须明确禁止提问，否则会被全局协作规范带成计划回复');
  assert.match(prompt, /只输出这一行标题/);
});
