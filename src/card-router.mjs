// 卡片路由过滤器（Spec §9 & 2026-12-17 §2.1.3）：只决定路由与可见性，不直接执行卡片写动作。
// 严格优先级：isHubFailureNoticeCard > HUMAN_GATES/isExhaustedEscalation（未过质量门最多改写 2 次，超限或环路兜底放行 human）> 非门禁质量门拦截退回 > 工程候选规则。
import { realDecisionOptions, validateCardQuality, hasExplicitAuthOrDeviceRequest } from './card-quality.mjs';

export { realDecisionOptions };
export const ROUTES = Object.freeze(['scheduler', 'human', 'unknown']);
export const MIN_CONFIDENCE = 0.8;
export const MAX_GATE_QUALITY_REWRITES = 2;
export const HUMAN_GATE_FALLBACK_TAG = '[系统兜底呈报：涉及必经门禁保留原卡]';

export const HUMAN_GATES = Object.freeze({
  product: ['产品功能', '功能取舍', '产品方向', '产品定位'],
  privacy: ['隐私', '个人数据', '个人信息', '手机号', '身份证'],
  finance: ['购买', '付费', '预算', '套餐', '支付', '报销', '费用'],
  external: ['对外', '发布公告', '发邮件', '客户', '公开发布'],
  credential: ['密码', '验证码', '密钥', '登录', '凭据', 'token', 'api key'],
  exhausted: ['穷举', '均失败', '全部失败', '所有方案', '已无可行'],
});

const ENGINEERING_TAGS = Object.freeze({
  'eng:test': ['测试', 'test'],
  'eng:refactor': ['重构', 'refactor'],
  'eng:build': ['构建', '编译', 'build', 'lint'],
  // '修复' 一词刻意不收进 eng:bug：产品决策卡常描述整批修复的取舍（2026-11-24 起 16 张卡被误自动退回），误拦代价高于漏拦。
  'eng:bug': ['bug', '报错', '堆栈'],
});

export const DEFAULT_RULES = Object.freeze([
  { id: 'eng-hub-notice', route: 'scheduler', tags: ['eng:hub-notice'], confidence: 0.95 },
  { id: 'eng-test', route: 'scheduler', tags: ['eng:test'], confidence: 0.9 },
  { id: 'eng-refactor', route: 'scheduler', tags: ['eng:refactor'], confidence: 0.9 },
  { id: 'eng-build', route: 'scheduler', tags: ['eng:build'], confidence: 0.9 },
  { id: 'eng-bug', route: 'scheduler', tags: ['eng:bug'], confidence: 0.85 },
]);

const HUB_FAILURE_NOTICE_KEY_RE = /^run:[1-9][0-9]*:(?:failing|stopped)(?:$|:)/i;
const HUB_FAILURE_NOTICE_TEXT_RE = /连续\s*\d+\s*次.{0,20}(?:没跑完|没跑成|自动处理.{0,12}(?:失败|报错|没跑完|没跑成))|不再自动重试|已停止自动重试|自动处理.{0,12}(?:没跑完|没跑成|停止)/i;
const EXHAUSTED_ESCALATION_RE = /穷尽|穷举|均失败|均报错|全部失败|所有方案|已无可行|替代方式.{0,12}(?:失败|报错|未解决|无法|无效|卡住)|换打法.{0,12}(?:失败|报错|未解决|无法|无效|卡住)|(?:满|累计|连续)?\s*[3-9]\s*次.{0,16}(?:失败|报错|仍失败|仍报错|未解决|未恢复|无法|换打法)|重试.{0,10}(?:穷尽|上限|用尽|耗尽)|升级给用户|升级人工|需人工介入|请求人工/i;
const EXHAUSTED_ATTEMPT_RE = /失败|报错|异常|升级|人工|穷尽|换打法|未解决|卡住/i;
const NON_EXHAUSTED_GATES = Object.entries(HUMAN_GATES).filter(([gate]) => gate !== 'exhausted');
const SESSION_THREAD_RE = /^(?:thread:(?:调度会话|设计会话|普通会话)[^:]*:|(?:scheduling|design|normal):(?!(?:card-delegate|dag):)[0-9a-zA-Z_-]+)/i;
const SESSION_RULE_RE = /^(?:调度会话|设计会话|普通会话)(?:执行)?(?:[·:\s-].*)?$/;
const THREAD_KIND_ID_RE = /(?:^|:)(normal|design|scheduling):(?!(?:card-delegate|dag):)([0-9a-zA-Z_-]+)/i;
const THREAD_ZH_KIND_RE = /^thread:(普通会话|设计会话|调度会话)/;

