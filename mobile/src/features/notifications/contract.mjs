// 系统通知与锁屏直复共享契约（Spec §7 & Spec §2.2 双端长文本系统通知）。
// 纯函数：不触碰浏览器全局、不依赖 Node 内置模块，移动端打包器与 Node 边界测试都可导入。
// 通知内容只由白名单字段构建，并强制做疑似凭据脱敏与合法 UTF-16 / 字素簇边界截断。

export const CHAIN_DONE_KIND = 'chain-done';
export const CHAIN_DONE_EVENT_TYPE = 'dag.chain.complete';

export const NOTIFICATION_KINDS = Object.freeze({
  TODO: 'todo',
  NODE_DONE: 'node-done',
  CHAIN_DONE: CHAIN_DONE_KIND,
  SESSION_REPLY: 'session-reply',
  PERMISSION: 'permission-request',
});
export const NODE_DONE_OUTCOMES = Object.freeze(['done']);

// 锁屏直复需系统生物识别；进入 App 后的点击定位路径不额外加验证门槛。
export const DIRECT_REPLY_REQUIRES_BIOMETRIC = true;
export const OPEN_APP_REQUIRES_BIOMETRIC = false;

// 只清洗「疑似凭据值」：凭据键=值、常见令牌前缀、Bearer 令牌。普通项目名、摘要、commit 不受影响。
const SECRET_PATTERNS = Object.freeze([
  [/\b(token|password|passwd|secret|api[_-]?key|apikey|private[_-]?key|credentials?|authorization)\s*[:=]\s*\S+/gi, '$1=[已隐藏]'],
  [/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[A-Za-z0-9_\-]+/gi, '[已隐藏]'],
  [/\bBearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [已隐藏]'],
]);
export function redactSecrets(value) {
  let text = String(value ?? '');
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text;
}

// 保证任意输入转为合法 UTF-16（替换孤立高/低代理项为 U+FFFD），杜绝序列化或推送时报非法编码。
export function toWellFormedText(value) {
  const raw = String(value ?? '');
  if (typeof raw.toWellFormed === 'function') return raw.toWellFormed();
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { out += raw[i] + raw[i + 1]; i += 1; continue; }
      out += '\ufffd';
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else out += raw[i];
  }
  return out;
}

const GRAPHEME_SEGMENTER = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh', { granularity: 'grapheme' })
  : null;

export function splitGraphemes(value) {
  const safe = toWellFormedText(value);
  if (!safe) return [];
  return GRAPHEME_SEGMENTER
    ? Array.from(GRAPHEME_SEGMENTER.segment(safe), item => item.segment)
    : Array.from(safe);
}

export function truncateGraphemes(value, max = 240, ellipsis = '') {
  const limit = Math.max(0, Math.floor(Number(max) || 0));
  if (!limit) return '';
  const units = splitGraphemes(value);
  if (units.length <= limit) return units.join('');
  const suffix = toWellFormedText(ellipsis);
  const suffixUnits = suffix ? splitGraphemes(suffix) : [];
  if (!suffixUnits.length || limit <= suffixUnits.length) return units.slice(0, limit).join('');
  return `${units.slice(0, limit - suffixUnits.length).join('')}${suffix}`;
}

