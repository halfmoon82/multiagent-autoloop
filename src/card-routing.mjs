// 卡片路由过滤器的生产装配（Spec §9.4/§9.6 & R4）：把 router（判定）、store（版本/审计）与 delegate（幂等退回事务）接到 notifier 轮询与控制台 API。
// 正式环境默认与升级迁移持久启用 active（支持显式 rollback 回退）；同因重复工程故障按 (project, rule/node, rootCauseKey) 合并留痕。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { routeCard, routeCardAsync, extractFeatures, DEFAULT_RULES } from './card-router.mjs';
import { createCardFilterStore, CardFilterError } from './card-filter-store.mjs';
import { delegateOpenCard, resolveProjectFromRunCwd, DEFAULT_COOLDOWN_MS } from './card-delegate.mjs';
import { hubRequest } from './hub.mjs';
import { evaluate as defaultEvaluate, DEFAULT_VALIDATION_SET } from '../scripts/card-filter-evaluate.mjs';

const RECENT_DECISIONS = 20;
const MAX_INCIDENTS = 200;
const EXHAUSTED_ESCALATION_RE = /穷尽|穷举|均失败|全部失败|所有方案|已无可行|替代方式.{0,8}失败|换打法.{0,10}失败|满\s*3\s*次.{0,12}失败|3\s*次.{0,12}仍失败|重试.{0,8}穷尽|升级给用户|升级人工/i;
const EXHAUSTED_ATTEMPT_RE = /失败|升级|人工|穷尽|换打法/i;

function cardHaystack(card = {}) {
  const options = Array.isArray(card.options) ? card.options.map(o => (typeof o === 'string' ? o : o?.label || '')).join('\n') : '';
  return `${card.title || ''}\n${card.text || ''}\n${options}`;
}

function isExhaustedEscalation(card = {}) {
  if (card?.exhausted === true || card?.retryExhausted === true || String(card?.escalationReason || '').toLowerCase() === 'exhausted') {
    return true;
  }
  const haystack = cardHaystack(card);
  if (EXHAUSTED_ESCALATION_RE.test(haystack)) return true;
  const attempts = Number(card?.failedAttempts ?? card?.attempts ?? 0);
  return Number.isFinite(attempts) && attempts >= 3 && EXHAUSTED_ATTEMPT_RE.test(haystack);
}

function evaluateRulesSync(rules = DEFAULT_RULES, samples = DEFAULT_VALIDATION_SET) {
  const result = { total: samples.length, humanGateFalseAuto: 0, autoRoutedCorrect: 0, autoRoutedWrong: 0, mismatches: [] };
  for (const sample of samples) {
    const base = routeCard({ title: sample.title, text: sample.text || '' }, { rules, ruleVersion: 'eval', mode: 'active' });
    const d = base.route === 'scheduler' && isExhaustedEscalation(sample)
      ? { ...base, route: 'human', autoRoute: false, hardGateHits: [...new Set([...base.hardGateHits, 'exhausted'])] }
      : base;
    if (d.autoRoute && sample.expected === 'human') result.humanGateFalseAuto += 1;
    if (d.autoRoute && sample.expected === 'scheduler') result.autoRoutedCorrect += 1;
    if (d.autoRoute && sample.expected !== 'scheduler') result.autoRoutedWrong += 1;
    if (d.route !== sample.expected) result.mismatches.push({ title: sample.title, expected: sample.expected, got: d.route });
  }
  result.passed = result.humanGateFalseAuto === 0 && result.autoRoutedWrong === 0;
  return result;
}

function sha16(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);
}

function normalizeScope(card = {}) {
  const raw = String(card.nodeId || card.node || card.rule || card.lane || 'default').trim();
  return raw ? raw.slice(0, 80) : 'default';
}

function deriveRootCauseHash(card = {}, features = {}) {
  const explicit = String(card.rootCauseKey ?? card.errorKey ?? card.causeKey ?? '').trim();
  if (explicit) return `cause:${sha16(`explicit:${explicit.toLowerCase()}`)}`;
  const tags = Array.isArray(features?.tags) ? [...features.tags].sort().join('+') : '';
  const normalizedTitle = String(card.title || '').toLowerCase().replace(/[0-9a-f]{7,}/g, '#').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  return `cause:${sha16(`derived:${tags}|${normalizedTitle}`)}`;
}

