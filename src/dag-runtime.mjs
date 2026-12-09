// DAG 生产装配（Spec §7）：把无模型控制器接到真实的槽位 worktree、Hub 事件/run 与 gh。
// 节点工作经 Hub DAG 事件派发，由对应规则绑定的 worker 执行。
// 只装配、不放权：publish/merge/close 等动作仍由授权快照在 dag-publish 层逐项门禁。
import { execFile } from 'node:child_process';
import path from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createController, HUB_TERMINAL } from './dag-controller.mjs';
import { createGhAdapter } from './dag-gh.mjs';
import { acquireControllerLock } from './dag-lock.mjs';
import { createPublisher } from './dag-publish.mjs';
import { ROOT_NODE, createRunStore, isTerminal } from './dag-run.mjs';
import { createProgressNotifier, createSentStore, wakeSentFile } from './dag-stall.mjs';
import { createSlotRuntime, seg } from './dag-slots.mjs';
import { createSharedDeps } from './dag-deps.mjs';
import * as wip from './dag-wip.mjs';
import { hubRequest } from './hub.mjs';
import { verifyDesign as defaultVerifyDesign } from './design-verify.mjs';
import { ensureMirror } from './dag-mirror.mjs';
import { loadEnabledTiers } from './dag-tier.mjs';
import { createCrossPlatformApproachChooser, NO_CROSS_PLATFORM_ROUTE } from './dag-approach.mjs';
import { dagAgentHost, dagEventType, dagPlatformRoute, dagRoute, dagRouteTarget, dagSource, isDagHostDetoured, readDagRules } from './dag-routing.mjs';
import { readDetours } from './detour.mjs';

export { dagEventType } from './dag-routing.mjs';

export const MIN_POLL_MS = 5000;
const HUB_STATES = new Set(['queued', 'claimed', 'unknown', 'done', 'nothing', 'cancelled']);
const msg = error => String(error?.message || error).replace(/[\r\n]+/g, ' ');

// Hub 适配：hubRunId 即 Hub 事件号；事件 id 由 runId 决定，重复派发由 Hub 按 id 去重（幂等，不重复执行）。
// getRun 从事件结果推导状态：没有 run=queued；有多个 run 取最新；Hub 不可达抛错（由控制器本轮记 lastError，不改状态）。
// 授权按中台规则分治：/v1/events 的读与写用 source 密钥（中台要求事件「来源自己的密钥」），
// /v1/runs/:id/cancel 与 /v1/state 仍走 hubRequest 的 owner 默认（cancel 用 source 会被中台以「要本人自己的密钥」拒）。
// 纯文本回执兜底：worker 有时把回执写成 "advanceId=x runId=y ..." 而非 JSON。
// 能解析出 advanceId 即视为合法回执（evaluateAdvance 再校验字段一致性）；解析不出标记 malformed，
// 由 evaluateAdvance 判 stale（不计失败），避免同一次审阅被非结构化输出误计失败。
function parsePlainReceipt(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  // 逐段扫描 key=value，而不是按空白切 token：worker 常用全角分号/逗号连写
  // （"advanceId=x；runId=y；…"），只按空白切会把整条吞进第一个值，
  // 有效回执被判 advance-id-mismatch 后取消（2026-12-02 merge-cleanup review att2 实证）。
  const out = {};
  for (const match of text.matchAll(/([A-Za-z][A-Za-z0-9]*)=([^\s；，、]+)/g)) {
    const key = match[1], value = match[2];
    if (key === '') continue;
    out[key] = value === 'true' ? true : value === 'false' ? false : /^\d+$/.test(value) ? Number(value) : value;
  }
  return typeof out.advanceId === 'string' && out.advanceId.trim() ? out : null;
}