const hit = (haystack, words) => words.some(word => haystack.includes(word.toLowerCase()));

function cardHaystack(card = {}) {
  const options = Array.isArray(card?.options)
    ? card.options.map(o => (typeof o === 'string' ? o : o?.label || '')).join('\n')
    : '';
  return `${card?.title || ''}\n${card?.text || card?.background || ''}\n${options}`;
}

export function isReescalatedCard(card = {}) {
  return card?.reescalated === true
    || (card?.sourceCardId !== undefined && card?.sourceCardId !== null)
    || (Number(card?.revision) > 1 && card?.originId !== undefined && card?.originId !== null);
}

// 只能点「已处理」、无代价收益选项的 Hub 失败/停止通知卡（key=run:<id>:failing|stopped 等）：
// 一律转调度自愈，不得进入「待我处理」，也不得被穷尽正则直接拉给主人；只有调度重新升级（sourceCardId/revision>1）才给主人。
export function isHubFailureNoticeCard(card = {}) {
  if (!card || typeof card !== 'object') return false;
  if (isReescalatedCard(card)) return false;
  if (realDecisionOptions(card).length > 0) return false;
  const key = String(card.key || '').trim();
  if (HUB_FAILURE_NOTICE_KEY_RE.test(key)) return true;
  const title = String(card.title || '').trim();
  const text = `${title}\n${card.text || ''}`;
  if (!HUB_FAILURE_NOTICE_TEXT_RE.test(text)) return false;
  if (card.kind !== 'notice' && !/^「[^」]+」/.test(title)) return false;
  const lower = text.toLowerCase();
  return !NON_EXHAUSTED_GATES.some(([, words]) => hit(lower, words));
}

// Spec §2.4 泛化纯通知卡拦截：凡 kind==='notice' 且真实决策选项 < 2、非明确凭据/密钥/真机操作授权请求、
// 非系统兜底呈报/重新升级/穷举升级、且正文不含显式决策请求或风险信号的纯通知卡，统一转调度/自动收口归档，
// 不得进入「待我处理」与人工通知；真正的 ≥2 选项决策卡与凭据/真机硬门禁仍正常送达主人。
const PURE_NOTICE_ACTION_REQUEST_RE = /[?？]|需要|请主人|请用户|等待.{0,6}(?:主人|用户)|仍有|未恢复|丢失|失败|报错|漏洞|泄露|损坏|预算|超支|欠费|支付|扣费|账单|购买|付费|套餐|费用|报销|请确认|待确认|没跑完|已停止自动重试|异常|请排查/;
// 纯通知里的否定措辞（「无异常」「没有失败」「不需要人工处理」）会把上面的风险词误命中：先剥离否定短语再判风险词，
// 真实风险陈述（「仍有 2 项失败」「请排查异常」）不受影响。
const PURE_NOTICE_NEGATION_RE = /(?:无|没有|没|未发现|未出现|未见|不存在|零)\s*(?:任何\s*)?(?:异常|失败|报错|错误|故障|告警|漏洞|泄露|损坏|丢失|问题|风险|待决项?|待办|待处理)|(?:无需|不需要|不必|不用)\s*(?:任何\s*)?(?:人工|主人|用户)?\s*(?:处理|介入|干预|确认|操作|理会)?/g;
export function isPureNoticeCard(card = {}) {
  if (!card || typeof card !== 'object') return false;
  if (card.kind !== 'notice' || isReescalatedCard(card) || isFallbackPresentedCard(card)) return false;
  if (isHubFailureNoticeCard(card)) return false;
  if (realDecisionOptions(card).length >= 2) return false;
  if (hasExplicitAuthOrDeviceRequest(card)) return false;
  if (isExhaustedEscalation(card)) return false;
  const content = `${String(card.title || '').trim()}\n${String(card.text || '')}`;
  const denegated = content.replace(PURE_NOTICE_NEGATION_RE, ' ');
  if (PURE_NOTICE_ACTION_REQUEST_RE.test(denegated)) return false;
  return !NON_EXHAUSTED_GATES.some(([, words]) => hit(denegated.toLowerCase(), words));
}

