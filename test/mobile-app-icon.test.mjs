// app 图标边界测试（#516 的深绿 A 已由 brand-icons 节点撤回，换回原图标）：
// 正式图标 = 设计基线 original-icons 的 15 个 PNG（取自 nomoto-release-2026-11-25.apk）。
// - App 内两处 brand-gem 用 icon.svg（内嵌原图标），保持 2.5rem 尺寸/圆角；
// - Android 图标资源走 native/res 源码目录（构建期复制，生成 android/ 不入库），
//   各密度 legacy/round/adaptive 前景与通知小图标的哈希与原图标一致，缺尺寸处用同图等比缩放；
// - 素材生成器可复现（原图标复制 + sips 缩放），不再产出深绿 A。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'mobile', 'app');
const NATIVE_RES = path.join(APP, 'native', 'res');
const ORIGINALS = path.join(ROOT, 'docs', 'design', '2026-12-03-app-parity-fixes-baseline', 'assets', 'original-icons');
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

test('www/icon.svg：内嵌原图标 old-o-.png，不再是深绿 A', () => {
  const svg = read('www/icon.svg');
  assert.ok(!/#0f3d2e/i.test(svg) && !/M96 38 150 154/.test(svg), '不得再含深绿 A 字标');
  const b64 = svg.match(/href="data:image\/png;base64,([^"]+)"/)?.[1];
  assert.ok(b64, '应内嵌 PNG 原图标');
  assert.equal(sha(Buffer.from(b64, 'base64')), shaOf(path.join(ORIGINALS, 'old-o-.png')));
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

test('图标哈希与原图标逐字节一致（有同尺寸原图的位置）', () => {
  const same = (res, orig) => assert.equal(shaOf(path.join(NATIVE_RES, res)), shaOf(path.join(ORIGINALS, orig)), `${res} 应等于原图标 ${orig}`);
  for (const [d, o] of [['mdpi', 'old-9w'], ['hdpi', 'old-yn'], ['xhdpi', 'old-FS'], ['xxhdpi', 'old-RJ'], ['xxxhdpi', 'old-o-']]) same(`mipmap-${d}/ic_launcher.png`, `${o}.png`);
  for (const [d, o] of [['hdpi', 'old-8c'], ['xhdpi', 'old-wb'], ['xxhdpi', 'old-fO'], ['xxxhdpi', 'old-Gc']]) same(`mipmap-${d}/ic_launcher_round.png`, `${o}.png`);
  for (const [d, o] of [['mdpi', 'old-QZ'], ['hdpi', 'old-zr'], ['xhdpi', 'old-Em'], ['xxhdpi', 'old-Lf'], ['xxxhdpi', 'old-as']]) same(`mipmap-${d}/ic_launcher_foreground.png`, `${o}.png`);
  same('drawable-hdpi/ic_stat_autoloop.png', 'old-Tr.png');
  same('drawable/ic_stat_autoloop.png', 'old-Tr.png');
});

test('native/res/drawable*：通知小图标 ic_stat_autoloop 为原图标 PNG（24dp 基准），旧矢量 A 已移除', () => {
  assert.ok(!existsSync(path.join(NATIVE_RES, 'drawable', 'ic_stat_autoloop.xml')), '旧矢量 A 必须移除，避免与 png 同名冲突');
  for (const [d, px] of [['mdpi', 24], ['hdpi', 36], ['xhdpi', 48], ['xxhdpi', 72], ['xxxhdpi', 96]]) {
    const file = path.join(NATIVE_RES, `drawable-${d}`, 'ic_stat_autoloop.png');
    assert.ok(existsSync(file), `缺少 drawable-${d}/ic_stat_autoloop.png`);
    assert.deepEqual(pngSize(file), { width: px, height: px }, `drawable-${d} 应为 ${px}px`);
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

test('scripts/gen-app-icons.mjs：从原图标生成，不再渲染深绿 A（design:launcher-icons-original）', () => {
  const src = readFileSync(path.join(APP, 'scripts', 'gen-app-icons.mjs'), 'utf8');
  assert.match(src, /design:launcher-icons-original/);
  assert.match(src, /original-icons/, '图形来源为基线原图标目录');
  assert.match(src, /sips/, '缺尺寸时用 sips 等比缩放');
  assert.ok(!/playwright|M96 38 150 154|SAFE_SCALE/i.test(src), '不得再渲染深绿 A');
});
