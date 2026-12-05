// Fail closed in the hook's output contract, including a disconnected console.
import { readFileSync } from 'node:fs';
let output;
try {
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const input = readFileSync(0, 'utf8');
  const url = new URL(config.url);
  if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:' || url.pathname !== '/permission') throw new Error('invalid bridge');
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` }, body: input,
    signal: AbortSignal.timeout(3590_000) });
  if (!response.ok) throw new Error('bridge denied');
  output = await response.json();
} catch {
  output = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'NoMoTo 控制台许可连接不可用，操作未授权' } };
}
process.stdout.write(JSON.stringify(output));
