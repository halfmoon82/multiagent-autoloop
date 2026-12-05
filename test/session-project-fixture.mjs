import { after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = realpathSync(mkdtempSync(path.join(process.cwd(), '.session-projects-')));
after(() => rmSync(root, { recursive: true, force: true }));

export function fixtureProject(name = 'demo') {
  const dir = path.join(root, name.replace(/^\//, ''));
  mkdirSync(dir, { recursive: true });
  if (!existsSync(path.join(dir, '.git'))) execFileSync('git', ['init', '-q', '-b', 'main', dir], { cwd: root });
  return dir;
}