// 单行清洗：去控制字符、折叠空白、按字素簇安全截断。
export function sanitizeText(value, max = 240) {
  const normalized = toWellFormedText(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateGraphemes(normalized, max, '');
}

// 多行清洗：保留段落换行、移除除换行外的控制字符、折叠过多空行，按字素簇安全截断。
export function sanitizeMultilineText(value, max = 1600) {
  const normalized = toWellFormedText(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return truncateGraphemes(normalized, max, '…');
}

// 保持单参签名供 `.map(clean)` 安全调用；带长度上限走内部 cleanLimit。
export const clean = value => sanitizeText(redactSecrets(value));
const cleanLimit = (value, max = 240) => sanitizeText(redactSecrets(value), max);
export const cleanMultiline = (value, max = 1600) => sanitizeMultilineText(redactSecrets(value), max);

export function projectLabel(cwd) {
  const text = String(cwd ?? '').trim().replace(/[/\\]+$/, '');
  if (!text) return '未识别';
  return text.split(/[/\\]/).filter(Boolean).pop() || text;
}

export function notificationKey(kind, id, revision = '') {
  return `${kind}:${id}:${String(revision ?? '').trim()}`;
}

const NODE_RECEIPT_TYPES = Object.freeze(['dag.node.advance', 'dag.auto.dev.advance']);
export function isNotifiableNodeEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  const type = String(event.type ?? '').trim();
  if (type && !NODE_RECEIPT_TYPES.includes(type)) return false;
  return NODE_DONE_OUTCOMES.includes(String(event.outcome ?? '').trim());
}

export function badgeCount(cards, sessions = null) {
  const open = (Array.isArray(cards) ? cards : []).filter(card => String(card?.state ?? '').trim() === 'open').length;
  const permissions = (Array.isArray(sessions) ? sessions : [])
    .filter(session => Array.isArray(session?.pendingPermissions)
      && session.pendingPermissions.some(item => item && String(item.id ?? '').trim()))
    .length;
  return open + permissions;
}

const SESSION_TYPES = Object.freeze(['normal', 'scheduling', 'design']);
const SESSION_TYPE_LABELS = Object.freeze({ normal: '普通会话', scheduling: '调度会话', design: '设计会话' });
export const SESSION_KIND_SHORT_LABELS = Object.freeze({ normal: '普通', design: '设计', scheduling: '调度' });
export const SESSION_KIND_BADGES = Object.freeze({ normal: '【普通】', design: '【设计】', scheduling: '【调度】' });

export function normalizeSessionType(kind, fallback = 'normal') {
  const value = String(kind ?? '').trim();
  return SESSION_TYPES.includes(value) ? value : fallback;
}

export function sessionKindBadge(kind) {
  return SESSION_KIND_BADGES[normalizeSessionType(kind, 'normal')];
}

function subtitleScope(descriptor = {}) {
  const kind = String(descriptor.kind ?? '');
  if (kind === NOTIFICATION_KINDS.TODO) {
    const cardId = descriptor.click?.cardId ?? String(descriptor.id ?? '').replace(/^todo:/, '');
    return cardId !== null && cardId !== undefined && String(cardId).trim() !== '' && String(cardId) !== 'null'
      ? `待办 #${cleanLimit(cardId, 40)}`
      : '待办决策';
  }
  if (kind === NOTIFICATION_KINDS.SESSION_REPLY) {
    return sessionKindBadge(descriptor.sessionType ?? descriptor.sessionKind ?? descriptor.click?.sessionType);
  }
  if (kind === NOTIFICATION_KINDS.PERMISSION) {
    const sessionType = SESSION_TYPES.includes(descriptor.sessionType) ? descriptor.sessionType : 'scheduling';
    return SESSION_TYPE_LABELS[sessionType];
  }
  if (kind === NOTIFICATION_KINDS.NODE_DONE) {
    return descriptor.nodeId ? `节点 ${cleanLimit(descriptor.nodeId, 48)}` : '节点完成';
  }
  if (kind === NOTIFICATION_KINDS.CHAIN_DONE) return '整链完成';
  return cleanLimit(descriptor.kind || '系统通知', 40);
}

// Mac 原生副标题统一三段式：控制台 · 项目 · 类别/编号。
export function formatNotificationSubtitle(descriptor = {}, fallbackConsole = '本机控制台') {
  const consoleLabel = cleanLimit(descriptor.consoleName, 60) || cleanLimit(fallbackConsole, 60) || '本机控制台';
  const project = cleanLimit(descriptor.project, 60) || projectLabel(descriptor.cwd);
  return `${consoleLabel} · ${project} · ${subtitleScope(descriptor)}`;
}

// 1. 待我决策（todo）
export function buildTodoNotification(card = {}) {
  const src = card && typeof card === 'object' ? card : {};
  const id = src.id ?? src.cardId ?? null;
  const revision = String(src.createdAt ?? src.updatedAt ?? '').trim();
  const project = projectLabel(src.project ?? src.cwd);
  const consoleName = cleanLimit(src.consoleName, 60);
  const summary = clean(src.title ?? src.summary ?? '待处理事项') || '待处理事项';
  const detail = clean(src.text ?? src.detail ?? '');
  const detailMulti = cleanMultiline(src.text ?? src.detail ?? '', 1200);
  const options = (Array.isArray(src.options) ? src.options : []).map(option => clean(String(option))).filter(Boolean);
  const recommend = Number.isInteger(src.recommend) && src.recommend >= 0 && src.recommend < options.length ? src.recommend : -1;
  const shortBody = recommend >= 0
    ? truncateGraphemes(`${summary}（推荐：${options[recommend]}）`, 200, '…')
    : detail
      ? truncateGraphemes(`${summary}：${detail}`, 200, '…')
      : options.length
        ? truncateGraphemes(`${summary}（选项：${options.join(' / ')}）`, 200, '…')
        : `${summary} · 项目 ${project}`;
  const optionLines = options.map((opt, idx) => `选项 ${idx + 1}${idx === recommend && !opt.includes('推荐') ? '（推荐）' : ''}：${opt}`);
  const detailBlock = [detailMulti, optionLines.join('\n')].filter(Boolean).join('\n');
  const longBody = detailBlock ? cleanMultiline(`${summary}\n\n${detailBlock}`, 1600) : shortBody;
  const subtitle = formatNotificationSubtitle({ kind: NOTIFICATION_KINDS.TODO, consoleName, project, click: { cardId: id } });
  return {
    kind: NOTIFICATION_KINDS.TODO,
    id: `todo:${id}`,
    key: notificationKey(NOTIFICATION_KINDS.TODO, id, revision),
    title: 'Autoloop 有待您决策的事项',
    subtitle,
    shortBody,
    longBody,
    body: `${summary} · 项目 ${project}`,
    ...(consoleName ? { consoleName } : {}),
    project,
    summary,
    lockScreen: { project, summary, detail },
    click: {
      page: 'todos', cardId: id,
      requiresBiometric: OPEN_APP_REQUIRES_BIOMETRIC,
    },
    reply: {
      requiresBiometric: DIRECT_REPLY_REQUIRES_BIOMETRIC,
      choices: options.map(label => ({ id: label, label })),
      allowText: true,
      draft: '',
    },
    badgeKey: `todo:${id}`,
  };
}

// 2. 节点完成（node-done）
export function buildNodeDoneNotification(event = {}) {
  const src = event && typeof event === 'object' ? event : {};
  const detail = src.detail && typeof src.detail === 'object' && !Array.isArray(src.detail) ? src.detail : {};
  const runId = String(src.runId ?? '').trim() || null;
  const nodeId = String(src.nodeId ?? '').trim() || null;
  const advanceId = String(src.advanceId ?? src.id ?? '').trim();
  const project = projectLabel(src.project ?? src.cwd);
  const consoleName = cleanLimit(src.consoleName, 60);
  const summary = clean(src.title ?? src.summary ?? (nodeId ? `节点 ${nodeId} 已完成` : '节点已完成')) || '节点已完成';
  const prUrl = detail.prUrl ? cleanLimit(detail.prUrl, 200) : '';
  const commit = detail.commit ? cleanLimit(detail.commit, 80) : '';
  const tests = detail.tests ? cleanLimit(detail.tests, 300) : '';
  const parts = [
    prUrl ? `PR ${prUrl}` : '',
    commit ? `commit ${commit}` : '',
    tests ? `测试 ${tests}` : '',
  ].filter(Boolean);
  const delivery = parts.join(' · ') || summary;
  const shortBody = parts.length
    ? truncateGraphemes(`${summary}（${parts.join(' · ')}）`, 200, '…')
    : `${summary} · 项目 ${project}`;
  const longParts = [
    prUrl ? `关联 PR：${prUrl}` : '',
    commit ? `提交：${commit}` : '',
    tests ? `自动化测试：${tests}` : '',
  ].filter(Boolean);
  const rawTitle = cleanLimit(src.title, 160);
  const rawSummary = cleanMultiline(src.summary, 800);
  const longSections = rawTitle && rawSummary && rawTitle !== rawSummary
    ? [rawTitle, `交付摘要：${rawSummary}`, longParts.join(' · ')]
    : [summary, longParts.join(' · ')];
  const longBody = cleanMultiline(longSections.filter(Boolean).join('\n\n'), 1600) || shortBody;
  const subtitle = formatNotificationSubtitle({ kind: NOTIFICATION_KINDS.NODE_DONE, consoleName, project, nodeId });
  return {
    kind: NOTIFICATION_KINDS.NODE_DONE,
    id: `node-done:${runId}:${nodeId}:${advanceId}`,
    key: notificationKey(NOTIFICATION_KINDS.NODE_DONE, `${runId}:${nodeId}`, advanceId),
    title: 'Autoloop 节点已完成',
    subtitle,
    shortBody,
    longBody,
    body: `${summary} · 项目 ${project}`,
    ...(consoleName ? { consoleName } : {}),
    project, runId, nodeId, advanceId, outcome: 'done',
    summary,
    detail: delivery,
    lockScreen: { project, summary, detail: delivery },
    click: { page: 'node-delivery', runId, nodeId },
    reply: null,
    badgeKey: null,
  };
}

// 3. 整条链完成（chain-done）
export function isChainDoneEvent(event) {
  return !!event && typeof event === 'object' && !Array.isArray(event)
    && String(event.type ?? '').trim() === CHAIN_DONE_EVENT_TYPE;
}

const objectList = value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : []);
const known = value => clean(value) || '未知';

