// 管理后台视图模型（与网页版 public/admin-platform-models.mjs、public/views.mjs renderEnvironment 同口径）：
// 平台与模型 = 只读字段（平台、默认模型、可选模型数）+ 可编辑草稿（开关、三档模型、工作分配、会话档位）；
// 运行环境 = 只读在线状态与待复查。纯函数、不碰 DOM/网络；只取真实字段，缺失给网页版同款空态，不编造。

export const ADMIN_TIERS = Object.freeze([['light', '便宜档'], ['standard', '中档'], ['heavy', '高档']]);
export const ADMIN_OPTIONAL_TIER = Object.freeze(['xhigh', '专家档（选填）']);
export const ADMIN_ALL_TIERS = Object.freeze([...ADMIN_TIERS, ADMIN_OPTIONAL_TIER]);
export const ADMIN_SESSION_TIERS = Object.freeze([...ADMIN_TIERS, ['xhigh', '专家档（xhigh）']]);
export const ADMIN_ROLE_ROWS = Object.freeze([
  { key: 'dev', title: '开发', hint: 'DAG 节点开发', auto: '按节点自动 · 默认低档' },
  { key: 'review', title: '审阅', hint: 'DAG 节点独立审阅', auto: '按节点自动 · 默认低档' },
  { key: 'coord', title: '调度会话', hint: '诊断、协调、派发' },
  { key: 'design', title: '设计会话', hint: 'PRD / Spec / DAG 规划', session: true },
  { key: 'normal', title: '普通会话', hint: '问答、分析、普通开发', session: true },
]);
export const ADMIN_EMPTY = Object.freeze({
  environment: '还没有在线运行环境。',
  timers: '没有等待到期的复查。',
  platforms: '未发现可用的执行平台。',
});

const clone = value => JSON.parse(JSON.stringify(value));
const object = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const array = value => (Array.isArray(value) ? value : []);
const blankTiers = () => ({ light: '', standard: '', heavy: '' });
export const tiersComplete = tiers => Boolean(tiers && ADMIN_TIERS.every(([tier]) => String(tiers[tier] || '').trim()));

export function assignmentReason(platform, role, draft) {
  if (platform.access === 'read' && role !== 'review') return '只读执行者不能承担开发、调度或可写会话';
  if (!tiersComplete(draft.platforms[platform.id])) return '尚未配齐三档模型';
  if (['design', 'normal'].includes(role)) {
    if (!platform.sessionCapable) return platform.unavailableReason || '会话适配器未验证';
    if (platform.sessionSelectable !== true && platform.availability !== 'available') return platform.unavailableReason || '平台状态尚未核实';
  }
  return '';
}

export function modelChoiceOptions(platform) {
  return (platform.modelOptions || (platform.models || []).map(id => ({ id, label: id })))
    .map(m => [m.id, `${m.label}${m.label !== m.id ? ` · ${m.id}` : ''}${m.credits ? ` · ${m.credits}` : ''}${m.support === 'unknown' ? '（已配置，支持情况未核实）' : ''}`]);
}

export function runtimeValidationSummary(proof) {
  const status = { 'recent-success': '近期成功（连接）', expired: '已过期', failed: '最近尝试失败', pending: '验证中', invalidated: '配置或 CLI 已变更', unverified: '未验证' }[proof?.status] || '未验证';
  const parts = [status];
  if (proof?.requestedModel) parts.push(`请求：${proof.requestedModel}`);
  if (proof?.reportedModel) parts.push(`报告：${proof.reportedModel}`);
  if (proof?.source === 'server-acp-prompt') parts.push('来源：服务端 ACP prompt');
  if (proof?.source === 'server-acp-session') parts.push('来源：服务端 ACP 会话');
  if (proof?.verifiedAt) parts.push(`验证：${proof.verifiedAt}`);
  else if (proof?.attemptedAt) parts.push(`尝试：${proof.attemptedAt}`);
  if (proof?.expiresAt) parts.push(`到期：${proof.expiresAt}`);
  return parts.join(' · ');
}

