// 测试沙箱：在系统 tmpdir 建一次性唯一目录，fn 结束后（无论成败）整个删除。
// 放在系统 tmpdir 而不是仓库内，是为了避免两件事：
//   1) 无扩展名脚本继承仓库 package.json 的 "type":"module" 被当 ESM 执行；
//   2) git 向上发现到仓库自身，导致测试对真实远端 fetch。
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function withSandbox(fn) {
  // 解析符号链接（macOS /var→/private/var），保证子进程 TMPDIR 与 realpath 夹具同前缀
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'autoloop-test-')));
  try {
    return await fn(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.warn(`清理测试沙箱失败（不影响结果）：${err.message}`);
    }
  }
}