export function formatCompletionReport(event = {}) {
  const src = event && typeof event === 'object' ? event : {};
  const nodes = objectList(src.nodes);
  const artifacts = objectList(src.artifacts);
  const rework = objectList(src.rework);
  const lines = [`计划：${known(src.planName ?? src.planId)}（run ${known(src.runId)}）`];
  lines.push('节点与 PR：');
  if (nodes.length) for (const n of nodes) lines.push(`- ${known(n.nodeId)} · PR ${known(n.prUrl)} · 测试 ${known(n.tests)}`);
  else lines.push('- 未知');
  lines.push('产物：');
  if (artifacts.length) for (const a of artifacts) lines.push(`- ${known(a.path)} · sha256 ${known(a.sha256)}`);
  else lines.push('- 无产物');
  lines.push('失败与返工：');
  if (rework.length) for (const r of rework) lines.push(`- ${known(r.nodeId)}：${known(r.note)}`);
  else lines.push('- 无');
  lines.push(`费用：${src.cost == null || src.cost === '' ? '费用未上报' : clean(src.cost)}`);
  return lines.join('\n');
}

export function buildChainDoneNotification(event) {
  if (!isChainDoneEvent(event)) return null;
  const runId = String(event.runId ?? '').trim() || null;
  const project = projectLabel(event.project ?? event.cwd);
  const consoleName = cleanLimit(event.consoleName, 60);
  const plan = known(event.planName ?? event.planId);
  const report = formatCompletionReport(event);
  const summary = `整条链已完成：${plan}`;
  const nodes = objectList(event.nodes);
  const extraSingle = cleanLimit(event.summary, 140);
  const extraMulti = cleanMultiline(event.summary, 600);
  const brief = extraSingle || (nodes.length ? `全部 ${nodes.length} 个节点已交付并通过验收` : `项目 ${project}`);
  const shortBody = truncateGraphemes(`整条任务链「${plan}」已完成（${brief}）`, 200, '…');
  const longBody = cleanMultiline([`整条任务链「${plan}」全部完成`, extraMulti, report].filter(Boolean).join('\n\n'), 1600);
  const subtitle = formatNotificationSubtitle({ kind: CHAIN_DONE_KIND, consoleName, project });
  return {
    kind: CHAIN_DONE_KIND,
    id: `chain-done:${runId}`,
    key: notificationKey(CHAIN_DONE_KIND, runId, String(event.completedAt ?? event.id ?? '').trim()),
    title: 'Autoloop 整条链已完成',
    subtitle,
    shortBody,
    longBody,
    body: `${plan} · 项目 ${project}`,
    ...(consoleName ? { consoleName } : {}),
    project, runId, summary, report,
    detail: report,
    lockScreen: { project, summary, detail: report },
    click: { page: 'node-delivery', runId },
    reply: null,
    badgeKey: null,
  };
}

