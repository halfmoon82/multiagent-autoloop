#!/usr/bin/env node
// 官方 macOS 图标生成器（Spec §2.6）：
// 1) 默认从鸿蒙已入库的定稿闭合 O 环新 Logo（harmony/AppScope/resources/base/media/app_icon.png）生成 Mac 图标：
//    若母版为满幅不透明白底正方形（无透明外留白），按 macOS 圆角比例补透明圆角通道；若自带透明外留白则自动裁边；
//    统一经满幅无白底/无双层白框守门后生成 .icns 与 icon.png；
// 2) 从官方 old-Tr.png 生成透明单色菜单栏模板图标 trayTemplate.png (18x18) 与 trayTemplate@2x.png (36x36)。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { crc32, deflateSync, inflateSync } from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');
export const OFFICIAL_ORIGINALS_DIR = path.join(
  REPO_ROOT,
  'docs/design/2026-12-03-app-parity-fixes-baseline/assets/original-icons',
);
export const DEFAULT_APP_ICON_SOURCE = path.join(
  REPO_ROOT,
  'harmony/AppScope/resources/base/media/app_icon.png',
);
export const DEFAULT_TRAY_ICON_SOURCE = path.join(OFFICIAL_ORIGINALS_DIR, 'old-Tr.png');
export const DEFAULT_ICONS_OUT_DIR = path.join(DESKTOP_ROOT, 'build/icons');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICONSET_SPECS = Object.freeze([
  ['icon_16x16.png', 16],
  ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32],
  ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512],
  ['icon_512x512@2x.png', 1024],
]);

function readInputBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (typeof input === 'string' && input) {
    if (!existsSync(input)) throw new Error(`图标文件不存在：${input}`);
    return readFileSync(input);
  }
  throw new Error('无效的 PNG 输入');
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// shortcut: 仅解析非隔行（interlace=0）8/16-bit 标准 PNG, 若后续引入 Adam7 隔行源图再扩充解交织
export function decodePngRgba(input) {
  const buf = readInputBuffer(input);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('文件不是合法的 PNG 格式');
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idats = [];

  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    if (pos + 12 + len > buf.length) throw new Error(`PNG chunk 越界：${type}`);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }

  if (width <= 0 || height <= 0 || !idats.length) throw new Error('PNG 缺少有效图像尺寸或像素数据');
  if (interlace !== 0) throw new Error('不支持 Adam7 隔行扫描 PNG');
  if (bitDepth !== 8 && bitDepth !== 16) throw new Error(`不支持的 PNG 位深：${bitDepth}`);

  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 || colorType === 3 ? 1 : 0;
  if (!channels) throw new Error(`不支持的 PNG colorType：${colorType}`);

  const bytesPerSample = bitDepth / 8;
  const bpp = channels * bytesPerSample;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idats));
  if (raw.length < height * (stride + 1)) throw new Error('PNG 解压像素长度不足');

  const recon = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? recon[dstOff + x - bpp] : 0;
      const b = y > 0 ? recon[dstOff - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[dstOff - stride + x - bpp] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) pred = paethPredictor(a, b, c);
      else if (filter !== 0) throw new Error(`未知的 PNG 滤波器类型：${filter}`);
      recon[dstOff + x] = (raw[srcOff + x] + pred) & 0xff;
    }
  }

  const sampleAt = (pixelIndex, channelIndex) => recon[(pixelIndex * channels + channelIndex) * bytesPerSample];
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const dst = i * 4;
    if (colorType === 6) {
      rgba[dst] = sampleAt(i, 0);
      rgba[dst + 1] = sampleAt(i, 1);
      rgba[dst + 2] = sampleAt(i, 2);
      rgba[dst + 3] = sampleAt(i, 3);
    } else if (colorType === 2) {
      rgba[dst] = sampleAt(i, 0);
      rgba[dst + 1] = sampleAt(i, 1);
      rgba[dst + 2] = sampleAt(i, 2);
      rgba[dst + 3] = 255;
    } else if (colorType === 4) {
      const g = sampleAt(i, 0);
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = sampleAt(i, 1);
    } else if (colorType === 0) {
      const g = sampleAt(i, 0);
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = 255;
    } else if (colorType === 3) {
      if (!plte) throw new Error('索引色 PNG 缺少 PLTE 调色板');
      const idx = recon[i];
      rgba[dst] = plte[idx * 3] ?? 0;
      rgba[dst + 1] = plte[idx * 3 + 1] ?? 0;
      rgba[dst + 2] = plte[idx * 3 + 2] ?? 0;
      rgba[dst + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, bitDepth, colorType, rgba };
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body) >>> 0, 8 + data.length);
  return out;
}

