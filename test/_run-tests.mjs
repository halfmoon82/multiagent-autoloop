// 统一测试入口：给每次测试跑一个独立的临时沙箱，跑完（无论成败）整目录删除。
// 背景：各测试用 mkdtempSync(tmpdir(), 'dag-...') 建夹具且从不清理，
// 曾导致系统 $TMPDIR 累积 121 万个目录、每天新增约 15 万个。
//
// 沙箱必须放在工作树之外：
//   1) 放在仓库内会让无扩展名脚本继承 package.json 的 "type":"module"，被当成 ESM 执行；
//   2) git 会向上发现到仓库自身，导致测试对真实远端做 fetch。
// 因此用系统 tmpdir + mkdtemp 的唯一目录，并只把 TMPDIR/TMP/TEMP 指向它。
import { mkdtempSync, mkdirSync, rmSync, globSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const tmp = mkdtempSync(join(tmpdir(), 'autoloop-test-'));
mkdirSync(tmp, { recursive: true });

const files = globSync('test/*.test.mjs', { cwd: root })
  .sort()
  .map((f) => join(root, f));

let status = 1;
try {
  const child = spawnSync(process.execPath, ['--test', ...files], {
    stdio: 'inherit',
    cwd: root,
    env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
  });
  status = child.status ?? 1;
} finally {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch (err) {
    console.warn(`清理测试沙箱失败（不影响结果）：${err.message}`);
  }
}
process.exit(status);
