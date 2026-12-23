// 控制台 / Hub 安全重启内核（API 与终端 CLI 共用）：操作互斥与幂等、空闲门禁、独立执行者交接、
// 监管适配（macOS launchd / Linux 用户 systemd）与新进程身份 + 健康验证。
// 不变式：执行者证明已脱离目标监管范围之前绝不 stop；配置未变的重启只用 kickstart -k / systemctl restart，
// 从不 bootout 目标服务；停止与拉起在同一个独立进程里完成，不依赖 HTTP 请求或模型会话存活。
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hubRequest } from './hub.mjs';

export const TARGETS = ['console', 'hub'];
const TERMINAL = new Set(['succeeded', 'failed']);
const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HANDOFF_TIMEOUT_MS = 30000;
const MAX_ATTEMPTS = 3;
const INTERRUPTED_LIMIT = 20;
const EXECUTOR_SCRIPT = fileURLToPath(new URL('../scripts/service-restart.mjs', import.meta.url));

export class RestartError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}

export const restartDir = root => path.join(root, 'service-restart');
// 执行者（launchd 一次性任务）stdout/stderr 日志位置：必须在系统盘，不能随运行目录上外置卷。
export const executorLogFile = (operationId, tmpdir = os.tmpdir()) => path.join(tmpdir, `autoloop-restart-${operationId}.log`);
const lockDir = root => path.join(restartDir(root), 'active');
const interruptionOverflowFile = root => path.join(lockDir(root), 'interruption-overflow.json');
const recordFile = (root, id) => path.join(restartDir(root), `${id}.json`);
const pointerFile = (root, requestId) => path.join(restartDir(root), `request-${createHash('sha256').update(requestId).digest('hex')}.json`);
const clip = value => String(value ?? '').replace(/\s+/g, ' ').slice(0, 240);

function summarizeInterrupted(items) {
  if (items.length <= INTERRUPTED_LIMIT) return items;
  return [...items.slice(0, INTERRUPTED_LIMIT - 1), `共 ${items.length} 项可能中断（仅列前 ${INTERRUPTED_LIMIT - 1} 项）`];
}

// 维护门：重启锁存在期间，控制台侧新派发（会话轮次、DAG、console-acp worker）一律拒绝。
export function isRestartActive(root) { return Boolean(root) && existsSync(lockDir(root)); }

