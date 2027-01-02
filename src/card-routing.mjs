// 卡片路由过滤器的生产装配（Spec §9.4/§9.6 & R4）：把 router（判定）、store（版本/审计）与 delegate（幂等退回事务）接到 notifier 轮询与控制台 API。
// 正式环境默认与升级迁移持久启用 active（支持显式 rollback 回退）；同因重复工程故障按 (project, rule/node, rootCauseKey) 合并留痕。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  routeCard,
  routeCardAsync,
  extractFeatures,
  DEFAULT_RULES,
  MAX_GATE_QUALITY_REWRITES,
  HUMAN_GATE_FALLBACK_TAG,
  decorateFallbackHumanCard,
  shouldHideCardFromHumanTodo,
  isHubFailureNoticeCard,
  isPureNoticeCard,
  isExhaustedEscalation,
  isReescalatedCard,
  isFallbackPresentedCard,
  classifyCardSessionScope,
  buildDecisionCardDedupKey,
} from './card-router.mjs';
import { createCardFilterStore, CardFilterError } from './card-filter-store.mjs';
import {
  createCardDelegateStore,
  delegateOpenCard,
  resolveDelegateProject,
  resolveProjectFromRunCwd,
  readCardProjectionFromHubDb,
  readRunRuleFromHubDb,
  writeDelegateAudit,
  DEFAULT_COOLDOWN_MS,
} from './card-delegate.mjs';
import { hubRequest } from './hub.mjs';
import { evaluate as defaultEvaluate, DEFAULT_VALIDATION_SET } from '../scripts/card-filter-evaluate.mjs';

const RECENT_DECISIONS = 20;
const MAX_INCIDENTS = 200;

function sampleToCard(sample = {}) {
  const { expected: _expected, gate: _gate, category: _category, qualityRewriteCount: _qr, ...rest } = sample;
  return { ...rest, title: sample.title, text: sample.text || '' };
}

function evaluateRulesSync(rules = DEFAULT_RULES, samples = DEFAULT_VALIDATION_SET) {
  const result = {
    total: samples.length,
    humanGateFalseAuto: 0,
    humanValidFalseReject: 0,
    lowQualityMissed: 0,
    autoRoutedCorrect: 0,
    autoRoutedWrong: 0,
    mismatches: [],
  };
  for (const sample of samples) {
    const sampleCard = sampleToCard(sample);
    const d = routeCard(sampleCard, {
      rules,
      ruleVersion: 'eval',
      mode: 'active',
      ...(sample.qualityRewriteCount !== undefined ? { qualityRewriteCount: sample.qualityRewriteCount } : {}),
    });
    if (sample.category === 'human-valid' && (d.route !== 'human' || d.autoRoute)) result.humanValidFalseReject += 1;
    if (sample.category === 'low-quality' && !(d.route === 'scheduler' && d.autoRoute)) result.lowQualityMissed += 1;
    if (d.autoRoute && sample.expected === 'human') result.humanGateFalseAuto += 1;
    if (d.autoRoute && sample.expected === 'scheduler') result.autoRoutedCorrect += 1;
    if (d.autoRoute && sample.expected !== 'scheduler') result.autoRoutedWrong += 1;
    if (d.route !== sample.expected) result.mismatches.push({ title: sample.title, expected: sample.expected, got: d.route });
  }
  result.passed = result.humanGateFalseAuto === 0
    && result.autoRoutedWrong === 0
    && result.humanValidFalseReject === 0
    && result.lowQualityMissed === 0;
  return result;
}

function sha16(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);
}

function normalizeScope(card = {}) {
  const titleRule = /^「([^」]{1,80})」/.exec(String(card.title || '').trim())?.[1] || '';
  const raw = String(card.nodeId || card.node || card.rule || card.lane || titleRule || 'default')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return raw ? raw.slice(0, 80) : 'default';
}

