// 会话内选项卡与跨端决策状态（设计稿 ⑨ & 2026-12-21 会话卡归属）：
// 普通会话（normal）与设计会话（design）的选项卡只在会话内展示、点选或口头回答并回写会话；
// 实施/调度会话（scheduling）的决策不留在会话内，统一转入「待我处理」。
// 不合格卡（选项不足两个、推荐不在选项内、缺收益代价或推荐理由）退回原会话重写，不展示。
// 卡片陈述规则见 docs/scheduling-contract.md「待我处理卡片陈述规则」。
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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
const IMPL_ID_BASE = 9_000_000_000_000;
const IMPL_ID_SPAN = 899_999_999_999;
const SYSTEM_TURN_PREFIXES = ['【决策卡已选定】', '【决策卡退回重写】'];
const SESSION_DECISIONS_WRAPPED = Symbol.for('autoloop.sessionDecisions.wrapped');

const text = (value, max = MAX_TEXT) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const fingerprint = value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 16);

export const SOURCE_LABELS = Object.freeze({
  web: '网页卡片',
  app: 'App 卡片',
  mac: 'Mac 卡片',
  harmony: '鸿蒙卡片',
  word: '会话口头回答',
  hub: '待办同步',
});

export function resolveDecisionSource(source, { platform = null } = {}) {
  const raw = String(source ?? '').trim().toLowerCase();
  const plat = String(platform ?? '').trim().toLowerCase();
  if (raw === 'word' || raw === 'web' || raw === 'mac' || raw === 'harmony' || raw === 'hub') return raw;
  if (raw === 'desktop' || raw === 'macos' || raw === 'darwin') return 'mac';
  if (raw === 'harmonyos' || raw === 'openharmony') return 'harmony';
  if (plat) {
    if (/^(?:mac|macos|darwin|desktop)/.test(plat)) return 'mac';
    if (plat.includes('harmony')) return 'harmony';
    if (plat.includes('android') || plat.includes('ios')) return 'app';
  }
  return SOURCE_LABELS[raw] ? raw : 'web';
}

export function isInSessionDecisionKind(kind) {
  const normalized = String(kind ?? '').trim().toLowerCase();
  return normalized === 'normal' || normalized === 'design';
}

export function normalizeDecisionQuestion(value) {
  return text(value, 200).replace(/[?？。！!：:；;，,.\s]+$/g, '').toLowerCase();
}

export function createDecisionState() {
  return { order: [], decisions: {}, rejected: {}, ingested: [] };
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

// 会话自己标为已定（status approved / 已写 selected 或 chosen）的条目不再出卡。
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

function sameOptionLabels(left = [], right = []) {
  return left.length === right.length && left.every((item, idx) => item?.label === right[idx]?.label);
}

function findDecisionByQuestion(state, question) {
  const key = normalizeDecisionQuestion(question);
  if (!key || !state?.decisions) return null;
  for (const id of Array.isArray(state.order) ? state.order : Object.keys(state.decisions)) {
    const item = state.decisions[id];
    if (item && normalizeDecisionQuestion(item.question) === key) return item;
  }
  return null;
}

// 一轮会话回复入账：合格的未决条目成卡（已选定的不覆盖，同问题去重），不合格的记一次退回（同内容不重复退回）。
export function ingestReply(state, reply, { now = () => new Date() } = {}) {
  const added = [];
  const rejects = [];
  for (const raw of extractDecisions(reply)) {
    if (alreadyDecided(raw)) continue;
    const { ok, decision, errors } = validateDecision(raw);
    let targetId = decision.id;
    let existing = state.decisions[targetId];
    if (existing?.status === 'chosen') continue;
    if (ok) {
      if (!existing) {
        const byQuestion = findDecisionByQuestion(state, decision.question);
        if (byQuestion) {
          if (byQuestion.status === 'chosen' && sameOptionLabels(byQuestion.options, decision.options)) continue;
          if (byQuestion.status === 'pending') {
            targetId = byQuestion.id;
            existing = byQuestion;
          }
        }
      }
      delete state.rejected[decision.id];
      delete state.rejected[targetId];
      if (!existing) { state.order.push(targetId); added.push(targetId); }
      state.decisions[targetId] = {
        ...decision,
        id: targetId,
        status: 'pending',
        chosen: null,
        createdAt: existing?.createdAt || now().toISOString(),
        ...(Array.isArray(existing?.hubCardIds) && existing.hubCardIds.length ? { hubCardIds: [...existing.hubCardIds] } : {}),
      };
      continue;
    }
    // 重写后仍不合格：撤下原卡，不展示不合格内容。
    if (existing) { delete state.decisions[targetId]; state.order = state.order.filter(id => id !== targetId); }
    const print = fingerprint(raw);
    if (state.rejected[decision.id]?.fingerprint === print) continue;
    state.rejected[decision.id] = { id: decision.id, errors, fingerprint: print, at: now().toISOString() };
    rejects.push({ id: decision.id, errors });
  }
  return { added, rejects };
}

function parseHubOption(rawOption, cardText = '') {
  if (rawOption && typeof rawOption === 'object') {
    const norm = normalizeOption(rawOption);
    return {
      label: norm.label,
      benefit: norm.benefit || '按此方案推进当前会话任务',
      cost: norm.cost || text(cardText, 200) || '按该选项承担对应实施取舍',
    };
  }
  const full = text(rawOption, 300);
  const inline = /^(.+?)[（(]\s*收益\s*[:：]\s*([^；;)）]+?)\s*[；;，,]\s*代价\s*[:：]\s*([^)）]+?)\s*[)）]$/.exec(full);
  if (inline) {
    return {
      label: text(inline[1], 120),
      benefit: text(inline[2], 200),
      cost: text(inline[3], 200),
    };
  }
  return {
    label: text(full, 120),
    benefit: '按此方案推进当前会话任务',
    cost: text(cardText, 200) || '按该选项承担对应取舍',
  };
}