async function writeJson(file, value) {
  const draft = `${file}.${randomUUID()}.tmp`;
  await writeFile(draft, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  await rename(draft, file);
}
async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export async function readRecord(root, operationId) {
  if (!OPERATION_ID.test(String(operationId))) throw new RestartError(400, '操作编号格式不对');
  return readJson(recordFile(root, operationId));
}
async function updateRecord(root, operationId, patch) {
  const next = { ...(await readRecord(root, operationId)), ...patch, updatedAt: new Date().toISOString() };
  await writeJson(recordFile(root, operationId), next);
  return next;
}
function alive(pid) {
  // shortcut: 只判 PID 存活，PID 复用会让遗留锁多等一次；需要时再比对进程启动时间。
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// 遗留锁识别：已终结、执行者已死、或交接超时无人认领的操作标记失败并释放，不永久锁死，也不触发第二次重启。
async function recoverStale(root, now = Date.now()) {
  const owner = await readJson(path.join(lockDir(root), 'owner.json'));
  if (!existsSync(lockDir(root))) return null;
  const record = owner && OPERATION_ID.test(owner.operationId) ? await readRecord(root, owner.operationId) : null;
  const claim = await readJson(path.join(lockDir(root), 'claim.json'));
  let reason = null;
  if (!record) {
    const since = owner?.createdAt || (await stat(lockDir(root)).catch(() => null))?.mtimeMs || now;
    reason = now - since > HANDOFF_TIMEOUT_MS ? 'interrupted before record' : null;
  }
  else if (TERMINAL.has(record.phase)) reason = 'terminal';
  else if (claim?.pid) reason = alive(claim.pid) ? null : '执行者意外退出，重启结果未确认';
  else if (now - Date.parse(record.createdAt) > HANDOFF_TIMEOUT_MS) {
    // 抢占认领位，防止迟到的执行者在标记失败后开始动作。
    try { await writeFile(path.join(lockDir(root), 'claim.json'), JSON.stringify({ expired: true }), { flag: 'wx' }); reason = '独立执行者未在时限内接管，服务未停止'; }
    catch (error) { if (error.code !== 'EEXIST') throw error; return 'busy'; }
  }
  if (!reason) return 'busy';
  if (record && !TERMINAL.has(record.phase)) await updateRecord(root, record.operationId, { phase: 'failed', reason });
  await rm(lockDir(root), { recursive: true, force: true });
  return null;
}

export function createRestartManager({ root, preflight, handoff }) {
  async function start({ target, requestId, force = false }) {
    if (!TARGETS.includes(target) || typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw new RestartError(400, '重启请求无效：目标只能是 console 或 hub');
    if (typeof preflight !== 'function' || typeof handoff !== 'function') throw new RestartError(503, '重启通道不可用');
    await mkdir(restartDir(root), { recursive: true, mode: 0o700 });
    const pointer = await readJson(pointerFile(root, requestId));
    if (pointer) {
      if (pointer.target !== target) throw new RestartError(409, '同一请求编号对应了另一个目标');
      const existing = await readRecord(root, pointer.operationId);
      if (existing?.phase === 'handoff') throw new RestartError(409, '上一次请求正在交接（handoff pending），请稍后查看结果', { operationId: existing.operationId });
      return existing;
    }
    if (await recoverStale(root) === 'busy' || await mkdir(lockDir(root), { mode: 0o700 }).then(() => false, error => {
      if (error.code === 'EEXIST') return true;
      throw error;
    })) {
      const owner = await readJson(path.join(lockDir(root), 'owner.json'));
      throw new RestartError(409, '另一项重启正在进行（restart busy）', { operationId: owner?.operationId });
    }
    const operationId = randomUUID();
    let handoffStarted = false;
    try {
      await writeJson(path.join(lockDir(root), 'owner.json'), { operationId, createdAt: Date.now() });
      // 先上维护门、后查空闲：检查与交接之间不会有控制台侧新派发；执行者停服前还会再查一次。
      // force（2026-12-07 主人授权）：跳过空闲门禁，把将被中断的会话/run 清单写进记录供审计与界面确认。
      const check = await preflight(target, { force });
      if (!check?.ok) return { operationId: null, target, phase: 'blocked', reason: clip(check?.reason || '无法确认安全状态'), blockers: (check?.items || []).slice(0, 5) };
      const interrupted = force ? [...new Set(check.interrupted)] : [];
      // 溢出条目只在维护锁内暂存，供执行者精确去重计数；释放锁时一并清理。
      if (interrupted.length > INTERRUPTED_LIMIT) await writeJson(interruptionOverflowFile(root), interrupted.slice(INTERRUPTED_LIMIT - 1));
      const record = { operationId, requestId, target, phase: 'handoff', createdAt: new Date().toISOString(), identity: check.identity,
        ...(force ? { force: true, interrupted: summarizeInterrupted(interrupted) } : {}) };
      await writeJson(recordFile(root, operationId), record);
      await writeJson(pointerFile(root, requestId), { operationId, target });
      handoffStarted = true;
      await handoff(record);
      return await readRecord(root, operationId);
    } finally {
      // 交接一旦开始，锁的所有权归执行者（或遗留锁识别）；交接前任何退出都立即释放。
      if (!handoffStarted) await rm(lockDir(root), { recursive: true, force: true });
    }
  }
  async function byRequest(requestId) {
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw new RestartError(400, '请求编号格式不对');
    const pointer = await readJson(pointerFile(root, requestId));
    if (!pointer) throw new RestartError(404, '没有这个重启请求');
    return status(pointer.operationId);
  }
  async function status(operationId) {
    await recoverStale(root);
    const record = await readRecord(root, operationId);
    if (!record) throw new RestartError(404, '没有这个重启操作');
    return record;
  }
  async function active() {
    await recoverStale(root);
    const owner = await readJson(path.join(lockDir(root), 'owner.json'));
    return owner?.operationId ? readRecord(root, owner.operationId) : null;
  }
  return { start, status, active, byRequest };
}

// 控制台单例工厂：网页 /api/admin/service-restart 与移动端 /api/mobile/service-restart 共用同一管理器与端口口径。
export function consoleRestartManager(config, req) {
  if (config.serviceRestart !== undefined) return config.serviceRestart;
  if (!config.root || !config.hubUrl) return null;
  const adapter = createSystemAdapter({ root: config.root, config, consolePort: req.socket.localPort, readSessions: () => config.schedulingSessions.list() });
  config.serviceRestart = adapter ? createRestartManager({ root: config.root, preflight: adapter.preflight, handoff: adapter.handoff }) : null;
  return config.serviceRestart;
}
// 浏览器/手机只看阶段与脱敏原因；目标身份与接管证据留在本机操作记录里。
export const publicRestartRecord = record => record && Object.fromEntries(['operationId', 'target', 'phase', 'stage', 'attempt', 'reason', 'detail', 'blocked', 'blockers', 'force', 'interrupted', 'createdAt', 'finishedAt'].filter(key => record[key] !== undefined).map(key => [key, key === 'reason' ? record.publicReason ?? record.reason : record[key]]));

// 执行者：在独立监管任务里跑完「认领 → 证明脱离 → 复查空闲 → 重启 → 验证 → 有界恢复」。
export async function runRestart({ root, operationId, deps }) {
  const record = await readRecord(root, operationId);
  if (!record || record.phase !== 'handoff') return record;
  try { await writeFile(path.join(lockDir(root), 'claim.json'), JSON.stringify({ pid: process.pid }), { flag: 'wx' }); }
  catch (error) { if (error.code === 'EEXIST' || error.code === 'ENOENT') return readRecord(root, operationId); throw error; }
  const finish = async (phase, patch) => {
    const done = await updateRecord(root, operationId, { phase, ...patch, finishedAt: new Date().toISOString() });
    await rm(lockDir(root), { recursive: true, force: true });
    return done;
  };
  try {
    const evidence = await deps.escapeEvidence(record);
    if (!evidence?.ok) return finish('failed', { stage: 'handoff', reason: clip(`执行者未能证明已脱离目标监管范围，服务未停止：${evidence?.reason || 'unknown'}`) });
    await updateRecord(root, operationId, { phase: 'accepted', executorPid: process.pid, evidence: clip(evidence.detail) });
    // 给发起请求留出返回「已受理」的时间：控制台重启时自己的 HTTP 响应也会被切断。
    await sleep(deps.graceMs ?? 1500);
    const check = await deps.preflight(record.target, { force: record.force === true });
    if (!check?.ok) return finish('failed', { stage: 'checking', blocked: true, reason: clip(`停止前复查未通过，服务未停止：${check?.reason}`) });
    const { pid, unit } = check.identity || {};
    if (pid !== record.identity?.pid || unit !== record.identity?.unit) return finish('failed', { stage: 'checking', reason: '目标进程或监管单元在交接期间发生变化，服务未停止' });
    if (record.force) {
      const initial = record.interrupted ?? [];
      const overflow = await readJson(interruptionOverflowFile(root));
      const beforeHandoff = overflow ? initial.slice(0, -1).concat(overflow) : initial;
      const items = [...new Set(beforeHandoff.concat(check.interrupted ?? []))];
      await updateRecord(root, operationId, { interrupted: summarizeInterrupted(items) });
    }
    let reason = '';
    let publicReason;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      publicReason = undefined;
      await updateRecord(root, operationId, { phase: 'restarting', attempt });
      try { await deps.restart(record.identity); }
      catch (error) { reason = clip(`重启命令失败：${error.message}`); continue; }
      await updateRecord(root, operationId, { phase: 'verifying', attempt });
      const result = await deps.verify(record.target, record.identity);
      if (result?.ok) return finish('succeeded', { attempt, newPid: result.pid, detail: clip(result.detail) });
      reason = result?.reason || '未确认新进程健康';
      publicReason = result?.publicReason;
    }
    const prefix = `已有界重试 ${MAX_ATTEMPTS} 次仍未恢复：`;
    return finish('failed', { stage: 'verifying', attempt: MAX_ATTEMPTS,
      reason: publicReason ? prefix + reason : clip(prefix + reason),
      ...(publicReason ? { publicReason: prefix + publicReason } : {}),
    });
  } catch (error) {
    return finish('failed', { stage: 'executor', reason: clip(error.message) });
  }
}

// —— 空闲判定（与 configuring-runtime/check-idle.mjs 同口径；那份随技能独立分发，不能 import 本模块）——
const busyRun = new Set(['claimed', 'queued']);
const terminalRun = new Set(['done', 'completed', 'succeeded', 'nothing', 'failed', 'error', 'cancelled', 'canceled', 'refusal', 'refused']);
const idleSession = new Set(['idle', 'error', 'closed']);
const busySession = new Set(['running', 'initializing', 'closing']);
export function judgeHub(state) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.runs)) return { idle: false, reason: 'Hub 状态读不到 run 列表', items: ['Hub 状态读不到（进程可能已挂死）'] };
  const busyRuns = state.runs.filter(run => busyRun.has(run?.state));
  if (busyRuns.length) return { idle: false, reason: `Hub 有 ${busyRuns.length} 个 run 正在执行或排队`,
    items: busyRuns.slice(0, 5).map(run => `Hub run #${run.id ?? '?'}（${run.state}）`) };
  const unknown = state.runs.filter(run => !terminalRun.has(run?.state));
  return unknown.length ? { idle: false, reason: `Hub 有 ${unknown.length} 个 run 状态未确认终结`, items: unknown.slice(0, 5).map(run => `Hub run #${run.id ?? '?'}（状态未确认）`) } : { idle: true };
}
export function judgeSessions(list) {
  if (!Array.isArray(list)) return { idle: false, reason: '本机会话列表读不到', items: ['本机会话列表读不到'] };
  const busy = []; let unknown = 0;
  for (const s of list) {
    if (!s || typeof s !== 'object') unknown++;
    else if (busySession.has(s.status) || (Array.isArray(s.pendingPermissions) && s.pendingPermissions.length) || s.queuedCount > 0) busy.push(s);
    else if (!idleSession.has(s.status)) unknown++;
  }
  if (busy.length) return { idle: false, reason: `本机有 ${busy.length} 个会话正在执行或有待处理消息`,
    items: busy.slice(0, 5).map(s => `会话「${String(s.prompt || s.project || s.id || '').slice(0, 30)}」（${s.status}）`) };
  return unknown ? { idle: false, reason: `本机有 ${unknown} 个会话状态未知`, items: [`${unknown} 个会话状态未知`] } : { idle: true };
}