export function encodePngRgba({ width, height, rgba }) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('encodePngRgba 宽高必须为正整数');
  }
  if (!Buffer.isBuffer(rgba) || rgba.length !== width * height * 4) {
    throw new Error('encodePngRgba 像素缓冲区长度与宽高不匹配');
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// 自动扫描高不透明度主体边界（剔除外围透明留白与半透明投影），保持圆角透明通道不铺任何白底。
export function cropTransparentOuterMargin(input, { alphaThreshold = 200 } = {}) {
  const { width, height, rgba } = decodePngRgba(input);
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const alpha = rgba[(y * width + x) * 4 + 3];
      if (alpha >= alphaThreshold) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    throw new Error('图标缺少有效不透明主体，无法自动裁除透明外留白');
  }

  const boxW = maxX - minX + 1;
  const boxH = maxY - minY + 1;
  const size = Math.max(boxW, boxH);
  if (size > Math.min(width, height)) {
    throw new Error(`图标主体尺寸 (${size}px) 超出正方形原图边界 (${width}x${height})`);
  }

  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const cropX = Math.max(0, Math.min(width - size, Math.round(centerX - (size - 1) / 2)));
  const cropY = Math.max(0, Math.min(height - size, Math.round(centerY - (size - 1) / 2)));

  const cropped = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    const srcStart = ((cropY + y) * width + cropX) * 4;
    rgba.copy(cropped, y * size * 4, srcStart, srcStart + size * 4);
  }
  return {
    width: size,
    height: size,
    rgba: cropped,
    cropBox: { x: cropX, y: cropY, size },
    pngBuffer: encodePngRgba({ width: size, height: size, rgba: cropped }),
  };
}

// 鸿蒙定稿母版为 1024x1024 满幅不透明白底正方形；macOS Dock/Finder 图标需透明圆角外框（半径约 22.37%）。
// 对无透明外留白的满幅源图按圆角裁去四角白底；已带透明圆角的源图原样返回。
export function applyMacRoundedCorners(input, { radiusRatio = 0.2237 } = {}) {
  const { width, height, rgba } = decodePngRgba(input);
  const alphaAt = (x, y) => rgba[(y * width + x) * 4 + 3];
  if (alphaAt(0, 0) <= 32 && alphaAt(width - 1, 0) <= 32 && alphaAt(0, height - 1) <= 32 && alphaAt(width - 1, height - 1) <= 32) {
    return input;
  }
  const radius = Math.round(Math.min(width, height) * radiusRatio);
  const out = Buffer.from(rgba);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = x < radius ? radius - x - 0.5 : (x >= width - radius ? x - (width - 1 - radius) + 0.5 : 0);
      const dy = y < radius ? radius - y - 0.5 : (y >= height - radius ? y - (height - 1 - radius) + 0.5 : 0);
      if (dx <= 0 || dy <= 0) continue;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const coverage = Math.max(0, Math.min(1, radius + 0.5 - dist));
      const idx = (y * width + x) * 4 + 3;
      out[idx] = Math.round(out[idx] * coverage);
    }
  }
  return encodePngRgba({ width, height, rgba: out });
}

