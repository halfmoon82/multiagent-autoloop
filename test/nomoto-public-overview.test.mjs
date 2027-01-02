import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { verify as verifyDesign } from '../docs/design/2026-12-13-nomoto-ade-landing/verifiers/landing-ade.verify.mjs';
import { verify as verifyDesignFallback } from '../docs/design/2026-12-13-nomoto-ade-landing/verifiers/landing-ade.fallback.verify.mjs';
import { updateLandingPageStats } from '../scripts/lib/oss-download-stats.mjs';
import { scanSensitiveText } from '../scripts/release.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SITE_DIR = join(REPO, 'scripts/lib/nomoto-site');
const SITE_HTML = join(SITE_DIR, 'index.html');
const SITE_HTML_EN = join(SITE_DIR, 'en.html');
const MANIFEST_PATH = join(REPO, 'docs/design/2026-12-13-nomoto-ade-landing/design-manifest.json');
const DL = 'https://dl.nomoto.socialmore.net/releases/';
const GH_DOCS = 'https://github.com/halfmoon82/nomoto/blob/main/docs/';
// 控制台与 App 主下载入口须匹配各自 package.json；Mac 使用官网已发布版本，
// 不得高于开发包版本。主链接单独校验，避免归档链接掩盖错误。
const CURRENT_VERSION = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;
const APP_VERSION = JSON.parse(readFileSync(join(REPO, 'mobile/app/package.json'), 'utf8')).version;
const DESKTOP_VERSION = JSON.parse(readFileSync(join(REPO, 'desktop/package.json'), 'utf8')).version;
const APP_VERSION_RE = APP_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const SYSTEM_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const hasBundledChromium = (() => {
  try { return existsSync(chromium.executablePath()); }
  catch { return false; }
})();
const browserExecutable = hasBundledChromium ? undefined : (existsSync(SYSTEM_CHROME) ? SYSTEM_CHROME : null);
const browserSkip = browserExecutable === null ? '未安装 Playwright Chromium 或系统 Chrome，跳过多视口浏览器回归' : false;

const PAGES = [
  {
    lang: 'zh-CN', path: SITE_HTML, canonical: 'https://nomoto.socialmore.net/', otherHref: 'en.html', otherLabel: 'English',
    originals: ['四层职责架构', '六大核心治理机制', '三条 Agent 治理实践', '两阶段部署路径', '正式版本下载'],
    adeSentence: 'NoMoTo 属于 ADE', clientsRow: '客户端 / 协作', slack: '和 Slack 比', slackBoundary: '团队协作 Slack 更强',
    sessionTitle: '三类会话设计', shipped: '已上线', oneClick: '一键', orchestration: ['优化编排', '三棒'],
    prevArchive: /上一版本 v\d+\.\d+\.\d+[：:]/, star: /★\s*在 GitHub 打星/,
  },
  {
    lang: 'en', path: SITE_HTML_EN, canonical: 'https://nomoto.socialmore.net/en.html', otherHref: './', otherLabel: '中文',
    originals: ['Four-layer architecture', 'Six governance mechanisms', 'Three practices', 'Two-stage deployment', 'Release downloads'],
    adeSentence: 'NoMoTo is an ADE', clientsRow: 'Clients / collaboration', slack: 'Vs Slack', slackBoundary: 'Slack is stronger for team collaboration',
    sessionTitle: 'Three session designs', shipped: 'shipped', oneClick: 'one click', orchestration: ['orchestration', 'three rounds'],
    prevArchive: /Previous version v\d+\.\d+\.\d+:/, star: /★\s*Star on GitHub/,
  },
];

const textOf = html => html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

