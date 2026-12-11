// 控制台 DAG 服务：创建/列表/详情/取消/slot-release。服务端生成授权快照；证据缺失 fail closed。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ALLOWED_ACTIONS, DENIED_ACTIONS, HIGH_RISK_ACTIONS, HIGH_RISK_ACTION_INFO, MAX_SLOTS, ROOT_NODE, createRunStore, isTerminal, belongsToRoot, rootIdentity } from './dag-run.mjs';
import { reviveNode, declaredArtifacts } from './dag-controller.mjs';
import { seg } from './dag-slots.mjs';
import { parallelShape } from './dag.mjs';
import { assertDesignCoverage, loadNativePlan } from './dag-plan.mjs';
import { checkCapabilities, checkInitialization } from './vibe-adapter.mjs';
import { createPlanDigest, loadVibePlan } from './vibe-plan.mjs';
import { defaultGit } from './git-safe.mjs';
import { ensureMirror } from './dag-mirror.mjs';
import { buildDagRing } from './dag-model.mjs';
import { formatUsage, sumUsage } from '../public/dag-model.mjs';
import { freezeDesignBaseline } from './design-baseline.mjs';
import { smokeApprovedDesign as defaultSmokeApprovedDesign, verifyDesign as defaultVerifyDesign, createVerifierDepsCache } from './design-verify.mjs';
import { assertDagConsumers } from './dag-wiring.mjs';
import { assertNoDispatchMaintenance } from './runtime-maintenance.mjs';

export class DagServiceError extends Error {
  constructor(message, status = 400, { code = null, details = undefined } = {}) {
    super(message); this.name = 'DagServiceError'; this.status = status;
    if (code) this.code = code;
    if (details !== undefined) this.details = details;
  }
}
const CODE_STATUS = { CONFLICT: 409, RELEASE_DENIED: 409, CORRUPT_STATE: 500 };
const CREATION_RESULT_TTL_MS = 10 * 60 * 1000;
// POST /api/dag-runs 同步等待上限：小计划照旧 201 直接返回；超过就 202，创建在后台继续（sched-action 客户端超时 90s）。
const DAG_CREATE_WAIT_MS = 20_000;
const PENDING = Symbol('pending');

