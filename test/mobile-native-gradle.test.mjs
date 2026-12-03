import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('production Gradle merge retains pinned desugaring and compileOptions, and is idempotent', async () => {
  const { mergeNativeGradle } = await import('../mobile/app/merge-native-gradle.mjs');
  const additions = readFileSync(new URL('../mobile/app/native/gradle-dependencies.gradle', import.meta.url), 'utf8');
  const original = 'android { defaultConfig { minSdkVersion 23 } }\ndependencies { implementation "existing:dep:1" }\n';
  const result = mergeNativeGradle(original, additions);
  assert.match(result, /coreLibraryDesugaring "com.android.tools:desugar_jdk_libs:2.0.4"/);
  assert.match(result, /coreLibraryDesugaringEnabled true/);
  assert.match(result, /sourceCompatibility JavaVersion.VERSION_17/);
  assert.match(result, /zxing-android-embedded:4.3.0/);
  assert.match(result, /com.google.zxing:core:3.5.3/);
  assert.match(result, /minSdkVersion 23/);
  assert.equal(mergeNativeGradle(result, additions), result);
  assert.match(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'), /node merge-native-gradle.mjs/);
  assert.match(readFileSync(new URL('../mobile/app/build-apk.mjs', import.meta.url), 'utf8'), /mergeNativeGradle\(gradle, additions\)/);
});