// —— 系统适配 ——
const run = (exec, file, args, timeout = 10000) => new Promise((resolve, reject) => {
  exec(file, args, { timeout, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
    if (!error) return resolve(String(stdout));
    const detail = String(stderr ?? '').trim();
    reject(new Error(`${path.basename(file)} 退出异常${detail ? `：${detail.slice(0, 200)}` : ''}`));
  });
});
// lsof 在没有 UTF-8 区域设置时（launchd 一次性执行者就没有 LANG）会把非 ASCII 路径打成
// `\xe8\xb0\x83` 这类转义；不还原就会把同一个目录当成两个，重启被判「目录与原服务不符」
// （2026-12-12 控制台重启实况：服务已正常拉起，三次有界重试后整单记 failed）。
const decodeLsofPath = raw => {
  if (!raw || !raw.includes('\\x')) return raw;
  const bytes = raw.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(bytes, 'latin1').toString('utf8');
};
const loopbackPort = url => {
  const parsed = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) return null;
  return Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function ancestors(pid, parents) {
  const chain = new Set();
  for (let current = pid; current > 1 && !chain.has(current); current = parents.get(current)) chain.add(current);
  return [...chain];
}

export async function readHubForPreflight(config) {
  if (typeof config.hubSnapshot?.readSnapshot === 'function') {
    const view = await config.hubSnapshot.readSnapshot().catch(() => null);
    const state = view?.state ?? view;
    if (state && Array.isArray(state.runs)) return state;
  }
  // 独立执行进程无内存快照时直读全量状态，沿用 /v1/state 默认 90 秒超时（中台慢不等于挂死，8 秒会误判空闲服务）。
  return hubRequest(config, '/v1/state').catch(() => null);
}

