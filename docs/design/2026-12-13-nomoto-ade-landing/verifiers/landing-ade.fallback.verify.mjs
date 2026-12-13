// 2026-12-13 NoMoTo ADE 落地页「备用采集 verifier」。
// 独立于主 verifier 实现：主 verifier 按段落逐项 inspect；本实现按“关键事实矩阵”整页扫描，
// 并在主采集器异常时按 视口×状态 产出定态 HTML 快照 capture，只补齐证据，不提供任何放行豁免。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const SURFACE_ID = 'public-landing-summary';
const PREVIEW = {
  zh: 'docs/2026-12-13-nomoto-ade-landing-preview.html',
  en: 'docs/2026-12-13-nomoto-ade-landing-preview-en.html',
};
const SITE = { zh: 'scripts/lib/nomoto-site/index.html', en: 'scripts/lib/nomoto-site/en.html' };
const sha256 = value => createHash('sha256').update(value).digest('hex');

const strip = html => html
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/\s+/g, ' ');

const count = (html, re) => (html.match(re) || []).length;
const record = (id, ok, detail) => ({ ok: Boolean(ok), kind: 'fallback-matrix', id, detail });

function pageFacts(lang, rel, root) {
  const html = readFileSync(path.join(root, rel), 'utf8');
  const text = strip(html);
  const facts = [];
  const add = (id, ok, detail) => facts.push(record(`${lang}-${id}`, ok, detail));

  add('sections', count(html, /<section\b/gi) >= 10, `section 段数 ${count(html, /<section\b/gi)}`);
  add('faq', count(html, /<details\b/gi) >= 10, `FAQ 条目 ${count(html, /<details\b/gi)}`);
  add('responsive', /@media\s*\(max-width/i.test(html), '响应式断点存在');
  add('surface-tag', html.includes(`data-surface-id="${SURFACE_ID}"`), 'surface 标识存在');

  add('ade-category', text.includes('ADE') && (text.includes('智能体开发环境') || text.includes('Agent Development Environment')), 'ADE 品类说明');
  add('tagline', /no more tool/i.test(text), '保留 no more tool');
  add('no-laptop', !/no more laptop/i.test(text), '不出现 no more laptop');
  add('name-pure', !/NoMoTo\s*(（|\()?\s*ADE/i.test(html), '不把 ADE 拼进产品名');

  add('competitors', /orca/i.test(text) && /mira/i.test(text), 'Orca 与 Mira 均在页');
  add('competitor-boundary', /公开资料未强调|not emphasized/i.test(text), '竞品结论保留边界');
  add('slack-boundary', /slack/i.test(text), 'Slack 边界有表述');

  const demoCards = count(html, /class="demo-card"/g) + count(html, /class="demo"/g);
  add('demos', demoCards >= 3, `演示卡 ${demoCards} 个`);
  const pkgCards = count(html, /class="pkg-card"/g) + count(html, /class="pkg"/g);
  add('packages', pkgCards >= 3, `下载卡 ${pkgCards} 个`);
  add('apk', html.includes('app-v2.1.0'), 'APK v2.1.0');
  add('dmg', html.includes('desktop-v2.1.0'), 'DMG v2.1.0');
  add('dl-host', html.includes('https://dl.nomoto.socialmore.net/'), '下载走 dl.');

  add('stats-numbers', ['1,284', '3,916', '27'].every(n => text.includes(n)), '人数/次数/今日三数字');
  add('budget-state', /预算耗尽|budget-exhausted/i.test(text), '预算耗尽态');

  add('session-design', /三类会话设计|three session designs/i.test(text), '三类会话设计段');
  add('semantic-routing', /S1/.test(text) && /语义|semantic/i.test(text), 'S1 语义评分说明');
  add('challenge-audit', /设计挑战|design challenge/i.test(text) && /源码体检|source audit/i.test(text), '设计挑战 + 源码体检');
  add('challenge-orchestrated', /优化编排|orchestration/i.test(text) && /三棒|three rounds/i.test(text), '优化编排三棒执行');
  add('semantic-shipped', /已上线|shipped/i.test(text) && /一键|one click/i.test(text) && !/规划中/.test(text), '语义定会话已上线');

  add('lang-switch', html.includes('preview-en.html') || html.includes('preview.html'), '语言切换入口');
  add('comparison-link', html.includes('2026-12-13-competitor-comparison.md'), '链到完整对比');
  add('session-link', html.includes('2026-12-13-session-design.md'), '链到三类会话全文');
  return { facts, html };
}

function pageMap(root, mode, samples) {
  if (mode === 'approved-sample' && Array.isArray(samples) && samples.length) {
    return samples.map(sample => ({
      lang: /(^|[-/])en([-.]|$)/.test(path.basename(sample.relativePath)) ? 'en' : 'zh',
      rel: sample.relativePath, abs: sample.path, implMissing: false,
    }));
  }
  // 实现页尚未落地时用批准预览页采集，并把缺页记成失败项，不阻断预检也不放行。
  return Object.keys(SITE).map(lang => ({
    lang, rel: SITE[lang], abs: path.join(root, SITE[lang]), preview: PREVIEW[lang],
  })).map(page => (existsSync(page.abs)
    ? { ...page, implMissing: false }
    : { ...page, rel: page.preview, abs: path.join(root, page.preview), implMissing: true }));
}

function matrixCaptures({ pages, surface, evidenceDir }) {
  mkdirSync(evidenceDir, { recursive: true });
  const captures = [];
  const checks = [];
  const byLang = Object.fromEntries(pages.map(page => [page.lang, page]));
  for (const viewport of surface.viewports) for (const state of surface.states) {
    const lang = /(^|[-_])en([-_.]|$)/i.test(state) ? 'en' : 'zh';
    const page = byLang[lang] || pages[0];
    const html = readFileSync(page.abs, 'utf8');
    const body = `<!-- fallback-capture surfaceId=${SURFACE_ID} viewport=${viewport} state=${state} source=${page.rel} sourceSha256=${sha256(html)} -->\n${html}`;
    const rel = `fallback--${SURFACE_ID}--${viewport}--${state}.html`;
    writeFileSync(path.join(evidenceDir, rel), body);
    captures.push({ surfaceId: SURFACE_ID, viewport, state, path: rel, sha256: sha256(body), source: page.rel });
    checks.push({ ok: true, kind: 'fallback-state', id: `${viewport}:${state}`, detail: `备用快照（源 ${page.rel}）`, surfaceId: SURFACE_ID });
  }
  return { captures, checks };
}

function collect(payload = {}) {
  const root = payload.worktree || process.cwd();
  const mode = payload.mode === 'approved-sample' ? 'approved-sample' : 'implementation';
  const surface = (payload.designBaseline?.manifest?.surfaces || []).find(item => item.id === SURFACE_ID)
    || { id: SURFACE_ID, viewports: ['1440x900', '768x1024', '390x844'], states: ['zh-default', 'en-default'], interactions: ['switch-language', 'download-oss-asset'] };
  const pages = pageMap(root, mode, payload.approvedSamples);
  const checks = [];
  for (const page of pages) {
    if (page.implMissing) checks.push({ ok: false, kind: 'fallback-constraint', id: `${page.lang}-impl-page-expected`, detail: `实现页尚未落地，本次采集改用批准预览 ${page.preview}`, surfaceId: SURFACE_ID });
    checks.push(...pageFacts(page.lang, page.rel, root).facts);
  }
  for (const id of surface.interactions || []) {
    const ok = id === 'switch-language'
      ? pages.every(page => /preview-en\.html|preview\.html/.test(readFileSync(page.abs, 'utf8')))
      : id === 'download-oss-asset'
        ? pages.every(page => readFileSync(page.abs, 'utf8').includes('https://dl.nomoto.socialmore.net/'))
        : false;
    checks.push({ ok, kind: 'interaction', id, detail: `交互 ${id}`, surfaceId: SURFACE_ID });
  }
  checks.push(record('matrix-size', checks.length >= 40, `备用矩阵检查项 ${checks.length} 条`));
  let captures = [];
  if (payload.evidenceDir) {
    const built = matrixCaptures({ pages, surface, evidenceDir: payload.evidenceDir });
    captures = built.captures;
    checks.push(...built.checks);
  }
  return { ok: checks.every(item => item.ok), checks, captures, collector: `fallback-${mode}`, knownDeviations: [] };
}

export async function smoke(payload = {}) { return collect(payload); }
export async function verify(payload = {}) { return collect(payload); }
