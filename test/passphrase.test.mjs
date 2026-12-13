// 口令一键复制（网页+App 双端共用解析）：只认「」/『』明确引号，超长/跨行不视为口令。
import test from 'node:test';
import assert from 'node:assert/strict';
import { splitPassphrases, passphrasesOf, splitCopyBlocks, PASSPHRASE_MAX } from '../mobile/src/features/passphrase/index.mjs';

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

test('splitCopyBlocks：单块带语言标注，保留多行与缩进及超过 60 字原文，不含围栏与语言标注', () => {
  const body = '请作为调度会话接手：\n  planId 2026-12-13-example\n  授权：worktree、run-tests、create-pr，并在本轮结束后输出完整自检报告与风险尾注';
  assert.ok(body.length > PASSPHRASE_MAX);
  const input = `说明文字照常显示。下面是要你复制的口令：\n\`\`\`text\n${body}\n\`\`\`\n后面的说明也照常显示。`;
  assert.deepEqual(splitCopyBlocks(input), [
    { type: 'text', text: '说明文字照常显示。下面是要你复制的口令：' },
    { type: 'copy-block', lang: 'text', value: body, raw: `\`\`\`text\n${body}\n\`\`\`` },
    { type: 'text', text: '后面的说明也照常显示。' },
  ]);
});

test('splitCopyBlocks：无语言标注块与多块切分（任意语言标注）', () => {
  const input = '```bash\nnpm test\n  --watch=false\n```\n中间说明\n```\n纯文本第一行\n\n纯文本第二行\n```';
  assert.deepEqual(splitCopyBlocks(input), [
    { type: 'copy-block', lang: 'bash', value: 'npm test\n  --watch=false', raw: '```bash\nnpm test\n  --watch=false\n```' },
    { type: 'text', text: '中间说明' },
    { type: 'copy-block', lang: '', value: '纯文本第一行\n\n纯文本第二行', raw: '```\n纯文本第一行\n\n纯文本第二行\n```' },
  ]);
});

test('splitCopyBlocks：未闭合围栏按普通文本处理', () => {
  const unclosed = '前言\n```text\n未闭合内容\n第二行';
  assert.deepEqual(splitCopyBlocks(unclosed), [{ type: 'text', text: unclosed }]);
  const mixed = '```json\n{"ok":true}\n```\n后面有未闭合：\n```text\n未闭合';
  assert.deepEqual(splitCopyBlocks(mixed), [
    { type: 'copy-block', lang: 'json', value: '{"ok":true}', raw: '```json\n{"ok":true}\n```' },
    { type: 'text', text: '后面有未闭合：\n```text\n未闭合' },
  ]);
});

test('splitCopyBlocks：与引号短口令共存，块外走 splitPassphrases、块内原样保留', () => {
  const input = '请先回复「同意」，再复制下面内容：\n```text\n这里面的「不拆成短口令」保留在块内\n  缩进行\n```\n完成后回复『按这个执行』';
  const segments = splitCopyBlocks(input);
  assert.equal(segments.length, 3);
  assert.deepEqual(passphrasesOf(segments[0].text), ['同意']);
  assert.equal(segments[1].type, 'copy-block');
  assert.equal(segments[1].value, '这里面的「不拆成短口令」保留在块内\n  缩进行');
  assert.deepEqual(passphrasesOf(segments[2].text), ['按这个执行']);
});

test('splitCopyBlocks：普通正文、引用、行内代码、单行三反引号、空白围栏不生成复制框', () => {
  const cases = [
    '普通正文，没有围栏',
    '> 普通引用行\n> ```text\n> 引用内围栏不算独立块\n> ```',
    '行内代码 `npm test` 与单行 ```inline``` 不出复制框',
    '```text\n   \n```',
    '',
  ];
  for (const sample of cases) {
    assert.deepEqual(splitCopyBlocks(sample), [{ type: 'text', text: sample }]);
  }
  assert.deepEqual(splitCopyBlocks(null), [{ type: 'text', text: '' }]);
});

test('splitCopyBlocks：支持 CRLF 换行并统一输出 LF 块内原文', () => {
  const input = '前文\r\n```yaml\r\na: 1\r\n  b: 2\r\n```\r\n后文';
  assert.deepEqual(splitCopyBlocks(input), [
    { type: 'text', text: '前文' },
    { type: 'copy-block', lang: 'yaml', value: 'a: 1\n  b: 2', raw: '```yaml\na: 1\n  b: 2\n```' },
    { type: 'text', text: '后文' },
  ]);
});
