// 真·整条链累计（Token 与计费）：Hub 的 lines.totals.usage 只是当日窗口（tally 按
// dayStart 过滤），直接当"累计"会把今日误标为全程。本模块翻页读取 /v1/state 的 runs
// 历史（?before=<id> 向前翻，runs 只增不删），把每条规则已完成轮次自报的 usage 累加进
// <root>/chain-usage.json 台账。关键纪律：
//   - 只计已开始且已终态的轮次（有 finishedAt，且 claimedAt 或 usage 存在），与中台
//     §6.2 spending 判据一致；从未开跑就取消的轮次不计轮数，同时清出 pending/unsettled。
//   - 实报费用 cost 与 Codex 官价 officialCost 分账；缺少两者时记录 missingCostRounds，不用零冒充上报。
//   - counted 去重：重复读取、翻页重叠、并发路由共享扫描都不会重复计费。
//   - 回填游标单调：resumeCursor 只往更深（更小 id）推进，逐页落盘。阶段一被预算截断
//     或在前沿停止时，阶段二从"最深未扫描点"续翻，绝不因为前沿页都已见就跳过尾部历史。
//   - 未翻到底的结果带 backfillPending，链与项目两处界面都如实标注"历史补全中"，
//     不把部分覆盖冒充全量；稳态（已到底 + 前沿停止）不写游标、不闪标注。
//   - 观察到的未完成轮次先阻塞前沿直至其完成；超过 24h 转入不阻塞的 unsettled（中台
//     把 queued/claimed/unknown 并入首页，其完成后照样补计）；unsettled 有上限，超出
//     只累计 unresolvedRounds 计数，不静默丢账。
//   - 扫描调度与结果缓存分离：nextScanAt 只由真实扫描推进，本地重建结果绝不续期，
//     否则双路由签名乒乓会把台账永久冻结在首扫那一刻。
//   - 中台故障在本模块内折成 null（调用方回退规则行今日窗口），不把面板打成 502；
//     故障进入退避，退避期内零中台请求，但仍按已落盘台账重建当前签名下的结果。
// Codex 官价估算只进入独立字段，不覆盖 Hub 实报费用。
import { readFileSync, writeFileSync, renameSync, unlinkSync, statSync } from 'node:fs';
import path from 'node:path';
import { closeSharedHubDb, createUsageRunsReader } from './hub-usage-db.mjs';
import { chainRuleNames } from './serial-progress.mjs';
import { withStateLockAsync, DetourError } from './detour.mjs';
import { readRuleOptions } from './rules.mjs';
import { NO_MODEL_ADAPTERS } from './dag-service.mjs';
import { isOptStageAgent } from './opt-chain.mjs';
import { addBilling, collectUnpricedReasons } from '../mobile/src/core/billing.mjs';
import { attemptIndex } from './official-cost.mjs';
import { hasMeasuredUsage, normalizeProjectRoot, projectChainBilling } from './usage-settlement.mjs';

export const LEDGER_FILE = 'chain-usage.json';
const LEDGER_VERSION = 4;
const BILLING_STATES = ['subscription', 'priced', 'unavailable', 'unknown'];
const LEGACY_VERSIONS = new Set([1, 2, 3]);
const REFRESH_TTL_MS = 30000;
const BACKFILL_STEP_MS = 5000;   // 未到底时两次深翻之间的最小间隔
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const UNSETTLED_MAX = 500;
// 陈旧未完成轮次的定向核实：它们完成后可能已掉出首页窗口（中台只把 active 轮次并入
// 首页），不主动去捞就永久漏计。按 ?before=<id+1> 精确捞回该轮次补计，每轮限额，
// 捞不完的留在册里下轮继续（不丢账）。
const FAILURE_BACKOFF_MS = 60000;
const NODE_SUBJECTS_MAX = 100;   // 每条规则最多记多少个 subject 的最近一轮（单链节点数远小于此）

const isNum = value => typeof value === 'number' && Number.isFinite(value);
const cleaned = value => String(value ?? '').trim();
const baseName = value => {
  const text = cleaned(value).replace(/[\\/]+$/, '');
  return text.split(/[\\/]/).pop() || text;
};
const parseTime = value => {
  const at = Date.parse(value || '');
  return Number.isNaN(at) ? null : at;
};
// allowZero=true 用于 TTL/退避这类"0 表示不缓存"的语义；页数、上限类必须为正整数。
const numEnv = (name, fallback, { allowZero = false } = {}) => {
  const raw = Number(process.env[name]);
  if (process.env[name] === undefined || !Number.isFinite(raw)) return fallback;
  if (allowZero ? raw >= 0 : Number.isSafeInteger(raw) && raw > 0) return raw;
  return fallback;
};

const emptyEntry = () => ({ counted: [], pending: [], unsettled: [], unresolved: 0, input: 0, output: 0, cost: 0, costReported: false, officialCost: 0, officialCostReported: false, officialCostByRun: {}, billing: {}, billingByRun: {}, rounds: 0, missingCostRounds: 0, missingByAgent: {} });

export function ledgerPath(root) { return path.join(root, LEDGER_FILE); }

