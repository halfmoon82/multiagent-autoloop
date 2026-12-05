// 内存严重级 worker 并发降级与分步恢复（PRD 8.2/8.3，D5/D6，主人 2026-12-03 确认）。
// 输入：mem-monitor（ramanger scripts/mem-monitor）写出的当前级别状态文件 state.json。
// 原则：不让 DAG 停摆。严重级只把同一时刻在跑的 worker 从 5 降到 3，不打断在跑任务、不拒单、不丢单；
// 恢复只看当前压力（监控级别回到 normal 且当前 memory_pressure 为 normal），不看累计 swap，按 3→4→5 分步加回，
// 每步至少间隔 1 次新采样，期间再触发严重级立即回到 3。
// 配置：<数据目录>/mem-throttle.json，缺省即关闭（行为与接入前完全一致）；每次刷新重读，改 enabled 即一键开关。
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_SLOTS } from './dag-run.mjs';

export const CONFIG_FILE = 'mem-throttle.json';
export const STATE_FILE = 'mem-throttle-state.json';
export const EVENTS_FILE = 'mem-throttle-events.jsonl';
export const ALERT_STATE_FILE = 'mem-alert-state.json';
export const DEFAULT_MONITOR_STATE = path.join(os.homedir(), 'Library/Logs/ramanger/mem-monitor/state.json');
export const DEFAULTS = Object.freeze({
  enabled: false,
  throttleWorkers: true, // 严重级是否降并发（关掉只留告警）
  alerts: true, // 是否发提醒/严重/恢复通知
  warnAlerts: false, // 提醒级（warn）是否推送；默认只推严重级，减少打扰（主人 2026-12-05 定）
  degradedLimit: 3, // 严重级并发上限（1–5）
  stepSamples: 1, // 恢复时每加 1 路之前需要的连续正常采样数
  staleMinutes: 25, // 状态文件超过该分钟数未更新视为过期（采样周期 10 分钟）
  alertDedupMinutes: 30, // 同级别告警去重窗口
  stateFile: DEFAULT_MONITOR_STATE,
});

const LEVELS = new Set(['normal', 'warn', 'critical']);

// 配置归一：非法值回退默认并报告，越界值钳到合法范围并报告；绝不因配置错误让并发超过 5。
export function resolveThrottleConfig(raw) {
  const issues = [];
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const bool = (key) => {
    if (src[key] === undefined) return DEFAULTS[key];
    if (typeof src[key] === 'boolean') return src[key];
    issues.push(`${key} 不是布尔值，使用默认 ${DEFAULTS[key]}`); return DEFAULTS[key];
  };
  const int = (key, min, max) => {
    const v = src[key];
    if (v === undefined) return DEFAULTS[key];
    if (typeof v !== 'number' || !Number.isInteger(v)) { issues.push(`${key} 不是整数，使用默认 ${DEFAULTS[key]}`); return DEFAULTS[key]; }
    if (v < min || v > max) { const c = Math.min(max, Math.max(min, v)); issues.push(`${key}=${v} 越界，按 ${c}`); return c; }
    return v;
  };
  const stateFile = typeof src.stateFile === 'string' && path.isAbsolute(src.stateFile) ? src.stateFile : DEFAULTS.stateFile;
  if (src.stateFile !== undefined && stateFile !== src.stateFile) issues.push('stateFile 必须是绝对路径，使用默认');
  return {
    config: {
      enabled: bool('enabled'), throttleWorkers: bool('throttleWorkers'), alerts: bool('alerts'), warnAlerts: bool('warnAlerts'),
      degradedLimit: int('degradedLimit', 1, MAX_SLOTS), stepSamples: int('stepSamples', 1, 12),
      staleMinutes: int('staleMinutes', 1, 24 * 60), alertDedupMinutes: int('alertDedupMinutes', 1, 24 * 60), stateFile,
    },
    issues,
  };
}

