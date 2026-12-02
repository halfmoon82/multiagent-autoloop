import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/probe-acp.mjs', import.meta.url));
const inFlight = new Map();

export function probeAcp(command) {
  if (!Array.isArray(command) || !command.length) return Promise.resolve('unknown');
  const key = JSON.stringify(command);
  if (inFlight.has(key)) return inFlight.get(key);
  const result = new Promise(resolve => {
    const child = execFile(process.execPath, [script], {
      encoding: 'utf8', timeout: 6500, maxBuffer: 64 * 1024, windowsHide: true,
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
