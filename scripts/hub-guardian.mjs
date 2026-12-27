#!/usr/bin/env node
// 无模型 Hub 看门守护：launchd StartInterval 定时单次运行，不驻留内存。
// 目标：Hub 不在线、且本机内存压力已恢复正常时，把 Hub 重新拉起（kickstart / bootstrap）。
// 防误伤与边界：
//   1) 只有内存压力 normal 且空闲率达标才动手；压力 warn/critical 或未知一律等待（fail closed）。
//   2) 控制台安全重启维护锁（service-restart/active、会话接线维护标记）存在时跳过，不抢跑。
//   3) 连续 2 轮不可用才动手，避免把短暂繁忙的 Hub 当成挂了；拉起后必须 /healthz 通过才算成功。
//   4) 失败后 1m→2m→4m→8m→15m 退避并持续重试，不永久熔断（主人 2026-12-27 要的是「内存恢复后尽量拉起」）。
//   5) 不重写 Hub 的 plist：找不到、多个候选或 plist 校验失败时只记录 blocked，等人工处理。
//   6) 只认本机回环 Hub 地址；日志写运行目录，launchd 自身 stdout 写 /tmp（外部卷路径会 spawn 失败）。
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const MIN = 60 * 1000;

export const LIMITS = Object.freeze({
  failThreshold: 2,
  baseCooldownMs: 1 * MIN,
  maxCooldownMs: 15 * MIN,
  minFreePct: 10,
  verifyTimeoutMs: 30 * 1000,
  probeTimeoutMs: 4000,
  logRotateBytes: 1 * 1024 * 1024,
});

export const GUARDIAN_LABEL = 'ai.local.autoloop-hub-guardian';

function defaultExec(file, args, options = {}) {
  return execFileAsync(file, args, { encoding: 'utf8', timeout: 15000, ...options }).then(out => out.stdout);
}

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}

function appendLog(file, line) {
  mkdirSync(path.dirname(file), { recursive: true });
  try { if (statSync(file).size > LIMITS.logRotateBytes) renameSync(file, `${file}.1`); } catch { /* 首次写入 */ }
  writeFileSync(file, `[${new Date().toISOString()}] ${line}\n`, { flag: 'a', mode: 0o600 });
}

// 纯函数：给定上一状态与本轮观测，返回下一状态与动作（restart / none）。
// observation: { hub: 'healthy'|'down', reason, pressure: 'normal'|'warn'|'critical'|'unknown', pressureReason, maintenance, paused }
export function decide(state, observation, now, limits = LIMITS) {
  const next = { fails: 0, attempts: 0, nextAttemptAt: 0, phase: 'unknown', ...(state || {}) };
  const actions = [];
  const enter = (phase, message) => {
    if (next.phase !== phase) actions.push({ type: 'log', phase, message });
    next.phase = phase;
  };
  if (observation.hub === 'healthy') {
    if (next.phase !== 'healthy' && next.phase !== 'unknown') actions.push({ type: 'log', phase: 'healthy', message: 'Hub 在线，已恢复' });
    Object.assign(next, { fails: 0, attempts: 0, nextAttemptAt: 0, phase: 'healthy', lastReason: observation.reason || 'healthz ok' });
    return { state: next, action: 'none', actions };
  }
  next.fails += 1;
  next.lastReason = observation.reason || 'Hub 不可用';
  if (observation.paused) {
    enter('paused', '暂停文件 hub-guardian-paused 存在，跳过巡检');
    return { state: next, action: 'none', actions };
  }
  if (observation.maintenance) {
    enter('maintenance', '控制台重启维护锁生效，跳过本轮');
    return { state: next, action: 'none', actions };
  }
  if (observation.pressure !== 'normal') {
    enter('memory-wait', `Hub 不可用，但${observation.pressureReason || '内存压力未恢复'}，暂不拉起`);
    return { state: next, action: 'none', actions };
  }
  if (next.fails < limits.failThreshold) {
    enter('suspect', `Hub 不可用（${next.fails}/${limits.failThreshold}）：${next.lastReason}`);
    return { state: next, action: 'none', actions };
  }
  if (now < next.nextAttemptAt) {
    next.phase = 'cooldown';
    return { state: next, action: 'none', actions };
  }
  next.attempts += 1;
  next.lastAttemptAt = now;
  next.nextAttemptAt = now + Math.min(limits.baseCooldownMs * 2 ** (next.attempts - 1), limits.maxCooldownMs);
  next.phase = 'restarting';
  actions.push({ type: 'restart', phase: 'restarting', message: `Hub 不可用且内存压力正常，执行第 ${next.attempts} 次拉起（${next.lastReason}）` });
  return { state: next, action: 'restart', actions };
}

