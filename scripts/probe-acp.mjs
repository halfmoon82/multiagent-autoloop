import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const PROTOCOL_VERSION = 1;
let input;
try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { process.exit(0); }
const command = Array.isArray(input) ? input : input?.command;
const metadata = !Array.isArray(input) && input?.metadata === true;
const TIMEOUT_MS = Math.min(15000, Math.max(100, Number(input?.timeoutMs) || 15000));
if (!Array.isArray(command) || !command.length) process.exit(0);

const EASYCODE_BIN_RE = /^easycode(?:-acp)?(?:\.(?:js|cjs|mjs|cmd|exe))?$/i;
const easycode = command.slice(0, 2).some(part => typeof part === 'string' && EASYCODE_BIN_RE.test(path.basename(part)));
function easyCodeAuthStatus(session) {
  const models = Array.isArray(session?.models?.availableModels) ? session.models.availableModels : [];
  if (models.some(item => typeof item?.modelId === 'string' && item.modelId !== 'auto')) return 'authenticated';
  const home = process.env.HOME || homedir();
  const file = path.join(home, '.easycode-user', 'jwt-token.json');
  if (!existsSync(file)) return 'unauthenticated';
  try {
    const token = JSON.parse(readFileSync(file, 'utf8'));
    const hasAccess = typeof token?.accessToken === 'string' && token.accessToken.length > 0;
    const refreshable = typeof token?.refreshToken === 'string' && token.refreshToken.length > 0;
    const expiresAt = Number(token?.expiresAt);
    return refreshable || (hasAccess && (!Number.isFinite(expiresAt) || expiresAt > Date.now())) ? 'authenticated' : 'unauthenticated';
  } catch { return 'unknown'; }
}

const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32' });
let buffer = '';
let settled = false;
let verified = false;
let authStatus = 'unknown';
const signalGroup = signal => {
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} }
};
const finish = async (sessionAdapter, session = null) => {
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
  process.stdout.write(JSON.stringify({ sessionAdapter, ...(metadata ? { session, ...(input?.format !== 'claude-sdk' ? { authStatus } : {}) } : {}) }), () => process.exit(0));
};
const incomplete = () => finish(verified ? 'verified-acp' : 'unknown');
const timer = setTimeout(incomplete, TIMEOUT_MS);
process.once('SIGTERM', incomplete);
child.once('error', incomplete);
child.once('exit', incomplete);
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => {
  buffer += chunk;
  if (buffer.length > 128 * 1024) return void incomplete();
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() || '';
  for (const line of lines) {
    try {
      const response = JSON.parse(line);
      if (input?.format === 'claude-sdk') {
        if (Array.isArray(response.sdkModels)) return void finish('unknown', { sdkModels: response.sdkModels });
        continue;
      }
      if (response.jsonrpc !== '2.0') continue;
      // 先处理对方主动请求（Easy Code 会发 _dvcode 请求，编号可能撞上 1/2）；再处理无 method 的响应。
      if (typeof response.method === 'string') {
        if (response.id != null) {
          const reply = response.method === 'session/request_permission'
            ? { jsonrpc: '2.0', id: response.id, result: { outcome: { outcome: 'cancelled' } } }
            : { jsonrpc: '2.0', id: response.id, error: { code: -32601, message: 'Method not found' } };
          try { child.stdin.write(JSON.stringify(reply) + '\n'); } catch { /* 子进程已退出 */ }
        }
        continue;
      }
      if (response.id === 1) {
        if (/authentication required/i.test(String(response.error?.message || ''))) authStatus = 'unauthenticated';
        verified = !response.error && response.result?.protocolVersion === PROTOCOL_VERSION;
        if (!verified || !metadata) return void incomplete();
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: input.cwd || process.cwd(), mcpServers: [] } }) + '\n');
      } else if (response.id === 2 && metadata && verified) {
        if (!response.error) authStatus = easycode ? easyCodeAuthStatus(response.result) : 'authenticated';
        else if (/authentication required/i.test(String(response.error.message || ''))) authStatus = 'unauthenticated';
        return void finish('verified-acp', response.error ? null : response.result);
      }
    } catch { /* Ignore non-protocol output. */ }
  }
});
child.stdin.on('error', incomplete);
if (input?.format !== 'claude-sdk') child.stdin.write(JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'agent-autoloop-console', version: '1.0.0' } },
}) + '\n');