function addLinkedHubId(entry, cardId) {
  const numeric = Number.isSafeInteger(Number(cardId)) ? Number(cardId) : String(cardId);
  const list = Array.isArray(entry.hubCardIds) ? [...entry.hubCardIds] : [];
  if (list.some(item => String(item) === String(numeric))) return false;
  list.push(numeric);
  entry.hubCardIds = list;
  return true;
}

export function buildHubAnswerPayload(decision, hubCard = null) {
  if (!decision?.chosen) return null;
  const answer = String(decision.chosen.option ?? '').trim();
  const hubOpts = Array.isArray(hubCard?.options)
    ? hubCard.options.map(opt => (typeof opt === 'string' ? opt.trim() : String(opt?.label ?? '').trim()))
    : [];
  if (hubOpts.length) {
    const exactIdx = hubOpts.findIndex(opt => opt === answer || opt.startsWith(`${answer}（`) || opt.startsWith(`${answer}(`));
    if (exactIdx >= 0) return { choice: exactIdx };
  }
  const decIdx = Array.isArray(decision.options)
    ? decision.options.findIndex(opt => opt?.label === answer)
    : -1;
  if (decIdx >= 0 && (!hubOpts.length || decIdx < hubOpts.length)) return { choice: decIdx };
  return { text: answer };
}

