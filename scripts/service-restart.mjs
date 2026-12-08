#!/usr/bin/env node
// 控制台 / Hub 安全重启 CLI（终端救援入口，与管理后台按钮共用 src/service-restart.mjs 内核）。
// 用法：
//   node scripts/service-restart.mjs restart --target console|hub [--console-port <端口>] [--request-id <ID>] [--no-wait]
//   node scripts/service-restart.mjs status --operation <操作编号>
//   （内部）node scripts/service-restart.mjs execute --operation <操作编号>   ← 只由独立 launchd/systemd 任务调用
// 环境：AGENT_AUTOLOOP_HOME 必填；控制台端口取 --console-port 或 AUTOLOOP_CONSOLE_PORT。
// 退出码：0 成功/已受理；1 失败；2 参数错误；3 被阻塞或另一项重启进行中。不提供跳过空闲检查的强制选项。
import { randomUUID } from 'node:crypto';
import { loadConsoleConfig } from '../src/config.mjs';
import { createRestartManager, createSystemAdapter, executorLogFile, readRecord, runRestart } from '../src/service-restart.mjs';

const [command, ...rest] = process.argv.slice(2);
const args = {};
for (let i = 0; i < rest.length; i++) {
  const key = rest[i]?.replace(/^--/, '');
  if (key === 'no-wait') { args[key] = true; continue; }
  if (!['target', 'console-port', 'request-id', 'operation'].includes(key) || rest[i + 1] === undefined) usage();
  args[key] = rest[++i];
}
function usage() {
  console.error('usage: service-restart.mjs restart --target console|hub [--console-port N] [--request-id ID] [--no-wait] | status --operation ID');
  process.exit(2);
}
const print = value => console.log(JSON.stringify(value));
const exitFor = record => process.exit(record?.phase === 'succeeded' || (args['no-wait'] && record?.operationId) ? 0 : record?.phase === 'blocked' ? 3 : 1);

const root = process.env.AGENT_AUTOLOOP_HOME;
if (!root) { console.error('请设置 AGENT_AUTOLOOP_HOME'); process.exit(2); }
const config = loadConsoleConfig(root);
const adapter = createSystemAdapter({ root, config, consolePort: args['console-port'] || process.env.AUTOLOOP_CONSOLE_PORT });

if (command === 'execute') {
  if (!adapter) process.exit(1);
  const record = await runRestart({ root, operationId: args.operation, deps: adapter });
  print({ operationId: record?.operationId, phase: record?.phase, reason: record?.reason });
  await adapter.cleanup(record || { operationId: args.operation });
  process.exit(0);
}
if (command === 'status') {
  if (!args.operation) usage();
  const record = await readRecord(root, args.operation);
  if (!record) { console.error('没有这个重启操作'); process.exit(1); }
  print(record);
  process.exit(0);
}
if (command !== 'restart' || !args.target) usage();
if (!adapter) { console.error('当前平台不支持（仅 macOS launchd / Linux 用户 systemd）'); process.exit(1); }
const manager = createRestartManager({ root, preflight: adapter.preflight, handoff: adapter.handoff });
let record;
try { record = await manager.start({ target: args.target, requestId: args['request-id'] || randomUUID() }); }
catch (error) {
  console.error(error.message);
  process.exit(error.status === 409 ? 3 : error.status === 400 ? 2 : 1);
}
print(record);
if (record.phase === 'blocked' || args['no-wait']) exitFor(record);
// 阶段变化逐行输出；本进程退出不影响独立执行者。
for (let last = record.phase; !['succeeded', 'failed'].includes(record.phase);) {
  await new Promise(resolve => setTimeout(resolve, 1000));
  record = await manager.status(record.operationId);
  if (record.phase !== last) { print({ operationId: record.operationId, phase: record.phase, attempt: record.attempt }); last = record.phase; }
}
print(record);
console.error(`日志：${executorLogFile(record.operationId)}`);
exitFor(record);