// 服务端响应形态校验：形态不对直接报错回显，不用默认值掩盖。
export function validatePlatformModels(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.platforms)) throw new Error('平台与模型数据格式不正确，未读取到平台列表');
  for (const key of ['roles', 'sessions', 'suggested']) if (!object(data[key]) || data[key] === null) throw new Error(`平台与模型数据缺少 ${key}`);
  return data;
}

// 初始草稿：开关始终显示真实状态；首次进入预填建议值，人打开开关并保存才生效（同网页版）。
export function initialAdminDraft(data) {
  const saved = Boolean(data.lastSaved);
  const suggested = object(object(data.suggested).platforms);
  const platforms = {};
  for (const platform of array(data.platforms)) {
    platforms[platform.id] = platform.tiers ? { ...platform.tiers } : saved ? blankTiers() : { ...(suggested[platform.id] || blankTiers()) };
  }
  const sessions = clone(object(data.sessions));
  for (const kind of ['design', 'normal']) if (!sessions[kind]?.platform) sessions[kind] = { ...object(object(data.suggested).sessions)[kind] };
  const billingByPlatform = Object.fromEntries(array(data.platforms).map(platform => [platform.id, platform.billingMode || 'unknown']));
  return { enabled: data.enabled === true, platforms, roles: clone(object(data.roles)), sessions, billingByPlatform };
}

// 分类型默认平台（P2-1）：只在分档 enabled 时生效，取 saved.sessions.<kind>.platform，与服务端
// src/platform-models.mjs 的会话启动口径一致（saved?.enabled === true ? item?.platform : null）。
// /api/session-platforms 的 isDefault 是 design/normal 并集，不能用来按会话类型推断默认平台。
// 取不到（未开启 / 无该类型 / 未选平台）返回空串，调用方回退旧口径，不阻断创建。
export function sessionDefaultPlatformId(data, kind = 'normal') {
  if (!data || typeof data !== 'object' || data.enabled !== true) return '';
  const item = data.sessions && typeof data.sessions === 'object' ? data.sessions[kind] : null;
  return String(item?.platform ?? '').trim();
}

// 会话默认档位有效值：设为 xhigh 但所选平台未配专家档时，读/启动侧回退 heavy（与服务端同口径）。
export function effectiveAdminSessionTier(draft, kind = 'design') {
  const item = draft?.sessions?.[kind];
  if (!item) return { tier: kind === 'design' ? 'heavy' : 'standard', fellBack: false };
  const hasXhigh = Boolean(String(draft?.platforms?.[item.platform]?.xhigh || '').trim());
  return item.tier === 'xhigh' && !hasXhigh ? { tier: 'heavy', fellBack: true } : { tier: item.tier, fellBack: false };
}

export function adminPreviewLines(data, draft) {
  const name = id => array(data.platforms).find(p => p.id === id)?.name || id || '未选择';
  const model = (id, tier) => draft.platforms[id]?.[tier] || '平台默认';
  const pick = (id, tier) => `${name(id)} · ${model(id, tier)}`;
  if (!draft.enabled) return ['分档已关闭：所有工作沿用各平台默认模型。'];
  const { dev, review, coord } = draft.roles;
  const design = draft.sessions.design;
  const normal = draft.sessions.normal;
  const { tier: designTier, fellBack: designFellBack } = effectiveAdminSessionTier(draft, 'design');
  const { tier: normalTier, fellBack: normalFellBack } = effectiveAdminSessionTier(draft, 'normal');
  return [
    `小节点开发 → ${pick(dev?.primary, 'light')}　|　${name(dev?.primary)} 被频限时 → ${pick(dev?.fallback, 'light')}`,
    `普通首轮审阅 → ${pick(review?.primary, 'light')}　|　资金/数据/安全节点审阅 → ${pick(review?.primary, 'heavy')}`,
    `调度会话 → ${pick(coord?.primary, draft.sessions.coord?.tier)}　|　新建设计会话 → ${pick(design?.platform, designTier)}${designFellBack ? '（未配专家档，回退高档）' : ''}　|　新建普通会话 → ${pick(normal?.platform, normalTier)}${normalFellBack ? '（未配专家档，回退高档）' : ''}`,
  ];
}