export function createHubAdapter({ config, request = hubRequest, project } = {}) {
  const outcome = eventNo => request(config, `/v1/events/${encodeURIComponent(eventNo)}`, { auth: 'source' });
  const newest = out => [...(out?.runs || [])].sort((a, b) => b.run - a.run)[0] || null;
  return {
    async dispatch({ run, slot, worktree, branch, expectedAdvanceId, tier, platform, prompt, saveRoute }) {
      const cwd = project || run.project;
      const raw = readDagRules(config);
      const source = dagSource(config, raw);
      const enabledTier = tier && loadEnabledTiers(config?.root).has(tier) ? tier : null;
      const base = dagEventType(cwd, run.role);
      const tiered = enabledTier && dagEventType(cwd, `${run.role}.${enabledTier}`);
      const ordinary = () => {
        const tierRule = tiered && dagRoute(raw, source, tiered);
        const useTier = tierRule?.when.types.includes(tiered);
        const type = useTier ? tiered : base;
        const target = dagRouteTarget(raw, useTier ? tierRule : dagRoute(raw, source, type));
        return { type, target };
      };
      let selected = run.hub?.dispatchRoute;
      if (!selected && platform) {
        try {
          const candidate = dagPlatformRoute(raw, source, { project: cwd, role: run.role, tier: enabledTier, platform });
          if (candidate && !isDagHostDetoured(raw, readDetours(config), dagAgentHost(raw, platform))) selected = candidate;
        } catch { /* Without current quota evidence, keep the ordinary Hub route. */ }
      }
      const escalation = run.attemptReason === 'change-approach';
      const route = selected || { ...ordinary(), ...(platform || escalation ? { reason: NO_CROSS_PLATFORM_ROUTE } : {}) };

      const post = async ({ type, target, fallback }) => {
        const build = text => JSON.stringify({ project: cwd, rootRunId: run.rootRunId || run.runId, runId: run.runId, nodeId: run.nodeId, role: run.role, generation: run.generation, attempt: run.attempt, slot, worktree, branch, expectedAdvanceId, model: target?.model ?? null, tier: tier ?? null, ...(target ? { platform: target.platform, agent: target.agent } : {}), prompt: text });
        let detail = build(prompt);
        if (detail.length > 4000) {
          // 超限不截断：完整提示落盘，事件正文只放读取指引。
          const dir = path.join(config?.root || tmpdir(), 'dag-prompts');
          mkdirSync(dir, { recursive: true });
          const file = path.join(dir, `${seg(run.runId)}.md`);
          writeFileSync(file, `${prompt}\n`, 'utf8');
          detail = build(`提示全文过长，未放进事件。先完整阅读此文件再动手（含节点契约与回执模板，回执以其为准）：${file}`);
          if (detail.length > 4000) throw new Error('派发事件正文超过 4000 字符，拒绝截断派发');
        }
        const res = await request(config, '/v1/events', { method: 'POST', auth: 'source', body: {
          id: `dag:${run.runId}${fallback ? ':fallback' : ''}`, type, subject: `dag-${seg(run.nodeId)}`,
          summary: `DAG ${run.nodeId} ${run.role} g${run.generation}a${run.attempt}`.slice(0, 200), detail,
        } });
        if (!res || !Number.isInteger(res.event)) throw new Error('Hub 未返回事件号，派发未确认');
        return res;
      };
      if (!run.hub?.dispatchRoute && (platform || escalation)) saveRoute?.(route);
      let actual = route;
      let res = await post(route);
      if (selected && !route.reason && Array.isArray(res.routed) && !res.routed.length) {
        // Hub can pause a configured rule. Retry only after it confirms the first event started no run.
        actual = { ...ordinary(), fallback: true, reason: NO_CROSS_PLATFORM_ROUTE };
        saveRoute?.(actual);
        res = await post(actual);
      }
      return { hubRunId: res.event, ...(actual.target || actual.reason ? { target: actual.target, reason: actual.reason } : {}) };
    },
    async getRun(eventNo) {
      let out;
      try { out = await outcome(eventNo); }
      catch (error) { if (error?.status === 404) return { status: 'unknown' }; throw error; }
      const hubRun = newest(out);
      if (!hubRun) return { status: 'queued' };
      const status = HUB_STATES.has(hubRun.state) ? hubRun.state : 'unknown';
      const receipts = (hubRun.events || []).filter(e => /\.advance$/.test(e?.type || '')).map(e => {
        try { return JSON.parse(e.detail); } catch { /* 非 JSON：尝试 key=value 纯文本回执 */ }
        const parsed = parsePlainReceipt(e.detail);
        return parsed ?? { malformed: true };
      });
      return { status: status === 'nothing' ? 'done' : status, receipts, hubRun: hubRun.run };
    },
    async cancel(eventNo) {
      const out = await outcome(eventNo);
      for (const hubRun of out?.runs || []) {
        if (HUB_TERMINAL.has(hubRun.state === 'nothing' ? 'done' : hubRun.state) || hubRun.state === 'unknown') continue;
        await request(config, `/v1/runs/${encodeURIComponent(hubRun.run)}/cancel`, { method: 'POST', body: {} });
      }
      return {};
    },
  };
}

