import { existsSync } from 'node:fs';
import path from 'node:path';
import { isRestartActive } from './service-restart.mjs';

// A crashed multi-file migration must not be observed as a valid installation.
export function assertNoRuntimeMaintenance(root) {
  if (root && ['.session-wiring-maintenance', '.session-wiring-transaction.json'].some(name => existsSync(path.join(root, name)))) {
    throw new Error('运行目录处于接线维护/中断恢复中；停止服务后执行 migrate-session-wiring.mjs --maintenance --recover');
  }
}
// 新业务派发入口用这一个：接线维护之外，安全重启期间也拒绝。服务启动入口（scripts/start.mjs）不能用它——
// 重启锁要等新进程健康后才释放，启动被拦会与执行者互相等待。
export function assertNoDispatchMaintenance(root) {
  assertNoRuntimeMaintenance(root);
  if (isRestartActive(root)) throw new Error('控制台或 Hub 正在安全重启，暂不接受新任务，请稍后再试');
}
