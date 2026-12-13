// 2026-12-13 NoMoTo ADE 落地页设计 verifier（中英双语 + 原有十段结构 + ADE 对比 + 演示位）。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ZH = 'docs/2026-12-13-nomoto-ade-landing-preview.html';
const EN = 'docs/2026-12-13-nomoto-ade-landing-preview-en.html';

function doc(root, rel) {
  const html = readFileSync(path.join(root, rel), 'utf8');
  const text = html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  return { html, text, lower: text.toLowerCase() };
}

function check(kind, id, ok, detail) {
  return { ok: Boolean(ok), kind, id, detail };
}

function inspect(name, d) {
  return [
    check('surface', `${name}-surface`, d.html.includes('data-surface-id="public-landing-summary"'), `${name} 含 surface`),
    check('viewport', `${name}-responsive`, /@media\s*\(max-width/i.test(d.html), `${name} 含响应式断点`),
    check('state', `${name}-ade-category`, d.text.includes('ADE') && (d.text.includes('智能体开发环境') || d.text.includes('Agent Development Environment')), `${name} 含 ADE 品类`),
    check('state', `${name}-no-more-tool`, d.text.includes('no more tool'), `${name} 保留 no more tool`),
    check('constraint', `${name}-no-laptop`, !d.lower.includes('no more laptop'), `${name} 不出现 no more laptop`),
    check('constraint', `${name}-no-name-suffix`, !d.html.includes('NoMoTo（ADE）') && !d.html.includes('NoMoTo ADE'), `${name} 不把 ADE 拼进产品名`),
    check('state', `${name}-ade-compare`, d.html.includes('ade-compare'), `${name} 含 ADE 对比表`),
    check('constraint', `${name}-competitors`, d.text.includes('Orca') && d.text.includes('Mira'), `${name} 含 Orca/Mira`),
    check('constraint', `${name}-not-absolute`, d.text.includes('公开资料未强调') || d.text.includes('not emphasized') || d.text.includes('Not emphasized'), `${name} 竞品结论不只写绝对优势`),
    check('state', `${name}-demos`, (d.html.match(/demo-card|class="demo"/g) || []).length >= 3, `${name} 至少 3 个演示位`),
    check('state', `${name}-stats`, d.text.includes('1,284') && d.text.includes('3,916') && d.text.includes('27'), `${name} 含三数字示例`),
    check('state', `${name}-budget`, d.text.includes('预算耗尽') || d.text.includes('Budget-exhausted'), `${name} 含预算耗尽态`),
    check('interaction', `${name}-language-switch`, d.html.includes('preview-en.html') || d.html.includes('preview.html'), `${name} 含语言切换`),
    check('interaction', `${name}-download-dl`, d.html.includes('https://dl.nomoto.socialmore.net/'), `${name} 下载走 dl.`),
    check('state', `${name}-clients-row`, d.text.includes('客户端 / 协作') || d.text.includes('Clients / collaboration'), `${name} 含客户端/协作行`),
    check('state', `${name}-slack-boundary`, d.text.includes('和 Slack 比') || d.text.includes('Vs Slack'), `${name} 含 Slack 边界`),
    check('state', `${name}-apk-dmg`, d.html.includes('app-v2.1.0') && d.html.includes('desktop-v2.1.0'), `${name} 含 v2.1.0 APK/DMG`),
    check('state', `${name}-three-pkgs`, (d.html.match(/pkg-card|class="pkg"/g) || []).length >= 3, `${name} 含三端下载卡`),
    check('state', `${name}-session-design`, d.text.includes('三类会话设计') || d.text.includes('Three session designs'), `${name} 含三类会话设计`),
    check('state', `${name}-semantic-routing`, d.text.includes('语义检查自动选路') || d.text.includes('语义路由') || d.text.includes('semantic routing'), `${name} 含语义自动选路`),
    check('state', `${name}-challenge-audit`, (d.text.includes('启动挑战') || d.text.includes('design challenge')) && (d.text.includes('源码体检') || d.text.includes('source audit')), `${name} 含启动挑战与源码体检`),
    check('state', `${name}-semantic-module-planned`, ((d.text.includes('新增模块') && d.text.includes('规划中')) || (d.text.includes('New module') && d.text.includes('planned'))) && d.html.includes('session-new'), `${name} 含新增模块/规划中标识`),
    check('interaction', `${name}-session-design-link`, d.html.includes('2026-12-13-session-design.md'), `${name} 链接三类会话完整介绍`),
  ];
}

function run(payload = {}) {
  const root = payload.worktree || process.cwd();
  const zh = doc(root, ZH);
  const en = doc(root, EN);
  const checks = [
    ...inspect('zh', zh),
    ...inspect('en', en),
    check('constraint', 'zh-ten-sections', (zh.html.match(/<section\b/g) || []).length >= 10, '中文保留十段结构'),
    check('constraint', 'en-ten-sections', (en.html.match(/<section\b/g) || []).length >= 10, '英文保留十段结构'),
    check('constraint', 'zh-faq-ten', (zh.html.match(/<details class="faq-item"/g) || []).length >= 10, '中文 FAQ 10 条'),
    check('constraint', 'en-faq-ten', (en.html.match(/<details\b/g) || []).length >= 10, '英文 FAQ 10 条'),
    check('constraint', 'zh-original-sections', zh.text.includes('四层职责架构') && zh.text.includes('六大核心治理机制') && zh.text.includes('三条 Agent 治理实践'), '中文保留原有架构/机制/实践段'),
    check('constraint', 'en-original-sections', en.text.includes('Four-layer architecture') && en.text.includes('Six governance mechanisms') && en.text.includes('Three practices'), '英文保留对应结构'),
    check('constraint', 'full-comparison-link', zh.html.includes('2026-12-13-competitor-comparison.md') && en.html.includes('2026-12-13-competitor-comparison.md'), '两页链接完整对比'),
  ];
  return { ok: checks.every(item => item.ok), checks };
}

export async function smoke(payload = {}) { return run(payload); }
export async function verify(payload = {}) { return run(payload); }