// 4. 会话新回复（session-reply）
function latestAgentReply(session) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  let count = 0;
  let last = null;
  for (const message of messages) {
    if (!message || typeof message !== 'object' || message.role !== 'agent') continue;
    count += 1;
    last = message;
  }
  if (!count) return null;
  const raw = last?.text ?? '';
  return { count, at: String(last?.at ?? '').trim(), text: cleanLimit(raw, 240), fullText: cleanMultiline(raw, 1600) };
}

export function buildSessionReplyNotification(session) {
  if (!session || typeof session !== 'object' || Array.isArray(session)) return null;
  const sessionId = String(session.id ?? '').trim();
  if (!sessionId) return null;
  const reply = latestAgentReply(session);
  if (!reply) return null;
  const sessionType = normalizeSessionType(session.kind ?? session.sessionType, 'normal');
  const title = clean(session.title ?? session.prompt ?? '') || '会话';
  const project = projectLabel(session.project ?? session.cwd);
  const consoleName = cleanLimit(session.consoleName, 60);
  const label = SESSION_TYPE_LABELS[sessionType];
  const kindBadge = sessionKindBadge(sessionType);
  const shortBody = reply.text
    ? truncateGraphemes(`${title}：${reply.text}`, 200, '…')
    : `${title}（${label}有新回复 · 项目 ${project}）`;
  const longBody = reply.fullText
    ? cleanMultiline(`${title}\n\n${reply.fullText}`, 1600)
    : shortBody;
  const subtitle = formatNotificationSubtitle({ kind: NOTIFICATION_KINDS.SESSION_REPLY, consoleName, project, sessionType });
  return {
    kind: NOTIFICATION_KINDS.SESSION_REPLY,
    id: `session-reply:${sessionId}`,
    key: notificationKey(NOTIFICATION_KINDS.SESSION_REPLY, sessionId, `${reply.count}@${reply.at}`),
    title: `Autoloop ${label}有新回复`,
    subtitle,
    shortBody,
    longBody,
    body: `${truncateGraphemes(title, 80, '')} · 项目 ${project}`,
    ...(consoleName ? { consoleName } : {}),
    project, sessionId, sessionType, sessionKindBadge: kindBadge, sessionTitle: title,
    replyAt: reply.at,
    summary: title, pushDetail: reply.text,
    lockScreen: { project, summary: title, detail: '' },
    click: { page: 'session', sessionId, requiresBiometric: OPEN_APP_REQUIRES_BIOMETRIC },
    reply: null,
    badgeKey: null,
  };
}

