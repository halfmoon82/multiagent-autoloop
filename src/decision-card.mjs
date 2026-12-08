// 设计会话产品决策卡（设计稿 ⑨）：从设计会话回复里的 decisions[] 未决条目生成会话内决策卡。
// 合格卡展示给主人点选或口头回答；选定后记录所选/选择人/时间并回写设计会话，之后不可再改。
// 不合格卡（选项不足两个、推荐不在选项内、缺收益代价或推荐理由）退回设计会话重写，不展示。
// 卡片陈述规则见 docs/scheduling-contract.md「待我处理卡片陈述规则」。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export class DecisionCardError extends Error {
  constructor(message, { status = 400 } = {}) {
    super(message);
    this.name = 'DecisionCardError';
    this.status = status;
  }
}

const MAX_DECISIONS = 20;
const MAX_TEXT = 600;
const SESSION_ID = /^[0-9A-Za-z-]{1,80}$/;
const text = (value, max = MAX_TEXT) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const fingerprint = value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 16);
const SOURCE_LABELS = { web: '网页卡片', app: 'App 卡片', word: '会话口头回答' };

export function createDecisionState() {
  return { order: [], decisions: {}, rejected: {} };
}

function normalizeOption(option) {
  if (typeof option === 'string') return { label: text(option, 120), benefit: '', cost: '' };
  if (!option || typeof option !== 'object') return { label: '', benefit: '', cost: '' };
  return {
    label: text(option.label ?? option.name ?? option.title ?? option.value, 120),
    benefit: text(option.benefit ?? option.gain ?? option.pros),
    cost: text(option.cost ?? option.price ?? option.cons),
  };
}

function decisionId(raw) {
  const id = text(raw?.id, 80);
  if (id) return id;
  return `d-${fingerprint(text(raw?.question ?? raw?.title)).slice(0, 8)}`;
}

function normalizeDecision(raw) {
  return {
    id: decisionId(raw),
    question: text(raw?.question ?? raw?.title, 200),
    impact: text(raw?.impact ?? raw?.consequence ?? raw?.background),
    options: (Array.isArray(raw?.options) ? raw.options : []).slice(0, 8).map(normalizeOption),
    recommendation: text(raw?.recommendation ?? raw?.recommend, 120),
    reason: text(raw?.recommendationReason ?? raw?.reason ?? raw?.why),
  };
}

const issue = (code, message) => ({ code, message });

// 合格判定：只看卡片能否让主人直接做决定，不改写内容。
export function validateDecision(raw) {
  const decision = normalizeDecision(raw);
  const errors = [];
  if (!decision.question) errors.push(issue('QUESTION_MISSING', '缺少标题：要写成一句完整的决策问题'));
  if (decision.options.length < 2) errors.push(issue('OPTIONS_TOO_FEW', '至少两个选项'));
  const labels = decision.options.map(option => option.label);
  if (labels.some(label => !label)) errors.push(issue('OPTION_LABEL_MISSING', '每个选项都要有名称'));
  if (new Set(labels).size !== labels.length) errors.push(issue('OPTIONS_DUPLICATE', '选项不能重复'));
  if (decision.options.some(option => !option.benefit)) errors.push(issue('OPTION_BENEFIT_MISSING', '每个选项都要写收益'));
  if (decision.options.some(option => !option.cost)) errors.push(issue('OPTION_COST_MISSING', '每个选项都要写代价（金钱、时间或风险）'));
  if (!decision.recommendation || !labels.includes(decision.recommendation)) errors.push(issue('RECOMMENDATION_NOT_IN_OPTIONS', '推荐项必须是选项之一'));
  if (!decision.reason) errors.push(issue('RECOMMENDATION_REASON_MISSING', '要说明推荐理由'));
  return { ok: errors.length === 0, decision, errors };
}

// 设计会话自己标为已定（status approved / 已写 selected 或 chosen）的条目不再出卡。
const alreadyDecided = raw => raw?.status === 'approved' || Boolean(text(raw?.selected)) || Boolean(raw?.chosen);

