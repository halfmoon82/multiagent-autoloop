import { loadConsoleConfig } from '../src/config.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createConsoleNotifier } from '../src/notifier.mjs';
import { createChainCloseoutSweeper } from '../src/chain-closeout.mjs';
import { readRuleOptionsAsync } from '../src/rules.mjs';
import { startDagControllers } from '../src/dag-runtime.mjs';
import { createDagStallSweeper } from '../src/dag-stall.mjs';
import { createCardCloseoutSweeper } from '../src/card-closeout.mjs';
import { attachPrReviewEdgeSweeper } from '../src/pr-review-sweep.mjs';
import { assertNoRuntimeMaintenance } from '../src/runtime-maintenance.mjs';
import { alignRulesReleasePaths } from '../src/rules-release-paths.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const config = loadConsoleConfig();
assertNoRuntimeMaintenance(config.root);
// #1604：升级后 rules.json 里内置代理的命令仍指向旧 release 目录；启动时对齐到当前版本（先备份、记审计）。
const rulesAlign = alignRulesReleasePaths({ rulesFile: config.rulesFile, currentDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') });
if (rulesAlign.changed) console.log(`rules.json 内置代理路径已对齐当前版本：${rulesAlign.rewrites.length} 处（备份 ${path.basename(rulesAlign.backup)}）`);
const server = createConsoleServer(config);
// 内存快照挂回共享 config：下方 notifier / 收口 / DAG 控制器与巡检统一走内存快照，不再落进磁盘兜底。
config.hubSnapshot = server.hubSnapshot || null;
// 新出现的「待我处理」卡片发 macOS 系统通知；AUTOLOOP_NOTIFY=0 可关闭。
// 仅在 listen 成功后启动：启动失败（如端口占用）时 error 路径要停掉轮询，避免定时器保活导致进程僵死。
const notifier = process.env.AUTOLOOP_NOTIFY === '0' ? null : createConsoleNotifier({ config, server });
// 串行链收口巡检：完成链自动停 cron 并归档；AUTOLOOP_CLOSEOUT=0 可关闭。
const closeout = process.env.AUTOLOOP_CLOSEOUT === '0' ? null : createChainCloseoutSweeper({ root: config.root, rules: async () => (await readRuleOptionsAsync(config)).rules || [], config });
// DAG 控制器（无模型）：启动即从 dag-runs/*.json 恢复在途节点并对账 Hub；AUTOLOOP_DAG=0 可关闭。
let dagControllers = null;
// DAG 卡住巡检（无模型）：节点同一错误持续 10 分钟即唤醒调度会话；AUTOLOOP_DAG_STALL=0 可关闭。
const dagStall = process.env.AUTOLOOP_DAG === '0' || process.env.AUTOLOOP_DAG_STALL === '0' ? null : createDagStallSweeper({ config, schedulingSessions: server.schedulingSessions });
// 孤儿 decided 卡收口巡检（无模型）：投递终结/场外交接后卡片不无限期滞留；AUTOLOOP_CARD_CLOSEOUT=0 可关闭。
const cardCloseout = process.env.AUTOLOOP_CARD_CLOSEOUT === '0' ? null : createCardCloseoutSweeper({ config });
// PR 审阅/返工全终态边沿补位（Issue #1639 P1-1）：快照落盘后触发一轮巡检，AUTOLOOP_PR_EDGE_SWEEP=0 可关闭（listen 就绪后挂载）。
let prEdgeSweep = null;
const stopNotifier = () => { notifier?.stop(); closeout?.stop(); dagControllers?.stop(); dagStall?.stop(); cardCloseout?.stop(); prEdgeSweep?.stop(); prEdgeSweep = null; };
server.on('close', stopNotifier);
server.on('error', error => { console.error(`控制台启动失败：${error.message}`); stopNotifier(); process.exitCode = 1; });
server.listen(config.port, config.host, () => {
  notifier?.start();
  closeout?.start();
  server.restoreSchedulingSessions();
  if (process.env.AUTOLOOP_DAG !== '0') {
    dagControllers = startDagControllers({ config, schedulingSessions: server.schedulingSessions });
    server.setDagControllers(dagControllers);
  }
  dagStall?.start();
  cardCloseout?.start();
  if (server.hubSnapshot && process.env.AUTOLOOP_PR_EDGE_SWEEP !== '0') {
    prEdgeSweep = attachPrReviewEdgeSweeper(server.hubSnapshot, {
      root: config.root,
      consoleUrl: `http://127.0.0.1:${server.address().port}`,
    });
  }
  console.log(`Autoloop 控制台：http://${config.host}:${server.address().port}`);
  console.log(`连接中台：${config.hubUrl}`);
  console.log('仅本机可访问；按 Ctrl+C 停止。');
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