// PR #1603 调度进度通知豁免：调度会话线程发出、标题为「无(新)待决项」或「…已复原/合并/建并派单」的纯进度通知
// 交回调度（不豁免 finance 门禁词，避免财务确认被误判；其余 kind=notice 卡走上面的泛化纯通知拦截）。
export function isSchedulingProgressNotice(card = {}) {
  if (!card || typeof card !== 'object') return false;
  if (card.kind !== 'notice' || isReescalatedCard(card) || isFallbackPresentedCard(card) || realDecisionOptions(card).length) return false;
  if (!/^scheduling:/i.test(String(card.lane || ''))) return false;
  const title = String(card.title || '').trim();
  const content = `${title}\n${String(card.text || '')}`;
  if (/[?？]|需要|请主人|请用户|等待.{0,6}(?:主人|用户)|仍有|未恢复|丢失|失败|报错|漏洞|泄露|损坏|预算|超支|欠费|支付|扣费|账单|购买/.test(content)) return false;
  if (isExhaustedEscalation(card) || NON_EXHAUSTED_GATES.some(([gate, words]) => gate !== 'finance' && hit(content.toLowerCase(), words))) return false;
  return /^(?:无(?:新)?待决项|.{1,32}已(?:复原|合并|建并派单))$/i.test(title);
}

export function isExhaustedEscalation(card = {}) {
  if (!card || typeof card !== 'object') return false;
  if (isHubFailureNoticeCard(card)) return false;
  if (
    card?.exhausted === true
    || card?.retryExhausted === true
    || (isReescalatedCard(card) && (card?.sourceCardId != null || card?.reescalated === true))
    || String(card?.escalationReason || '').toLowerCase() === 'exhausted'
  ) {
    return true;
  }
  // 否定措辞（「无需人工介入」「没有失败」）不得被当成穷尽升级信号。
  const haystack = cardHaystack(card).replace(PURE_NOTICE_NEGATION_RE, ' ');
  if (EXHAUSTED_ESCALATION_RE.test(haystack)) return true;
  const attempts = Number(card?.failedAttempts ?? card?.attempts ?? card?.retryCount ?? card?.retries ?? card?.attempt ?? 0);
  return Number.isFinite(attempts) && attempts >= 3 && EXHAUSTED_ATTEMPT_RE.test(haystack);
}

// 调度/设计/普通会话线程（thread:调度会话执行:... 等）发出且带 ≥2 个真实选项的决策卡。
export function isSessionDecisionCard(card = {}) {
  if (!card || typeof card !== 'object') return false;
  if (isHubFailureNoticeCard(card)) return false;
  if (realDecisionOptions(card).length < 2) return false;
  const threads = [card.thread, card.lane, card.sourceThread, card.sessionLane]
    .filter(value => typeof value === 'string' && value.trim());
  if (threads.some(value => SESSION_THREAD_RE.test(value.trim()))) return true;
  if (SESSION_RULE_RE.test(String(card.rule || '').trim())) return true;
  const kind = String(card.sessionKind || '').trim().toLowerCase();
  return kind === 'scheduling' || kind === 'design' || kind === 'normal';
}

