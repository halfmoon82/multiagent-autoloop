// Mac 顶部菜单栏脱敏未读通知持久化存储（#1068 / Surface 1 mac-menubar-unread）：
// - 0600 原子 tmp + rename 写入 unread-notifications.json，上限 200 条
// - 严格 11 字段白名单，绝不写入聊天回复正文、卡片详情/选项或设备令牌
// - 同控制台同会话（或同待办）合并累加 count 与单调递增 seq，支持 clearUpTo(mergeKey, { upToSeq }) 水位线清除
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeDesktopNotificationRoute } from './notifications.mjs';

export const MAX_UNREAD_ENTRIES = 200;

const UNREAD_SECRET_PATTERNS = Object.freeze([
  [/\b(token|password|passwd|secret|api[_-]?key|apikey|private[_-]?key|credentials?|authorization|bind[_-]?code|device[_-]?token)\s*[:=]\s*\S+/gi, '$1=[已隐藏]'],
  [/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|dtok_)[A-Za-z0-9_\-]+/gi, '[已隐藏]'],
  [/\bBearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [已隐藏]'],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@[^\s]+/gi, '[已隐藏]'],
]);

function cleanUnreadField(value, max = 60) {
  let text = String(value ?? '');
  for (const [pattern, replacement] of UNREAD_SECRET_PATTERNS) text = text.replace(pattern, replacement);
  text = text.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const units = Array.from(text);
  return units.length <= max ? text : `${units.slice(0, Math.max(0, max - 1)).join('')}…`;
}

function cleanProjectName(value) {
  let raw = String(value ?? '').trim();
  while (raw.length > 1 && (raw.endsWith('/') || raw.endsWith('\\'))) raw = raw.slice(0, -1);
  if (raw.includes('/') || raw.includes('\\')) {
    const parts = raw.split(/[\\/]+/).filter(Boolean);
    raw = parts.at(-1) || raw;
  }
  return cleanUnreadField(raw, 60) || '未归属项目';
}

function sanitizeUnreadRoute(rawRoute) {
  if (!rawRoute || typeof rawRoute !== 'object' || Array.isArray(rawRoute)) return null;
  const normalized = normalizeDesktopNotificationRoute({ route: rawRoute }, { consoleOrigin: '' });
  if (!normalized.ok) return null;
  return { ...normalized.route };
}

export function mergeKeyForNotificationRoute(consoleId, rawRoute) {
  const cid = cleanUnreadField(consoleId, 80);
  const route = sanitizeUnreadRoute(rawRoute);
  if (!cid || !route) return '';
  if (route.view === 'cards' && route.cardId) {
    return `todo:${cid}:${cleanUnreadField(route.cardId, 80)}`;
  }
  if (route.view === 'sessions' && route.sessionId) {
    return `session:${cid}:${cleanUnreadField(route.sessionId, 80)}`;
  }
  if (route.view === 'overview' && route.runId) {
    return `dag:${cid}:${cleanUnreadField(route.runId, 80)}:${cleanUnreadField(route.nodeId || 'chain', 80)}`;
  }
  return '';
}

function cloneStoredItem(item) {
  return {
    mergeKey: item.mergeKey,
    consoleId: item.consoleId,
    consoleName: item.consoleName,
    kind: item.kind,
    projectLabel: item.projectLabel,
    targetLabel: item.targetLabel,
    count: item.count,
    seq: item.seq,
    firstAt: item.firstAt,
    updatedAt: item.updatedAt,
    route: { ...item.route },
  };
}

function sanitizePersistedItem(raw, fallbackNowIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const consoleId = cleanUnreadField(raw.consoleId, 80);
  const route = sanitizeUnreadRoute(raw.route);
  if (!consoleId || !route) return null;
  const mergeKey = cleanUnreadField(raw.mergeKey || mergeKeyForNotificationRoute(consoleId, route), 160);
  if (!mergeKey) return null;
  const count = Math.max(1, Math.min(9999, Math.floor(Number(raw.count) || 1)));
  const seq = Math.max(1, Math.floor(Number(raw.seq) || 1));
  const firstAt = cleanUnreadField(raw.firstAt || fallbackNowIso, 40) || fallbackNowIso;
  const updatedAt = cleanUnreadField(raw.updatedAt || firstAt, 40) || firstAt;
  return {
    mergeKey,
    consoleId,
    consoleName: cleanUnreadField(raw.consoleName || '本机控制台', 60) || '本机控制台',
    kind: cleanUnreadField(raw.kind || 'session-reply', 40) || 'session-reply',
    projectLabel: cleanProjectName(raw.projectLabel),
    targetLabel: cleanUnreadField(raw.targetLabel || '未读通知', 60) || '未读通知',
    count,
    seq,
    firstAt,
    updatedAt,
    route,
  };
}