// 读 mem-monitor 状态文件：缺失、损坏、未知级别、过期一律判不可用（调用方按正常处理，不降级）。
export function readMonitorState(file, { now = Date.now(), staleMs = DEFAULTS.staleMinutes * 60000 } = {}) {
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { return { ok: false, problem: error?.code === 'ENOENT' ? '状态文件不存在' : `状态文件无法读取：${error.message}` }; }
  if (!data || !LEVELS.has(data.level)) return { ok: false, problem: `状态文件级别无效：${JSON.stringify(data?.level)}` };
  const updatedAt = Number(data.updatedAt);
  if (!Number.isFinite(updatedAt)) return { ok: false, problem: '状态文件缺少 updatedAt' };
  if (now - updatedAt > staleMs) return { ok: false, problem: `状态文件过期（${Math.round((now - updatedAt) / 60000)} 分钟未更新）` };
  return {
    ok: true, level: data.level, pressure: LEVELS.has(data.pressure) ? data.pressure : null,
    swapUsedGB: Number.isFinite(Number(data.swapUsedGB)) ? Number(data.swapUsedGB) : null, updatedAt, reason: String(data.reason || ''),
  };
}

export function initialThrottle() {
  return { phase: 'normal', limit: MAX_SLOTS, lastSampleAt: null, normalStreak: 0, degradedSince: null, degradeCount: 0, degradedTotalMs: 0, monitorOk: null, monitorProblem: null };
}

// 纯状态机：每份新采样（updatedAt 变化）最多推进一步；同一份样本重复读取不推进。
export function nextThrottle(prev, monitor, config, now) {
  const s = { ...initialThrottle(), ...prev };
  const events = [];
  const ev = (type, to, reason) => events.push({ type, from: s.limit, to, reason });
  const recover = (reason) => {
    if (s.limit < MAX_SLOTS) ev('recovered', MAX_SLOTS, reason);
    if (s.degradedSince != null) s.degradedTotalMs += Math.max(0, now - s.degradedSince);
    Object.assign(s, { phase: 'normal', limit: MAX_SLOTS, normalStreak: 0, degradedSince: null });
  };
  if (!monitor?.ok) {
    if (s.monitorOk !== false) events.push({ type: 'monitor-unavailable', from: s.limit, to: MAX_SLOTS, reason: monitor?.problem || '不可用' });
    s.monitorOk = false; s.monitorProblem = monitor?.problem || '不可用';
    if (s.phase !== 'normal') recover('监控不可用，按正常处理');
    return { state: s, events };
  }
  s.monitorOk = true; s.monitorProblem = null;
  if (monitor.updatedAt === s.lastSampleAt) return { state: s, events };
  s.lastSampleAt = monitor.updatedAt;
  const low = Math.min(MAX_SLOTS, config.degradedLimit);
  if (monitor.level === 'critical') {
    if (s.phase === 'normal') { ev('degrade', low, monitor.reason || 'critical'); s.degradeCount += 1; s.degradedSince = now; }
    else if (s.phase === 'recovering') { ev('re-degrade', low, monitor.reason || 'critical'); s.degradeCount += 1; }
    Object.assign(s, { phase: low < MAX_SLOTS ? 'degraded' : 'normal', limit: low, normalStreak: 0 });
    if (s.phase === 'normal') s.degradedSince = null;
    return { state: s, events };
  }
  if (s.phase === 'normal') return { state: s, events };
  // 恢复只看当前压力：监控级别已按换页速率判定回到 normal，且本次 memory_pressure 为 normal；swap 不参与。
  const calm = monitor.level === 'normal' && (monitor.pressure === null || monitor.pressure === 'normal');
  if (!calm) { s.normalStreak = 0; return { state: s, events }; }
  s.normalStreak += 1;
  if (s.normalStreak < config.stepSamples) return { state: s, events };
  const up = Math.min(MAX_SLOTS, s.limit + 1);
  if (up >= MAX_SLOTS) { recover('压力已缓解，并发加回到 5'); return { state: s, events }; }
  ev('step-up', up, '压力已缓解，分步加回');
  Object.assign(s, { phase: 'recovering', limit: up, normalStreak: 0 });
  return { state: s, events };
}

function readJson(file) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } }
function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, file);
}
export function loadThrottleConfig(root) {
  const file = path.join(root, CONFIG_FILE);
  if (!existsSync(file)) return { config: { ...DEFAULTS }, issues: [], present: false };
  const raw = readJson(file);
  if (!raw) return { config: { ...DEFAULTS }, issues: [`${CONFIG_FILE} 无法解析，按关闭处理`], present: true };
  return { ...resolveThrottleConfig(raw), present: true };
}

