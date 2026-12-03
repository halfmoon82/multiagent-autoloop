// brand-icons 节点（DAG g1a1）：两端顶栏品牌位与图标回到原图标。
// - 顶栏品牌名 NoMoTo，旁边「powered by halfmoon82」与空心星标，均新窗口打开项目仓库；
// - 不调 GitHub 接口、不持凭据、不显示星数；
// - public/ 与 mobile/app/www/ 的用户可见文案不再出现 Autoloop（内部桥接标识符除外）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');
const REPO = 'https://github.com/halfmoon82/multiagent-autoloop';
const PAGES = ['public/index.html', 'mobile/app/www/index.html'];

for (const rel of PAGES) {
  test(`${rel}：顶栏品牌名 NoMoTo，带 design 标记`, () => {
    const html = read(rel);
    assert.match(html, /design:brand-name-nomoto/);
    assert.match(html, /<strong>NoMoTo<\/strong>|NoMoTo/);
    assert.ok(/class="brand[^"]*"/.test(html));
  });

  test(`${rel}：powered by halfmoon82 与星标都指向仓库，新窗口打开且不带 opener`, () => {
    const html = read(rel);
    assert.match(html, /design:brand-powered-by-link/);
    assert.match(html, /design:brand-star-link/);
    const anchors = [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g)].map(m => m[0]).filter(a => a.includes(REPO));
    const powered = anchors.find(a => /powered by halfmoon82/.test(a));
    const star = anchors.find(a => /☆/.test(a));
    assert.ok(powered, '缺少 powered by halfmoon82 链接');
    assert.ok(star, '缺少 ☆ 星标链接');
    for (const a of [powered, star]) {
      assert.match(a, /target="_blank"/);
      assert.match(a, /rel="[^"]*noopener[^"]*"/);
    }
    assert.ok(!/★/.test(html.match(/<body[\s\S]*/)[0].split('</header>')[0]), '星标为空心，不显示实心星');
  });

  test(`${rel}：不调 GitHub 接口、不显示星数`, () => {
    const html = read(rel);
    assert.ok(!/api\.github\.com/.test(html));
    assert.ok(!/stargazers|star-count|stars_count/i.test(html));
  });

  test(`${rel}：用户可见文案不再出现 Autoloop`, () => {
    const html = read(rel)
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/autoloop:\/\/[^"'\s]*/g, '')
      .replace(/name="autoloop-[^"]*"/g, '');
    const title = html.match(/<title>([^<]*)<\/title>/)?.[1] || '';
    assert.equal(title, 'NoMoTo');
    const visible = html.replace(/<(script|style)[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, m => (m.match(/(?:aria-label|title|alt|placeholder)="[^"]*"/g) || []).join(' '));
    assert.ok(!/Autoloop/.test(visible), `可见文案残留 Autoloop：${visible.match(/.{0,20}Autoloop.{0,20}/)?.[0]}`);
  });
}

test('public/rule-form.mjs 提示语不再出现 Autoloop', () => {
  assert.ok(!/Autoloop/.test(read('public/rule-form.mjs')));
});

test('网页顶栏用原图标（经受白名单服务的 /mobile/icon.svg），不再是文字 A', () => {
  const html = read('public/index.html');
  assert.ok(!/class="brand-mark"[^>]*>A</.test(html), '不得再用文字 A 充数');
  assert.match(html, /<img[^>]*src="\/mobile\/icon\.svg"/);
  assert.ok(!/fill%3D%22%23157a65/.test(html), '网页 favicon 不再是绿底 A');
});
