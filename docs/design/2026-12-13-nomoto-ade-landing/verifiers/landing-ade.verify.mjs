// 2026-12-13 NoMoTo ADE 落地页设计 verifier。
// 只依赖 Node.js 内置模块；检查中英双语、竞品表、统计三数字和预算耗尽态。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_REFERENCE = 'docs/2026-12-13-nomoto-ade-landing-preview.html';

function readDoc(payload = {}) {
  const rel = payload?.surface?.referencePaths?.[0] || DEFAULT_REFERENCE;
  const root = payload?.worktree || process.cwd();
  const html = readFileSync(path.join(root, rel), 'utf8');
  const text = html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
  return { html, text };
}

function check(kind, id, ok, detail) {
  return { ok: Boolean(ok), kind, id, detail };
}

export async function smoke(payload = {}) {
  return run(payload);
}

export async function verify(payload = {}) {
  return run(payload);
}

function run(payload) {
  const { html, text } = readDoc(payload);
  const lower = text.toLowerCase();
  const checks = [
    check('surface', 'section-present', html.includes('data-surface-id="public-landing-summary"'), '预览含 public-landing-summary surface'),
    check('viewport', '1440x900', /@media\s*\(max-width/i.test(html), '含响应式断点'),
    check('viewport', '768x1024', /@media\s*\(max-width/i.test(html), '含响应式断点'),
    check('viewport', '390x844', /@media\s*\(max-width/i.test(html), '含响应式断点'),
    check('state', 'zh-default', text.includes('NoMoTo 意为 no more tool'), '中文页保留 no more tool'),
    check('state', 'en-default', text.includes('NoMoTo means no more tool'), '英文页保留 no more tool'),
    check('state', 'zh-stats', text.includes('累计下载人数') && text.includes('累计下载次数') && text.includes('今日新增人数') && text.includes('统计截至'), '中文统计三数字与统计截至'),
    check('state', 'en-stats', text.includes('People') && text.includes('Downloads') && text.includes('New today') && text.includes('Stats as of'), '英文统计三数字与统计截至'),
    check('state', 'zh-budget-exhausted', text.includes('预算耗尽态') && text.includes('本月统计下载额度已用完'), '中文预算耗尽态'),
    check('state', 'en-budget-exhausted', text.includes('Budget-exhausted state') && text.includes("This month's stats download budget is used up"), '英文预算耗尽态'),
    check('interaction', 'switch-language', html.includes('href="#english"') && html.includes('href="#zh"'), '中英文切换链接'),
    check('interaction', 'download-oss-asset', html.includes('https://dl.nomoto.socialmore.net/'), '下载走 dl.'),
    check('constraint', 'no-forbidden-laptop', !lower.includes('no more laptop'), '不出现 no more laptop'),
    check('constraint', 'competitors', text.includes('Orca') && text.includes('Mira'), '包含 Orca 与 Mira'),
    check('constraint', 'ade-category', text.includes('ADE') && text.includes('Agent Development Environment'), '包含 ADE 品类'),
  ];
  return { ok: checks.every(item => item.ok), checks };
}