export function isFallbackPresentedCard(card = {}) {
  if (!card || typeof card !== 'object') return false;
  return card.fallbackPresented === true
    || String(card.title ?? '').includes('系统兜底呈报')
    || String(card.text ?? '').includes('系统兜底呈报');
}

function normalizeQuestionForDedup(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().replace(/[?？。！!：:；;，,.\s]+$/g, '').toLowerCase();
}

// 判定卡片归属范围：
// - 活跃普通/设计会话（normal/design，未关闭、非 worker）且带 ≥2 个真实选项、非兜底呈报 → scope:'session'（只在会话内）
// - 孤儿/已关闭普通或设计会话卡、无选项/单选凭据卡、兜底卡、调度会话与 DAG/规则实施卡 → scope:'todo'（进入待我处理，绝不丢待办）
// - Hub 失败/停止通知卡 → scope:'scheduler'
export function classifyCardSessionScope(card = {}, { sessions = [] } = {}) {
  if (!card || typeof card !== 'object') {
    return { scope: 'todo', sessionKind: null, sessionId: null, liveSession: null };
  }
  if (isHubFailureNoticeCard(card)) {
    return { scope: 'scheduler', sessionKind: null, sessionId: null, liveSession: null };
  }
  if (card.sourceAuditId || String(card.id ?? '').startsWith('audit-')) {
    return { scope: 'todo', sessionKind: null, sessionId: null, liveSession: null };
  }

  let sessionKind = ['normal', 'design', 'scheduling'].includes(String(card.sessionKind || '').trim().toLowerCase())
    ? String(card.sessionKind).trim().toLowerCase()
    : null;
  let sessionId = typeof card.sessionId === 'string' && card.sessionId.trim() ? card.sessionId.trim() : null;

  const threads = [card.lane, card.thread, card.sourceThread, card.sessionLane]
    .filter(value => typeof value === 'string' && value.trim())
    .map(value => value.trim());

  for (const item of threads) {
    const match = THREAD_KIND_ID_RE.exec(item);
    if (match) {
      if (!sessionKind) sessionKind = match[1].toLowerCase();
      if (!sessionId) sessionId = match[2];
      break;
    }
    const zh = THREAD_ZH_KIND_RE.exec(item);
    if (zh && !sessionKind) {
      sessionKind = zh[1] === '普通会话' ? 'normal' : zh[1] === '设计会话' ? 'design' : 'scheduling';
    }
  }

  const ruleText = String(card.rule || '').trim();
  if (!sessionKind && ruleText) {
    if (/^普通会话(?:执行)?(?:[·:\s-].*)?$/.test(ruleText)) sessionKind = 'normal';
    else if (/^设计会话(?:执行)?(?:[·:\s-].*)?$/.test(ruleText)) sessionKind = 'design';
    else if (/^调度会话(?:执行)?(?:[·:\s-].*)?$/.test(ruleText)) sessionKind = 'scheduling';
  }

  const lane = typeof card.lane === 'string' ? card.lane.trim() : '';
  const list = Array.isArray(sessions) ? sessions : [];
  const matched = list.find(item => {
    if (!item || typeof item !== 'object' || item.workerSession) return false;
    const sid = String(item.id ?? '').trim();
    if (!sid) return false;
    if (sessionId && sid === sessionId) return true;
    if (lane && item.hubSubject && String(item.hubSubject).trim() === lane) return true;
    if (lane && (`normal:${sid}` === lane || `design:${sid}` === lane || `scheduling:${sid}` === lane)) return true;
    return false;
  }) || null;

  if (matched) {
    sessionId = String(matched.id);
    sessionKind = matched.kind || sessionKind;
  }

  const liveSession = matched && !['closing', 'closed'].includes(matched.status) ? matched : null;
  const isOptionCard = realDecisionOptions(card).length >= 2;
  const inSession = Boolean(
    liveSession
    && (sessionKind === 'normal' || sessionKind === 'design')
    && isOptionCard
    && !isFallbackPresentedCard(card),
  );

  return {
    scope: inSession ? 'session' : 'todo',
    sessionKind,
    sessionId,
    liveSession: inSession ? liveSession : null,
  };
}