const DISABLED = Object.freeze({ enabled: false, limit: MAX_SLOTS, max: MAX_SLOTS, phase: 'normal', reason: '内存降级未启用' });

export function createMemThrottle({ root, log = console.error } = {}) {
  const stateFile = path.join(root, STATE_FILE);
  const eventsFile = path.join(root, EVENTS_FILE);
  let state = null;
  let current = DISABLED;
  let lastIssues = '';
  const say = line => { try { log(`[mem-throttle] ${line}`); } catch { /* 日志失败不影响调度 */ } };

  function describe(cfg, s, monitor) {
    const recoverCondition = `memory_pressure 回到 normal 且换页速率连续 2 次偏低后，每 ${cfg.stepSamples} 次采样加 1 路，按 ${cfg.degradedLimit}→…→${MAX_SLOTS} 恢复；期间再触发严重级立即回到 ${cfg.degradedLimit}（累计 swap 不作恢复条件）`;
    let reason;
    if (!monitor.ok) reason = `内存监控不可用（${monitor.problem}），按正常处理，不降级`;
    else if (s.phase === 'degraded') reason = `内存严重不足（${monitor.reason || 'critical'}），worker 并发临时从 ${MAX_SLOTS} 降到 ${s.limit}，任务照常派发`;
    else if (s.phase === 'recovering') reason = `内存压力已缓解，并发分步加回中（当前 ${s.limit} 路）`;
    else reason = '内存正常';
    return {
      enabled: true, limit: s.limit, max: MAX_SLOTS, phase: s.phase, reason, recoverCondition,
      since: s.degradedSince, degradeCount: s.degradeCount, degradedTotalMs: s.degradedTotalMs,
      monitor: monitor.ok ? { ok: true, level: monitor.level, swapUsedGB: monitor.swapUsedGB, updatedAt: monitor.updatedAt } : { ok: false, problem: monitor.problem },
    };
  }

  function refresh(now = Date.now()) {
    let loaded;
    try { loaded = loadThrottleConfig(root); } catch (error) { say(`读取配置失败，按关闭处理：${error.message}`); current = DISABLED; return current; }
    const issues = loaded.issues.join('；');
    if (issues && issues !== lastIssues) say(`配置问题：${issues}`);
    lastIssues = issues;
    const cfg = loaded.config;
    if (!cfg.enabled || !cfg.throttleWorkers) { state = null; current = DISABLED; return current; } // 关闭：不读不写
    const staleMs = cfg.staleMinutes * 60000;
    if (!state) {
      const saved = readJson(stateFile);
      // 久未刷新的落盘状态不再沿用（重新启用时从正常起步）。
      state = saved && Number.isFinite(saved.lastSampleAt) && now - saved.lastSampleAt <= staleMs ? { ...initialThrottle(), ...saved } : initialThrottle();
    }
    const monitor = readMonitorState(cfg.stateFile, { now, staleMs });
    const out = nextThrottle(state, monitor, cfg, now);
    const changed = JSON.stringify(out.state) !== JSON.stringify(state);
    state = out.state;
    for (const e of out.events) {
      const record = { ts: now, ...e, degradeCount: state.degradeCount, degradedTotalMs: state.degradedTotalMs, swapUsedGB: monitor.swapUsedGB ?? null };
      say(e.type === 'monitor-unavailable' ? `监控不可用，按正常处理：${e.reason}` : `${{ degrade: '降级', 're-degrade': '恢复中再次降级', 'step-up': '分步恢复', recovered: '恢复' }[e.type]} 并发 ${e.from}→${e.to}（${e.reason}）`);
      try { appendFileSync(eventsFile, JSON.stringify(record) + '\n'); } catch (error) { say(`写事件日志失败：${error.message}`); }
    }
    if (changed) { try { writeJsonAtomic(stateFile, state); } catch (error) { say(`写状态失败：${error.message}`); } }
    current = describe(cfg, state, monitor);
    return current;
  }

  return { refresh, status: () => current };
}