// 拉起动作的结果回写：成功清零计数；失败进入冷却，由 nextAttemptAt 控制下一次重试。
export function settle(state, result, now) {
  if (result?.ok) {
    return { ...state, fails: 0, attempts: 0, nextAttemptAt: 0, phase: 'healthy', lastReason: '拉起成功，健康检查通过', lastSuccessAt: now, lastError: null };
  }
  return { ...state, phase: 'cooldown', lastError: result?.reason || '拉起失败' };
}

export function parsePressureLevel(raw) {
  const value = Number(String(raw).trim());
  if (value === 1) return 'normal';
  if (value === 2) return 'warn';
  if (value === 4) return 'critical';
  return null;
}

export function parseFreePct(text) {
  const match = /System-wide memory free percentage:\s*(\d+)%/.exec(String(text));
  return match ? Number(match[1]) : null;
}

// 内存恢复判定：内核压力级别 normal 且空闲率不低于 minFreePct；swap 用得多不算未恢复（swap 回得慢）。
// 任一读数失败或级别无法解析按 unknown 处理，调用方会继续等。
export async function readMemoryPressure({ exec = defaultExec, minFreePct = LIMITS.minFreePct } = {}) {
  try {
    const raw = await exec('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']);
    const level = parsePressureLevel(raw);
    if (!level) return { pressure: 'unknown', reason: `无法解析内存压力级别：${String(raw).trim().slice(0, 40)}` };
    if (level !== 'normal') return { pressure: level, reason: `内存压力 ${level}` };
    const text = await exec('/usr/bin/memory_pressure', ['-Q']).catch(() => '');
    const freePct = parseFreePct(text);
    if (freePct === null) return { pressure: 'unknown', reason: '无法解析内存空闲率，按未恢复处理' };
    if (freePct < minFreePct) return { pressure: 'warn', reason: `内存空闲 ${freePct}% 低于 ${minFreePct}%` };
    return { pressure: 'normal', reason: `内存压力 normal，空闲 ${freePct}%` };
  } catch (error) {
    return { pressure: 'unknown', reason: `读取内存压力失败：${error.message}` };
  }
}

const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/;

