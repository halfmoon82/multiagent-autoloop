// 回归（2026-12-03 主人真机）：键盘弹出再收起后，详情区高度不得依赖滚动后的 getBoundingClientRect().top，
// 否则输入框悬空、顶部「回会话列表」滑不上去。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../mobile/app/www/pages/sessions.mjs', import.meta.url), 'utf8');
const start = src.indexOf('const fitDetail = () => {');
const body = src.slice(start, src.indexOf('};', start));

test('fitDetail 以 .content 容器高度与容器内偏移定高，不用视口 top', () => {
  assert.ok(start > 0);
  assert.match(body, /closest\('\.content'\)/);
  assert.match(body, /scroller\.clientHeight/);
  assert.doesNotMatch(body, /vv\.height/);
});

test('键盘收起（visualViewport resize / 输入框失焦）后复位滚动并重新定高', () => {
  assert.match(src, /refitAfterKeyboard/);
  assert.match(src, /addEventListener\('focusout'/);
  assert.match(src, /scroller\.scrollTop = 0/);
});