for (const page of PAGES) {
  test(`公开落地页（${page.lang}）：十段原内容保留、ADE 品类与同类对比、演示位、统计标记、dl. 下载直链、SEO 与脱敏`, () => {
    assert.equal(existsSync(page.path), true, `缺少落地页 ${page.path}`);
    const html = readFileSync(page.path, 'utf8');
    const text = textOf(html);

    // 1) 零可执行脚本与内联事件：仅允许 1 段 application/ld+json
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.equal(scripts.length, 1, '只允许包含 1 个 JSON-LD <script> 块');
    assert.match(scripts[0][1], /type=["']application\/ld\+json["']/i);
    assert.doesNotMatch(html, /\bon(?:click|load|error|submit|mouseover)\s*=/i);

    // 2) JSON-LD：SoftwareApplication / FAQPage 10 问 / Organization / BreadcrumbList / inLanguage / ADE 关键词
    const ld = JSON.parse(scripts[0][2]);
    assert.equal(ld['@context'], 'https://schema.org');
    const byType = type => ld['@graph'].find(item => item['@type'] === type);
    const software = byType('SoftwareApplication');
    const faq = byType('FAQPage');
    assert.ok(software && faq && byType('Organization') && byType('BreadcrumbList'));
    assert.equal(software.name, 'NoMoTo');
    assert.equal(software.applicationCategory, 'DeveloperApplication');
    assert.equal(software.inLanguage, page.lang);
    assert.equal(faq.inLanguage, page.lang);
    assert.match(software.keywords, /ADE/);
    assert.match(software.keywords, /Agent Development Environment/);
    assert.match(software.keywords, /Agent Harness/);
    assert.match(software.applicationSubCategory, /ADE/);
    assert.match(software.applicationSubCategory, /Agent Harness/);
    assert.match(software.disambiguatingDescription, /Nomoto/);
    assert.equal(software.codeRepository, 'https://github.com/halfmoon82/nomoto');
    assert.equal(software.softwareVersion, CURRENT_VERSION, `JSON-LD softwareVersion 必须等于 package.json 版本 ${CURRENT_VERSION}`);
    assert.equal(faq.mainEntity.length, 10, 'JSON-LD FAQPage 必须包含 10 问');
    for (const q of faq.mainEntity) {
      assert.equal(q['@type'], 'Question');
      assert.ok(q.name && q.acceptedAnswer?.['@type'] === 'Answer' && q.acceptedAnswer?.text?.length > 20);
    }

    // 3) lang / canonical / hreflang / 语言切换（纯 <a>）
    assert.match(html, new RegExp(`<html lang="${page.lang}">`));
    assert.ok(html.includes(`<link rel="canonical" href="${page.canonical}">`));
    assert.ok(html.includes('<link rel="alternate" hreflang="zh-CN" href="https://nomoto.socialmore.net/">'));
    assert.ok(html.includes('<link rel="alternate" hreflang="en" href="https://nomoto.socialmore.net/en.html">'));
    assert.ok(html.includes('<link rel="alternate" hreflang="x-default" href="https://nomoto.socialmore.net/">'));
    const switches = [...html.matchAll(/<a class="lang-switch" href="([^"]+)"[^>]*>([^<]+)<\/a>/g)];
    assert.equal(switches.length, 2, '头部与底部各 1 个语言切换');
    for (const [, href, label] of switches) {
      assert.equal(href, page.otherHref);
      assert.equal(label, page.otherLabel);
    }

    // 4) 原十段与原有内容保留；FAQ 10 条
    assert.equal([...html.matchAll(/<section\b[^>]*>/gi)].length, 10, '正文必须保持 10 个 <section>');
    assert.equal([...html.matchAll(/<details\s+class=["']faq-item["']/gi)].length, 10, 'FAQ 必须 10 条且与 JSON-LD 对应');
    for (const needle of page.originals) assert.ok(text.includes(needle), `原有段落缺失：${needle}`);
    assert.match(html, page.star);

    // 5) 品名与 ADE 品类口径
    assert.doesNotMatch(html, /no more laptop/i);
    assert.ok(html.includes('no more tool'));
    assert.ok(!html.includes('NoMoTo（ADE）') && !html.includes('NoMoTo ADE'), '不得把 ADE 拼进产品名');
    assert.ok(text.includes(page.adeSentence), '缺 ADE 品类归类句');
    assert.ok(text.includes('Agent Development Environment'));

    // 6) ADE 同类对比：Orca / Mira / 资料日期 / 我们的边界 / 客户端协作行 / Slack 边界 / 完整对比链接
    const compare = html.match(/<div class="table-wrap ade-compare"[\s\S]*?<\/table>/)?.[0] || '';
    assert.ok(compare, '缺 ADE 同类对比表');
    for (const needle of ['Orca', 'Mira', '2026-12-13', page.clientsRow, 'Slack/Linear', 'iOS']) {
      assert.ok(compare.includes(needle), `对比表缺：${needle}`);
    }
    assert.ok(/我们的边界|Our boundaries/.test(compare));
    assert.ok(text.includes(page.slack) && text.includes(page.slackBoundary), '缺 Slack 定位边界');
    assert.doesNotMatch(html, /全面超越 Slack|beats Slack/i);
    assert.doesNotMatch(html, /面向绘画|不能做任务|cannot run tasks/i);
    assert.ok(html.includes(`${GH_DOCS}2026-12-13-competitor-comparison.md`), '缺完整对比文档链接');

    // 7) 三类会话设计三张卡：语义定会话按已上线口径、优化编排三棒、完整介绍链接、无“规划中”
    assert.ok(text.includes(page.sessionTitle));
    assert.equal((html.match(/class="session-card"/g) || []).length, 3);
    assert.ok(text.includes('S1') && text.includes(page.shipped) && text.includes(page.oneClick));
    for (const needle of page.orchestration) assert.ok(text.includes(needle), `会话设计缺：${needle}`);
    assert.ok(!text.includes('规划中'), '已上线能力不得标“规划中”');
    assert.doesNotMatch(text, /系统自动切换会话类型|automatically switches the session type/);
    assert.ok(html.includes(`${GH_DOCS}2026-12-13-session-design.md`));

    // 8) 3 个演示位位于“多端与自举”段内
    const clients = html.match(/<section id="clients"[\s\S]*?<\/section>/)?.[0] || '';
    assert.equal((clients.match(/class="demo-card"/g) || []).length, 3, '“多端与自举”段内必须有 3 个演示位');
    assert.equal((html.match(/class="demo-card"/g) || []).length, 3);
    // 演示位：真实录屏视频 2 段（静音循环），并移除面向内部的录制说明文案
    assert.equal((clients.match(/class="demo-video"/g) || []).length, 2, '两个演示位必须内嵌真实视频');
    assert.match(clients, /demo\/clip1-dag\.mp4/);
    assert.match(clients, /demo\/clip2-review\.mp4/);
    assert.doesNotMatch(text, /0 真实项目名|0 personal paths|0 tokens\/secrets/, '面向用户的段落不得保留内部录制说明');

    // 9) 统计栏成对标记、四个 data-stat 与预算耗尽口径；标记内无嵌套 <div>，保持运行时成对替换安全
    assert.equal((html.match(/<!-- STATS:BEGIN -->/g) || []).length, 1);
    assert.equal((html.match(/<!-- STATS:END -->/g) || []).length, 1);
    const stats = html.match(/<!-- STATS:BEGIN -->([\s\S]*?)<!-- STATS:END -->/)[1];
    for (const key of ['people', 'downloads', 'today', 'updated']) assert.ok(stats.includes(`data-stat="${key}"`), `缺 data-stat="${key}"`);
    assert.equal((stats.match(/<div\b/g) || []).length, 1, '统计栏内部不得嵌套 <div>');
    assert.ok(stats.includes('dl.nomoto.socialmore.net'));
    assert.ok(/预算耗尽态|Budget-exhausted state/.test(stats));

    // 10) 下载区：各端当前版本的三直链、校验文件与 SHA-256 值。
    assert.doesNotMatch(html, /href="releases\//, 'OSS 下载链接必须走 dl. 绝对地址');
    const cards = [...html.matchAll(/<div class="pkg-card">([\s\S]*?)<\/div>/g)].map(match => match[1]);
    assert.equal(cards.length, 3);
    const currentLinks = cards.map(card => card.split('<p class="sec-intro"')[0]);
    for (const [index, block] of currentLinks.entries()) {
      for (const link of block.matchAll(/<a\s+href="([^"]+)"[^>]*>([^<]+)<\/a>/g)) {
        const hrefName = decodeURIComponent(new URL(link[1]).pathname.split('/').pop());
        const labelName = link[2].match(/[\w.-]+\.(?:apk|dmg|tar\.gz|zip|md)\b/)?.[0];
        if (labelName) {
          assert.equal(labelName, hrefName, `下载卡 ${index} 链接文字文件名 ${labelName} 与地址文件名 ${hrefName} 不一致`);
        }
      }
    }
    assert.ok(currentLinks[0].includes(`nomoto-install-docs-${CURRENT_VERSION}.zip`), '安装文档 zip 文件名版本须与控制台当前版本一致');
    assert.ok(currentLinks[0].includes(`href="${DL}v${CURRENT_VERSION}/multiagent-autoloop-${CURRENT_VERSION}.tar.gz"`));
    assert.ok(currentLinks[1].includes(`href="${DL}app-v${APP_VERSION}/`));
    // Mac 以官网卡片标题的已发布版本为准，允许落后于开发包版本。
    const desktopPublished = cards[2].match(/<strong>[^<]*?\sv(\d+\.\d+\.\d+)\b/)?.[1];
    assert.ok(desktopPublished, 'macOS 桌面客户端卡片标题必须带已发布版本号');
    assert.ok(
      currentLinks[2].includes(`href="${DL}desktop-v${desktopPublished}/NoMoTo-${desktopPublished}-macOS-arm64.dmg"`),
      `Mac DMG 直链版本必须与官网已发布版本 ${desktopPublished} 一致`,
    );
    assert.ok(
      currentLinks[2].includes(`href="${DL}desktop-v${desktopPublished}/NoMoTo-${desktopPublished}-macOS-arm64.dmg.sha256"`),
      `Mac .sha256 直链版本必须与官网已发布版本 ${desktopPublished} 一致`,
    );
    assert.ok(
      currentLinks[2].includes(`href="https://github.com/halfmoon82/nomoto/releases/tag/desktop-v${desktopPublished}"`),
      `Mac GitHub 备用 tag 必须与官网已发布版本 ${desktopPublished} 一致`,
    );
    assert.match(
      currentLinks[2],
      /SHA-256[：:]\s*<code[^>]*>[0-9a-f]{64}<\/code>/,
      'Mac 卡片 SHA-256 必须是有效 64 位十六进制值',
    );
    const cmpSemver = (a, b) => {
      const pa = a.split('.').map(Number);
      const pb = b.split('.').map(Number);
      for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
      return 0;
    };
    assert.ok(
      cmpSemver(desktopPublished, DESKTOP_VERSION) <= 0,
      `官网 Mac 版本 ${desktopPublished} 按 semver 比较不得高于 desktop/package.json ${DESKTOP_VERSION}`,
    );
    for (const asset of [
      `v${CURRENT_VERSION}/multiagent-autoloop-${CURRENT_VERSION}.tar.gz`,
      `v${CURRENT_VERSION}/SHA256SUMS-${CURRENT_VERSION}`,
      `desktop-v${desktopPublished}/NoMoTo-${desktopPublished}-macOS-arm64.dmg`,
      `desktop-v${desktopPublished}/NoMoTo-${desktopPublished}-macOS-arm64.dmg.sha256`,
    ]) assert.ok(html.includes(`href="${DL}${asset}"`), `缺下载直链：${asset}`);
    assert.match(html, new RegExp(`href="${DL.replace(/[.]/g, '\\.')}app-v${APP_VERSION_RE}/nomoto-\\d{4}-\\d{2}-\\d{2}-v${APP_VERSION_RE}\\.apk"`));
    assert.match(html, new RegExp(`href="${DL.replace(/[.]/g, '\\.')}app-v${APP_VERSION_RE}/nomoto-\\d{4}-\\d{2}-\\d{2}-v${APP_VERSION_RE}\\.apk\\.sha256"`));
    assert.equal((html.match(/class="pkg-card"/g) || []).length, 3);
    assert.equal((html.match(/SHA-256[：:]\s*<code[^>]*>[0-9a-f]{64}<\/code>/g) || []).length, 3, '三端都要列出 SHA-256 值');
    assert.match(html, page.prevArchive);
    assert.ok(html.includes(`href="${DL}v2.0.0/multiagent-autoloop-2.0.0.tar.gz"`));
    for (const tag of [`v${CURRENT_VERSION}`, `app-v${APP_VERSION}`, `desktop-v${desktopPublished}`]) {
      assert.ok(
        [...html.matchAll(/href="([^"]+)"/g)].some((m) => m[1] === `https://github.com/halfmoon82/nomoto/releases/tag/${tag}`),
        `GitHub 备用缺 ${tag}`,
      );
    }

    // 11) 严格脱敏：0 凭据/本机路径、仅 1 个品牌标志图
    assert.deepEqual(scanSensitiveText(html, page.path), []);
    const imgs = [...html.matchAll(/<img\b[^>]*>/gi)];
    assert.equal(imgs.length, 1, '除品牌标志外禁止混入任何截图');
    for (const forbidden of [/演讲备忘/, /speaker[-_ ]?notes/i, /\.agent-autoloop\//, /192\.168\.\d+\.\d+/, /\b10\.\d+\.\d+\.\d+/, /\/Users\//, /\/Volumes\//]) {
      assert.doesNotMatch(html, forbidden, `脱敏扫描命中禁止项: ${forbidden}`);
    }
  });
}

test('官网中英模板保留唯一控制台校验值标记（release.mjs 生成发行页依赖该标记，缺失会直接失败）', () => {
  for (const file of [SITE_HTML, SITE_HTML_EN]) {
    const html = readFileSync(file, 'utf8');
    const markers = [...html.matchAll(/<code data-console-checksum[^>]*>[0-9a-f]{64}<\/code>/g)];
    assert.equal(markers.length, 1, `${file} 必须且只能有一个 data-console-checksum 标记`);
  }
});

test('上一版本 Android 下载链接文件名与已发布资产记录一致（防日期写错导致 404）', () => {
  // 从仓库内已核验的发布记录中提取 Android 资产名（如 app-v2.4.2 -> nomoto-2026-12-21-v2.4.2.apk）
  const releaseDocs = [
    readFileSync(join(REPO, 'docs/2026-12-22-v242-release.md'), 'utf8'),
    readFileSync(join(REPO, 'docs/release-notes/2.5.0-assets.md'), 'utf8'),
    readFileSync(join(REPO, 'docs/release-notes/2.5.1-assets.md'), 'utf8'),
    readFileSync(join(REPO, 'docs/release-notes/2.5.2-assets.md'), 'utf8'),
    readFileSync(join(REPO, 'docs/release-notes/2.6.1-assets.md'), 'utf8'),
  ].join('\n');
  const assetsByTag = new Map();
  for (const m of releaseDocs.matchAll(/\|\s*Android[^|]*\|\s*`(app-v[\d.]+)`\s*\|\s*`([^`]+\.(?:apk|apk\.sha256))`\s*\|/g)) {
    const [, tag, file] = m;
    if (!assetsByTag.has(tag)) assetsByTag.set(tag, new Set());
    assetsByTag.get(tag).add(file);
  }
  assert.ok(assetsByTag.get('app-v2.4.2')?.size >= 2, '发布记录应包含 app-v2.4.2 的 APK 与校验文件资产名');
  assert.ok(assetsByTag.get('app-v2.5.0')?.size >= 2, '发布记录应包含 app-v2.5.0 的 APK 与校验文件资产名');

  assert.ok(assetsByTag.get('app-v2.5.1')?.size >= 2, '发布记录应包含 app-v2.5.1 的 APK 与校验文件资产名');

  assert.ok(assetsByTag.get('app-v2.5.2')?.size >= 2, '发布记录应包含 app-v2.5.2 的 APK 与校验文件资产名');

  assert.ok(assetsByTag.get('app-v2.6.1')?.size >= 2, '发布记录应包含 app-v2.6.1 的 APK 与校验文件资产名');

  for (const page of PAGES) {
    const html = readFileSync(page.path, 'utf8');
    const blocks = html.match(/(?:上一版本|Previous version)[\s\S]*?<\/p>/g) || [];
    const androidBlocks = blocks.filter(b => b.includes('app-v'));
    assert.ok(androidBlocks.length >= 1, `${page.lang} 应有 Android 上一版本区块`);
    for (const block of androidBlocks) {
      const links = [...block.matchAll(/href="([^"]+)"/g)]
        .map(m => m[1])
        .filter(href => href.startsWith(DL + 'app-v'))
        .map(href => href.slice(DL.length).match(/^(app-v(\d+(?:\.\d+)*))\/([^/]+)$/))
        .filter(Boolean);
      assert.ok(links.length >= 2, `${page.lang} 上一版本区块应有 APK 与校验文件链接`);
      for (const [, tag, ver, file] of links) {
        const known = assetsByTag.get(tag);
        assert.ok(known, `${page.lang} 上一版本引用了未核验发布记录的 tag：${tag}`);
        assert.ok(known.has(file), `${page.lang} 上一版本链接文件名不在已发布资产记录中：${file}（期望之一：${[...known].join(', ')}）`);
        assert.ok(file.includes(`-v${ver}.apk`), `${page.lang} 链接文件名版本号应与目录 tag 一致：${file}`);
      }
    }
  }
});

test('两页首屏下载按钮版本与 softwareVersion 一致', () => {
  for (const file of [SITE_HTML, SITE_HTML_EN]) {
    const html = readFileSync(file, 'utf8');
    const version = html.match(/"softwareVersion": "([\d.]+)"/)[1];
    assert.equal(html.match(/class="primary" href="#download">[^<]*[（(]v([\d.]+)[）)]/)?.[1], version);
  }
});

test('两页事实一致：版本、下载直链、SHA-256 与统计属性完全相同', () => {
  const zh = readFileSync(SITE_HTML, 'utf8');
  const en = readFileSync(SITE_HTML_EN, 'utf8');
  const facts = html => ({
    dl: [...html.matchAll(/href="(https:\/\/dl\.nomoto\.socialmore\.net\/[^"]+)"/g)].map(m => m[1]),
    sha: [...html.matchAll(/<code[^>]*>([0-9a-f]{64})<\/code>/g)].map(m => m[1]),
    stats: [...html.matchAll(/data-stat="([a-z]+)">([^<]*)</g)].map(m => `${m[1]}=${m[1] === 'updated' ? '' : m[2]}`),
    version: JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])['@graph'][0].softwareVersion,
  });
  assert.deepEqual(facts(en), facts(zh));
});

test('robots.txt / sitemap.xml / llms.txt：允许主流爬虫、收录两页、列出两页且无 no more laptop', () => {
  const robots = readFileSync(join(SITE_DIR, 'robots.txt'), 'utf8');
  for (const bot of ['Baiduspider', 'Bytespider', 'Sogou web spider', '360Spider', 'Googlebot', 'Bingbot']) {
    assert.match(robots, new RegExp(`User-agent: ${bot}\\nAllow: /`));
  }
  assert.doesNotMatch(robots, /Disallow: \/\s*$/m);
  assert.match(robots, /^Sitemap: https:\/\/nomoto\.socialmore\.net\/sitemap\.xml$/m);

  const sitemap = readFileSync(join(SITE_DIR, 'sitemap.xml'), 'utf8');
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  assert.deepEqual(locs, ['https://nomoto.socialmore.net/', 'https://nomoto.socialmore.net/en.html', 'https://nomoto.socialmore.net/harness.html', 'https://nomoto.socialmore.net/why-nomoto-vs-orca.html']);
  assert.equal((sitemap.match(/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/g) || []).length, 4);

  const llms = readFileSync(join(SITE_DIR, 'llms.txt'), 'utf8');
  assert.ok(llms.includes('https://nomoto.socialmore.net/') && llms.includes('https://nomoto.socialmore.net/en.html'));
  assert.ok(llms.includes('https://nomoto.socialmore.net/harness.html'));
  assert.match(llms, /ADE \(Agent Development Environment/);
  assert.ok(llms.includes('no more tool'));
  assert.ok(llms.includes(`v${CURRENT_VERSION}`));
  for (const file of [robots, sitemap, llms]) {
    assert.doesNotMatch(file, /no more laptop/i);
    assert.deepEqual(scanSensitiveText(file, 'site-seo-file'), []);
  }
});

test('长文页：可独立索引、回链产品页与 GitHub、无脚本与敏感信息', () => {
  const html = readFileSync(join(SITE_DIR, 'harness.html'), 'utf8');
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/nomoto\.socialmore\.net\/harness\.html">/);
  assert.match(html, /<h1>[^<]*NoMoTo<\/h1>/);
  assert.ok(html.includes('Harness 之上的 Harness'));
  assert.equal((html.match(/<script\b/g) || []).length, 1, '只允许 1 个 JSON-LD <script>');
  assert.match(html, /"@type": "Article"/);
  assert.match(html, /"https:\/\/nomoto\.socialmore\.net\/#software"/);
  assert.ok(html.includes('href="/"'), '必须回链产品介绍页');
  assert.ok(
    [...html.matchAll(/href="([^"]+)"/g)].some((m) => m[1] === 'https://github.com/halfmoon82/nomoto'),
    '必须给出 GitHub 入口',
  );
  assert.ok(html.includes('macOS'), '必须提到 macOS 客户端');
  assert.doesNotMatch(html, /no more laptop/i);
  assert.deepEqual(scanSensitiveText(html, 'site-article'), []);
});

test('冻结设计基线主/备 verifier（public-landing-summary）在实现页上通过', async t => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  for (const run of [verifyDesign, verifyDesignFallback]) {
    const evDir = mkdtempSync(join(tmpdir(), 'landing-design-ev-'));
    t.after(() => rmSync(evDir, { recursive: true, force: true }));
    const res = await run({
      mode: 'verify',
      worktree: REPO,
      evidenceDir: evDir,
      contract: { surfaceIds: ['public-landing-summary'] },
      designBaseline: { manifest },
    });
    assert.equal(res.ok, true, JSON.stringify(res.checks.filter(c => !c.ok), null, 2));
    // 实现页已落地：采集源必须是实现页而不是批准预览
    for (const capture of res.captures || []) assert.match(capture.source, /^scripts\/lib\/nomoto-site\/(index|en)\.html$/);
  }
});

test('统计运行时替换只换 .stats-bar 内部，成对标记与页面其余部分保持不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'landing-stats-'));
  try {
    for (const src of [SITE_HTML, SITE_HTML_EN]) {
      const out = join(dir, 'out.html');
      updateLandingPageStats({ htmlPath: src, outPath: out, summary: { connected: true, uniqueIps: 42, coverageStart: '2026-12-11T00:00:00.000Z', coverageEnd: '2026-12-12T01:00:00.000Z', updatedAt: '2026-12-12T01:05:00.000Z' } });
      const before = readFileSync(src, 'utf8');
      const after = readFileSync(out, 'utf8');
      assert.match(after, /<!-- STATS:BEGIN -->\s*<div class="stats-bar"[\s\S]*?<\/div>\s*<!-- STATS:END -->/);
      const strip = html => html.replace(/<!-- STATS:BEGIN -->[\s\S]*?<!-- STATS:END -->/, '');
      assert.equal(strip(after), strip(before), '统计替换不得改动标记外内容');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('禁 JS 与三视口（1440x900 / 768x1024 / 390x844）渲染：中英两页无横向溢出，十段、FAQ、对比表、演示位完整', { skip: browserSkip }, async t => {
  const browser = await chromium.launch({
    headless: true,
    ...(browserExecutable ? { executablePath: browserExecutable } : {}),
  });
  t.after(async () => { await browser.close(); });

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
  ]) {
    const context = await browser.newContext({ viewport, javaScriptEnabled: false });
    const page = await context.newPage();
    for (const file of [SITE_HTML, SITE_HTML_EN]) {
      await page.goto(pathToFileURL(file).href);
      // 注意：javaScriptEnabled: false 下 page.evaluate 仍由 CDP 执行，用于只读核验禁 JS 首屏 DOM 与布局宽度
      const metrics = await page.evaluate(() => ({
        innerWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        sectionCount: document.querySelectorAll('main > section').length,
        faqCount: document.querySelectorAll('details.faq-item').length,
        tableRegions: document.querySelectorAll('.table-wrap[tabindex="0"]').length,
        demoCount: document.querySelectorAll('#clients .demo-card').length,
        sessionCount: document.querySelectorAll('#mechanisms .session-card').length,
        statsText: document.querySelector('.stats-bar')?.textContent || '',
        starHref: document.querySelector('a.star-btn')?.getAttribute('href') || '',
      }));
      const label = `${file.endsWith('en.html') ? 'en' : 'zh'} ${viewport.width}x${viewport.height}`;
      assert.ok(metrics.docScrollWidth <= metrics.innerWidth, `${label} 出现横向溢出: ${metrics.docScrollWidth} > ${metrics.innerWidth}`);
      assert.equal(metrics.sectionCount, 10, label);
      assert.equal(metrics.faqCount, 10, label);
      assert.equal(metrics.tableRegions, 2, label);
      assert.equal(metrics.demoCount, 3, label);
      assert.equal(metrics.sessionCount, 3, label);
      assert.match(metrics.statsText, /1,284/);
      assert.equal(metrics.starHref, 'https://github.com/halfmoon82/nomoto');
    }
    await context.close();
  }
});
