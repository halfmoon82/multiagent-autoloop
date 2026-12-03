// app 图标统一（issue #516）边界测试：
// 正式图标 = mobile/app/www/icon.svg（深绿 #0f3d2e 底 + A 字形）。
// - App 内两处 brand-gem 改为 icon.svg，保持 2.5rem 尺寸/圆角；
// - Android 图标资源走 native/res 源码目录（构建期复制，生成 android/ 不入库），
//   各密度 legacy/round/adaptive 前景齐全，adaptive 背景改 #0F3D2E；
// - 通知小图标统一为单色 vector R.drawable.ic_stat_autoloop；
// - 素材生成器可复现（Playwright 渲染 icon.svg + sips 缩放）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'mobile', 'app');
const NATIVE_RES = path.join(APP, 'native', 'res');
const read = rel => readFileSync(path.join(APP, rel), 'utf8');

// 直接读 PNG IHDR 的宽高（字节 16/20 大端），无需外部工具。
function pngSize(file) {
  const b = readFileSync(file);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

const DENSITIES = [['mdpi', 48], ['hdpi', 72], ['xhdpi', 96], ['xxhdpi', 144], ['xxxhdpi', 192]];
const FG_DENSITIES = [['mdpi', 108], ['hdpi', 162], ['xhdpi', 216], ['xxhdpi', 324], ['xxxhdpi', 432]];

test('www/index.html：两处 brand-gem 改为 icon.svg 图片，不再用文字 N', () => {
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

test('www/icon.svg：正式图标为深绿 #0f3d2e 底 + A 字形', () => {
  const svg = read('www/icon.svg');
  assert.match(svg, /fill="#0f3d2e"/i, '底色必须为品牌深绿 #0f3d2e');
  assert.match(svg, /M96 38 150 154/, '必须含 A 字形路径');
});

test('native/res/values：ic_launcher_background 由 #FFFFFF 改为 #0F3D2E', () => {
  const xml = readFileSync(path.join(NATIVE_RES, 'values', 'ic_launcher_background.xml'), 'utf8');
  assert.match(xml, /<color name="ic_launcher_background">#0F3D2E<\/color>/i);
});

test('native/res/mipmap-anydpi-v26：adaptive icon 引用品牌背景色与前景图', () => {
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

test('native/res/drawable：单色通知小图标 ic_stat_autoloop 为 24dp 白色 A 剪影', () => {
  const file = path.join(NATIVE_RES, 'drawable', 'ic_stat_autoloop.xml');
  assert.ok(existsSync(file), '缺少 notifications 小图标 ic_stat_autoloop.xml');
  const xml = readFileSync(file, 'utf8');
  assert.match(xml, /android:width="24dp"/);
  assert.match(xml, /android:height="24dp"/);
  assert.match(xml, /android:fillColor="#FFFFFFFF"/i, '单色图标应为白色（系统按主题着色）');
  assert.match(xml, /M96 38 150 154/, '通知小图标复用 A 字形');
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

test('scripts/gen-app-icons.mjs：素材生成可复现（Playwright 渲染 icon.svg + sips 缩放 + 前景安全区 66%）', () => {
  const file = path.join(APP, 'scripts', 'gen-app-icons.mjs');
  assert.ok(existsSync(file), '缺少可复现生成器 gen-app-icons.mjs');
  const src = readFileSync(file, 'utf8');
  assert.match(src, /playwright/, '用 Playwright 渲染');
  assert.match(src, /sips/, '用 sips 缩放');
  assert.match(src, /icon\.svg/, '图形来源为仓库内 icon.svg');
  assert.match(src, /0\.66/, 'adaptive 前景安全区约 66%');
});
