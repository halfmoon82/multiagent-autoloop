import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { translateText, t, getLang, LANG_KEY } from '../public/i18n.mjs';

const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const dict = { '总览': 'Overview', '项目': 'Project', '进行中': 'Running', '最近 {0} 条': 'Latest {0}', '{1} 的 {0}': '{0} of {1}' };

test('i18n: 精确匹配、保留首尾空白、无汉字原样返回', () => {
  assert.equal(translateText('总览', dict), 'Overview');
  assert.equal(translateText('  总览\n', dict), '  Overview\n');
  assert.equal(translateText('hello 42', dict), 'hello 42');
  assert.equal(translateText('', dict), '');
  assert.equal(translateText(null, dict), null);
});

test('i18n: 冒号后缀与全角标点规整', () => {
  assert.equal(translateText('项目：', dict), 'Project:');
  assert.equal(translateText('总览，进行中（项目）', dict), 'Overview, Running (Project)');
});

test('i18n: 占位模式按占位编号取值并递归翻译捕获段', () => {
  assert.equal(translateText('最近 5 条', dict), 'Latest 5');
  assert.equal(translateText('项目 的 进行中', dict), 'Running of project', '句中短语首字母转小写');
});

test('i18n: 「 · 」分段逐段翻译，用户内容段保持原文', () => {
  assert.equal(translateText('进行中 · 恢复测试', dict), 'Running · 恢复测试');
  assert.equal(translateText('进行中｜项目', dict), 'Running | Project');
});

test('i18n: 未整句命中时按片段替换，未知文本保留原文', () => {
  assert.equal(translateText('项目 abc 进行中', dict), 'Project abc Running');
  assert.equal(translateText('未登记文案', dict), '未登记文案');
  assert.equal(translateText('项目恢复测试', dict), '项目恢复测试', '混有未登记内容（如用户命名）时整句保留原文，不拆成中英混杂');
});

test('i18n: Node 环境默认中文，t() 原样返回（中文模式与原版一致）', () => {
  assert.equal(LANG_KEY, 'nomoto.lang');
  assert.equal(getLang(), 'zh');
  assert.equal(t('总览'), '总览');
});

test('i18n: 内置字典覆盖顶栏与导航', () => {
  for (const zh of ['总览', '调度规则', '会话管理', '待我处理', '管理后台', '刷新', '设备授权']) {
    const en = translateText(zh);
    assert.ok(en && !/\p{Script=Han}/u.test(en), `${zh} → ${en}`);
  }
});

test('i18n: 顶栏语言开关与脚本接入', () => {
  const html = read('public/index.html');
  assert.match(html, /<div id="lang-switch"[^>]*data-i18n-skip/);
  assert.ok(html.includes('data-lang="zh"') && html.includes('data-lang="en"'));
  assert.ok(html.includes('<script src="/i18n-boot.js"></script>'));
  const i18n = html.indexOf('src="/i18n.mjs"');
  assert.ok(i18n > 0 && i18n < html.indexOf('src="/app.mjs"'), 'i18n.mjs 须先于 app.mjs 加载');
  assert.match(read('public/styles.css'), /html\.i18n-pending body\{visibility:hidden\}/);
  assert.match(read('public/i18n-boot.js'), /localStorage\.getItem\('nomoto\.lang'\)/);
});

test('i18n: 静态资源允许列表包含双语文件', () => {
  const server = read('src/server.mjs');
  for (const file of ['/i18n.mjs', '/i18n-en.mjs', '/i18n-boot.js']) assert.ok(server.includes(`['${file}', [`), file);
});
