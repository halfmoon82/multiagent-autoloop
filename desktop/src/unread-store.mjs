import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeDesktopNotificationRoute, redactMeta } from './notifications.mjs';

// shortcut: 最近更新的 200 个目标常驻，超过时淘汰最旧记录。
const LIMIT = 200;
const LABELS = {
  todo: '待我决定',
  normal: '普通会话',
  scheduling: '调度会话',
  design: '设计会话',
  'permission-request': '待我允许',
  'node-done': '节点完成',
  'chain-done': '整链完成',
};
const ID = /^(?!.*[a-fA-F0-9]{64})[A-Za-z0-9_.:-]{1,120}$/;

function unreadTarget(consoleId, kind, rawRoute) {
  if (typeof consoleId !== 'string' || !ID.test(consoleId)) return null;
  const { ok, route } = normalizeDesktopNotificationRoute({ route: rawRoute });
  if (!ok) return null;
  let target;
  let targetLabel = LABELS[kind];
  if (kind === 'todo' && route.cardId) {
    target = ['card', route.cardId];
  } else if (kind === 'session-reply' && route.sessionId) {
    target = ['session', route.sessionId];
    targetLabel = LABELS[route.sessionType || 'scheduling'];
  } else if (kind === 'permission-request' && route.sessionId && route.permissionId) {
    target = ['permission', route.sessionId, route.permissionId];
  } else if (kind === 'node-done' && route.runId && route.nodeId) {
    target = ['node', route.runId, route.nodeId];
  } else if (kind === 'chain-done' && route.runId) {
    target = ['chain', route.runId];
  } else {
    return null;
  }
  if (!Object.values(route).every(id => ID.test(id) && redactMeta(id) === id)) return null;
  return { mergeKey: JSON.stringify([consoleId, ...target]), route, targetLabel };
}

function recordMeta(consoleInfo, kind, route, projectLabel, target = unreadTarget(consoleInfo.id, kind, route)) {
  if (!target) return null;
  return {
    mergeKey: target.mergeKey,
    consoleId: consoleInfo.id,
    consoleName: redactMeta(consoleInfo.name, 60) || '控制台',
    kind,
    projectLabel: redactMeta(projectLabel, 60),
    targetLabel: target.targetLabel,
    route: target.route,
  };
}

export function createUnreadStore({ filePath = null } = {}) {
  const entries = new Map();
  let highSeq = 0;
  let unsaved = false;
  if (filePath) {
    try {
      const records = JSON.parse(readFileSync(filePath, 'utf8'));
      for (const item of Array.isArray(records) ? records.slice(-LIMIT) : []) {
        if (!item || !Number.isSafeInteger(item.seq) || !Number.isSafeInteger(item.count)
          || item.count < 1 || item.seq < item.count) continue;
        const meta = recordMeta({ id: item.consoleId, name: item.consoleName }, item.kind, item.route, item.projectLabel);
        if (!meta) continue;
        const firstAt = new Date(item.firstAt);
        const updatedAt = new Date(item.updatedAt);
        if (!Number.isFinite(+firstAt) || !Number.isFinite(+updatedAt)) continue;
        entries.set(meta.mergeKey, {
          ...meta, seq: item.seq, count: item.count, firstAt: firstAt.toISOString(), updatedAt: updatedAt.toISOString(),
        });
        highSeq = Math.max(highSeq, item.seq);
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
        console.warn('无法读取本地未读通知记录');
      }
    }
  }

  function flush() {
    if (!filePath) return;
    const tmp = `${filePath}.${randomUUID()}.tmp`;
    try {
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify([...entries.values()]), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, filePath);
      unsaved = false;
    } catch {
      if (!unsaved) console.warn('无法保存本地未读通知记录');
      unsaved = true;
      try { rmSync(tmp, { force: true }); } catch { /* 下次轮询重试保存 */ }
    }
  }

  function removeWhere(predicate) {
    let changed = false;
    for (const [key, item] of entries) {
      if (predicate(item)) changed = entries.delete(key);
    }
    if (changed) flush();
    return changed;
  }

  return {
    list: () => [...entries.values()].reverse().map(item => ({ ...item, route: { ...item.route } })),
    find(consoleId, { kind, route }) {
      const targetKind = kind === 'todo-summary' ? (route?.cardId ? 'todo' : 'permission-request') : kind;
      const item = entries.get(unreadTarget(consoleId, targetKind, route)?.mergeKey);
      return item ? { ...item, route: { ...item.route } } : null;
    },
    add(consoleInfo, descriptor, { seed = false, count = 1 } = {}) {
      const meta = recordMeta(consoleInfo, descriptor.kind, descriptor.route, descriptor.projectLabel);
      if (!meta) return null;
      const previous = entries.get(meta.mergeKey);
      if (previous && seed) return { ...previous, route: { ...previous.route } };
      const now = new Date().toISOString();
      // Existing targets keep contiguous sequence numbers so overlapping reads only remove each message once.
      const seq = (previous?.seq ?? highSeq) + count;
      highSeq = Math.max(highSeq, seq);
      const item = { ...meta, count: (previous?.count ?? 0) + count, seq, firstAt: previous?.firstAt ?? now, updatedAt: now };
      entries.delete(meta.mergeKey);
      entries.set(meta.mergeKey, item);
      if (entries.size > LIMIT) entries.delete(entries.keys().next().value);
      flush();
      return { ...item, route: { ...item.route } };
    },
    clearUpTo(mergeKey, { upToSeq } = {}) {
      const item = entries.get(mergeKey);
      if (!item || !Number.isSafeInteger(upToSeq)) return false;
      const remaining = Math.max(0, item.seq - upToSeq);
      if (remaining >= item.count) return false;
      if (remaining) item.count = remaining;
      else entries.delete(mergeKey);
      flush();
      return true;
    },
    reconcileTodos(consoleId, liveCardIds) {
      return removeWhere(item => item.consoleId === consoleId && item.kind === 'todo' && !liveCardIds.has(item.route.cardId));
    },
    clearConsole: consoleId => removeWhere(item => item.consoleId === consoleId),
    clearAll: () => removeWhere(() => true),
    retrySave() {
      if (unsaved) flush();
    },
  };
}