export function readGuardianConfig(home) {
  const file = path.join(home, 'config.json');
  let cfg;
  try { cfg = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { throw new Error(`读不到 ${file}：${error.message}`); }
  const raw = cfg?.url || cfg?.hub?.publicUrl || '';
  const hubUrl = String(raw).replace(/\/$/, '');
  if (!LOOPBACK.test(hubUrl)) throw new Error(`Hub 地址必须是本机回环 http 地址：${hubUrl || '(空)'}`);
  return { hubUrl };
}

export async function probeHub(hubUrl, { fetchImpl = fetch, timeoutMs = LIMITS.probeTimeoutMs } = {}) {
  const base = String(hubUrl || '').replace(/\/$/, '');
  if (!LOOPBACK.test(base)) return { hub: 'down', reason: `Hub 地址不是本机回环：${base || '(空)'}` };
  try {
    const response = await fetchImpl(`${base}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return { hub: 'down', reason: `healthz HTTP ${response.status}` };
    const body = await response.json().catch(() => null);
    return body?.ok === true ? { hub: 'healthy', reason: 'healthz ok' } : { hub: 'down', reason: 'healthz 未返回 ok' };
  } catch (error) {
    return { hub: 'down', reason: `healthz 不可达：${error.message}` };
  }
}

// 从用户 LaunchAgents 里找 Hub 的监管任务：ProgramArguments 含 agent-autoloop.* 与 up，
// 且 AGENT_AUTOLOOP_HOME（如有）与当前运行目录一致。坏 plist（plutil 解析失败）直接跳过。
export async function discoverHubUnit({ home, launchAgentsDir = path.join(os.homedir(), 'Library', 'LaunchAgents'), exec = defaultExec } = {}) {
  let names;
  try { names = readdirSync(launchAgentsDir).filter(name => /^[\w.-]+\.plist$/.test(name)); }
  catch (error) { return { ok: false, reason: `读不到 LaunchAgents 目录：${error.message}` }; }
  const matches = [];
  for (const name of names) {
    const plist = path.join(launchAgentsDir, name);
    let data;
    try { data = JSON.parse(await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist])); }
    catch { continue; }
    const args = Array.isArray(data?.ProgramArguments) ? data.ProgramArguments.map(String) : [];
    const env = data?.EnvironmentVariables && typeof data.EnvironmentVariables === 'object' ? data.EnvironmentVariables : {};
    const isHub = args.some(arg => /(^|\/)agent-autoloop\.(ts|mjs|js)$/.test(arg)) && args.includes('up');
    if (!isHub) continue;
    if (home && env.AGENT_AUTOLOOP_HOME && path.resolve(env.AGENT_AUTOLOOP_HOME) !== path.resolve(home)) continue;
    matches.push({ label: String(data.Label || name.replace(/\.plist$/, '')), plist });
  }
  if (matches.length === 1) return { ok: true, ...matches[0] };
  if (matches.length > 1) return { ok: false, reason: `找到多个 Hub 监管任务，拒绝猜测：${matches.map(item => item.label).join('、')}` };
  return { ok: false, reason: '未找到 Hub 的 launchd 任务（plist 缺失或不可解析）' };
}

// 拉起 Hub：已加载任务用 kickstart（有存活 pid 才加 -k 强制替换）；未加载先校验 plist 再 bootstrap。
// 拉起后轮询 /healthz 直到通过或超时。真正执行动作前再问一次 guard()，避免扫描期间维护锁被置上。
export async function restartHub(unit, { uid = process.getuid?.(), exec = defaultExec, health, guard = () => true, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), verifyTimeoutMs = LIMITS.verifyTimeoutMs } = {}) {
  const domain = `gui/${uid}`;
  const printed = await exec('/bin/launchctl', ['print', `${domain}/${unit.label}`]).catch(() => null);
  if (!guard()) return { ok: false, reason: '维护锁或暂停生效，放弃本轮拉起' };
  if (printed !== null) {
    const hasPid = /^\s*pid = (\d+)$/m.test(printed);
    await exec('/bin/launchctl', ['kickstart', ...(hasPid ? ['-k'] : []), `${domain}/${unit.label}`], { timeout: 30000 });
  } else {
    await exec('/usr/bin/plutil', ['-lint', unit.plist]).catch(error => { throw new Error(`Hub plist 校验失败，拒绝加载：${error.message}`); });
    await exec('/bin/launchctl', ['bootstrap', domain, unit.plist], { timeout: 30000 });
  }
  let last = { hub: 'down', reason: '尚未检查' };
  const deadline = Date.now() + verifyTimeoutMs;
  for (;;) {
    last = await health();
    if (last.hub === 'healthy') return { ok: true, reason: last.reason };
    if (Date.now() >= deadline) break;
    await sleep(1000);
  }
  return { ok: false, reason: `拉起后健康检查未通过：${last.reason}` };
}

export function maintenanceActive(home) {
  return existsSync(path.join(home, 'service-restart', 'active'))
    || existsSync(path.join(home, '.session-wiring-maintenance'))
    || existsSync(path.join(home, '.session-wiring-transaction.json'));
}

export async function runOnce({ home, now = Date.now, deps = {} } = {}) {
  if (!home || !path.isAbsolute(home)) throw new Error('缺少绝对路径的 AGENT_AUTOLOOP_HOME');
  const exec = deps.exec || defaultExec;
  const stateFile = deps.stateFile || path.join(home, 'hub-guardian-state.json');
  const logFile = deps.logFile || path.join(home, 'logs', 'hub-guardian.log');
  const prev = readJson(stateFile, { fails: 0, attempts: 0, nextAttemptAt: 0, phase: 'unknown' });
  // 日志写不进（如外置卷未挂载）不影响巡检与退出码；状态文件写失败也不让本轮崩溃。
  const emit = lines => { for (const line of lines) { try { appendLog(logFile, line); } catch { /* 写不进只丢日志 */ } } };
  const saveState = state => { try { writeJsonAtomic(stateFile, state); } catch { /* 状态落盘失败不阻断本轮 */ } };

  let cfg;
  try { cfg = deps.config || readGuardianConfig(home); }
  catch (error) {
    const message = `配置无效，跳过巡检：${error.message}`;
    const next = { ...prev, phase: 'blocked', lastError: message };
    const changed = prev.phase !== 'blocked' || prev.lastError !== message;
    if (changed) { emit([message]); saveState(next); }
    return { action: 'blocked', reason: error.message, state: next, messages: changed ? [message] : [] };
  }

  const probe = await (deps.probeHub ? deps.probeHub(cfg) : probeHub(cfg.hubUrl, { fetchImpl: deps.fetchImpl }));
  const observation = {
    hub: probe.hub,
    reason: probe.reason,
    paused: existsSync(path.join(home, 'hub-guardian-paused')),
    maintenance: maintenanceActive(home),
  };
  if (probe.hub !== 'healthy' && !observation.paused && !observation.maintenance) {
    const memory = await (deps.readMemoryPressure ? deps.readMemoryPressure() : readMemoryPressure({ exec }));
    observation.pressure = memory.pressure;
    observation.pressureReason = memory.reason;
  }
  const at = now();
  const { state, action, actions } = decide(prev, observation, at, LIMITS);
  const messages = actions.map(item => item.message);
  let result = null;
  if (action === 'restart') {
    // 先落盘 attempts/nextAttemptAt：本轮验证最长 30s，若超过巡检间隔导致下一实例并发启动，它读到的是冷却状态而不会重复拉起。
    state.lastError = null;
    saveState(state);
    const unit = await (deps.discoverHubUnit ? deps.discoverHubUnit() : discoverHubUnit({ home, exec, launchAgentsDir: deps.launchAgentsDir }));
    if (!unit.ok) result = { ok: false, reason: unit.reason };
    else {
      try {
        result = await (deps.restartHub
          ? deps.restartHub(unit)
          : restartHub(unit, {
            uid: deps.uid, exec, sleep: deps.sleep, verifyTimeoutMs: LIMITS.verifyTimeoutMs,
            guard: () => !maintenanceActive(home) && !existsSync(path.join(home, 'hub-guardian-paused')),
            health: () => probeHub(cfg.hubUrl, { fetchImpl: deps.fetchImpl }),
          }));
      } catch (error) { result = { ok: false, reason: error.message }; }
    }
    Object.assign(state, settle(state, result, at));
    messages.push(result.ok ? `拉起成功：${unit.label}` : `拉起失败：${result.reason}`);
  }
  if (JSON.stringify(state) !== JSON.stringify(prev)) saveState(state);
  if (messages.length) emit(messages);
  return { action, state, messages, result };
}

const xmlEscape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function buildLaunchdPlist({ label = GUARDIAN_LABEL, nodePath = '/opt/homebrew/bin/node', scriptPath, home, logPath = '/tmp/autoloop-hub-guardian.log', intervalSeconds = 60 }) {
  if (!scriptPath || !path.isAbsolute(scriptPath)) throw new Error('scriptPath 必须是绝对路径');
  if (!home || !path.isAbsolute(home)) throw new Error('home 必须是绝对路径');
  const args = [nodePath, scriptPath, '--once'].map(item => `<string>${xmlEscape(item)}</string>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xmlEscape(label)}</string>
<key>ProgramArguments</key><array>${args}</array>
<key>EnvironmentVariables</key><dict>
<key>AGENT_AUTOLOOP_HOME</key><string>${xmlEscape(home)}</string>
<key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
</dict>
<key>RunAtLoad</key><true/>
<key>StartInterval</key><integer>${Number(intervalSeconds)}</integer>
<key>ProcessType</key><string>Background</string>
<key>LowPriorityIO</key><true/>
<key>StandardOutPath</key><string>${xmlEscape(logPath)}</string>
<key>StandardErrorPath</key><string>${xmlEscape(logPath)}</string>
</dict></plist>
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const argOf = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : null; };
  const home = argOf('--home') || process.env.AGENT_AUTOLOOP_HOME;
  if (args.includes('--print-plist')) {
    const nodePath = existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : process.execPath;
    process.stdout.write(buildLaunchdPlist({ nodePath, scriptPath: fileURLToPath(import.meta.url), home }));
  } else if (args.includes('--once')) {
    const out = await runOnce({ home });
    if (out.messages?.length) console.log(JSON.stringify({ action: out.action, phase: out.state?.phase, messages: out.messages }));
  } else {
    console.error('用法: node scripts/hub-guardian.mjs --once [--home <AGENT_AUTOLOOP_HOME>] | --print-plist --home <AGENT_AUTOLOOP_HOME>');
    process.exitCode = 2;
  }
}
