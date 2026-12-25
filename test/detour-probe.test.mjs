// detour-probe.mjs 单测：拼探测命令与 CLI 退出码语义。
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { probeCommand } from '../scripts/detour-probe.mjs';

const CLI = decodeURIComponent(new URL('../scripts/detour-probe.mjs', import.meta.url).pathname);

test('acp agent 去掉 --acp，追加 -p ping 与 --model', () => {
  const command = probeCommand({
    use: 'acp',
    command: ['/pilot/bin/workbuddy-ai-acp.sh', '--acp', '--model', 'hy4flash-free'],
  });
  assert.deepEqual(command, ['/pilot/bin/workbuddy-ai-acp.sh', '--model', 'hy4flash-free', '-p', '只回复ok两个字母']);
});

test('console-acp uses the ACP one-shot probe and preserves exact model arguments', () => {
  assert.deepEqual(probeCommand({ use: 'console-acp', command: ['/fixture/codebuddy', '--acp', '--permission-mode', 'default'], model: 'vendor/model:v2' }),
    ['/fixture/codebuddy', '--permission-mode', 'default', '-p', '只回复ok两个字母', '--model', 'vendor/model:v2']);
  assert.deepEqual(probeCommand({ use: 'console-acp', command: ['/fixture/codebuddy', '--acp', '--model=vendor/model:v2'] }),
    ['/fixture/codebuddy', '--model=vendor/model:v2', '-p', '只回复ok两个字母']);
  assert.equal(probeCommand({ use: 'console-acp' }), null);
});

test('agy 探测保留 acp 子命令走 ACP 通道，覆盖 model 时不重复 --model', () => {
  for (const [agent, expectedCommand, expectedModel] of [
    [{ use: 'hub-acp', command: ['/Users/test/.local/bin/agy', 'acp', '--model', 'gemini-4-carbon-medium'], model: 'gemini-4-carbon-medium' },
      ['/Users/test/.local/bin/agy', 'acp'], 'gemini-4-carbon-medium'],
    [{ use: 'acp', command: ['/fixture/agy', 'acp', '--model=old-model', '--sandbox'], model: 'new-model' },
      ['/fixture/agy', 'acp', '--sandbox'], 'new-model'],
  ]) {
    const command = probeCommand(agent);
    assert.equal(command[0], process.execPath);
    assert.equal(command[1], CLI);
    assert.equal(command[2], '--acp-probe');
    assert.deepEqual(JSON.parse(command[3]), { command: expectedCommand, model: expectedModel });
  }
});

const fakeAgy = (dir, reply) => {
  const scriptPath = path.join(dir, 'fake-agy.mjs');
  const bin = path.join(dir, 'agy');
  writeFileSync(scriptPath, `
  let buffer = '';
  process.stdin.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\\n'); buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const req = JSON.parse(line);
      const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
      if (req.id === 1) send({ id: 1, result: { protocolVersion: 1 } });
      else if (req.id === 2) send({ id: 2, result: { sessionId: 's1' } });
      else if (req.id === 3) send({ id: 3, result: {} });
      else if (req.id === 4) {
        ${reply}
        send({ id: 4, result: { stopReason: 'end_turn' } });
      }
    }
  });
  setInterval(() => {}, 1000);
`);
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}\n`);
  chmodSync(bin, 0o700);
  return bin;
};

test('agy ACP 探测端到端：回 OK 退出 0，额度拒答退出 1', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'probe-agy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const chunk = text => `send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ${JSON.stringify(text)} } } } });`;
  const ok = spawnSync(process.execPath, [CLI, '--acp-probe', JSON.stringify({ command: [fakeAgy(dir, chunk('OK'))], model: 'gemini-4-neon-high' })], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const refused = spawnSync(process.execPath, [CLI, '--acp-probe', JSON.stringify({ command: [fakeAgy(dir, chunk('Individual quota reached. Resets in 2h.'))], model: 'gemini-4-neon-high' })], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
});

test('claude program 追加 -p ping 与 --model', () => {
  const command = probeCommand({ use: 'claude', program: '/pilot/bin/claude-real-home.sh', model: 'opus' });
  assert.deepEqual(command, ['/pilot/bin/claude-real-home.sh', '-p', '只回复ok两个字母', '--model', 'opus']);
});

test('codex program 用 exec 子命令，--model 在 PROMPT 前', () => {
  const command = probeCommand({ use: 'codex', program: '/pilot/bin/codex-pilot.sh', model: 'deepseek-v4.1-flash' });
  assert.deepEqual(command, ['/pilot/bin/codex-pilot.sh', 'exec', '--model', 'deepseek-v4.1-flash', '只回复ok两个字母']);
});

test('codex 无 model 时 exec 后直接是 PROMPT', () => {
  const command = probeCommand({ use: 'codex', program: '/pilot/bin/codex-pilot.sh' });
  assert.deepEqual(command, ['/pilot/bin/codex-pilot.sh', 'exec', '只回复ok两个字母']);
});

test('command/program/未知 use 返回 null', () => {
  assert.equal(probeCommand(null), null);
  assert.equal(probeCommand({ use: 'command', command: ['/bin/echo'] }), null);
  assert.equal(probeCommand({ use: 'claude' }), null);
});

test('CLI：agent 不存在退出 1，未知 agent id 提示', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'probe-'));
  const rulesFile = path.join(dir, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: {} }));
  const result = spawnSync(process.execPath, [CLI, 'missing', '--rules-file', rulesFile], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /没有可探测的 Agent/);
});
