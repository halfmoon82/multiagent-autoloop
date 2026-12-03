import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Both release packaging and compile-only CI use this exact merge, including minSdk 23 desugaring.
export function mergeNativeGradle(gradle, additions) {
  const lines = additions.split(/\r?\n/).map(line => line.trim())
    .filter(line => /^(implementation|coreLibraryDesugaring|testImplementation)\b/.test(line));
  const missing = lines.filter(line => !gradle.includes(line));
  if (missing.length) {
    if (!/dependencies\s*\{/.test(gradle)) throw new Error('build.gradle missing dependencies');
    gradle = gradle.replace(/dependencies\s*\{/, match => `${match}\n    ${missing.join('\n    ')}`);
  }
  const compileOptions = /compileOptions\s*\{[^{}]*\}/.exec(additions)?.[0];
  if (compileOptions && !gradle.includes(compileOptions)) gradle += `\nandroid {\n  ${compileOptions}\n}\n`;
  return gradle;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [target, additions] = process.argv.slice(2);
  writeFileSync(target, mergeNativeGradle(readFileSync(target, 'utf8'), readFileSync(additions, 'utf8')));
}
