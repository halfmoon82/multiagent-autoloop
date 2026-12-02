import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const PROTOCOL_VERSION = 1;
const TIMEOUT_MS = 5000;
let command;
try { command = JSON.parse(readFileSync(0, 'utf8')); } catch { process.exit(0); }
if (!Array.isArray(command) || !command.length) process.exit(0);

const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
let buffer = '';
let settled = false;
const finish = sessionAdapter => {
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  if (child.exitCode === null && !child.killed) child.kill('SIGTERM');
  process.stdout.write(JSON.stringify({ sessionAdapter }), () => process.exit(0));
};
const timer = setTimeout(() => finish('unknown'), TIMEOUT_MS);
child.once('error', () => finish('unknown'));
child.once('exit', () => finish('unknown'));
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => {
  buffer += chunk;
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() || '';
  for (const line of lines) {
    try {
      const response = JSON.parse(line);
      if (response.id !== 1) continue;
      finish(response.jsonrpc === '2.0' && !response.error && response.result?.protocolVersion === PROTOCOL_VERSION ? 'verified-acp' : 'unknown');
      return;
    } catch { /* Ignore non-protocol output. */ }
  }
});
child.stdin.on('error', () => finish('unknown'));
child.stdin.end(JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'agent-autoloop-console', version: '1.0.0' } },
}) + '\n');
