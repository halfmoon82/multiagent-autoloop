// 2026-12-13 NoMoTo ADE 落地页「备用采集 verifier」。
// 独立于主 verifier 实现：主 verifier 按段落逐项 inspect；本实现按“关键事实矩阵”整页扫描，
// 只在主采集器异常时兜底补齐证据，不提供任何放行豁免。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const PAGES = [
  { lang: 'zh', rel: 'docs/2026-12-13-nomoto-ade-landing-preview.html', switchTo: 'preview-en.html' },
  { lang: 'en', rel: 'docs/2026-12-13-nomoto-ade-landing-preview-en.html', switchTo: 'preview.html' },
];

const strip = html => html
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/\s+/g, ' ');

const count = (html, re) => (html.match(re) || []).length;
const record = (id, ok, detail) => ({ ok: Boolean(ok), kind: 'fallback-matrix', id, detail });

function pageFacts(page, root) {
  const html = readFileSync(path.join(root, page.rel), 'utf8');
  const text = strip(html);
  const lower = text.toLowerCase();
  const facts = [];
  const add = (id, ok, detail) => facts.push(record(`${page.lang}-${id}`, ok, detail));

  // 结构与规模
  add('sections', count(html, /<section\b/gi) >= 10, `section 段数 ${count(html, /<section\b/gi)}`);
  add('faq', count(html, /<details\b/gi) >= 10, `FAQ 条目 ${count(html, /<details\b/gi)}`);
  add('responsive', /@media\s*\(max-width/i.test(html), '响应式断点存在');
  add('surface-tag', html.includes('data-surface-id="public-landing-summary"'), 'surface 标识存在');

  // 产品口径
  add('ade-category', text.includes('ADE') && (text.includes('智能体开发环境') || text.includes('Agent Development Environment')), 'ADE 品类说明');
  add('tagline', /no more tool/i.test(text), '保留 no more tool');
  add('no-laptop', !/no more laptop/i.test(text), '不出现 no more laptop');
  add('name-pure', !/NoMoTo\s*(（|\()?\s*ADE/i.test(html), '不把 ADE 拼进产品名');

  // 竞品与边界
  add('competitors', /orca/i.test(text) && /mira/i.test(text), 'Orca 与 Mira 均在页');
  add('competitor-boundary', /公开资料未强调|not emphasized/i.test(text), '竞品结论保留边界');
  add('slack-boundary', /slack/i.test(text), 'Slack 边界有表述');

  // 下载与演示
  const demoCards = count(html, /class="demo-card"/g) + count(html, /class="demo"/g);
  add('demos', demoCards >= 3, `演示卡 ${demoCards} 个`);
  const pkgCards = count(html, /class="pkg-card"/g) + count(html, /class="pkg"/g);
  add('packages', pkgCards >= 3, `下载卡 ${pkgCards} 个`);
  add('apk', html.includes('app-v2.1.0'), 'APK v2.1.0');
  add('dmg', html.includes('desktop-v2.1.0'), 'DMG v2.1.0');
  add('dl-host', html.includes('https://dl.nomoto.socialmore.net/'), '下载走 dl.');

  // 统计与预算
  add('stats-numbers', ['1,284', '3,916', '27'].every(n => text.includes(n)), '人数/次数/今日三数字');
  add('budget-state', /预算耗尽|budget-exhausted/i.test(text), '预算耗尽态');

  // 会话设计
  add('session-design', /三类会话设计|three session designs/i.test(text), '三类会话设计段');
  add('semantic-routing', /语义路由|semantic routing/i.test(text), '语义选路说明');
  add('challenge-audit', /启动挑战|design challenge/i.test(text) && /源码体检|source audit/i.test(text), '启动挑战 + 源码体检');
  add('new-module', html.includes('session-new') && /新增模块|new module/i.test(text), '新增模块标识');

  // 语言切换与互链
  add('lang-switch', html.includes(page.switchTo), `切换到 ${page.switchTo}`);
  add('comparison-link', html.includes('2026-12-13-competitor-comparison.md'), '链到完整对比');
  add('session-link', html.includes('2026-12-13-session-design.md'), '链到三类会话全文');
  return facts;
}

function collect(payload = {}) {
  const root = payload.worktree || process.cwd();
  const checks = PAGES.flatMap(page => pageFacts(page, root));
  checks.push(record('matrix-size', checks.length >= 40, `备用矩阵检查项 ${checks.length} 条`));
  return { ok: checks.every(item => item.ok), checks };
}

export async function smoke(payload = {}) { return collect(payload); }
export async function verify(payload = {}) { return collect(payload); }
