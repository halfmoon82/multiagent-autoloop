// 口令一键复制（网页+App 双端共用解析）：只认「」/『』明确引号，超长/跨行不视为口令。
import test from 'node:test';
import assert from 'node:assert/strict';
import { splitCopyBlocks, splitPassphrases, passphrasesOf, PASSPHRASE_MAX } from '../mobile/src/features/passphrase/index.mjs';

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

test('回复围栏支持单块和多块，原样保留换行、缩进和尾部空行', () => {
  assert.deepEqual(splitCopyBlocks('```\n  第一行\n\t第二行  \n\n```'), [
    { type: 'copy-block', language: '', text: '  第一行\n\t第二行  \n' },
  ]);
  const text = '开头「同意」\r\n```custom-lang  \r\n  内容「原样」\r\n\t下一行\r\n```\r\n```text\n第二块\n```\n结尾『继续』';
  const parts = splitCopyBlocks(text);
  assert.deepEqual(parts, [
    { type: 'text', text: '开头「同意」\r\n' },
    { type: 'copy-block', language: 'custom-lang', text: '  内容「原样」\r\n\t下一行' },
    { type: 'copy-block', language: 'text', text: '第二块' },
    { type: 'text', text: '结尾『继续』' },
  ]);
  assert.deepEqual(parts.filter(part => part.type === 'text').flatMap(part => passphrasesOf(part.text)), ['同意', '继续']);
});

test('未闭合围栏、引用、行内代码保留为普通正文', () => {
  for (const text of [
    '前文\n```text\n未闭合',
    '> ```text\n> 引用\n> ```',
    '单个 `code` 和行内 ```text```',
    '```text```\n普通正文\n```',
  ]) {
    assert.deepEqual(splitCopyBlocks(text), [{ type: 'text', text }]);
  }
  assert.deepEqual(splitCopyBlocks('```text\n    ```\n```'), [
    { type: 'copy-block', language: 'text', text: '    ```' },
  ]);
});

test('四反引号包住的 Markdown 示例内，三反引号不生成独立复制框', () => {
  const example = '````markdown\n示例\n```text\n原样展示\n```\n`````\n';
  assert.deepEqual(splitCopyBlocks(`${example}\`\`\`text\n可复制\n\`\`\``), [
    { type: 'text', text: example },
    { type: 'copy-block', language: 'text', text: '可复制' },
  ]);
});