// 守门校验：必须满幅贴边、四角保持圆角透明（无矩形白底），且不存在「外层白框 + 阴影/边框接缝 + 内层白卡」的双层白底。
export function assertFullBleedNoDoubleWhiteIcon(input, { label = 'icon' } = {}) {
  const { width, height, rgba } = decodePngRgba(input);
  if (width < 16 || width !== height) {
    throw new Error(`${label} 图标必须为 >=16px 的正方形（实际 ${width}x${height}）`);
  }
  const px = (x, y) => {
    const idx = (y * width + x) * 4;
    return [rgba[idx], rgba[idx + 1], rgba[idx + 2], rgba[idx + 3]];
  };

  // 1) 四角必须保持透明圆角，一旦被铺在纯白底画布上四角就会变不透明
  const corners = [
    ['左上', px(0, 0)],
    ['右上', px(width - 1, 0)],
    ['左下', px(0, height - 1)],
    ['右下', px(width - 1, height - 1)],
  ];
  for (const [posName, [, , , a]] of corners) {
    if (a > 32) {
      throw new Error(`${label} 图标存在额外白底：${posName}四角不透明 (alpha=${a})`);
    }
  }

  // 2) 四条边中点必须满幅贴边（无外围透明外留白）
  const mid = Math.floor(width / 2);
  const edgeRays = [
    ['上边', d => px(mid, d)],
    ['下边', d => px(mid, height - 1 - d)],
    ['左边', d => px(d, mid)],
    ['右边', d => px(width - 1 - d, mid)],
  ];
  for (const [edgeName, ray] of edgeRays) {
    const a0 = ray(0)[3];
    const a1 = ray(1)[3];
    if (a0 < 120 || Math.max(a0, a1) < 200) {
      throw new Error(`${label} 图标未满幅：${edgeName}仍存在透明外留白 (alpha=${a0},${a1})`);
    }
  }

  // 3) 拦截隐蔽的「圆角双层白底」（外层白框 >=4% 厚度 -> 投影/边框低谷 -> 内层白卡恢复）
  const maxScan = Math.floor(width * 0.26);
  const minOuterWhiteSpan = Math.max(2, Math.floor(width * 0.04));
  const isBrightWhite = ([r, g, b, a]) => a >= 235 && (r + g + b) / 3 >= 246;
  const isShadowOrSeam = ([r, g, b, a]) => {
    if (a < 225) return true;
    const lum = (r + g + b) / 3;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    return lum < 235 && chroma < 20;
  };

  for (const [edgeName, ray] of edgeRays) {
    let outerWhiteCount = 0;
    let d = 0;
    if (!isBrightWhite(ray(0)) && width >= 32) d = 1;
    while (d <= maxScan && isBrightWhite(ray(d))) {
      outerWhiteCount += 1;
      d += 1;
    }
    if (outerWhiteCount >= minOuterWhiteSpan && d <= Math.floor(width * 0.2)) {
      let valleyAt = -1;
      for (let v = d; v <= maxScan; v += 1) {
        if (isShadowOrSeam(ray(v))) {
          valleyAt = v;
          break;
        }
      }
      if (valleyAt >= 0) {
        for (let k = valleyAt + 1; k <= Math.min(width - 1, maxScan + 6); k += 1) {
          const sample = ray(k);
          if (sample[3] >= 240 && (sample[0] + sample[1] + sample[2]) / 3 >= 248) {
            throw new Error(`${label} 图标检测到双层白底：${edgeName}存在外层白框与内层阴影接缝`);
          }
        }
      }
    }
  }

  return { width, height };
}

