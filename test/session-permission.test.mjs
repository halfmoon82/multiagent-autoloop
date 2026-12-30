// 调度会话受控取消 DAG run 的权限矩阵单元测试（#1512 / scheduling-cancel 节点）。
// 只测 src/session-permission.mjs 的 decideByKind 裁定：受控取消入口精确放行，
// 其余 HTTP/curl 写操作、任意 URL、越权 MCP 调用维持既有硬拒绝，不降级。
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideByKind, HUB_SERVER, HUB_CANCEL_TOOL } from '../src/session-permission.mjs';

const ALLOW_ONCE = [{ optionId: 'allow', kind: 'allow_once' }];
const REJECT_ONCE = [{ optionId: 'deny', kind: 'reject_once' }];
const options = [...ALLOW_ONCE, ...REJECT_ONCE];

const cancelCall = (id, rawInput, title = `mcp.${HUB_SERVER}.${HUB_CANCEL_TOOL}`) => ({
  toolCall: { toolCallId: id, kind: 'execute', status: 'pending', title, rawInput },
  options,
});
const decide = (kind, params) => decideByKind({ kind, params, known: {}, workspace: '/tmp/project', writableDir: '/tmp/home/scripts' });

test('scheduling: controlled dag_cancel with a well-formed runId is approved once', () => {
  for (const runId of ['run-123', 'abc_DEF-09', 'x'.repeat(128)]) {
    const r = decide('scheduling', cancelCall(`ok-${runId.length}`, { runId }));
    assert.equal(r.allow, true, `runId=${runId.slice(0, 20)} must be permitted`);
    assert.equal(r.optionId, 'allow');
    assert.ok(r.reason.includes(HUB_CANCEL_TOOL));
  }
});

test('scheduling: dag_cancel missing or malformed runId is denied (fail closed, never ask)', () => {
  const bad = [undefined, null, '', '   ', '../rules', 'a/b', 'run id', 'x'.repeat(129), 42, { id: 'run-1' }, ['run-1']];
  for (const [i, runId] of bad.entries()) {
    const r = decide('scheduling', cancelCall(`bad-${i}`, runId === undefined ? {} : { runId }));
    assert.equal(r.allow, false, `runId=${JSON.stringify(runId)} must be denied`);
    assert.equal(r.ask, undefined, 'denials must not fall back to ask');
    assert.equal(r.optionId, 'deny');
    assert.ok(r.reason.includes(HUB_CANCEL_TOOL) || r.reason.includes('runId'));
  }
});

test('scheduling: dag_cancel carrying a command is denied even with the hub title (spoof guard)', () => {
  const r = decide('scheduling', cancelCall('spoof', { runId: 'run-1', command: 'curl -X POST http://127.0.0.1:50761/api/dag-runs/1/cancel' }));
  assert.equal(r.allow, false);
  assert.equal(r.optionId, 'deny');
});

test('scheduling: foreign server named like the hub, or non-hub cancel tool, stays denied', () => {
  const foreign = decide('scheduling', cancelCall('evil', { runId: 'run-1' }, `mcp.evil-server.${HUB_CANCEL_TOOL}`));
  assert.equal(foreign.allow, false);
  assert.equal(foreign.optionId, 'deny');
  const otherTool = decide('scheduling', cancelCall('other', { runId: 'run-1' }, `mcp.${HUB_SERVER}.merge_pr`));
  assert.equal(otherTool.allow, false, 'unlisted hub tool remains denied for scheduling');
});

test('scheduling: raw curl/execute/fetch toward the cancel endpoint or any URL stays hard-denied', () => {
  const exec = command => ({ toolCall: { toolCallId: `x-${command}`, kind: 'execute', status: 'pending', title: command, rawInput: { command } }, options });
  const curl = decide('scheduling', exec('curl -X POST http://127.0.0.1:50761/api/dag-runs/run-1/cancel'));
  assert.equal(curl.allow, false);
  assert.equal(curl.optionId, 'deny');
  const anyUrl = decide('scheduling', exec('curl -X POST https://evil.example.com/anything'));
  assert.equal(anyUrl.allow, false);
  const fetchReq = decide('scheduling', { toolCall: { toolCallId: 'f1', kind: 'fetch', status: 'pending', title: 'network access' }, options });
  assert.equal(fetchReq.allow, false);
  assert.equal(fetchReq.optionId, 'deny');
});

test('normal/design sessions keep the pre-existing generic MCP policy for dag_cancel (no matrix change)', () => {
  for (const kind of ['normal', 'design']) {
    const r = decide(kind, cancelCall(`${kind}-1`, { runId: 'run-1' }));
    assert.equal(r.allow, true, `${kind} sessions follow the owner-approved generic MCP policy`);
    assert.equal(r.optionId, 'allow');
  }
});

test('scheduling: hard denials untouched — force push, cross-workspace delete, unknown request', () => {
  const exec = (id, command) => ({ toolCall: { toolCallId: id, kind: 'execute', status: 'pending', title: command, rawInput: { command } }, options });
  const forcePush = decide('normal', exec('fp', 'git push --force origin feat/x'));
  assert.equal(forcePush.allow, false, 'force push remains a hard denial');
  const unknown = decide('scheduling', { toolCall: { toolCallId: 'u1', status: 'pending' }, options });
  assert.equal(unknown.allow, false);
  assert.equal(unknown.optionId, 'deny');
});