import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/probe-acp.mjs', import.meta.url));
const claudeScript = fileURLToPath(new URL('../scripts/probe-claude-models.mjs', import.meta.url));
const inFlight = new Map();
const metadataCache = new Map();

export const probeClaudeModels = (executable, options = {}) => probeAcpMetadata(
  [process.execPath, claudeScript, executable], { ...options, format: 'claude-sdk' });

function binaryFingerprint(executable) {
  if (!executable || (!executable.includes('/') && !executable.includes('\\'))) return '';
  try { const stat = statSync(executable); return `${stat.ino}:${stat.mtimeMs}:${stat.size}`; } catch { return ''; }
}

export function probeAcpMetadata(command, { cwd = process.cwd(), timeoutMs = 15000, claudeExecutable, format = 'acp', env = process.env, fresh = false } = {}) {
  if (!Array.isArray(command) || !command.length) return Promise.resolve({ sessionAdapter: 'unknown', session: null });
  const key = JSON.stringify({ command, fingerprint: binaryFingerprint(command[0]), cwd, timeoutMs, claudeExecutable, format, home: env.HOME, path: env.PATH });
  const hit = metadataCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < hit.ttl) return hit.result;
  const entry = { at: Date.now(), ttl: 30_000 };
  const result = new Promise(resolve => {
    const child = execFile(process.execPath, [script], {
      encoding: 'utf8', timeout: Math.min(Math.max(Number(timeoutMs) || 15000, 100), 15000) + 1000, killSignal: 'SIGTERM',
      maxBuffer: 256 * 1024, windowsHide: true, cwd,
      env: claudeExecutable ? { ...env, CLAUDE_CODE_EXECUTABLE: claudeExecutable } : env,
    }, (error, stdout) => {
      if (error) return resolve({ sessionAdapter: 'unknown', session: null });
      try { const value = JSON.parse(stdout); if (value.session) entry.ttl = 600_000; resolve(value); }
      catch { resolve({ sessionAdapter: 'unknown', session: null }); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ command, cwd, timeoutMs, metadata: true, format }));
  });
  entry.result = result;
  metadataCache.set(key, entry);
  if (metadataCache.size > 64) metadataCache.delete(metadataCache.keys().next().value);
  return result;
}

export function probeAcp(command, { env = process.env } = {}) {
  if (!Array.isArray(command) || !command.length) return Promise.resolve('unknown');
  const key = JSON.stringify(command);
  if (inFlight.has(key)) return inFlight.get(key);
  const result = new Promise(resolve => {
    const child = execFile(process.execPath, [script], {
      encoding: 'utf8', timeout: 16500, maxBuffer: 64 * 1024, windowsHide: true, env,
    }, (error, stdout) => {
      if (error) return resolve('unknown');
      try { resolve(JSON.parse(stdout).sessionAdapter === 'verified-acp' ? 'verified-acp' : 'unknown'); }
      catch { resolve('unknown'); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(command));
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, result);
  return result;
}
