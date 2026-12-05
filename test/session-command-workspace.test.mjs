import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { decideByKind } from '../src/session-permission.mjs';
import { ALLOW_ONCE } from './fake-acp.mjs';

test('shell output targets are checked independently of command cwd and push authorization', t => {
  const root = mkdtempSync(path.resolve('.command-workspace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'project'); mkdirSync(workspace);
  const outside = path.join(root, 'outside'); mkdirSync(outside);
  symlinkSync(outside, path.join(workspace, 'linked'));
  const decide = (command, extra = {}) => decideByKind({ kind: 'normal', workspace, trustedWritePaths: [], params: {
    toolCall: { kind: 'execute', rawInput: { command, cwd: workspace }, ...extra }, options: ALLOW_ONCE,
  } });
  for (const command of [
    `printf %s WIRING_OK > '${outside}/result.txt'`,
    'printf ok >> ../outside/result.txt',
    'printf ok > linked/result.txt',
    `bash -c 'printf ok > "${outside}/result.txt"'`,
    "cd ../outside && bash -c 'printf ok > result.txt'",
    "cd ../outside && eval 'printf ok > result.txt'",
    `bash -c "cd ../outside && sh -c 'printf ok > result.txt'"`,
    'printf ok > "$OUTPUT"',
    'printf ok > result-*.txt',
    `git push origin main > '${outside}/push.log'`,
    `printf '${'x'.repeat(450)}' > '${outside}/long.txt'`,
  ]) {
    const result = decide(command);
    assert.equal(result.ask, true, command);
    assert.equal(result.allow, false, command);
    assert.equal(result.pushTargets, undefined, 'cross-workspace writes cannot use docs-only push preauthorization');
  }
  for (const command of ['printf ok > result.txt', 'printf ok >> "file with spaces.txt"', 'git status 2>&1', 'printf "a > b"', 'printf ok >/dev/null']) {
    assert.equal(decide(command).allow, true, command);
  }
  assert.equal(decide('git push --force origin feat/x > ../outside/result.txt').ask, undefined, 'hard rejection remains a rejection');
});
