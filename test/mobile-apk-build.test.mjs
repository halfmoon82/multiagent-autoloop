// apk-release-script 节点边界测试：授权后生成平台并注入 CAMERA/相机硬件声明、minSdk=23、
// 内置壳加载本地 www（不烧死控制台地址，API 走原生 HTTP），再用仓库外密钥库 zipalign + apksigner 签名并产出 sha256。
// 全程用临时目录 + PATH 上的假命令，不调用真 SDK/密钥库、不改真实仓库文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILD_SCRIPT = path.join(ROOT, 'mobile', 'app', 'build-apk.mjs');
const INDEX_HTML = path.join(ROOT, 'mobile', 'app', 'www', 'index.html');

const MANIFEST_REL = path.join('android', 'app', 'src', 'main', 'AndroidManifest.xml');
const VARS_REL = path.join('android', 'variables.gradle');
const ASSET_CFG_REL = path.join('android', 'app', 'src', 'main', 'assets', 'capacitor.config.json');
const UNSIGNED_REL = path.join('android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release-unsigned.apk');
const APK_DATE = '2026-11-29';
const APK_VERSION = '9.9.9-test';
const APK_NAME = `nomoto-${APK_DATE}-v${APK_VERSION}.apk`;
const SIGNED_REL = path.join('apk', APK_NAME);
const LOCAL_SHELL_URL = 'https://localhost/';

function shLog(file, prefix) {
  return `#!/bin/sh\nprintf '%s\\n' "${prefix} $*" >> ${JSON.stringify(file)}\n`;
}

// 生成工程里某个类的编译产物路径（与 AGP 的 javac 输出目录结构一致的最小替身）。
function compiledClassPath(dir, fqn) {
  return path.join(dir, 'android', 'app', 'build', 'intermediates', 'javac', 'release', 'classes', ...fqn.split('.')) + '.class';
}

function makeSandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), 'apk-build-node-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin, { recursive: true });

  // 源配置由脚本读取；autoloop.minSdkVersion 已是 23（门禁），server.url 不应被脚本写回源文件。
  writeFileSync(path.join(dir, 'capacitor.config.json'), JSON.stringify({
    appId: 'cool.autoloop.console',
    webDir: 'www',
    server: { androidScheme: 'https' },
    autoloop: { android: { minSdkVersion: 23 } },
  }, null, 2));

  // 模拟 cap add android 生成的平台：清单缺 CAMERA、minSdk 仍为默认 22。
  const manifest = path.join(dir, MANIFEST_REL);
  mkdirSync(path.dirname(manifest), { recursive: true });
  writeFileSync(manifest, '<?xml version="1.0" encoding="utf-8"?>\n'
    + '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="cool.autoloop.console">\n'
    + '  <uses-sdk android:minSdkVersion="22" android:targetSdkVersion="34" />\n'
    + '  <application android:label="NoMoTo">\n'
    + '    <activity android:name="cool.autoloop.console.MainActivity" android:exported="true"></activity>\n'
    + '  </application>\n'
    + '</manifest>\n');
  const vars = path.join(dir, VARS_REL);
  mkdirSync(path.dirname(vars), { recursive: true });
  writeFileSync(vars, 'ext {\n  minSdkVersion = 22\n  compileSdkVersion = 34\n}\n');
  const assetCfg = path.join(dir, ASSET_CFG_REL);
  mkdirSync(path.dirname(assetCfg), { recursive: true });
  writeFileSync(assetCfg, JSON.stringify({
    appId: 'cool.autoloop.console',
    appName: 'NoMoTo',
    server: { androidScheme: 'https' },
  }, null, 2));
  const unsigned = path.join(dir, UNSIGNED_REL);
  mkdirSync(path.dirname(unsigned), { recursive: true });
  writeFileSync(unsigned, 'fake-unsigned-apk-payload');

  // 自写原生源码与离线兜底页：由 scaffold 节点入库，构建期拷入生成的 android 工程并合并。
  const native = path.join(dir, 'native');
  mkdirSync(path.join(native, 'java', 'cool', 'autoloop', 'console', 'auth'), { recursive: true });
  writeFileSync(path.join(native, 'java', 'cool', 'autoloop', 'console', 'MainActivity.java'),
    'package cool.autoloop.console;\npublic class MainActivity {}\n');
  writeFileSync(path.join(native, 'manifest-additions.xml'),
    '<?xml version="1.0" encoding="utf-8"?>\n'
    + '<manifest-additions xmlns:android="http://schemas.android.com/apk/res/android">\n'
    + '  <uses-permission android:name="android.permission.CAMERA" />\n'
    + '  <uses-permission android:name="android.permission.RECORD_AUDIO" />\n'
    + '  <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />\n'
    + '  <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />\n'
    + '  <uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC" />\n'
    + '  <uses-permission android:name="android.permission.USE_BIOMETRIC" />\n'
    + '  <activity-config android:windowSoftInputMode="adjustResize" />\n'
    + '  <application>\n'
    + '    <service android:name="cool.autoloop.console.notify.ForegroundService" android:exported="false" android:foregroundServiceType="dataSync" />\n'
    + '  </application>\n'
    + '</manifest-additions>\n');
  writeFileSync(path.join(native, 'gradle-dependencies.gradle'),
    'dependencies {\n'
    + '  implementation "androidx.biometric:biometric:1.1.0"\n'
    + '  implementation "androidx.security:security-crypto:1.1.0-alpha06"\n'
    + '}\n');
  const wwwDir = path.join(dir, 'www');
  mkdirSync(wwwDir, { recursive: true });
  writeFileSync(path.join(wwwDir, 'offline.html'), '<html><head>'
    + '<meta name="autoloop-console-mobile-url" content="">'
    + '</head><body>网络不可用<button id="retry">重试</button></body></html>\n');
  const assetsPublic = path.join(dir, 'android', 'app', 'src', 'main', 'assets', 'public');
  mkdirSync(assetsPublic, { recursive: true });
  writeFileSync(path.join(assetsPublic, 'offline.html'), readFileSync(path.join(wwwDir, 'offline.html')));
  writeFileSync(path.join(dir, 'android', 'app', 'build.gradle'),
    'apply plugin: "com.android.application"\n\ndependencies {\n  implementation "androidx.core:core:1.0.0"\n}\n');
  // Capacitor 生成的工程顶层 build.gradle：华为 HMS 仓库要靠它声明（见 RED 10b）。
  writeFileSync(path.join(dir, 'android', 'build.gradle'),
    'buildscript {\n  repositories {\n    google()\n  }\n}\n\nallprojects {\n  repositories {\n    google()\n    mavenCentral()\n  }\n}\n');

  // 构建工具假命令：只记录参数，不调用真实 SDK。
  const commands = path.join(dir, 'commands.log');
  const signing = path.join(dir, 'signing.log');
  const gradlew = path.join(dir, 'android', 'gradlew');
  writeFileSync(gradlew, shLog(commands, 'gradlew'), { mode: 0o755 });
  writeFileSync(path.join(bin, 'npx'), shLog(commands, 'npx'), { mode: 0o755 });
  writeFileSync(path.join(bin, 'zipalign'),
    '#!/bin/sh\n'
    + `printf '%s\\n' "zipalign $*" >> ${JSON.stringify(signing)}\n`
    + 'cp "$4" "$5"\n', { mode: 0o755 });
  writeFileSync(path.join(bin, 'apksigner'),
    '#!/bin/sh\n'
    + `printf '%s\\n' "apksigner $*" >> ${JSON.stringify(signing)}\n`
    + 'prev=""; out=""\n'
    + 'for arg in "$@"; do\n'
    + '  if [ "$prev" = "--out" ]; then out="$arg"; fi\n'
    + '  prev="$arg"\n'
    + 'done\n'
    + 'if [ -n "$out" ]; then printf "signed-apk-payload" > "$out"; printf "v4-idsig" > "$out.idsig"; fi\n', { mode: 0o755 });

  // 服务声明对应的自写类（清单声明的前台服务必须真实存在于源码与编译产物中）。
  mkdirSync(path.join(native, 'java', 'cool', 'autoloop', 'console', 'notify'), { recursive: true });
  writeFileSync(path.join(native, 'java', 'cool', 'autoloop', 'console', 'notify', 'ForegroundService.java'),
    'package cool.autoloop.console.notify;\npublic class ForegroundService {}\n');
  // 假编译产物：fake gradlew 不产出类文件，这里预置与源码一一对应的 .class（签名前校验读取）。
  for (const fqn of ['cool.autoloop.console.MainActivity', 'cool.autoloop.console.notify.ForegroundService']) {
    const classFile = compiledClassPath(dir, fqn);
    mkdirSync(path.dirname(classFile), { recursive: true });
    writeFileSync(classFile, 'fake-class-bytes');
  }

  // 页面视图模型（mobile/src 的最小替身）：构建期拷进 assets/public/src。
  const mobileSrc = path.join(dir, 'mobile-src');
  mkdirSync(path.join(mobileSrc, 'core'), { recursive: true });
  writeFileSync(path.join(mobileSrc, 'core', 'index.mjs'), 'export const ok = true;\n');

  // 仓库外密钥库（仅存在于临时目录，绝不入库）。
  writeFileSync(path.join(dir, 'release.jks'), 'fake-keystore-bytes');
  copyFileSync(BUILD_SCRIPT, path.join(dir, 'build-apk.mjs'));
  copyFileSync(path.join(ROOT, 'mobile/app/merge-native-gradle.mjs'), path.join(dir, 'merge-native-gradle.mjs'));
  return { dir, commands, signing };
}

