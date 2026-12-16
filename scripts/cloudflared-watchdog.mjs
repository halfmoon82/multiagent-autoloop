#!/usr/bin/env node
// 无模型 Cloudflare 隧道看门狗：单次运行（launchd StartInterval 调用），不驻留内存。
// 防冗余与防挤占硬约束：
//   1) 仅当隧道进程消失或边缘返回 1033/530 才判隧道故障；源站 502/404/401 一律不重启隧道；
//   2) 连续 2 轮失败才动作；单隧道 15/30/60 分钟递增退避，3 次未愈熔断 6 小时；全局每小时最多重启 3 次；
//   3) 全部探测网络错误视为本机断网，不重启任何隧道；
//   4) 探测只读响应头与前 4 KB 正文即断开，DoH 结果缓存 10 分钟；日志仅在状态变化时写入且 1 MB 轮转。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync, writeFileSync, renameSync, statSync, mkdirSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import https from 'node:https';
import dns from 'node:dns';
import os from 'node:os';

const run = promisify(execFile);
const KB = 1024;
const MB = 1024 * KB;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
export const LIMITS = Object.freeze({
  failThreshold: 2,
  baseCooldownMs: 15 * MIN,
  maxRestartsBeforeCircuit: 3,
  circuitMs: 6 * HOUR,
  globalRestartsPerHour: 3,
  dohCacheMs: 10 * MIN,
  logRotateBytes: 1 * MB,
  maxBodyBytes: 4 * KB,
});

const xmlEscape = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}

function appendLog(file, line) {
  if (!file) return;
  mkdirSync(path.dirname(file), { recursive: true });
  try { if (statSync(file).size > LIMITS.logRotateBytes) renameSync(file, `${file}.1`); } catch {}
  const text = `[${new Date().toISOString()}] ${line}\n`;
  writeFileSync(file, text, { flag: 'a', mode: 0o600 });
}

// 自定义 DNS lookup：把公网域名固定解析到 DoH 查到的 Cloudflare 边缘 IP，绕过本机 mihomo/nginx 回环截获。
export function makeEdgeLookup(edgeIp) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    if (options?.all) return callback(null, [{ address: edgeIp, family: 4 }]);
    return callback(null, edgeIp, 4);
  };
}

export const DEFAULT_DOH_URLS = ['https://dns.alidns.com/resolve', 'https://1.1.1.1/dns-query'];

export async function resolveViaDoh(hostname, { dohUrls = DEFAULT_DOH_URLS, timeoutMs = 4000, fetchImpl = fetch } = {}) {
  let lastError;
  for (const dohUrl of dohUrls) {
    try {
      const r = await fetchImpl(`${dohUrl}?name=${encodeURIComponent(hostname)}&type=A`, {
        headers: { accept: 'application/dns-json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!r.ok) throw new Error(`DoH HTTP ${r.status}`);
      const data = await r.json();
      const ip = (data.Answer || []).find(a => a.type === 1 && /^\d+\.\d+\.\d+\.\d+$/.test(a.data))?.data;
      if (!ip) throw new Error('DoH 无 A 记录');
      return ip;
    } catch (error) { lastError = error; }
  }
  throw lastError || new Error('DoH 全部失败');
}

// 只读响应头与前 4 KB 正文，随即销毁连接，不下载完整页面。
export function probeEdge({ host, path: probePath = '/', edgeIp, timeoutMs = 6000, requestImpl = https.request }) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; resolve(value); } };
    const req = requestImpl({
      host: edgeIp,
      servername: host,
      port: 443,
      path: probePath,
      method: 'GET',
      headers: { host, 'user-agent': 'cloudflared-watchdog/1.0', connection: 'close' },
      lookup: makeEdgeLookup(edgeIp),
      timeout: timeoutMs,
    }, res => {
      let bytes = 0;
      let body = '';
      res.on('data', chunk => {
        bytes += chunk.length;
        if (body.length < LIMITS.maxBodyBytes) body += chunk.toString('utf8', 0, Math.max(0, LIMITS.maxBodyBytes - body.length));
        if (bytes >= LIMITS.maxBodyBytes) { res.destroy(); finish(classifyHttp(res.statusCode, res.headers, body)); }
      });
      res.on('end', () => finish(classifyHttp(res.statusCode, res.headers, body)));
      res.on('error', () => finish(classifyHttp(res.statusCode, res.headers, body)));
      res.resume();
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', error => finish({ kind: 'network-error', reason: error.message }));
    req.end();
  });
}

