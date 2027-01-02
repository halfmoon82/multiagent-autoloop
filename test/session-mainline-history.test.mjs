import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeMissionHistory } from '../src/session-mainline-history.mjs';

test('semantic mainline consumes all conversation chunks and carries corrections forward without inferring permissions', async () => {
  const inputs = [];
  const messages = [
    { role: 'user', text: '要修复支付导出。' },
    { role: 'agent', text: '先调查。'.repeat(1000) },
    { role: 'user', text: '更正：不做支付，改修库存导出。' },
  ];
  const result = await summarizeMissionHistory(messages, { summarize: async input => {
    inputs.push(input);
    return input.includes('更正') ? '修复库存导出' : '修复支付导出';
  }, chunkSize: 1000 });
  assert.ok(inputs.length > 1);
  assert.match(inputs[0], /要修复支付导出/);
  assert.match(inputs.at(-1), /更正：不做支付/);
  assert.equal(result.goal, '修复库存导出');
  assert.equal(Object.hasOwn(result, 'authorizedScope'), false);
});

test('unavailable summarizer and invalid result do not invent a mainline', async () => {
  assert.equal(await summarizeMissionHistory([{ role: 'user', text: '任务' }], { summarize: async () => null }), null);
  assert.equal(await summarizeMissionHistory([{ role: 'user', text: '任务' }], { summarize: async () => ' ' }), null);
});

test('取消后返回的最后一段结果不会被采纳', async () => {
  const controller = new AbortController();
  await assert.rejects(summarizeMissionHistory([{ role: 'user', text: '任务' }], {
    signal: controller.signal,
    summarize: async () => { controller.abort(); return '过期结果'; },
  }), { name: 'AbortError' });
});

test('model input and output remove obvious credentials', async () => {
  let sent = '';
  const result = await summarizeMissionHistory([{ role: 'user', text: '修复登录 password=fixture-secret\n-----BEGIN PRIVATE KEY-----\nprivate-data\n-----END PRIVATE KEY-----' }], {
    summarize: async input => { sent = input; return '修复登录 token=fixture-secret'; },
  });
  assert.doesNotMatch(sent, /fixture-secret|private-data/);
  assert.doesNotMatch(result.goal, /fixture-secret/);
});
