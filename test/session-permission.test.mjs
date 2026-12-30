// scheduling-cancel 批次 2B：session-permission 权限面单测。
// 只覆盖 decideByKind 的纯裁定面（不启 ACP 进程），聚焦 cancel_dag_run 放行边界与既有守卫不回退。
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideByKind, HUB_SERVER, HUB_READ_TOOLS, HUB_WRITE_TOOLS, HUB_CANCEL_TOOLS } from '../src/session-permission.mjs';

const ALLOW_ONCE = [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }];
const REJECT_ONCE = [{ optionId: 'reject', name: '拒绝一次', kind: 'reject_once' }];
const options = [...ALLOW_ONCE, ...REJECT_ONCE];

// 构造一个 MCP 工具调用请求：title=mcp.<server>.<tool>，无 rawInput.command（否则落入 execute 分析）。
const mcpCall = (server, tool) => ({
  toolCall: { toolCallId: `mcp-${server}-${tool}`, kind: 'execute', status: 'pending', title: `mcp.${server}.${tool}` },
  options,
});
// 构造一个 shell 执行请求（带 command）。
const execCall = command => ({
  toolCall: { toolCallId: `exec-${command}`, kind: 'execute', status: 'pending', title: command, rawInput: { command } },
  options,
});

test('HUB_CANCEL_TOOLS 独立导出且只含 cancel_dag_run，不改 HUB_WRITE_TOOLS 契约', () => {
  assert.deepEqual(HUB_CANCEL_TOOLS, ['cancel_dag_run']);
  assert.deepEqual(HUB_WRITE_TOOLS, ['resume_rule', 'pause_rule', 'run_rule'], '受控写数组契约不变');
  assert.ok(!HUB_WRITE_TOOLS.includes('cancel_dag_run'), 'cancel 不并入受控写数组');
  assert.equal(HUB_SERVER, 'autoloop-hub');
});

test('scheduling 会话放行 autoloop-hub cancel_dag_run（受控取消）', () => {
  const decision = decideByKind({ kind: 'scheduling', workspace: '/tmp/w', writableDir: '/tmp/w/scripts', params: mcpCall(HUB_SERVER, 'cancel_dag_run') });
  assert.equal(decision.allow, true, 'scheduling 应放行 cancel_dag_run');
  assert.equal(decision.optionId, 'allow');
  assert.match(decision.reason, /cancel_dag_run/);
});

test('scheduling 会话仍放行既有 Hub 读/写工具，且拒绝非 Hub 服务同名工具', () => {
  for (const tool of [...HUB_READ_TOOLS, ...HUB_WRITE_TOOLS]) {
    const decision = decideByKind({ kind: 'scheduling', workspace: '/tmp/w', writableDir: '/tmp/w/scripts', params: mcpCall(HUB_SERVER, tool) });
    assert.equal(decision.allow, true, `既有 Hub 工具 ${tool} 应放行`);
  }
  // 外部同名服务（evil-server）调用 cancel_dag_run 不放行。
  const foreign = decideByKind({ kind: 'scheduling', workspace: '/tmp/w', writableDir: '/tmp/w/scripts', params: mcpCall('evil-server', 'cancel_dag_run') });
  assert.equal(foreign.allow, false, '非 autoloop-hub 服务的 cancel_dag_run 不放行');
});

test('scheduling 会话不放行 autoloop-hub 的未知工具', () => {
  const decision = decideByKind({ kind: 'scheduling', workspace: '/tmp/w', writableDir: '/tmp/w/scripts', params: mcpCall(HUB_SERVER, 'delete_everything') });
  assert.equal(decision.allow, false, '未知 autoloop-hub 工具不放行');
});

test('scheduling 会话不得通过任意 shell/curl/HTTP URL 取消 DAG run（fail closed）', () => {
  // 任何携带 command 的 execute，即便标题伪装成 mcp.autoloop-hub.cancel_dag_run，也必须落入 shell 分析而非 MCP 放行。
  for (const command of [
    'curl -X POST http://127.0.0.1:3333/api/dag-runs/r1/cancel',
    'curl -s -XDELETE http://127.0.0.1:3333/v1/dag-runs/r1',
    'wget --method POST http://127.0.0.1:3333/api/dag-runs/r1/cancel',
  ]) {
    const params = {
      toolCall: { toolCallId: `spoof-${command}`, kind: 'execute', status: 'pending', title: `mcp.${HUB_SERVER}.cancel_dag_run`, rawInput: { command } },
      options,
    };
    const decision = decideByKind({ kind: 'scheduling', workspace: '/tmp/w', writableDir: '/tmp/w/scripts', params });
    assert.equal(decision.allow, false, `shell/HTTP 取消不得自动放行：${command}`);
  }
});

test('非 scheduling 会话对 autoloop-hub cancel_dag_run 沿用既有矩阵（普通/设计放行 MCP，不弱化 scheduling 底线）', () => {
  // 普通/设计会话按 2026-12-04 主人定对任意已配置 MCP server 放行；此为既有矩阵行为，本批不改动。
  for (const kind of ['normal', 'design']) {
    const decision = decideByKind({ kind, workspace: '/tmp/w', params: mcpCall(HUB_SERVER, 'cancel_dag_run') });
    assert.equal(decision.allow, true, `${kind} 会话沿用既有 MCP 放行矩阵`);
  }
});

test('scheduling 会话的 execute/edit 边界与 push 守卫不因放行 cancel_dag_run 而回退', () => {
  // 调度会话仍禁止 shell 执行。
  const shell = decideByKind({ kind: 'scheduling', workspace: '/tmp/w', writableDir: '/tmp/w/scripts', params: execCall('git push origin main') });
  assert.equal(shell.allow, false, '调度会话 shell 执行仍拒绝');
  // 调度会话仍禁止删除。
  const del = decideByKind({ kind: 'scheduling', workspace: '/tmp/w', writableDir: '/tmp/w/scripts', params: {
    toolCall: { toolCallId: 'd1', kind: 'delete', status: 'pending', locations: [{ path: '/tmp/w/scripts/a.mjs' }] }, options,
  } });
  assert.equal(del.allow, false, '调度会话删除仍拒绝');
  // 普通会话强推 main 仍硬拒绝（feature/* 守卫不回退）。
  const forcePush = decideByKind({ kind: 'normal', workspace: '/tmp/w', params: execCall('git push --force origin main') });
  assert.equal(forcePush.allow, false, '普通会话强推 main 仍硬拒绝');
});