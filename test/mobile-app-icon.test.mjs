// app 图标边界测试（#1239：统一替换为定稿闭合 O 环新 Logo）：
// 唯一母版 = 已入库的 harmony/AppScope/resources/base/media/app_icon.png（1024px 定稿闭合 O 环 Logo）。
// - App 内两处 brand-gem 与网页 favicon 用 icon.svg（内嵌 192px 新 Logo PNG），保持 2.5rem 尺寸/圆角；
// - Android 图标资源走 native/res 源码目录（构建期复制，生成 android/ 不入库）：
//   legacy/round 图标由母版等比缩放；adaptive 前景缩至 72% 居中保留透明外边距，避免被圆形遮罩裁切；
//   通知小图标由母版提取单色剪影（24dp 基准），不再使用旧交叉格纹原图标；
// - 素材生成器可复现（母版只读 + sips 缩放），不再引用 docs/design/ 下的 old-*.png；
//   sips 为 macOS 专属工具，逐字节哈希比对仅在 darwin 且 sips 可用时跑，其余环境走纯 JS 像素抽样校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePngRgba } from '../desktop/scripts/gen-mac-icons.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'mobile', 'app');
const NATIVE_RES = path.join(APP, 'native', 'res');
const MASTER_ICON = path.join(ROOT, 'harmony', 'AppScope', 'resources', 'base', 'media', 'app_icon.png');
const MASTER_SHA256 = 'f6486ea05ad196b4b84c0d89dec3fd449c46d19c831e3f6ad690bc3beadfa4b2';
const read = rel => readFileSync(path.join(APP, rel), 'utf8');
const sha = buf => createHash('sha256').update(buf).digest('hex');
const shaOf = file => sha(readFileSync(file));

