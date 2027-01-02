// 人工卡片产品语言质量门：只读校验，不改写业务内容、不自动作答、不删除卡片。
// 不合格卡返回可测试的错误清单并退回调度方重写；纯工程卡标记 route=scheduler。

export class CardQualityError extends Error {
  constructor(errors) {
    super('卡片未通过产品语言质量门');
    this.name = 'CardQualityError';
    this.errors = errors;
  }
}

const ACK_ONLY_OPTION_RE = /^(?:我?已处理|知道了?|关闭|结案|忽略|ok|ack)$/i;
const CONFIRM_OPTION_RE = /^(?:确认|好的?)$/i;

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

// 明确凭据/密钥/真机操作授权请求：纯通知卡片豁免拦截的唯一人工阻塞口子（Spec §2.4）。
const AUTH_OR_DEVICE_REQUEST_RE = /(?:密码|验证码|密钥|登录|凭据|token|api\s*key|二维码|扫码|真机|实体设备|设备授权|人工授权|本人操作|亲自)/i;
const HUB_FAILURE_NOTICE_KEY_RE = /^run:[1-9][0-9]*:(?:failing|stopped)(?:$|:)/i;

// 输入卡片对象或纯文本：判断是否含明确的凭据/密钥/真机操作授权请求。
// Hub 自动失败通知（run:<id>:failing|stopped）的报错文本里出现 token/登录 等词不算授权请求。
export function hasExplicitAuthOrDeviceRequest(cardOrText = '') {
  if (typeof cardOrText === 'string') return AUTH_OR_DEVICE_REQUEST_RE.test(cardOrText);
  const card = cardOrText && typeof cardOrText === 'object' ? cardOrText : {};
  if (card.kind === 'notice' && HUB_FAILURE_NOTICE_KEY_RE.test(String(card.key ?? '')) && realDecisionOptions(card).length < 2) {
    return false;
  }
  const labels = (Array.isArray(card.options) ? card.options : []).map(opt => (
    typeof opt === 'string' ? opt : String(opt?.label ?? opt?.name ?? opt?.title ?? opt?.value ?? '')
  ));
  const haystack = [card.title, card.text, card.background, card.about, card.reason, card.decisionReason, ...labels].filter(Boolean).join(' ');
  return AUTH_OR_DEVICE_REQUEST_RE.test(haystack);
}