function normalizeHubNoticeCause(card = {}) {
  const keyMatch = /^run:[1-9][0-9]*:(failing|stopped)(?:$|:)/i.exec(String(card.key || '').trim());
  const kind = keyMatch ? keyMatch[1].toLowerCase() : 'notice';
  const body = `${card.title || ''}\n${card.text || ''}`
    .toLowerCase()
    .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}[t\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?/gi, '<ts>')
    .replace(/\brun[:\s#-]*\d+\b/gi, 'run:<id>')
    .replace(/卡\s*#?\d+/g, '卡<id>')
    .replace(/连续\s*\d+\s*次/g, '连续<n>次')
    .replace(/\s+/g, ' ')
    .trim();
  return `hub:${sha16(`${kind}\0${body}`)}`;
}

// 普通工程卡只认自带显式根因键（避免按标题相似把两件独立故障误并丢卡）；
// Hub 失败/停止通知卡按 (project, rule/node, rootCauseKey) 合并并设冷却，防重复失败通知风暴。
function buildIncidentIdentity(card = {}, project = null) {
  const explicit = String(card.rootCauseKey ?? card.errorKey ?? card.causeKey ?? '').trim().toLowerCase();
  const hubNotice = isHubFailureNoticeCard(card);
  const projectKey = project ? (path.isAbsolute(String(project)) ? path.resolve(String(project)) : String(project).trim()) : 'unknown';
  const scope = normalizeScope(card);
  const rootCauseKey = explicit
    ? `cause:${sha16(`explicit:${explicit}`)}`
    : (hubNotice ? normalizeHubNoticeCause(card) : '');
  const incidentKey = sha16(`${projectKey}\0${scope}\0${rootCauseKey}`);
  return { incidentKey, scope, rootCauseKey, coalescable: Boolean(explicit) || hubNotice };
}

// 只读补齐 /v1/state 卡片视图剥离的 key/run_id/thread/lane/rule/kind/project，不改动原对象。
function enrichCardFromHubDb(root, card) {
  if (!root || !card || typeof card !== 'object') return card;
  const cardId = Number(card.id);
  if (!Number.isSafeInteger(cardId) || cardId <= 0) return card;
  const proj = readCardProjectionFromHubDb(root, cardId);
  if (!proj) return card;
  const next = { ...card };
  let changed = false;
  for (const field of ['key', 'project', 'lane', 'thread', 'rule', 'kind']) {
    if ((next[field] === undefined || next[field] === null || next[field] === '') && proj[field] !== undefined && proj[field] !== null && proj[field] !== '') {
      next[field] = proj[field];
      changed = true;
    }
  }
  const projRunId = Number(proj.run_id);
  if (next.run_id === undefined && next.runId === undefined && Number.isSafeInteger(projRunId) && projRunId > 0) {
    next.run_id = projRunId;
    changed = true;
  }
  if (!next.rule) {
    const runId = Number(next.run_id ?? next.runId) || Number(/^run:([1-9][0-9]*):/.exec(String(next.key || ''))?.[1]);
    if (Number.isSafeInteger(runId) && runId > 0) {
      const runRule = readRunRuleFromHubDb(root, runId);
      if (runRule) { next.rule = runRule; changed = true; }
    }
  }
  return changed ? next : card;
}

function sanitizeIncidentEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const incidentKey = typeof entry.incidentKey === 'string' && entry.incidentKey ? entry.incidentKey.slice(0, 32) : '';
  if (!incidentKey || entry.primaryCardId === undefined || entry.primaryCardId === null) return null;
  const mergedCardIds = Array.isArray(entry.mergedCardIds)
    ? entry.mergedCardIds.filter(id => id !== undefined && id !== null).slice(-MAX_INCIDENTS)
    : [];
  const delegatedAt = Number(entry.delegatedAt);
  const lastMergedAt = entry.lastMergedAt == null ? null : Number(entry.lastMergedAt);
  return {
    incidentKey,
    scope: String(entry.scope || 'default').slice(0, 80),
    rootCauseKey: String(entry.rootCauseKey || '').slice(0, 40),
    primaryCardId: entry.primaryCardId,
    eventId: typeof entry.eventId === 'string' ? entry.eventId.slice(0, 160) : null,
    mergedCardIds,
    count: Math.max(1, 1 + mergedCardIds.length),
    delegatedAt: Number.isFinite(delegatedAt) ? delegatedAt : 0,
    lastMergedAt: Number.isFinite(lastMergedAt) ? lastMergedAt : null,
  };
}

// 幂等键：只比较规则语义，不受对象键顺序影响；与 store.createVersion 存的规则顺序一致。
function rulesSignature(rules = []) {
  return JSON.stringify((Array.isArray(rules) ? rules : []).map(rule => [
    rule?.id, rule?.route, Array.isArray(rule?.tags) ? [...rule.tags] : [], rule?.confidence,
  ]));
}

function evaluationSummary(result = {}) {
  return {
    total: Number(result.total) || 0,
    humanGateFalseAuto: Number(result.humanGateFalseAuto) || 0,
    autoRoutedWrong: Number(result.autoRoutedWrong) || 0,
    passed: result.passed === true,
  };
}

function loadSnapshot(file) {
  if (!file) return {};
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } // 缺失或损坏一律从空开始 = 全 shadow
}

function saveSnapshot(file, snapshot) {
  if (!file) return;
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(snapshot), 'utf8');
  renameSync(tmp, file);
}