// 守门校验：macOS 顶部菜单栏模板图必须为透明背景 + 单色黑/深灰前景。
export function assertMonochromeTemplateIcon(input, { label = 'trayTemplate' } = {}) {
  const { width, height, rgba } = decodePngRgba(input);
  if (width < 16 || width !== height) {
    throw new Error(`${label} 菜单栏图标必须为正方形（实际 ${width}x${height}）`);
  }
  const cornerCoords = [
    [0, 0],
    [width - 1, 0],
    [0, height - 1],
    [width - 1, height - 1],
  ];
  for (const [x, y] of cornerCoords) {
    const a = rgba[(y * width + x) * 4 + 3];
    if (a !== 0) throw new Error(`${label} 菜单栏模板图标背景必须透明（角点 alpha=${a}）`);
  }
  let transparentCount = 0;
  let visibleCount = 0;
  for (let i = 0; i < width * height; i += 1) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a === 0) {
      transparentCount += 1;
      continue;
    }
    if (a >= 64) visibleCount += 1;
    if (Math.max(r, g, b) - Math.min(r, g, b) > 8 || Math.max(r, g, b) > 32) {
      throw new Error(`${label} 菜单栏模板图标必须为纯单色黑像素（检测到 RGB=${r},${g},${b}）`);
    }
  }
  if (transparentCount === 0 || visibleCount === 0) {
    throw new Error(`${label} 菜单栏模板图标缺少有效的透明通道或单色图形`);
  }
  return { width, height };
}

function buildMonochromeTrayRgba(decoded, targetSize) {
  const { width, height, rgba } = decoded;
  // 先校验源图本身确实是单色透明图，拒绝把彩色图静默洗黑
  for (let i = 0; i < width * height; i += 1) {
    const a = rgba[i * 4 + 3];
    if (a > 0) {
      const r = rgba[i * 4];
      const g = rgba[i * 4 + 1];
      const b = rgba[i * 4 + 2];
      if (Math.max(r, g, b) - Math.min(r, g, b) > 12) {
        throw new Error('菜单栏源图标包含彩色像素，不符合透明单色模板图要求');
      }
    }
  }
  const out = Buffer.alloc(targetSize * targetSize * 4);
  for (let ty = 0; ty < targetSize; ty += 1) {
    const y0 = (ty * height) / targetSize;
    const y1 = ((ty + 1) * height) / targetSize;
    const syStart = Math.floor(y0);
    const syEnd = Math.max(syStart + 1, Math.ceil(y1));
    for (let tx = 0; tx < targetSize; tx += 1) {
      const x0 = (tx * width) / targetSize;
      const x1 = ((tx + 1) * width) / targetSize;
      const sxStart = Math.floor(x0);
      const sxEnd = Math.max(sxStart + 1, Math.ceil(x1));
      let alphaSum = 0;
      let weightSum = 0;
      for (let sy = syStart; sy < Math.min(height, syEnd); sy += 1) {
        const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
        for (let sx = sxStart; sx < Math.min(width, sxEnd); sx += 1) {
          const wx = Math.min(sx + 1, x1) - Math.max(sx, x0);
          const w = Math.max(0, wx * wy);
          alphaSum += rgba[(sy * width + sx) * 4 + 3] * w;
          weightSum += w;
        }
      }
      const dst = (ty * targetSize + tx) * 4;
      out[dst] = 0;
      out[dst + 1] = 0;
      out[dst + 2] = 0;
      out[dst + 3] = weightSum > 0 ? Math.round(alphaSum / weightSum) : 0;
    }
  }
  return encodePngRgba({ width: targetSize, height: targetSize, rgba: out });
}

