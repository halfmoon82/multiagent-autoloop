import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeDesktopNotificationRoute, redactMeta } from './notifications.mjs';

const MAX_UNREAD = 200;
const TARGET_LABELS = {
  todo: '待办',
  'node-done': '节点完成',
  'chain-done': '任务链完成',
  'permission-request': '待允许操作',
};
const SESSION_LABELS = { normal: '普通会话', scheduling: '调度会话', design: '设计会话' };
const DEVICE_TOKEN_PATTERN = /\b[0-9a-f]{64}\b/i;

function safeId(value) {
  return /^[a-z0-9][a-z0-9._:-]{0,119}$/i.test(value) && !DEVICE_TOKEN_PATTERN.test(value) && redactMeta(value) === value;
}

function safeLabel(value) {
  return redactMeta(String(value ?? '').replace(/\b[0-9a-f]{64}\b/gi, '[已隐藏]'), 60);
}

function unreadTarget(consoleId, kind, input) {
  if (typeof consoleId !== 'string' || !safeId(consoleId)) return null;
  if (!Object.hasOwn(TARGET_LABELS, kind) && kind !== 'session-reply') return null;
  const { route } = normalizeDesktopNotificationRoute({ route: input });
  if (!route) return null;
  const { cardId, sessionId, sessionType, permissionId, runId, nodeId } = route;
  if (![cardId, sessionId, permissionId, runId, nodeId].every(value => !value || safeId(value))) return null;
  const target = {
    todo: cardId && [cardId],
    'session-reply': sessionId && [sessionId],
    'permission-request': sessionId && permissionId && [sessionId, permissionId],
    'node-done': runId && nodeId && [runId, nodeId],
    'chain-done': runId && [runId],
  }[kind];
  if (!target) return null;
  return {
    mergeKey: JSON.stringify([consoleId, kind, ...target]),
    consoleId,
    kind,
    targetLabel: kind === 'session-reply' ? (SESSION_LABELS[sessionType] || '会话') : TARGET_LABELS[kind],
    route,
  };
}

function safeTime(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export function createUnreadStore({ filePath = null } = {}) {
  const entries = new Map();
  let maxSeq = 0;
  let dirty = false;
  if (filePath) {
    try {
      const data = JSON.parse(readFileSync(filePath, 'utf8'));
      for (const raw of Array.isArray(data?.entries) ? data.entries.slice(-MAX_UNREAD) : []) {
        const target = unreadTarget(raw?.consoleId, raw?.kind, raw?.route);
        const firstAt = safeTime(raw?.firstAt);
        const updatedAt = safeTime(raw?.updatedAt);
        if (!target || !firstAt || !updatedAt || !Number.isSafeInteger(raw.count) || !Number.isSafeInteger(raw.seq)
            || raw.count < 1 || raw.seq < raw.count) continue;
        const { count, seq } = raw;
        entries.set(target.mergeKey, { ...target, consoleName: safeLabel(raw.consoleName),
          projectLabel: safeLabel(raw.projectLabel), count, seq, firstAt, updatedAt });
        maxSeq = Math.max(maxSeq, seq);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('[desktop-unread] 读取失败', error.code || error.name);
    }
  }

  function flush() {
    if (!filePath || !dirty) return;
    const tmpPath = `${filePath}.tmp-${randomUUID()}`;
    try {
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      writeFileSync(tmpPath, `${JSON.stringify({ entries: [...entries.values()] })}\n`, { mode: 0o600, flag: 'wx' });
      renameSync(tmpPath, filePath);
      dirty = false;
    } catch (error) {
      try { rmSync(tmpPath, { force: true }); } catch { /* 保留原子写入失败的首个错误 */ }
      console.error('[desktop-unread] 写入失败', error.code || error.name);
    }
  }

  function removeWhere(predicate) {
    let changed = false;
    for (const [key, entry] of entries) {
      if (predicate(entry)) changed = entries.delete(key) || changed;
    }
    dirty ||= changed;
    flush();
    return changed;
  }

  return {
    recordAll(consoleInfo, descriptors, { seed = false } = {}) {
      const updatedAt = new Date().toISOString();
      for (const descriptor of descriptors) {
        const target = unreadTarget(consoleInfo.id, descriptor.kind, descriptor.route);
        if (!target) continue;
        const prev = entries.get(target.mergeKey);
        if (seed && prev) continue;
        // 同一项的序号连续，新项从全局高水位开始，避免旧点击清掉重新出现的同一目标。
        const seq = (prev?.seq ?? maxSeq) + 1;
        maxSeq = Math.max(maxSeq, seq);
        entries.delete(target.mergeKey);
        entries.set(target.mergeKey, { ...target, consoleName: safeLabel(consoleInfo.name),
          projectLabel: safeLabel(descriptor.projectLabel), count: (prev?.count ?? 0) + 1,
          seq, firstAt: prev?.firstAt ?? updatedAt, updatedAt });
        dirty = true;
      }
      // shortcut: 仅保留最近更新的 200 个目标，超过产品容量后再调整上限。
      while (entries.size > MAX_UNREAD) entries.delete(entries.keys().next().value);
      flush();
    },
    list() {
      return [...entries.values()].reverse().map(entry => ({ ...entry, route: { ...entry.route } }));
    },
    watermark(consoleId, descriptor) {
      const kind = descriptor.kind === 'todo-summary' ? 'todo' : descriptor.kind;
      const mergeKey = descriptor.mergeKey ?? unreadTarget(consoleId, kind, descriptor.route)?.mergeKey;
      const entry = entries.get(mergeKey);
      return entry ? { mergeKey, upToSeq: entry.seq } : null;
    },
    clearUpTo(mergeKey, { upToSeq }) {
      const entry = entries.get(mergeKey);
      if (!entry || !Number.isSafeInteger(upToSeq) || upToSeq < 1) return false;
      const remaining = Math.max(0, entry.seq - upToSeq);
      if (remaining >= entry.count) return false;
      if (remaining) entry.count = remaining;
      else entries.delete(mergeKey);
      dirty = true;
      flush();
      return true;
    },
    clearClosedTodos(consoleId, descriptors) {
      const open = new Set(descriptors.filter(item => item.kind === 'todo')
        .map(item => unreadTarget(consoleId, item.kind, item.route)?.mergeKey));
      return removeWhere(entry => entry.consoleId === consoleId && entry.kind === 'todo' && !open.has(entry.mergeKey));
    },
    clearConsole: consoleId => removeWhere(entry => entry.consoleId === consoleId),
    clearAll: () => removeWhere(() => true),
  };
}