// 直接读 PNG IHDR 的宽高（字节 16/20 大端），无需外部工具。
function pngSize(file) {
  const b = readFileSync(file);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

const DENSITIES = [['mdpi', 48], ['hdpi', 72], ['xhdpi', 96], ['xxhdpi', 144], ['xxxhdpi', 192]];
const FG_DENSITIES = [['mdpi', 108], ['hdpi', 162], ['xhdpi', 216], ['xxhdpi', 324], ['xxxhdpi', 432]];
const STAT_DENSITIES = [['mdpi', 24], ['hdpi', 36], ['xhdpi', 48], ['xxhdpi', 72], ['xxxhdpi', 96]];

function withSipsResize(px, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'nomoto-icon-test-'));
  try {
    const out = path.join(dir, `master-${px}.png`);
    const r = spawnSync('sips', ['-z', String(px), String(px), MASTER_ICON, '--out', out], { encoding: 'utf8' });
    assert.equal(r.status, 0, `sips 缩放 ${px}px 失败：${r.error?.message || r.stderr}`);
    return fn(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 仅在 macOS 且 PATH 中能找到 sips 时执行逐字节哈希比对；Linux CI 或缺少 sips 的环境走纯 Node 像素校验。
const SKIP_SIPS_HASH = process.platform !== 'darwin' || spawnSync('sips', ['--version'], { encoding: 'utf8' }).status !== 0;

// 跨平台像素校验（不依赖 macOS sips）：核对尺寸、中心蓝色笔画、白底与闭合 O 环蓝/黄像素占比。
function assertMasterLogoPixels(input, px, label) {
  const { width, height, rgba } = decodePngRgba(input);
  assert.deepEqual({ width, height }, { width: px, height: px }, `${label} 应为 ${px}×${px}`);
  const center = ((px >> 1) * px + (px >> 1)) * 4;
  assert.ok(
    rgba[center + 2] > 150 && rgba[center] < 120 && rgba[center + 2] - rgba[center] > 60,
    `${label} 中心应为新 Logo 蓝色笔画`,
  );
  assert.ok(
    rgba[0] > 240 && rgba[1] > 240 && rgba[2] > 240,
    `${label} 左上角应保持母版白底`,
  );
  let blue = 0;
  let yellow = 0;
  for (let i = 0; i < px * px; i += 1) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    if (b > 150 && r < 100 && b > r + 60) blue += 1;
    if (r > 180 && g > 140 && b < 120) yellow += 1;
  }
  const blueRatio = blue / (px * px);
  const yellowRatio = yellow / (px * px);
  assert.ok(blueRatio > 0.05 && blueRatio < 0.09, `${label} 蓝色笔画占比 ${blueRatio.toFixed(4)} 应接近母版闭合 O 环`);
  assert.ok(yellowRatio > 0.003 && yellowRatio < 0.012, `${label} 黄色点缀占比 ${yellowRatio.toFixed(4)} 应接近母版`);
}

test('定稿母版：harmony AppScope app_icon.png 与定稿 SHA-256 一致', () => {
  assert.ok(existsSync(MASTER_ICON), '缺少已入库的定稿母版 app_icon.png');
  assert.equal(shaOf(MASTER_ICON), MASTER_SHA256, '母版必须是主人定稿的闭合 O 环新 Logo');
});

test('www/index.html：两处 brand-gem 用 icon.svg 图片，不再用文字 N', () => {
  const html = read('www/index.html');
  assert.ok(!html.includes('<span class="brand-gem">N</span>'), '不得再用文字 N 充数');
  const imgs = [...html.matchAll(/<img class="brand-gem"[^>]*src="\.\/icon\.svg"[^>]*>/g)];
  assert.equal(imgs.length, 2, '锁屏页与主头部两处品牌区都要用 icon.svg');
  for (const [tag] of imgs) {
    assert.match(tag, /width="40"[^>]*height="40"/, '图标保持 2.5rem(=40px) 级尺寸');
    assert.match(tag, /aria-hidden="true"/, '装饰性图标对辅助技术隐藏，品牌名由相邻文本承担');
  }
});

test('www/styles.css：.brand-gem 保持 2.5rem 尺寸与圆角，图片铺满不变形', () => {
  const css = read('www/styles.css');
  const block = css.match(/\.brand-gem\s*\{([\s\S]*?)\}/)?.[1] || '';
  assert.match(block, /width:\s*2\.5rem/, '保持 2.5rem 宽');
  assert.match(block, /height:\s*2\.5rem/, '保持 2.5rem 高');
  assert.match(block, /border-radius:\s*0\.7rem/, '保持圆角');
  assert.match(block, /object-fit:\s*cover/, 'img 需铺满不变形');
  assert.match(css, /#app-main \.brand-gem\s*\{\s*border-radius:\s*0\.8rem/, '主头部圆角不变');
});

test('www/icon.svg：内嵌定稿新 Logo（192px 母版缩放图），不再是旧交叉格纹图标或深绿 A', () => {
  const svg = read('www/icon.svg');
  assert.ok(!/#0f3d2e/i.test(svg) && !/M96 38 150 154/.test(svg), '不得再含深绿 A 字标');
  const b64 = svg.match(/href="data:image\/png;base64,([^"]+)"/)?.[1];
  assert.ok(b64, '应内嵌 PNG 新 Logo');
  const embedded = Buffer.from(b64, 'base64');
  assertMasterLogoPixels(embedded, 192, 'icon.svg 内嵌 PNG');
  if (!SKIP_SIPS_HASH) {
    withSipsResize(192, resized => {
      assert.equal(sha(embedded), shaOf(resized), 'icon.svg 内嵌 PNG 应为定稿母版的 192px 缩放图');
    });
  }
});

test('native/res/values：ic_launcher_background 为原图标的白色底', () => {
  const xml = readFileSync(path.join(NATIVE_RES, 'values', 'ic_launcher_background.xml'), 'utf8');
  assert.match(xml, /<color name="ic_launcher_background">#FFFFFF<\/color>/i);
});

test('native/res/mipmap-anydpi-v26：adaptive icon 引用背景色与前景图', () => {
  for (const name of ['ic_launcher.xml', 'ic_launcher_round.xml']) {
    const file = path.join(NATIVE_RES, 'mipmap-anydpi-v26', name);
    assert.ok(existsSync(file), `缺少 ${name}`);
    const xml = readFileSync(file, 'utf8');
    assert.match(xml, /<background android:drawable="@color\/ic_launcher_background"/);
    assert.match(xml, /<foreground android:drawable="@mipmap\/ic_launcher_foreground"/);
  }
});

test('native/res/mipmap-*：各密度 legacy/round 图标尺寸符合 mdpi 48 … xxxhdpi 192', () => {
  for (const [density, px] of DENSITIES) {
    for (const base of ['ic_launcher.png', 'ic_launcher_round.png']) {
      const file = path.join(NATIVE_RES, `mipmap-${density}`, base);
      assert.ok(existsSync(file), `缺少 mipmap-${density}/${base}`);
      assert.deepEqual(pngSize(file), { width: px, height: px }, `mipmap-${density}/${base} 应为 ${px}px`);
      assertMasterLogoPixels(file, px, `mipmap-${density}/${base}`);
    }
  }
});

test('native/res/mipmap-*：adaptive 前景尺寸符合 108dp 画布（108 … xxxhdpi 432）', () => {
  for (const [density, px] of FG_DENSITIES) {
    const file = path.join(NATIVE_RES, `mipmap-${density}`, 'ic_launcher_foreground.png');
    assert.ok(existsSync(file), `缺少 mipmap-${density}/ic_launcher_foreground.png`);
    assert.deepEqual(pngSize(file), { width: px, height: px }, `前景 ${density} 应为 ${px}px`);
  }
});

test('图标哈希与定稿新 Logo 母版一致（legacy/round 各密度逐字节等于母版缩放图，仅 macOS 且 sips 可用）', { skip: SKIP_SIPS_HASH }, () => {
  for (const [density, px] of DENSITIES) {
    withSipsResize(px, resized => {
      for (const base of ['ic_launcher.png', 'ic_launcher_round.png']) {
        assert.equal(shaOf(path.join(NATIVE_RES, `mipmap-${density}`, base)), shaOf(resized), `mipmap-${density}/${base} 应来自定稿母版`);
      }
    });
  }
});

test('native/res/mipmap-*：adaptive 前景四角透明且闭合 O 环落在系统安全可视区内', () => {
  for (const [density, px] of FG_DENSITIES) {
    const { rgba } = decodePngRgba(path.join(NATIVE_RES, `mipmap-${density}`, 'ic_launcher_foreground.png'));
    const at = (x, y) => rgba[(y * px + x) * 4 + 3];
    assert.equal(at(0, 0), 0, `${density} 前景左上角应透明，避免白方块被圆形遮罩裁切`);
    let minX = px; let maxX = -1;
    for (let y = 0; y < px; y += 1) {
      for (let x = 0; x < px; x += 1) {
        if (rgba[(y * px + x) * 4 + 3] > 32) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
        }
      }
    }
    // Android adaptive icon 中央安全圆直径为画布 66/108 ≈ 61.1%；缩至 72% 后 O 环外径约 58.5% 落在安全区内。
    assert.ok(minX >= Math.floor(px * 0.14) && maxX <= Math.ceil(px * 0.86), `${density} 前景主体 [${minX},${maxX}] 应在 108dp 安全可视区内`);
  }
});

test('native/res/drawable*：通知小图标 ic_stat_autoloop 为定稿新 Logo 单色剪影（24dp 基准），旧矢量 A 已移除', () => {
  assert.ok(!existsSync(path.join(NATIVE_RES, 'drawable', 'ic_stat_autoloop.xml')), '旧矢量 A 必须移除，避免与 png 同名冲突');
  for (const [d, px] of STAT_DENSITIES) {
    const file = path.join(NATIVE_RES, `drawable-${d}`, 'ic_stat_autoloop.png');
    assert.ok(existsSync(file), `缺少 drawable-${d}/ic_stat_autoloop.png`);
    assert.deepEqual(pngSize(file), { width: px, height: px }, `drawable-${d} 应为 ${px}px`);
    const { rgba } = decodePngRgba(file);
    const alphaAt = (x, y) => rgba[(y * px + x) * 4 + 3];
    assert.equal(alphaAt(0, 0), 0, `${d} 通知图标背景应透明`);
    assert.ok(alphaAt(Math.floor(px / 2), Math.floor(px / 2)) > 128, `${d} 通知图标中央新 Logo 笔画应不透明`);
  }
});

test('NotifyChannels.java：三处通知统一用 R.drawable.ic_stat_autoloop，不再用系统 drawable', () => {
  const java = read('native/java/cool/autoloop/console/notify/NotifyChannels.java');
  assert.match(java, /import cool\.autoloop\.console\.R;/, '子包需显式导入应用 R');
  assert.ok(!/android\.R\.drawable\.stat_notify_chat/.test(java), '不再用系统聊天图标');
  assert.ok(!/android\.R\.drawable\.stat_sys_download_done/.test(java), '不再用系统下载完成图标');
  assert.ok(!/android\.R\.drawable\.stat_notify_error/.test(java), '不再用系统错误图标');
  const uses = [...java.matchAll(/\.setSmallIcon\(R\.drawable\.ic_stat_autoloop\)/g)];
  assert.ok(uses.length >= 2, `setSmallIcon 应统一改为 R.drawable.ic_stat_autoloop，实际命中 ${uses.length} 处`);
});

test('scripts/gen-app-icons.mjs：以鸿蒙定稿 app_icon.png 为唯一母版生成，不再引用旧 original-icons', () => {
  const src = readFileSync(path.join(APP, 'scripts', 'gen-app-icons.mjs'), 'utf8');
  assert.match(src, /harmony.*AppScope.*resources.*base.*media.*app_icon\.png/, '图形来源必须为鸿蒙入库定稿母版');
  assert.match(src, /sips/, '用 sips 等比缩放');
  assert.ok(!/original-icons|old-[A-Za-z0-9-]+\.png/.test(src), '不得再引用旧交叉格纹图标');
  assert.ok(!/playwright|M96 38 150 154|SAFE_SCALE/i.test(src), '不得再渲染深绿 A');
});
