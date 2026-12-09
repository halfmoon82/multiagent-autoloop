// 口令一键复制（网页+App 双端共用解析）：只认「」/『』明确引号，超长/跨行不视为口令。
import test from 'node:test';
import assert from 'node:assert/strict';
import { splitPassphrases, passphrasesOf, PASSPHRASE_MAX } from '../mobile/src/features/passphrase/index.mjs';

test('拆出「」与『』口令段，保留普通文本', () => {
  const parts = splitPassphrases('请回复「同意」或『按这个执行』继续');
  assert.deepEqual(parts, [
    { type: 'text', text: '请回复' },
    { type: 'passphrase', value: '同意', raw: '「同意」' },
    { type: 'text', text: '或' },
    { type: 'passphrase', value: '按这个执行', raw: '『按这个执行』' },
    { type: 'text', text: '继续' },
  ]);
});

test('无引号时原样返回单段文本', () => {
  assert.deepEqual(splitPassphrases('没有口令的普通回复'), [{ type: 'text', text: '没有口令的普通回复' }]);
  assert.deepEqual(splitPassphrases(''), [{ type: 'text', text: '' }]);
  assert.deepEqual(splitPassphrases(null), [{ type: 'text', text: '' }]);
});

test('超长与跨行引号不当作口令（避免把整段回复当口令）', () => {
  const long = '「' + '很'.repeat(PASSPHRASE_MAX + 1) + '」';
  assert.deepEqual(passphrasesOf(long), []);
  assert.deepEqual(passphrasesOf('「第一行\n第二行」'), []);
});

test('空白口令不生成复制段（保留原文）', () => {
  const parts = splitPassphrases('「   」');
  assert.deepEqual(parts, [{ type: 'text', text: '「   」' }]);
});

test('多段口令按出现顺序返回', () => {
  assert.deepEqual(passphrasesOf('「同意」然后「确认设计稿」'), ['同意', '确认设计稿']);
});
