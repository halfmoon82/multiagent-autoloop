import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { verify as verifyDesign } from '../docs/design/2026-12-11-dual-release-landing/verifiers/dual-release-landing.verify.mjs';
import { updateLandingPageStats } from '../scripts/lib/oss-download-stats.mjs';
import { scanSensitiveText } from '../scripts/release.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SITE_HTML = join(REPO, 'scripts/lib/nomoto-site/index.html');
const MANIFEST_PATH = join(REPO, 'docs/design/2026-12-11-dual-release-landing/design-manifest.json');
// 落地页主下载入口必须与仓库当前版本一致：版本号取自 package.json，
// 否则页面停在上一版本时，「上一版本」归档链接会让写死旧版本的断言继续通过。
const CURRENT_VERSION = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;
const CURRENT_VERSION_RE = CURRENT_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const SYSTEM_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const hasBundledChromium = (() => {
  try { return existsSync(chromium.executablePath()); }
  catch { return false; }
})();
const browserExecutable = hasBundledChromium ? undefined : (existsSync(SYSTEM_CHROME) ? SYSTEM_CHROME : null);
const browserSkip = browserExecutable === null ? '未安装 Playwright Chromium 或系统 Chrome，跳过多视口浏览器回归' : false;

test('公开落地页 JSON-LD、十段式 GEO/SEO 骨架、OSS 同源下载直链、GitHub 打星与脱敏零泄露', async t => {
  assert.equal(existsSync(SITE_HTML), true, '缺少固化落地页 scripts/lib/nomoto-site/index.html');
  const html = readFileSync(SITE_HTML, 'utf8');

  // 1) 零可执行脚本与内联事件：仅允许 1 段 application/ld+json 结构化数据，禁 JS 直出完整内容
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1, '只允许包含 1 个 JSON-LD <script> 块，禁止植入可执行 JS 或遥测脚本');
  assert.match(scripts[0][1], /type=["']application\/ld\+json["']/i);
  assert.doesNotMatch(html, /\bon(?:click|load|error|submit|mouseover)\s*=/i);

  // 2) JSON-LD SoftwareApplication + 8 问 FAQPage 完整性
  const ld = JSON.parse(scripts[0][2]);
  assert.equal(ld['@context'], 'https://schema.org');
  assert.ok(Array.isArray(ld['@graph']));
  const software = ld['@graph'].find(item => item['@type'] === 'SoftwareApplication');
  const faq = ld['@graph'].find(item => item['@type'] === 'FAQPage');
  assert.ok(software, '缺少 SoftwareApplication JSON-LD');
  assert.equal(software.name, 'NoMoTo');
  assert.equal(software.url, 'https://nomoto.socialmore.net/');
  assert.equal(software.codeRepository, 'https://github.com/halfmoon82/multiagent-autoloop');
  assert.equal(software.softwareVersion, CURRENT_VERSION, `JSON-LD softwareVersion 必须等于 package.json 版本 ${CURRENT_VERSION}`);
  assert.ok(faq && Array.isArray(faq.mainEntity), '缺少 FAQPage JSON-LD');
  assert.equal(faq.mainEntity.length, 8, 'JSON-LD FAQPage 必须包含完整 8 问');
  for (const q of faq.mainEntity) {
    assert.equal(q['@type'], 'Question');
    assert.ok(q.name && q.acceptedAnswer?.['@type'] === 'Answer' && q.acceptedAnswer?.text?.length > 20);
  }

  // 3) 十段式 section、无障碍对比表、OSS 主下载直链、GitHub 备用与打星按钮
  const sections = [...html.matchAll(/<section\b[^>]*>/gi)];
  assert.equal(sections.length, 10, '正文必须完整包含十段式 <section> 骨架');
  const faqDetails = [...html.matchAll(/<details\s+class=["']faq-item["']/gi)];
  assert.equal(faqDetails.length, 8, 'FAQ 区必须包含与 JSON-LD 一一对应的 8 条 <details>');
  assert.match(html, /class="table-wrap"[^>]*tabindex="0"/);
  // 主下载入口（控制台 / Android / macOS）与安装文档必须指向 package.json 当前版本
  assert.match(html, new RegExp(`下载正式版本（v${CURRENT_VERSION_RE}）`, 'u'), '首屏下载按钮文案必须标出当前版本');
  assert.match(html, new RegExp(`href="releases/v${CURRENT_VERSION_RE}/multiagent-autoloop-${CURRENT_VERSION_RE}\\.tar\\.gz"`), '控制台 tar.gz 主链接未指向当前版本');
  assert.match(html, new RegExp(`href="releases/v${CURRENT_VERSION_RE}/SHA256SUMS-${CURRENT_VERSION_RE}"`), '控制台 SHA-256 主链接未指向当前版本');
  assert.match(html, new RegExp(`href="releases/v${CURRENT_VERSION_RE}/manifest\\.json"`), '控制台 manifest.json 未指向当前版本');
  assert.match(html, new RegExp(`href="releases/v${CURRENT_VERSION_RE}/playbook\\.md"`), '安装手册未指向当前版本');
  assert.match(html, new RegExp(`href="releases/v${CURRENT_VERSION_RE}/nomoto-install-docs-${CURRENT_VERSION_RE}\\.zip"`), '整套安装文档 zip 未指向当前版本');
  assert.match(html, new RegExp(`href="releases/app-v${CURRENT_VERSION_RE}/nomoto-\\d{4}-\\d{2}-\\d{2}-v${CURRENT_VERSION_RE}\\.apk"`), 'Android APK 主链接未指向当前版本');
  assert.match(html, new RegExp(`href="releases/app-v${CURRENT_VERSION_RE}/nomoto-\\d{4}-\\d{2}-\\d{2}-v${CURRENT_VERSION_RE}\\.apk\\.sha256"`), 'Android APK 校验文件主链接未指向当前版本');
  assert.match(html, new RegExp(`href="releases/desktop-v${CURRENT_VERSION_RE}/NoMoTo-${CURRENT_VERSION_RE}-macOS-arm64\\.dmg"`), 'macOS DMG 主链接未指向当前版本');
  assert.match(html, new RegExp(`href="releases/desktop-v${CURRENT_VERSION_RE}/NoMoTo-${CURRENT_VERSION_RE}-macOS-arm64\\.dmg\\.sha256"`), 'macOS DMG 校验文件主链接未指向当前版本');
  for (const tag of [`v${CURRENT_VERSION}`, `app-v${CURRENT_VERSION}`, `desktop-v${CURRENT_VERSION}`]) {
    assert.ok(html.includes(`https://github.com/halfmoon82/multiagent-autoloop/releases/tag/${tag}`), `GitHub 备用与发布说明缺少当前版本 tag 链接：${tag}`);
  }
  // 页脚保留的「上一版本」归档入口（版本号随发版滚动，不写死具体版本）
  assert.match(html, /上一版本 v\d+\.\d+\.\d+[：:]/);
  assert.match(html, /href="releases\/v\d+\.\d+\.\d+\/multiagent-autoloop-\d+\.\d+\.\d+\.tar\.gz"/);
  assert.match(html, /https:\/\/github\.com\/halfmoon82\/multiagent-autoloop/);
  assert.match(html, /★\s*在 GitHub 打星/);
  assert.match(html, /OSS 独立下载统计暂未启用/);
  assert.match(html, /https:\/\/nomoto\.socialmore\.net\//);

  // 4) 严格脱敏扫描：0 凭据/本机路径、0 内部截图（仅允许 1 个官方品牌标志图标）、0 私有目录或演讲备忘残留
  assert.deepEqual(scanSensitiveText(html, 'index.html'), []);
  const imgs = [...html.matchAll(/<img\b[^>]*>/gi)];
  assert.equal(imgs.length, 1, '除品牌标志外禁止混入任何内部真实会话截图');
  assert.match(imgs[0][0], /alt="NoMoTo 标志"/);
  for (const forbidden of [/演讲备忘/, /speaker[-_ ]?notes/i, /\.agent-autoloop\//, /192\.168\.\d+\.\d+/, /10\.\d+\.\d+\.\d+/]) {
    assert.doesNotMatch(html, forbidden, `脱敏扫描命中禁止项: ${forbidden}`);
  }

  // 5) 冻结设计基线主 verifier（surfaceIds: ["public-landing-summary"]）通过
  const evDir = mkdtempSync(join(tmpdir(), 'landing-design-ev-'));
  t.after(() => rmSync(evDir, { recursive: true, force: true }));
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  const res = await verifyDesign({
    mode: 'verify',
    worktree: REPO,
    evidenceDir: evDir,
    contract: { surfaceIds: ['public-landing-summary'] },
    designBaseline: { manifest },
  });
  assert.equal(res.ok, true, JSON.stringify(res.checks, null, 2));
});

test('禁 JS 与三视口（1440x900 / 768x1024 / 390x844）渲染：无横向页面溢出，十段内容与统计双状态完整可读', { skip: browserSkip }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'landing-viewport-'));
  const activeCopy = join(dir, 'active.html');
  updateLandingPageStats({
    htmlPath: SITE_HTML,
    outPath: activeCopy,
    summary: {
      connected: true,
      uniqueIps: 42,
      coverageStart: '2026-12-11T00:00:00.000Z',
      coverageEnd: '2026-12-12T01:00:00.000Z',
      updatedAt: '2026-12-12T01:05:00.000Z',
    },
  });

  const browser = await chromium.launch({
    headless: true,
    ...(browserExecutable ? { executablePath: browserExecutable } : {}),
  });
  t.after(async () => {
    await browser.close();
    rmSync(dir, { recursive: true, force: true });
  });

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
  ]) {
    const context = await browser.newContext({ viewport, javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto(pathToFileURL(SITE_HTML).href);
    // 注意：javaScriptEnabled: false 下 page.evaluate 仍由 CDP 执行，用于只读核验禁 JS 首屏 DOM 与布局宽度
    const metrics = await page.evaluate(() => ({
      innerWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      sectionCount: document.querySelectorAll('main > section').length,
      faqCount: document.querySelectorAll('details.faq-item').length,
      hasTableRegion: Boolean(document.querySelector('.table-wrap[tabindex="0"]')),
      statsText: document.querySelector('.stats-bar')?.textContent || '',
      starHref: document.querySelector('a.star-btn')?.getAttribute('href') || '',
    }));
    assert.ok(metrics.docScrollWidth <= metrics.innerWidth, `${viewport.width}x${viewport.height} 出现横向溢出: ${metrics.docScrollWidth} > ${metrics.innerWidth}`);
    assert.equal(metrics.sectionCount, 10);
    assert.equal(metrics.faqCount, 8);
    assert.equal(metrics.hasTableRegion, true);
    assert.match(metrics.statsText, /暂未启用/);
    assert.equal(metrics.starHref, 'https://github.com/halfmoon82/multiagent-autoloop');

    await page.goto(pathToFileURL(activeCopy).href);
    const activeStats = await page.evaluate(() => document.querySelector('.stats-bar')?.textContent || '');
    assert.match(activeStats, /42/);
    assert.match(activeStats, /2026-12-11 至 2026-12-12/);
    await context.close();
  }
});
