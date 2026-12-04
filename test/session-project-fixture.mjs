import { after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

let root;
after(() => { if (root) rmSync(root, { recursive: true, force: true }); });

export function initSessionProject(dir) {
  mkdirSync(dir, { recursive: true });
  if (!existsSync(path.join(dir, '.git', 'HEAD'))) {
    execFileSync('git', ['init', '--quiet', '--initial-branch=main', dir], { stdio: 'pipe' });
  }
  return realpathSync.native(dir);
}

export function fixtureProject(name = 'demo') {
  root ||= realpathSync.native(mkdtempSync(path.join(tmpdir(), 'session-projects-')));
  return initSessionProject(path.join(root, name.replace(/^\//, '')));
}
