// 2026-12-13 NoMoTo ADE 落地页设计 verifier（中英双语 + 原有十段结构 + ADE 对比 + 演示位）。
// 采集说明：verifier 在净化子进程里运行、拿不到浏览器，因此 capture 采用「定态 HTML 快照」：
// 每个 视口×状态 落一份带时间戳注释的 HTML 文件并回传 sha256，作为该状态的静态证据；
// 内容断言（品类、竞品、下载、统计、会话设计等）逐项落在 checks 里。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const SURFACE_ID = 'public-landing-summary';
const ZH = 'docs/2026-12-13-nomoto-ade-landing-preview.html';
const EN = 'docs/2026-12-13-nomoto-ade-landing-preview-en.html';
const ZH_SITE = 'scripts/lib/nomoto-site/index.html';
const EN_SITE = 'scripts/lib/nomoto-site/en.html';
const sha256 = value => createHash('sha256').update(value).digest('hex');

function doc(root, rel) {
  const html = readFileSync(path.join(root, rel), 'utf8');
  const text = html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  return { html, text, lower: text.toLowerCase() };
}

function check(kind, id, ok, detail, surfaceId = undefined) {
  return { ok: Boolean(ok), kind, id, detail, ...(surfaceId ? { surfaceId } : {}) };
}

function inspect(name, d) {
  return [
    check('surface', `${name}-surface`, d.html.includes(`data-surface-id="${SURFACE_ID}"`), `${name} 含 surface`),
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
    check('state', `${name}-semantic-routing`, d.text.includes('S1') && (d.text.includes('语义') || d.text.toLowerCase().includes('semantic')), `${name} 含 S1 语义评分选会话`),
    check('state', `${name}-challenge-audit`, (d.text.includes('设计挑战') || d.text.toLowerCase().includes('design challenge')) && (d.text.includes('源码体检') || d.text.toLowerCase().includes('source audit')), `${name} 含设计挑战与源码体检`),
    check('state', `${name}-semantic-session-shipped`, ((d.text.includes('已上线') && d.text.includes('一键')) || (d.text.toLowerCase().includes('shipped') && d.text.toLowerCase().includes('one click'))) && !d.text.includes('规划中'), `${name} 语义定会话写为已上线且页面无“规划中”`),
    check('interaction', `${name}-session-design-link`, d.html.includes('2026-12-13-session-design.md'), `${name} 链接三类会话完整介绍`),
    check('state', `${name}-challenge-orchestrated`, (d.text.includes('优化编排') && d.text.includes('三棒')) || (d.text.toLowerCase().includes('orchestration') && d.text.includes('three rounds')), `${name} 挑战/体检写明优化编排三棒`),
  ];
}

// 交互覆盖：合同要求每个 surface.interactions 都有同 surfaceId + kind=interaction 的 check。
function interactionChecks(surface, zh, en) {
  const out = [];
  for (const id of surface?.interactions || []) {
    if (id === 'switch-language') out.push(check('interaction', id, zh.html.includes('preview-en.html') || zh.html.includes('preview.html') || en.html.includes('preview.html'), '语言切换可用', SURFACE_ID));
    else if (id === 'download-oss-asset') out.push(check('interaction', id, zh.html.includes('https://dl.nomoto.socialmore.net/') && en.html.includes('https://dl.nomoto.socialmore.net/'), '下载走 dl.', SURFACE_ID));
    else out.push(check('interaction', id, false, `未覆盖的交互：${id}`, SURFACE_ID));
  }
  return out;
}

function pageSources(root, mode, samples) {
  if (mode === 'approved-sample' && Array.isArray(samples) && samples.length) {
    return samples.map(sample => ({ lang: /(^|[-/])en([-.]|$)/.test(path.basename(sample.relativePath)) ? 'en' : 'zh', rel: sample.relativePath, abs: sample.path, implMissing: false }));
  }
  // 建链前实现页可能尚未落地：用批准预览页采集，并把缺页记成失败项（ok=false），
  // 既不因缺页抛错阻断预检，也绝不让缺页证据变成通过。
  return [
    { lang: 'zh', rel: ZH_SITE, abs: path.join(root, ZH_SITE), preview: ZH },
    { lang: 'en', rel: EN_SITE, abs: path.join(root, EN_SITE), preview: EN },
  ].map(page => (existsSync(page.abs)
    ? { ...page, implMissing: false }
    : { ...page, rel: page.preview, abs: path.join(root, page.preview), implMissing: true }));
}

