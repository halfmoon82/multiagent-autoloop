// 维护前空闲门禁（只读，随技能分发）：同时读 Hub run（/api/state）与控制台本机会话（/api/scheduling-sessions）。
// 任一来源读不到、返回非 JSON/非预期形状、出现未知状态，一律判「不空闲」（fail-closed）。不写任何状态，不碰服务。
// 用法：node check-idle.mjs --console-url http://127.0.0.1:<端口> [--timeout-ms 10000]
// 退出码：0 = 两个来源都明确空闲；3 = 有在途工作；4 = 无法确认（读不到/未知），都要求「等」。输出一行 JSON，不含会话内容。
const args = { 'timeout-ms': '10000' };
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i]?.replace(/^--/, '');
  if (!['console-url', 'timeout-ms'].includes(key) || process.argv[i + 1] === undefined) { console.error('usage: check-idle.mjs --console-url http://127.0.0.1:<port> [--timeout-ms N]'); process.exit(2); }
  args[key] = process.argv[i + 1];
}
let base;
try { base = new URL(args['console-url']); } catch { base = null; }
if (!base || base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) { console.error('--console-url must be a local http URL'); process.exit(2); }
const timeoutMs = Math.min(60000, Math.max(500, Number(args['timeout-ms']) || 10000));

const busyRun = new Set(['claimed', 'queued']);
// 与上游 src/server.mjs 的 HUB_TERMINAL_STATES 同口径（不含 unknown）。
const terminalRun = new Set(['done', 'completed', 'succeeded', 'nothing', 'failed', 'error', 'cancelled', 'canceled', 'refusal', 'refused']);
const idleSession =new Set(['idle', 'error', 'closed']);
const busySession = new Set(['running', 'initializing', 'closing']);

async function read(pathname) {
  const response = await fetch(new URL(pathname, base), { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
export function judgeHub(state) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.runs)) return { verdict: 'unknown', reason: 'hub state has no runs array' };
  const states = state.runs.map(run => run?.state);
  const busy = states.filter(s => busyRun.has(s)).length;
  if (busy) return { verdict: 'busy', reason: `${busy} hub run(s) claimed or queued` };
  // 只有明确终态才算空闲；unknown（丢心跳的正常状态）、未识别字符串、缺失状态一律要求等待。
  const unconfirmed = states.filter(s => typeof s !== 'string' || !terminalRun.has(s)).length;
  return unconfirmed ? { verdict: 'unknown', reason: `${unconfirmed} hub run(s) without an explicit terminal state` } : { verdict: 'idle' };
}
export function judgeSessions(list) {
  const sessions = Array.isArray(list) ? list : null;
  if (!sessions) return { verdict: 'unknown', reason: 'console sessions response is not an array' };
  let busy = 0; let unknown = 0;
  for (const s of sessions) {
    if (!s || typeof s !== 'object') { unknown++; continue; }
    if (busySession.has(s.status) || (Array.isArray(s.pendingPermissions) && s.pendingPermissions.length) || s.queuedCount > 0) busy++;
    else if (!idleSession.has(s.status)) unknown++;
  }
  if (busy) return { verdict: 'busy', reason: `${busy} console session(s) running, initializing, closing or holding queued/pending work` };
  return unknown ? { verdict: 'unknown', reason: `${unknown} console session(s) with unknown status` } : { verdict: 'idle' };
}

const sources = [['hub', '/api/state', judgeHub], ['console-sessions', '/api/scheduling-sessions', judgeSessions]];
const report = {};
for (const [name, route, judge] of sources) {
  try { report[name] = judge(await read(route)); }
  catch (error) { report[name] = { verdict: 'unknown', reason: `unreadable: ${error.name === 'TimeoutError' ? 'timeout' : error.message}`.slice(0, 120) }; }
}
const verdicts = Object.values(report).map(r => r.verdict);
const idle = verdicts.every(v => v === 'idle');
console.log(JSON.stringify({ idle, ...report }));
process.exit(idle ? 0 : verdicts.includes('busy') ? 3 : 4);
