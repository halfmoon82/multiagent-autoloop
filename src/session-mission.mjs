// 会话主线目标卡（校验/规范化/置顶文案）与回合末本地门检纯函数：只做本地规则判定，不调模型、不读写文件。
export const MISSION_GATE_PREFIX = '【回合末本地门检】';
export const MAX_GATE_AUTO_CONTINUES = 3;

export class MissionValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MissionValidationError';
    this.status = 400;
  }
}

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const fail = message => { throw new MissionValidationError(message); };

export function mergeMission(current, patch, { now = () => new Date() } = {}) {
  if (!isPlainObject(patch)) fail('mission 更新内容必须是 JSON 对象');
  const base = isPlainObject(current) ? current : {};
  const textField = (key, max) => {
    if (!Object.hasOwn(patch, key)) return typeof base[key] === 'string' ? base[key] : '';
    const value = patch[key];
    if (typeof value !== 'string') fail(`${key} 必须是字符串`);
    if (value.length > max) fail(`${key} 不能超过 ${max} 字`);
    return value;
  };
  const goal = textField('goal', 500);
  const authorizedScope = textField('authorizedScope', 2000);
  const ownerBoundary = textField('ownerBoundary', 2000);

  let items;
  if (Object.hasOwn(patch, 'items')) {
    if (!Array.isArray(patch.items)) fail('items 必须是数组');
    if (patch.items.length > 50) fail('items 不能超过 50 项');
    const usedIds = new Set();
    items = patch.items.map((item, index) => {
      if (!isPlainObject(item)) fail(`items[${index}] 必须是对象`);
      if (typeof item.text !== 'string' || !item.text.trim()) fail(`items[${index}].text 不能为空`);
      if (item.text.length > 300) fail(`items[${index}].text 不能超过 300 字`);
      if (item.done !== undefined && typeof item.done !== 'boolean') fail(`items[${index}].done 必须是布尔值`);
      if (item.id !== undefined && typeof item.id !== 'string') fail(`items[${index}].id 必须是字符串`);
      let id = typeof item.id === 'string' ? item.id.trim() : '';
      if (id.length > 64) fail(`items[${index}].id 不能超过 64 字`);
      if (!id) {
        let candidate = `m${index + 1}`;
        let suffix = 1;
        while (usedIds.has(candidate)) candidate = `m${index + 1}-${suffix++}`;
        id = candidate;
      } else if (usedIds.has(id)) {
        const prefix = id.slice(0, 58);
        let n = 2;
        while (usedIds.has(`${prefix}-${n}`)) n += 1;
        id = `${prefix}-${n}`;
      }
      usedIds.add(id);
      return { id, text: item.text, done: item.done === true };
    });
  } else {
    items = Array.isArray(base.items)
      ? base.items.map((item, index) => ({ id: String(item?.id || `m${index + 1}`), text: String(item?.text ?? ''), done: item?.done === true }))
      : [];
  }

  const hasPrs = Object.hasOwn(patch, 'prs') || Object.hasOwn(base, 'prs');
  let prs;
  if (hasPrs) {
    const rawPrs = Object.hasOwn(patch, 'prs') ? patch.prs : (Array.isArray(base.prs) ? base.prs : []);
    if (!Array.isArray(rawPrs)) fail('prs 必须是数组');
    if (rawPrs.length > 10) fail('prs 不能超过 10 项');
    prs = rawPrs.map(item => {
      if (!isPlainObject(item)) fail('prs 项必须是对象');
      const number = Number(item.number);
      if (!Number.isSafeInteger(number) || number <= 0) fail('PR number 必须是正整数');
      const str = (value, max) => String(value ?? '').slice(0, max);
      return { number, repo: str(item.repo, 120), state: str(item.state, 20), reviewDecision: str(item.reviewDecision, 40), ci: str(item.ci, 20), url: str(item.url, 300) };
    });
  }

  return { goal, items, ...(hasPrs ? { prs } : {}), authorizedScope, ownerBoundary, updatedAt: now().toISOString() };
}

export function buildMissionPromptBlock(mission, sessionId) {
  if (!mission || typeof mission !== 'object') return '';
  const items = Array.isArray(mission.items) ? mission.items : [];
  const done = items.filter(item => item?.done === true).length;
  const list = items.map(item => `[${item?.done ? 'x' : ' '}] ${item?.text ?? ''}`).join('；');
  const prs = Array.isArray(mission.prs) ? mission.prs : [];
  const prText = prs.length ? `对应PR：${prs.map(item => `#${item.number}${item.repo ? `(${item.repo})` : ''} ${item.state || '?'}${item.ci ? ` ${item.ci}` : ''}`).join('、')}；` : '';
  return `【本会话主线目标卡 · 每轮固定置顶】主线：${mission.goal || ''}；进度：${done}/${items.length}（${list || '暂无子项'}）；已授权直推：${mission.authorizedScope || ''}；需主人拍板边界：${mission.ownerBoundary || ''}（勿越界，遇边界即停靠）。${prText}进度更新接口：PUT /api/scheduling-sessions/${sessionId}/mission。`;
}