export function createUnreadStore({
  filePath = null,
  maxEntries = MAX_UNREAD_ENTRIES,
  now = () => new Date(),
} = {}) {
  const cap = Math.max(1, Math.min(MAX_UNREAD_ENTRIES, Math.floor(Number(maxEntries) || MAX_UNREAD_ENTRIES)));
  const itemsByKey = new Map(); // mergeKey -> strict 11-field unread item
  // shortcut: 每个 mergeKey 内存仅保留最近 200 个事件 seq 水位用于跨台交错点击扣减，单会话未读积压超过 200 条时按最旧水位截断。
  const watermarks = new Map(); // mergeKey -> number[]
  let nextSeq = 1;

  if (filePath && existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      const rawItems = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
      const fallbackIso = now().toISOString();
      const loaded = rawItems
        .map(entry => sanitizePersistedItem(entry, fallbackIso))
        .filter(Boolean)
        .sort((a, b) => a.seq - b.seq)
        .slice(-cap);
      let maxSeq = 0;
      for (const item of loaded) {
        itemsByKey.set(item.mergeKey, item);
        if (item.seq > maxSeq) maxSeq = item.seq;
        const seqList = Array.from(
          { length: Math.min(cap, item.count) },
          (_, idx) => Math.max(1, item.seq - Math.min(cap, item.count) + 1 + idx),
        );
        watermarks.set(item.mergeKey, seqList);
      }
      const persistedNext = Math.floor(Number(parsed?.nextSeq) || 0);
      nextSeq = Math.max(1, maxSeq + 1, persistedNext);
    } catch {
      itemsByKey.clear();
      watermarks.clear();
      nextSeq = 1;
    }
  }

  function sortedAsc() {
    return [...itemsByKey.values()].sort((a, b) => a.seq - b.seq);
  }

  function flush() {
    if (!filePath) return;
    try {
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const serializedItems = sortedAsc().map(cloneStoredItem);
      writeFileSync(
        tmp,
        `${JSON.stringify({ schema: 1, maxEntries: cap, nextSeq, items: serializedItems }, null, 2)}\n`,
        { mode: 0o600 },
      );
      try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
      renameSync(tmp, filePath);
    } catch { /* 未读持久化异常不阻断主进程通知投递 */ }
  }

  function enforceCap() {
    if (itemsByKey.size <= cap) return;
    const asc = sortedAsc();
    const dropCount = itemsByKey.size - cap;
    for (let i = 0; i < dropCount; i += 1) {
      itemsByKey.delete(asc[i].mergeKey);
      watermarks.delete(asc[i].mergeKey);
    }
  }

  return {
    record(raw = {}, { seedOnly = false } = {}) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      const consoleId = cleanUnreadField(raw.consoleId, 80);
      const route = sanitizeUnreadRoute(raw.route);
      if (!consoleId || !route) return null;
      const mergeKey = cleanUnreadField(raw.mergeKey || mergeKeyForNotificationRoute(consoleId, route), 160);
      if (!mergeKey) return null;

      const consoleName = cleanUnreadField(raw.consoleName || '本机控制台', 60) || '本机控制台';
      const kind = cleanUnreadField(raw.kind || 'session-reply', 40) || 'session-reply';
      const projectLabel = cleanProjectName(raw.projectLabel);
      const targetLabel = cleanUnreadField(raw.targetLabel || '未读通知', 60) || '未读通知';

      const existing = itemsByKey.get(mergeKey);
      if (existing && seedOnly) {
        let metaChanged = false;
        if (consoleName && existing.consoleName !== consoleName) { existing.consoleName = consoleName; metaChanged = true; }
        if (projectLabel && existing.projectLabel !== projectLabel) { existing.projectLabel = projectLabel; metaChanged = true; }
        if (targetLabel && existing.targetLabel !== targetLabel) { existing.targetLabel = targetLabel; metaChanged = true; }
        if (metaChanged) flush();
        return cloneStoredItem(existing);
      }

      const seq = nextSeq++;
      const at = now().toISOString();
      if (existing) {
        existing.count += 1;
        existing.seq = seq;
        existing.updatedAt = at;
        existing.consoleName = consoleName;
        existing.kind = kind;
        existing.projectLabel = projectLabel;
        existing.targetLabel = targetLabel;
        existing.route = route;
        const seqList = watermarks.get(mergeKey) || [];
        seqList.push(seq);
        if (seqList.length > cap) seqList.splice(0, seqList.length - cap);
        watermarks.set(mergeKey, seqList);
        flush();
        return cloneStoredItem(existing);
      }

      const item = {
        mergeKey,
        consoleId,
        consoleName,
        kind,
        projectLabel,
        targetLabel,
        count: 1,
        seq,
        firstAt: at,
        updatedAt: at,
        route,
      };
      itemsByKey.set(mergeKey, item);
      watermarks.set(mergeKey, [seq]);
      enforceCap();
      flush();
      return cloneStoredItem(item);
    },

    clearUpTo(mergeKey, { upToSeq } = {}) {
      const key = cleanUnreadField(mergeKey, 160);
      const existing = key ? itemsByKey.get(key) : null;
      if (!existing) return { cleared: 0, remaining: 0, removed: false };
      const cutoff = Number(upToSeq);
      if (upToSeq === undefined || upToSeq === null || !Number.isFinite(cutoff) || existing.seq <= cutoff) {
        const cleared = existing.count;
        itemsByKey.delete(key);
        watermarks.delete(key);
        flush();
        return { cleared, remaining: 0, removed: true };
      }
      const seqList = watermarks.get(key) || [existing.seq];
      const kept = seqList.filter(s => s > cutoff);
      if (kept.length === 0) {
        const cleared = existing.count;
        itemsByKey.delete(key);
        watermarks.delete(key);
        flush();
        return { cleared, remaining: 0, removed: true };
      }
      if (kept.length === seqList.length && existing.count === kept.length) {
        return {
          cleared: 0,
          remaining: existing.count,
          removed: false,
          item: cloneStoredItem(existing),
        };
      }
      const prevCount = existing.count;
      existing.count = kept.length;
      watermarks.set(key, kept);
      flush();
      return {
        cleared: Math.max(0, prevCount - existing.count),
        remaining: existing.count,
        removed: false,
        item: cloneStoredItem(existing),
      };
    },

    remove(mergeKey) {
      const key = cleanUnreadField(mergeKey, 160);
      if (!key || !itemsByKey.has(key)) return false;
      itemsByKey.delete(key);
      watermarks.delete(key);
      flush();
      return true;
    },

    reconcileOpenTodos(consoleId, openTodoMergeKeys = new Set()) {
      const cid = cleanUnreadField(consoleId, 80);
      if (!cid) return 0;
      const activeSet = openTodoMergeKeys instanceof Set ? openTodoMergeKeys : new Set(openTodoMergeKeys || []);
      let removed = 0;
      for (const [key, item] of [...itemsByKey.entries()]) {
        if (item.consoleId === cid && item.kind === 'todo' && !activeSet.has(key)) {
          itemsByKey.delete(key);
          watermarks.delete(key);
          removed += 1;
        }
      }
      if (removed > 0) flush();
      return removed;
    },

    clearConsole(consoleId) {
      const cid = cleanUnreadField(consoleId, 80);
      if (!cid) return 0;
      let removed = 0;
      for (const [key, item] of [...itemsByKey.entries()]) {
        if (item.consoleId === cid) {
          itemsByKey.delete(key);
          watermarks.delete(key);
          removed += 1;
        }
      }
      if (removed > 0) flush();
      return removed;
    },

    pruneConsoles(boundConsoleIds = new Set()) {
      const allowed = boundConsoleIds instanceof Set ? boundConsoleIds : new Set(boundConsoleIds || []);
      let removed = 0;
      for (const [key, item] of [...itemsByKey.entries()]) {
        if (!allowed.has(item.consoleId)) {
          itemsByKey.delete(key);
          watermarks.delete(key);
          removed += 1;
        }
      }
      if (removed > 0) flush();
      return removed;
    },

    updateConsoleName(consoleId, nextName) {
      const cid = cleanUnreadField(consoleId, 80);
      const safeName = cleanUnreadField(nextName, 60);
      if (!cid || !safeName) return 0;
      let changed = 0;
      for (const item of itemsByKey.values()) {
        if (item.consoleId === cid && item.consoleName !== safeName) {
          item.consoleName = safeName;
          changed += 1;
        }
      }
      if (changed > 0) flush();
      return changed;
    },

    clearAll() {
      const removed = itemsByKey.size;
      if (removed === 0) return 0;
      itemsByKey.clear();
      watermarks.clear();
      flush();
      return removed;
    },

    get(mergeKey) {
      const key = cleanUnreadField(mergeKey, 160);
      const item = key ? itemsByKey.get(key) : null;
      return item ? cloneStoredItem(item) : null;
    },

    list() {
      return [...itemsByKey.values()]
        .sort((a, b) => b.seq - a.seq)
        .map(cloneStoredItem);
    },

    totalCount() {
      let total = 0;
      for (const item of itemsByKey.values()) total += item.count;
      return total;
    },

    currentSeq: () => nextSeq - 1,
  };
}
