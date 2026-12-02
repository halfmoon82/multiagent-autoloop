import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const PROTOCOL_VERSION = 1;
const TIMEOUT_MS = 5000;
let command;
try { command = JSON.parse(readFileSync(0, 'utf8')); } catch { process.exit(0); }
if (!Array.isArray(command) || !command.length) process.exit(0);

const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32' });
let buffer = '';
let settled = false;
const signalGroup = signal => {
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} }
};
const finish = async sessionAdapter => {
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  child.stdin.destroy();
  if (child.pid && process.platform === 'win32') {
    await new Promise(resolve => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const limit = setTimeout(() => { killer.kill(); child.kill('SIGKILL'); resolve(); }, 300);
      const done = () => { clearTimeout(limit); resolve(); };
      killer.once('error', () => { child.kill('SIGKILL'); done(); });
      killer.once('exit', done);
    });
  } else if (child.pid) {
    // The launcher may exit before its descendants; always kill the original group too.
    signalGroup('SIGTERM');
    await new Promise(resolve => setTimeout(resolve, 150));
    signalGroup('SIGKILL');
  }
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise(resolve => {
      const limit = setTimeout(resolve, 150);
      child.once('exit', () => { clearTimeout(limit); resolve(); });
    });
  }
  process.stdout.write(JSON.stringify({ sessionAdapter }), () => process.exit(0));
};
const timer = setTimeout(() => finish('unknown'), TIMEOUT_MS);
process.once('SIGTERM', () => finish('unknown'));
child.once('error', () => finish('unknown'));
child.once('exit', () => finish('unknown'));
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => {
  buffer += chunk;
  if (buffer.length > 128 * 1024) return void finish('unknown');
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
child.stdin.write(JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'agent-autoloop-console', version: '1.0.0' } },
}) + '\n');