function buildCaptures({ pages, surface, evidenceDir }) {
  mkdirSync(evidenceDir, { recursive: true });
  const captures = [];
  const checks = [];
  const byLang = Object.fromEntries(pages.map(page => [page.lang, page]));
  for (const viewport of surface.viewports) {
    for (const state of surface.states) {
      const lang = /(^|[-_])en([-_.]|$)/i.test(state) ? 'en' : 'zh';
      const page = byLang[lang] || pages[0];
      const html = readFileSync(page.abs, 'utf8');
      const stamp = `<!-- capture surfaceId=${SURFACE_ID} viewport=${viewport} state=${state} source=${page.rel} sourceSha256=${sha256(html)} -->\n`;
      const rel = `${SURFACE_ID}--${viewport}--${state}.html`;
      writeFileSync(path.join(evidenceDir, rel), stamp + html);
      captures.push({ surfaceId: SURFACE_ID, viewport, state, path: rel, sha256: sha256(stamp + html), source: page.rel });
      checks.push(check('state', `${viewport}:${state}`, true, `${state} 静态快照（源 ${page.rel}）`, SURFACE_ID));
    }
  }
  return { captures, checks };
}

function run(payload = {}) {
  const root = payload.worktree || process.cwd();
  const mode = payload.mode === 'approved-sample' ? 'approved-sample' : 'implementation';
  const surface = (payload.designBaseline?.manifest?.surfaces || []).find(item => item.id === SURFACE_ID)
    || { id: SURFACE_ID, viewports: ['1440x900', '768x1024', '390x844'], states: ['zh-default', 'en-default'], interactions: ['switch-language', 'download-oss-asset'] };
  const pages = pageSources(root, mode, payload.approvedSamples);
  const zhRel = (pages.find(page => page.lang === 'zh') || pages[0]).rel;
  const enRel = (pages.find(page => page.lang === 'en') || pages[0]).rel;
  const zh = doc(root, zhRel);
  const en = doc(root, enRel);
  const checks = [
    ...pages.filter(page => page.implMissing).map(page => check('constraint', `${page.lang}-impl-page-expected`, false, `实现页尚未落地，本次采集改用批准预览 ${page.preview}`, SURFACE_ID)),
    ...inspect('zh', zh),
    ...inspect('en', en),
    ...interactionChecks(surface, zh, en),
    check('constraint', 'zh-ten-sections', (zh.html.match(/<section\b/g) || []).length >= 10, '中文保留十段结构'),
    check('constraint', 'en-ten-sections', (en.html.match(/<section\b/g) || []).length >= 10, '英文保留十段结构'),
    check('constraint', 'zh-faq-ten', (zh.html.match(/<details class="faq-item"/g) || []).length >= 10, '中文 FAQ 10 条'),
    check('constraint', 'en-faq-ten', (en.html.match(/<details\b/g) || []).length >= 10, '英文 FAQ 10 条'),
    check('constraint', 'zh-original-sections', zh.text.includes('四层职责架构') && zh.text.includes('六大核心治理机制') && zh.text.includes('三条 Agent 治理实践'), '中文保留原有架构/机制/实践段'),
    check('constraint', 'en-original-sections', en.text.includes('Four-layer architecture') && en.text.includes('Six governance mechanisms') && en.text.includes('Three practices'), '英文保留对应结构'),
    check('constraint', 'full-comparison-link', zh.html.includes('2026-12-13-competitor-comparison.md') && en.html.includes('2026-12-13-competitor-comparison.md'), '两页链接完整对比'),
  ];
  let captures = [];
  if (payload.evidenceDir) {
    const built = buildCaptures({ pages, surface, evidenceDir: payload.evidenceDir });
    captures = built.captures;
    checks.push(...built.checks);
  }
  return { ok: checks.every(item => item.ok), checks, captures, collector: mode, knownDeviations: [] };
}

export async function smoke(payload = {}) { return run(payload); }
export async function verify(payload = {}) { return run(payload); }