// 将归属活跃普通/设计会话的中台 open 选项卡合并/投射到该会话内，消除「待我处理」与会话双处重复。
export function ingestHubSessionCard(state, card, { now = () => new Date() } = {}) {
  if (!state || !card || typeof card !== 'object') return { hosted: false };
  const rawOptions = Array.isArray(card.options) ? card.options : [];
  const parsedOptions = rawOptions.slice(0, 8).map(opt => parseHubOption(opt, card.text || card.impact || '')).filter(opt => opt.label);
  if (parsedOptions.length < 2) return { hosted: false };
  const question = text(card.title ?? card.question, 200);
  if (!question) return { hosted: false };

  const cardIdStr = String(card.id ?? '');
  const rawCardKey = String(card.key ?? '').trim();
  const cardKey = text(card.key, 72);
  const rawCardBody = [card.impact, card.background, card.text, card.detail].find(v => typeof v === 'string' && v.trim()) ?? '';
  const normalizeBody = val => text(val, MAX_TEXT).replace(/[?？。！!：:；;，,.\s]+$/g, '').toLowerCase();
  const cardBodyNorm = normalizeBody(rawCardBody);
  const optionSig = list => list.map(opt => String(opt?.label ?? '').replace(/\s+/g, ' ').trim().toLowerCase()).join('|');
  const cardOptSig = optionSig(parsedOptions);
  let matched = null;
  for (const id of state.order) {
    const item = state.decisions[id];
    if (!item) continue;
    if (Array.isArray(item.hubCardIds) && item.hubCardIds.some(hid => String(hid) === cardIdStr)) { matched = item; break; }
    const sameKey = item.hubKey !== undefined ? item.hubKey === rawCardKey : (!rawCardKey || item.id === rawCardKey);
    if (
      sameKey
      && normalizeDecisionQuestion(item.question) === normalizeDecisionQuestion(question)
      && normalizeBody(item.impact) === cardBodyNorm
      && optionSig(item.options || []) === cardOptSig
    ) {
      matched = item;
      break;
    }
  }

  if (matched) {
    const changed = addLinkedHubId(matched, card.id);
    const syncToHub = matched.status === 'chosen' && (!card.state || card.state === 'open')
      ? { cardId: card.id, payload: buildHubAnswerPayload(matched, card) }
      : null;
    return { hosted: true, deduplicated: true, changed, decisionId: matched.id, syncToHub };
  }

  const labels = parsedOptions.map(opt => opt.label);
  if (new Set(labels).size < 2) return { hosted: false };
  const recFromText = text(card.recommendation, 120);
  const recIndex = Number.isInteger(card.recommend) && card.recommend >= 0 && card.recommend < parsedOptions.length
    ? card.recommend
    : 0;
  const recommendation = labels.includes(recFromText) ? recFromText : parsedOptions[recIndex].label;
  const id = cardKey && /^[0-9A-Za-z_-]{1,72}$/.test(cardKey) && !state.decisions[cardKey]
    ? cardKey
    : `hub-${cardIdStr}`;

  state.order.push(id);
  state.decisions[id] = {
    id,
    question,
    impact: text(rawCardBody),
    options: parsedOptions,
    recommendation,
    reason: text(card.recommendationReason ?? card.reason ?? card.about ?? card.text) || '请在本会话内确认方案取舍',
    status: 'pending',
    chosen: null,
    createdAt: card.createdAt || now().toISOString(),
    hubKey: rawCardKey,
    hubCardIds: [Number.isSafeInteger(Number(card.id)) ? Number(card.id) : card.id],
  };
  return { hosted: true, deduplicated: false, changed: true, decisionId: id, syncToHub: null };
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
export function pickOption(state, id, option, { by = '主人', source = 'web', platform = null, other = false, now = () => new Date() } = {}) {
  const card = state?.decisions?.[String(id ?? '')];
  if (!card) throw new DecisionCardError('这张决策卡不存在或已撤下', { status: 404 });
  if (card.status === 'chosen') throw new DecisionCardError(`这张决策卡已选定「${card.chosen.option}」，不能再改；要改请在会话里重新提出`, { status: 409 });
  const label = other ? String(option ?? '').trim() : text(option, 120);
  if (other && (!label || label.length > 4000)) throw new DecisionCardError('请填写不超过 4000 字的想法', { status: 400 });
  if (!other && !card.options.some(item => item.label === label)) throw new DecisionCardError('所选不在这张卡的选项里', { status: 400 });
  const resolvedSource = resolveDecisionSource(source, { platform });
  card.status = 'chosen';
  card.chosen = { option: label, by: text(by, 40) || '主人', source: resolvedSource, at: now().toISOString() };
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

// design:decision-writeback 点卡选定后回写会话的消息。
export function writebackText(cards) {
  const list = (Array.isArray(cards) ? cards : [cards]).filter(card => card?.chosen);
  return ['【决策卡已选定】主人已选定：', ...list.map(chosenLine), WRITEBACK_RULE].join('\n');
}

// 口头回答被记录时附在主人消息后面，告诉会话已等同点卡。
export function spokenNote(cards) {
  const list = (Array.isArray(cards) ? cards : [cards]).filter(card => card?.chosen);
  return ['【决策已记录】主人在会话里口头选定，已等同点卡记录：', ...list.map(chosenLine), WRITEBACK_RULE].join('\n');
}

// 不合格卡退回会话重写的消息（不展示给主人）。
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
      state.decisions[id] = {
        ...normalizeDecision(card),
        id,
        status: card.status === 'chosen' && card.chosen ? 'chosen' : 'pending',
        chosen: card.status === 'chosen' ? card.chosen : null,
        createdAt: card.createdAt || null,
        ...(Array.isArray(card.hubCardIds) && card.hubCardIds.length ? { hubCardIds: [...card.hubCardIds] } : {}),
      };
    }
    for (const [id, item] of Object.entries(data.rejected || {})) {
      if (item && Array.isArray(item.errors)) state.rejected[id] = { id, errors: item.errors, fingerprint: item.fingerprint, at: item.at };
    }
    if (Array.isArray(data.ingested)) {
      state.ingested = data.ingested.filter(item => typeof item === 'string').slice(-200);
    }
    return state;
  } catch { return createDecisionState(); }
}