// 验证命令按项目类型探测（#448）：此前固定 npm test，非 Node 项目（tjfund 等 Python DAG）无法配置自己的验证。
// 判据是项目根的确切构建文件，不做启发式猜测；都找不到时回退 npm test，保持既有行为。
export function detectVerifyCommand(cwd) {
  const has = name => existsSync(path.join(cwd, name));
  if (has('package.json')) return { command: 'npm', args: ['test'], label: 'npm test' };
  if (has('pyproject.toml') || has('pytest.ini') || has('tox.ini') || has('setup.cfg')) return { command: 'python3', args: ['-m', 'pytest', '-q'], label: 'python3 -m pytest -q' };
  if (has('go.mod')) return { command: 'go', args: ['test', './...'], label: 'go test ./...' };
  if (has('Cargo.toml')) return { command: 'cargo', args: ['test', '-q'], label: 'cargo test -q' };
  return { command: 'npm', args: ['test'], label: 'npm test' };
}

export const defaultRunTests = cwd => new Promise(resolve => {
  const home = mkdtempSync(path.join(tmpdir(), 'dag-test-home-'));
  const { command, args, label } = detectVerifyCommand(cwd);
  execFile(command, args, {
    cwd, timeout: 20 * 60 * 1000, maxBuffer: 32 * 1024 * 1024,
    env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, TMPDIR: tmpdir(), NODE_OPTIONS: '' },
  }, (error, stdout) => {
    rmSync(home, { recursive: true, force: true });
    resolve({ exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0, tail: `[verify] ${label}\n${String(stdout).slice(-2000)}` });
  });
});

// blocked 证据复查：从未派发（阻塞源是本地）且 Hub 可达 → 证据消失；已派发 → 以 Hub run 活性为证据，
// 终态即证据消失自动复活，存活/探测失败保守维持。已派发后回执畸形不再永久卡死（2026-11-22 回执韧性改造）。
export function createBlockedEvidence({ request, config }) {
  return async ({ run }) => {
    if (!run.hub?.hubRunId) {
      await request(config, '/v1/state');
      return { blocked: false, detail: '从未派发，Hub 可达，自动复活' };
    }
    // 已派发：以 Hub run 活性为阻塞证据。hubRunId 存在性恒真，拿它当证据等于永久阻塞
    // （2026-11-22 tab-swipe 事故：审阅已交回但回执不合契约，节点卡死三天无人接手）。
    // worker 已交回终态（done/nothing/cancelled/failed）即证据消失，自动复活走既有重派/换打法阶梯；
    // 仍存活（claimed/queued/unknown）维持阻塞；探测出错保守维持，不静默放行。
    let out;
    try {
      out = await request(config, `/v1/events/${encodeURIComponent(run.hub.hubRunId)}`, { auth: 'source' });
    } catch (error) {
      if (error?.status === 404) return { blocked: false, detail: 'Hub 事件已不存在，阻塞证据消失' };
      return { blocked: true, detail: `Hub 探测失败，保守维持阻塞：${error.message}` };
    }
    const newest = [...(out?.runs || [])].sort((a, b) => b.run - a.run)[0] || null;
    if (!newest) return { blocked: false, detail: 'Hub 事件无 run 记录（派发未落地），自动复活' };
    if (HUB_TERMINAL.has(newest.state)) return { blocked: false, detail: `Hub run ${newest.run} 已终态（${newest.state}），worker 已结束，自动复活` };
    return { blocked: true, detail: `Hub run ${newest.run} 仍 ${newest.state}，worker 未交回，维持阻塞` };
  };
}

