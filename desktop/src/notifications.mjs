// Mac 桌面端通知权限探针封装、三态文案、本地 200 条投递记录（不含敏感正文）、
// 测试通知构造与「未作答 pending 待办」共享口径（#904 / #927）。
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_NOTIFICATION_SOUND = 'Glass';
export const MAX_DELIVERY_LOG_ENTRIES = 200;
export const PERMISSION_STATES = Object.freeze(['granted', 'denied', 'unknown']);

const META_SECRET_PATTERNS = Object.freeze([
  [/\b(token|password|passwd|secret|api[_-]?key|apikey|private[_-]?key|credentials?|authorization)\s*[:=]\s*\S+/gi, '$1=[已隐藏]'],
  [/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[A-Za-z0-9_\-]+/gi, '[已隐藏]'],
  [/\bBearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [已隐藏]'],
]);

function redactMeta(value, max = 120) {
  let text = String(value ?? '');
  for (const [pattern, replacement] of META_SECRET_PATTERNS) text = text.replace(pattern, replacement);
  text = text.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const units = Array.from(text);
  return units.length <= max ? text : `${units.slice(0, Math.max(0, max - 1)).join('')}…`;
}

export function normalizeNotificationPermission(value) {
  if (value === true) return 'granted';
  if (value === false) return 'denied';
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'granted' || raw === 'authorized' || raw === 'provisional' || raw === 'ephemeral') return 'granted';
  if (raw === 'denied' || raw === 'notdetermined' || raw === 'not_determined' || raw === 'not-determined') return 'denied';
  return 'unknown';
}

export function describeNotificationPermission(permission) {
  const state = normalizeNotificationPermission(permission);
  if (state === 'granted') {
    return {
      state: 'granted',
      shortLabel: '已授权',
      label: '通知：已授权',
      trayLabel: 'NoMoTo 桌面端 · 通知：已授权',
      bannerText: '',
      actionLabel: '打开系统通知设置',
      isAlert: false,
    };
  }
  if (state === 'denied') {
    return {
      state: 'denied',
      shortLabel: '未授权',
      label: '通知：未授权',
      trayLabel: 'NoMoTo 桌面端 · 通知：未授权',
      bannerText: '通知未授权，可能无法弹窗或响铃提醒。',
      actionLabel: '打开系统通知设置',
      isAlert: true,
    };
  }
  return {
    state: 'unknown',
    shortLabel: '无法确认',
    label: '无法确认通知权限',
    trayLabel: 'NoMoTo 桌面端 · 无法确认通知权限',
    bannerText: '无法确认通知权限，请到系统设置核对通知与声音开关。',
    actionLabel: '打开系统通知设置',
    isAlert: true,
  };
}

export function parseNativePermissionOutput(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) {
    return { permission: 'unknown', authorizationStatus: 'emptyOutput', alertSetting: 'unknown', soundSetting: 'unknown' };
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const authStatus = redactMeta(parsed.authorizationStatus || '', 40);
      const fromAuthStatus = authStatus ? normalizeNotificationPermission(authStatus) : 'unknown';
      const permission = fromAuthStatus !== 'unknown'
        ? fromAuthStatus
        : normalizeNotificationPermission(parsed.permission ?? parsed.status);
      const result = {
        permission,
        authorizationStatus: authStatus || permission,
        alertSetting: redactMeta(parsed.alertSetting || 'unknown', 40) || 'unknown',
        soundSetting: redactMeta(parsed.soundSetting || 'unknown', 40) || 'unknown',
      };
      const bundleIdentifier = redactMeta(parsed.bundleIdentifier || '', 120);
      if (bundleIdentifier) result.bundleIdentifier = bundleIdentifier;
      return result;
    }
  } catch { /* 非 JSON 时回退到纯文本词判定 */ }
  const permission = normalizeNotificationPermission(text);
  const rawLower = text.toLowerCase();
  const authorizationStatus = (rawLower === 'notdetermined' || rawLower === 'not_determined' || rawLower === 'not-determined')
    ? 'notDetermined'
    : permission;
  return { permission, authorizationStatus, alertSetting: 'unknown', soundSetting: 'unknown' };
}