export function classifyHttp(status, headers = {}, body = '') {
  const isCf = Boolean(headers['cf-ray']) || String(headers.server || '').toLowerCase().includes('cloudflare');
  const text = body.slice(0, LIMITS.maxBodyBytes);
  const is1033 = status === 530 && (isCf || /error code:\s*1033|cloudflare tunnel error/i.test(text));
  if (is1033 || status === 1033) return { kind: 'tunnel-down', status, reason: '边缘 1033：隧道无健康连接' };
  // 2xx/3xx/4xx 以及带 cf-ray 的源站 502/504 都说明隧道在线并把流量送到了源站，绝不重启隧道。
  return { kind: 'healthy', status, reason: `HTTP ${status}${isCf ? '' : '（非边缘特征，按可达处理）'}` };
}

// 纯函数决策：给定本轮各隧道探测结果与历史状态，返回下一状态与需要执行的动作。
export function decide(state, results, now, limits = LIMITS) {
  const next = structuredClone(state || { tunnels: {}, restarts: [] });
  next.tunnels ||= {};
  next.restarts = (next.restarts || []).filter(t => now - t < HOUR);
  const actions = [];
  const entries = Object.entries(results);
  const allNetworkDown = entries.length > 0 && entries.every(([, r]) => r.kind === 'network-error');

  for (const [id, result] of entries) {
    const prev = next.tunnels[id] || { fails: 0, restartCount: 0, lastRestartAt: 0, circuitUntil: 0, phase: 'healthy' };
    const cur = { ...prev };
    if (result.kind === 'healthy') {
      if (cur.phase !== 'healthy') actions.push({ id, type: 'log', message: `恢复在线（${result.reason}）` });
      cur.fails = 0; cur.restartCount = 0; cur.nextCooldownMs = 0; cur.circuitUntil = 0; cur.phase = 'healthy';
      cur.lastReason = result.reason;
      next.tunnels[id] = cur;
      continue;
    }
    cur.fails = (cur.fails || 0) + 1;
    cur.lastReason = result.reason;
    if (result.kind === 'network-error') {
      // 跨境到 Cloudflare 站点段 IP 可能单独超时/重置；隧道真死会由边缘明确回 1033。
      // 纯网络错误只记录不可达，不重启隧道（避免跨境抖动引发误重启）。
      if (cur.phase !== 'unreachable') actions.push({ id, type: 'log', message: allNetworkDown ? '本机网络不可达，跳过隧道重启' : `边缘探测超时（不重启隧道）：${result.reason}` });
      cur.phase = allNetworkDown ? 'wan-down' : 'unreachable';
      next.tunnels[id] = cur;
      continue;
    }
    if (cur.fails < limits.failThreshold) {
      cur.phase = 'suspect';
      actions.push({ id, type: 'log', message: `疑似故障（${cur.fails}/${limits.failThreshold}）：${result.reason}` });
    } else if (now < (cur.circuitUntil || 0)) {
      cur.phase = 'circuit-open';
    } else if (now - (cur.lastRestartAt || 0) < (cur.nextCooldownMs || limits.baseCooldownMs)) {
      cur.phase = 'cooldown';
    } else if (next.restarts.length >= limits.globalRestartsPerHour) {
      cur.phase = 'global-limited';
      actions.push({ id, type: 'log', message: '触发全局每小时重启上限，跳过本轮动作' });
    } else {
      cur.phase = 'restarting';
      cur.lastRestartAt = now;
      cur.restartCount = (cur.restartCount || 0) + 1;
      cur.nextCooldownMs = Math.min(limits.baseCooldownMs * 2 ** (cur.restartCount - 1), HOUR);
      if (cur.restartCount >= limits.maxRestartsBeforeCircuit) cur.circuitUntil = now + limits.circuitMs;
      next.restarts.push(now);
      actions.push({ id, type: 'restart', message: `连续 ${cur.fails} 轮失败（${result.reason}），执行第 ${cur.restartCount} 次重启` });
    }
    next.tunnels[id] = cur;
  }
  return { state: next, actions };
}

async function defaultProcessRunning(configPath) {
  try {
    await run('pgrep', ['-f', configPath]);
    return true;
  } catch { return false; }
}