const SOURCE_PATH_RE = /(^|[\s（(])([./][\w./-]+\.(mjs|js|json|md|log|ts|sh|yaml|yml))|(\b[\w-]+\.(mjs|js|json|ts|log)\b)/i;
const CODE_CALL_RE = /\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\(\)/;
const STACK_RE = /\b(?:TypeError|ReferenceError|SyntaxError|Traceback)\b|堆栈/;

const JARGON_PATTERNS = [
  { label: '内部文件名或路径', match: SOURCE_PATH_RE },
  { label: '代码标识符', match: /\b[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\b/ },
  { label: '函数调用', match: /\b[A-Za-z_$][\w$]*\(\)/ },
  {
    label: '技术术语',
    match: /\b(worktree|commit|merge|rebase|push|git|npm|node|schema|digest|cron|rollback|trace|TypeError|Traceback|CLI|API|HTTP|JSON|ACP|SDK|sha256|TODO|FIXME)\b/i,
  },
  { label: '技术表述', match: /(函数名|堆栈|内部文件名|接口名|目录路径|打补丁|重新编译|回滚分支)/ },
];

const PRODUCT_IMPACT = /(用户|客户|收入|成本|费用|预算|功能|上线|发布|体验|隐私|资金|品牌|责任|影响|后果)/;

// F2 正交豁免：卡片不含内部源码路径、函数调用或堆栈时，用户侧凭据/域名词汇（API Key / API 密钥 / Token / HTTPS）不触发黑话拦截。
function stripOrthogonalCredentialTerms(text) {
  if (SOURCE_PATH_RE.test(text) || CODE_CALL_RE.test(text) || STACK_RE.test(text)) return text;
  return text
    .replace(/https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[^\s）)"']*)?/gi, ' ')
    .replace(/\bAPI\s*(?:Key\b|密钥|Token\b)/gi, ' ')
    .replace(/API密钥/gi, ' ')
    .replace(/\b(?:Access\s+|Auth\s+|Bearer\s+)?Token\b/gi, ' ')
    .replace(/\bHTTPS\b/gi, ' ');
}

export function jargonIn(text) {
  const target = stripOrthogonalCredentialTerms(String(text ?? ''));
  const found = [];
  for (const pattern of JARGON_PATTERNS) if (pattern.match.test(target)) found.push(pattern.label);
  return [...new Set(found)];
}

function error(code, field, message) { return { code, field, message }; }

function collectOptionLabels(options = []) {
  const labels = new Set();
  for (const opt of options) {
    if (typeof opt === 'string') {
      const full = opt.trim();
      if (full) {
        labels.add(full);
        const head = full.split(/[（(]/)[0].trim();
        if (head) labels.add(head);
      }
    } else if (opt && typeof opt === 'object') {
      const label = String(opt.label ?? opt.name ?? opt.title ?? opt.value ?? '').trim();
      if (label) labels.add(label);
    }
  }
  return labels;
}

export function validateCardQuality(card = {}) {
  const errors = [];
  const title = String(card.title ?? '').trim();
  const background = String(card.background ?? card.text ?? '').trim();
  const reason = String(card.reason ?? card.decisionReason ?? card.impact ?? '').trim();
  const jargon = jargonIn(`${background} ${title}`);

  if (!title) errors.push(error('TITLE_MISSING', 'title', '标题缺失：必须是一句完整的决策问题'));
  else if (!/[?？]$/.test(title) && !/(是否|还是|要不要|该不该|能否|选哪|哪种|如何选择)/.test(title)) {
    errors.push(error('TITLE_NOT_QUESTION', 'title', '标题必须是一句完整的决策问题'));
  }

  if (!background) errors.push(error('BACKGROUND_MISSING', 'background', '背景缺失：必须用产品经理能听懂的话说明发生了什么'));
  if (jargon.length) errors.push(error('TECH_JARGON', 'background', `背景含技术黑话：${jargon.join('、')}`, jargon));
  if (!reason && !/(不决定|后果|为什么现在|需要现在决定|拖下去|待决|请拍板|请确认|待确认)/.test(background)) {
    errors.push(error('REASON_MISSING', 'reason', '必须说明待决原因与不决定的后果'));
  }

  const options = Array.isArray(card.options) ? card.options : [];
  const substantiveOptions = realDecisionOptions(card);
  if (!options.length) errors.push(error('OPTIONS_EMPTY', 'options', '至少提供两个选项'));
  if (substantiveOptions.length < 2) {
    errors.push(error('OPTIONS_TOO_FEW', 'options', '至少提供两个真实决策选项（单选或纯知晓按钮无效）'));
  }

  options.forEach((option, index) => {
    const field = `options[${index}]`;
    if (typeof option === 'string') {
      if (!/(收益|好处|利[:：]|优点[:：]?)/.test(option)) errors.push(error('OPTION_BENEFIT_MISSING', field, '每个选项必须注明收益'));
      if (!/(代价|成本|风险|弊[:：]|缺点[:：]?)/.test(option)) errors.push(error('OPTION_COST_MISSING', field, '每个选项必须注明代价'));
    } else if (option && typeof option === 'object') {
      const benefit = String(option.benefit ?? option.gain ?? option.pros ?? '').trim();
      const cost = String(option.cost ?? option.price ?? option.cons ?? '').trim();
      if (!benefit) errors.push(error('OPTION_BENEFIT_MISSING', field, '每个选项必须注明收益'));
      if (!cost) errors.push(error('OPTION_COST_MISSING', field, '每个选项必须注明代价'));
    } else errors.push(error('OPTION_INVALID', field, '选项内容无效'));
  });

  const optionLabels = collectOptionLabels(options);
  if (card.recommendation != null && card.recommendation !== '') {
    if (typeof card.recommendation === 'string') {
      const recLabel = card.recommendation.trim();
      const recReason = String(card.recommendationReason ?? card.reason ?? '').trim();
      if (!recReason) errors.push(error('RECOMMENDATION_REASON_MISSING', 'recommendation', '有推荐项时必须说明推荐理由'));
      if (recLabel && optionLabels.size > 0 && !optionLabels.has(recLabel)) {
        errors.push(error('RECOMMENDATION_OPTION_MISMATCH', 'recommendation', '推荐项必须属于候选选项标签之一'));
      }
    } else if (typeof card.recommendation === 'object') {
      const recLabel = String(card.recommendation.label ?? card.recommendation.option ?? card.recommendation.value ?? '').trim();
      const recReason = String(card.recommendation.reason ?? card.recommendationReason ?? '').trim();
      if (!recReason) errors.push(error('RECOMMENDATION_REASON_MISSING', 'recommendation', '有推荐项时必须说明推荐理由'));
      if (recLabel && optionLabels.size > 0 && !optionLabels.has(recLabel)) {
        errors.push(error('RECOMMENDATION_OPTION_MISMATCH', 'recommendation', '推荐项必须属于候选选项标签之一'));
      }
    } else {
      errors.push(error('RECOMMENDATION_REASON_MISSING', 'recommendation', '有推荐项时必须说明推荐理由'));
    }
  }

  const pureEngineering = jargon.length >= 2 && !PRODUCT_IMPACT.test(`${title} ${background}`);
  return { ok: errors.length === 0, errors, route: pureEngineering ? 'scheduler' : errors.length ? 'unknown' : 'human' };
}

export function assertCardQuality(card) {
  const result = validateCardQuality(card);
  if (!result.ok) throw new CardQualityError(result.errors);
  return result;
}