function normalizeBodyForDedup(card = {}) {
  const primary = [card.text, card.detail, card.background].find(v => typeof v === 'string' && v.trim()) ?? '';
  const impact = typeof card.impact === 'string' && card.impact.trim() ? card.impact : '';
  const pNorm = normalizeQuestionForDedup(primary);
  const iNorm = normalizeQuestionForDedup(impact);
  if (pNorm && iNorm && pNorm !== iNorm) return `${pNorm}\n${iNorm}`;
  return pNorm || iNorm;
}

// 待我处理开放决策卡去重键：仅在同归属域（lane / sessionId / project / rule）且 key 相同（或两者均无 key）、标题与正文规范化后相同、真实选项一致时合并。
export function buildDecisionCardDedupKey(card = {}) {
  if (!card || typeof card !== 'object') return '';
  if (isHubFailureNoticeCard(card)) return '';
  if (card.sourceAuditId || String(card.id ?? '').startsWith('audit-')) return '';
  const scope = String(card.lane || card.sessionId || card.project || card.cwd || card.rule || 'global')
    .trim()
    .toLowerCase();
  const title = normalizeQuestionForDedup(card.title ?? card.question);
  if (!title) return '';
  const key = String(card.key ?? '').trim();
  const body = normalizeBodyForDedup(card);
  const options = realDecisionOptions(card).map(opt => opt.replace(/\s+/g, ' ').trim().toLowerCase());
  if (options.length >= 2) {
    return `${scope}\0k:${key}\0q:${title}\0t:${body}\0o:${options.join('|')}`;
  }
  if (key && !/^run:\d+:/i.test(key)) {
    return `${scope}\0k:${key}\0q:${title}\0t:${body}`;
  }
  return '';
}

// 仅对携带结构化收益/代价质量合同的卡片来源（对象 options，或显式携带 background/decisionReason/impact/recommendation/recommendationReason）启用完整收益代价质量门；
// 真实 Hub 回执模板卡片（title/text/字符串 options/recommend/about，无收益代价字段）只拦截单选或纯知晓假选项（OPTIONS_TOO_FEW），绝不误报 OPTION_BENEFIT/COST_MISSING。
export function hasBenefitCostQualityContract(card = {}, context = {}) {
  if (context?.qualityGate === false) return false;
  if (context?.enforceQualityGate === true || context?.qualityGate === true) return true;
  if (card?.qualityContract === true) return true;
  const opts = Array.isArray(card?.options) ? card.options : [];
  if (opts.some(opt => opt !== null && typeof opt === 'object')) return true;
  return card?.background !== undefined
    || card?.decisionReason !== undefined
    || card?.impact !== undefined
    || card?.recommendation !== undefined
    || card?.recommendationReason !== undefined;
}

function evaluateInboundCardQuality(card = {}, context = {}) {
  if (context?.qualityGate === false) return null;
  if (hasBenefitCostQualityContract(card, context)) {
    return { structured: true, ...validateCardQuality(card) };
  }
  if (Array.isArray(card?.options) && card.options.length > 0 && realDecisionOptions(card).length < 2) {
    return {
      structured: false,
      ok: false,
      errors: [{
        code: 'OPTIONS_TOO_FEW',
        field: 'options',
        message: '至少提供两个真实决策选项（单选或纯知晓按钮无效）',
      }],
      route: 'unknown',
    };
  }
  return null;
}

