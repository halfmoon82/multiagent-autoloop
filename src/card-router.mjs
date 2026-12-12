// 卡片路由过滤器（Spec §9）：只决定路由，不执行卡片动作。
// 优先级：Hub 失败/停止通知自愈 > 调度/设计会话决策卡 & 人工门禁硬规则 > 工程候选规则 > unknown（冲突/低置信/模型故障）。
export const ROUTES = Object.freeze(['scheduler', 'human', 'unknown']);
export const MIN_CONFIDENCE = 0.8;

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
const ACK_ONLY_OPTION_RE = /^(?:我?已处理|知道了?|关闭|结案|忽略|ok|ack)$/i;
const CONFIRM_OPTION_RE = /^(?:确认|好的?)$/i;
const NON_EXHAUSTED_GATES = Object.entries(HUMAN_GATES).filter(([gate]) => gate !== 'exhausted');
const SESSION_THREAD_RE = /^(?:thread:(?:调度会话|设计会话)[^:]*:|(?:scheduling|design):(?!(?:card-delegate|dag):)[0-9a-zA-Z_-]+)/i;
const SESSION_RULE_RE = /^(?:调度会话|设计会话)(?:执行)?(?:[·:\s-].*)?$/;

const hit = (haystack, words) => words.some(word => haystack.includes(word.toLowerCase()));

export function isReescalatedCard(card = {}) {
  return card?.reescalated === true
    || (card?.sourceCardId !== undefined && card?.sourceCardId !== null)
    || (Number(card?.revision) > 1 && card?.originId !== undefined && card?.originId !== null);
}

// 过滤掉无代价收益、仅用于点掉提醒的「已处理/结案/知道了」按钮，返回真实决策选项列表。
// 单独一个「确认/好的」也视为点掉提醒；但与「先暂缓/取消」等真实选项成对出现时保留为真实选择。
export function realDecisionOptions(card = {}) {
  const list = Array.isArray(card?.options) ? card.options : [];
  const seen = new Set();
  const candidates = [];
  for (const opt of list) {
    let label = '';
    let hasTradeoff = false;
    if (typeof opt === 'string') {
      label = opt.trim();
    } else if (opt && typeof opt === 'object') {
      label = String(opt.label ?? opt.name ?? opt.title ?? opt.value ?? '').trim();
      hasTradeoff = Boolean(
        String(opt.benefit ?? opt.gain ?? opt.pros ?? '').trim()
        || String(opt.cost ?? opt.price ?? opt.cons ?? '').trim(),
      );
    }
    if (!label || (!hasTradeoff && ACK_ONLY_OPTION_RE.test(label))) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ label, confirmOnly: !hasTradeoff && CONFIRM_OPTION_RE.test(label) });
  }
  const hasSubstantive = candidates.some(item => !item.confirmOnly);
  return candidates.filter(item => !item.confirmOnly || hasSubstantive).map(item => item.label);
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
  // 无 run:<id>:failing|stopped 键时，只认明确系统通知形态且绝不绕过非穷尽类人工门禁（凭据/隐私/财务/对外/产品）。
  if (card.kind !== 'notice' && !/^「[^」]+」/.test(title)) return false;
  const lower = text.toLowerCase();
  return !NON_EXHAUSTED_GATES.some(([, words]) => hit(lower, words));
}

// 调度/设计会话线程（thread:调度会话执行:... 等）发出且带 ≥2 个真实选项的决策卡视为已过滤的主人决策，
// 不得因正文包含「测试全过」等关键词特征（如 eng:test）被自动退回。
export function isSessionDecisionCard(card = {}) {
  if (!card || typeof card !== 'object') return false;
  if (isHubFailureNoticeCard(card)) return false;
  if (realDecisionOptions(card).length < 2) return false;
  const threads = [card.thread, card.lane, card.sourceThread, card.sessionLane]
    .filter(value => typeof value === 'string' && value.trim());
  if (threads.some(value => SESSION_THREAD_RE.test(value.trim()))) return true;
  if (SESSION_RULE_RE.test(String(card.rule || '').trim())) return true;
  const kind = String(card.sessionKind || '').trim().toLowerCase();
  return kind === 'scheduling' || kind === 'design';
}

// 脱敏特征：只保留标签与门禁命中，不带原文、秘密或个人数据。
export function extractFeatures(card = {}) {
  const hubNotice = isHubFailureNoticeCard(card);
  const haystack = `${card.title || ''}\n${card.text || ''}\n${(Array.isArray(card.options) ? card.options : []).map(o => (typeof o === 'string' ? o : o?.label || '')).join('\n')}`.toLowerCase();
  const hardGateHits = hubNotice
    ? []
    : Object.entries(HUMAN_GATES).filter(([, words]) => hit(haystack, words)).map(([gate]) => gate);
  const tags = Object.entries(ENGINEERING_TAGS).filter(([, words]) => hit(haystack, words)).map(([tag]) => tag);
  if (hubNotice) tags.push('eng:hub-notice');
  return { tags, hardGateHits };
}

function decision(route, extra) {
  return { route, autoRoute: false, hardGateHits: [], confidence: null, reasons: [], ...extra };
}

function finalize(base, { ruleVersion, mode }) {
  const autoRoute = base.route === 'scheduler' && mode === 'active' && base.autoRoute;
  return { ...base, autoRoute, ruleVersion: ruleVersion ?? null, mode: mode === 'active' ? 'active' : 'shadow' };
}

function ruleDecision(card, features, rules) {
  if (isHubFailureNoticeCard(card)) {
    return decision('scheduler', { autoRoute: true, confidence: 0.95, reasons: ['Hub 失败/停止通知卡转调度自愈'] });
  }
  const hits = features.hardGateHits;
  if (isSessionDecisionCard(card)) {
    return decision('human', {
      hardGateHits: [...new Set([...hits, 'session-decision'])],
      confidence: 1,
      reasons: ['调度/设计会话已过滤决策卡（含真实选项），不按关键词自动退回'],
    });
  }
  if (hits.length) return decision('human', { hardGateHits: hits, confidence: 1, reasons: [`命中人工门禁：${hits.join('、')}`] });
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

export function routeCard(card, { rules = DEFAULT_RULES, ruleVersion = null, mode = 'shadow' } = {}) {
  return finalize(ruleDecision(card, extractFeatures(card), rules), { ruleVersion, mode });
}

// 模型只能否决（降为 unknown），不能把规则之外的卡升为 scheduler，也不能改写人工门禁；模型只收到脱敏特征。
export async function routeCardAsync(card, { model, ...context } = {}) {
  const features = extractFeatures(card);
  const base = ruleDecision(card, features, context.rules ?? DEFAULT_RULES);
  if (typeof model === 'function' && base.route === 'scheduler') {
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

// 只有 active 模式下的 scheduler 自动路由才会调用退回事务（幂等，由 card-delegate 承担）；其余零副作用。
export async function applyRoute(routeDecision, card, { delegate } = {}) {
  if (!routeDecision?.autoRoute || routeDecision.mode !== 'active' || routeDecision.route !== 'scheduler') return { applied: false };
  if (typeof delegate !== 'function') return { applied: false };
  const result = await delegate(card, routeDecision);
  return { applied: true, result };
}
