import { existsSync } from 'node:fs';
import path from 'node:path';
import { isRestartActive } from './service-restart.mjs';

// A crashed multi-file migration must not be observed as a valid installation.
export function assertNoRuntimeMaintenance(root) {
  if (root && ['.session-wiring-maintenance', '.session-wiring-transaction.json'].some(name => existsSync(path.join(root, name)))) {
    throw new Error('运行目录处于接线维护/中断恢复中；停止服务后执行 migrate-session-wiring.mjs --maintenance --recover');
  }
  if (isRestartActive(root)) throw new Error('控制台或 Hub 正在安全重启，暂不接受新任务，请稍后再试');
}