// 脱敏特征：只保留标签与门禁命中，不带原文、秘密或个人数据。
export function extractFeatures(card = {}) {
  const hubNotice = isHubFailureNoticeCard(card);
  const haystack = cardHaystack(card).toLowerCase();
  const gateHits = hubNotice
    ? []
    : Object.entries(HUMAN_GATES).filter(([, words]) => hit(haystack, words)).map(([gate]) => gate);
  if (!hubNotice && isExhaustedEscalation(card) && !gateHits.includes('exhausted')) {
    gateHits.push('exhausted');
  }
  const tags = Object.entries(ENGINEERING_TAGS).filter(([, words]) => hit(haystack, words)).map(([tag]) => tag);
  if (hubNotice) tags.push('eng:hub-notice');
  return { tags, hardGateHits: gateHits };
}

function decision(route, extra) {
  return { route, autoRoute: false, hardGateHits: [], confidence: null, reasons: [], ...extra };
}

function finalize(base, { ruleVersion, mode }) {
  const autoRoute = base.route === 'scheduler' && mode === 'active' && base.autoRoute;
  return { ...base, autoRoute, ruleVersion: ruleVersion ?? null, mode: mode === 'active' ? 'active' : 'shadow' };
}

export function decorateFallbackHumanCard(card = {}) {
  if (!card || typeof card !== 'object') return card;
  const title = String(card.title ?? '');
  const text = String(card.text ?? '');
  if (title.includes('系统兜底呈报') || text.includes('系统兜底呈报')) {
    return card.fallbackPresented ? card : { ...card, fallbackPresented: true, fallbackTag: HUMAN_GATE_FALLBACK_TAG };
  }
  return {
    ...card,
    fallbackPresented: true,
    fallbackTag: HUMAN_GATE_FALLBACK_TAG,
    text: text ? `${HUMAN_GATE_FALLBACK_TAG}\n${text}` : HUMAN_GATE_FALLBACK_TAG,
  };
}

