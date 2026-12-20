#!/usr/bin/env node
// 可复现的 App 图标素材生成器：唯一母版为鸿蒙已入库的定稿闭合 O 环新 Logo（#1239）：
//   harmony/AppScope/resources/base/media/app_icon.png（1024×1024，只读，不改母版目录）。
// design:launcher-icons-original
//   1) 各密度 legacy / round：由定稿母版等比缩放生成；
//   2) adaptive 前景（108dp 画布）：母版缩至 72% 居中并保留透明外边距，避免被系统圆形遮罩裁掉闭合 O 环；
//   3) 通知小图标：从定稿母版提取蓝/黄 Logo 单色剪影（白底与浅灰网格透明）；
//   4) www/icon.svg 内嵌 192px 定稿图标（App 顶栏、网页控制台 favicon 与鸿蒙打包共用）。
// 仅本机开发时运行一次，生成物提交入库。
//
// 用法：node mobile/app/scripts/gen-app-icons.mjs
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePngRgba, encodePngRgba } from '../../../desktop/scripts/gen-mac-icons.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(here, '..');
const ROOT = path.resolve(APP, '..', '..');
export const MASTER_ICON = path.join(ROOT, 'harmony', 'AppScope', 'resources', 'base', 'media', 'app_icon.png');
const RES = path.join(APP, 'native', 'res');
const ICON_SVG = path.join(APP, 'www', 'icon.svg');

export const LEGACY = [['mdpi', 48], ['hdpi', 72], ['xhdpi', 96], ['xxhdpi', 144], ['xxxhdpi', 192]];
export const ROUND = LEGACY;
export const FOREGROUND = [['mdpi', 108], ['hdpi', 162], ['xhdpi', 216], ['xxhdpi', 324], ['xxxhdpi', 432]];
// 通知小图标：hdpi 36px（24dp），drawable/ 放同一张 36px 作兜底，其余密度等比缩放。
export const STAT = { hdpi: 36, densities: [['mdpi', 24], ['hdpi', 36], ['xhdpi', 48], ['xxhdpi', 72], ['xxxhdpi', 96]] };
const FOREGROUND_SCALE = 0.72;
const SVG_SIZE = 192;

function sipsResize(from, to, px) {
  const r = spawnSync('sips', ['-z', String(px), String(px), from, '--out', to], { encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`sips 缩放失败 ${path.basename(to)}：${r.error?.message || r.stderr || r.status}`);
}

function writeTarget(target, buffer) {
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, buffer);
}

// Android 8+ adaptive icon 只保证中央 66/108 圆形可视区；母版缩至 72% 居中，防止闭合 O 环被遮罩裁掉。
function writeAdaptiveForeground(density, px) {
  const inner = Math.round(px * FOREGROUND_SCALE);
  const workDir = mkdtempSync(path.join(tmpdir(), 'nomoto-fg-'));
  try {
    const scaledPath = path.join(workDir, 'scaled.png');
    sipsResize(MASTER_ICON, scaledPath, inner);
    const scaled = decodePngRgba(scaledPath);
    const rgba = Buffer.alloc(px * px * 4);
    const off = Math.floor((px - inner) / 2);
    for (let y = 0; y < inner; y += 1) {
      const srcStart = y * inner * 4;
      rgba.set(scaled.rgba.subarray(srcStart, srcStart + inner * 4), ((off + y) * px + off) * 4);
    }
    writeTarget(path.join(RES, `mipmap-${density}`, 'ic_launcher_foreground.png'), encodePngRgba({ width: px, height: px, rgba }));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// 通知小图标由系统按 alpha 通道着色：蓝/黄 Logo 的色度远高于白底、浅灰网格与投影，提取为单色剪影。
function writeStatIcon(density, px) {
  const workDir = mkdtempSync(path.join(tmpdir(), 'nomoto-stat-'));
  try {
    const scaledPath = path.join(workDir, 'scaled.png');
    sipsResize(MASTER_ICON, scaledPath, px);
    const { width, height, rgba } = decodePngRgba(scaledPath);
    const out = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
      const r = rgba[i * 4];
      const g = rgba[i * 4 + 1];
      const b = rgba[i * 4 + 2];
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      const alpha = Math.max(0, Math.min(255, Math.round((chroma - 18) * 6)));
      const dst = i * 4;
      out[dst] = 255;
      out[dst + 1] = 255;
      out[dst + 2] = 255;
      out[dst + 3] = alpha;
    }
    writeTarget(path.join(RES, `drawable-${density}`, 'ic_stat_autoloop.png'), encodePngRgba({ width, height, rgba: out }));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function putScaled(dir, file, px) {
  const target = path.join(RES, dir, file);
  mkdirSync(path.dirname(target), { recursive: true });
  sipsResize(MASTER_ICON, target, px);
  console.log(`[icons] ${dir}/${file} ${px}px ← app_icon.png 等比缩放`);
}

function main() {
  if (!existsSync(MASTER_ICON)) throw new Error(`缺少定稿母版 ${MASTER_ICON}`);

  for (const [density, px] of LEGACY) putScaled(`mipmap-${density}`, 'ic_launcher.png', px);
  for (const [density, px] of ROUND) putScaled(`mipmap-${density}`, 'ic_launcher_round.png', px);
  for (const [density, px] of FOREGROUND) {
    writeAdaptiveForeground(density, px);
    console.log(`[icons] mipmap-${density}/ic_launcher_foreground.png ${px}px ← app_icon.png 72% 居中安全区`);
  }

  for (const [density, px] of STAT.densities) {
    writeStatIcon(density, px);
    console.log(`[icons] drawable-${density}/ic_stat_autoloop.png ${px}px ← app_icon.png 单色剪影`);
  }
  // drawable/ 兜底放 hdpi 36px 同图；旧深绿 A 矢量通知图标同名，必须移除避免冲突。
  writeTarget(path.join(RES, 'drawable', 'ic_stat_autoloop.png'), readFileSync(path.join(RES, 'drawable-hdpi', 'ic_stat_autoloop.png')));
  rmSync(path.join(RES, 'drawable', 'ic_stat_autoloop.xml'), { force: true });

  const workDir = mkdtempSync(path.join(tmpdir(), 'nomoto-svg-'));
  try {
    const scaledPath = path.join(workDir, 'icon-192.png');
    sipsResize(MASTER_ICON, scaledPath, SVG_SIZE);
    const b64 = readFileSync(scaledPath).toString('base64');
    writeFileSync(ICON_SVG, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SVG_SIZE} ${SVG_SIZE}" role="img" aria-label="NoMoTo">\n  <image width="${SVG_SIZE}" height="${SVG_SIZE}" href="data:image/png;base64,${b64}"/>\n</svg>\n`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  console.log('[icons] www/icon.svg ← app_icon.png 192px');
  console.log('[icons] 完成：图标已按定稿闭合 O 环新 Logo 重新生成。');
}

try { main(); } catch (err) { console.error(`[icons] 生成失败：${err.message}`); process.exit(1); }