const WAIT_REPLY_RE = /(等(后台|审阅|合并|远端)|跑完.{0,6}通知|等通知|后台.{0,6}通知我)/;
const POLITE_CONTINUE_RE = /(要不要(继续|现在)|需要我现在|是否继续下一步|要我继续|接下来需要我|需要我继续)/;
// #1620 结构化端点状态声明：模型在回合末显式声明端点状态时，门检只认声明而非措辞猜测。
// 形式：回复中出现 JSON 字段 "endpointStatus"（取值 done / blocked-external / wait-owner）。
const ENDPOINT_STATUS_RE = /"endpointStatus"\s*:\s*"(done|blocked-external|wait-owner)"/;
const HARD_GATE_RES = [
  /缺少.{0,6}(凭据|密钥|key|token)/i,
  /(请提供|需提供|需要).{0,6}(凭据|密钥|key|token)/i,
  /(需要.{0,8}真机|需真机|真机人工操作)/,
  /【隐藏区互动】/,
  /(删除|清空).{0,12}(线上|生产|用户数据|数据库)/,
  /(对外发消息|对外发送|公开发布|对外发布)/,
  /(隐私|财务|付费|预算|产品方向).{0,16}(取舍|拍板|决定|需要主人)/,
  /```[a-zA-Z]*\s*[\s\S]*?"decisions"\s*:\s*\[/,
];

export function hasSessionOpenReviewTracking(sweepState, sessionId) {
  const prs = sweepState && typeof sweepState === 'object' ? sweepState.prs : null;
  if (!prs || typeof prs !== 'object' || !sessionId) return false;
  return Object.values(prs).some(item => item && typeof item === 'object'
    && item.session === sessionId && item.done !== true && item.closed !== true);
}

function countOf(value) {
  if (value instanceof Map || value instanceof Set) return value.size;
  if (Array.isArray(value)) return value.length;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.trunc(value);
  return 0;
}

export function evaluateTurnGate(input = {}) {
  const skip = reason => ({ action: 'skip', reason });
  const kind = input.kind || 'normal';
  const status = input.status || 'idle';
  if (kind === 'scheduling') return skip('scheduling');
  if (kind === 'design') return skip('design');
  if (input.closed || input.closing || ['closing', 'closed', 'error'].includes(status)) return skip('closed-or-error');
  if (status !== 'idle') return skip('not-idle');
  if (input.workerSession) return skip('worker-session');
  if (countOf(input.pendingPermissions) > 0) return skip('pending-permissions');
  if (countOf(input.pendingDecisions) > 0) return skip('pending-decisions');
  if (countOf(input.queueLength) > 0) return skip('queue-not-empty');

  const reply = String(input.reply || '');
  if (!reply.trim()) return skip('empty-reply');
  if (HARD_GATE_RES.some(re => re.test(reply))) return skip('hard-gate');

  const mission = input.mission;
  const items = Array.isArray(mission?.items) ? mission.items : [];
  if (items.length > 0 && items.every(item => item?.done === true)) return skip('mission-complete');

  // #1620：模型显式声明了结构化端点状态时只认声明（做完→停靠；阻塞待外部/等主人→停靠），不再按措辞猜。
  const endpoint = ENDPOINT_STATUS_RE.exec(reply);
  if (endpoint) return skip(endpoint[1] === 'done' ? 'endpoint-done' : 'endpoint-blocked');

  const count = Number.isSafeInteger(input.consecutiveCount) && input.consecutiveCount > 0 ? input.consecutiveCount : 0;
  const hasOpenAuthorizedWork = items.some(item => item && item.done !== true) && String(mission?.authorizedScope || '').trim();
  const waitMatched = WAIT_REPLY_RE.test(reply);
  let gateKind = null;
  if (waitMatched) {
    if (!input.hasOpenReviewTracking && !input.hasExternalWake && !input.hasScheduledTimer) gateKind = 'A';
  } else if (hasOpenAuthorizedWork && POLITE_CONTINUE_RE.test(reply)) {
    gateKind = 'B';
  } else if (hasOpenAuthorizedWork) {
    // 已登记外部等待（审阅追踪/外部回传/定时器）时陈述式收尾不默认续推：真实回传到达后会自然唤醒，
    // 续推只会与回传赛跑、连推多轮空转（#1620 复审 P2）。
    if (input.hasOpenReviewTracking || input.hasExternalWake || input.hasScheduledTimer) return skip('external-wait-registered');
    // #1620 决策 d1：默认续推——陈述式收尾等任何非硬卡点收尾，只要主线有已授权未完成项就继续推进，
    // 不再依赖措辞正则命中；上限与重置逻辑与 A/B 一致。
    gateKind = 'default';
  }
  if (!gateKind) return skip('no-trigger');

  if (count >= MAX_GATE_AUTO_CONTINUES) {
    return {
      action: 'stop',
      reason: 'consecutive-limit',
      gateKind,
      consecutiveCount: count,
      prompt: `${MISSION_GATE_PREFIX}已连续自动推进 ${MAX_GATE_AUTO_CONTINUES} 轮仍停在未完成状态（达到连续上限 ${count}/${MAX_GATE_AUTO_CONTINUES}），已停止自动续推并保持待命；请主人查看处理或等真实外部回传到达后再继续（主人新发言或真实外部回传后计数重置为 0）。`,
    };
  }

  const nextCount = count + 1;
  const prompt = gateKind === 'A'
    ? `${MISSION_GATE_PREFIX}未查到已登记异步回传却声称等待通知，请补齐真实回传登记或现在继续推进可执行步骤（不要空口等通知，连续 ${nextCount}/${MAX_GATE_AUTO_CONTINUES}）。`
    : `${MISSION_GATE_PREFIX}主线仍有已授权未完成项且未遇硬卡点，默认推进已授权未完主线（连续 ${nextCount}/${MAX_GATE_AUTO_CONTINUES}），请直接执行下一步并同步主线勾选进度。`;
  return {
    action: 'continue',
    reason: gateKind === 'A' ? 'empty-wait' : (gateKind === 'B' ? 'polite-question' : 'default-continue'),
    gateKind,
    consecutiveCount: nextCount,
    prompt,
  };
}