// 5. 待我允许（permission-request）：只带白名单字段（会话标题、toolKind、title、reason），绝不透传完整 command。
export function buildPermissionNotification(session) {
  if (!session || typeof session !== 'object' || Array.isArray(session)) return null;
  const sessionId = String(session.id ?? '').trim();
  if (!sessionId) return null;
  const pending = (Array.isArray(session.pendingPermissions) ? session.pendingPermissions : [])
    .filter(item => item && typeof item === 'object' && String(item.id ?? '').trim());
  if (!pending.length) return null;
  const first = pending[0];
  const permissionId = String(first.id).trim();
  const sessionType = SESSION_TYPES.includes(session.kind) ? session.kind : 'scheduling';
  const label = SESSION_TYPE_LABELS[sessionType];
  const title = clean(session.title ?? session.prompt ?? '') || '会话';
  const project = projectLabel(session.project ?? session.cwd);
  const consoleName = cleanLimit(session.consoleName, 60);
  const toolKind = clean(first.toolKind ?? '') || '操作';
  const reason = clean(first.reason ?? '');
  const reasonMulti = cleanMultiline(first.reason ?? '', 1200);
  const summary = clean(first.title ?? '') || `${toolKind} 待允许`;
  const shortBody = reason
    ? truncateGraphemes(`${title} · ${summary}：${reason}`, 200, '…')
    : truncateGraphemes(`${title} · ${summary}（${toolKind} · 项目 ${project}）`, 200, '…');
  const opLine = `操作类型：${toolKind}${summary && summary !== `${toolKind} 待允许` ? `（${summary}）` : ''}`;
  const reasonLine = reasonMulti ? `触发原因：${reasonMulti}` : '触发原因：请打开会话核对后选择允许或拒绝。';
  const longBody = cleanMultiline(`会话「${title}」有待允许操作\n\n${opLine}\n${reasonLine}`, 1600);
  const subtitle = formatNotificationSubtitle({ kind: NOTIFICATION_KINDS.PERMISSION, consoleName, project, sessionType });
  return {
    kind: NOTIFICATION_KINDS.PERMISSION,
    id: `permission-request:${sessionId}`,
    key: notificationKey(NOTIFICATION_KINDS.PERMISSION, sessionId, permissionId),
    title: `Autoloop ${label}有待您允许的操作`,
    subtitle,
    shortBody,
    longBody,
    body: `${title} · ${summary} · ${toolKind}${reason ? ` · ${reason}` : ''} · 项目 ${project}`,
    ...(consoleName ? { consoleName } : {}),
    project, sessionId, sessionType, sessionTitle: title,
    toolKind, reason,
    summary,
    lockScreen: { project, summary, detail: reason },
    click: { page: 'session', sessionId, permissionId, requiresBiometric: OPEN_APP_REQUIRES_BIOMETRIC },
    reply: null,
    badgeKey: `permission:${sessionId}`,
  };
}

export function shouldPushSessionReply({ appVisible = false, activeSessionId = null, sessionId = null } = {}) {
  if (!appVisible) return true;
  return !(activeSessionId && String(activeSessionId) === String(sessionId));
}