const idList = value => (Array.isArray(value) ? value.filter(isNum) : []);
function pendingList(value, fallbackSince) {
  if (!Array.isArray(value)) return [];
  const nowIso = new Date().toISOString();
  return value
    .map(item => {
      if (isNum(item)) return { id: item, since: fallbackSince || nowIso };
      if (isNum(item?.id)) return { id: item.id, since: typeof item.since === 'string' && parseTime(item.since) !== null ? item.since : fallbackSince || nowIso };
      return null;
    })
    .filter(Boolean);
}

function validEntry(value) {
  return value && typeof value === 'object'
    && Array.isArray(value.counted) && value.counted.every(isNum);
}

function validNodes(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const [rule, byNode] of Object.entries(value)) {
    if (!byNode || typeof byNode !== 'object') continue;
    for (const [nodeId, round] of Object.entries(byNode)) {
      if (!isNum(round?.id)) continue;
      (out[rule] ||= {})[nodeId] = { id: round.id, agent: cleaned(round.agent), state: cleaned(round.state), usage: round.usage && typeof round.usage === 'object' && !Array.isArray(round.usage) ? round.usage : null };
    }
  }
  return out;
}


// 老台账没有水位时，从**已入账**的轮次号推出起点，避免从头重放历史（重放会重算已记过的轮次）。
// 只有 counted / billingByRun 算已入账：pending/unsettled 是未结轮次，nodes 还含在跑轮次，
// 它们只能出现在窗口内、不能抬高水位——按全体最大值取会把「已入账最大号」到「未结最大号」
// 之间的轮次永久挤出读取窗口（升级即漏计，pending 也永不清账）。
// 也不能把它们往窗口里拽到底：水位压到早已读过的号以下，会重放超出 counted 去重窗口的历史轮次，
// 变成重复计费；落在前沿之后的未结轮次留在 unsettled 里按「待核实」如实呈现。
function inferWatermark(ledger) {
  let max = -1;
  for (const entry of Object.values(ledger?.rules || {})) {
    for (const id of entry?.counted || []) if (isNum(id) && id > max) max = id;
    for (const key of Object.keys(entry?.billingByRun || {})) { const id = Number(key); if (isNum(id) && id > max) max = id; }
  }
  if (max >= 0) return max;
  // 一笔都没入账时没有重放风险：从最早的在册未结轮次之前起读，保证它落在窗口内。
  let floor = null;
  for (const entry of Object.values(ledger?.rules || {})) {
    for (const item of entry?.pending || []) { const id = Number(item?.id ?? item); if (isNum(id) && (floor === null || id < floor)) floor = id; }
    for (const id of entry?.unsettled || []) if (isNum(id) && (floor === null || id < floor)) floor = id;
  }
  return floor === null ? -1 : floor - 1;
}

export function readLedger(root) {
  // nodes：{ [规则]: { [节点 id]: { id, agent, state, usage } } }——串行节点自己的最近一轮（触发事件 subject = 节点 id）。
  // nodesTracked：台账从建账起就在记节点；老台账（建账时还没这个字段）需要额外补翻一遍历史，nodesCursor 是补翻断点。
  const blank = { version: LEDGER_VERSION, rules: {}, projects: {}, complete: false, watermark: null, updatedAt: null, nodes: {}, nodesTracked: true, nodesCursor: null };
  if (!root) return blank;
  let data;
  try { data = JSON.parse(readFileSync(ledgerPath(root), 'utf8')); }
  catch { return blank; }
  if (!data || typeof data !== 'object') return blank;
  if (data.version !== LEDGER_VERSION && !LEGACY_VERSIONS.has(data.version)) return blank;
  if (data.version < 3 && Object.values(data.rules || {}).some(entry => Array.isArray(entry?.counted) && entry.counted.length)) return blank;
  // V3 has no per-round contributions outside its bounded dedupe list. A delta
  // migration there could double-count raw charges; replay only those ledgers.
  if (data.version === 3 && Object.values(data.rules || {}).some(entry => entry?.rounds > entry?.counted?.length)) {
    return { ...blank, projects: data.projects || {} };
  }
  const updatedAt = typeof data.updatedAt === 'string' ? data.updatedAt : null;
  // 规则名→项目 的历史映射（#88）：规则改名/删除后，旧条目的历史仍能归到原项目，不再落「未识别」。
  const projects = {};
  for (const [name, project] of Object.entries(data.projects && typeof data.projects === 'object' ? data.projects : {})) {
    const key = cleaned(name); const value = cleaned(project);
    if (key && value) projects[key] = value;
  }
  const rules = {};
  let droppedEntry = false;
  for (const [name, entry] of Object.entries(data.rules || {})) {
    if (!validEntry(entry)) {
      // 整条判废：其 id 尽量出 seen，并强制把台账降级为"未到底"。
      // 只剔 id 不降级是不够的：坏数据里剔不动的深 id 依旧会被前沿判定当成已覆盖，
      // 结果静默漏计还宣称已到底。降级后会走历史回填，缺口自己补回来。
      droppedEntry = true;
      continue;
    }
    // 旧台账只记了缺费用总数，没记是哪个执行者：无法剔除不需要模型的轮次，整本作废重翻一遍历史
    // （费用、Token 由 Hub 历史重新累加，结果不变；翻完前界面如实标「历史补全中」）。
    if ((entry.missingCostRounds || 0) > 0 && (!entry.missingByAgent || typeof entry.missingByAgent !== 'object')) return blank;
    rules[cleaned(name)] = {
      ...emptyEntry(),
      ...entry,
      // Older aggregates cannot establish billing mode. Preserve their raw totals;
      // replace one unknown per historical round as its Hub evidence is revisited.
      ...(data.version < 4 ? { billing: { unknown: entry.rounds || 0 }, officialCost: 0, officialCostReported: false } : {}),
      counted: idList(entry.counted),
      pending: pendingList(entry.pending, updatedAt),
      unsettled: idList(entry.unsettled),
      unresolved: isNum(entry.unresolved) ? entry.unresolved : 0,
      missingByAgent: entry.missingByAgent && typeof entry.missingByAgent === 'object' ? entry.missingByAgent : {},
      officialCostByRun: entry.officialCostByRun && typeof entry.officialCostByRun === 'object' ? entry.officialCostByRun : {},
    };
  }
  return {
    ...blank,
    projects,
    rules,
    complete: droppedEntry ? false : (data.version >= 3 && data.complete === true),
    watermark: isNum(data.watermark) ? data.watermark : null,
    updatedAt,
    nodes: validNodes(data.nodes),
    nodesTracked: data.version >= 4 && data.nodesTracked === true,
    nodesCursor: data.version >= 4 && isNum(data.nodesCursor) ? data.nodesCursor : null,
  };
}