function ruleDecision(card, features, rules, context = {}) {
  // 1) isHubFailureNoticeCard → scheduler 自愈
  if (isHubFailureNoticeCard(card)) {
    return decision('scheduler', { autoRoute: true, confidence: 0.95, reasons: ['Hub 失败/停止通知卡转调度自愈'] });
  }
  if (isSchedulingProgressNotice(card)) {
    return decision('scheduler', { autoRoute: true, confidence: 0.95, reasons: ['调度进度通知转回调度'] });
  }
  if (isPureNoticeCard(card)) {
    return decision('scheduler', { autoRoute: true, confidence: 0.95, pureNotice: true, reasons: ['纯通知卡转调度/自动收口归档'] });
  }

  const hits = features.hardGateHits;
  const quality = evaluateInboundCardQuality(card, context);

  // 2) HUMAN_GATES / isExhaustedEscalation：人工门禁优先，未过质量门时有界改写最多 2 次，满 2 次或环路强制放行 human 附兜底标识
  if (hits.length) {
    if (!quality || quality.ok) {
      return decision('human', {
        hardGateHits: hits,
        confidence: 1,
        ...(quality ? { qualityOk: true } : {}),
        reasons: [`命中人工门禁：${hits.join('、')}`],
      });
    }
    if (card?.fallbackPresented === true || context?.forceHumanFallback === true) {
      return decision('human', {
        hardGateHits: hits,
        confidence: 1,
        qualityOk: false,
        qualityErrors: quality.errors,
        fallbackPresented: true,
        fallbackTag: HUMAN_GATE_FALLBACK_TAG,
        reasons: [`人工门禁卡无法继续退回改写，系统兜底呈交主人：${HUMAN_GATE_FALLBACK_TAG}`],
      });
    }
    const rewrites = typeof context?.qualityRewriteCount === 'number' && Number.isFinite(context.qualityRewriteCount)
      ? context.qualityRewriteCount
      : null;
    if (rewrites !== null) {
      if (rewrites >= MAX_GATE_QUALITY_REWRITES) {
        return decision('human', {
          hardGateHits: hits,
          confidence: 1,
          qualityOk: false,
          qualityErrors: quality.errors,
          fallbackPresented: true,
          fallbackTag: HUMAN_GATE_FALLBACK_TAG,
          reasons: [`人工门禁卡质量改写已满 ${MAX_GATE_QUALITY_REWRITES} 次，系统兜底呈交主人：${HUMAN_GATE_FALLBACK_TAG}`],
        });
      }
      return decision('scheduler', {
        autoRoute: true,
        confidence: 1,
        hardGateHits: hits,
        qualityOk: false,
        qualityRejected: true,
        gateQualityRewrite: true,
        qualityRewriteAttempt: rewrites + 1,
        qualityErrors: quality.errors,
        reasons: [`【人工门禁卡质量退回重写】第 ${rewrites + 1}/${MAX_GATE_QUALITY_REWRITES} 次：请补齐 ≥2 个真实选项与收益代价`],
      });
    }
    return decision('human', {
      hardGateHits: hits,
      confidence: 1,
      qualityOk: false,
      qualityErrors: quality.errors,
      reasons: [`命中人工门禁：${hits.join('、')}`],
    });
  }

  // 3) 非门禁质量硬门槛：通过结构化质量门的合规卡直通 human；单选假选项与结构化缺收益代价/黑话不合格卡一律拦截退回调度
  if (quality) {
    if (quality.ok) {
      return decision('human', {
        hardGateHits: isSessionDecisionCard(card) ? ['session-decision'] : [],
        confidence: 1,
        qualityOk: true,
        reasons: ['通过产品语言质量门的合规决策卡，不按关键词自动退回'],
      });
    }
    return decision('scheduler', {
      autoRoute: true,
      confidence: 0.95,
      qualityOk: false,
      qualityRejected: true,
      qualityErrors: quality.errors,
      reasons: [`未通过卡片质量门：${quality.errors.map(item => item.code).join(',')}`],
    });
  }

  if (isSessionDecisionCard(card)) {
    return decision('human', {
      hardGateHits: ['session-decision'],
      confidence: 1,
      reasons: ['调度/设计会话已过滤决策卡（含真实选项），不按关键词自动退回'],
    });
  }

  const matched = (Array.isArray(rules) ? rules : []).filter(rule => rule?.tags?.length && rule.tags.every(tag => features.tags.includes(tag)));
  if (!matched.length) return decision('unknown', { reasons: ['没有匹配的规则'] });
  const routes = new Set(matched.map(rule => rule.route));
  if (routes.size > 1) return decision('unknown', { reasons: ['规则冲突'] });
  const confidence = Math.max(...matched.map(rule => Number(rule.confidence) || 0));
  const route = [...routes][0];
  if (route === 'human') return decision('human', { confidence, reasons: ['规则判定需要人'] });
  if (route !== 'scheduler' || confidence < MIN_CONFIDENCE) return decision('unknown', { confidence, reasons: ['置信度不足'] });
  return decision('scheduler', { autoRoute: true, confidence, reasons: [`规则 ${matched.map(rule => rule.id).join(',')}`] });
}

export function routeCard(card, {
  rules = DEFAULT_RULES,
  ruleVersion = null,
  mode = 'shadow',
  qualityGate,
  enforceQualityGate,
  qualityRewriteCount,
  forceHumanFallback,
} = {}) {
  const base = ruleDecision(card, extractFeatures(card), rules, {
    qualityGate,
    enforceQualityGate,
    qualityRewriteCount,
    forceHumanFallback,
  });
  return finalize(base, { ruleVersion, mode });
}

