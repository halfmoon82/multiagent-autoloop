import { existsSync } from 'node:fs';
import path from 'node:path';

// A crashed multi-file migration must not be observed as a valid installation.
export function assertNoRuntimeMaintenance(root) {
  if (root && ['.session-wiring-maintenance', '.session-wiring-transaction.json'].some(name => existsSync(path.join(root, name)))) {
    throw new Error('运行目录处于接线维护/中断恢复中；停止服务后执行 migrate-session-wiring.mjs --maintenance --recover');
  }
}