export async function runOnce({ config, stateFile, logFile, now = Date.now(), deps = {} }) {
  const execRestart = deps.restart || (async label => {
    const uid = os.userInfo().uid;
    try {
      await run('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`], { timeout: 15000 });
      return { ok: true };
    } catch (error) {
      // 未加载时尝试 bootstrap 一次（仅限配置中显式登记的 plist）
      const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
      if (!existsSync(plist) || existsSync(`${plist}.disabled`)) return { ok: false, error: error.message };
      try { await run('launchctl', ['bootstrap', `gui/${uid}`, plist], { timeout: 15000 }); return { ok: true }; }
      catch (bootError) { return { ok: false, error: bootError.message }; }
    }
  });
  const isRunning = deps.isRunning || defaultProcessRunning;
  const doh = deps.resolveDoh || (host => resolveViaDoh(host, { dohUrls: config.dohUrls, timeoutMs: config.dohTimeoutMs || 4000 }));
  const probe = deps.probe || (opts => probeEdge({ ...opts, timeoutMs: config.probeTimeoutMs || 6000 }));
  const state = readJson(stateFile, { tunnels: {}, restarts: [], edgeCache: {} });
  state.edgeCache ||= {};
  const results = {};
  const messages = [];

  await Promise.all((config.tunnels || []).map(async tunnel => {
    if (!tunnel?.id || !tunnel?.label) return;
    const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${tunnel.label}.plist`);
    if (existsSync(`${plist}.disabled`)) { results[tunnel.id] = { kind: 'healthy', reason: '已停用（跳过）' }; return; }
    if (!(await isRunning(tunnel.configPath || tunnel.label))) {
      results[tunnel.id] = { kind: 'tunnel-down', reason: 'cloudflared 进程未运行' };
      return;
    }
    try {
      const cached = state.edgeCache[tunnel.probeHost];
      const edgeIp = cached && now - cached.at < LIMITS.dohCacheMs ? cached.ip : await doh(tunnel.probeHost);
      state.edgeCache[tunnel.probeHost] = { ip: edgeIp, at: now };
      results[tunnel.id] = await probe({ host: tunnel.probeHost, path: tunnel.probePath || '/', edgeIp });
    } catch (error) {
      results[tunnel.id] = { kind: 'network-error', reason: error.message };
    }
  }));

  const { state: next, actions } = decide(state, results, now);
  for (const action of actions) {
    if (action.type === 'restart') {
      const tunnel = config.tunnels.find(t => t.id === action.id);
      appendLog(logFile, `${tunnel.id}: ${action.message}`);
      messages.push(`${tunnel.id}: ${action.message}`);
      const res = await execRestart(tunnel.label);
      appendLog(logFile, `${tunnel.id}: 重启${res.ok ? '已下发' : `失败（${res.error}）`}`);
      if (!res.ok) messages.push(`${tunnel.id}: 重启失败（${res.error}）`);
    } else {
      appendLog(logFile, `${action.id}: ${action.message}`);
      messages.push(`${action.id}: ${action.message}`);
    }
  }
  next.edgeCache = state.edgeCache;
  writeJsonAtomic(stateFile, next);
  return { results, actions: actions.map(a => `${a.id}:${a.type}`), messages, state: next };
}

export function buildLaunchdPlist({ label, scriptPath, configPath, logFile, intervalSeconds = 180 }) {
  const node = process.execPath;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xmlEscape(label)}</string>
<key>ProgramArguments</key><array><string>${xmlEscape(node)}</string><string>${xmlEscape(scriptPath)}</string><string>--once</string><string>--config</string><string>${xmlEscape(configPath)}</string></array>
<key>RunAtLoad</key><false/>
<key>StartInterval</key><integer>${intervalSeconds}</integer>
<key>ProcessType</key><string>Background</string>
<key>LowPriorityIO</key><true/>
<key>StandardOutPath</key><string>${xmlEscape(logFile)}</string>
<key>StandardErrorPath</key><string>${xmlEscape(logFile)}</string>
</dict></plist>
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--config');
  const configPath = idx >= 0 ? args[idx + 1] : null;
  if (!configPath) { console.error('用法: node cloudflared-watchdog.mjs --once --config <config.json>'); process.exit(2); }
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const dir = path.dirname(configPath);
  const result = await runOnce({ config, stateFile: path.join(dir, 'state.json'), logFile: path.join(dir, 'watchdog.log') });
  if (result.messages.length) console.log(JSON.stringify({ actions: result.actions, messages: result.messages }));
}