export function writeDecisionState(root, sessionId, state) {
  const file = sidecar(root, sessionId);
  if (!file) return;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

function isSystemDecisionTurnText(value) {
  const str = String(value ?? '');
  return SYSTEM_TURN_PREFIXES.some(prefix => str.startsWith(prefix));
}

function implTodoNumericId(sessionId, decisionIdStr) {
  const hex = createHash('sha256').update(`${sessionId}\0${decisionIdStr}`).digest('hex').slice(0, 12);
  const num = Number.parseInt(hex, 16);
  return IMPL_ID_BASE + (num % IMPL_ID_SPAN) + 1;
}

function formatImplementationTodoText(decision) {
  const lines = [];
  if (decision.impact) lines.push(decision.impact);
  for (const opt of decision.options || []) {
    lines.push(`- ${opt.label}${opt.label === decision.recommendation ? '（推荐）' : ''}｜收益：${opt.benefit}｜代价：${opt.cost}`);
  }
  if (decision.reason) lines.push(`推荐理由：${decision.reason}`);
  return lines.join('\n');
}

// 后台会话决策服务：把普通会话（normal）纳入会话内选项卡，把实施/调度会话（scheduling）的 decisions[] 转入待我处理，并负责跨通道答复同步。
export function createSessionDecisionService({
  root = null,
  now = () => new Date(),
  answerHubCard = null,
  postEvent = null,
} = {}) {
  const archiveDir = root ? path.join(root, 'console-sessions') : null;
  const implFile = archiveDir ? path.join(archiveDir, '_implementation-decisions.json') : null;
  const normalStates = new Map();
  const implTodos = new Map(); // numericId -> entry

  const loadImplTodos = () => {
    if (!implFile || !existsSync(implFile)) return;
    try {
      const list = JSON.parse(readFileSync(implFile, 'utf8'));
      for (const item of Array.isArray(list) ? list : []) {
        if (item && Number.isSafeInteger(item.id)) implTodos.set(item.id, item);
      }
    } catch { /* 损坏文件降级为空内存态 */ }
  };
  const saveImplTodos = () => {
    if (!implFile) return;
    try {
      mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
      const tmp = `${implFile}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
      writeFileSync(tmp, JSON.stringify([...implTodos.values()], null, 2), { mode: 0o600 });
      renameSync(tmp, implFile);
    } catch { /* 旁车写入失败不影响主流程 */ }
  };
  loadImplTodos();

  function getNormalState(session) {
    const id = String(session?.id ?? '');
    if (!id) return createDecisionState();
    let state = normalStates.get(id);
    if (!state) {
      const file = sidecar(archiveDir, id);
      if (file && existsSync(file)) {
        state = readDecisionState(archiveDir, id);
      } else if (session?.continuedFrom && archiveDir) {
        state = readDecisionState(archiveDir, session.continuedFrom);
        try { writeDecisionState(archiveDir, id, state); } catch { /* ignore */ }
      } else {
        state = createDecisionState();
      }
      normalStates.set(id, state);
    }
    return state;
  }

  function getEditableState(sessions, session) {
    const id = String(session?.id ?? '');
    const kind = session?.kind || 'scheduling';
    if (kind === 'design' && sessions?.sessions instanceof Map) {
      const record = sessions.sessions.get(id);
      if (record?.decisions) return record.decisions;
    }
    return getNormalState(session);
  }

  function persistSessionState(sessionId, state) {
    if (!archiveDir) return;
    writeDecisionState(archiveDir, sessionId, state);
  }

  async function sendSystemTurn(sessions, sessionId, systemText, rawSend) {
    if (typeof rawSend !== 'function' || !systemText) return;
    if (sessions?.sessions instanceof Map) {
      const record = sessions.sessions.get(String(sessionId));
      if (!record || record.closed || ['closing', 'closed', 'error'].includes(record.status)) return;
      if (record.status !== 'idle' && Array.isArray(record.queue)) {
        record.queue.unshift({ id: randomUUID(), text: systemText, at: now().toISOString(), system: true });
        return;
      }
      const prevTitle = record.taskTitle;
      const prevLocked = record.taskTitleLocked;
      const msgCountBefore = Array.isArray(record.messages) ? record.messages.length : 0;
      record.taskTitleLocked = true;
      try {
        await rawSend(sessionId, systemText);
      } finally {
        record.taskTitle = prevTitle;
        record.taskTitleLocked = prevLocked;
        if (Array.isArray(record.messages)) {
          const idx = record.messages.findIndex((m, i) => i >= msgCountBefore && m?.role === 'user' && m.text === systemText);
          if (idx >= 0) record.messages.splice(idx, 1);
        }
        try { sessions.archive?.save?.(record); } catch { /* ignore */ }
      }
      return;
    }
    await rawSend(sessionId, systemText);
  }

  async function syncDecisionToHub(decision, hubCardsById = null) {
    if (typeof answerHubCard !== 'function' || !decision?.chosen || !Array.isArray(decision.hubCardIds)) return;
    for (const hid of decision.hubCardIds) {
      const hubCard = hubCardsById?.get?.(String(hid)) || null;
      const payload = buildHubAnswerPayload(decision, hubCard);
      if (!payload) continue;
      try { await answerHubCard(hid, payload); } catch { /* 409 或离线由后续对账兜底 */ }
    }
  }

  function ingestNormalMessages(session, sessions, rawSend) {
    const state = getNormalState(session);
    state.ingested = Array.isArray(state.ingested) ? state.ingested : [];
    const seen = new Set(state.ingested);
    let dirty = false;
    const allRejects = [];
    const messages = Array.isArray(session?.messages) ? session.messages : [];
    let agentIdx = 0;
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (!msg || msg.role !== 'agent') continue;
      const curAgentIdx = agentIdx++;
      if (!msg.text || !msg.text.includes('```')) continue;
      const print = fingerprint(msg.text);
      const sig = `a${curAgentIdx}:${print}`;
      const legacySig = `${i}:${print}`;
      if (seen.has(sig) || seen.has(legacySig)) continue;
      seen.add(sig);
      state.ingested.push(sig);
      dirty = true;
      const { rejects } = ingestReply(state, msg.text, { now });
      if (rejects.length) allRejects.push(...rejects);
    }
    if (state.ingested.length > 200) state.ingested = state.ingested.slice(-200);
    if (dirty) {
      try { persistSessionState(session.id, state); } catch { /* ignore */ }
    }
    if (allRejects.length && !['closing', 'closed', 'error'].includes(session?.status)) {
      void sendSystemTurn(sessions, session.id, rejectText(allRejects), rawSend).catch(() => {});
    }
    return state;
  }

  function ingestSchedulingMessages(session) {
    const messages = Array.isArray(session?.messages) ? session.messages : [];
    let dirty = false;
    for (const msg of messages) {
      if (!msg || msg.role !== 'agent' || !msg.text || !msg.text.includes('```')) continue;
      for (const raw of extractDecisions(msg.text)) {
        if (alreadyDecided(raw)) continue;
        const { ok, decision } = validateDecision(raw);
        if (!ok) continue;
        const id = implTodoNumericId(session.id, decision.id);
        const existing = implTodos.get(id);
        if (existing && existing.state !== 'open') continue;
        const duplicateOpen = [...implTodos.values()].find(item => (
          item.state === 'open'
          && item.sessionId === session.id
          && normalizeDecisionQuestion(item.title) === normalizeDecisionQuestion(decision.question)
        ));
        if (duplicateOpen) continue;
        implTodos.set(id, {
          id,
          decisionId: decision.id,
          sessionId: session.id,
          sessionKind: 'scheduling',
          lane: session.hubSubject || `scheduling:${session.id}`,
          rule: '调度会话执行',
          project: session.project || session.cwd || '',
          title: decision.question,
          text: formatImplementationTodoText(decision),
          options: decision.options.map(opt => opt.label),
          recommend: Math.max(0, decision.options.findIndex(opt => opt.label === decision.recommendation)),
          decision,
          state: 'open',
          createdAt: existing?.createdAt || now().toISOString(),
        });
        dirty = true;
      }
    }
    if (dirty) saveImplTodos();
  }

  return {
    getStateForSession(sessions, session) {
      return getEditableState(sessions, session);
    },
    hostHubCard(sessions, session, card) {
      if (!session || !isInSessionDecisionKind(session.kind) || session.workerSession) return { hosted: false };
      const state = getEditableState(sessions, session);
      const res = ingestHubSessionCard(state, card, { now });
      if (res.changed) {
        try { persistSessionState(session.id, state); } catch { /* ignore */ }
      }
      if (res.syncToHub && typeof answerHubCard === 'function') {
        void Promise.resolve(answerHubCard(res.syncToHub.cardId, res.syncToHub.payload)).catch(() => {});
      }
      return res;
    },
    annotateSessions(sessions, list, { openHubCards = [], rawSend = null } = {}) {
      const hubById = new Map((Array.isArray(openHubCards) ? openHubCards : []).map(c => [String(c?.id), c]));
      return (Array.isArray(list) ? list : []).map(session => {
        if (!session || typeof session !== 'object') return session;
        const kind = session.kind || 'scheduling';
        if (kind === 'scheduling' || session.workerSession) {
          if (kind === 'scheduling' && !session.workerSession) ingestSchedulingMessages(session);
          if ((Array.isArray(session.decisions) && session.decisions.length) || (Array.isArray(session.decisionRejects) && session.decisionRejects.length)) {
            return { ...session, decisions: [], decisionRejects: [] };
          }
          return session;
        }
        const cleanedMessages = Array.isArray(session.messages)
          ? session.messages.filter(m => !(m?.role === 'user' && isSystemDecisionTurnText(m.text)))
          : session.messages;
        if (kind === 'normal') {
          const state = ingestNormalMessages(session, sessions, rawSend);
          const view = publicDecisions(state);
          for (const d of Object.values(state.decisions)) {
            if (d?.status === 'chosen' && d.hubCardIds?.length) void syncDecisionToHub(d, hubById);
          }
          return {
            ...session,
            messages: cleanedMessages,
            decisions: view.decisions,
            decisionRejects: view.rejected,
          };
        }
        // design 会话：保留原有 decisions，同时若挂接了中台投射卡则输出最新合并视图
        const state = getEditableState(sessions, session);
        for (const d of Object.values(state.decisions || {})) {
          if (d?.status === 'chosen' && d.hubCardIds?.length) void syncDecisionToHub(d, hubById);
        }
        const view = publicDecisions(state);
        if (view.decisions.length || view.rejected.length) {
          return {
            ...session,
            messages: cleanedMessages,
            decisions: view.decisions,
            decisionRejects: view.rejected,
          };
        }
        return cleanedMessages === session.messages ? session : { ...session, messages: cleanedMessages };
      });
    },
    reconcileImplementationTodos(sessionsList = [], existingOpenHubCards = []) {
      for (const session of Array.isArray(sessionsList) ? sessionsList : []) {
        if (session && (session.kind || 'scheduling') === 'scheduling' && !session.workerSession) {
          ingestSchedulingMessages(session);
        }
      }
      const hubQuestions = new Set(
        (Array.isArray(existingOpenHubCards) ? existingOpenHubCards : [])
          .filter(c => c && (!c.state || c.state === 'open'))
          .map(c => `${String(c.lane || c.project || '').trim().toLowerCase()}\0${normalizeDecisionQuestion(c.title || c.question)}`),
      );
      const out = [];
      for (const item of implTodos.values()) {
        if (item.state !== 'open') continue;
        const qKey = `${String(item.lane || item.project || '').trim().toLowerCase()}\0${normalizeDecisionQuestion(item.title)}`;
        const qProjectKey = `${String(item.project || '').trim().toLowerCase()}\0${normalizeDecisionQuestion(item.title)}`;
        if (hubQuestions.has(qKey) || hubQuestions.has(qProjectKey)) continue;
        const { decision: _decision, ...publicCard } = item;
        out.push({ ...publicCard, options: [...item.options] });
      }
      return out;
    },
    hasImplementationTodos() {
      for (const item of implTodos.values()) if (item.state === 'open') return true;
      return false;
    },
    isImplementationTodoId(cardId) {
      const num = Number(cardId);
      return Number.isSafeInteger(num) && implTodos.has(num);
    },
    async settleImplementationTodo(cardId, action, payload = {}, { sessions = null } = {}) {
      const num = Number(cardId);
      const entry = implTodos.get(num);
      if (!entry) return null;
      if (entry.state !== 'open') {
        return {
          id: entry.id,
          state: entry.state,
          answer: entry.answer,
          choice: entry.choice,
          idempotent: true,
          alreadyAnswered: true,
          message: '这张卡已经回答过了',
          schedulingWake: 'skipped',
        };
      }
      if (action === 'answer') {
        if (payload.choice !== undefined) {
          const idx = Number(payload.choice);
          if (!Number.isInteger(idx) || idx < 0 || (Array.isArray(entry.options) && entry.options.length > 0 && idx >= entry.options.length)) {
            throw new DecisionCardError('所选不在这张卡的选项里', { status: 400 });
          }
        } else if (!String(payload.text ?? '').trim()) {
          throw new DecisionCardError('请填写回答内容', { status: 400 });
        }
        const answerText = payload.choice !== undefined
          ? String(entry.options?.[Number(payload.choice)] ?? `选项 ${payload.choice}`)
          : String(payload.text ?? '').trim();
        entry.state = 'decided';
        entry.answer = answerText;
        if (payload.choice !== undefined) entry.choice = Number(payload.choice);
        entry.decidedAt = now().toISOString();
        saveImplTodos();
        const wakeText = `用户已回答卡片 ${entry.id}《${entry.title}》：${answerText || '（未记录答复内容）'}。请继续推进并在本轮给出结论。`;
        let schedulingWake = 'no-session';
        if (typeof sessions?.send === 'function') {
          try {
            await sessions.send(entry.sessionId, wakeText);
            schedulingWake = 'sent';
          } catch { schedulingWake = 'failed'; }
        }
        if (schedulingWake !== 'sent' && typeof postEvent === 'function' && entry.project) {
          try {
            await postEvent({
              id: `card-answer:impl:${entry.id}:${Date.now()}`,
              type: 'scheduling.message',
              subject: entry.lane || `scheduling:${entry.sessionId}`,
              summary: wakeText.slice(0, 120),
              detail: JSON.stringify({ project: entry.project, text: wakeText, cardId: entry.id }),
            });
            schedulingWake = 'sent';
          } catch { /* 保持原有 schedulingWake 状态 */ }
        }
        return { changed: true, id: entry.id, state: 'decided', answer: entry.answer, choice: entry.choice, schedulingWake };
      }
      if (action === 'delegate') {
        entry.state = 'closed';
        entry.closedAt = now().toISOString();
        saveImplTodos();
        const notice = `卡片 #${entry.id}《${entry.title}》已由主人退回调度体系处理，请按工程自愈职责自行决策推进。`;
        if (typeof postEvent === 'function' && entry.project) {
          try {
            await postEvent({
              id: `card-delegate:impl:${entry.id}:${Date.now()}`,
              type: 'scheduling.message',
              subject: entry.lane || `scheduling:${entry.sessionId}`,
              summary: notice.slice(0, 120),
              detail: JSON.stringify({ project: entry.project, text: notice, cardId: entry.id }),
            });
          } catch { /* ignore */ }
        } else if (typeof sessions?.send === 'function') {
          try { await sessions.send(entry.sessionId, notice); } catch { /* ignore */ }
        }
        return { delegated: true, cardId: entry.id, state: 'closed' };
      }
      entry.state = 'closed';
      entry.reason = String(payload.reason || '已处理');
      entry.closedAt = now().toISOString();
      saveImplTodos();
      return { changed: true, id: entry.id, state: 'closed' };
    },
    syncFromHubAction(sessions, cardId, { action, choice, text: answerText } = {}) {
      const targetStr = String(cardId ?? '');
      if (!targetStr) return false;
      let updated = false;
      const applyToState = (sessionId, state) => {
        if (!state?.decisions) return;
        for (const item of Object.values(state.decisions)) {
          if (!item || item.status === 'chosen' || !Array.isArray(item.hubCardIds)) continue;
          if (!item.hubCardIds.some(hid => String(hid) === targetStr)) continue;
          if (action === 'answer') {
            const pickedLabel = choice !== undefined && item.options?.[Number(choice)]
              ? item.options[Number(choice)].label
              : String(answerText || '').trim();
            if (pickedLabel) {
              item.status = 'chosen';
              item.chosen = { option: pickedLabel, by: '主人', source: 'hub', at: now().toISOString() };
              try { persistSessionState(sessionId, state); } catch { /* ignore */ }
              updated = true;
            }
          } else if ((action === 'resolve' || action === 'delegate') && item.id === `hub-${targetStr}`) {
            delete state.decisions[item.id];
            state.order = (state.order || []).filter(id => id !== item.id);
            try { persistSessionState(sessionId, state); } catch { /* ignore */ }
            updated = true;
          }
        }
      };
      for (const [sid, st] of normalStates.entries()) applyToState(sid, st);
      if (sessions?.sessions instanceof Map) {
        for (const [sid, rec] of sessions.sessions.entries()) {
          if (rec?.decisions) applyToState(sid, rec.decisions);
        }
      }
      return updated;
    },
    syncChosenToHub: syncDecisionToHub,
    sendSystemTurn,
    persistSessionState,
  };
}

// 包装会话管理器：不改动 src/scheduling-session.mjs，为普通/设计会话提供统一的会话内选项卡、口头选定、跨端来源和跨通道答复同步。
export function wrapSessionDecisions(sessions, {
  service,
  getOpenHubCards = () => [],
  ErrorClass = DecisionCardError,
  now = () => new Date(),
} = {}) {
  if (!sessions || typeof sessions !== 'object' || typeof sessions.list !== 'function' || sessions[SESSION_DECISIONS_WRAPPED]) {
    return sessions;
  }
  const decisionService = service || createSessionDecisionService({ now });
  const rawList = sessions.list.bind(sessions);
  const rawStart = typeof sessions.start === 'function' ? sessions.start.bind(sessions) : null;
  const rawContinue = typeof sessions.continueSession === 'function' ? sessions.continueSession.bind(sessions) : null;
  const rawSend = typeof sessions.send === 'function' ? sessions.send.bind(sessions) : null;
  const rawPick = typeof sessions.pickDecision === 'function' ? sessions.pickDecision.bind(sessions) : null;
  const rawApprove = typeof sessions.approvePlan === 'function' ? sessions.approvePlan.bind(sessions) : null;
  const knownSessions = new Map();
  const rememberSessions = items => {
    for (const item of Array.isArray(items) ? items : [items]) {
      if (item && typeof item === 'object' && item.id) knownSessions.set(String(item.id), item);
    }
  };

  const makeError = (message, status = 400) => {
    const err = new ErrorClass(message, { status });
    if (err.status === undefined) err.status = status;
    return err;
  };

  sessions.list = (...args) => {
    const rawResult = rawList(...args);
    if (rawResult && typeof rawResult.then === 'function') {
      return rawResult.then(async list => {
        rememberSessions(list);
        let openHubCards = [];
        try { openHubCards = (await getOpenHubCards()) || []; } catch { openHubCards = []; }
        return decisionService.annotateSessions(sessions, list, { openHubCards, rawSend });
      });
    }
    rememberSessions(rawResult);
    let openHubCards = [];
    try {
      const maybeCards = getOpenHubCards();
      if (Array.isArray(maybeCards)) openHubCards = maybeCards;
    } catch { openHubCards = []; }
    return decisionService.annotateSessions(sessions, rawResult, { openHubCards, rawSend });
  };

  if (rawStart) {
    sessions.start = async (...args) => {
      const started = await rawStart(...args);
      rememberSessions(started);
      return started;
    };
  }

  if (rawContinue) {
    sessions.continueSession = async (...args) => {
      const continued = await rawContinue(...args);
      rememberSessions(continued);
      return continued;
    };
  }

  if (rawSend) {
    sessions.send = async (id, messageText, options = {}) => {
      if (!options?.interrupt && messageText && !isSystemDecisionTurnText(messageText) && spokenTarget(messageText)) {
        let session = sessions.sessions instanceof Map
          ? sessions.sessions.get(String(id)) || null
          : knownSessions.get(String(id)) || null;
        if (!session && !(sessions.sessions instanceof Map)) {
          try {
            const list = await rawList();
            rememberSessions(list);
            session = (Array.isArray(list) ? list : []).find(item => item?.id === id) || null;
          } catch { session = null; }
        }
        if (session && (session.kind || 'scheduling') === 'normal' && !session.workerSession) {
          const state = decisionService.getStateForSession(sessions, session);
          const chosen = [];
          for (const pick of matchSpokenChoices(state, messageText)) {
            try {
              chosen.push(pickOption(state, pick.id, pick.option, { by: '主人', source: 'word', now }));
            } catch { /* 已选定或撤下按普通消息发送 */ }
          }
          if (chosen.length) {
            try { decisionService.persistSessionState(session.id, state); } catch { /* ignore */ }
            for (const c of chosen) {
              const rawDecision = state.decisions[c.id];
              if (rawDecision?.hubCardIds?.length) void decisionService.syncChosenToHub(rawDecision);
            }
            const res = await rawSend(id, `${String(messageText)}\n\n${spokenNote(chosen)}`, options);
            const [annotated] = decisionService.annotateSessions(sessions, [res], { rawSend });
            return annotated || res;
          }
        }
        if (session && (session.kind || 'scheduling') === 'design' && !session.workerSession) {
          const res = await rawSend(id, messageText, options);
          const state = decisionService.getStateForSession(sessions, session);
          for (const d of Object.values(state?.decisions || {})) {
            if (d?.status === 'chosen' && d.hubCardIds?.length) void decisionService.syncChosenToHub(d);
          }
          return res;
        }
      }
      return rawSend(id, messageText, options);
    };
  }

  if (rawPick || rawList) {
    sessions.pickDecision = async (id, decisionIdStr, option, { by = '主人', source = 'web', platform = null, other = false } = {}) => {
      const resolvedSource = resolveDecisionSource(source, { platform });
      let list = [];
      try { list = await rawList(); } catch { list = []; }
      const session = (Array.isArray(list) ? list : []).find(item => item?.id === id);

      // 兼容单测中 list() 返回空数组的桩对象：原样委托底层 pickDecision
      if (!session) {
        if (rawPick) return rawPick(id, decisionIdStr, option, { by, source: resolvedSource, other });
        throw makeError('会话不存在（已关闭的会话请先在已归档列表继续）', 404);
      }

      const kind = session.kind || 'scheduling';
      if (!isInSessionDecisionKind(kind) || session.workerSession) {
        throw makeError('只有普通会话和设计会话有会话内决策卡；实施决策请在「待我处理」中处理', 400);
      }
      if (['closing', 'closed'].includes(session.status)) {
        throw makeError('会话已关闭，请在已归档列表继续该会话后再选', 409);
      }
      if (session.status === 'error') {
        throw makeError('会话处于异常状态，选择没有记录；请关闭后在已归档列表继续该会话再选', 409);
      }

      let openHubCards = [];
      try { openHubCards = (await getOpenHubCards()) || []; } catch { openHubCards = []; }
      const hubById = new Map(openHubCards.map(c => [String(c?.id), c]));

      if (kind === 'design' && rawPick) {
        // 先确保最新投射/去重状态已写入会话
        const state = decisionService.getStateForSession(sessions, session);
        const result = await rawPick(id, decisionIdStr, option, { by, source: resolvedSource, other });
        const rawDecision = state?.decisions?.[decisionIdStr];
        if (rawDecision?.hubCardIds?.length) await decisionService.syncChosenToHub(rawDecision, hubById);
        return result;
      }

      // 普通会话（或未提供底层 pickDecision 的会话桩）
      const annotatedList = decisionService.annotateSessions(sessions, [session], { openHubCards, rawSend });
      const currentSession = annotatedList[0] || session;
      const state = decisionService.getStateForSession(sessions, currentSession);
      let pickedCard;
      try {
        pickedCard = pickOption(state, decisionIdStr, option, { by, source: resolvedSource, other, now });
      } catch (error) {
        if (error instanceof DecisionCardError) throw makeError(error.message, error.status);
        throw error;
      }
      try {
        decisionService.persistSessionState(currentSession.id, state);
      } catch {
        state.decisions[decisionIdStr].status = 'pending';
        state.decisions[decisionIdStr].chosen = null;
        throw makeError('决策保存失败，请重试', 500);
      }
      const rawDecision = state.decisions[decisionIdStr];
      if (rawDecision?.hubCardIds?.length) await decisionService.syncChosenToHub(rawDecision, hubById);
      await decisionService.sendSystemTurn(sessions, currentSession.id, writebackText(pickedCard), rawSend);
      const refreshed = (await rawList()).find(item => item?.id === id) || currentSession;
      return decisionService.annotateSessions(sessions, [refreshed], { openHubCards, rawSend })[0];
    };
  }

  if (rawApprove) {
    sessions.approvePlan = async (id, ...rest) => rawApprove(id, ...rest);
  }

  Object.defineProperty(sessions, SESSION_DECISIONS_WRAPPED, { value: decisionService });
  return sessions;
}