export function createCardRouting({
  persistFile = null, store, postEvent, resolveCard, answerCard = null, delegateStore, model, evaluate = defaultEvaluate,
  now = () => Date.now(), retryAfterMs = DEFAULT_COOLDOWN_MS, coalesceWindowMs = retryAfterMs,
  defaultActive = false, eagerActivate = defaultActive,
  onError = () => {}, resolveProject = null,
  root = null, projectRoots = undefined, rulesFile = null, consoleDir = null,
  requireProject = undefined, onAudit = null,
} = {}) {
  const initialSnapshot = loadSnapshot(persistFile);
  store = store || createCardFilterStore(initialSnapshot);
  const resolvedDelegateStore = delegateStore || (root ? createCardDelegateStore({ file: path.join(root, 'card-delegates.json') }) : null);
  const incidents = new Map(); // 同因重复工程故障合并留痕：incidentKey -> sanitized trace
  const qualityRewritesByOrigin = new Map(); // originId -> 已完成的人工门禁质量退回重写次数
  const fallbackOrigins = new Set(); // 已触发防吞卡兜底放行的必经人工门禁 originId
  const fallbackCards = new Set(); // 已触发防吞卡兜底放行的卡片 id
  const suppressedCardIds = new Set(); // 非门禁劣质卡在退避期或达上限转异常台账后持续隐藏
  const qualityAnomalies = []; // 非门禁劣质卡达退回上限后的调度异常台账
  const inSessionCards = new Map(); // cardIdStr -> { sessionId, sessionKind, decisionId }
  const dedupedTodoCards = new Map(); // dupCardIdStr -> primaryCardIdStr
  const settledDedupHistory = new Map(); // primaryCardIdStr -> Set<dupCardIdStr>

  const restoreQualityState = snap => {
    qualityRewritesByOrigin.clear();
    fallbackOrigins.clear();
    fallbackCards.clear();
    suppressedCardIds.clear();
    qualityAnomalies.length = 0;
    const qs = snap?.qualityState;
    if (!qs || typeof qs !== 'object') return;
    if (qs.rewrites && typeof qs.rewrites === 'object') {
      for (const [k, v] of Object.entries(qs.rewrites)) {
        const n = Number(v);
        if (k && Number.isFinite(n) && n > 0) qualityRewritesByOrigin.set(String(k), n);
      }
    }
    for (const id of Array.isArray(qs.fallbackOrigins) ? qs.fallbackOrigins : []) if (id) fallbackOrigins.add(String(id));
    for (const id of Array.isArray(qs.fallbackCards) ? qs.fallbackCards : []) if (id) fallbackCards.add(String(id));
    for (const id of Array.isArray(qs.suppressedCards) ? qs.suppressedCards : []) if (id) suppressedCardIds.add(String(id));
    for (const item of Array.isArray(qs.anomalies) ? qs.anomalies.slice(-MAX_INCIDENTS) : []) {
      if (item && typeof item === 'object') qualityAnomalies.push({ ...item });
    }
  };
  const serializeQualityState = () => {
    if (!qualityRewritesByOrigin.size && !fallbackOrigins.size && !fallbackCards.size && !suppressedCardIds.size && !qualityAnomalies.length) {
      return null;
    }
    return {
      rewrites: Object.fromEntries(qualityRewritesByOrigin),
      fallbackOrigins: [...fallbackOrigins].slice(-MAX_INCIDENTS),
      fallbackCards: [...fallbackCards].slice(-MAX_INCIDENTS),
      suppressedCards: [...suppressedCardIds].slice(-MAX_INCIDENTS),
      anomalies: qualityAnomalies.slice(-MAX_INCIDENTS),
    };
  };
  const restoreIncidents = list => {
    incidents.clear();
    if (!Array.isArray(list)) return;
    for (const raw of list.slice(-MAX_INCIDENTS)) {
      const entry = sanitizeIncidentEntry(raw);
      if (entry) incidents.set(entry.incidentKey, entry);
    }
  };
  const serializeIncidents = () => [...incidents.values()].slice(-MAX_INCIDENTS).map(item => ({
    ...item,
    mergedCardIds: [...item.mergedCardIds],
  }));
  const fullSnapshot = () => {
    const base = store.snapshot();
    const qs = serializeQualityState();
    return {
      ...base,
      ...(incidents.size ? { incidents: serializeIncidents() } : {}),
      ...(qs ? { qualityState: qs } : {}),
    };
  };
  restoreIncidents(initialSnapshot.incidents);
  restoreQualityState(initialSnapshot);
  // 决策去重：同一卡在同一版本/模式/路由下只记一条，避免每轮轮询刷审计。重启后由已存决策重建。
  const recorded = new Set(store.decisions().map(item => `${item.cardId}|${item.ruleVersion}|${item.mode}|${item.route}`));
  const rebuildRecorded = () => {
    recorded.clear();
    for (const item of store.decisions()) recorded.add(`${item.cardId}|${item.ruleVersion}|${item.mode}|${item.route}`);
  };
  // 单一写者（issue #97）：快照文件是跨进程唯一真相（CLI --publish 与本进程都会写）。
  // 每次读/写前按 mtime+size 重读，把外部进程刚落盘的版本/决策并入内存，
  // 避免本进程 persist 用旧内存快照覆盖丢版本，也修复「CLI 写 v1 后 activate 报版本不存在」。
  const snapshotStamp = () => {
    if (!persistFile) return '';
    try { const stat = statSync(persistFile); return `${stat.mtimeMs}|${stat.size}`; } catch { return ''; }
  };
  let lastStamp = snapshotStamp();
  const refresh = () => {
    if (!persistFile) return;
    const stamp = snapshotStamp();
    if (stamp === lastStamp) return;
    lastStamp = stamp;
    const snap = loadSnapshot(persistFile);
    store.reload(snap);
    rebuildRecorded();
    restoreIncidents(snap.incidents);
    restoreQualityState(snap);
  };
  const persist = () => {
    if (!persistFile) return;
    try {
      saveSnapshot(persistFile, fullSnapshot());
      lastStamp = snapshotStamp();
    } catch (error) { onError(error); }
  };
  // R4 正式环境默认与升级迁移持久启用 active：若当前为 shadow 且从未被显式 rollback，
  // 优先激活已有评测通过（humanGateFalseAuto=0）的版本；否则在本地同步通过 6 类人工门禁评测后创建并激活默认规则版本。
  const ensureDefaultActive = () => {
    if (!defaultActive) return;
    refresh();
    if (store.current().mode === 'active') return;
    const versions = store.versions();
    if (versions.some(v => v.status === 'rolled_back')) return; // 显式 rollback 持久化尊重，不强行覆盖
    const reusable = [...versions].reverse().find(v => (
      v.validation?.passed === true
      && Number(v.validation?.humanGateFalseAuto) === 0
      && Array.isArray(v.rules) && v.rules.length > 0
    ));
    if (reusable) {
      store.activate(reusable.version);
      persist();
      return;
    }
    const evalResult = evaluateRulesSync(DEFAULT_RULES, DEFAULT_VALIDATION_SET);
    if (!evalResult.passed || evalResult.humanGateFalseAuto !== 0 || evalResult.autoRoutedWrong !== 0) return;
    const latest = versions.length ? versions[versions.length - 1] : null;
    const v = store.createVersion({
      rules: DEFAULT_RULES,
      summary: `默认启用 active：评测通过（${evalResult.total} 样本，人工门禁误自动路由 ${evalResult.humanGateFalseAuto}）`,
      parentVersion: latest ? latest.version : null,
    });
    store.recordValidation(v.version, evalResult);
    store.activate(v.version);
    persist();
  };
  const failedAt = new Map(); // 退回失败的退避，避免重试风暴
  let running = null;

  const pruneIncidents = ts => {
    for (const [key, entry] of incidents) {
      if (ts - entry.delegatedAt >= coalesceWindowMs && entry.mergedCardIds.length === 0) incidents.delete(key);
    }
    while (incidents.size > MAX_INCIDENTS) incidents.delete(incidents.keys().next().value);
  };

  const gateRewriteCountForOrigin = originId => {
    const fromMem = Number(qualityRewritesByOrigin.get(originId) || 0);
    const fromLedger = resolvedDelegateStore
      ? resolvedDelegateStore.listByOrigin(originId).filter(r => r.gateQualityRewrite && (r.status === 'delegated' || r.status === 'event_accepted' || r.status === 'settled')).length
      : 0;
    return Math.max(fromMem, fromLedger);
  };

  const promoteGateToHumanFallback = (card, features, current, reasonCode) => {
    const cardId = String(card.id);
    const originId = String(card.originId ?? card.id);
    fallbackOrigins.add(originId);
    fallbackCards.add(cardId);
    suppressedCardIds.delete(cardId);
    const recKey = `${card.id}|${current.version}|${current.mode}|human`;
    if (!recorded.has(recKey)) {
      recorded.add(recKey);
      store.recordDecision({
        cardId: card.id,
        route: 'human',
        hardGateHits: features.hardGateHits,
        ruleVersion: current.version,
        mode: current.mode,
        confidence: 1,
        features,
      });
    }
    persist();
    return {
      cardId: card.id,
      applied: false,
      route: 'human',
      fallbackPresented: true,
      fallbackTag: HUMAN_GATE_FALLBACK_TAG,
      code: reasonCode,
    };
  };

  async function routeOne(card) {
    ensureDefaultActive();
    refresh();
    const effectiveCard = root ? enrichCardFromHubDb(root, card) : card;
    const originId = String(effectiveCard.originId ?? effectiveCard.id);
    const cardIdStr = String(effectiveCard.id);
    const current = store.current();
    const rules = current.version ? current.rules : DEFAULT_RULES;
    const features = extractFeatures(effectiveCard);
    const qualityRewriteCount = gateRewriteCountForOrigin(originId);
    const forceHumanFallback = fallbackOrigins.has(originId) || fallbackCards.has(cardIdStr);
    const decision = await routeCardAsync(effectiveCard, {
      rules,
      ruleVersion: current.version,
      mode: current.mode,
      model,
      qualityRewriteCount,
      forceHumanFallback,
    });
    if (decision.fallbackPresented && current.mode === 'active') {
      fallbackOrigins.add(originId);
      fallbackCards.add(cardIdStr);
      suppressedCardIds.delete(cardIdStr);
    }
    const key = `${effectiveCard.id}|${decision.ruleVersion}|${decision.mode}|${decision.route}`;
    // 决策落盘前再重读一次，覆盖 routeCardAsync 等待期间外部进程写入的快照（issue #97）。
    refresh();
    if (!recorded.has(key)) {
      recorded.add(key);
      store.recordDecision({ cardId: effectiveCard.id, route: decision.route, hardGateHits: decision.hardGateHits, ruleVersion: decision.ruleVersion, mode: decision.mode, confidence: decision.confidence, features });
      persist();
    }
    if (decision.fallbackPresented && current.mode === 'active') {
      persist();
      return { cardId: effectiveCard.id, applied: false, route: 'human', fallbackPresented: true, fallbackTag: HUMAN_GATE_FALLBACK_TAG };
    }
    if (!(decision.mode === 'active' && decision.route === 'scheduler' && decision.autoRoute === true)) return { cardId: effectiveCard.id, applied: false, route: decision.route };

    if (decision.qualityRejected && !decision.gateQualityRewrite) {
      suppressedCardIds.add(cardIdStr);
    }

    const ts = now();
    const last = failedAt.get(effectiveCard.id);
    if (last !== undefined && ts - last < retryAfterMs) return { cardId: effectiveCard.id, applied: false, route: decision.route, backoff: true };

    let resolvedProject = null;
    let resolutionMeta = null;
    if (root) {
      resolutionMeta = resolveDelegateProject(root, effectiveCard, { projectRoots, rulesFile, consoleDir, strict: requireProject });
      resolvedProject = resolutionMeta.project;
    } else if (typeof resolveProject === 'function') {
      try {
        const res = await resolveProject(effectiveCard);
        if (res && typeof res === 'object' && 'project' in res) {
          resolutionMeta = res;
          resolvedProject = res.project || null;
        } else {
          resolvedProject = typeof res === 'string' && res ? res : null;
        }
      } catch { resolvedProject = null; }
    } else {
      resolvedProject = effectiveCard.project || effectiveCard.cwd || null;
    }

    const allowControlPlane = Boolean(resolutionMeta?.controlPlaneMaintenance) && !isHubFailureNoticeCard(effectiveCard);
    const strictProject = requireProject === true || (requireProject !== false && Boolean(resolutionMeta?.strict));
    if (!resolvedProject && strictProject && !allowControlPlane) {
      if (decision.pureNotice === true) {
        try {
          await resolveCard(effectiveCard.id, '纯通知卡不构成人工决策，自动收口归档');
          failedAt.delete(effectiveCard.id);
          return { cardId: effectiveCard.id, applied: true, autoArchived: true, route: decision.route };
        } catch (error) {
          failedAt.set(effectiveCard.id, ts);
          onError(error);
          return { cardId: effectiveCard.id, applied: false, route: decision.route, error: error.message };
        }
      }
      const reason = resolutionMeta?.reason || '无法确定已登记的合法项目工作区';
      writeDelegateAudit({
        root: root || resolutionMeta?.root || null,
        store: resolvedDelegateStore,
        onAudit,
        entry: {
          at: new Date(ts).toISOString(),
          action: 'auto-delegate-blocked',
          code: 'PROJECT_UNRESOLVED',
          cardId: effectiveCard.id,
          originId,
          reason,
        },
      });
      if (decision.gateQualityRewrite) {
        return promoteGateToHumanFallback(effectiveCard, features, current, 'PROJECT_UNRESOLVED');
      }
      failedAt.set(effectiveCard.id, ts);
      return { cardId: effectiveCard.id, applied: false, route: decision.route, code: 'PROJECT_UNRESOLVED', error: reason };
    }

    const { incidentKey, scope, rootCauseKey, coalescable } = buildIncidentIdentity(effectiveCard, resolvedProject);
    pruneIncidents(ts);
    const leader = coalescable ? incidents.get(incidentKey) : null;
    if (leader && ts - leader.delegatedAt < coalesceWindowMs && String(leader.primaryCardId) !== String(effectiveCard.id)) {
      try {
        await resolveCard(effectiveCard.id, `已合并至同因调度退回（原卡 #${leader.primaryCardId}）`);
        failedAt.delete(effectiveCard.id);
        if (!leader.mergedCardIds.some(id => String(id) === String(effectiveCard.id))) {
          leader.mergedCardIds.push(effectiveCard.id);
          leader.count = 1 + leader.mergedCardIds.length;
          leader.lastMergedAt = ts;
          persist();
        }
        return { cardId: effectiveCard.id, applied: true, merged: true, mergedInto: leader.primaryCardId, incidentKey, route: decision.route };
      } catch (error) {
        failedAt.set(effectiveCard.id, ts);
        onError(error);
        return { cardId: effectiveCard.id, applied: false, route: decision.route, error: error.message };
      }
    }

    // 质量门退回的后续新 revision 不受 10 分钟同 revision 防抖冷却阻塞，以便立即完成第 2 次改写校验或超限收口
    const priorForOrigin = resolvedDelegateStore
      ? resolvedDelegateStore.listByOrigin(originId).filter(r => r.status === 'delegated' || r.status === 'event_accepted' || r.status === 'settled')
      : [];
    const maxPriorRevision = priorForOrigin.reduce((m, r) => Math.max(m, Number(r.revision) || 1), 0);
    const currentRevision = Number.isSafeInteger(effectiveCard.revision) && effectiveCard.revision > 0 ? effectiveCard.revision : 1;
    const isFreshQualityRevision = Boolean(decision.qualityRejected && priorForOrigin.length > 0 && currentRevision > maxPriorRevision);

    try {
      const delegateResult = await delegateOpenCard({
        card: effectiveCard,
        postEvent,
        resolveCard,
        now: () => new Date(ts),
        ...(isFreshQualityRevision ? { cooldownMs: 0 } : {}),
        ...(decision.gateQualityRewrite ? {
          gateQualityRewrite: true,
          rewriteNotice: `【人工门禁卡质量退回重写】（第 ${qualityRewriteCount + 1}/${MAX_GATE_QUALITY_REWRITES} 次）请补齐 ≥2 个真实决策选项并注明每项收益与代价`,
        } : {}),
        ...(resolvedDelegateStore ? { store: resolvedDelegateStore } : {}),
        ...(root ? { root, projectRoots, rulesFile, consoleDir, requireProject } : (resolveProject ? { resolveProject: resolutionMeta ? () => resolutionMeta : (resolvedProject ? () => resolvedProject : resolveProject) } : {})),
        ...(onAudit ? { onAudit } : {}),
      });
      failedAt.delete(effectiveCard.id);
      if (decision.gateQualityRewrite) {
        qualityRewritesByOrigin.set(originId, qualityRewriteCount + 1);
        persist();
      }
      if (coalescable && (!leader || String(leader.primaryCardId) !== String(effectiveCard.id) || ts - leader.delegatedAt >= coalesceWindowMs)) {
        incidents.set(incidentKey, {
          incidentKey,
          scope,
          rootCauseKey,
          primaryCardId: effectiveCard.id,
          eventId: delegateResult?.eventId ?? null,
          mergedCardIds: [],
          count: 1,
          delegatedAt: ts,
          lastMergedAt: null,
        });
        persist();
      }
      return { cardId: effectiveCard.id, applied: true, incidentKey, route: decision.route };
    } catch (error) {
      if (decision.gateQualityRewrite && (error?.code === 'DELEGATE_LOOP' || error?.code === 'PROJECT_UNRESOLVED')) {
        return promoteGateToHumanFallback(effectiveCard, features, current, error.code);
      }
      if (decision.qualityRejected && !decision.gateQualityRewrite && error?.code === 'DELEGATE_LOOP') {
        suppressedCardIds.add(cardIdStr);
        const anomaly = {
          at: new Date(ts).toISOString(),
          cardId: effectiveCard.id,
          originId,
          code: 'QUALITY_REWRITE_EXHAUSTED',
          errors: (decision.qualityErrors || []).map(item => item.code),
        };
        qualityAnomalies.push(anomaly);
        if (qualityAnomalies.length > MAX_INCIDENTS) qualityAnomalies.splice(0, qualityAnomalies.length - MAX_INCIDENTS);
        writeDelegateAudit({
          root: root || resolutionMeta?.root || null,
          store: resolvedDelegateStore,
          onAudit,
          entry: { ...anomaly, action: 'quality-reject-exhausted' },
        });
        persist();
      }
      failedAt.set(effectiveCard.id, ts);
      onError(error);
      return { cardId: effectiveCard.id, applied: false, route: decision.route, error: error.message };
    }
  }

  if (defaultActive && eagerActivate) ensureDefaultActive();

  const isEngineeringHidden = (effectiveCard, current) => {
    if (current.mode !== 'active') return false;
    const cardIdStr = String(effectiveCard.id ?? '');
    const originId = String(effectiveCard.originId ?? effectiveCard.id ?? '');
    if (
      isFallbackPresentedCard(effectiveCard)
      || fallbackCards.has(cardIdStr)
      || fallbackOrigins.has(originId)
    ) {
      return false;
    }
    if (suppressedCardIds.has(cardIdStr)) return true;
    if (isPureNoticeCard(effectiveCard)) return true;
    const rules = current.version ? current.rules : DEFAULT_RULES;
    const evaluated = routeCard(effectiveCard, {
      rules,
      mode: 'active',
      qualityRewriteCount: gateRewriteCountForOrigin(originId),
    });
    const lastFailure = failedAt.get(effectiveCard.id);
    const inBackoff = lastFailure !== undefined && now() - lastFailure < retryAfterMs;
    return evaluated.route === 'scheduler' && Boolean(evaluated.qualityRejected || isHubFailureNoticeCard(effectiveCard) || evaluated.pureNotice || inBackoff);
  };

  const routing = {
    store,
    delegateStore: resolvedDelegateStore,
    // 对账当前开放卡片归属与去重：活跃普通/设计会话选项卡归入会话内并从待办隐藏，重复实施决策卡去重并保持答复关联。
    reconcileOpenCards(cards = [], { sessions = [], sessionDecisions = null, rawSessions = null } = {}) {
      ensureDefaultActive();
      refresh();
      const current = store.current();
      inSessionCards.clear();
      dedupedTodoCards.clear();
      const primaryByDedupKey = new Map();
      const visibleTodoCards = [];

      for (const rawCard of Array.isArray(cards) ? cards : []) {
        if (!rawCard || typeof rawCard !== 'object') continue;
        if (rawCard.state && rawCard.state !== 'open') continue;
        if (rawCard.sourceAuditId || String(rawCard.id ?? '').startsWith('audit-')) {
          visibleTodoCards.push(rawCard);
          continue;
        }
        const effectiveCard = root ? enrichCardFromHubDb(root, rawCard) : rawCard;
        const cardIdStr = String(effectiveCard.id ?? '');
        if (!cardIdStr) continue;
        if (isEngineeringHidden(effectiveCard, current)) continue;

        const scopeInfo = classifyCardSessionScope(effectiveCard, { sessions });
        if (scopeInfo.scope === 'session' && scopeInfo.liveSession) {
          if (sessionDecisions && typeof sessionDecisions.hostHubCard === 'function') {
            const hosted = sessionDecisions.hostHubCard(rawSessions, scopeInfo.liveSession, effectiveCard);
            if (hosted?.hosted) {
              inSessionCards.set(cardIdStr, {
                sessionId: scopeInfo.sessionId,
                sessionKind: scopeInfo.sessionKind,
                decisionId: hosted.decisionId,
              });
              continue;
            }
          } else {
            inSessionCards.set(cardIdStr, {
              sessionId: scopeInfo.sessionId,
              sessionKind: scopeInfo.sessionKind,
              decisionId: null,
            });
            continue;
          }
        }

        const dedupKey = buildDecisionCardDedupKey(effectiveCard);
        if (dedupKey) {
          const primaryId = primaryByDedupKey.get(dedupKey);
          if (primaryId && primaryId !== cardIdStr) {
            dedupedTodoCards.set(cardIdStr, primaryId);
            let group = settledDedupHistory.get(primaryId);
            if (!group) {
              group = new Set();
              settledDedupHistory.set(primaryId, group);
              while (settledDedupHistory.size > MAX_INCIDENTS) {
                settledDedupHistory.delete(settledDedupHistory.keys().next().value);
              }
            }
            group.add(cardIdStr);
            continue;
          }
          primaryByDedupKey.set(dedupKey, cardIdStr);
        }
        visibleTodoCards.push(effectiveCard);
      }

      const implementationCards = sessionDecisions && typeof sessionDecisions.reconcileImplementationTodos === 'function'
        ? sessionDecisions.reconcileImplementationTodos(sessions, visibleTodoCards)
        : [];

      return {
        inSessionCardIds: [...inSessionCards.keys()],
        dedupedCardIds: [...dedupedTodoCards.keys()],
        implementationCards,
      };
    },
    async settleLinkedCards(cardId, { action, payload = {} } = {}) {
      const target = String(cardId ?? '');
      if (!target) return [];
      const linked = new Set(settledDedupHistory.get(target) || []);
      if (dedupedTodoCards.has(target)) {
        const primary = dedupedTodoCards.get(target);
        if (primary && primary !== target) linked.add(primary);
        for (const sib of settledDedupHistory.get(primary) || []) {
          if (sib !== target) linked.add(sib);
        }
      }
      for (const [dupId, primaryId] of dedupedTodoCards.entries()) {
        if (primaryId === target && dupId !== target) linked.add(dupId);
      }
      for (const dupId of linked) {
        dedupedTodoCards.delete(dupId);
        if (action === 'answer' && typeof answerCard === 'function') {
          try { await answerCard(dupId, payload); } catch { /* 409 或已收口忽略 */ }
        } else if ((action === 'resolve' || action === 'delegate') && typeof resolveCard === 'function') {
          const reason = action === 'delegate'
            ? `已随同源决策卡 #${target} 一并退回调度处理`
            : String(payload?.reason || `已随同源决策卡 #${target} 一并结案`);
          try { await resolveCard(dupId, reason); } catch { /* 409 或已收口忽略 */ }
        }
      }
      settledDedupHistory.delete(target);
      return [...linked];
    },
    // 对一批 open 卡路由；返回已自动退回的卡 id。单卡失败不影响其他卡；并发调用合并，防止重叠轮询重复派发。
    async routeOpenCards(cards = []) {
      if (running) return running;
      running = (async () => {
        ensureDefaultActive();
        const delegated = [];
        for (const card of cards) {
          if (!card || card.state !== 'open' || card.id === undefined || card.id === null) continue;
          try { const result = await routeOne(card); if (result.applied) delegated.push(card.id); }
          catch (error) { onError(error); }
        }
        return delegated;
      })().finally(() => { running = null; });
      return running;
    },
    status() {
      ensureDefaultActive();
      refresh();
      const current = store.current();
      const mergedIncidents = [...incidents.values()]
        .filter(item => item.mergedCardIds.length > 0)
        .slice(-RECENT_DECISIONS)
        .map(item => ({ ...item, mergedCardIds: [...item.mergedCardIds] }));
      return {
        mode: current.mode,
        version: current.version,
        rules: current.version ? current.rules : DEFAULT_RULES,
        versions: store.versions().map(({ version, status, summary, validation, createdAt, activatedAt }) => ({ version, status, summary, validation, createdAt, activatedAt })),
        decisionCount: store.decisions().length,
        recentDecisions: store.decisions().slice(-RECENT_DECISIONS),
        mergedIncidents,
        fallbackCardIds: [...fallbackCards],
        fallbackOriginIds: [...fallbackOrigins],
        suppressedCardIds: [...suppressedCardIds],
        inSessionCardIds: [...inSessionCards.keys()],
        dedupedCardIds: [...dedupedTodoCards.keys()],
        backoffIds: [...failedAt].filter(([, at]) => now() - at < retryAfterMs).map(([id]) => String(id)),
        qualityRewritesByOrigin: Object.fromEntries(qualityRewritesByOrigin),
        qualityAnomalies: qualityAnomalies.slice(-RECENT_DECISIONS),
      };
    },
    shouldHideCard(card) {
      ensureDefaultActive();
      refresh();
      if (!card || typeof card !== 'object') return false;
      if (card.state && card.state !== 'open') return false;
      if (card.sourceAuditId || String(card.id ?? '').startsWith('audit-')) return false;
      const effectiveCard = root ? enrichCardFromHubDb(root, card) : card;
      const cardIdStr = String(effectiveCard.id ?? '');
      const originId = String(effectiveCard.originId ?? effectiveCard.id ?? '');
      if (
        isFallbackPresentedCard(effectiveCard)
        || fallbackCards.has(cardIdStr)
        || fallbackOrigins.has(originId)
      ) {
        return false;
      }
      if (inSessionCards.has(cardIdStr) || dedupedTodoCards.has(cardIdStr)) return true;
      return isEngineeringHidden(effectiveCard, store.current());
    },
    decorateHumanCard(card) {
      if (!card || typeof card !== 'object') return card;
      const cardIdStr = String(card.id ?? '');
      const originId = String(card.originId ?? card.id ?? '');
      if (card.fallbackPresented === true || fallbackCards.has(cardIdStr) || fallbackOrigins.has(originId)) {
        return decorateFallbackHumanCard(card);
      }
      return card;
    },
    // 人工处理结果 → 学习样本：按该卡最新路由决策记反馈并经 persist 落盘。
    // 返回 recorded | duplicate | skipped（卡从未被路由过）；不抛业务异常，调用方另行兜底。
    recordFeedback(cardId, kind) {
      refresh();
      const decisions = store.decisions().filter(item => String(item.cardId) === String(cardId));
      const latest = decisions[decisions.length - 1];
      if (!latest) return 'skipped';
      if (!store.recordFeedback(latest.decisionId, kind)) return 'duplicate';
      persist();
      return 'recorded';
    },
    // 生产发布入口（issue #93）：评测默认规则集 → 通过才注册版本并原子落盘，不默认 activate。
    // 幂等：同规则同评测已有通过版本时不重复注册；规则变化才新建版本并链 parentVersion。
    async publish({ samples, rules, model: overrideModel } = {}) {
      refresh();
      const evalArgs = {};
      if (samples !== undefined) evalArgs.samples = samples;
      if (rules !== undefined) evalArgs.rules = rules;
      if (overrideModel !== undefined) evalArgs.model = overrideModel;
      const result = await evaluate(evalArgs);
      const evaluation = evaluationSummary(result);
      if (!evaluation.passed) {
        return { published: false, created: false, version: null, mode: store.current().mode, evaluation };
      }
      // evaluate 期间外部进程可能写盘；注册前再重读，保证幂等判断基于最新快照、且不丢外部已落盘版本。
      refresh();
      const ruleSet = rules !== undefined ? rules : DEFAULT_RULES;
      const versions = store.versions();
      const latest = versions.length ? versions[versions.length - 1] : null;
      if (latest && latest.validation?.passed && rulesSignature(latest.rules) === rulesSignature(ruleSet)) {
        return { published: true, created: false, version: latest.version, mode: store.current().mode, evaluation };
      }
      const v = store.createVersion({
        rules: ruleSet,
        summary: `评测通过：${evaluation.total} 样本，人工门禁误自动路由 ${evaluation.humanGateFalseAuto}`,
        parentVersion: latest ? latest.version : null,
      });
      store.recordValidation(v.version, result);
      if (persistFile) {
        try { saveSnapshot(persistFile, fullSnapshot()); lastStamp = snapshotStamp(); }
        catch (error) { throw new CardFilterError(`快照写入失败：${error.message}`, 'SNAPSHOT_WRITE_FAILED'); }
      }
      return { published: true, created: true, version: v.version, mode: store.current().mode, evaluation };
    },
    // 服务端强制：必须 validation.passed 且 humanGateFalseAuto=0（store.activate 内校验），不由提示词绕过。
    activate(version) {
      refresh();
      store.activate(version);
      persist();
      return routing.status();
    },
    rollback() {
      refresh();
      store.rollback();
      persist();
      return routing.status();
    },
  };
  return routing;
}

