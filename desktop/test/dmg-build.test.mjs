// Apple Silicon DMG 打包、官方满幅无白底图标生成、体积/敏感文件守门与 SHA-256 一致性测试（RED -> GREEN）
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveOfficialIcons } from '../src/main.mjs';
import {
  DEFAULT_APP_ICON_SOURCE,
  assertFullBleedNoDoubleWhiteIcon,
  assertMonochromeTemplateIcon,
  cropTransparentOuterMargin,
  decodePngRgba,
  encodePngRgba,
  generateMacIcons,
} from '../scripts/gen-mac-icons.mjs';
import {
  DEFAULT_DMG_NAME,
  DEFAULT_MAX_DMG_BYTES,
  DESKTOP_BUNDLE_ID,
  buildDmg,
  stageDesktopSharedModules,
  readBinarySigningIdentifier,
  verifyBinarySigningIdentifier,
  verifyBuiltDmg,
  verifyDmgSha256File,
  verifyDmgSizeLimit,
} from '../scripts/build-dmg.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');
const ORIGINALS_DIR = path.join(
  REPO_ROOT,
  'docs/design/2026-12-03-app-parity-fixes-baseline/assets/original-icons',
);
const OFFICIAL_APP_ICON = path.join(REPO_ROOT, 'harmony/AppScope/resources/base/media/app_icon.png');
const OFFICIAL_APP_ICON_SHA256 = 'f6486ea05ad196b4b84c0d89dec3fd449c46d19c831e3f6ad690bc3beadfa4b2';
const LEGACY_APP_ICON = path.join(ORIGINALS_DIR, 'old-o-.png');
const OFFICIAL_TRAY_ICON = path.join(ORIGINALS_DIR, 'old-Tr.png');
const IS_MAC_ARM64 = process.platform === 'darwin' && process.arch === 'arm64';

function makeTempDir(prefix = 'nomoto-dmg-test-') {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

// 在白底画布上叠合 RGBA 图像（可选圆角透明四角，用于构造「四角透明但仍带外层双层白底」的隐蔽坏图标）。
function compositeOverWhite(decoded, { roundOuterCorners = false } = {}) {
  const { width, height, rgba } = decoded;
  const out = Buffer.alloc(width * height * 4);
  const radius = Math.round(Math.min(width, height) * 0.18);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      if (roundOuterCorners) {
        const dx = x < radius ? radius - x : (x >= width - radius ? x - (width - 1 - radius) : 0);
        const dy = y < radius ? radius - y : (y >= height - radius ? y - (height - 1 - radius) : 0);
        if (dx > 0 && dy > 0 && (dx * dx + dy * dy) > (radius * radius)) {
          out[idx] = 0;
          out[idx + 1] = 0;
          out[idx + 2] = 0;
          out[idx + 3] = 0;
          continue;
        }
      }
      const a = rgba[idx + 3] / 255;
      out[idx] = Math.round(rgba[idx] * a + 255 * (1 - a));
      out[idx + 1] = Math.round(rgba[idx + 1] * a + 255 * (1 - a));
      out[idx + 2] = Math.round(rgba[idx + 2] * a + 255 * (1 - a));
      out[idx + 3] = 255;
    }
  }
  return encodePngRgba({ width, height, rgba: out });
}