// 设计预检可能跑几十分钟：最多等 DAG_CREATE_WAIT_MS，仍未完成就回 202 + 进度，创建在后台继续。
// 重复提交同一计划复用同一任务（不另起预检），进度也在 GET /api/dag-runs 的 creations 里。网页与 App 共用。
export async function createDagBounded(config, body, project) {
  assertNoDispatchMaintenance(config.root);
  if (config.rulesFile && config.sourceKey) {
    let runtime, tiers;
    try { runtime = JSON.parse(readFileSync(path.join(config.root, 'config.json'))); } catch { runtime = {}; }
    try { tiers = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'))).enabled === true; } catch { tiers = false; }
    try { assertDagConsumers({ rulesFile: config.rulesFile, source: runtime.source?.name, project, tiers }); }
    catch (error) { throw new DagServiceError(error.message, 409, { code: 'DAG_WIRING_REQUIRED' }); }
  }
  const creating = config.dagService.create(body, project);
  const waitMs = Number.isFinite(config.dagCreateWaitMs) ? config.dagCreateWaitMs : DAG_CREATE_WAIT_MS;
  let timer;
  const pending = new Promise(resolve => { timer = setTimeout(() => resolve(PENDING), waitMs); });
  try {
    const result = await Promise.race([creating, pending]);
    if (result !== PENDING) return { status: 201, body: result };
  } finally { clearTimeout(timer); }
  creating.catch(() => {}); // 后台失败写进 creations，不在这里冒成未处理拒绝
  const creation = config.dagService.creationOf?.(project) || null;
  return { status: 202, body: { creating: true, creation, message: `DAG 正在后台创建：${creation?.text || '处理中'}。不要重复提交，刷新即可看到进度。` } };
}

// 创建进度的人话：界面横幅、409 文案与调度会话共用。
export function progressText(job) {
  if (!job) return '';
  if (job.stage === 'design-preflight') return `设计预检 ${job.done}/${job.total} 个 UI 节点${job.nodeId ? `（当前 ${job.nodeId}）` : ''}`;
  if (job.stage === 'mirror') return '设计预检已通过，正在同步远端镜像';
  if (job.stage === 'created') return `已创建 ${job.runId}`;
  if (job.stage === 'failed') return `创建失败：${job.error}`;
  return '正在校验计划';
}
const publicCreation = job => ({
  project: job.project, planId: job.planId, planDigest: job.planDigest, startedAt: job.startedAt, finishedAt: job.finishedAt,
  stage: job.stage, nodeId: job.nodeId, done: job.done, total: job.total, runId: job.runId, error: job.error, text: progressText(job),
});
const wrap = fn => { try { return fn(); } catch (error) {
  if (error instanceof DagServiceError) throw error;
  if (error?.name === 'DagRunError') throw new DagServiceError(error.message, CODE_STATUS[error.code] || (error.code === 'ENOENT' ? 404 : 400));
  if (error?.code === 'ENOENT') throw new DagServiceError('run 不存在', 404);
  throw error;
}; };

// 计划加载：原生 plans 目录优先，旧 vibe 计划作为兼容回退；两者都失败时给可读错误。
// 原生失败不写盘、不要求 .vibe，失败原因只在回退也失败时才暴露。
function loadPlan(project, planId) {
  try { return loadNativePlan({ projectRoot: project, planId }); }
  catch (nativeError) {
    try { return loadVibePlan({ projectRoot: project, planId }); }
    catch (vibeError) {
      throw new DagServiceError(`无法加载计划：原生（${nativeError.code ? `${nativeError.code}：` : ''}${nativeError.message}）；vibe（${vibeError.message}）`, 400, {
        code: nativeError.code || vibeError.code || 'PLAN_LOAD_FAILED',
        details: nativeError.details || vibeError.details,
      });
    }
  }
}

// 计划可选高风险动作：优先用计划显式声明的 optionalHighRiskActions，未声明时不开放任何高风险动作（默认关闭）。
// 每项附产品语言的 title/benefit/cost 与 selectedByDefault=false，供授权确认页逐项呈现。
function optionalActionOptions(loaded) {
  const declared = loaded.optionalHighRiskActions ?? loaded.plan?.optionalHighRiskActions ?? [];
  const pool = HIGH_RISK_ACTIONS.filter(id => declared.includes(id));
  return pool.map(id => ({ id, ...HIGH_RISK_ACTION_INFO[id], selectedByDefault: false }));
}

// 节点记录只存 Hub 轮次号（hubRun）。/v1/state 首页只含最近 ~60 轮：已完成节点的轮次早已翻出首页，
// 只读首页就会让这些节点丢执行 Agent / Token / 模型。按缺失的轮次号用 ?before=<id+1> 定向取回
// （中台 runs 只增不删），去重复用同一页、每次请求限页数，取不到的保持缺失、界面如实写未上报。
export const HUB_RUN_LOOKUP_MAX_PAGES = 12;
export async function collectHubRuns(fetchState, wantedIds, { maxPages = HUB_RUN_LOOKUP_MAX_PAGES } = {}) {
  const byId = new Map();
  const absorb = state => { for (const run of Array.isArray(state?.runs) ? state.runs : []) { const id = Number(run?.id); if (Number.isInteger(id) && !byId.has(id)) byId.set(id, run); } };
  const missing = () => [...new Set(wantedIds)].filter(id => Number.isInteger(id) && !byId.has(id)).sort((a, b) => b - a);
  let pages = 0;
  try { absorb(await fetchState(null)); pages += 1; } catch { return [...byId.values()]; }   // Hub 不可达：原样返回，不让详情页 502
  while (pages < maxPages) {
    const need = missing();
    if (!need.length) break;
    // 最新的缺失轮次优先：一页覆盖其前约 60 轮，同页内的更老轮次顺带取回。
    let state;
    try { state = await fetchState(need[0] + 1); } catch { break; }
    pages += 1;
    const before = byId.size;
    absorb(state);
    if (byId.size === before && !byId.has(need[0])) { byId.set(need[0], null); }   // 该轮次不存在：占位避免死循环，不入结果
  }
  return [...byId.values()].filter(Boolean);
}

// hubRunsById：/v1/state 的 runs（按 Hub 轮次号）。节点记录只存轮次号，执行 Agent 与自报 Token/费用
// 只在 Hub 轮次上；按轮次号补到节点记录上供界面显示。查不到（翻页外、Hub 不可达）保持原样，界面如实写未上报。
// models：{ [执行者 id]: 模型 }——每个执行者自己的模型（分档执行者命令里带 --model），缺失才退回宿主默认标签。
// 通道分两类如实标注，避免把终态当成暂时缺数据：
// - UNREPORTABLE_USAGE_ADAPTERS：跑模型但协议不带用量（acp）。2026-11-19 实测：workbuddy 的 ACP 协议帧无用量
//   字段，但 --print stream-json 模式每条消息都带 usage_update（input/output/cache tokens + credits）——
//   数据在进程内部，ACP 桥接层丢了。上游 plugins/acp/bridge.ts 补上后可从集合移除 acp。仅对 workbuddy 宿主
//   实测过，其他 ACP 宿主未逐一验证（宁保守）。界面写「该执行者不上报用量」。
// - NO_MODEL_ADAPTERS：不跑模型的通道（command/delivery/desktop/dsh/feishu/github/gitlab/webhook），
//   与 platform-models.mjs NON_AI_USES 同口径。界面写「不需要模型」。前端 status-sections.mjs 有一份
//   同集合，改动时两边同步。
export const UNREPORTABLE_USAGE_ADAPTERS = new Set(['acp']);
export const NO_MODEL_ADAPTERS = new Set(['command', 'delivery', 'desktop', 'dsh', 'feishu', 'github', 'gitlab', 'webhook']);
export function withHubUsage(detail, hubRuns = [], models = {}, adapters = {}) {
  const byId = new Map((Array.isArray(hubRuns) ? hubRuns : []).map(item => [Number(item?.id), item]));
  return {
    ...detail,
    nodeRuns: (detail?.nodeRuns || []).map(nodeRun => {
      const hubRun = Number.isInteger(nodeRun?.hub?.hubRun) ? byId.get(nodeRun.hub.hubRun) : null;
      const agent = String(hubRun?.agent || '').trim();
      if (!agent) return nodeRun;
      const usage = hubRun.usage && typeof hubRun.usage === 'object' && !Array.isArray(hubRun.usage) ? hubRun.usage : null;
      const adapter = String(adapters[agent] || '');
      const unreportable = !usage && UNREPORTABLE_USAGE_ADAPTERS.has(adapter);
      const noModel = NO_MODEL_ADAPTERS.has(adapter);
      return { ...nodeRun, ...(Number.isSafeInteger(hubRun?.attempts) ? { hubAttempts: hubRun.attempts } : {}), agent, model: models[agent] || '未配置', ...(usage ? { usage } : {}), ...(unreportable ? { usageUnreportable: true } : {}), ...(noModel ? { usageNoModel: true } : {}) };
    }),
  };
}

// 移动端只读摘要（Spec §8.2）：从根 run 真实字段投影项目 DAG 进度与执行授权范围。
// 只读、不重算 digest、不改写 schema 1/2 授权快照；缺失字段留 null/空数组，不编造进度、模型或费用。
// 旧 run 的 schema 1 授权记录一律原样读取，避免任何摘要公式变动影响既有 run。
// nodeRuns 仅用于投影移动端环形图（ring），绝不参与授权/摘要计算；旧轮次只在归属唯一时归入。
export function mobileDagSummaries(runs = [], nodeRuns = []) {
  const list = Array.isArray(runs) ? runs : [];
  const allNodeRuns = Array.isArray(nodeRuns) ? nodeRuns : [];
  const related = [...list, ...allNodeRuns];
  return list.map(run => {
    const raw = run && typeof run === 'object' && !Array.isArray(run) ? run : {};
    const grant = raw.authorizationSnapshot && typeof raw.authorizationSnapshot === 'object' && !Array.isArray(raw.authorizationSnapshot)
      ? raw.authorizationSnapshot : null;
    const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
    const runId = String(raw.runId ?? '').trim();
    if (!runId) return null;
    const rootId = rootIdentity(raw, related);
    const mine = allNodeRuns.filter(item => {
      if (!item || item.nodeId === ROOT_NODE) return false;
      if (item.project && item.project !== raw.project || item.planId && item.planId !== raw.planId) return false;
      const identity = rootIdentity({ ...item, project: item.project || raw.project, planId: item.planId || raw.planId }, related);
      if (identity) return identity === rootId;
      const candidates = list.filter(root => (!item.project || item.project === root.project) && (!item.planId || item.planId === root.planId));
      return candidates.length === 1 && candidates[0] === run;
    });
    return {
      runId,
      project: String(raw.project ?? '').trim() || null,
      planId: String(raw.planId ?? '').trim() || null,
      status: String(raw.status ?? '').trim() || null,
      createdAt: String(raw.createdAt ?? '').trim() || null,
      remoteUrl: String(raw.remoteUrl ?? grant?.remoteUrl ?? '').trim() || null,
      nodeCount: nodes.length,
      usageText: formatUsage(sumUsage(mine)),
      prs: (Array.isArray(raw.prs) ? raw.prs : [])
        .map(entry => ({ nodeId: String(entry?.nodeId ?? '').trim(), prUrl: String(entry?.prUrl ?? '').trim() }))
        .filter(entry => entry.prUrl),
      files: [...new Set(nodes.flatMap(node => (Array.isArray(node?.contract?.files) ? node.contract.files.map(String) : [])))],
      planDigest: String(grant?.planDigest ?? raw.planDigest ?? '').trim() || null,
      allowedActions: Array.isArray(grant?.allowedActions) ? [...grant.allowedActions].map(String).sort() : [],
      deniedActions: [...DENIED_ACTIONS],
      authorizationPresent: Boolean(grant),
      ring: buildDagRing(raw, mine),
    };
  }).filter(Boolean);
}

async function preflightDesignRun({ loaded, project, store, resolveDesignCommit, smokeApprovedDesign, verifyDesign, onProgress = () => {}, depsCache = null }) {
  if (!loaded.designBaseline) return null;
  let frozenDesign = null;
  try { assertDesignCoverage({ designBaseline: loaded.designBaseline, nodes: loaded.nodes }); }
  catch (error) {
    if (error?.name !== 'DesignCoverageError') throw error;
    throw new DagServiceError(error.message, 400, { code: error.code, details: error.details });
  }
  if (!loaded.designBaseline.manifest.fallbackVerifierPath || loaded.designBaseline.manifest.fallbackVerifierPath === loaded.designBaseline.manifest.verifierPath) {
    const code = 'DESIGN_FALLBACK_MISSING';
    throw new DagServiceError(`${code}：UI 计划必须声明独立、hash-covered 备用采集 verifier`, 400, { code });
  }
  try {
    frozenDesign = freezeDesignBaseline({
      projectRoot: project, designBaseline: loaded.designBaseline,
      directory: path.join(store.directory, 'design-baselines'),
    });
  } catch (error) {
    const code = error?.code || 'DESIGN_SNAPSHOT_INVALID';
    throw new DagServiceError(`${code}：${error.message}`, 400, { code });
  }
  let commit;
  try { commit = await resolveDesignCommit(project); }
  catch (error) {
    const code = 'DESIGN_COMMIT_UNAVAILABLE';
    throw new DagServiceError(`${code}：无法取得设计预检所需的精确 commit：${error.message}`, 400, { code });
  }
  if (!/^[0-9a-f]{40,64}$/i.test(commit)) {
    const code = 'DESIGN_COMMIT_UNAVAILABLE';
    throw new DagServiceError(`${code}：设计预检 commit 无效`, 400, { code });
  }
        let preflightRoot;
        try { preflightRoot = mkdtempSync(path.join(store.directory, 'design-preflight-')); }
        catch (error) {
          const code = 'DESIGN_EVIDENCE_PREFLIGHT';
          const details = { stage: 'evidence-directory', reason: String(error?.message || error).slice(0, 1000) };
          throw new DagServiceError(`${code}：设计证据目录不可用：${details.reason}`, 400, { code, details });
        }
  const designNodes = loaded.nodes.filter(item => item.contract?.design != null);
  for (const [index, node] of designNodes.entries()) {
    const common = { nodeId: node.id, project, commit, contract: node.contract.design, ...(depsCache ? { depsCache } : {}) };
    onProgress({ stage: 'design-preflight', nodeId: node.id, done: index, total: designNodes.length });
    try {
      const result = await smokeApprovedDesign({ ...common, designBaseline: frozenDesign, evidenceDir: path.join(preflightRoot, node.id, 'approved-sample') });
      if (!result?.ok || result.status !== 'pass') throw new Error('批准样例 smoke 未通过');
    } catch (error) {
      const code = 'DESIGN_EVIDENCE_PREFLIGHT';
      const details = { stage: 'approved-sample', nodeId: node.id, reason: String(error?.message || error).slice(0, 1000) };
      throw new DagServiceError(`${code}：节点 ${node.id} 批准样例 smoke 失败：${details.reason}`, 400, { code, details });
    }
    // #256 的 verifyDesign 已拥有 fallback 执行与完整证据校验。只在这个临时输入副本里
    // 破坏主 verifier 的声明 hash，强制走其备用路径；run 始终持有未修改的 frozenDesign。
    const fallbackProbe = {
      ...frozenDesign,
      manifest: {
        ...frozenDesign.manifest,
        artifacts: frozenDesign.manifest.artifacts.map(artifact => artifact.path === frozenDesign.manifest.verifierPath
          ? { ...artifact, sha256: '0'.repeat(64) } : { ...artifact }),
      },
    };
    try {
      const result = await verifyDesign({ ...common, designBaseline: fallbackProbe, evidenceDir: path.join(preflightRoot, node.id, 'fallback') });
      if (result?.evidence?.collector !== 'fallback') throw new Error('未得到 fallback 完整证据');
    } catch (error) {
      const code = 'DESIGN_EVIDENCE_PREFLIGHT';
      const details = { stage: 'fallback', nodeId: node.id, reason: String(error?.message || error).slice(0, 1000) };
      throw new DagServiceError(`${code}：节点 ${node.id} 备用采集预检失败：${details.reason}`, 400, { code, details });
    }
  }
  return frozenDesign;
}

// hubEvidence({ run }) → { workerOnline?, offlineSince? }：来自 Hub“接单程序没连上”卡片；默认无证据即 fail closed。
export function createDagService({ root, store: injected, storeDirectory, hubEvidence = async () => ({}), now = Date.now,
  log = console.error, writeAudit = (dir, name, content) => writeFileSync(path.join(dir, name), content),
  smokeApprovedDesign = defaultSmokeApprovedDesign, verifyDesign = defaultVerifyDesign,
  resolveDesignCommit = async project => String(await defaultGit(project, ['rev-parse', 'HEAD'])).trim(),
  createDepsCache = () => createVerifierDepsCache() } = {}) {
  // 存储惰性创建：控制台启动不碰磁盘，root 不可写时只有 DAG 接口报错，不影响其它功能。
  let lazy = injected || null;
  const storeProxy = new Proxy({}, { get: (_, key) => { lazy ||= createRunStore({ directory: storeDirectory }); const value = lazy[key]; return typeof value === 'function' ? value.bind(lazy) : value; } });
  const store = storeProxy;
  const getRoot = (id, all = wrap(() => store.listRuns())) => {
    const run = all.find(item => item.runId === String(id));
    if (!run || run.nodeId !== ROOT_NODE) throw new DagServiceError('DAG run 不存在', 404);
    return run;
  };
  const creations = new Map(); // project → 创建任务（见 create）
  async function createNow({ body, project, loaded, job }) {
    const designNodes = loaded.nodes.filter(item => item.contract?.design != null).length;
    Object.assign(job, { stage: designNodes ? 'design-preflight' : 'mirror', total: designNodes });
    const depsCache = designNodes ? createDepsCache() : null;
    let frozenDesign;
    try {
      frozenDesign = await preflightDesignRun({
        loaded, project, store, resolveDesignCommit, smokeApprovedDesign, verifyDesign, depsCache,
        onProgress: ({ nodeId, done, total }) => Object.assign(job, { stage: 'design-preflight', nodeId, done, total }),
      });
    } finally { depsCache?.dispose(); }
    Object.assign(job, { stage: 'mirror', nodeId: null, done: job.total });
    // 计划未声明的高风险动作即便勾选也不写入：planOptionalActions 作为授权白名单交给 store 校验。
    const planOptionalActions = optionalActionOptions(loaded).map(a => a.id);
    // run 创建时冻结用户确认的 remote URL；之后 worker 改 remote.origin.url/insteadOf 不影响 push 目标。
    let remoteUrl = String(body.remoteUrl ?? '').trim() || null;
    if (!remoteUrl) {
      try { remoteUrl = String(await defaultGit(project, ['remote', 'get-url', 'origin'])).trim() || null; }
      catch { remoteUrl = null; }
    }
    let mirror = null;
    if (remoteUrl) mirror = await ensureMirror({ root, remoteUrl, baseBranch: 'main' });
    return wrap(() => store.createRun({
      project, planId: loaded.planId, planDigest: body.planDigest, confirmedActionIds: body.confirmedActionIds,
      selectedOptionalActions: body.selectedOptionalActions ?? [], planOptionalActions,
      confirm: body.confirm, nodeId: ROOT_NODE, role: 'dev', nodes: loaded.nodes, designBaseline: frozenDesign, remoteUrl: mirror?.remoteUrl ?? remoteUrl, mirrorPath: mirror?.mirrorPath ?? null, baseBranch: mirror?.baseBranch ?? null, baseCommit: mirror?.baseCommit ?? null,
    }));
  }
  // 列表裁剪仅详情使用的大字段，保留授权快照和 App 进度摘要。
  const list = all => {
    const runs = all.filter(run => run.nodeId === ROOT_NODE);
    const summaries = new Map(mobileDagSummaries(runs, all).map(summary => [summary.runId, summary]));
    return runs.map(run => ({
      schema: run.schema, runId: run.runId, project: run.project, planId: run.planId,
      nodeId: run.nodeId, role: run.role, generation: run.generation, attempt: run.attempt,
      status: run.status, slot: run.slot, failures: run.failures, outcome: run.outcome,
      prs: run.prs, createdAt: run.createdAt, updatedAt: run.updatedAt,
      remoteUrl: run.remoteUrl, planDigest: run.planDigest,
      authorizationSnapshot: run.authorizationSnapshot,
      mobileSummary: summaries.get(String(run.runId)) || null,
    }));
  };
  const get = (id, all) => {
    const run = getRoot(id, all);
    return { run, nodeRuns: all.filter(r => r.nodeId !== ROOT_NODE && belongsToRoot(r, run, all)) };
  };
  return {
    list: () => list(store.listRuns()),
    get: id => get(id, wrap(() => store.listRuns())),
    async readSnapshot() {
      const all = typeof store.readRuns === 'function' ? await store.readRuns() : store.listRuns();
      return { list: () => list(all), get: id => get(id, all) };
    },
    // 授权确认页数据源：只读加载已发布计划；planDigest 与 create() 同口径，确认页直接回传。
    async preview(project, planId) {
      const loaded = loadPlan(project, String(planId || ''));
      const shape = parallelShape(loaded.nodes);
      const waveOf = new Map();
      (shape.parallelWaves || []).forEach((wave, index) => wave.forEach(id => waveOf.set(id, index + 1)));
      const lastWave = (shape.parallelWaves || []).length + 1;
      return {
        project, remoteUrl: await (async () => { try { return String(await defaultGit(project, ['remote', 'get-url', 'origin'])).trim() || null; } catch { return null; } })(), planId: loaded.planId,
        planDigest: createPlanDigest({ ...loaded, authorizationSnapshot: null }),
        title: String(loaded.plan.title || loaded.plan.name || loaded.planId),
        maxParallel: MAX_SLOTS, mergeStrategy: 'squash',
        nodes: loaded.nodes.map(node => ({
          id: node.id, title: String(node.title || node.id), dependsOn: [...(node.depends_on || [])],
          files: node.id === 'integration-review' || node.integration_review ? [] : [...(node.contract?.files || [])],
          artifacts: declaredArtifacts(node),
          wave: waveOf.get(node.id) ?? lastWave, integrationReview: node.id === 'integration-review' || Boolean(node.integration_review),
        })),
        allowedActions: [...ALLOWED_ACTIONS], deniedActions: [...DENIED_ACTIONS],
        optionalActions: optionalActionOptions(loaded),
      };
    },
    // 接入预检：只读，如实返回，且只检查这条计划真正会走的路径。
    // 原生计划（docs/dag-plans/<planId>.json）不读 .vibe，因此不要求规划环境或 vibe 能力记录；
    // 只有回退到 vibe 计划时才查初始化与能力记录（能力记录由真实 Codex 会话 vibe attest 留下，服务端不代写）。
    preflight(project, planId = '') {
      const checks = [];
      const id = String(planId ?? '').trim();
      if (id) {
        try {
          loadNativePlan({ projectRoot: project, planId: id });
          checks.push({ id: 'plan-source', label: '计划来源', ok: true, message: `原生计划 docs/dag-plans/${id}.json：走审批与派发，不依赖 vibe 规划环境` });
          return { project, planId: id, source: 'native', checks };
        } catch (error) {
          // 原生计划存在但设计门禁未通过（如 UI 节点缺 design 块）时如实标红并留在原生路径；
          // 不能吞掉错误回退 vibe 路径——否则用户看到的是「规划环境未初始化」等与真实原因无关的报错。
          const code = error?.code ? String(error.code) : '';
          if (error?.name === 'DesignCoverageError' || code.startsWith('DESIGN_')) {
            const integrationMissing = code === 'INTEGRATION_REVIEW_MISSING';
            checks.push({
              id: code === 'DESIGN_BASELINE_MISSING' ? 'design-baseline' : integrationMissing ? 'integration-review' : 'plan-source',
              label: code === 'DESIGN_BASELINE_MISSING' ? 'UI 计划设计基线' : integrationMissing ? '计划整合审阅节点' : '计划来源',
              ok: false,
              message: integrationMissing ? `原生计划存在但缺少整合审阅节点：${error.message}` : `原生计划存在但设计门禁未通过（${code || 'DESIGN'}）：${error.message}`,
            });
            return { project, planId: id, source: 'native', checks };
          }
          /* 原生计划不存在或格式不可用：按兼容路径检查 vibe */
        }
      }
      const init = checkInitialization({ projectRoot: project });
      checks.push({ id: 'initialized', label: '规划环境已初始化', ok: init.ok, message: init.ok ? '.vibe/state.json 存在' : init.error.message });
      const caps = checkCapabilities({ projectRoot: project, now: now() });
      checks.push({ id: 'capabilities', label: 'Codex 能力记录', ok: caps.ok, message: caps.ok ? '能力记录有效' : `${caps.error.message}。${caps.error.remediation || ''}` });
      return { project, planId: id || null, source: 'vibe', checks };
    },
    // 创建中的 DAG（含最近 10 分钟内结束的结果）：给 GET /api/dag-runs、界面与调度会话看「正在预检第几个节点 / 失败原因」。
    creations: () => [...creations.values()].filter(job => !job.finishedAt || now() - Date.parse(job.finishedAt) < CREATION_RESULT_TTL_MS).map(publicCreation),
    creationOf: project => { const job = creations.get(project); return job ? publicCreation(job) : null; },
    // 2026-12-03 事故：设计预检同步跑约 35 分钟，调用方超时后重试，每次重试都另起一整套预检（并发 npm ci 拖垮控制台），
    // 最后又都因「每项目一个活跃 DAG」被拒。现在：已有活跃 run 立即 409；同项目同计划的在途创建复用同一任务；
    // 同项目不同计划的在途创建 409。进度写进 creations，调用方不必干等。
    async create(body, project) {
      const loaded = loadPlan(project, String(body.planId || ''));
      if (createPlanDigest({ ...loaded, authorizationSnapshot: null }) !== body.planDigest) {
        const code = loaded.designBaseline ? 'DESIGN_DIGEST_MISMATCH' : 'PLAN_DIGEST_MISMATCH';
        throw new DagServiceError(`${code}：planDigest 与服务端计划不一致，计划已变化需重新确认`, 400, { code });
      }
      const active = wrap(() => store.listRuns()).find(run => run.project === project && run.nodeId === ROOT_NODE && !isTerminal(run.status));
      if (active) throw new DagServiceError(`项目 ${project} 已存在活跃 run ${active.runId}（planId ${active.planId}，状态 ${active.status}），每项目最多一个活跃 DAG`, 409, { code: 'CONFLICT' });
      const inflight = creations.get(project);
      if (inflight && !inflight.finishedAt) {
        if (inflight.planId === loaded.planId && inflight.planDigest === body.planDigest) return inflight.promise;
        throw new DagServiceError(`项目 ${project} 正在创建另一个 DAG（planId ${inflight.planId}，${progressText(inflight)}），等它结束再提交`, 409, { code: 'CREATE_IN_PROGRESS' });
      }
      const job = { project, planId: loaded.planId, planDigest: body.planDigest, startedAt: new Date(now()).toISOString(), stage: 'starting', nodeId: null, done: 0, total: 0, finishedAt: null, runId: null, error: null };
      creations.set(project, job);
      job.promise = createNow({ body, project, loaded, job }).then(run => {
        Object.assign(job, { stage: 'created', runId: run.runId, finishedAt: new Date(now()).toISOString() });
        return run;
      }, error => {
        Object.assign(job, { stage: 'failed', error: String(error?.message || error).slice(0, 1000), finishedAt: new Date(now()).toISOString() });
        throw error;
      });
      return job.promise;
    },
    cancel(id) {
      const run = getRoot(id);
      if (isTerminal(run.status)) return run;
      return wrap(() => store.updateRun(id, { publish: { cancelRequested: true, cancelRequestedAt: new Date(now()).toISOString() } }));
    },
    // blocked 复活入口：只写节点待办（授权快照由 createAttempt 逐字继承），控制器下一 tick 执行；
    // evidence 同时写入待办与审计命令文件，便于事后核实谁、以何依据复活了哪个节点。
    revive(id, nodeId, body = {}) {
      const dagRun = getRoot(id);
      const evidence = String(body.evidence ?? body.detail ?? '').slice(0, 500);
      const result = wrap(() => reviveNode(store, dagRun, nodeId, body.reason, { evidence, at: now() }));
      const dir = path.join(root, 'dag-commands');
      try {
        mkdirSync(dir, { recursive: true });
        writeAudit(dir, `${now()}-${dagRun.runId}-revive-${seg(String(nodeId))}.json`, JSON.stringify({
          command: 'revive', rootRunId: id, nodeId: String(nodeId), reason: body.reason, evidence,
          at: new Date(now()).toISOString(),
        }, null, 2));
      } catch (error) {
        log(`[dag] revive 审计写入失败（复活待办已落盘但无审计留痕）：rootRunId=${id} nodeId=${nodeId}：${error.message}`);
      }
      return result;
    },
    async slotRelease(id, slotRaw, body = {}) {
      const rootRun = getRoot(id);
      const slot = typeof slotRaw === 'number' ? slotRaw : /^[1-9][0-9]*$/.test(String(slotRaw)) ? Number(slotRaw) : NaN;
      if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) throw new DagServiceError(`slot 只能是 1-${MAX_SLOTS}`);
      const all = store.listRuns();
      const holder = all.find(r => belongsToRoot(r, rootRun, all) && r.slot === slot && !isTerminal(r.status));
      if (!holder) throw new DagServiceError(`槽位 ${slot} 没有活跃 run，无需释放`, 404);
      const hub = (await hubEvidence({ run: holder })) || {};
      const evidence = { now: now(), workerOnline: hub.workerOnline, offlineSince: hub.offlineSince, processGroupVerified: body.processGroupVerified === true };
      const decision = store.evaluateSlotRelease(holder, evidence);
      if (!decision.allowed) throw new DagServiceError(`slot-release 被拒绝：${decision.reason}（fail closed）`, 409);
      // 释放成功后再写审计文件：被拒绝/失败的释放不留下“已执行”的假审计；控制器据此把 Hub run 标 abandoned。
      const released = wrap(() => store.releaseSlot(holder.runId, evidence));
      // 槽位已经释放，审计写失败（磁盘满/只读）不能把已执行动作回成 5xx——否则调用方重试会得到 404。
      // 留一行日志标出「已释放但无审计」，由运维据 runId 补核。
      const dir = path.join(root, 'dag-commands');
      try {
        mkdirSync(dir, { recursive: true });
        writeAudit(dir, `${now()}-${holder.runId}-slot-${slot}.json`, JSON.stringify({
          command: 'slot-release', rootRunId: id, runId: holder.runId, slot, evidence, note: String(body.note || '').slice(0, 500), at: new Date(now()).toISOString(),
        }, null, 2));
      } catch (error) {
        log(`[dag] slot-release 审计写入失败（槽位已释放但无审计留痕，请据 runId 补核）：rootRunId=${id} runId=${holder.runId} slot=${slot}：${error.message}`);
      }
      return released;
    },
  };
}