// 保存请求体：只带至少配了一档（含选填专家档 xhigh）的平台（同网页版 submit）。
export function buildAdminSavePayload(draft) {
  const platforms = Object.fromEntries(Object.entries(draft.platforms)
    .filter(([, tiers]) => ADMIN_ALL_TIERS.some(([tier]) => String(tiers?.[tier] || '').trim())));
  return { ...draft, platforms };
}

// 平台与模型页面模型：只读字段 + 草稿 + 保存前确认摘要。
export function buildAdminPlatformPage(data) {
  const valid = validatePlatformModels(data);
  const platforms = array(valid.platforms).map(platform => ({
    id: platform.id,
    name: platform.name || platform.id,
    defaultModel: platform.defaultModel || '未配置',
    modelCount: Array.isArray(platform.models) ? platform.models.length : null,
    models: Array.isArray(platform.models) ? [...platform.models] : null,
    modelOptions: Array.isArray(platform.modelOptions) ? platform.modelOptions.map(item => ({ ...item })) : null,
    modelStatus: platform.modelStatus,
    availability: platform.availability,
    unavailableReason: platform.unavailableReason,
    sessionCapable: platform.sessionCapable !== false,
    sessionSelectable: platform.sessionSelectable,
    authStatus: platform.authStatus,
    runtimeValidation: platform.runtimeValidation,
    access: platform.access || null,
    isNew: Boolean(valid.lastSaved) && !platform.tiers,
  }));
  return {
    platforms, empty: platforms.length === 0, emptyReason: ADMIN_EMPTY.platforms,
    draft: initialAdminDraft(valid),
    lastSaved: valid.lastSaved ? { at: valid.lastSaved.at || null, backup: valid.lastSaved.backup || '无' } : null,
    confirm: '保存会改动真实调度配置：先自动备份，再更新执行者与分档规则；原有规则保留作兜底。正在运行的节点和已打开的会话不受影响。',
    floors: [
      '资金、数据、安全类敏感底线不变：此类节点开发至少中档、审阅高档。',
      '取消按文件数推档：普通改动开发与审阅默认低档，按节点自动定档。',
      '整合审阅按全链真实风险与跨端交互复杂度定档，不再固定高档；高档节点缺合法理由会被新版计划门禁拦截。',
      '同一节点失败 3 次按失败证据升一档（仅能力缺口类）；计划里可为单个节点指定档位（底线仍生效），任何失败绝不自动进入专家档（xhigh）。',
    ],
  };
}

// 运行环境：来自 /api/state 的 agents/channels 在线状态与 timers 待复查，和网页版 renderEnvironment/renderTimers 同口径。
export function buildAdminRuntime(snapshot) {
  const available = Boolean(snapshot?.available?.state);
  const error = snapshot?.errors?.state || null;
  const state = object(snapshot?.state);
  if (!available) {
    return { ready: false, error, environment: [], timers: [], environmentReason: `状态数据缺失：${error || '未读取到控制台状态'}（不编造在线状态）`, timersReason: ADMIN_EMPTY.timers };
  }
  const environment = [...array(state.agents), ...array(state.channels)].map(item => ({
    name: String(item?.name || item?.id || '').trim() || '未命名',
    kind: String(item?.worker || '').trim() || '通知通道',
    online: item?.online === true,
    statusLabel: item?.online ? '在线' : '离线',
  }));
  const timers = array(state.timers).map(timer => ({
    rule: String(timer?.rule || '').trim(), about: String(timer?.about || timer?.key || '').trim(), at: String(timer?.at || '').trim() || null,
  }));
  return { ready: true, error: null, environment, timers, environmentReason: ADMIN_EMPTY.environment, timersReason: ADMIN_EMPTY.timers };
}