// 构造真实编译的 macOS Electron.app 夹具（含主二进制、Helper.app 与带符号链接的 Electron Framework.framework）。
function createCompiledElectronAppFixture(baseDir, { arch = 'arm64', version = '42.11.18' } = {}) {
  const appDir = path.join(baseDir, 'Electron.app');
  const contentsDir = path.join(appDir, 'Contents');
  const macosDir = path.join(contentsDir, 'MacOS');
  const resDir = path.join(contentsDir, 'Resources');
  const fwRoot = path.join(contentsDir, 'Frameworks');
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(resDir, { recursive: true });
  mkdirSync(fwRoot, { recursive: true });

  const cSource = path.join(baseDir, 'stub.c');
  writeFileSync(cSource, 'int main(void) { return 0; }\n');
  const mainBin = path.join(macosDir, 'Electron');
  const compile = spawnSync('/usr/bin/clang', ['-arch', arch, cSource, '-o', mainBin], { encoding: 'utf8' });
  assert.equal(compile.status, 0, `clang 编译 ${arch} 夹具失败: ${compile.stderr}`);
  chmodSync(mainBin, 0o755);

  writeFileSync(
    path.join(contentsDir, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>Electron</string>
  <key>CFBundleIdentifier</key><string>com.github.Electron</string>
  <key>CFBundleName</key><string>Electron</string>
  <key>CFBundleDisplayName</key><string>Electron</string>
  <key>CFBundleIconFile</key><string>electron.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
</dict>
</plist>
`,
  );
  writeFileSync(path.join(resDir, 'default_app.asar'), 'placeholder');
  writeFileSync(path.join(resDir, 'electron.icns'), 'placeholder');

  // 模拟 Electron Framework.framework 的 Versions/Current 符号链接结构，验证打包不展开复制符号链接
  const fwDir = path.join(fwRoot, 'Electron Framework.framework');
  const verADir = path.join(fwDir, 'Versions', 'A', 'Resources');
  mkdirSync(verADir, { recursive: true });
  const fwBin = path.join(fwDir, 'Versions', 'A', 'Electron Framework');
  const compileDylib = spawnSync('/usr/bin/clang', ['-arch', arch, '-dynamiclib', cSource, '-o', fwBin], { encoding: 'utf8' });
  assert.equal(compileDylib.status, 0, `clang 编译 framework dylib 失败: ${compileDylib.stderr}`);
  writeFileSync(
    path.join(verADir, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>Electron Framework</string>
  <key>CFBundleIdentifier</key><string>com.github.Electron.framework</string>
  <key>CFBundlePackageType</key><string>FMWK</string>
</dict></plist>
`,
  );
  symlinkSync('A', path.join(fwDir, 'Versions', 'Current'));
  symlinkSync('Versions/Current/Electron Framework', path.join(fwDir, 'Electron Framework'));
  symlinkSync('Versions/Current/Resources', path.join(fwDir, 'Resources'));

  // 模拟 Electron Helper (Renderer).app 子包重命名
  const helperApp = path.join(fwRoot, 'Electron Helper (Renderer).app', 'Contents');
  mkdirSync(path.join(helperApp, 'MacOS'), { recursive: true });
  const helperBin = path.join(helperApp, 'MacOS', 'Electron Helper (Renderer)');
  cpSync(mainBin, helperBin);
  writeFileSync(
    path.join(helperApp, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>Electron Helper (Renderer)</string>
  <key>CFBundleIdentifier</key><string>com.github.Electron.helper</string>
  <key>CFBundleName</key><string>Electron Helper (Renderer)</string>
  <key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
`,
  );

  return appDir;
}

function copyCleanDesktopSource(dstDir) {
  mkdirSync(dstDir, { recursive: true });
  cpSync(path.join(DESKTOP_ROOT, 'package.json'), path.join(dstDir, 'package.json'));
  cpSync(path.join(DESKTOP_ROOT, 'src'), path.join(dstDir, 'src'), { recursive: true });
}

test('安装资源布局包含 VPN 客户端的完整模块依赖', t => {
  const tmp = makeTempDir();
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const resources = path.join(tmp, 'NoMoTo.app/Contents/Resources');
  const appSrc = path.join(resources, 'app/src');
  mkdirSync(appSrc, { recursive: true });
  cpSync(path.join(DESKTOP_ROOT, 'src/vpn-client.mjs'), path.join(appSrc, 'vpn-client.mjs'));
  stageDesktopSharedModules(resources);
  const load = () => spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1])', path.join(appSrc, 'vpn-client.mjs')], { encoding: 'utf8' });
  const ok = load();
  assert.equal(ok.status, 0, ok.stderr);
  rmSync(path.join(resources, 'src/device-auth.mjs'));
  assert.notEqual(load().status, 0, '缺少共享模块时必须检测到加载失败');
});

test('安装资源布局包含设备视图共享的归档预览判定模块（archive-artifacts + artifacts）', t => {
  const tmp = makeTempDir();
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const resources = path.join(tmp, 'NoMoTo.app/Contents/Resources');
  const appSrc = path.join(resources, 'app/src');
  mkdirSync(appSrc, { recursive: true });
  cpSync(path.join(DESKTOP_ROOT, 'src/device-view.mjs'), path.join(appSrc, 'device-view.mjs'));
  stageDesktopSharedModules(resources);

  const archiveArtifactsPath = path.join(resources, 'src/archive-artifacts.mjs');
  const artifactsPath = path.join(resources, 'src/artifacts.mjs');
  assert.equal(existsSync(archiveArtifactsPath), true, 'Resources/src/archive-artifacts.mjs 必须被拷入 DMG 载荷');
  assert.equal(existsSync(artifactsPath), true, 'Resources/src/artifacts.mjs 必须随依赖拷入 DMG 载荷');

  const checkShared = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "const m = await import(process.argv[1]); if (!m.resolveInlineDownload('report.pdf', { inline: true }).inline || !m.resolveInlineDownload('voice.mp3', { inline: true }).inline || !m.isSvgPreviewBlocked('icon.svg')) process.exit(2);",
      archiveArtifactsPath,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(checkShared.status, 0, checkShared.stderr);

  const loadDeviceView = () => spawnSync(
    process.execPath,
    ['--input-type=module', '-e', 'await import(process.argv[1])', path.join(appSrc, 'device-view.mjs')],
    { encoding: 'utf8' },
  );
  const ok = loadDeviceView();
  assert.equal(ok.status, 0, ok.stderr);

  rmSync(artifactsPath);
  assert.notEqual(loadDeviceView().status, 0, '缺少 artifacts.mjs 依赖时必须检测到设备视图加载失败');

  stageDesktopSharedModules(resources);
  rmSync(archiveArtifactsPath);
  assert.notEqual(loadDeviceView().status, 0, '缺少 archive-artifacts.mjs 时必须检测到设备视图加载失败');
});

test('定稿新 Logo 生成满幅无白底 .icns 及透明单色菜单栏模板图（#1239 默认源切至鸿蒙定稿母版）', { skip: !IS_MAC_ARM64 }, t => {
  const tmp = makeTempDir();
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  assert.equal(DEFAULT_APP_ICON_SOURCE, OFFICIAL_APP_ICON, 'Mac 默认图标源必须切到鸿蒙入库定稿母版');
  const beforeAppSha = readFileSync(OFFICIAL_APP_ICON);
  assert.equal(
    createHash('sha256').update(beforeAppSha).digest('hex'),
    OFFICIAL_APP_ICON_SHA256,
    'Mac 图标源必须是定稿闭合 O 环新 Logo',
  );
  const beforeTraySha = readFileSync(OFFICIAL_TRAY_ICON);

  const outDir = path.join(tmp, 'icons');
  const generated = generateMacIcons({ outDir });

  assert.ok(existsSync(generated.appIconPngPath), '必须产出满幅 icon.png');
  assert.ok(existsSync(generated.icnsPath), '必须产出 icon.icns');
  assert.ok(existsSync(generated.trayTemplatePath), '必须产出 1x trayTemplate.png');
  assert.ok(existsSync(generated.trayTemplate2xPath), '必须产出 2x trayTemplate@2x.png');

  // 定稿母版为 1024x1024 满幅正方形（无透明外留白），生成器为 macOS 补圆角透明通道后输出满幅无白底图标
  assert.deepEqual(generated.cropBox, { x: 0, y: 0, size: 1024 });
  const generatedPng = decodePngRgba(generated.appIconPngPath);
  const centerIdx = (256 * generatedPng.width + 256) * 4;
  assert.ok(generatedPng.rgba[centerIdx + 2] > 200 && generatedPng.rgba[centerIdx] < 120, 'icon.png 中央应为新 Logo 的蓝色 N 笔画');

  assertFullBleedNoDoubleWhiteIcon(generated.appIconPngPath, { label: 'icon.png' });
  assertMonochromeTemplateIcon(generated.trayTemplatePath, { label: 'trayTemplate.png' });
  assertMonochromeTemplateIcon(generated.trayTemplate2xPath, { label: 'trayTemplate@2x.png' });
  assert.equal(decodePngRgba(generated.trayTemplatePath).width, 18);
  assert.equal(decodePngRgba(generated.trayTemplate2xPath).width, 36);

  // 将 .icns 反解回 .iconset，逐尺寸核验 .icns 内部确实满幅且无额外白底/双层白底
  const extractedIconset = path.join(tmp, 'extracted.iconset');
  const unpack = spawnSync('/usr/bin/iconutil', ['-c', 'iconset', generated.icnsPath, '-o', extractedIconset], { encoding: 'utf8' });
  assert.equal(unpack.status, 0, `iconutil 反解 .icns 失败: ${unpack.stderr}`);
  for (const name of ['icon_32x32.png', 'icon_128x128.png', 'icon_256x256.png', 'icon_512x512.png', 'icon_512x512@2x.png']) {
    const file = path.join(extractedIconset, name);
    assert.ok(existsSync(file), `.icns 缺少标准尺寸 ${name}`);
    assertFullBleedNoDoubleWhiteIcon(file, { label: name });
  }

  // 设计基线原图标目录严禁被任何构建步骤改写
  assert.equal(Buffer.compare(beforeAppSha, readFileSync(OFFICIAL_APP_ICON)), 0);
  assert.equal(Buffer.compare(beforeTraySha, readFileSync(OFFICIAL_TRAY_ICON)), 0);
});

test('图标门禁拦截：未裁边透明外留白、铺白底四角不透明、圆角双层白底均必须失败退出', t => {
  const tmp = makeTempDir();
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const rawOfficial = decodePngRgba(LEGACY_APP_ICON);

  // 1) 未裁除透明外留白的原始图直接当满幅图标 -> 必须拦截
  assert.throws(
    () => assertFullBleedNoDoubleWhiteIcon(LEGACY_APP_ICON),
    /未满幅|透明外留白/,
  );

  // 2) 直接铺在纯白矩形底上（四角不透明白底） -> 必须拦截
  const whiteMattePng = compositeOverWhite(rawOfficial, { roundOuterCorners: false });
  assert.throws(
    () => assertFullBleedNoDoubleWhiteIcon(whiteMattePng),
    /白底|四角/,
  );

  // 3) 即使外框做了透明圆角，外层白边 + 原图标边框阴影仍构成「双层白底」 -> 必须拦截
  const roundedDoubleWhitePng = compositeOverWhite(rawOfficial, { roundOuterCorners: true });
  const badIconFile = path.join(tmp, 'double-white.png');
  writeFileSync(badIconFile, roundedDoubleWhitePng);
  assert.throws(
    () => assertFullBleedNoDoubleWhiteIcon(badIconFile),
    /双层白底|外层白/,
  );

  // 4) 裁剪后再校验则合法通过
  const cropped = cropTransparentOuterMargin(LEGACY_APP_ICON);
  assert.doesNotThrow(() => assertFullBleedNoDoubleWhiteIcon(cropped.pngBuffer));

  // 5) 把双层白底坏源图喂给 generateMacIcons / buildDmg 必须失败退出，不得静默产出坏包
  if (IS_MAC_ARM64) {
    assert.throws(
      () => buildDmg({
        dryRun: true,
        outDir: path.join(tmp, 'bad-out'),
        appSourceIconPath: badIconFile,
      }),
      /双层白底|外层白|白底/,
    );
  }
});

test('build-dmg.mjs --dry-run 预检通过；缺少 Electron.app 或混入 x86_64 运行时必须失败退出防空壳坏包', { skip: !IS_MAC_ARM64 }, t => {
  const tmp = makeTempDir();
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const dryOut = path.join(tmp, 'dry-out');
  const cliDry = spawnSync(
    process.execPath,
    [path.join(DESKTOP_ROOT, 'scripts/build-dmg.mjs'), '--dry-run', '--out-dir', dryOut],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.equal(cliDry.status, 0, `--dry-run 应通过: ${cliDry.stderr}`);
  assert.ok(!existsSync(path.join(dryOut, DEFAULT_DMG_NAME)), '--dry-run 不落盘正式 DMG');

  // 缺少 Electron.app 时正式打包必须失败退出，绝不静默产出无法运行的空壳 DMG
  const noRuntimeOut = path.join(tmp, 'no-runtime-out');
  const cleanSrc = path.join(tmp, 'clean-desktop');
  copyCleanDesktopSource(cleanSrc);
  const cliNoRuntime = spawnSync(
    process.execPath,
    [
      path.join(DESKTOP_ROOT, 'scripts/build-dmg.mjs'),
      '--source-dir', cleanSrc,
      '--out-dir', noRuntimeOut,
      '--no-auto-electron',
    ],
    { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, NOMOTO_ELECTRON_APP: '' } },
  );
  assert.notEqual(cliNoRuntime.status, 0, '缺少 Electron.app 必须非零失败退出');
  assert.ok(!existsSync(path.join(noRuntimeOut, DEFAULT_DMG_NAME)), '失败后不得残留 DMG');

  // Intel x86_64 二进制冒充 Apple Silicon 运行时 -> 必须拦截
  const x64Probe = spawnSync('/usr/bin/clang', ['-arch', 'x86_64', '-x', 'c', '-', '-o', path.join(tmp, 'x64-probe')], {
    input: 'int main(void){return 0;}\n',
    encoding: 'utf8',
  });
  if (x64Probe.status === 0) {
    const x64App = createCompiledElectronAppFixture(path.join(tmp, 'x64-fixture'), { arch: 'x86_64' });
    assert.throws(
      () => buildDmg({
        sourceDir: cleanSrc,
        outDir: path.join(tmp, 'x64-out'),
        electronAppPath: x64App,
      }),
      /arm64|Apple Silicon/,
    );
  }
});

test('打包拒绝显式选中的 Electron 41，且不会生成 DMG', { skip: !IS_MAC_ARM64 }, t => {
  const tmp = makeTempDir();
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const electronAppPath = createCompiledElectronAppFixture(path.join(tmp, 'electron41'), { version: '41.0.0' });
  const outDir = path.join(tmp, 'old-runtime');
  assert.throws(() => buildDmg({ electronAppPath, outDir }), /Electron.*41.*42/);
  assert.equal(existsSync(outDir), false);
});

test('敏感文件、运行目录与缺失核心文件拦截：混入 rules.json、密钥、AGENT_AUTOLOOP_HOME 或私钥文本均必须失败退出', { skip: !IS_MAC_ARM64 }, t => {
  const tmp = makeTempDir();
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const electronAppPath = createCompiledElectronAppFixture(path.join(tmp, 'fixture'));

  const cases = [
    {
      name: '混入 rules.json',
      mutate: srcDir => writeFileSync(path.join(srcDir, 'rules.json'), '{"rules":[]}'),
      pattern: /rules\.json|敏感|禁止打入/,
    },
    {
      name: '混入密钥文件 master.key / .env',
      mutate: srcDir => writeFileSync(path.join(srcDir, 'master.key'), 'super-secret-master-key'),
      pattern: /master\.key|密钥|敏感/,
    },
    {
      name: '混入 AGENT_AUTOLOOP_HOME 运行目录',
      mutate: (srcDir, homeDir) => {
        mkdirSync(homeDir, { recursive: true });
        writeFileSync(path.join(homeDir, 'config.json'), '{}');
      },
      useHomeInsideSource: true,
      pattern: /AGENT_AUTOLOOP_HOME|运行目录|config\.json/,
    },
    {
      name: '源码中硬编码真实凭据/私钥文本',
      mutate: srcDir => {
        const leakToken = ['ghp', '_1234567890abcdefghijklmnopqrstuv'].join('');
        writeFileSync(path.join(srcDir, 'src/leaked.mjs'), `export const BAD = "${leakToken}";\n`);
      },
      pattern: /凭据|密钥|token|敏感/i,
    },
    {
      name: '缺失核心客户端入口 src/main.mjs',
      mutate: srcDir => rmSync(path.join(srcDir, 'src/main.mjs'), { force: true }),
      pattern: /缺失|main\.mjs/,
    },
    {
      name: '越界符号链接试图将外部文件带入安装包',
      mutate: srcDir => {
        const outsideSecret = path.join(tmp, 'outside-plain.txt');
        writeFileSync(outsideSecret, 'external-data');
        symlinkSync(outsideSecret, path.join(srcDir, 'src/escaped-link.txt'));
      },
      pattern: /符号链接|越界/,
    },
  ];

  for (const item of cases) {
    const srcDir = path.join(tmp, `src-${Math.random().toString(36).slice(2, 8)}`);
    const outDir = path.join(tmp, `out-${Math.random().toString(36).slice(2, 8)}`);
    copyCleanDesktopSource(srcDir);
    const autoloopHome = item.useHomeInsideSource ? path.join(srcDir, 'runtime-home') : path.join(tmp, 'external-home');
    item.mutate(srcDir, autoloopHome);

    assert.throws(
      () => buildDmg({
        sourceDir: srcDir,
        outDir,
        electronAppPath,
        autoloopHome,
      }),
      item.pattern,
      `${item.name} 必须阻断构建`,
    );
    assert.ok(!existsSync(path.join(outDir, DEFAULT_DMG_NAME)), `${item.name} 失败后不得产出 DMG`);
    assert.ok(!existsSync(path.join(outDir, `${DEFAULT_DMG_NAME}.sha256`)), `${item.name} 失败后不得产出 .sha256`);
  }
});

test('体积上限守门（< 300MB）与 Apple Silicon 真机可挂载 DMG + 同名 .sha256 端到端校验', { skip: !IS_MAC_ARM64 }, t => {
  const tmp = makeTempDir();
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  assert.equal(DEFAULT_MAX_DMG_BYTES, 300 * 1024 * 1024, '默认体积上限必须严格为 300MB');

  const electronAppPath = createCompiledElectronAppFixture(path.join(tmp, 'fixture-ok'));
  const cleanSrc = path.join(tmp, 'clean-src');
  copyCleanDesktopSource(cleanSrc);

  // 1) 超出体积上限时构建必须失败退出并清理半成品
  const tinyLimitOut = path.join(tmp, 'oversize-out');
  assert.throws(
    () => buildDmg({
      sourceDir: cleanSrc,
      outDir: tinyLimitOut,
      electronAppPath,
      maxBytes: 1024,
    }),
    /超过上限|300MB|体积/,
  );
  assert.ok(!existsSync(path.join(tinyLimitOut, DEFAULT_DMG_NAME)), '超限失败后不得残留坏包');

  // 精确边界：等于 300MB（非 < 300MB）也必须被 verifyDmgSizeLimit 拒绝
  const fakeBig = path.join(tmp, 'boundary.dmg');
  writeFileSync(fakeBig, Buffer.alloc(16, 1));
  assert.throws(() => verifyDmgSizeLimit(fakeBig, { maxBytes: 16 }), /超过上限|体积/);

  // 2) SHA-256 写入后自检不一致时构建必须失败退出并清理坏包
  const badShaOut = path.join(tmp, 'bad-sha-out');
  assert.throws(
    () => buildDmg({
      sourceDir: cleanSrc,
      outDir: badShaOut,
      electronAppPath,
      _corruptPendingShaForTest: true,
    }),
    /SHA-256/i,
  );
  assert.ok(!existsSync(path.join(badShaOut, DEFAULT_DMG_NAME)), 'SHA-256 自检不一致不得产出 DMG');

  // 3) 真实构建 Apple Silicon arm64 DMG 与同名 .sha256
  const outDir = path.join(tmp, 'release-out');
  const built = buildDmg({
    sourceDir: cleanSrc,
    outDir,
    electronAppPath,
  });

  assert.equal(path.basename(built.dmgPath), 'NoMoTo-macOS-arm64.dmg');
  assert.equal(path.basename(built.sha256Path), 'NoMoTo-macOS-arm64.dmg.sha256');
  assert.ok(existsSync(built.dmgPath), '必须产出 .dmg');
  assert.ok(existsSync(built.sha256Path), '必须产出同名 .dmg.sha256');
  assert.ok(built.sizeBytes > 0 && built.sizeBytes < DEFAULT_MAX_DMG_BYTES, 'DMG 体积必须 < 300MB');

  // 系统 shasum -a 256 -c 原生命令行校验通过
  const shasumCheck = spawnSync('/usr/bin/shasum', ['-a', '256', '-c', path.basename(built.sha256Path)], {
    cwd: outDir,
    encoding: 'utf8',
  });
  assert.equal(shasumCheck.status, 0, `shasum -a 256 -c 校验应通过: ${shasumCheck.stderr || shasumCheck.stdout}`);

  // 篡改 .sha256 或缺失 .sha256 时 verifyDmgSha256File 与 --verify-only CLI 均必须报错非零退出
  const tamperedSha = path.join(tmp, 'tampered.dmg.sha256');
  const flipped = built.sha256.startsWith('a') ? `b${built.sha256.slice(1)}` : `a${built.sha256.slice(1)}`;
  writeFileSync(tamperedSha, `${flipped}  ${path.basename(built.dmgPath)}\n`);
  assert.throws(() => verifyDmgSha256File(built.dmgPath, tamperedSha), /SHA-256/i);

  const cliVerifyOk = spawnSync(
    process.execPath,
    [path.join(DESKTOP_ROOT, 'scripts/build-dmg.mjs'), '--verify-only', built.dmgPath],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.equal(cliVerifyOk.status, 0, `--verify-only 正常包应通过: ${cliVerifyOk.stderr}`);

  // 4) 真实挂载 DMG 核验包内结构、arm64 二进制架构、ad-hoc 签名、Framework 符号链接保持与官方图标解析
  const mountPoint = path.join(tmp, 'mnt');
  mkdirSync(mountPoint, { recursive: true });
  const attach = spawnSync(
    '/usr/bin/hdiutil',
    ['attach', '-readonly', '-nobrowse', '-noverify', '-mountpoint', mountPoint, built.dmgPath],
    { encoding: 'utf8' },
  );
  assert.equal(attach.status, 0, `hdiutil attach 挂载失败: ${attach.stderr}`);
  try {
    const appBundle = path.join(mountPoint, 'NoMoTo.app');
    assert.ok(existsSync(appBundle), '挂载卷内必须包含 NoMoTo.app');
    assert.equal(lstatSync(path.join(mountPoint, 'Applications')).isSymbolicLink(), true, '必须提供 Applications 拖拽符号链接');
    assert.ok(existsSync(path.join(mountPoint, '.VolumeIcon.icns')), '挂载卷应携带官方满幅卷图标');

    const mainExec = path.join(appBundle, 'Contents/MacOS/NoMoTo');
    assert.ok(existsSync(mainExec), '主可执行文件必须重命名为 NoMoTo');
    const plistJson = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(appBundle, 'Contents/Info.plist')], { encoding: 'utf8' });
    assert.equal(plistJson.status, 0, `读取 Info.plist 失败: ${plistJson.stderr}`);
    const parsedPlist = JSON.parse(plistJson.stdout);
    assert.equal(parsedPlist.NSUserNotificationAlertStyle, 'alert', '主程序 Info.plist 必须声明 NSUserNotificationAlertStyle=alert');
    const lipo = spawnSync('/usr/bin/lipo', ['-archs', mainExec], { encoding: 'utf8' });
    assert.equal(lipo.status, 0);
    assert.equal(lipo.stdout.trim(), 'arm64', '主可执行文件必须为纯正 Apple Silicon arm64');

    const codesignVerify = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appBundle], { encoding: 'utf8' });
    assert.equal(codesignVerify.status, 0, `NoMoTo.app ad-hoc 签名校验应通过: ${codesignVerify.stderr}`);

    // Framework 符号链接未被破坏复制、Helper 子包已随品牌重命名
    const fwCurrent = path.join(appBundle, 'Contents/Frameworks/Electron Framework.framework/Versions/Current');
    assert.equal(lstatSync(fwCurrent).isSymbolicLink(), true, 'Framework 内部 Versions/Current 必须保持符号链接');
    assert.ok(
      existsSync(path.join(appBundle, 'Contents/Frameworks/NoMoTo Helper (Renderer).app/Contents/MacOS/NoMoTo Helper (Renderer)')),
      'Helper 子包必须同步重命名为 NoMoTo Helper',
    );

    // 包内应用资源与官方图标解析正常，且不含 default_app.asar、test/、rules.json 或密钥
    const packagedAppDir = path.join(appBundle, 'Contents/Resources/app');
    assert.ok(existsSync(path.join(appBundle, 'Contents/Resources/icon.icns')));
    assert.ok(!existsSync(path.join(appBundle, 'Contents/Resources/default_app.asar')));
    assert.ok(existsSync(path.join(packagedAppDir, 'src/main.mjs')));
    assert.ok(!existsSync(path.join(packagedAppDir, 'test')));
    assert.ok(!existsSync(path.join(packagedAppDir, 'rules.json')));

    const resolvedIcons = resolveOfficialIcons({
      desktopDir: packagedAppDir,
      repoRoot: path.join(appBundle, 'Contents/Resources'),
    });
    assert.equal(resolvedIcons.appIconPath, path.join(packagedAppDir, 'assets/icon.png'));
    assert.equal(resolvedIcons.trayIconPath, path.join(packagedAppDir, 'assets/trayTemplate.png'));
    assertFullBleedNoDoubleWhiteIcon(resolvedIcons.appIconPath);
    assertMonochromeTemplateIcon(resolvedIcons.trayIconPath);
  } finally {
    const detach = spawnSync('/usr/bin/hdiutil', ['detach', mountPoint], { encoding: 'utf8' });
    if (detach.status !== 0) {
      spawnSync('/usr/bin/hdiutil', ['detach', '-force', mountPoint], { encoding: 'utf8' });
    }
  }

  // verifyBuiltDmg 完整挂载审查接口一致通过
  const verified = verifyBuiltDmg(built.dmgPath);
  assert.equal(verified.sha256, built.sha256);
});

test('首次打开指引文档 docs/install/macos-dmg-guide.md 覆盖 SHA-256 校验、拖拽安装、Gatekeeper 放行、双台绑定与卸载回退', () => {
  const guidePath = path.join(REPO_ROOT, 'docs/install/macos-dmg-guide.md');
  assert.ok(existsSync(guidePath), '缺少 docs/install/macos-dmg-guide.md');
  const doc = readFileSync(guidePath, 'utf8');

  assert.match(doc, /Apple Silicon|arm64/);
  assert.match(doc, /shasum -a 256 -c NoMoTo-macOS-arm64\.dmg\.sha256/);
  assert.match(doc, /NoMoTo\.app/);
  assert.match(doc, /Applications|应用程序/);
  assert.match(doc, /Gatekeeper|未公证/);
  assert.match(doc, /隐私与安全性/);
  assert.match(doc, /仍要打开/);
  assert.match(doc, /绑定控制台/);
  assert.match(doc, /Cmd\+Q/);
  assert.match(doc, /卸载|回退/);
  assert.match(doc, /不影响.*服务端|不影响.*控制台/);
});

test('build-dmg 编译并 ad-hoc 签名原生通知权限探针（Contents/MacOS/notify-permission，arm64）', { skip: !IS_MAC_ARM64 }, t => {
  const tmp = makeTempDir();
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const electronAppPath = createCompiledElectronAppFixture(path.join(tmp, 'fixture-notify'));
  const srcWithNative = path.join(tmp, 'src-with-native');
  copyCleanDesktopSource(srcWithNative);
  mkdirSync(path.join(srcWithNative, 'native'), { recursive: true });
  cpSync(
    path.join(DESKTOP_ROOT, 'native/notify-permission.swift'),
    path.join(srcWithNative, 'native/notify-permission.swift'),
  );

  const outDir = path.join(tmp, 'out-notify');
  const built = buildDmg({
    sourceDir: srcWithNative,
    outDir,
    electronAppPath,
  });

  const mountPoint = path.join(tmp, 'mnt-notify');
  mkdirSync(mountPoint, { recursive: true });
  const attach = spawnSync(
    '/usr/bin/hdiutil',
    ['attach', '-readonly', '-nobrowse', '-noverify', '-mountpoint', mountPoint, built.dmgPath],
    { encoding: 'utf8' },
  );
  assert.equal(attach.status, 0, `hdiutil attach 失败: ${attach.stderr}`);
  const badBin = path.join(tmp, 'notify-permission');
  try {
    const appBundle = path.join(mountPoint, 'NoMoTo.app');
    const probeBin = path.join(appBundle, 'Contents/MacOS/notify-permission');
    assert.ok(existsSync(probeBin), 'NoMoTo.app 必须包含编译后的 Contents/MacOS/notify-permission');
    const lipo = spawnSync('/usr/bin/lipo', ['-archs', probeBin], { encoding: 'utf8' });
    assert.equal(lipo.status, 0);
    assert.equal(lipo.stdout.trim(), 'arm64', 'notify-permission 必须为 arm64 架构');
    const codesignProbe = spawnSync('/usr/bin/codesign', ['--verify', '--strict', probeBin], { encoding: 'utf8' });
    assert.equal(codesignProbe.status, 0, `notify-permission 签名校验失败: ${codesignProbe.stderr}`);
    const probeIdentifier = readBinarySigningIdentifier(probeBin);
    const appIdentifier = readBinarySigningIdentifier(appBundle);
    assert.equal(appIdentifier, DESKTOP_BUNDLE_ID, 'NoMoTo.app 签名标识应等于 CFBundleIdentifier');
    assert.equal(
      probeIdentifier,
      DESKTOP_BUNDLE_ID,
      `notify-permission 签名标识必须与主程序 CFBundleIdentifier 一致（实际: ${probeIdentifier}）`,
    );
    assert.equal(verifyBinarySigningIdentifier(probeBin, DESKTOP_BUNDLE_ID), DESKTOP_BUNDLE_ID);
    const codesignBundle = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appBundle], { encoding: 'utf8' });
    assert.equal(codesignBundle.status, 0, `含探针的 NoMoTo.app 整包签名校验失败: ${codesignBundle.stderr}`);
    cpSync(probeBin, badBin);
  } finally {
    const detach = spawnSync('/usr/bin/hdiutil', ['detach', mountPoint], { encoding: 'utf8' });
    if (detach.status !== 0) spawnSync('/usr/bin/hdiutil', ['detach', '-force', mountPoint], { encoding: 'utf8' });
  }

  // verifyBuiltDmg 挂载核验应同步校验探针签名标识
  const verified = verifyBuiltDmg(built.dmgPath);
  assert.equal(verified.sha256, built.sha256);

  // 反向回归：不带 --identifier 签名得到的默认文件名标识必须被 verifyBinarySigningIdentifier 拦截
  const badSign = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', badBin], { encoding: 'utf8' });
  assert.equal(badSign.status, 0);
  assert.notEqual(readBinarySigningIdentifier(badBin), DESKTOP_BUNDLE_ID);
  assert.throws(() => verifyBinarySigningIdentifier(badBin, DESKTOP_BUNDLE_ID), /签名标识不一致/);
});
