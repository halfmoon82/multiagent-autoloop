// design:overview-cost-boxes —— App 总览：今日费用置顶 + 四个静态方框（类别名/大数字/注释），取值同源网页。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeDom, byAttr, byClass, textOf, walk, makeNode } from './mobile-dag-ring-fake-dom.test.mjs';

installFakeDom();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const core = await import('../mobile/app/www/pages/core.mjs');
const { renderSummary } = await import('../public/views.mjs');

const page = {
  ready: true, error: null, usage: '费用 $1.20 · Token 3.4k',
  metrics: { items: [
    { id: 'running', count: 1 }, { id: 'retrying', count: 1 }, { id: 'doneToday', count: 2 }, { id: 'attention', count: 3 },
  ] },
  activity: { empty: true, reason: '暂无' },
};
const snapshot = { state: { totals: { running: 5, queued: 1, retrying: 1, doneToday: 2 }, timers: [] } };

function render(p = page, s = snapshot) {
  const host = makeNode('section');
  const refs = core.mountOverviewSections(host);
  core.renderOverviewSections(refs, p, s);
  return refs;
}

test('今日费用置顶于四方框之前，方框两列静态三层', () => {
  const refs = render();
  const kids = refs.counters.children;
  assert.equal(kids[0].getAttribute('data-overview-cost'), '');
  assert.match(textOf(kids[0]), /^今日费用 \$1\.20/);
  assert.equal(kids[1].getAttribute('data-overview-boxes'), '');
  const boxes = byAttr(refs.counters, 'data-metric');
  assert.deepEqual(boxes.map(b => b.getAttribute('data-metric')), ['running', 'retrying', 'doneToday', 'attention']);
  for (const box of boxes) {
    assert.equal(box.children.length, 3, '类别名、大数字、注释三层');
    assert.ok(!walk(box).some(n => n.tagName === 'BUTTON' || n.tagName === 'A'), '不可点击');
  }
});

test('四格取值与注释同源网页 renderSummary', () => {
  const refs = render();
  const fake = { totals: snapshot.state.totals, runs: [], cards: [], spending: {} };
  const web = renderSummary(fake);
  const webLabels = web.map(card => textOf(card.children[0]));
  const appLabels = byAttr(refs.counters, 'data-metric').map(b => textOf(b.children[0]));
  assert.deepEqual(appLabels, webLabels);
  const appNotes = byAttr(refs.counters, 'data-metric').map(b => textOf(b.children[2]));
  assert.equal(appNotes[0], textOf(web[0].children[2]));
  assert.equal(appNotes[1], textOf(web[1].children[2]));
  assert.equal(appNotes[3], textOf(web[3].children[2]));
  assert.deepEqual(byAttr(refs.counters, 'data-metric').map(b => textOf(b.children[1])), ['5', '2', '2', '3']);
});

test('数据缺失整块提示「状态数据缺失」，不编造数字，无「正在运行」胶囊', () => {
  const refs = render({ ...page, ready: false, error: null }, null);
  assert.equal(textOf(refs.counters), '状态数据缺失');
  assert.equal(byAttr(refs.counters, 'data-metric').length, 0);
  assert.doesNotMatch(textOf(refs.counters), /\d/);
  const ok = render();
  assert.ok(!walk(ok.counters).some(n => /chip|pill|capsule/.test(n.className || '')), '无胶囊');
  assert.ok(!walk(ok.counters).some(n => /^\d+ · 正在运行$/.test(textOf(n))), '无「N · 正在运行」胶囊');
  const src = readFileSync(path.join(ROOT, 'mobile/app/www/pages/core.mjs'), 'utf8');
  assert.match(src, /design:overview-cost-top/);
  assert.match(src, /design:overview-boxes-static/);
});

test('样式：两列网格，<320px 退单列', () => {
  const css = readFileSync(path.join(ROOT, 'mobile/app/www/pages/core.css'), 'utf8');
  assert.match(css, /\.core-boxes\s*\{[^}]*repeat\(2,/);
  assert.match(css, /@media \(max-width: 319px\)\s*\{\s*\.core-boxes\s*\{\s*grid-template-columns:\s*1fr/);
});