// 从回复的 JSON 代码块里取 decisions[]：顶层 decisions，或 product-spec / productSpec 里的 decisions。
export function extractDecisions(reply) {
  const found = [];
  const source = String(reply ?? '');
  const fence = /```[a-zA-Z-]*\s*\n([\s\S]*?)```/g;
  let match;
  while ((match = fence.exec(source))) {
    let value;
    try { value = JSON.parse(match[1]); } catch { continue; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const list = value.decisions ?? value.productSpec?.decisions ?? value['product-spec']?.decisions;
    if (Array.isArray(list)) found.push(...list.filter(item => item && typeof item === 'object' && !Array.isArray(item)));
  }
  return found.slice(0, MAX_DECISIONS);
}

// 一轮设计会话回复入账：合格的未决条目成卡（已选定的不覆盖），不合格的记一次退回（同内容不重复退回）。
export function ingestReply(state, reply, { now = () => new Date() } = {}) {
  const added = [];
  const rejects = [];
  for (const raw of extractDecisions(reply)) {
    if (alreadyDecided(raw)) continue;
    const { ok, decision, errors } = validateDecision(raw);
    const existing = state.decisions[decision.id];
    if (existing?.status === 'chosen') continue;
    if (ok) {
      delete state.rejected[decision.id];
      if (!existing) { state.order.push(decision.id); added.push(decision.id); }
      state.decisions[decision.id] = { ...decision, status: 'pending', chosen: null, createdAt: existing?.createdAt || now().toISOString() };
      continue;
    }
    // 重写后仍不合格：撤下原卡，不展示不合格内容。
    if (existing) { delete state.decisions[decision.id]; state.order = state.order.filter(id => id !== decision.id); }
    const print = fingerprint(raw);
    if (state.rejected[decision.id]?.fingerprint === print) continue;
    state.rejected[decision.id] = { id: decision.id, errors, fingerprint: print, at: now().toISOString() };
    rejects.push({ id: decision.id, errors });
  }
  return { added, rejects };
}

const cardView = card => ({
  id: card.id, question: card.question, impact: card.impact,
  options: card.options.map(option => ({ ...option, recommended: option.label === card.recommendation })),
  recommendation: card.recommendation, reason: card.reason,
  status: card.status, chosen: card.chosen ? { ...card.chosen } : null, createdAt: card.createdAt,
});

// 对外视图：不合格卡只给编号与原因，不带卡片内容。
export function publicDecisions(state) {
  const safe = state || createDecisionState();
  return {
    decisions: safe.order.map(id => safe.decisions[id]).filter(Boolean).map(cardView),
    rejected: Object.values(safe.rejected || {}).map(item => ({ id: item.id, errors: item.errors.map(error => ({ ...error })), at: item.at })),
  };
}

export function pendingDecisions(state) {
  return publicDecisions(state).decisions.filter(card => card.status === 'pending');
}

// design:decision-writeback 记录所选、选择人、时间；选定后不可再改（要改需在会话里重新提出新的决策）。
export function pickOption(state, id, option, { by = '主人', source = 'web', other = false, now = () => new Date() } = {}) {
  const card = state?.decisions?.[String(id ?? '')];
  if (!card) throw new DecisionCardError('这张决策卡不存在或已撤下', { status: 404 });
  if (card.status === 'chosen') throw new DecisionCardError(`这张决策卡已选定「${card.chosen.option}」，不能再改；要改请在会话里重新提出`, { status: 409 });
  const label = other ? String(option ?? '').trim() : text(option, 120);
  if (other && (!label || label.length > 4000)) throw new DecisionCardError('请填写不超过 4000 字的想法', { status: 400 });
  if (!other && !card.options.some(item => item.label === label)) throw new DecisionCardError('所选不在这张卡的选项里', { status: 400 });
  card.status = 'chosen';
  card.chosen = { option: label, by: text(by, 40) || '主人', source: SOURCE_LABELS[source] ? source : 'web', at: now().toISOString() };
  return cardView(card);
}

const ORDINALS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8 };
// 疑问、讨论、迟疑、转折：出现任意一个就不当作回答（宁可漏记让主人点卡，也不把讨论记成不可改的决定）。
const NOT_AN_ANSWER = /[?？]|吗|呢|么|会不会|是不是|要不要|能不能|行不行|好不好|可不可以|哪个|哪一个|哪种|还是|讲讲|说说|聊聊|展开|介绍|解释|缺点|优点|好处|坏处|区别|对比|比较|想想|想一想|考虑|琢磨|没想好|还没|不确定|不一定|也许|或许|可能|大概|看看|犹豫|纠结|不过|但是|可是|只是|先别|等等|等一下|再说/;
// 整句只能是「[语气词][确认动词]目标[确认尾]」：动词或确认尾至少有一个，目标必须恰好是选项名、序号或推荐项。
// 否定（不要/别/不太想…）不在句式里，自然不匹配；选项名自带否定字（如「不上线」）按选项名整体识别。
const LEAD = /^(?:(?:好的?|行|嗯+|ok)[，,、\s]*)?(?:那么?就?|我)?(?:决定)?/i;
const CONFIRM = /^(就选|就定|就用|就按|选定|同意|就|选|定|用|按)?\s*(.+?)\s*(吧|就行|就好|就可以|好了|了)?$/;
const ORDINAL = /^(?:第\s*([一二两三四五六七八1-8])\s*个(?:方案|选项)?|选项\s*([1-8]))$/;
const RECOMMENDED = /^(?:你的)?推荐(?:的)?(?:那个|方案|那个方案)?(?:来)?$/;
const unquote = value => value.replace(/^[「“"'『]+|[」”"'』]+$/g, '').trim();

function spokenTarget(message) {
  const said = String(message ?? '').trim().replace(/[。！!.~～\s]+$/, '');
  if (!said || said.length > 80 || NOT_AN_ANSWER.test(said)) return null;
  const match = said.replace(LEAD, '').match(CONFIRM);
  if (!match || (!match[1] && !match[3])) return null;
  const target = unquote(match[2]);
  return target ? { verb: match[1] || '', target } : null;
}

// design:decision-pick-by-word 口头回答：主人在会话里直接说选哪个，效果等同点卡。
// 只认明确的确认句式：「就选 X」「定 X」「X 吧」「选第 N 个」「按推荐的来」；讨论、疑问、迟疑、否定一律不记录。
// 选项名只能对上一张待决卡；「第 N 个」「按推荐」只在仅有一张待决卡时成立。
export function matchSpokenChoices(state, message) {
  const spoken = spokenTarget(message);
  if (!spoken) return [];
  const pending = pendingDecisions(state);
  const candidates = [...new Set([spoken.target, unquote(`${spoken.verb}${spoken.target}`)])];
  const byLabel = [];
  for (const card of pending) {
    const option = card.options.find(item => candidates.includes(item.label));
    if (option) byLabel.push({ id: card.id, option: option.label });
  }
  if (byLabel.length) return byLabel.length === 1 ? byLabel : [];
  if (pending.length !== 1) return [];
  const [card] = pending;
  for (const candidate of candidates) {
    const ordinal = candidate.match(ORDINAL);
    if (ordinal) {
      const picked = card.options[(ORDINALS[ordinal[1]] || Number(ordinal[1] || ordinal[2])) - 1];
      return picked ? [{ id: card.id, option: picked.label }] : [];
    }
    if (RECOMMENDED.test(candidate)) return [{ id: card.id, option: card.recommendation }];
  }
  return [];
}

const chosenLine = card => `- 「${card.question}」→ ${card.chosen.option}（编号 ${card.id}；${card.chosen.by} · ${SOURCE_LABELS[card.chosen.source] || '卡片'} · ${card.chosen.at}）`;
const WRITEBACK_RULE = '请把对应 decision 的 chosen 写为所选项（status 置 approved、selected 同所选），之后不得再改；还有未决的继续等主人决定，全部选定前不进入拆解。';

// design:decision-writeback 点卡选定后回写设计会话的消息。
export function writebackText(cards) {
  const list = (Array.isArray(cards) ? cards : [cards]).filter(card => card?.chosen);
  return ['【决策卡已选定】主人已选定：', ...list.map(chosenLine), WRITEBACK_RULE].join('\n');
}

// 口头回答被记录时附在主人消息后面，告诉设计会话已等同点卡。
export function spokenNote(cards) {
  const list = (Array.isArray(cards) ? cards : [cards]).filter(card => card?.chosen);
  return ['【决策已记录】主人在会话里口头选定，已等同点卡记录：', ...list.map(chosenLine), WRITEBACK_RULE].join('\n');
}

// 不合格卡退回设计会话重写的消息（不展示给主人）。
export function rejectText(rejects) {
  return [
    '【决策卡退回重写】以下决策卡不合格，没有展示给主人，请重写后重新输出 decisions 代码块：',
    ...rejects.map(item => `- 编号 ${item.id}：${item.errors.map(error => error.message).join('；')}`),
    '要求：标题是一句完整的决策问题；至少两个选项，每个选项写名称（label）、收益（benefit）、代价（cost，含金钱、时间或风险）；推荐项（recommendation）必须是选项名称之一，并写推荐理由（recommendationReason）；全部用产品语言，不写函数名、文件路径或技术黑话。',
  ].join('\n');
}

// 旁车 <archiveRoot>/<会话 id>.decisions.json：重启或续跑后决策卡状态不丢。缺失或损坏按空状态。
const sidecar = (root, sessionId) => (root && SESSION_ID.test(String(sessionId ?? '')) ? path.join(root, `${sessionId}.decisions.json`) : null);

export function readDecisionState(root, sessionId) {
  const file = sidecar(root, sessionId);
  if (!file) return createDecisionState();
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const state = createDecisionState();
    for (const id of Array.isArray(data.order) ? data.order : []) {
      const card = data.decisions?.[id];
      if (!card || typeof card !== 'object') continue;
      state.order.push(id);
      state.decisions[id] = { ...normalizeDecision(card), id, status: card.status === 'chosen' && card.chosen ? 'chosen' : 'pending', chosen: card.status === 'chosen' ? card.chosen : null, createdAt: card.createdAt || null };
    }
    for (const [id, item] of Object.entries(data.rejected || {})) {
      if (item && Array.isArray(item.errors)) state.rejected[id] = { id, errors: item.errors, fingerprint: item.fingerprint, at: item.at };
    }
    return state;
  } catch { return createDecisionState(); }
}

export function writeDecisionState(root, sessionId, state) {
  const file = sidecar(root, sessionId);
  if (!file) return;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}
