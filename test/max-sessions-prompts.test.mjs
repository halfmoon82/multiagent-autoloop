// max-sessions-prompts 节点：最大会话数的保存/越界/失败提示，网页与移动端逐字一致，范围取自配置。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMIT_PROMPTS as webPrompts } from '../public/session-limit.mjs';
import { LIMIT_PROMPTS as mobilePrompts } from '../mobile/app/www/pages/admin.mjs';
import { DEFAULT_MAX_SESSIONS, MIN_SESSIONS, MAX_SESSIONS_UPPER_BOUND } from '../src/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');
const limit = { default: DEFAULT_MAX_SESSIONS, min: MIN_SESSIONS, max: MAX_SESSIONS_UPPER_BOUND };

test('两端文案逐字一致：保存成功 / 超范围 / 连接失败', () => {
  assert.equal(webPrompts.saved(8), '已保存，立即生效（8）');
  assert.equal(webPrompts.outOfRange(limit), '超出范围，允许 1–12，未保存');
  assert.equal(webPrompts.unreachable, '无法连接控制台，未保存，输入值已保留');
  assert.equal(webPrompts.retry, '重试');
  assert.equal(webPrompts.defaults(limit), '默认 6 个 · 允许 1–12');
  assert.deepEqual(Object.keys(mobilePrompts).sort(), Object.keys(webPrompts).sort());
  assert.equal(mobilePrompts.saved(3), webPrompts.saved(3));
  assert.equal(mobilePrompts.outOfRange(limit), webPrompts.outOfRange(limit));
  assert.equal(mobilePrompts.unreachable, webPrompts.unreachable);
  assert.equal(mobilePrompts.retry, webPrompts.retry);
  assert.equal(mobilePrompts.defaults(limit), webPrompts.defaults(limit));
});

test('范围值从配置下发的 min/max/default 读取，不在前端写死', () => {
  const custom = { default: 4, min: 2, max: 9 };
  assert.equal(webPrompts.outOfRange(custom), '超出范围，允许 2–9，未保存');
  assert.equal(mobilePrompts.outOfRange(custom), '超出范围，允许 2–9，未保存');
  assert.equal(webPrompts.defaults(custom), '默认 4 个 · 允许 2–9');
  for (const file of ['public/session-limit.mjs', 'mobile/app/www/pages/admin.mjs']) {
    const source = read(file);
    assert.doesNotMatch(source, /1[–-]12/, `${file} 不得写死范围 1–12`);
    assert.doesNotMatch(source, /\?\? 6\b/, `${file} 不得写死默认 6`);
  }
});

test('实现处标注设计锚点', () => {
  for (const file of ['public/session-limit.mjs', 'mobile/app/www/pages/admin.mjs']) {
    const source = read(file);
    assert.match(source, /design:maxsessions-same-prompts/);
    assert.match(source, /design:maxsessions-retry/);
  }
});

test('移动端：失败保留输入并提供重试，保存成功与越界使用统一文案', () => {
  const source = read('mobile/app/www/pages/admin.mjs');
  assert.match(source, /LIMIT_PROMPTS\.saved\(/);
  assert.match(source, /LIMIT_PROMPTS\.outOfRange\(/);
  assert.match(source, /LIMIT_PROMPTS\.unreachable/);
  assert.match(source, /adminLimitRetry/);
});