export function createSystemAdapter({ root, config, consolePort, platform = process.platform, exec = execFile, uid = os.userInfo().uid, home = os.homedir(), tmpdir = os.tmpdir(), readSessions, fetchImpl = fetch, readSystemFile = readFileSafe, verifyTimeoutMs = 60000 }) {
  if (!['darwin', 'linux'].includes(platform)) return null;
  const kind = platform === 'darwin' ? 'launchd' : 'systemd';
  const ports = { console: Number(consolePort) || null, hub: loopbackPort(config.hubUrl) };

  async function listenerPid(port) {
    const out = await run(exec, 'lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']).catch(() => '');
    const pids = [...new Set(out.split(/\s+/).filter(Boolean).map(Number))];
    return pids.length === 1 && Number.isSafeInteger(pids[0]) ? pids[0] : pids.length ? -1 : null;
  }
  async function processCwd(pid) {
    if (platform === 'linux') return readlinkSafe(`/proc/${pid}/cwd`);
    const out = await run(exec, 'lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).catch(() => '');
    return decodeLsofPath(out.split('\n').find(line => line.startsWith('n'))?.slice(1) || '') || null;
  }
  async function processTable() {
    const out = await run(exec, 'ps', ['-A', '-o', 'pid=,ppid=']);
    return out.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number)).filter(([pid, ppid]) => pid > 0 && ppid >= 0);
  }
  async function unitOf(pid) {
    if (platform === 'linux') {
      const cgroup = readSystemFile(`/proc/${pid}/cgroup`)?.split('\n').find(line => line.startsWith('0::'))?.slice(3) || '';
      const unit = cgroup.match(/\/user@\d+\.service\/(?:[^/]+\/)*([\w@.-]+\.service)$/)?.[1];
      return unit ? { unit, cgroup } : null;
    }
    const dir = path.join(home, 'Library', 'LaunchAgents');
    const labels = existsSync(dir) ? readdirSync(dir).filter(name => /^[\w.-]+\.plist$/.test(name)).map(name => name.slice(0, -6)) : [];
    const jobs = [];
    for (const label of labels) {
      // 只解析 pid 行；launchctl print 含环境值，整段输出绝不写入记录或日志。
      const out = await run(exec, 'launchctl', ['print', `gui/${uid}/${label}`]).catch(() => '');
      const jobPid = Number(out.match(/^\s*pid = (\d+)$/m)?.[1]);
      if (jobPid > 1) jobs.push({ unit: label, jobPid });
    }
    const table = await processTable();
    const chain = ancestors(pid, new Map(table));
    const matches = jobs.filter(job => chain.includes(job.jobPid));
    return matches.length === 1 ? { ...matches[0], table, chain } : null;
  }
  function unitPids(found) {
    if (platform === 'linux') return (readSystemFile(path.join('/sys/fs/cgroup', found.cgroup, 'cgroup.procs')) || '').split(/\s+/).filter(Boolean).map(Number);
    const tree = new Set([found.jobPid]);
    for (let grew = true; grew;) { grew = false; for (const [pid, ppid] of found.table) if (tree.has(ppid) && !tree.has(pid)) { tree.add(pid); grew = true; } }
    return [...tree];
  }

  async function hubExtraPids(found, pid) {
    let members = unitPids(found);
    if (!members.includes(pid)) return null;
    if (members.length === 1) return [];
    let { jobPid, chain } = found;
    if (platform === 'linux') {
      const mainPid = await run(exec, 'systemctl', ['--user', 'show', '--property=MainPID', '--value', '--', found.unit]).catch(() => '');
      jobPid = Number(mainPid.trim());
      chain = ancestors(pid, new Map(await processTable()));
      // MainPID 查询期间可能出现新的 worker，按最新的 cgroup 成员判定中断范围。
      members = unitPids(found);
      if (!members.includes(pid)) return null;
    }
    const jobIndex = chain.indexOf(jobPid);
    const wrapperChain = jobIndex < 0 ? [pid] : chain.slice(0, jobIndex + 1);
    // 只有整条父子链都属于监管单元，才把包装进程排除出中断清单。
    const unitMembers = new Set(members);
    const wrappers = new Set(wrapperChain.every(member => unitMembers.has(member)) ? wrapperChain : [pid]);
    return members.filter(member => !wrappers.has(member));
  }

  async function identify(target, { force = false } = {}) {
    const port = ports[target];
    if (!port) return { ok: false, reason: target === 'hub' ? 'Hub 不是本机地址，不能从这里重启' : '未配置控制台端口' };
    const pid = await listenerPid(port);
    if (pid === -1) return { ok: false, reason: '端口上有多个监听进程，无法确定重启对象' };
    if (!pid) return { ok: false, reason: '目标没有在监听；若是监管任务被卸载，请按运行时 runbook 重新登记，不在这里猜测' };
    const found = await unitOf(pid);
    if (!found) return { ok: false, reason: `未找到唯一的${kind === 'launchd' ? '用户 LaunchAgent' : '用户 systemd 服务'}监管该进程（自定义或未支持的监管）` };
    let interrupted = [];
    if (target === 'hub') {
      const extraPids = await hubExtraPids(found, pid);
      if (!extraPids) return { ok: false, reason: '无法确认 Hub 监听进程属于该监管单元，已阻止' };
      interrupted = extraPids.map(pid => `Hub 监管单元进程 PID ${pid}`);
      if (!force && interrupted.length) return { ok: false, reason: 'Hub 监管单元内还有其他进程（可能是在途 worker），无法确认不受影响，已阻止', items: interrupted };
    }
    return { ok: true, identity: { target, kind, pid, unit: found.unit, cwd: await processCwd(pid) }, ...(force ? { interrupted } : {}) };
  }
  async function sessionsIdle() {
    if (readSessions) {
      // 真实会话管理器的 list() 是同步的；同步值、Promise 与同步抛错都要接住，读不到按未知处理。
      let list = null;
      try { list = await readSessions(); } catch { list = null; }
      return judgeSessions(list);
    }
    if (!ports.console || !(await listenerPid(ports.console))) return { idle: true, reason: '控制台未运行，无本机会话' };
    const response = await fetchImpl(`http://127.0.0.1:${ports.console}/api/scheduling-sessions`, { signal: AbortSignal.timeout(10000) }).catch(() => null);
    return judgeSessions(response?.ok ? await response.json().catch(() => null) : null);
  }
  async function preflight(target, { force = false } = {}) {
    const found = await identify(target, { force });
    if (!found.ok) return found;
    const hub = judgeHub(await readHubForPreflight(config));
    const sessions = await sessionsIdle();
    const blockers = [hub, sessions].filter(item => !item.idle);
    // force：空闲门禁整体跳过（含 Hub 挂死读不到状态），把将被中断的清单交回记录与界面。
    if (force) return { ...found, interrupted: [...blockers.flatMap(item => item.items || [item.reason]), ...found.interrupted] };
    if (!blockers.length) return found;
    const blocker = blockers[0];
    return { ok: false, reason: blocker.reason, items: blocker.items || [] };
  }
  const label = record => `com.agent-autoloop.restart.${record.operationId.slice(0, 8)}`;
  // 交接暂存必须避开运行目录：运行目录可能位于 noowners 外置卷，launchd 拒绝从这种卷 bootstrap（error 5），
  // stdout 指向这种卷也会让执行者以 EX_CONFIG(78) 秒退且不生成日志（2026-12-07/08 三次同因失败实证）。
  // plist 一律暂存 ~/Library/LaunchAgents，执行者日志一律落系统临时目录；两处都可由参数注入供测试隔离。
  const executorPlist = record => path.join(home, 'Library', 'LaunchAgents', `${label(record)}.plist`);
  async function handoff(record, { waitMs = 20000 } = {}) {
    const env = { AGENT_AUTOLOOP_HOME: root, AUTOLOOP_CONSOLE_PORT: String(ports.console || '') };
    const argv = [process.execPath, EXECUTOR_SCRIPT, 'execute', '--operation', record.operationId];
    // 执行者没启动或没认领时的统一收口：立刻落真实原因并释放锁，不留「交接中」假象等遗留锁超时（2026-12-07/08 三次失败实证）。
    const failHandoff = async reason => {
      await updateRecord(root, record.operationId, { phase: 'failed', stage: 'handoff', reason: clip(reason), finishedAt: new Date().toISOString() });
      await rm(lockDir(root), { recursive: true, force: true });
    };
    if (kind === 'launchd') {
      const xml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const log = executorLogFile(record.operationId, tmpdir);
      const plist = executorPlist(record);
      await mkdir(path.dirname(plist), { recursive: true });
      await writeFile(plist, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${xml(label(record))}</string><key>ProgramArguments</key><array>${argv.map(item => `<string>${xml(item)}</string>`).join('')}</array><key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('')}</dict><key>RunAtLoad</key><true/><key>KeepAlive</key><false/><key>AbandonProcessGroup</key><true/><key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string></dict></plist>\n`, { mode: 0o600 });
      await run(exec, 'launchctl', ['bootstrap', `gui/${uid}`, plist]).catch(async error => { await failHandoff(`独立执行者启动失败，服务未停止：${error.message}`); throw error; });
    } else {
      await run(exec, 'systemd-run', ['--user', '--collect', `--unit=agent-autoloop-restart-${record.operationId.slice(0, 8)}`, ...Object.entries(env).map(([k, v]) => `--setenv=${k}=${v}`), ...argv]).catch(async error => { await failHandoff(`独立执行者启动失败，服务未停止：${error.message}`); throw error; });
    }
    // 只有执行者认领并写回阶段后才算受理；超时按遗留锁同口径抢占认领位后立刻落失败（迟到的执行者会因记录已终结直接退出），不重试第二个执行者。
    for (const deadline = Date.now() + waitMs; Date.now() < deadline; await sleep(250)) {
      const current = await readRecord(root, record.operationId);
      if (current && current.phase !== 'handoff') return current;
    }
    try { await writeFile(path.join(lockDir(root), 'claim.json'), JSON.stringify({ expired: true }), { flag: 'wx' }); }
    catch (error) {
      // EEXIST：执行者刚好认领或已被遗留锁处理，以盘上记录为准；ENOENT：锁已不在，操作已有归宿。
      if (error.code === 'EEXIST' || error.code === 'ENOENT') return readRecord(root, record.operationId);
      throw error;
    }
    const diag = kind === 'launchd'
      ? await run(exec, 'launchctl', ['print', `gui/${uid}/${label(record)}`], 5000).then(out => {
        const lines = out.split('\n').map(line => line.trim()).filter(line => /^(?:state = [a-z ]+|pid = \d+|last exit code = -?\d+)$/.test(line));
        return `（执行者任务：${lines.join('；') || '无状态或退出码'}）`;
      }, () => '（执行者任务查询失败）')
      : '';
    await failHandoff(`独立执行者未在时限内接管，服务未停止${diag}`);
    throw new RestartError(504, '独立执行者未在时限内确认接管');
  }
  async function escapeEvidence(record) {
    const mine = await unitOf(process.pid);
    if (mine?.unit === record.identity.unit) return { ok: false, reason: '执行者仍在目标监管单元内' };
    if (kind === 'launchd') {
      const ok = process.ppid === 1 && process.env.XPC_SERVICE_NAME === label(record);
      return ok ? { ok, detail: `launchd job ${label(record)}` } : { ok: false, reason: '执行者不是独立 launchd 任务' };
    }
    return mine ? { ok: true, detail: `systemd unit ${mine.unit}` } : { ok: false, reason: '执行者不在独立的用户 systemd 单元' };
  }
  async function restart(identity) {
    if (identity.kind === 'launchd') await run(exec, 'launchctl', ['kickstart', '-k', `gui/${uid}/${identity.unit}`], 30000);
    else await run(exec, 'systemctl', ['--user', 'restart', identity.unit], 60000);
  }
  async function healthy(target) {
    if (target === 'hub') {
      const base = String(config.hubUrl || '').replace(/\/$/, '');
      const response = await fetchImpl(`${base}/healthz`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
      return Boolean(response?.ok);
    }
    const response = await fetchImpl(`http://127.0.0.1:${ports.console}/api/session-limit`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    return Boolean(response?.ok);
  }
  async function verify(target, old) {
    // 重启后的一两秒里，launchd 的 pid 登记与 lsof 的 cwd 可能还读不到：这只是「还没就绪」，
    // 不是「新进程不是同一个服务」。取不到就继续等到截止再判，不能当场判死——2026-12-10 事故：
    // verify 立即返回「不符」，外部重试据此把控制台反复重启约 3 小时；3 秒后手工核对完全一致。
    let mismatch = null;
    for (const deadline = Date.now() + verifyTimeoutMs; Date.now() < deadline; await sleep(1000)) {
      const pid = await listenerPid(ports[target]);
      if (!pid || pid === -1 || pid === old.pid) continue;
      const found = await unitOf(pid);
      const cwd = await processCwd(pid);
      if (found?.unit !== old.unit || cwd !== old.cwd) {
        mismatch = `新监听进程的监管单元或目录与原服务不符（期望：单元 ${old.unit}，目录 ${old.cwd ?? '未取到'}，旧 PID ${old.pid}；实际：单元 ${found?.unit ?? '未登记'}，目录 ${cwd ?? '未取到'}，新 PID ${pid}）`;
        continue;
      }
      mismatch = null;
      if (!(await healthy(target))) continue;
      // 控制台按约定报告 Hub 连接；Hub 直接验证自身后再看控制台能否重连（不经已知不可达的代理判定 Hub）。
      const other = target === 'console' ? await healthy('hub') : await fetchImpl(`http://127.0.0.1:${ports.console}/api/state`, { signal: AbortSignal.timeout(5000) }).then(r => r.ok, () => false);
      return { ok: true, pid, detail: target === 'console' ? `Hub 连接${other ? '正常' : '暂不可用'}` : `控制台重连${other ? '正常' : '暂未确认'}` };
    }
    if (mismatch) return { ok: false, reason: `超时：${mismatch}`, publicReason: '超时：新监听进程的监管单元或目录与原服务不符' };
    return { ok: false, reason: '超时：未确认目标新进程与健康状态' };
  }
  async function cleanup(record) {
    if (kind !== 'launchd') return;
    await rm(executorPlist(record), { force: true });
    // 旧版把执行者 plist 暂存在运行目录，一并清掉，避免升级前的遗留文件永远残留。
    await rm(path.join(restartDir(root), `${label(record)}.plist`), { force: true });
    // 最后一步：卸载执行者自己的一次性任务（只会结束本执行者，结果已落盘）。
    await run(exec, 'launchctl', ['bootout', `gui/${uid}/${label(record)}`]).catch(() => {});
  }
  return { identify, preflight, handoff, escapeEvidence, restart, verify, cleanup };
}

function readFileSafe(file) { try { return readFileSync(file, 'utf8'); } catch { return null; } }
function readlinkSafe(file) { try { return realpathSync(file); } catch { return null; } }