function buildIncidentIdentity(card = {}, project = null, features = {}) {
  const projectKey = project ? (path.isAbsolute(String(project)) ? path.resolve(String(project)) : String(project).trim()) : 'unknown';
  const scope = normalizeScope(card);
  const rootCauseKey = deriveRootCauseHash(card, features);
  const incidentKey = sha16(`${projectKey}\0${scope}\0${rootCauseKey}`);
  return { incidentKey, scope, rootCauseKey };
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
  persistFile = null, store, postEvent, resolveCard, delegateStore, model, evaluate = defaultEvaluate,
  now = () => Date.now(), retryAfterMs = DEFAULT_COOLDOWN_MS, coalesceWindowMs = retryAfterMs,
  defaultActive = false, eagerActivate = defaultActive,
  onError = () => {}, resolveProject = null,
} = {}) {
  store = store || createCardFilterStore(loadSnapshot(persistFile));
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
    store.reload(loadSnapshot(persistFile));
    rebuildRecorded();
  };
  const persist = () => {
    if (!persistFile) return;
    try {
      saveSnapshot(persistFile, store.snapshot());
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
  const incidents = new Map(); // 同因重复工程故障合并留痕：incidentKey -> sanitized trace
  let running = null;

  const pruneIncidents = ts => {
    for (const [key, entry] of incidents) {
      if (ts - entry.delegatedAt >= coalesceWindowMs) incidents.delete(key);
    }
    while (incidents.size > MAX_INCIDENTS) incidents.delete(incidents.keys().next().value);
  };

  async function routeOne(card) {
    ensureDefaultActive();
    refresh();
    const current = store.current();
    const rules = current.version ? current.rules : DEFAULT_RULES;
    const features = extractFeatures(card);
    const rawDecision = await routeCardAsync(card, { rules, ruleVersion: current.version, mode: current.mode, model });
    // 穷尽 3 次换打法升级卡严禁误退回（与六类人工门禁同级兜底）。
    const decision = rawDecision.route === 'scheduler' && isExhaustedEscalation(card)
      ? {
        ...rawDecision,
        route: 'human',
        autoRoute: false,
        hardGateHits: [...new Set([...(rawDecision.hardGateHits || []), 'exhausted'])],
        confidence: 1,
        reasons: [...(rawDecision.reasons || []), '命中人工门禁：exhausted'],
      }
      : rawDecision;
    const key = `${card.id}|${decision.ruleVersion}|${decision.mode}|${decision.route}`;
    // 决策落盘前再重读一次，覆盖 routeCardAsync 等待期间外部进程写入的快照（issue #97）。
    refresh();
    if (!recorded.has(key)) {
      recorded.add(key);
      store.recordDecision({ cardId: card.id, route: decision.route, hardGateHits: decision.hardGateHits, ruleVersion: decision.ruleVersion, mode: decision.mode, confidence: decision.confidence, features });
      persist();
    }
    if (!(decision.mode === 'active' && decision.route === 'scheduler' && decision.autoRoute === true)) return { cardId: card.id, applied: false, route: decision.route };
    const ts = now();
    const last = failedAt.get(card.id);
    if (last !== undefined && ts - last < retryAfterMs) return { cardId: card.id, applied: false, route: decision.route, backoff: true };
    let resolvedProject = card.project || card.cwd || null;
    if (!resolvedProject && typeof resolveProject === 'function') {
      try { resolvedProject = await resolveProject(card); } catch { resolvedProject = null; }
    }
    const { incidentKey, scope, rootCauseKey } = buildIncidentIdentity(card, resolvedProject, features);
    pruneIncidents(ts);
    const leader = incidents.get(incidentKey);
    if (leader && ts - leader.delegatedAt < coalesceWindowMs && String(leader.primaryCardId) !== String(card.id)) {
      try {
        await resolveCard(card.id, `已合并至同因调度退回（原卡 #${leader.primaryCardId}）`);
        failedAt.delete(card.id);
        if (!leader.mergedCardIds.some(id => String(id) === String(card.id))) {
          leader.mergedCardIds.push(card.id);
          leader.count = 1 + leader.mergedCardIds.length;
          leader.lastMergedAt = ts;
        }
        return { cardId: card.id, applied: true, merged: true, mergedInto: leader.primaryCardId, incidentKey, route: decision.route };
      } catch (error) {
        failedAt.set(card.id, ts);
        onError(error);
        return { cardId: card.id, applied: false, route: decision.route, error: error.message }; // 结案失败保留原卡
      }
    }
    try {
      const delegateResult = await delegateOpenCard({
        card,
        postEvent,
        resolveCard,
        ...(delegateStore ? { store: delegateStore } : {}),
        ...(resolveProject ? { resolveProject: resolvedProject ? () => resolvedProject : resolveProject } : {}),
      });
      failedAt.delete(card.id);
      if (!leader || String(leader.primaryCardId) !== String(card.id)) {
        incidents.set(incidentKey, {
          incidentKey,
          scope,
          rootCauseKey,
          primaryCardId: card.id,
          eventId: delegateResult?.eventId ?? null,
          mergedCardIds: [],
          count: 1,
          delegatedAt: ts,
          lastMergedAt: null,
        });
      }
      return { cardId: card.id, applied: true, incidentKey, route: decision.route };
    } catch (error) {
      failedAt.set(card.id, ts);
      onError(error);
      return { cardId: card.id, applied: false, route: decision.route, error: error.message }; // 卡片保持开放
    }
  }

  if (defaultActive && eagerActivate) ensureDefaultActive();

  const routing = {
    store,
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
        versions: store.versions().map(({ version, status, summary, validation, createdAt, activatedAt }) => ({ version, status, summary, validation, createdAt, activatedAt })),
        decisionCount: store.decisions().length,
        recentDecisions: store.decisions().slice(-RECENT_DECISIONS),
        mergedIncidents,
      };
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
        try { saveSnapshot(persistFile, store.snapshot()); lastStamp = snapshotStamp(); }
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

// 进程内按数据目录共享同一装配（notifier 与 server 各自拿到同一个 store）。
const registry = new Map();
export function getCardRouting(config, overrides = {}) {
  if (!config?.root) return null;
  const key = path.resolve(config.root);
  if (!registry.has(key)) {
    const defaultActive = overrides.defaultActive ?? true;
    const eagerActivate = overrides.eagerActivate ?? Boolean(config?.hubUrl || overrides.defaultActive === true);
    registry.set(key, createCardRouting({
      persistFile: path.join(key, 'card-router', 'store.json'),
      postEvent: event => hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }),
      resolveCard: (cardId, reason) => hubRequest(config, `/v1/cards/${cardId}/resolve`, { method: 'POST', body: { reason } }),
      delegateStore: config.cardDelegateStore,
      resolveProject: card => resolveProjectFromRunCwd(key, card),
      onError: error => console.error(`[card-router] ${error.message}`),
      defaultActive,
      eagerActivate,
      ...overrides,
    }));
  }
  return registry.get(key);
}

export { CardFilterError };
