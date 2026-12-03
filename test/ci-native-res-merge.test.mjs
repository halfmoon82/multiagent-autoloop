// CI 与打包脚本的 native 合并口径一致性（PR #518）：
// build-apk.mjs 的 copyNativeRes() 会把 native/res 合并进生成的 Android 工程，
// 而 ci.yml 的 native-compile 作业是手工复刻合并口径的——早先只拷了 java/gradle，
// 导致 R.drawable.ic_stat_autoloop 在 javac 阶段解析不到、CI 变红。
// 这里把「CI 必须按同一口径合并 res，且顺序早于 gradle 编译」和「native java 引用的
// R.* 资源必须在 native/res 中存在」固化成回归测试，防止两个入口再次漂移。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');

const CI = read('.github/workflows/ci.yml');
const BUILD_APK = read('mobile/app/build-apk.mjs');
const NATIVE = path.join(ROOT, 'mobile', 'app', 'native');
const NATIVE_RES = path.join(NATIVE, 'res');

// 截取 jobs 下的单个作业块（作业键缩进 2 格，块内键缩进 4 格）。
function jobBlock(name) {
  const lines = CI.split('\n');
  const start = lines.findIndex(line => line === `  ${name}:`);
  assert.ok(start >= 0, `ci.yml 缺少 ${name} 作业`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}

function listFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

const job = jobBlock('native-compile');

test('ci.yml native-compile：按 build-apk.mjs 同口径把 native/res 合并进生成工程', () => {
  assert.match(job, /mkdir -p android\/app\/src\/main\/res/,
    'CI 必须先创建 android/app/src/main/res 目录');
  assert.match(job, /cp -R native\/res\/\. android\/app\/src\/main\/res\//,
    'CI 必须把 native/res 内容拷进 android/app/src/main/res（与 copyNativeRes 同口径）');
});

test('ci.yml native-compile：res 合并发生在 gradle 编译之前', () => {
  const resCopy = job.indexOf('cp -R native/res/. android/app/src/main/res/');
  const javaCopy = job.indexOf('cp -R native/java/. android/app/src/main/java/');
  const gradle = job.indexOf('./gradlew --no-daemon :app:compileReleaseJavaWithJavac');
  assert.ok(resCopy >= 0 && javaCopy >= 0 && gradle >= 0, '合并与编译命令必须都在 native-compile 作业内');
  assert.ok(resCopy < gradle, 'native/res 必须在 gradlew 编译前合并，否则 R.* 资源无法解析');
  assert.ok(javaCopy < gradle, 'native/java 必须在 gradlew 编译前合并');
});

test('build-apk.mjs copyNativeRes：源/目标路径与 CI 口径一致', () => {
  const fn = /function copyNativeRes\(\)\s*\{([\s\S]*?)\n\}/.exec(BUILD_APK);
  assert.ok(fn, 'build-apk.mjs 必须保留 copyNativeRes()');
  assert.match(fn[1], /path\.join\(NATIVE_SRC,\s*'res'\)/, 'copyNativeRes 源目录应为 native/res');
  assert.match(fn[1], /path\.join\(here,\s*'android',\s*'app',\s*'src',\s*'main',\s*'res'\)/,
    'copyNativeRes 目标目录应为 android/app/src/main/res');
  assert.match(BUILD_APK, /copyNativeRes\(\)/, 'mergeNativeSources 必须实际调用 copyNativeRes()');
});

test('native java 引用的 R.drawable / R.mipmap 资源都在 native/res 中存在', () => {
  // 排除 android.R.*（系统资源），只校验自写资源引用。
  const refs = new Set();
  for (const file of listFiles(path.join(NATIVE, 'java'))) {
    if (!file.endsWith('.java')) continue;
    for (const m of readFileSync(file, 'utf8').matchAll(/(?<![\w.])R\.(drawable|mipmap)\.([A-Za-z0-9_]+)/g)) {
      refs.add(`${m[1]}:${m[2]}`);
    }
  }
  assert.ok(refs.size > 0, 'native java 应至少引用一个自写资源');
  const resFiles = listFiles(NATIVE_RES);
  for (const ref of refs) {
    const [type, name] = ref.split(':');
    const hit = resFiles.some(file => {
      const rel = path.relative(NATIVE_RES, file);
      if (type === 'drawable') return path.dirname(rel) === 'drawable' && path.basename(rel, path.extname(rel)) === name;
      return path.basename(rel, path.extname(rel)) === name && path.dirname(rel).startsWith('mipmap');
    });
    assert.ok(hit, `native java 引用了 R.${type}.${name}，但 native/res 中没有对应资源`);
  }
});