// 每个运行目录一份共享依赖缓存（进程内复用，后台安装状态跨 DAG 共享）。
const sharedDepsByRoot = new Map();
export function sharedDepsFor(root, options = {}) {
  if (!root) return null;
  if (!sharedDepsByRoot.has(root)) sharedDepsByRoot.set(root, createSharedDeps({ root, log: console.error, ...options }));
  return sharedDepsByRoot.get(root);
}

export async function createDagRuntime({ rootRun, config, store, request = hubRequest, gh, runTests = defaultRunTests, verifyDesign = defaultVerifyDesign, readToken, git, now = Date.now, chooseApproach = createCrossPlatformApproachChooser({ config }), sharedDeps = sharedDepsFor(config?.root), onVerifySettled = null } = {}) {
  if (!rootRun.mirrorPath || !rootRun.baseCommit) throw new Error('DAG run 缺少控制器 mirror/base 快照，拒绝在 worker 可写仓库执行');
  const rt = createSlotRuntime({ project: rootRun.mirrorPath, gitDir: rootRun.mirrorPath, runId: rootRun.runId, ...(git ? { git } : {}), ...(sharedDeps ? { depsSource: sharedDeps.resolve } : {}) });
  await rt.ensureSlots();
  const adapter = gh || createGhAdapter({ cwd: rootRun.project });
  const publisher = createPublisher({ store, rootRunId: rootRun.runId, rt, gh: adapter, runTests, verifyDesign, baseRef: `refs/heads/${rootRun.baseBranch}`, readToken });
  const hub = createHubAdapter({ config, request, project: rootRun.project });
  const baseRef = rootRun.baseBranch ? `refs/heads/${rootRun.baseBranch}` : 'origin/main';
  // 节点关联卡片结案通道（#713）：只读 /v1/state 卡片列表 + 按 id 结案，失败由控制器兜底不阻断 DAG。
  const cards = {
    list: async () => (await request(config, '/v1/state'))?.cards || [],
    resolve: (id, reason) => request(config, `/v1/cards/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: { reason } }),
  };
  return createController({ store, rootRunId: rootRun.runId, hub, rt, wip, publisher, baseRef, now, chooseApproach, blockedEvidence: createBlockedEvidence({ request, config }), cards, onVerifySettled });
}

// 启动接线：发现全部未终结 DAG，逐个恢复控制器并以有界频率轮询。单 DAG 单写入者（进程锁 + 本进程 in-flight 守卫）。
export function startDagControllers({ config, store, directory = path.join(config.root, 'dag-runs'), intervalMs = 15000, log = console.error, build = createDagRuntime, request = hubRequest, setIntervalFn = setInterval, clearIntervalFn = clearInterval, ...rest } = {}) {
  const runStore = store || createRunStore({ directory });
  const controllers = new Map(); // rootRunId → { ctl, lock } | { pending:true }
  let inflight = null; let stopped = false; let pendingRerun = false;
  const every = Math.max(MIN_POLL_MS, Number(intervalMs) || MIN_POLL_MS);
  // sent 持久化：重启后同批状态变化不重复投递。与卡住巡检共用同一去重表文件。
  const progressSent = rest.progressSent || createSentStore({ file: wakeSentFile(runStore.directory || directory) });
  const notifyProgress = createProgressNotifier({ post: event => request(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }), sent: progressSent });

  async function adopt(rootRun) {
    if (controllers.has(rootRun.runId)) return;
    controllers.set(rootRun.runId, { pending: true });
    const lock = acquireControllerLock({ directory: runStore.directory || directory, runId: rootRun.runId });
    if (!lock.acquired) { controllers.delete(rootRun.runId); return; }
    try { controllers.set(rootRun.runId, { lock, ctl: await build({ rootRun, config, store: runStore, request, onVerifySettled: () => { void tickOnce(); }, ...rest }) }); }
    catch (error) { lock.release(); controllers.delete(rootRun.runId); log(`[dag] 恢复控制器失败 ${rootRun.runId}：${msg(error)}`); }
  }

  // DAG 终结（done/cancelled）后回收它的槽位 worktree：每个进程每条 run 只回收一次；
  // 有未保存改动的槽位保留（不丢 WIP）并记日志，下次启动再试。
  const pruned = new Set();
  async function pruneSlots(rootRun) {
    if (pruned.has(rootRun.runId) || !rootRun.mirrorPath) return;
    pruned.add(rootRun.runId);
    try {
      const result = await (rest.removeSlots || (run => createSlotRuntime({ project: run.mirrorPath, gitDir: run.mirrorPath, runId: run.runId }).removeSlots()))(rootRun);
      if (result?.removed?.length || result?.kept?.length) log(`[dag] 回收已终结 DAG 槽位 ${rootRun.runId}：移除 ${result.removed.length} 个${result.kept.length ? `，保留有未保存改动的槽位 ${result.kept.join(',')}` : ''}`);
    } catch (error) { log(`[dag] 回收槽位失败 ${rootRun.runId}：${msg(error)}`); }
  }

  // Coalesce overlapping wakeups, but do not lose one received during an in-flight tick.
  const tickOnce = () => {
    if (stopped) return Promise.resolve();
    if (inflight) { pendingRerun = true; return inflight; }
    pendingRerun = false;
    // Install the guard before runOnce invokes synchronous hooks that may wake us again.
    inflight = Promise.resolve().then(async () => {
      try {
        while (!stopped) { await runOnce(); if (!pendingRerun) break; pendingRerun = false; }
      }
      finally { inflight = null; }
    });
    return inflight;
  };
  async function runOnce() {
    try {
      let roots;
      try { roots = runStore.listRuns().filter(run => run.nodeId === ROOT_NODE); }
      catch (error) { log(`[dag] 读取 dag-runs 失败（fail closed，本轮不推进）：${msg(error)}`); return; }
      for (const rootRun of roots) {
        if (isTerminal(rootRun.status)) {
          const held = controllers.get(rootRun.runId); held?.lock?.release(); controllers.delete(rootRun.runId);
          await pruneSlots(rootRun);
          continue;
        }
        await adopt(rootRun);
        const held = controllers.get(rootRun.runId);
        if (!held?.ctl) continue;
        try {
          const snap = await held.ctl.tick();
          // 心跳：每轮推进成功后刷新本 run 控制器锁文件的 mtime。dag-stall 靠它判断控制器是否停摆——
          // tick 是单飞的，某一步挂住就再也不会写 publish，界面上只看到节点不动（2026-12-04 事故）。
          try { if (held.lock?.file) { const stamp = new Date(); utimesSync(held.lock.file, stamp, stamp); } }
          catch { /* 心跳刷新失败不影响推进，由巡检按旧心跳报警 */ }
          // tick 已持久化后再叫醒：中台侧按 subject 串起同一链的事项，重复事件 ID 去重。
          if (snap?.progress?.length) {
            try { await notifyProgress(rootRun, snap); }
            catch (error) { log(`[dag-progress] 唤醒投递失败 ${rootRun.runId}：${msg(error)}`); }
          }
        } catch (error) { log(`[dag] tick 失败 ${rootRun.runId}：${msg(error)}`); }
      }
    } catch (error) { log(`[dag] 轮询异常：${msg(error)}`); }
  }

  const timer = setIntervalFn(() => { tickOnce(); }, every);
  timer?.unref?.();
  tickOnce();
  return {
    tickOnce,
    stop() { stopped = true; clearIntervalFn(timer); for (const { lock } of controllers.values()) lock?.release(); controllers.clear(); },
  };
}