const instances = new Map();
// 同一数据目录一个实例：多条 DAG 控制器与通知轮询共享同一份降级状态（同一样本只推进一次）。
export function memThrottleFor(root, options = {}) {
  if (!root) return null;
  const key = path.resolve(root); // 控制器按 dag-runs 上级目录、通知按 config.root 取，写法不同也要落到同一实例
  if (!instances.has(key)) instances.set(key, createMemThrottle({ root: key, ...options }));
  return instances.get(key);
}

// 最近一条采样里的前三位进程（只取可执行文件名）。
export function topThree(monitorStateFile) {
  try {
    const dir = path.dirname(monitorStateFile);
    const files = readdirSync(dir).filter(f => /^samples-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
    if (!files.length) return [];
    const lines = readFileSync(path.join(dir, files.at(-1)), 'utf8').trim().split('\n');
    const last = JSON.parse(lines.at(-1));
    return (Array.isArray(last.topProcs) ? last.topProcs : []).slice(0, 3).map(p => path.basename(String(p.comm || '')).slice(0, 40)).filter(Boolean);
  } catch { return []; }
}

const gb = v => (Number.isFinite(v) ? (Math.round(v * 10) / 10).toFixed(1) : '未知');

// 告警来源（供 CardNotifier 复用现有通知通道）：每次调用返回本轮要发的通知描述。
// 严重级推送；提醒级仅在 warnAlerts 开启时推送；同级别去重窗口内只发一次；回到 normal 时只有本轮真推过告警才发恢复通知。去重状态落盘，重启不刷屏。
export function createMemAlertSource({ root, throttle = memThrottleFor(root), now = Date.now } = {}) {
  const file = path.join(root, ALERT_STATE_FILE);
  return () => {
    const { config: cfg } = loadThrottleConfig(root);
    if (!cfg.enabled || !cfg.alerts) return [];
    const at = now();
    const monitor = readMonitorState(cfg.stateFile, { now: at, staleMs: cfg.staleMinutes * 60000 });
    if (!monitor.ok) return [];
    const status = throttle?.refresh?.(at) || DISABLED;
    const st = readJson(file) || { active: 'normal', sent: {} };
    const out = [];
    const push = (level, title, body) => out.push({ kind: 'mem-alert', key: `mem-alert:${level}:${at}`, title, body, level });
    if (monitor.level === 'normal') {
      if (st.active !== 'normal') {
        const alerted = Object.keys(st.sent || {}).length > 0;
        const body = st.active === 'critical' && status.enabled && status.limit < MAX_SLOTS
          ? `本机内存压力已恢复：worker 并发正在分步加回（当前 ${status.limit} 路，逐步回到 ${MAX_SLOTS} 路）。`
          : '本机内存压力已恢复正常。';
        if (alerted) push('recovered', 'Autoloop 内存已恢复', body);
        st.active = 'normal'; st.sent = {};
      }
    } else {
      const last = Number(st.sent?.[monitor.level]);
      const silent = monitor.level === 'warn' && !cfg.warnAlerts;
      if (!silent && !(Number.isFinite(last) && at - last < cfg.alertDedupMinutes * 60000)) {
        const top = topThree(cfg.stateFile);
        if (monitor.level === 'warn') {
          push('warn', 'Autoloop 本机内存紧张', `本机内存紧张：swap 已用 ${gb(monitor.swapUsedGB)} GB，前三位占用：${top.length ? top.join('、') : '未知'}。建议先回收按需服务。`);
        } else {
          const lowered = status.enabled && status.limit < MAX_SLOTS;
          push('critical', 'Autoloop 本机内存严重不足', lowered
            ? `本机内存严重不足：swap 已用 ${gb(monitor.swapUsedGB)} GB，worker 并发已临时从 ${MAX_SLOTS} 降到 ${cfg.degradedLimit}，任务照常派发。请回收按需服务后观察。`
            : `本机内存严重不足：swap 已用 ${gb(monitor.swapUsedGB)} GB，worker 并发未调整，任务照常派发。请回收按需服务后观察。`);
        }
        st.sent = { ...(st.sent || {}), [monitor.level]: at };
      }
      st.active = monitor.level;
    }
    try { writeJsonAtomic(file, st); } catch { /* 去重状态写不进只会多发，不影响主流程 */ }
    return out;
  };
}