export function resolveNotifyPermissionProbePath({
  probePath = null,
  desktopRoot = null,
  execPath = process.execPath,
} = {}) {
  if (probePath) {
    return existsSync(probePath) ? probePath : null;
  }
  const candidates = [];
  if (typeof execPath === 'string' && execPath.includes(`${path.sep}Contents${path.sep}MacOS${path.sep}`)) {
    candidates.push(path.join(path.dirname(execPath), 'notify-permission'));
  }
  if (desktopRoot) {
    candidates.push(path.resolve(desktopRoot, '../../MacOS/notify-permission'));
    candidates.push(path.join(desktopRoot, 'notify-permission'));
  }
  return candidates.find(candidate => candidate && existsSync(candidate)) || null;
}

export function probeMacNotificationPermission({
  probePath = null,
  desktopRoot = null,
  execPath = process.execPath,
  platform = process.platform,
  execFileImpl = execFile,
  timeoutMs = 4000,
} = {}) {
  if (platform !== 'darwin') {
    return Promise.resolve({
      permission: 'unknown',
      authorizationStatus: 'unsupportedPlatform',
      alertSetting: 'unknown',
      soundSetting: 'unknown',
      source: 'unsupported',
    });
  }
  const binPath = resolveNotifyPermissionProbePath({ probePath, desktopRoot, execPath });
  if (!binPath) {
    return Promise.resolve({
      permission: 'unknown',
      authorizationStatus: 'probeUnavailable',
      alertSetting: 'unknown',
      soundSetting: 'unknown',
      source: 'unavailable',
    });
  }
  return new Promise(resolve => {
    try {
      execFileImpl(binPath, [], { timeout: timeoutMs, encoding: 'utf8' }, (error, stdout) => {
        if (error) {
          resolve({
            permission: 'unknown',
            authorizationStatus: 'probeError',
            alertSetting: 'unknown',
            soundSetting: 'unknown',
            source: 'error',
          });
          return;
        }
        resolve({ ...parseNativePermissionOutput(stdout), source: 'native-probe' });
      });
    } catch {
      resolve({
        permission: 'unknown',
        authorizationStatus: 'probeError',
        alertSetting: 'unknown',
        soundSetting: 'unknown',
        source: 'error',
      });
    }
  });
}

function sanitizeDeliveryEntry(raw, fallbackNow) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  // 严格白名单字段：绝不存储通知正文、卡面文本、回复内容或凭据。
  const entry = {
    id: redactMeta(src.id || `notif-${randomUUID().slice(0, 12)}`, 64),
    at: redactMeta(src.at || fallbackNow().toISOString(), 40),
    kind: redactMeta(src.kind || 'unknown', 40),
    key: redactMeta(src.key || '', 120),
    consoleId: src.consoleId ? redactMeta(src.consoleId, 64) : null,
    consoleName: src.consoleName ? redactMeta(src.consoleName, 60) : '',
    permission: normalizeNotificationPermission(src.permission),
    sound: src.sound ? redactMeta(src.sound, 40) : null,
    status: redactMeta(src.status || 'triggered', 32),
  };
  if (src.deliveredAt) entry.deliveredAt = redactMeta(src.deliveredAt, 40);
  if (src.reason) entry.reason = redactMeta(src.reason, 120);
  if (src.error) entry.error = redactMeta(src.error, 120);
  return entry;
}