function runBuild(box, overrides = {}, { authorized = true } = {}) {
  const dir = box.dir || box;
  const bin = path.join(dir, 'bin');
  const env = {
    ...process.env,
    ANDROID_HOME: dir,
    ANDROID_SDK_ROOT: dir,
    AUTOLOOP_APK_KEYSTORE: path.join(dir, 'release.jks'),
    AUTOLOOP_APK_KEYSTORE_PASSWORD: 'ks-secret',
    AUTOLOOP_APK_KEY_ALIAS: 'release',
    AUTOLOOP_APK_KEY_PASSWORD: 'key-secret',
    AUTOLOOP_APK_ZIPALIGN: 'zipalign',
    AUTOLOOP_APK_APKSIGNER: 'apksigner',
    AUTOLOOP_APK_OUT_DIR: path.join(dir, 'apk'), // 隔离到沙箱，避免写到真实仓库根 apk/
    AUTOLOOP_APK_BUILD_DATE: APK_DATE,
    AUTOLOOP_APK_VERSION: APK_VERSION,
    PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
    AUTOLOOP_MOBILE_SRC_DIR: path.join(dir, 'mobile-src'),
    ...overrides,
  };
  if (authorized) env.AUTOLOOP_APK_BUILD_AUTHORIZED = '1';
  else delete env.AUTOLOOP_APK_BUILD_AUTHORIZED;
  return spawnSync(process.execPath, [path.join(dir, 'build-apk.mjs')], {
    cwd: dir, env, encoding: 'utf8', timeout: 20000,
  });
}

function ok(result) {
  assert.equal(result.error, undefined, `脚本应能启动：${result.error?.message || ''}`);
  assert.equal(result.status, 0, `授权构建应成功：code=${result.status}\nstdout=${result.stdout}\nstderr=${result.stderr}`);
}