function runMacTool(bin, args, label) {
  if (!existsSync(bin)) throw new Error(`缺少 macOS 图标构建工具 ${bin}（${label}）`);
  const res = spawnSync(bin, args, { encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    throw new Error(`${label}失败：${res.error?.message || res.stderr?.trim() || res.stdout?.trim() || res.status}`);
  }
}

export function generateMacIcons({
  appSourcePath = DEFAULT_APP_ICON_SOURCE,
  traySourcePath = DEFAULT_TRAY_ICON_SOURCE,
  outDir = DEFAULT_ICONS_OUT_DIR,
} = {}) {
  if (!existsSync(appSourcePath)) throw new Error(`缺少官方应用原图标：${appSourcePath}`);
  if (!existsSync(traySourcePath)) throw new Error(`缺少官方菜单栏原图标：${traySourcePath}`);

  // 1) 裁除透明外留白与外投影，立即执行满幅 + 无双层白底守门校验
  const cropped = cropTransparentOuterMargin(appSourcePath);
  const macMaster = applyMacRoundedCorners(cropped.pngBuffer);
  assertFullBleedNoDoubleWhiteIcon(macMaster, { label: path.basename(appSourcePath) });

  // 2) 生成透明单色菜单栏模板图标（18x18 1x + 36x36 @2x）并核验
  const decodedTray = decodePngRgba(traySourcePath);
  const tray1xBuf = buildMonochromeTrayRgba(decodedTray, 18);
  const tray2xBuf = buildMonochromeTrayRgba(decodedTray, 36);
  assertMonochromeTemplateIcon(tray1xBuf, { label: 'trayTemplate.png' });
  assertMonochromeTemplateIcon(tray2xBuf, { label: 'trayTemplate@2x.png' });

  mkdirSync(outDir, { recursive: true });
  const workDir = mkdtempSync(path.join(tmpdir(), 'nomoto-iconset-'));
  try {
    const masterPng = path.join(workDir, 'cropped-master.png');
    writeFileSync(masterPng, macMaster);

    const iconsetDir = path.join(workDir, 'NoMoTo.iconset');
    mkdirSync(iconsetDir, { recursive: true });
    for (const [fileName, px] of ICONSET_SPECS) {
      const target = path.join(iconsetDir, fileName);
      runMacTool('/usr/bin/sips', ['-s', 'format', 'png', '-z', String(px), String(px), masterPng, '--out', target], `sips 生成 ${fileName}`);
    }

    // 对缩放后的代表尺寸再次核验无白底填充与满幅贴边
    for (const checkName of ['icon_32x32.png', 'icon_128x128.png', 'icon_256x256@2x.png', 'icon_512x512@2x.png']) {
      assertFullBleedNoDoubleWhiteIcon(path.join(iconsetDir, checkName), { label: checkName });
    }

    const icnsPath = path.join(outDir, 'icon.icns');
    runMacTool('/usr/bin/iconutil', ['-c', 'icns', iconsetDir, '-o', icnsPath], 'iconutil 打包 .icns');
    if (!existsSync(icnsPath) || statSync(icnsPath).size < 64) {
      throw new Error('icon.icns 产出为空或损坏');
    }
    const magic = readFileSync(icnsPath).subarray(0, 4).toString('ascii');
    if (magic !== 'icns') throw new Error(`icon.icns 文件头非法：${magic}`);

    const appIconPngPath = path.join(outDir, 'icon.png');
    writeFileSync(appIconPngPath, readFileSync(path.join(iconsetDir, 'icon_256x256@2x.png')));
    assertFullBleedNoDoubleWhiteIcon(appIconPngPath, { label: 'icon.png' });

    const trayTemplatePath = path.join(outDir, 'trayTemplate.png');
    const trayTemplate2xPath = path.join(outDir, 'trayTemplate@2x.png');
    writeFileSync(trayTemplatePath, tray1xBuf);
    writeFileSync(trayTemplate2xPath, tray2xBuf);

    return {
      outDir,
      appIconPngPath,
      icnsPath,
      trayTemplatePath,
      trayTemplate2xPath,
      cropBox: cropped.cropBox,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function isDirectCliRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  }
}

if (isDirectCliRun()) {
  try {
    const { values } = parseArgs({
      options: {
        'app-source': { type: 'string' },
        'tray-source': { type: 'string' },
        'out-dir': { type: 'string' },
      },
      strict: true,
    });
    const result = generateMacIcons({
      appSourcePath: values['app-source'] ? path.resolve(values['app-source']) : DEFAULT_APP_ICON_SOURCE,
      traySourcePath: values['tray-source'] ? path.resolve(values['tray-source']) : DEFAULT_TRAY_ICON_SOURCE,
      outDir: values['out-dir'] ? path.resolve(values['out-dir']) : DEFAULT_ICONS_OUT_DIR,
    });
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  } catch (error) {
    console.error(`[gen-mac-icons] 失败：${error.message}`);
    process.exit(1);
  }
}