// 模型只能否决工程关键词规则（降为 unknown），不能把确定性质量门拦截或人工门禁改写。
export async function routeCardAsync(card, { model, ...context } = {}) {
  const features = extractFeatures(card);
  const base = ruleDecision(card, features, context.rules ?? DEFAULT_RULES, context);
  if (typeof model === 'function' && base.route === 'scheduler' && !base.qualityRejected && !isHubFailureNoticeCard(card) && !base.pureNotice) {
    try {
      const advice = await model({ tags: [...features.tags] });
      if (advice?.route !== 'scheduler' || !(Number(advice.confidence) >= MIN_CONFIDENCE)) {
        return finalize(decision('unknown', { confidence: base.confidence, reasons: ['模型建议与规则冲突或置信不足'] }), context);
      }
    } catch {
      return finalize(decision('unknown', { reasons: ['模型故障，退化为 unknown'] }), context);
    }
  }
  return finalize(base, context);
}

// 待办与通知双入口同步抑制纯函数（F3）：过滤处于质量退回中、退避期或非门禁 qualityRejected 的卡片；
// 人工门禁兜底呈报卡（fallbackPresented）与 shadow 模式一律不隐藏。
export function shouldHideCardFromHumanTodo(card, routingState = null) {
  if (!card || typeof card !== 'object') return false;
  if (card.state && card.state !== 'open') return false;
  if (card.sourceAuditId || String(card.id ?? '').startsWith('audit-')) return false;
  if (!routingState || typeof routingState !== 'object') return false;

  if (typeof routingState.shouldHideCard === 'function') {
    return Boolean(routingState.shouldHideCard(card));
  }

  const status = typeof routingState.status === 'function' ? routingState.status() : routingState;
  const cardId = String(card.id ?? '');
  const originId = String(card.originId ?? card.id ?? '');
  const hasIn = (collection, value) => {
    if (!value || !collection) return false;
    if (collection instanceof Set) return collection.has(value);
    if (Array.isArray(collection)) return collection.some(item => String(item) === value);
    return false;
  };

  if (
    isFallbackPresentedCard(card)
    || hasIn(status?.fallbackCardIds ?? routingState.fallbackCardIds, cardId)
    || hasIn(status?.fallbackOriginIds ?? routingState.fallbackOriginIds, originId)
  ) {
    return false;
  }

  if (isPureNoticeCard(card)) return true;

  if (
    hasIn(status?.inSessionCardIds ?? routingState.inSessionCardIds, cardId)
    || hasIn(status?.dedupedCardIds ?? routingState.dedupedCardIds, cardId)
  ) {
    return true;
  }

  const mode = status?.mode ?? routingState.mode;
  if (mode !== 'active') return false;

  if (
    hasIn(status?.suppressedCardIds ?? routingState.suppressedCardIds, cardId)
    || hasIn(status?.delegatedIds ?? routingState.delegatedIds, cardId)
    || hasIn(status?.backoffIds ?? routingState.backoffIds, cardId)
    || hasIn(status?.qualityRejectedIds ?? routingState.qualityRejectedIds, cardId)
  ) {
    return true;
  }

  const rewriteMap = status?.qualityRewritesByOrigin ?? routingState.qualityRewritesByOrigin ?? null;
  const rewriteCount = rewriteMap && typeof rewriteMap === 'object' && originId in rewriteMap
    ? Number(rewriteMap[originId])
    : 0;
  const evaluated = routeCard(card, {
    rules: status?.rules ?? routingState.rules ?? DEFAULT_RULES,
    mode: 'active',
    qualityRewriteCount: Number.isFinite(rewriteCount) ? rewriteCount : 0,
  });
  return evaluated.route === 'scheduler' && Boolean(evaluated.qualityRejected || isHubFailureNoticeCard(card) || evaluated.pureNotice);
}

// 只有 active 模式下的 scheduler 自动路由才会调用退回事务（幂等，由 card-delegate 承担）；其余零副作用。
export async function applyRoute(routeDecision, card, { delegate } = {}) {
  if (!routeDecision?.autoRoute || routeDecision.mode !== 'active' || routeDecision.route !== 'scheduler') return { applied: false };
  if (typeof delegate !== 'function') return { applied: false };
  const result = await delegate(card, routeDecision);
  return { applied: true, result };
}
