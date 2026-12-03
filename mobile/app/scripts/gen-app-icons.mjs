#!/usr/bin/env node
// 可复现的 App 图标素材生成器：图标来源是设计基线里的 15 个原图标 PNG（取自 nomoto-release-2026-11-25.apk），
// 不再渲染深绿 A 字标。
// design:launcher-icons-original
//   1) 各密度 legacy / round / adaptive 前景、通知小图标：有对应尺寸的原图标就逐字节复制；
//   2) 原图标缺该尺寸（mdpi 圆形、通知小图标的其余密度）时，用同一张原图等比缩放（macOS sips）；
//   3) www/icon.svg 内嵌 192px 原图标（两端顶栏共用，仍走既有的 /mobile/icon.svg 路由）。
// 原图标只读，不改基线目录。仅本机开发时运行一次，生成物提交入库。
//
// 用法：node mobile/app/scripts/gen-app-icons.mjs
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(here, '..');
const ROOT = path.resolve(APP, '..', '..');
export const ORIGINALS = path.join(ROOT, 'docs', 'design', '2026-12-03-app-parity-fixes-baseline', 'assets', 'original-icons');
const RES = path.join(APP, 'native', 'res');
const ICON_SVG = path.join(APP, 'www', 'icon.svg');

// 原图标与用途的对应（按尺寸 + 外形：圆形图标四角透明、方形图标带圆角底）。
export const LEGACY = [['mdpi', 'old-9w.png', 48], ['hdpi', 'old-yn.png', 72], ['xhdpi', 'old-FS.png', 96], ['xxhdpi', 'old-RJ.png', 144], ['xxxhdpi', 'old-o-.png', 192]];
export const ROUND = [['mdpi', null, 48], ['hdpi', 'old-8c.png', 72], ['xhdpi', 'old-wb.png', 96], ['xxhdpi', 'old-fO.png', 144], ['xxxhdpi', 'old-Gc.png', 192]];
export const FOREGROUND = [['mdpi', 'old-QZ.png', 108], ['hdpi', 'old-zr.png', 162], ['xhdpi', 'old-Em.png', 216], ['xxhdpi', 'old-Lf.png', 324], ['xxxhdpi', 'old-as.png', 432]];
// 通知小图标：原图只有 36px（24dp@hdpi），其余密度由它等比缩放；drawable/ 放同一张 36px 作兜底。
export const STAT = { original: 'old-Tr.png', hdpi: 36, scaled: [['mdpi', 24], ['xhdpi', 48], ['xxhdpi', 72], ['xxxhdpi', 96]] };
// 缺尺寸的圆形图标（mdpi 48）从同密度最大的圆形原图缩放。
const ROUND_SCALE_SOURCE = 'old-Gc.png';
const SVG_SOURCE = 'old-o-.png';

const src = name => {
  const file = path.join(ORIGINALS, name);
  if (!existsSync(file)) throw new Error(`缺少原图标 ${name}（${ORIGINALS}）`);
  return file;
};

function sipsResize(from, to, px) {
  const r = spawnSync('sips', ['-z', String(px), String(px), from, '--out', to], { encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`sips 缩放失败 ${path.basename(to)}：${r.error?.message || r.stderr || r.status}`);
}

function put(name, dir, file, px, note) {
  const out = path.join(RES, dir);
  mkdirSync(out, { recursive: true });
  const target = path.join(out, file);
  if (name) copyFileSync(src(name), target);
  else sipsResize(src(note.from), target, px);
  console.log(`[icons] ${dir}/${file} ${px}px ${name ? `← ${name}` : `← ${note.from} 等比缩放`}`);
}

function main() {
  for (const [density, name, px] of LEGACY) put(name, `mipmap-${density}`, 'ic_launcher.png', px);
  for (const [density, name, px] of ROUND) put(name, `mipmap-${density}`, 'ic_launcher_round.png', px, { from: ROUND_SCALE_SOURCE });
  for (const [density, name, px] of FOREGROUND) put(name, `mipmap-${density}`, 'ic_launcher_foreground.png', px);

  put(STAT.original, 'drawable', 'ic_stat_autoloop.png', STAT.hdpi);
  put(STAT.original, 'drawable-hdpi', 'ic_stat_autoloop.png', STAT.hdpi);
  for (const [density, px] of STAT.scaled) put(null, `drawable-${density}`, 'ic_stat_autoloop.png', px, { from: STAT.original });
  // 旧的深绿 A 矢量通知图标与之同名，必须移除，否则同目录下两种格式冲突。
  rmSync(path.join(RES, 'drawable', 'ic_stat_autoloop.xml'), { force: true });

  const b64 = readFileSync(src(SVG_SOURCE)).toString('base64');
  writeFileSync(ICON_SVG, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192" role="img" aria-label="NoMoTo">\n  <image width="192" height="192" href="data:image/png;base64,${b64}"/>\n</svg>\n`);
  console.log('[icons] www/icon.svg ← ' + SVG_SOURCE);
  console.log('[icons] 完成：图标已按原图标重新生成。');
}

try { main(); } catch (err) { console.error(`[icons] 生成失败：${err.message}`); process.exit(1); }