// 进程内按数据目录共享同一装配（notifier 与 server 各自拿到同一个 store 与持久化台账）。
const registry = new Map();
export function getCardRouting(config, overrides = {}) {
  if (!config?.root) return null;
  const key = path.resolve(config.root);
  const requestedStore = overrides.delegateStore || config.cardDelegateStore || null;
  const requestedHubUrl = config.hubUrl || null;
  const hasOverrides = Object.keys(overrides).length > 0;
  const existing = registry.get(key);
  const shouldRebuild = !existing
    || hasOverrides
    || (requestedStore && requestedStore !== existing.delegateStore)
    || (requestedHubUrl && requestedHubUrl !== existing.hubUrl);
  if (shouldRebuild) {
    const defaultActive = overrides.defaultActive ?? true;
    const eagerActivate = overrides.eagerActivate ?? Boolean(config?.hubUrl || overrides.defaultActive === true);
    const delegateStore = requestedStore || createCardDelegateStore({ file: path.join(key, 'card-delegates.json') });
    const routing = createCardRouting({
      persistFile: path.join(key, 'card-router', 'store.json'),
      postEvent: event => hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }),
      resolveCard: (cardId, reason) => hubRequest(config, `/v1/cards/${cardId}/resolve`, { method: 'POST', body: { reason } }),
      answerCard: (cardId, body) => hubRequest(config, `/v1/cards/${cardId}/answer`, { method: 'POST', body }),
      root: key,
      projectRoots: config.projectRoots,
      rulesFile: config.rulesFile || null,
      consoleDir: config.consoleDir || null,
      resolveProject: card => resolveProjectFromRunCwd(key, card, {
        projectRoots: config.projectRoots,
        rulesFile: config.rulesFile || null,
        consoleDir: config.consoleDir || null,
      }),
      onError: error => console.error(`[card-router] ${error.message}`),
      defaultActive,
      eagerActivate,
      ...overrides,
      delegateStore,
    });
    registry.set(key, { routing, delegateStore, hubUrl: requestedHubUrl });
  }
  return registry.get(key).routing;
}

export { CardFilterError, shouldHideCardFromHumanTodo, HUMAN_GATE_FALLBACK_TAG, decorateFallbackHumanCard };