// --- RED 1：清单注入 CAMERA 权限与 camera 硬件非必需声明 ---
test('授权构建在生成的 AndroidManifest 注入 CAMERA 权限与相机硬件非必需声明', () => {
  const box = makeSandbox();
  try {
    ok(runBuild(box));
    const manifest = readFileSync(path.join(box.dir, MANIFEST_REL), 'utf8');
    assert.match(manifest, /<uses-permission\s+android:name="android\.permission\.CAMERA"\s*\/>/);
    assert.match(manifest, /<uses-feature\s+android:name="android\.hardware\.camera"\s+android:required="false"\s*\/>/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 2：minSdk 设为 23（variables.gradle 与清单 uses-sdk） ---
test('授权构建把 minSdk 从默认 22 提升到 23', () => {
  const box = makeSandbox();
  try {
    ok(runBuild(box));
    const vars = readFileSync(path.join(box.dir, VARS_REL), 'utf8');
    assert.match(vars, /minSdkVersion\s*=\s*23\b/);
    assert.doesNotMatch(vars, /minSdkVersion\s*=\s*22\b/);
    const manifest = readFileSync(path.join(box.dir, MANIFEST_REL), 'utf8');
    assert.match(manifest, /android:minSdkVersion="23"/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 3（console-hub 改）：不烧死控制台地址——加载本地壳、不放行远程导航、API 走原生 HTTP ---
test('授权构建不把控制台地址烧进 APK：无 server.url/allowNavigation，启用 CapacitorHttp 并拷入 mobile/src', () => {
  const box = makeSandbox();
  try {
    ok(runBuild(box));
    const cfg = JSON.parse(readFileSync(path.join(box.dir, ASSET_CFG_REL), 'utf8'));
    assert.equal(cfg.server.url, undefined, '不得把单个控制台地址烧进 server.url');
    assert.equal(cfg.server.allowNavigation, undefined, '本地壳不放行任何远程导航');
    assert.equal(cfg.server.androidScheme, 'https');
    assert.equal(cfg.server.errorPath, 'offline.html');
    assert.equal(cfg.plugins?.CapacitorHttp?.enabled, true, '连接控制台的请求走原生 HTTP');
    assert.doesNotMatch(readFileSync(BUILD_SCRIPT, 'utf8'), /socialmore/, '构建脚本不得含固定控制台地址');
    const copied = path.join(box.dir, 'android', 'app', 'src', 'main', 'assets', 'public', 'src', 'core', 'index.mjs');
    assert.ok(existsSync(copied), 'mobile/src 视图模型应拷入本地壳 assets/public/src');
    // 构建期只改生成产物的配置，不写回被跟踪的源 capacitor.config.json。
    const source = JSON.parse(readFileSync(path.join(box.dir, 'capacitor.config.json'), 'utf8'));
    assert.equal(source.server.url, undefined);
    assert.equal(source.server.allowNavigation, undefined);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 4：zipalign / apksigner 用仓库外密钥库签名，产物与 sha256 写入仓库根 apk/ ---
test('授权构建用环境变量密钥库签名并把产物与 sha256 写入仓库根 apk/', () => {
  const box = makeSandbox();
  try {
    ok(runBuild(box));
    const signing = readFileSync(box.signing, 'utf8');
    assert.match(signing, /zipalign\s+-v\s+-p\s+4\s+.*app-release-unsigned\.apk\s+.*app-release-aligned\.apk/);
    assert.match(signing, /apksigner\s+sign\s+--ks\s+.*release\.jks\s+--ks-key-alias\s+release\s+--ks-pass\s+pass:ks-secret\s+--key-pass\s+pass:key-secret\s+--out\s+.*\.apk/);

    const signed = path.join(box.dir, SIGNED_REL);
    assert.ok(existsSync(signed), '签名后产物应写入仓库根 apk/');
    const digest = createHash('sha256').update(readFileSync(signed)).digest('hex');
    assert.match(readFileSync(`${signed}.sha256`, 'utf8'), new RegExp(digest), 'sha256 文件应含签名产物摘要');
    assert.ok(!readdirSync(path.dirname(signed)).some(name => /secret|keystore|jks/i.test(name)), 'apk/ 不得出现密钥库或口令文件');
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 5：缺密钥库环境变量时拒绝且不留半成品 ---
test('缺密钥库环境变量时以非零码退出并给出可读原因，不产出半成品', () => {
  const box = makeSandbox();
  try {
    const result = runBuild(box, { AUTOLOOP_APK_KEYSTORE: '' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, /AUTOLOOP_APK_KEYSTORE/);
    assert.ok(!existsSync(path.join(box.dir, SIGNED_REL)), '不得留下签名半成品');
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 6：缺 SDK 时拒绝 ---
test('缺 Android SDK 时以非零码退出并给出可读原因', () => {
  const box = makeSandbox();
  try {
    const missing = path.join(box.dir, 'no-sdk-here');
    const result = runBuild(box, { ANDROID_HOME: missing, ANDROID_SDK_ROOT: missing });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, /SDK/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 7：未授权时与现状一致只提示、不改任何文件 ---
test('未授权时只提示并以退出码 2 拒绝，不改动任何文件', () => {
  const box = makeSandbox();
  try {
    const result = runBuild(box, {}, { authorized: false });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /未获单独授权/);
    assert.match(readFileSync(path.join(box.dir, MANIFEST_REL), 'utf8'), /android:minSdkVersion="22"/, '未授权不得改清单');
    const assetCfg = JSON.parse(readFileSync(path.join(box.dir, ASSET_CFG_REL), 'utf8'));
    assert.equal(assetCfg.server.url, undefined, '未授权不得改 capacitor 配置');
    assert.ok(!existsSync(path.join(box.dir, SIGNED_REL)), '未授权不得产出 APK');
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 8：内置壳预置默认控制台地址，避免手工注入 ---
test('www/index.html 预置默认控制台地址与同源 /mobile/ 说明', () => {
  const html = readFileSync(INDEX_HTML, 'utf8');
  assert.match(html, /id="base-url"[^>]*value="https:\/\/auto\.socialmore\.net"/, '控制台地址应预置默认值，不必手工注入');
  assert.match(html, /https:\/\/auto\.socialmore\.net\/mobile\//, '应说明打包版直接加载同源 /mobile/');
});

// --- RED 9：原生权限与前台服务声明一次性合并进生成的 manifest ---
test('授权构建把全部原生权限与前台服务声明合并进 AndroidManifest', () => {
  const box = makeSandbox();
  try {
    ok(runBuild(box));
    const manifest = readFileSync(path.join(box.dir, MANIFEST_REL), 'utf8');
    for (const permission of ['CAMERA', 'RECORD_AUDIO', 'POST_NOTIFICATIONS', 'FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_DATA_SYNC', 'USE_BIOMETRIC']) {
      assert.match(manifest, new RegExp(`android\\.permission\\.${permission}`), `缺少权限 ${permission}`);
    }
    assert.match(manifest, /<service[^>]*ForegroundService[^>]*>/, '缺少前台服务声明');
    assert.match(manifest, /<activity[^>]*android:windowSoftInputMode="adjustResize"/, '键盘应 adjustResize');
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 10：gradle 片段合并 biometric 与 security-crypto ---
test('授权构建把 androidx.biometric 与 security-crypto 依赖合并进 build.gradle', () => {
  const box = makeSandbox();
  try {
    ok(runBuild(box));
    const gradle = readFileSync(path.join(box.dir, 'android', 'app', 'build.gradle'), 'utf8');
    assert.match(gradle, /androidx\.biometric:biometric/);
    assert.match(gradle, /androidx\.security:security-crypto/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 10b：华为 Maven 仓库由构建脚本声明，不依赖 CI 或本机临时 init 脚本 ---
test('授权构建在生成的顶层 build.gradle 声明华为 Maven 仓库，且重复构建不重复追加', () => {
  const box = makeSandbox();
  try {
    ok(runBuild(box));
    const rootGradle = path.join(box.dir, 'android', 'build.gradle');
    const once = readFileSync(rootGradle, 'utf8');
    assert.match(once, /maven\s*\{\s*url\s+['"]https:\/\/developer\.huawei\.com\/repo\/['"]\s*\}/);
    assert.equal(once.split('developer.huawei.com/repo/').length - 1, 1, '只声明一次');
    assert.match(once, /mavenCentral\(\)/, '保留生成工程原有仓库');
    ok(runBuild(box));
    const twice = readFileSync(rootGradle, 'utf8');
    assert.equal(twice.split('developer.huawei.com/repo/').length - 1, 1, '第二次构建不重复追加');
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 10c：URL 仅出现在注释或别的上下文里不算已声明，仍要追加真正的仓库声明 ---
test('顶层 build.gradle 只在注释里提到华为地址时，仍追加真正的 maven 声明', () => {
  const box = makeSandbox();
  try {
    const rootGradle = path.join(box.dir, 'android', 'build.gradle');
    writeFileSync(rootGradle, `${readFileSync(rootGradle, 'utf8')}// 参考 https://developer.huawei.com/repo/ 文档\n`);
    ok(runBuild(box));
    const gradle = readFileSync(rootGradle, 'utf8');
    assert.match(gradle, /maven\s*\{\s*url\s+'https:\/\/developer\.huawei\.com\/repo\/'\s*\}/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 11：native/java 源码拷入生成的 android 工程 ---
test('授权构建把 native/java 源码拷入生成的 android 工程', () => {
  const box = makeSandbox();
  try {
    ok(runBuild(box));
    const copied = path.join(box.dir, 'android', 'app', 'src', 'main', 'java', 'cool', 'autoloop', 'console', 'MainActivity.java');
    assert.ok(existsSync(copied), '自写 MainActivity 应被拷入 android 工程');
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 12（console-hub 改）：offline.html 的重试回到本地壳入口，不指向固定控制台 ---
test('授权构建把本地壳入口写入内置 offline.html 的 meta', () => {
  const box = makeSandbox();
  try {
    ok(runBuild(box));
    const html = readFileSync(path.join(box.dir, 'android', 'app', 'src', 'main', 'assets', 'public', 'offline.html'), 'utf8');
    assert.ok(html.includes(`name="autoloop-console-mobile-url" content="${LOCAL_SHELL_URL}"`));
    assert.doesNotMatch(html, /socialmore/);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 13：原生源码缺失时非零退出且不产半成品 ---
test('缺少 native 原生源码时非零退出且不产出半成品', () => {
  const box = makeSandbox();
  try {
    rmSync(path.join(box.dir, 'native'), { recursive: true, force: true });
    const result = runBuild(box);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, /native/);
    assert.ok(!existsSync(path.join(box.dir, SIGNED_REL)), '合并失败不得产出 APK');
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 14：清单里被注释掉的权限不算已合并，签名前校验必须拦截且不签名 ---
test('签名前校验拦截只存在于注释中的权限，不签名不产包', () => {
  const box = makeSandbox();
  try {
    const manifest = path.join(box.dir, MANIFEST_REL);
    writeFileSync(manifest, readFileSync(manifest, 'utf8').replace(
      '<application',
      '<!-- <uses-permission android:name="android.permission.RECORD_AUDIO" /> -->\n  <application',
    ));
    const result = runBuild(box);
    assert.equal(result.status, 12, `应以校验码 12 拒绝：code=${result.status}\nstderr=${result.stderr}`);
    assert.match(result.stderr, /RECORD_AUDIO/);
    assert.ok(!existsSync(path.join(box.dir, SIGNED_REL)), '校验失败不得产出 APK');
    assert.ok(!existsSync(box.signing), '校验失败不得进入签名步骤');
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 15：编译产物缺少服务类时签名前拦截 ---
test('签名前校验发现编译产物缺少前台服务类时拒绝签名', () => {
  const box = makeSandbox();
  try {
    rmSync(compiledClassPath(box.dir, 'cool.autoloop.console.notify.ForegroundService'));
    const result = runBuild(box);
    assert.equal(result.status, 12, `应以校验码 12 拒绝：code=${result.status}\nstderr=${result.stderr}`);
    assert.match(result.stderr, /ForegroundService/);
    assert.ok(!existsSync(path.join(box.dir, SIGNED_REL)), '校验失败不得产出 APK');
    assert.ok(!existsSync(box.signing), '校验失败不得进入签名步骤');
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 16：自写 Capacitor 插件未在 MainActivity 注册时拒绝 ---
test('签名前校验发现自写插件未 registerPlugin 时拒绝签名', () => {
  const box = makeSandbox();
  try {
    const pluginDir = path.join(box.dir, 'native', 'java', 'cool', 'autoloop', 'console', 'speech');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(path.join(pluginDir, 'DemoPlugin.java'),
      'package cool.autoloop.console.speech;\n'
      + '@CapacitorPlugin(name = "Demo")\npublic class DemoPlugin extends Plugin {}\n');
    const result = runBuild(box);
    assert.equal(result.status, 12, `应以校验码 12 拒绝：code=${result.status}\nstderr=${result.stderr}`);
    assert.match(result.stderr, /DemoPlugin/);
    assert.match(result.stderr, /注册/);
    assert.ok(!existsSync(path.join(box.dir, SIGNED_REL)), '校验失败不得产出 APK');
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 17（app-apk-build）：产物落仓库根 apk/、文件名含日期与版本、深度 ≤3 可下载 ---
test('app-apk-build：签名产物落仓库根 apk/，文件名含日期与版本且深度 ≤3', () => {
  const box = makeSandbox();
  try {
    ok(runBuild(box, {
      AUTOLOOP_APK_OUT_DIR: path.join(box.dir, 'apk'),
      AUTOLOOP_APK_BUILD_DATE: '2026-11-29',
      AUTOLOOP_APK_VERSION: '1.2.3-test',
    }));
    const rel = path.join('apk', 'nomoto-2026-11-29-v1.2.3-test.apk');
    const signed = path.join(box.dir, rel);
    assert.ok(existsSync(signed), `签名产物应落在 ${rel}，而非 work/apk/nomoto-release.apk`);
    assert.match(path.basename(signed), /^nomoto-\d{4}-\d{2}-\d{2}-v.+\.apk$/, '文件名须含日期与版本');
    assert.ok(rel.split(path.sep).length <= 3, '产物相对仓库根深度须 ≤3 才能被桌面控制台发现');
    const digest = createHash('sha256').update(readFileSync(signed)).digest('hex');
    assert.match(readFileSync(`${signed}.sha256`, 'utf8'), new RegExp(digest), 'sha256 校验和文件应随产物落盘');
    const files = readdirSync(path.dirname(signed));
    assert.ok(!files.some(name => /secret|keystore|jks/i.test(name)), 'apk/ 不得出现密钥库或口令文件');
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 18：未显式指定版本时从 mobile/app/package.json 读取版本号写入文件名 ---
test('app-apk-build：未指定版本时以 mobile/app/package.json 的 version 命名产物', () => {
  const box = makeSandbox();
  try {
    writeFileSync(path.join(box.dir, 'package.json'), JSON.stringify({ name: 'autoloop-mobile-shell', version: '7.7.7' }));
    ok(runBuild(box, {
      AUTOLOOP_APK_OUT_DIR: path.join(box.dir, 'apk'),
      AUTOLOOP_APK_VERSION: '',
    }));
    const files = readdirSync(path.join(box.dir, 'apk'));
    assert.ok(files.some(name => /^nomoto-\d{4}-\d{2}-\d{2}-v7\.7\.7\.apk$/.test(name)),
      `产物文件名应含 package.json 版本 7.7.7，实际：${files.join(', ')}`);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 19（app-apk-build g3）：真实 apksigner 默认在 --out 旁写 v4 的 .idsig；
// 改名只挪了 APK，留下 *.pending.apk.idsig 半截文件。产物目录里不得残留任何 pending 文件，
// v4 签名随正式产物同名改名。
test('app-apk-build：签名后 apk/ 不残留 pending 文件，v4 idsig 随产物同名改名', () => {
  const box = makeSandbox();
  try {
    ok(runBuild(box));
    const dir = path.join(box.dir, 'apk');
    const files = readdirSync(dir);
    assert.deepEqual(files.filter(name => /pending/.test(name)), [], `apk/ 不得残留 pending 文件，实际：${files.join(', ')}`);
    assert.ok(files.includes(`${APK_NAME}.idsig`), `v4 签名应随产物改名为 ${APK_NAME}.idsig，实际：${files.join(', ')}`);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- RED 20（issue #516）：native/res 在构建期拷入生成的 android 工程，冲突文件以 native/res 为准。
// 生成的 android/ 目录不入库，正式图标资源必须走「native/res 源码 + 构建期复制」，这里锁住该行为。
test('build-apk：native/res 拷入生成工程 res，冲突文件以 native/res 为准并补齐新资源', () => {
  const box = makeSandbox();
  try {
    // 生成工程里预置 Capacitor 默认（蓝 X）图标资源，模拟 cap add 产物。
    const genLauncher = path.join(box.dir, 'android', 'app', 'src', 'main', 'res', 'mipmap-xxxhdpi', 'ic_launcher.png');
    mkdirSync(path.dirname(genLauncher), { recursive: true });
    writeFileSync(genLauncher, 'CAPACITOR-DEFAULT-BLUE-X');

    // native/res 提供正式图标资源（一个冲突覆盖、一个新增）。
    const natRes = path.join(box.dir, 'native', 'res');
    mkdirSync(path.join(natRes, 'mipmap-xxxhdpi'), { recursive: true });
    writeFileSync(path.join(natRes, 'mipmap-xxxhdpi', 'ic_launcher.png'), 'AUTOLOOP-FORMAL-ICON');
    mkdirSync(path.join(natRes, 'drawable'), { recursive: true });
    writeFileSync(path.join(natRes, 'drawable', 'ic_stat_autoloop.xml'), '<vector xmlns:android="http://schemas.android.com/apk/res/android"/>');

    ok(runBuild(box));

    assert.equal(readFileSync(genLauncher, 'utf8'), 'AUTOLOOP-FORMAL-ICON', '冲突文件必须被 native/res 覆盖');
    assert.ok(existsSync(path.join(box.dir, 'android', 'app', 'src', 'main', 'res', 'drawable', 'ic_stat_autoloop.xml')),
      'native/res 新增资源（通知小图标）必须拷入生成工程');
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

// --- 检查更新的本地版本：严格 x.y.z 才写入包内 app-version.json，试验版本号不让构建失败 ---
test('构建写入包内 app-version.json：x.y.z 写入；带后缀的试验版本不写且不失败', () => {
  const strict = makeSandbox();
  const loose = makeSandbox();
  try {
    ok(runBuild(strict, { AUTOLOOP_APK_VERSION: '1.5.0' }));
    const versionFiles = dir => ['public', 'www'].map(name => path.join(dir, 'android', 'app', 'src', 'main', 'assets', name, 'app-version.json')).filter(file => existsSync(file));
    const written = versionFiles(strict.dir);
    assert.ok(written.length >= 1, '应写入至少一个 assets 目录');
    for (const file of written) assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: '1.5.0' });
    ok(runBuild(loose));
    assert.deepEqual(versionFiles(loose.dir), [], '9.9.9-test 不写入版本文件');
  } finally {
    rmSync(strict.dir, { recursive: true, force: true });
    rmSync(loose.dir, { recursive: true, force: true });
  }
});