export function createDeliveryLog({
  filePath = null,
  maxEntries = MAX_DELIVERY_LOG_ENTRIES,
  now = () => new Date(),
} = {}) {
  const cap = Math.max(1, Math.min(MAX_DELIVERY_LOG_ENTRIES, Math.floor(Number(maxEntries) || MAX_DELIVERY_LOG_ENTRIES)));
  let entries = [];

  if (filePath && existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.entries) ? parsed.entries : []);
      entries = list.slice(-cap).map(item => sanitizeDeliveryEntry(item, now));
    } catch {
      entries = [];
    }
  }

  function flush() {
    if (!filePath) return;
    try {
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      writeFileSync(tmp, `${JSON.stringify({ schema: 1, maxEntries: cap, entries }, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, filePath);
    } catch { /* 日志落盘失败不阻断通知主流程 */ }
  }

  return {
    record(data = {}) {
      const entry = sanitizeDeliveryEntry(data, now);
      entries.push(entry);
      if (entries.length > cap) entries.splice(0, entries.length - cap);
      flush();
      return { ...entry };
    },
    update(id, patch = {}) {
      if (!id) return null;
      const target = entries.find(item => item.id === id);
      if (!target) return null;
      if (patch.status !== undefined) target.status = redactMeta(patch.status, 32) || target.status;
      if (patch.permission !== undefined) target.permission = normalizeNotificationPermission(patch.permission);
      if (patch.deliveredAt !== undefined) target.deliveredAt = redactMeta(patch.deliveredAt, 40);
      if (patch.reason !== undefined) target.reason = redactMeta(patch.reason, 120);
      if (patch.error !== undefined) target.error = redactMeta(patch.error, 120);
      flush();
      return { ...target };
    },
    list(limit = cap) {
      const n = Math.max(0, Math.min(cap, Math.floor(Number(limit) || cap)));
      return entries.slice(-n).map(item => ({ ...item }));
    },
  };
}

// 共享「未作答 pending 待办」判定：仅计数 open/pending 且未作答的卡片，排除 decided（已答等接手）与 closed。
export function isPendingTodoCard(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
  const state = String(card.state ?? card.status ?? '').trim().toLowerCase();
  if (state !== 'open' && state !== 'pending') return false;
  const approval = String(card.approvalState ?? '').trim().toLowerCase();
  if (approval && approval !== 'pending') return false;
  if (card.decidedAt || card.decided_at || card.answeredAt) return false;
  return true;
}

export function collectPendingTodoCards({ state = {}, sourceAudits = null } = {}) {
  const cards = Array.isArray(state?.cards) ? state.cards : [];
  const hubKnownIds = new Set(
    cards.map(card => String(card?.id ?? card?.cardId ?? '').trim()).filter(Boolean),
  );
  const hubOpenCards = cards.filter(isPendingTodoCard);
  const rawPendingAudits = Array.isArray(sourceAudits?.pendingCards)
    ? sourceAudits.pendingCards
    : (Array.isArray(state?.sourceAudits?.pendingCards) ? state.sourceAudits.pendingCards : []);
  const auditOpenCards = rawPendingAudits
    .filter(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const approval = String(item.approvalState ?? '').trim().toLowerCase();
      if (approval && approval !== 'pending') return false;
      if (item.decidedAt || item.decided_at || item.answeredAt) return false;
      return true;
    })
    .map(item => {
      const rawCard = item.card && typeof item.card === 'object' ? item.card : {};
      const chainId = String(item.id || rawCard.chainId || '').trim();
      const id = String(item.cardId || rawCard.id || (chainId ? `audit-${chainId}` : '')).trim();
      if (!id || hubKnownIds.has(id)) return null;
      const findings = Array.isArray(item.findings) ? item.findings : (Array.isArray(rawCard.findings) ? rawCard.findings : []);
      return {
        id,
        state: 'open',
        project: item.project || rawCard.project || '',
        title: rawCard.title || `源码优化体检发现 ${findings.length} 项高价值优化`,
        text: item.rawCardText || rawCard.text || '',
        options: Array.isArray(rawCard.options) && rawCard.options.length
          ? rawCard.options
          : ['批准并自动建 DAG 执行', '暂不改动（仅归档体检报告）'],
        createdAt: rawCard.createdAt ?? item.createdAt ?? item.reportedAt ?? '',
      };
    })
    .filter(Boolean);
  return [...hubOpenCards, ...auditOpenCards];
}

export function countPendingDesignConfirms(sessions = []) {
  const list = Array.isArray(sessions) ? sessions : (Array.isArray(sessions?.sessions) ? sessions.sessions : []);
  let count = 0;
  for (const session of list) {
    if (!session || typeof session !== 'object') continue;
    if ((session.kind || 'scheduling') !== 'design') continue;
    const info = session.designConfirm;
    if (!info || typeof info !== 'object') continue;
    const status = String(info.status ?? '').trim().toLowerCase();
    if (status === 'confirmed' || status === 'approved' || status === 'dismissed') continue;
    count += 1;
  }
  return count;
}

export function countPendingPermissions(sessions = []) {
  const list = Array.isArray(sessions) ? sessions : (Array.isArray(sessions?.sessions) ? sessions.sessions : []);
  let count = 0;
  for (const session of list) {
    if (!session || typeof session !== 'object') continue;
    const pending = Array.isArray(session.pendingPermissions) ? session.pendingPermissions : [];
    if (pending.some(item => item && typeof item === 'object' && String(item.id ?? '').trim())) {
      count += 1;
    }
  }
  return count;
}

export function countPendingTodos({ state = {}, sessions = [], sourceAudits = null } = {}) {
  const cards = collectPendingTodoCards({ state, sourceAudits });
  return cards.length + countPendingDesignConfirms(sessions) + countPendingPermissions(sessions);
}

export function buildStartupPendingSummaryDescriptor({
  consoleInfo,
  pendingCards = [],
  pendingDesignConfirms = 0,
  pendingPermCount = 0,
} = {}) {
  const total = pendingCards.length + pendingDesignConfirms + pendingPermCount;
  if (total <= 0) return null;
  const consoleName = redactMeta(consoleInfo?.name || '本机控制台', 60) || '本机控制台';
  const origin = String(consoleInfo?.origin || '').replace(/\/+$/, '');
  const previews = pendingCards
    .slice(0, 3)
    .map(card => `· ${redactMeta(card?.title ?? card?.summary ?? '待处理事项', 80)}`);
  const parts = [`当前仍有 ${total} 条未作答待办等待您处理。`];
  if (previews.length) parts.push(previews.join('\n'));
  if (pendingDesignConfirms > 0) parts.push(`含 ${pendingDesignConfirms} 项设计稿待确认`);
  if (pendingPermCount > 0) parts.push(`含 ${pendingPermCount} 项会话操作待允许`);
  return {
    kind: 'todo-summary',
    key: `todo-summary:startup:${total}`,
    title: 'NoMoTo 待您处理事项汇总',
    subtitle: `${consoleName} · ${total} 条待处理`,
    longBody: parts.join('\n\n'),
    sound: DEFAULT_NOTIFICATION_SOUND,
    route: { page: 'todos', view: 'cards', cardId: pendingCards[0]?.id ?? null },
    targetUrl: `${origin}/#cards`,
  };
}

export function buildTestNotificationDescriptor({ permission = 'unknown' } = {}) {
  const info = describeNotificationPermission(permission);
  const body = info.state === 'granted'
    ? '如果您看到此横幅并听到提示音，说明 Mac 系统通知与声音均已正常工作。'
    : `已发起带声音的测试通知（当前权限：${info.shortLabel}）。如未看到横幅或无提示音，请打开系统通知设置核对开关。`;
  return {
    kind: 'test',
    key: `test:${Date.now()}`,
    title: 'NoMoTo 测试通知',
    subtitle: `声音测试 · ${info.label}`,
    longBody: body,
    sound: DEFAULT_NOTIFICATION_SOUND,
    silent: false,
    route: null,
    targetUrl: null,
  };
}
