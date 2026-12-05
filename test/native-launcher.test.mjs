import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { prepareNativeLauncher } from '../src/native-launcher.mjs';

test('native launcher preserves arguments as argv without shell interpretation', t => {
  mkdirSync('test-results', { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/native-launch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const launch = { program: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', 'provider with spaces', '$(no-shell)'] };
  const executable = prepareNativeLauncher(root, launch);
  assert.deepEqual(JSON.parse(execFileSync(executable, ['adapter-arg'], { encoding: 'utf8' })), ['provider with spaces', '$(no-shell)', 'adapter-arg']);
  assert.equal(prepareNativeLauncher(root, launch), executable);
  assert.notEqual(prepareNativeLauncher(root, { ...launch, args: [] }), executable);
});
