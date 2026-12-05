// ACP accepts an executable path, not an argv prefix. Preserve fixed arguments
// in a private deterministic launcher without shell interpretation.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function prepareNativeLauncher(root, { program, args = [] }) {
  if (!args.length) return program;
  if (process.platform === 'win32') throw new Error('当前 ACP 适配器在 Windows 不支持带固定参数的原生程序，请登记等价可执行包装程序');
  const source = [
    '#!' + process.execPath,
    "const { spawnSync } = require('node:child_process');",
    `const child = spawnSync(${JSON.stringify(program)}, [...${JSON.stringify(args)}, ...process.argv.slice(2)], { stdio: 'inherit', shell: false });`,
    "if (child.error) { process.stderr.write(child.error.message); process.exit(127); }",
    'if (child.signal) process.kill(process.pid, child.signal); else process.exit(child.status ?? 1);',
    '',
  ].join('\n');
  const directory = path.join(root, 'native-launchers');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, createHash('sha256').update(source).digest('hex') + '.cjs');
  try { writeFileSync(file, source, { mode: 0o700, flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST' || readFileSync(file, 'utf8') !== source) throw error; }
  return file;
}