function persistLedger(root, ledger) {
  const tmp = `${ledgerPath(root)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ ...ledger, version: LEDGER_VERSION, updatedAt: new Date().toISOString() }));
    renameSync(tmp, ledgerPath(root));
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* tmp 可能根本没建成 */ }
    throw error;
  }
}

// 链词干零命中时回退到项目归属规则（未被其他链词干认领），与 public/status-sections.mjs 同口径。
export function resolveChainRules(chain, rules, allChains) {
  const names = chainRuleNames(chain?.sourceFile, rules);
  if (names.length) return names;
  const claimed = new Set();
  for (const other of allChains || []) {
    if (other === chain) continue;
    for (const name of chainRuleNames(other?.sourceFile, rules)) claimed.add(name);
  }
  const rawProject = cleaned(chain?.project);
  if (!rawProject || rawProject === '未识别') return [];
  const byRoot = rawProject.includes('/') || rawProject.includes('\\');
  const targetKey = byRoot ? normalizeProjectRoot(rawProject) : baseName(rawProject);
  return rules
    .filter(rule => (byRoot ? normalizeProjectRoot(rule?.cwd) : baseName(rule?.cwd)) === targetKey && !claimed.has(rule.name))
    .map(rule => rule.name);
}

const chainNodeIds = chain => new Set([...(chain?.order || []), ...(chain?.nodes || []).map(node => node?.id)].map(cleaned).filter(Boolean));

// 缺费用轮次只算「跑模型却没读到费用」的：不需要模型的通道（command 等）本来就没有费用可报。
// 台账按执行者记 missingByAgent，展示时再按当前规则里的通道类型排除，规则改了也不用重翻历史。
const missingOf = (acc, noModelAgents) => {
  const byAgent = acc.missingByAgent || {};
  let skipped = 0;
  for (const [agent, count] of Object.entries(byAgent)) if (isNoModelAgentId(agent, { noModelAgents })) skipped += count;
  return Math.max(acc.missingCostRounds - skipped, 0);
};

const totalsOf = (acc, backfillPending, noModelAgents = new Set()) => {
  const hasBilling = BILLING_STATES.some(state => acc.billing?.[state] > 0);
  const billing = hasBilling ? { ...acc.billing } : null;
  if (billing && !(billing.unavailable > 0)) delete billing.unpricedReasons;
  if (billing && Array.isArray(billing.unpricedReasons)) billing.unpricedReasons = [...billing.unpricedReasons];
  const totals = {
    ...(billing ? { billing } : {}),
    input: acc.input,
    output: acc.output,
    tokens: acc.input + acc.output,
    cost: acc.costReported ? acc.cost : null,
    officialCost: acc.officialCostReported ? acc.officialCost : null,
    rounds: acc.rounds,
    missingCostRounds: missingOf(acc, noModelAgents),
    unresolvedRounds: acc.unresolved,
  };
  return backfillPending ? { ...totals, backfillPending: true } : totals;
};

const sumEntries = (entries, backfillPending, noModelAgents) => {
  const acc = emptyEntry();
  for (const entry of entries) {
    addBilling(acc, entry.billing);
    acc.input += entry.input; acc.output += entry.output; acc.cost += entry.cost;
    acc.costReported = acc.costReported || entry.costReported;
    acc.officialCost += entry.officialCost;
    acc.officialCostReported = acc.officialCostReported || entry.officialCostReported;
    acc.rounds += entry.rounds;
    acc.missingCostRounds += missingOf(entry, noModelAgents || new Set());
    acc.unresolved += entry.unresolved || 0;
  }
  return totalsOf(acc, backfillPending);
};

// shortcut: 单 config 最多缓存 16 组输入签名投影（LRU 淘汰），覆盖常规多路由及规则/链微调；路由变体大增时再调大。
const PROJECTION_CACHE_MAX = 16;
const projectionCache = new WeakMap(); // config → { stamp, snapshot, projections: Map<signature, result> }
const nextScanAt = new WeakMap();      // config → 下一次允许真实扫描的时刻（只由真实扫描推进）
const inFlight = new WeakMap();        // config → { promise, signature }

function buildResult({ rules, chains, entries, projects = {}, backfillPending, nodes = {}, noModelAgents = new Set() }) {
  const byRule = new Map();
  for (const name of Object.keys(entries)) byRule.set(name, totalsOf(entries[name], backfillPending, noModelAgents));
  const byChain = new Map();
  // 每条链的节点最近一轮：链的各规则里同一节点取轮次号最大的那轮。
  const nodesByChain = new Map();
  for (const chain of chains || []) {
    const names = resolveChainRules(chain, rules, chains);
    if (names.length) byChain.set(chain.sourceFile, sumEntries(names.map(name => entries[name] || emptyEntry()), backfillPending, noModelAgents));
    const ids = chainNodeIds(chain);
    const out = {};
    for (const name of names) {
      for (const [nodeId, round] of Object.entries(nodes[name] || {})) {
        if (ids.has(nodeId) && (!out[nodeId] || out[nodeId].id < round.id)) out[nodeId] = { ...round };
      }
    }
    nodesByChain.set(chain.sourceFile, out);
  }
  const byProject = new Map();
  // 历史映射在前、现役规则覆盖在后：改名后旧名仍归原项目，新名按当前归属（按规范化项目根路径建账）。
  const projectOf = new Map(Object.entries(projects || {}).map(([name, cwd]) => [name, normalizeProjectRoot(cwd)]));
  for (const rule of rules) projectOf.set(rule.name, normalizeProjectRoot(rule?.cwd));
  const groups = new Map();
  for (const name of Object.keys(entries)) {
    const key = projectOf.get(name) || '未识别';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entries[name]);
  }
  for (const [key, list] of groups) byProject.set(key, sumEntries(list, backfillPending, noModelAgents));
  return { byRule, byChain, byProject, nodesByChain, projects: projects || {} };
}

// 内置无模型纯脚本执行者（巡检/扫描/动作路由）；opt-chain-stage-* 真实调用大模型，绝不归入无模型。
export const BUILTIN_NO_MODEL_AGENTS = Object.freeze(new Set([
  'sched-action',
  'opt-chain-sweep',
  'pr-review-sweep',
  'dag-stall-scan',
  'dag-stall-sweep',
  'chain-closeout',
  'chain-closeout-sweep',
  'quota-scan',
  'session-closeout-scan',
  'detour-verify',
  'detour-probe',
  'hub-guardian',
]));
const BUILTIN_NO_MODEL_PATTERNS = [
  /^pr-dispatch-router-[a-f0-9]+$/i,
  /^(?:dag-stall|chain-closeout|pr-review|opt-chain)-(?:scan|sweep)$/i,
];

export function isBuiltinNoModelAgentId(agentId) {
  const id = cleaned(agentId);
  if (!id || isOptStageAgent(id)) return false;
  return BUILTIN_NO_MODEL_AGENTS.has(id) || BUILTIN_NO_MODEL_PATTERNS.some(pattern => pattern.test(id));
}

function lookupAgentMeta(agents, id) {
  if (!agents || !id) return null;
  if (Array.isArray(agents)) return agents.find(item => cleaned(item?.id) === id) || null;
  if (typeof agents === 'object' && Object.hasOwn(agents, id)) return agents[id];
  return null;
}

export function isNoModelAgentId(agentId, { agents = null, noModelAgents = null } = {}) {
  const id = cleaned(agentId);
  if (!id) return false;
  const agent = lookupAgentMeta(agents, id);
  // 真实调模型的 opt-chain-stage-* 即使在 rules.json 里挂 use:'command' 也绝不判为无模型。
  if (isOptStageAgent(id, agent)) return false;
  const adapter = cleaned(agent?.adapter || agent?.use).toLowerCase();
  if (adapter) return NO_MODEL_ADAPTERS.has(adapter);
  if (noModelAgents instanceof Set && noModelAgents.has(id)) return true;
  if (Array.isArray(noModelAgents) && noModelAgents.includes(id)) return true;
  return isBuiltinNoModelAgentId(id);
}

function readAgentEntries(config, agents = null) {
  if (Array.isArray(agents)) return agents.map(agent => [cleaned(agent?.id), agent]);
  if (agents && typeof agents === 'object') return Object.entries(agents).map(([id, agent]) => [cleaned(id), agent]);
  if (config?.rulesFile) {
    try {
      const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
      if (raw?.agents && typeof raw.agents === 'object' && !Array.isArray(raw.agents)) {
        return Object.entries(raw.agents).map(([id, agent]) => [cleaned(id), agent]);
      }
    } catch { /* 回退 readRuleOptions */ }
  }
  try {
    return (readRuleOptions(config).agents || []).map(agent => [cleaned(agent?.id), agent]);
  } catch { return []; }
}

// 当前规则里不跑模型的执行者（use==='command' 等无模型通道 + 内置巡检/扫描/路由脚本）；
// 显式排除真实调用大模型的 opt-chain-stage-*（即使挂 use:'command'），防止误杀。
export function noModelAgentsOf(config, agents = null) {
  const out = new Set(BUILTIN_NO_MODEL_AGENTS);
  for (const [id, agent] of readAgentEntries(config, agents)) {
    if (!id) continue;
    if (isOptStageAgent(id, agent)) { out.delete(id); continue; }
    const adapter = cleaned(agent?.adapter || agent?.use).toLowerCase();
    if (NO_MODEL_ADAPTERS.has(adapter)) out.add(id);
    else if (adapter) out.delete(id);
  }
  return out;
}

const resolveNoModelAgents = (config, noModelAgents) => {
  if (noModelAgents instanceof Set) return new Set([...noModelAgents].map(cleaned).filter(id => id && !isOptStageAgent(id)));
  if (Array.isArray(noModelAgents)) return new Set(noModelAgents.map(cleaned).filter(id => id && !isOptStageAgent(id)));
  return noModelAgentsOf(config);
};

function ledgerStamp(root) {
  try {
    const st = statSync(ledgerPath(root), { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : null;
  }
}

function projectionSignature({ rules = [], chains = [], noModelAgents = new Set() }) {
  return JSON.stringify({
    chains: (chains || []).map(chain => [
      cleaned(chain?.sourceFile),
      cleaned(chain?.project),
      [...chainNodeIds(chain)].sort(),
    ]),
    rules: (rules || []).map(rule => [
      cleaned(rule?.name),
      cleaned(rule?.cwd),
      cleaned(rule?.serial),
      Array.isArray(rule?.when?.types) ? rule.when.types.map(cleaned) : null,
      Array.isArray(rule?.emits?.types) ? rule.emits.types.map(cleaned) : null,
    ]),
    noModelAgents: [...noModelAgents].map(cleaned).filter(Boolean).sort(),
  });
}

const snapshotOfLedger = ledger => ({
  entries: ledger.rules,
  projects: ledger.projects,
  backfillPending: !ledger.complete || !ledger.nodesTracked,
  nodes: ledger.nodes,
});

function setProjection(bucket, signature, result) {
  bucket.projections.delete(signature);
  bucket.projections.set(signature, result);
  while (bucket.projections.size > PROJECTION_CACHE_MAX) {
    bucket.projections.delete(bucket.projections.keys().next().value);
  }
  return result;
}

function resetProjectionCache(config, ledger, signature, result) {
  const bucket = {
    stamp: ledgerStamp(config.root),
    snapshot: snapshotOfLedger(ledger),
    projections: new Map(),
  };
  setProjection(bucket, signature, result);
  projectionCache.set(config, bucket);
  return result;
}

// 本地按输入签名取缓存投影或按内存/磁盘台账重建：不打中台，也不推进扫描调度。
function projectFromCacheOrLedger({ config, rules, chains, signature, noModelAgents, forceReload = false }) {
  const stamp = ledgerStamp(config.root);
  let bucket = forceReload ? null : projectionCache.get(config);
  if (!bucket || stamp === null || bucket.stamp !== stamp) {
    const ledger = readLedger(config.root);
    bucket = {
      stamp: ledgerStamp(config.root),
      snapshot: snapshotOfLedger(ledger),
      projections: new Map(),
    };
    projectionCache.set(config, bucket);
  }
  if (bucket.projections.has(signature)) {
    const hit = bucket.projections.get(signature);
    bucket.projections.delete(signature);
    bucket.projections.set(signature, hit);
    return hit;
  }
  const result = buildResult({ rules, chains, ...bucket.snapshot, noModelAgents });
  return setProjection(bucket, signature, result);
}

export function refreshUsage({ config, rules = [], chains = [], noModelAgents = null, ttlMs = numEnv('CHAIN_USAGE_TTL_MS', REFRESH_TTL_MS, { allowZero: true }), backoffMs = numEnv('CHAIN_USAGE_BACKOFF_MS', FAILURE_BACKOFF_MS, { allowZero: true }) } = {}) {
  if (!config?.root) return Promise.resolve(null);
  const resolvedNoModelAgents = resolveNoModelAgents(config, noModelAgents);
  const signature = projectionSignature({ rules, chains, noModelAgents: resolvedNoModelAgents });
  const shared = inFlight.get(config);
  if (shared) {
    if (shared.signature === signature) return shared.promise;
    // 共享在途扫描的结果按发起方签名构建：本次签名不同就按新快照本地投影并缓存，
    // 不能被 project-usage 的空链结果吃掉，也不能反向覆盖调度。
    return shared.promise.then(result => (result === null ? null : projectFromCacheOrLedger({ config, rules, chains, signature, noModelAgents: resolvedNoModelAgents })));
  }
  if (Date.now() < (nextScanAt.get(config) || 0)) {
    return Promise.resolve(projectFromCacheOrLedger({ config, rules, chains, signature, noModelAgents: resolvedNoModelAgents }));
  }
  const entry = {};
  const promise = scanOnce({ config, rules, chains, signature, noModelAgents: resolvedNoModelAgents, ttlMs }).catch(error => {
    // 中台/落盘故障在本模块内折叠：路由照常 200 并回退今日窗口，不把面板打成 502。
    console.error(`[chain-usage] 台账刷新失败，${Math.round(backoffMs / 1000)}s 内不再扫描中台：${error.message}`);
    nextScanAt.set(config, Date.now() + backoffMs);
    projectionCache.delete(config);
    return projectFromCacheOrLedger({ config, rules, chains, signature, noModelAgents: resolvedNoModelAgents, forceReload: true });
  }).finally(() => { if (inFlight.get(config) === entry) inFlight.delete(config); });
  entry.promise = promise;
  entry.signature = signature;
  inFlight.set(config, entry);
  return promise;
}

async function scanOnce({ config, rules, chains, signature, noModelAgents, ttlMs }) {
  const ledger = readLedger(config.root);
  const index = config.usageProjector ? null : attemptIndex(config.root);
  const effectiveNoModelAgents = resolveNoModelAgents(config, noModelAgents);
  const projectBilling = input => config.usageProjector
    ? config.usageProjector.project({ ...input, noModelAgents: effectiveNoModelAgents }, { chain: true })
    : projectChainBilling({ ...input, config, noModelAgents: effectiveNoModelAgents, index });
  const now = Date.now();
  let pruned = false;
  const unsettledMax = numEnv('CHAIN_USAGE_UNSETTLED_MAX', UNSETTLED_MAX);
  // 台账体积上限（#88）：去重集合与每规则计费 id 只保留最近一段，避免线性增长（可经环境变量覆盖）。
  const countedMax = numEnv('CHAIN_USAGE_COUNTED_MAX', 5000);
  for (const entry of Object.values(ledger.rules)) {
    // 超时未完成轮次不再阻塞前沿：转入不阻塞的 unsettled；溢出只累计计数，不静默丢账。
    const fresh = [];
    for (const item of entry.pending) {
      const at = parseTime(item.since);
      if (at === null || now - at < PENDING_TTL_MS) fresh.push(item);
      else if (entry.unsettled.includes(item.id)) { /* 已在册 */ }
      else if (entry.unsettled.length < unsettledMax) entry.unsettled.push(item.id);
      else entry.unresolved += 1;
    }
    if (fresh.length !== entry.pending.length) { pruned = true; entry.pending = fresh; }
    else entry.pending = fresh;
  }
  const known = new Set([...Object.keys(ledger.rules), ...rules.map(rule => cleaned(rule?.name)).filter(Boolean)]);
  // 已知规则的轮次按触发事件 subject 逐个记"最近一轮"；展示时再按链规则与节点 id 过滤（buildResult），
  // 这样不依赖扫描时链是否已加载（项目用量路由不带链）、链文件晚于轮次出现或节点后加，都不用重翻历史。
  // 每条规则只留轮次号最大的 NODE_SUBJECTS_MAX 个 subject，台账体积有上限。
  const noteNode = (name, id, run, usage = run.usage) => {
    for (const event of run.events || []) {
      const nodeId = cleaned(event?.subject);
      if (!nodeId) continue;
      const byNode = ledger.nodes[name] || (ledger.nodes[name] = {});
      const prev = byNode[nodeId];
      if (prev && prev.id > id) continue;
      const next = { id, agent: cleaned(run.agent), state: cleaned(run.state), usage: usage && typeof usage === 'object' && !Array.isArray(usage) ? usage : null };
      if (prev && JSON.stringify(prev) === JSON.stringify(next)) continue;
      byNode[nodeId] = next;   // 同一轮次再次出现（跑完、被定向核实）时刷新状态与自报用量
      const keys = Object.keys(byNode);
      if (keys.length > NODE_SUBJECTS_MAX) {
        keys.sort((a, b) => byNode[a].id - byNode[b].id);
        for (const key of keys.slice(0, keys.length - NODE_SUBJECTS_MAX)) delete byNode[key];
      }
      dirty = true; wroteSinceChange = false;
    }
  };
  const entries = ledger.rules;
  let dirty = false;   // 本轮是否有需要落盘的变化（入账、在册增删、断点推进）
  let wroteSinceChange = false;
  // 每次扫描把现役规则的项目归属记进台账（只增不删）：规则将来改名/删除后历史不丢归属（#88）。
  ledger.projects = ledger.projects && typeof ledger.projects === 'object' ? ledger.projects : {};
  for (const rule of rules) {
    const name = cleaned(rule?.name); const cwd = cleaned(rule?.cwd);
    if (!name || !cwd) continue;
    if (ledger.projects[name] !== cwd) { ledger.projects[name] = cwd; dirty = true; wroteSinceChange = false; }
  }

  const views = new Map();
  const viewFor = name => {
    let view = views.get(name);
    if (!view) {
      const entry = entries[name] || (entries[name] = emptyEntry());
      view = {
        entry,
        counted: new Set(entry.counted),
        pending: new Set(entry.pending.map(item => item.id)),
        unsettled: new Set(entry.unsettled),
      };
      views.set(name, view);
    }
    return view;
  };
  const settle = (view, id) => {
    let cleared = false;
    if (view.pending.has(id)) { view.entry.pending = view.entry.pending.filter(item => item.id !== id); view.pending.delete(id); cleared = true; }
    if (view.unsettled.has(id)) { view.entry.unsettled = view.entry.unsettled.filter(item => item !== id); view.unsettled.delete(id); cleared = true; }
    // 清账本身就是需要落盘的状态变化：不标脏的话同一轮次每轮重复清账、
    // 24h 后被 sweep 挤进在册名额并永久占位。
    if (cleared) { dirty = true; wroteSinceChange = false; }
  };

  const checkedBilling = new Set();
  function syncUnpricedReasons(entry) {
    delete entry.billing.unpricedReasons;
    if (!(entry.billing.unavailable > 0)) return;
    const rebuilt = { billing: {} };
    let trackedUnavailable = 0;
    for (const rec of Object.values(entry.billingByRun || {})) {
      const count = rec?.billing?.unavailable > 0 ? rec.billing.unavailable : 0;
      if (!count) continue;
      trackedUnavailable += count;
      addBilling(rebuilt, rec.billing);
    }
    if (entry.billing.unavailable > trackedUnavailable) {
      addBilling(rebuilt, { unavailable: entry.billing.unavailable - trackedUnavailable });
    }
    if (rebuilt.billing.unpricedReasons?.length) {
      entry.billing.unpricedReasons = rebuilt.billing.unpricedReasons;
    }
  }

  function recordBilling(entry, id, fields, rawCost, attempts, agent, counted) {
    const rawBilling = fields?.billing || {};
    const billing = {};
    for (const key of BILLING_STATES) {
      if (rawBilling[key] > 0) billing[key] = rawBilling[key];
    }
    if (billing.unavailable > 0) {
      const reasons = collectUnpricedReasons(fields, rawBilling);
      if (reasons.length) billing.unpricedReasons = reasons;
    }
    const amount = fields?.officialCost?.amount ?? null;
    const missing = !rawCost && Boolean(billing.unknown || billing.unavailable);
    const next = { billing, amount, missing, rawCost, attempts, agent };
    let previous = entry.billingByRun[id];
    if (!previous && counted) {
      // Version 3 contribution: raw totals already include this execution.
      previous = { billing: { unknown: 1 }, missing: !rawCost && !isNum(entry.officialCostByRun[id]) };
    }
    checkedBilling.add(id);
    if (JSON.stringify(previous) === JSON.stringify(next)) return;
    for (const key of BILLING_STATES) {
      const n = previous?.billing?.[key];
      if (!(n > 0)) continue;
      entry.billing[key] = Math.max(0, (entry.billing[key] || 0) - n);
      if (!entry.billing[key]) delete entry.billing[key];
    }
    for (const key of BILLING_STATES) {
      if (billing[key] > 0) entry.billing[key] = (entry.billing[key] || 0) + billing[key];
    }
    entry.officialCost += (amount ?? 0) - (previous?.amount ?? 0);
    entry.officialCostReported = Boolean(entry.billing.priced);
    if (!entry.officialCostReported) entry.officialCost = 0;
    delete entry.officialCostByRun[id];
    const delta = Number(missing) - Number(previous?.missing || false);
    entry.missingCostRounds = Math.max(0, entry.missingCostRounds + delta);
    if (agent && delta) entry.missingByAgent[agent] = Math.max(0, (entry.missingByAgent[agent] || 0) + delta);
    entry.billingByRun[id] = next;
    syncUnpricedReasons(entry);
    dirty = true; wroteSinceChange = false;
  }
  // 增量来源：本地中台库按轮次编号水位读取（不再走 /v1/state 翻页；实测 500 轮 9ms，一页状态查询要 5–19 秒）。
  const readRuns = typeof config.usageRuns === 'function' ? config.usageRuns : createUsageRunsReader(config.root);
  const batchSize = numEnv('CHAIN_USAGE_BATCH', 500);
  const maxRuns = numEnv('CHAIN_USAGE_MAX_RUNS', 2000);
  let watermark = isNum(ledger.watermark) ? ledger.watermark : inferWatermark(ledger);
  let persistedWatermark = watermark;
  let processed = 0;
  let caughtUp = false;
  const flush = () => {
    if (!dirty || wroteSinceChange) return;   // 稳态零写入：没有新入账就不重抄整本台账
    ledger.watermark = watermark;
    persistedWatermark = watermark;
    persistLedger(config.root, ledger);
    wroteSinceChange = true;
  };

  const processPage = async state => {
    const unique = new Map();
    for (const run of state?.runs || []) {
      const id = Number(run?.id);
      if (isNum(id) && !unique.has(id)) unique.set(id, run);
    }
    const billable = [...unique.values()].filter(run => known.has(cleaned(run.rule)));
    const projectedById = billable.length
      ? new Map((await projectBilling({ runs: billable })).map(run => [Number(run.id), run]))
      : new Map();
    for (const run of unique.values()) {
      const id = Number(run.id);
      const name = cleaned(run.rule);
      if (!known.has(name)) continue;
      const usage = run.usage && typeof run.usage === 'object' ? run.usage : null;
      const projected = projectedById.get(id);
      const projectedUsage = projected?.usage && typeof projected.usage === 'object' && !Array.isArray(projected.usage) ? projected.usage : usage;
      noteNode(name, id, run, projectedUsage);
      const view = viewFor(name);
      const entry = view.entry;
      const stateName = cleaned(run.state).toLowerCase();
      const completedState = ['done', 'completed', 'succeeded', 'nothing'].includes(stateName);
      // 与 Spec §3.2 / isSettledUsageRun 同口径：失败或取消轮次仅在产生实测用量时计入累计，避免与今日对账冲突。
      const eligibleFinished = Boolean(run.finishedAt)
        && (completedState ? Boolean(run.claimedAt || hasMeasuredUsage(projectedUsage)) : (!projected?.usageNoModel && hasMeasuredUsage(projectedUsage)));
      if (eligibleFinished) {
        const counted = view.counted.has(id) || Object.hasOwn(entry.billingByRun, id);
        recordBilling(entry, id, projectedUsage, isNum(projectedUsage?.cost), run.attempts || 1, cleaned(run.agent), counted);
        if (counted) continue;
      }
      if (view.counted.has(id)) continue;
      if (!run.finishedAt) {
        if (!view.pending.has(id) && !view.unsettled.has(id)) {
          view.entry.pending.push({ id, since: new Date().toISOString() });
          view.pending.add(id);
          dirty = true; wroteSinceChange = false;
        }
        continue;
      }
      if (!eligibleFinished) {
        // 从未开跑或失败/取消未产生实际用量：不计轮次，但要把账清干净，别让它长期占着 pending/unsettled。
        settle(view, id);
        continue;
      }
      settle(view, id);
      view.counted.add(id);
      view.entry.counted.push(id);
      // 去重 id 只保留最近一段：shortcut 上限 5000 条，中台序号回退导致回读更早历史时可能重复计数；
      // 出现该场景再升级为「计数 + 前沿游标」结构（升级前账面会如实偏高，不会静默漏账）。
      if (view.entry.counted.length > countedMax) view.entry.counted.splice(0, view.entry.counted.length - countedMax);
      view.entry.rounds += 1;
      dirty = true; wroteSinceChange = false;
      if (projectedUsage) {
        if (isNum(projectedUsage.input)) view.entry.input += projectedUsage.input;
        if (isNum(projectedUsage.output)) view.entry.output += projectedUsage.output;
        if (isNum(projectedUsage.cost)) { view.entry.cost += projectedUsage.cost; view.entry.costReported = true; }
      }
    }
  };

  if (pruned) dirty = true;
  while (processed < maxRuns) {
    const want = Math.min(batchSize, maxRuns - processed);
    let runs;
    try {
      runs = await readRuns(watermark, want);
    } catch (error) {
      // 本地库打不开/查询失败（备份替换、权限变化、运行目录指错）：此时累计是冻结的旧值，
      // 不能当成「已追平」，退回「历史补全中」；恢复后从同一水位继续补，不丢账。
      if (ledger.complete !== false) {
        ledger.complete = false;
        try { persistLedger(config.root, ledger); } catch { /* 落盘失败交给上层退避 */ }
      }
      throw error;
    }
    if (!Array.isArray(runs) || !runs.length) { caughtUp = true; break; }
    await processPage({ runs });
    // 水位只推进到「本批第一条未结束轮次」之前：在跑轮次下一轮还要再读一次（结束后刷新用量）。
    let blocked = false;
    for (const run of runs) {
      if (!run?.finishedAt) { blocked = true; break; }
      const id = Number(run?.id);
      if (isNum(id) && id > watermark) watermark = id;
    }
    if (blocked) caughtUp = true;   // 后面都是未结束轮次，本轮到此为止
    processed += runs.length;
    flush();
    if (runs.length < want) { caughtUp = true; break; }
  }

  // Historical attempts may acquire a retry/stdout or lose evidence after leaving
  // the Hub front page. Reconcile from local snapshots without refetching Hub history.
  const reconcile = [];
  for (const [name, entry] of Object.entries(entries)) {
    for (const [key, prev] of Object.entries(entry.billingByRun)) {
      const id = Number(key);
      if (!checkedBilling.has(id)) reconcile.push({ id, name, entry, prev });
    }
  }
  const reconciled = reconcile.length ? await projectBilling({
    reconcile: reconcile.map(({ id, prev }) => ({ id, billing: prev.billing, attempts: prev.attempts, agent: prev.agent })),
  }) : [];
  for (const [offset, { id, name, entry, prev }] of reconcile.entries()) {
    const fields = reconciled[offset];
    if (checkedBilling.has(id) || !fields) continue;
    recordBilling(entry, id, fields, prev.rawCost, prev.attempts, prev.agent, true);
    for (const round of Object.values(ledger.nodes[name] || {})) {
      if (round.id !== id) continue;
      const { billing, officialCost, unpricedReason, unpricedModel, ...raw } = round.usage || {};
      round.usage = { ...raw, ...fields };
    }
  }

  const wasComplete = ledger.complete === true;
  ledger.watermark = watermark;
  ledger.complete = caughtUp;
  if (caughtUp) ledger.nodesTracked = true;
  ledger.nodesCursor = null;
  const result = buildResult({ rules, chains, entries, projects: ledger.projects, backfillPending: !ledger.complete, nodes: ledger.nodes, noModelAgents: effectiveNoModelAgents });
  if (dirty || wasComplete !== caughtUp || persistedWatermark !== watermark) try {
    await withStateLockAsync(config, async () => { persistLedger(config.root, ledger); });
  } catch (error) {
    if (!(error instanceof DetourError)) throw error;
    console.error(`[chain-usage] 收尾落盘遇到状态锁，保留水位：${error.message}`);
  }
  const settled = ledger.complete;
  nextScanAt.set(config, Date.now() + (settled ? ttlMs : Math.min(ttlMs, BACKFILL_STEP_MS)));
  return resetProjectionCache(config, ledger, signature, result);
}

// 服务/进程停止时释放本目录的共享只读连接（reader 复用池，下次读取自动重开）。
export function releaseChainUsageReaders(root) {
  if (!root || typeof root !== 'string') return false;
  return closeSharedHubDb(root);
}
