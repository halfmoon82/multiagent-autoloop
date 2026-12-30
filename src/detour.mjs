// 频限绕行登记与回归：模型被频限拦下时记录被拦 Agent/模型、证据与替代派发，
// 按冷却节奏最小核实恢复，核实通过后把规则原子回归原派发。
// 只拥有 detours.json 状态机、rules.json 的原子替换与状态锁；探测命令本身由登记时给出。
import { closeSync, existsSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { coordAgentId, sourceAgentId, defaultModelOf } from './session-execution.mjs';
import { probeCommand as recoveryProbeCommand } from '../scripts/detour-probe.mjs';
import { classifyKind, loadPolicy, resolveFallback } from './detour-policy.mjs';

export class DetourError extends Error {}

const text = (value, label) => {
  const result = String(value ?? '').trim();
  if (!result) throw new DetourError(`请填写${label}`);
  return result;
};

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const lockToken = () => `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const lockFile = (config) => path.join(config.root, '.console-state.lock');

function tryAcquire(config, token) {
  const fd = openSync(lockFile(config), 'wx');
  writeFileSync(fd, token);
  closeSync(fd);
}

function releaseIfOurs(config, token) {
  try {
    if (existsSync(lockFile(config)) && readFileSync(lockFile(config), 'utf8') === token) unlinkSync(lockFile(config));
  } catch { /* 锁已被回收方处理 */ }
}

// 锁 token 形如 `<pid>-<ts>-<rand>`：解析出持锁进程号并判断它是否还活着。
// 认不出的格式、本进程自己、或 EPERM（进程在但不属于本用户）一律按“仍占用”处理，宁可等也不抢别人的锁。
export function lockHolderAlive(token) {
  const pid = Number(/^(\d+)-/.exec(String(token ?? '').trim())?.[1]);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code !== 'ESRCH'; }
}

// 持锁进程已不在时立刻回收（进程被强杀 / 机器重启后残留的锁，否则要白等满 staleMs 才放行）。
export function staleOrGone(config, staleMs) {
  const file = lockFile(config);
  try {
    if (Date.now() - statSync(file).mtimeMs > staleMs) { unlinkSync(file); return true; }
  } catch { /* 锁文件恰好消失，下一轮 openSync(wx) 直接成功 */ }
  let token;
  try { token = readFileSync(file, 'utf8'); } catch { return false; }
  if (lockHolderAlive(token)) return false;
  // 只回收刚才读到的那一把：读完之后别人可能已经换上自己的新锁，内容变了就不动。
  try {
    if (readFileSync(file, 'utf8') === token) { unlinkSync(file); return true; }
  } catch { /* 已被其他等待者回收 */ }
  return true;
}

/** 同步状态锁：给 detour 的同步操作用（CLI 进程内自旋等待可接受）。 */
export function withStateLock(config, fn, { timeoutMs = 5000, staleMs = 60000 } = {}) {
  const token = lockToken();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { tryAcquire(config, token); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() > deadline) throw new DetourError('状态被其他操作占用，请稍后重试');
      if (!staleOrGone(config, staleMs)) sleepSync(100);
    }
  }
  try { return fn(); } finally { releaseIfOurs(config, token); }
}

/** 异步状态锁：给控制台 server 内的 async 操作用（setTimeout 重试，不阻塞事件循环）。 */
export async function withStateLockAsync(config, fn, { timeoutMs = 15000, staleMs = 60000 } = {}) {
  const token = lockToken();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { tryAcquire(config, token); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() > deadline) throw new DetourError('状态被其他操作占用，请稍后重试');
      if (!staleOrGone(config, staleMs)) await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  try { return await fn(); } finally { releaseIfOurs(config, token); }
}

export function detoursFile(config) { return path.join(config.root, 'detours.json'); }

/** 控制台展示用的公开形态：保留展示字段，剥掉探测命令等运行时细节。
 *  手改坏的单条记录返回 null，由调用方过滤——一条坏了不拖垮整个列表。 */
export function publicDetour(detour) {
  if (!detour || typeof detour !== 'object' || !Array.isArray(detour.rules)) return null;
  return {
    id: String(detour.id ?? ''), status: String(detour.status ?? ''),
    ...(detour.origin ? { origin: String(detour.origin) } : {}),
    blockedAt: String(detour.blockedAt ?? ''), ...(detour.revertedAt ? { revertedAt: detour.revertedAt } : {}),
    blockedAgent: String(detour.blockedAgent ?? ''), ...(detour.blockedModel ? { blockedModel: detour.blockedModel } : {}),
    evidence: String(detour.evidence ?? ''), fallbackAgent: String(detour.fallbackAgent ?? ''),
    rules: detour.rules.map((rule) => ({ name: String(rule?.name ?? ''), originalTo: String(rule?.originalTo ?? '') })),
    ...(detour.lastProbeAt ? { lastProbeAt: detour.lastProbeAt } : {}),
    ...(detour.lastProbeOk !== null && detour.lastProbeOk !== undefined ? { lastProbeOk: detour.lastProbeOk } : {}),
    // 给总览展示核实方式与进度：无探测命令时只能人工回归，不能显示成等待自动探测。
    verification: Array.isArray(detour.probe?.command) && detour.probe.command.length ? 'automatic' : 'manual',
    ...(Number.isFinite(Number(detour.probe?.cooldownMinutes)) ? { cooldownMinutes: Number(detour.probe.cooldownMinutes) } : {}),
    probeCount: Array.isArray(detour.history) ? detour.history.filter(h => h.event === 'probe-fail' || h.event === 'probe-ok').length : 0,
    ...(detour.nextProbeAt ? { nextProbeAt: detour.nextProbeAt } : {}),
  };
}

/** 只读：损坏即抛错，不在只读路径上改名留档。 */
export function readDetours(config) {
  const file = detoursFile(config);
  if (!existsSync(file)) return [];
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { throw new DetourError(`detours.json 损坏：${error.message}（跑一次 record/verify 会自动留档隔离）`); }
  if (!Array.isArray(raw.detours)) throw new DetourError('detours.json 缺少 detours 数组（跑一次 record/verify 会自动留档隔离）');
  return raw.detours;
}

/** 把损坏的 detours.json 改名留档并视为空；只能在持锁写路径上调用。 */
export function quarantineCorruptDetours(config) {
  const file = detoursFile(config);
  if (!existsSync(file)) return false;
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch { raw = null; }
  if (raw && Array.isArray(raw.detours)) return false;
  renameSync(file, path.join(config.root, `detours.json.corrupt-${Date.now()}`));
  return true;
}

/** 持锁写路径专用：调用方已持有状态锁（如平台分档保存在同一把锁内改写 rules.json），
 *  用 updater 原地改写绕行登记；本函数不取锁、不碰 rules.json。 */
export function updateDetoursUnlocked(config, updater) {
  const detours = readDetours(config);
  const next = updater(detours) || detours;
  writeDetours(config, next);
  return next;
}

let detourPersister = null; // 测试注入：写 detours.json 的实现，用于验证回滚路径
export function setDetourPersisterForTest(fn) { detourPersister = fn; }

function writeDetours(config, detours) {
  if (detourPersister) return detourPersister(config, detours);
  const file = detoursFile(config);
  const draft = path.join(config.root, `.detours-${process.pid}-${Date.now()}.json`);
  try {
    writeFileSync(draft, JSON.stringify({ detours }, null, 2) + '\n', { mode: 0o600 });
    renameSync(draft, file);
  } finally { try { unlinkSync(draft); } catch {} }
}

const timestamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');

function writeRules(config, raw, { backup, backupName } = {}) {
  const directory = path.dirname(config.rulesFile);
  const safeName = String(backupName || '').replace(/[^\w.-]/g, '_');
  if (backupName && backup) writeFileSync(path.join(directory, safeName), JSON.stringify(backup, null, 2) + '\n', { mode: 0o600 });
  const draft = path.join(directory, `.rules-${process.pid}-${Date.now()}.json`);
  try {
    writeFileSync(draft, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
    renameSync(draft, config.rulesFile);
  } finally { try { unlinkSync(draft); } catch {} }
}

function readRules(config) {
  try { return JSON.parse(readFileSync(config.rulesFile, 'utf8')); }
  catch (error) { throw new DetourError(`读不到 ${config.rulesFile}：${error.message}`); }
}

/** 用登记时留的备份把 rules.json 回滚到写 detours 之前。 */
function rollbackRules(config, backupName) {
  renameSync(path.join(path.dirname(config.rulesFile), backupName), config.rulesFile);
}

function findAnyDetour(config, id) {
  const detour = readDetours(config).find((item) => item.id === id);
  if (!detour) throw new DetourError(`没有这个绕行记录：${id}`);
  return detour;
}

/** 去重辅助：找同一被拦 Agent（可再按模型收窄）的进行中绕行，已回归的不再算占用。 */
export function findActiveDetour(config, { blockedAgent, blockedModel } = {}) {
  const agent = String(blockedAgent ?? '').trim();
  if (!agent) return null;
  const model = String(blockedModel ?? '').trim();
  return readDetours(config).find((item) => item.status === 'detoured'
    && item.blockedAgent === agent
    && (!model || item.blockedModel === model)) ?? null;
}

/** 登记一次频限绕行：把指定规则切到替代 Agent，留原始派发的快照。 */
// 平台口径：去掉受控前缀与分档后缀（含自愈别名 -tier-<档>-<后缀>），只留平台 id。
const platformOf = id => {
  const source = sourceAgentId(String(id ?? '').trim());
  const match = /^(.+?)-tier-/.exec(source);
  return match ? match[1] : source;
};

export function recordDetour(config, input, now = new Date()) {
  return withStateLock(config, () => {
    quarantineCorruptDetours(config);
    const id = text(input.id, '绕行标识');
    if (!/^[\w.-]+$/.test(id)) throw new DetourError('绕行标识只能是字母、数字、下划线、点和短横');
    if (id.includes('..')) throw new DetourError('绕行标识不能包含连续点');
    const blockedAgent = text(input.blockedAgent, '被拦 Agent');
    const blockedModel = String(input.blockedModel ?? '').trim();
    const evidence = text(input.evidence, '频限证据');
    let fallbackAgent = text(input.fallbackAgent, '替代 Agent');
    const ruleNames = Array.isArray(input.ruleNames) ? input.ruleNames.map((name) => text(name, '规则名称')) : [];
    if (!ruleNames.length) throw new DetourError('请给出至少一条受影响的规则');
    if (blockedAgent === fallbackAgent) throw new DetourError('被拦 Agent 和替代 Agent 不能相同');
    const cooldownMinutes = Number(input.probe?.cooldownMinutes ?? 30);
    if (!Number.isFinite(cooldownMinutes) || cooldownMinutes < 1) throw new DetourError('核实冷却要至少是 1 分钟');
    let probeCommand = Array.isArray(input.probe?.command) && input.probe.command.length ? input.probe.command.map(String) : null;

    const detours = readDetours(config);
    if (detours.some((item) => item.id === id)) throw new DetourError(`已有同名绕行记录：${id}（id 是一次性标识，请换一个新的）`);

    const raw = readRules(config);
    const backup = JSON.parse(JSON.stringify(raw));
    const controlledAgent = agent => (agent?.use === 'console-acp' && agent.command?.[0] === 'console-session')
      || (agent?.use === 'hub-acp' && agent.command?.[0] === 'hub-session');
    if (['console-session', 'hub-session'].includes(probeCommand?.[0])) {
      const bridge = raw.agents[blockedAgent];
      const source = raw.agents[bridge?.command?.[1]];
      if (!source || !controlledAgent(bridge)) throw new DetourError('被拦调度平台缺少恢复探针接线');
      probeCommand = recoveryProbeCommand({ ...source, model: bridge.model || defaultModelOf(source),
        ...(!source.program && !source.command && ['codex', 'claude'].includes(source.use) ? { program: source.use } : {}) });
      if (!probeCommand) throw new DetourError('被拦调度平台不支持恢复探针');
    }
    const requested = raw.rules.filter(rule => ruleNames.includes(rule.name));
    if (requested.length === ruleNames.length && requested.every(rule => raw.agents[rule.to]?.access === 'read'
      && rule.when?.types?.length === 1 && /^dag\.[^.]+\.review(?:\.(?:standard|heavy))?$/.test(rule.when.types[0]))) {
      const source = sourceAgentId(fallbackAgent);
      fallbackAgent = raw.agents[source]?.access === 'read' ? source : coordAgentId(source);
      if (raw.agents[source]?.access !== 'read' && !controlledAgent(raw.agents[fallbackAgent])) throw new DetourError('替代审阅平台缺少受控 ACP 接线');
    }
    const controlled = raw.rules.filter(rule => ruleNames.includes(rule.name)
      && controlledAgent(raw.agents[rule.to]));
    let readOnlyReview = false;
    if (controlled.length) {
      if (controlled.length !== ruleNames.length) throw new DetourError('受控调度与其他业务规则须分别登记绕行');
      const source = sourceAgentId(fallbackAgent);
      readOnlyReview = raw.agents[source]?.access === 'read' && controlled.every(rule =>
        rule.when?.types?.length === 1 && /^dag\.[^.]+\.review(?:\.(?:standard|heavy))?$/.test(rule.when.types[0]));
      fallbackAgent = readOnlyReview ? source : coordAgentId(fallbackAgent);
      const fallback = raw.agents[fallbackAgent];
      if (!readOnlyReview && !controlledAgent(fallback)) throw new DetourError('替代调度平台缺少受控 ACP 接线');
      if (blockedAgent === fallbackAgent) throw new DetourError('被拦 Agent 和替代 Agent 不能相同');
    }
    // 政策闸（2026-12-14）：替代平台必须等于后台工作分配里的备用平台。
    // 事故背景：12-13 WorkBuddy 429 后，自愈 worker 手工把开发档登记到 Claude，绕过 dev 备用平台 codex-full，跑了一天按量付费。
    // 确需破例时必须显式 overridePolicy + by（登记人）+ reason（理由），破例记录随绕行落盘，便于事后追责。
    let override = null;
    if (!readOnlyReview && !input.overridePolicy) {
      const kinds = new Set();
      for (const name of ruleNames) { const kind = classifyKind(name); if (kind) kinds.add(kind); }
      if (kinds.size === 1) {
        const kind = [...kinds][0];
        const cwd = raw.rules.find(rule => rule.name === ruleNames[0])?.cwd;
        let expected = null;
        try { expected = resolveFallback(kind, blockedAgent, { policy: loadPolicy(config), cwd }); } catch { expected = null; }
        // 比较按「平台」口径：受控分支可能生成 coord-acp-<平台> / coord-acp-<平台>-tier-<档>，
        // 政策解析则可能给裸平台或带档位；它们只要落到同一个平台就合规（档位由保存时的重放补齐）。
        // 事故（12-13）是 claude 与 codex-full 两个不同平台，必须继续拦住。
        if (expected && platformOf(fallbackAgent) !== platformOf(expected)) {
          throw new DetourError(`替代平台与政策不符：${kind} 的备用平台是 ${expected}，本次请求 ${fallbackAgent}。确需破例请加 --override-policy --by <登记人> --reason <理由>`);
        }
      }
    } else if (!readOnlyReview && input.overridePolicy) {
      override = { by: text(input.by, '破例登记人'), reason: text(input.reason, '破例理由') };
    }
    const snapshots = [];
    for (const name of ruleNames) {
      const rule = raw.rules.find((item) => item.name === name);
      if (!rule) throw new DetourError(`没有这条规则：${name}`);
      if (rule.to !== blockedAgent) throw new DetourError(`规则「${name}」当前在 ${rule.to}，不在被拦 Agent ${blockedAgent} 上，不记入本次绕行`);
      snapshots.push({ name, originalTo: rule.to });
      rule.to = fallbackAgent;
    }
    const record = {
      id, status: 'detoured', blockedAt: now.toISOString(),
      ...(input.origin ? { origin: String(input.origin) } : {}),
      ...(override ? { overrideBy: override.by, overrideReason: override.reason, origin: 'manual-override' } : {}),
      blockedAgent, ...(blockedModel ? { blockedModel } : {}), evidence,
      fallbackAgent, rules: snapshots,
      probe: { ...(probeCommand ? { command: probeCommand } : {}), cooldownMinutes },
      lastProbeAt: null, lastProbeOk: null, history: [{ at: now.toISOString(), event: 'detoured', note: evidence }],
    };
    const backupName = `rules.json.bak-detour-${id}`;
    writeRules(config, raw, { backup, backupName });
    try { writeDetours(config, [...detours, record]); }
    catch (error) {
      // 登记写失败时把 rules.json 回滚到绕行前，不留「切走但无记录」的状态。
      rollbackRules(config, backupName);
      throw new DetourError(`登记写入失败，rules.json 已回滚：${error.message}`);
    }
    return record;
  });
}

// 额度提示里常直接写明何时恢复（"Resets in 62h+"、"resets at 2026-12-20T04:00:00Z"）。
// 拿到这个时间就按它安排下一次核实，别在明确的停机窗口里按固定冷却白探——今天实测一天探测 94 次。
// 绝对时间：resets at / reset time / available at / 恢复时间 / 重置于，后接 ISO 或 "YYYY-MM-DD HH:MM"。
const RESET_ABS_RE = /(?:resets?|reset\s*time|available(?:\s+again)?|可用时间|可用|恢复时间|恢复|重置时间|重置)\s*(?:at|on|于|时间)?\s*[:：]?\s*(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/i;
// 相对时间（英文）：resets in 62h+、try again in 5m、retry after 3600 / 30s。
const RESET_REL_EN_RE = /(?:resets?\s+in|try\s+again\s+in|retry(?:\s+after|\s+in)?)\s*[:：]?\s*(?:(\d+)\s*(?:days?|d|天))?\s*(?:(\d+)\s*(?:hours?|hrs?|h|小时))?\s*(?:(\d+)\s*(?:minutes?|mins?|m|分钟))?\s*(?:(\d+)\s*(?:seconds?|secs?|s|秒))?/i;
// 「retry after 3600」这类裸数字按秒（HTTP Retry-After 惯例）。
const RETRY_BARE_RE = /retry\s+after\s*[:：]?\s*(\d{1,6})(?!\s*(?:ms|h|m|s|天|小时|分钟|秒))/i;
// 相对时间（中文）：「2 小时 30 分钟后恢复」「59 分钟后重试」。
const RESET_REL_CN_RE = /(?:(\d+)\s*天)?\s*(?:(\d+)\s*小时)?\s*(?:(\d+)\s*分钟)?\s*(?:后|之后)\s*(?:恢复|重试|再试|解封)/;
const PROBE_AFTER_RESET_MS = 2 * 60 * 1000;

/** 从探测输出里读出额度恢复时间；读不到返回 null（调用方退回正常冷却）。 */
export function parseQuotaReset(output, now = new Date()) {
  const source = String(output ?? '');
  const abs = RESET_ABS_RE.exec(source);
  if (abs) {
    // "2026-12-20 04:00" 这类本地时间按本机时区解析，带 Z/偏移的按原样解析。
    const ms = Date.parse(abs[1].replace(' ', 'T'));
    if (Number.isFinite(ms)) return new Date(ms);
  }
  const relative = (days, hours, mins, secs) => {
    const ms = ((Number(days) || 0) * 86400 + (Number(hours) || 0) * 3600 + (Number(mins) || 0) * 60 + (Number(secs) || 0)) * 1000;
    return ms > 0 ? new Date(now.getTime() + ms) : null;
  };
  const en = RESET_REL_EN_RE.exec(source);
  if (en && (en[1] || en[2] || en[3] || en[4])) return relative(en[1], en[2], en[3], en[4]);
  const cn = RESET_REL_CN_RE.exec(source);
  if (cn && (cn[1] || cn[2] || cn[3])) return relative(cn[1], cn[2], cn[3], 0);
  const bare = RETRY_BARE_RE.exec(source);
  if (bare) return relative(0, 0, 0, bare[1]);
  return null;
}

/** 到期的绕行记录：有明确恢复时间就等到那一刻之后，否则按冷却节奏。 */
export function dueForProbe(config, now = new Date()) {
  return readDetours(config).filter((detour) => {
    if (detour.status !== 'detoured') return false;
    const nextProbeMs = Date.parse(detour.nextProbeAt ?? '');
    if (Number.isFinite(nextProbeMs)) return now.getTime() >= nextProbeMs;
    const cooldownMinutes = Number(detour.probe?.cooldownMinutes) || 30;
    if (!detour.lastProbeAt) return true;
    return now.getTime() - new Date(detour.lastProbeAt).getTime() >= cooldownMinutes * 60000;
  });
}

function applyRevert(config, detour, now, cause) {
  const raw = readRules(config);
  const backup = JSON.parse(JSON.stringify(raw));
  const reverted = [];
  const skipped = [];
  for (const snapshot of detour.rules) {
    const rule = raw.rules.find((item) => item.name === snapshot.name);
    if (!rule) { skipped.push({ name: snapshot.name, currentTo: null, reason: 'missing' }); continue; }
    if (rule.to === snapshot.originalTo) { skipped.push({ name: snapshot.name, currentTo: rule.to, reason: 'already-original' }); continue; }
    if (rule.to !== detour.fallbackAgent) { skipped.push({ name: snapshot.name, currentTo: rule.to, reason: 'left-fallback' }); continue; }
    rule.to = snapshot.originalTo;
    reverted.push(snapshot.name);
  }
  const backupName = `rules.json.bak-revert-${detour.id}-${timestamp()}`;
  writeRules(config, raw, { backup, backupName });
  detour.status = 'reverted';
  detour.revertedAt = now.toISOString();
  detour.history.push({ at: now.toISOString(), event: 'reverted', note: `${cause}；回归 ${reverted.length} 条${skipped.length ? `，跳过 ${skipped.length} 条` : ''}` });
  try { writeDetours(config, readDetours(config).map((item) => (item.id === detour.id ? detour : item))); }
  catch (error) {
    rollbackRules(config, backupName);
    throw new DetourError(`回归记录写入失败，rules.json 已回滚：${error.message}`);
  }
  return { record: detour, reverted, skipped };
}

/** 记一次核实结果；恢复（ok）时回归原派发。output 是探测原文，用来读出额度恢复时间。 */
export function markProbeResult(config, id, ok, now = new Date(), { output = '' } = {}) {
  return withStateLock(config, () => {
    quarantineCorruptDetours(config);
    const detours = readDetours(config);
    const detour = detours.find((item) => item.id === id && item.status === 'detoured');
    if (!detour) throw new DetourError(`没有进行中的绕行：${id}`);
    detour.lastProbeAt = now.toISOString();
    detour.lastProbeOk = !!ok;
    if (ok) {
      delete detour.nextProbeAt;
      detour.history.push({ at: now.toISOString(), event: 'probe-ok' });
      return applyRevert(config, detour, now, '核实恢复');
    }
    // 每次失败都重新决定排期：只有读到「还在将来」的恢复时间才排到那一刻，
    // 否则清掉旧排期退回冷却——否则上一轮读到的时间过期后，会把冷却整段跳过、按巡检节奏每次都探。
    const reset = parseQuotaReset(output, now);
    if (reset && reset.getTime() > now.getTime()) {
      detour.nextProbeAt = new Date(reset.getTime() + PROBE_AFTER_RESET_MS).toISOString();
      detour.history.push({ at: now.toISOString(), event: 'probe-fail', note: `额度提示恢复时间 ${reset.toISOString()}，下次核实在 ${detour.nextProbeAt}` });
    } else {
      delete detour.nextProbeAt;
      detour.history.push({ at: now.toISOString(), event: 'probe-fail', ...(reset ? { note: `额度提示的恢复时间 ${reset.toISOString()} 已过期，退回冷却` } : {}) });
    }
    writeDetours(config, detours);
    return { record: detour, reverted: [], skipped: [] };
  });
}

/** 不经探测直接回归（例如人工确认已恢复）。已回归的记录返回 already: true，不重复动作。 */
export function revertDetour(config, id, now = new Date()) {
  return withStateLock(config, () => {
    quarantineCorruptDetours(config);
    const target = findAnyDetour(config, id);
    if (target.status === 'reverted') return { record: target, already: true, reverted: [], skipped: [] };
    return applyRevert(config, target, now, '人工回归');
  });
}
