#!/usr/bin/env node
// 可复现的 App 图标素材生成器（Issue #516）。
// 唯一图形来源是仓库里的 mobile/app/www/icon.svg（深绿 #0f3d2e 底 + A 字形）：
//   1) 用 Playwright 把 icon.svg 渲染成高分辨率母版 PNG（方形 / 圆形 / adaptive 前景）；
//   2) 用 macOS 自带 sips 等比缩放到各密度，写入 mobile/app/native/res/mipmap-*；
// 生成物（各密度 PNG）提交入库，构建期由 build-apk.mjs 覆盖进生成的 android 工程。
// 不引入任何外部来源二进制，也不联网拉素材。仅本机开发时运行一次即可。
//
// 用法：node mobile/app/scripts/gen-app-icons.mjs
// 若 Playwright 不在默认解析路径（例如在 git worktree 中运行），可设置
//   PLAYWRIGHT_BASE=/path/to/node_modules   （该目录下需有 playwright 包）。
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(here, '..');
const ICON_SVG = path.join(APP, 'www', 'icon.svg');
const RES = path.join(APP, 'native', 'res');

// 各密度目标：mdpi 48 / hdpi 72 / xhdpi 96 / xxhdpi 144 / xxxhdpi 192（legacy 与 round）。
const DENSITIES = [
  ['mdpi', 48],
  ['hdpi', 72],
  ['xhdpi', 96],
  ['xxhdpi', 144],
  ['xxxhdpi', 192],
];
// adaptive 前景按 108dp 画布：mdpi=108 … xxxhdpi=432。
const FG_DENSITIES = [
  ['mdpi', 108],
  ['hdpi', 162],
  ['xhdpi', 216],
  ['xxhdpi', 324],
  ['xxxhdpi', 432],
];

// adaptive 前景安全区 ~66%：把 icon.svg 里 A 的包围盒（高 116、宽 108，居中于 96,96）
// 等比缩放到 108dp 画布的 66%（高 ~71.3dp），再居中。
const A_PATH = 'M96 38 150 154h-24l-11-25H77l-11 25H42L96 38Zm0 42-14 33h28l-14-33Z';
const SAFE_SCALE = (108 * 0.66) / 116; // ≈ 0.6145

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch (err) {
    const base = process.env.PLAYWRIGHT_BASE;
    if (base) {
      try {
        const req = createRequire(path.join(base, 'index.js'));
        const resolved = req.resolve('playwright');
        return await import(pathToFileURL(resolved).href);
      } catch (err2) {
        throw new Error(`无法加载 playwright：${err.message}；PLAYWRIGHT_BASE 解析失败：${err2.message}`);
      }
    }
    throw new Error(`${err.message}\nPlaywright 不可用。请在本机安装 playwright（npm i -D playwright && npx playwright install chromium），或设置 PLAYWRIGHT_BASE 指向含 playwright 的 node_modules 后重跑。`);
  }
}

function svgToHtml(svg, { square = 768, circle = false, foreground = false } = {}) {
  if (foreground) {
    const svgFg = `<svg xmlns="http://www.w3.org/2000/svg" width="${square}" height="${square}" viewBox="0 0 108 108">`
      + `<g transform="translate(54 54) scale(${SAFE_SCALE.toFixed(4)}) translate(-96 -96)">`
      + `<path d="${A_PATH}" fill="#FFFFFF" fill-rule="evenodd"/></g></svg>`;
    return `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent}#t{width:${square}px;height:${square}px}</style><div id="t">${svgFg}</div>`;
  }
  // 把 icon.svg 设成满铺：去掉固定尺寸属性，注入 width/height=100%。
  const inline = svg
    .replace(/<svg\b([^>]*)>/, (m, attrs) => `<svg ${attrs.replace(/\s(width|height)="[^"]*"/g, '')} width="100%" height="100%" preserveAspectRatio="xMidYMid meet">`);
  const clip = circle ? 'border-radius:50%;overflow:hidden;' : '';
  return `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent}#t{width:${square}px;height:${square}px;${clip}}</style><div id="t">${inline}</div>`;
}

async function renderPng(page, html, out, size) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(html, { waitUntil: 'load' });
  const el = await page.$('#t');
  await el.screenshot({ path: out, omitBackground: true });
}

function sipsResize(src, dst, px) {
  const r = spawnSync('sips', ['-z', String(px), String(px), src, '--out', dst], { encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    throw new Error(`sips 缩放失败 ${path.basename(dst)}：${r.error?.message || r.stderr || r.status}`);
  }
}

async function main() {
  const svg = readFileSync(ICON_SVG, 'utf8');
  const { chromium } = await loadPlaywright();
  let browser;
  let tmp;
  try {
    browser = await chromium.launch();
    tmp = mkdtempSync(path.join(APP, 'scripts', '.icons-'));
    const page = await browser.newPage({ deviceScaleFactor: 1 });

    // 母版：方形 full icon 768px、圆形 round icon 768px、adaptive 前景 864px。
    const masterFull = path.join(tmp, 'full.png');
    const masterRound = path.join(tmp, 'round.png');
    const masterFg = path.join(tmp, 'foreground.png');
    await renderPng(page, svgToHtml(svg, { square: 768 }), masterFull, 768);
    await renderPng(page, svgToHtml(svg, { square: 768, circle: true }), masterRound, 768);
    await renderPng(page, svgToHtml(svg, { square: 864, foreground: true }), masterFg, 864);

    for (const [density, px] of DENSITIES) {
      const dir = path.join(RES, `mipmap-${density}`);
      mkdirSync(dir, { recursive: true });
      sipsResize(masterFull, path.join(dir, 'ic_launcher.png'), px);
      sipsResize(masterRound, path.join(dir, 'ic_launcher_round.png'), px);
      console.log(`[icons] mipmap-${density}/ic_launcher(.png / _round.png) ${px}px`);
    }
    for (const [density, px] of FG_DENSITIES) {
      const dir = path.join(RES, `mipmap-${density}`);
      mkdirSync(dir, { recursive: true });
      sipsResize(masterFg, path.join(dir, 'ic_launcher_foreground.png'), px);
      console.log(`[icons] mipmap-${density}/ic_launcher_foreground.png ${px}px`);
    }
  } finally {
    if (browser) await browser.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
  console.log('[icons] 完成：native/res 下各密度图标已更新。');
}

main().catch((err) => {
  console.error(`[icons] 生成失败：${err.message}`);
  process.exit(1);
});
