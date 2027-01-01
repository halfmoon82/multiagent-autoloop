// Mac 桌面端 Chrome 式下载管理器（#905 / #928）：
// - 处理 Electron will-download 全状态流转（downloading / completed / failed / cancelled / file-deleted）
// - 默认保存至系统「下载」目录且重名自动加 (1)(2)（含并发占位防撞名）
// - 跨重启原子持久化最近 100 项、裁剪超 30 天记录；打开/Finder 实时校验文件存在性
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { translateFor } from '../../mobile/src/core/i18n.mjs';

export const MAX_DOWNLOAD_ENTRIES = 100;
export const DOWNLOAD_RETENTION_DAYS = 30;
export const DOWNLOAD_RETENTION_MS = DOWNLOAD_RETENTION_DAYS * 24 * 60 * 60 * 1000;

const SENSITIVE_QUERY_RE = /^(token|key|api[_-]?key|secret|password|passwd|ticket|auth|authorization)$/i;
const VALID_STATUSES = new Set(['downloading', 'completed', 'failed', 'cancelled', 'file-deleted']);
const RETRY_MATCH_TTL_MS = 30_000;

function cleanText(value, max = 200) {
  const safe = String(value ?? '')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(safe);
  return chars.length <= max ? safe : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

export function sanitizeDownloadFilename(raw) {
  const normalized = String(raw ?? '').replace(/\\/g, '/');
  const base = normalized.split('/').filter(Boolean).pop() || '';
  const cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[/:*?"<>|]/g, '_')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'download';
  const chars = Array.from(cleaned);
  if (chars.length <= 180) return cleaned;
  const ext = path.extname(cleaned);
  const extChars = Array.from(ext);
  if (extChars.length > 0 && extChars.length <= 24) {
    const stemChars = chars.slice(0, Math.max(1, 180 - extChars.length));
    return `${stemChars.join('')}${ext}`;
  }
  return chars.slice(0, 180).join('');
}

export function resolveUniqueSavePath(dir, rawFilename, { reservedPaths = null } = {}) {
  const safeName = sanitizeDownloadFilename(rawFilename);
  const ext = path.extname(safeName);
  // 隐藏文件无额外扩展名时（如 .env）保持整名作 stem
  const hasExt = Boolean(ext && ext.length < safeName.length);
  const stem = hasExt ? safeName.slice(0, -ext.length) : safeName;
  const suffix = hasExt ? ext : '';

  const isTaken = candidate => existsSync(candidate) || Boolean(reservedPaths?.has(candidate));
  const first = path.join(dir, safeName);
  if (!isTaken(first)) return first;

  for (let index = 1; index <= 10000; index += 1) {
    const candidate = path.join(dir, `${stem} (${index})${suffix}`);
    if (!isTaken(candidate)) return candidate;
  }
  return path.join(dir, `${stem} (${Date.now()})${suffix}`);
}

// 仅允许重试绑定控制台内部协议地址，严禁新增外网域名白名单。
export function isRetryableConsoleDownloadUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4096) return false;
  if (/[\x00-\x1f\x7f\\]/.test(rawUrl)) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'nomoto:' || parsed.host !== 'console' || !/^nomoto:\/\/console\//i.test(rawUrl)) return false;
  const rawPath = rawUrl.slice('nomoto://console'.length).split(/[?#]/, 1)[0];
  if (!rawPath.startsWith('/api/') || rawPath.includes('..') || /%2e|%2f|%5c|%25/i.test(rawPath)) return false;
  if (!parsed.pathname.startsWith('/api/') || parsed.pathname.includes('..')) return false;
  return true;
}

function sanitizeStoredUrl(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  if (!text) return '';
  try {
    const parsed = new URL(text);
    if (parsed.protocol === 'nomoto:' && parsed.host === 'console') {
      for (const key of [...parsed.searchParams.keys()]) {
        if (SENSITIVE_QUERY_RE.test(key)) parsed.searchParams.delete(key);
      }
      return parsed.toString();
    }
    // 非 nomoto://console（如 blob:/data:）仅保留 scheme 标记，不把大体积 data URL 或外部链接落盘
    return `${parsed.protocol}//`;
  } catch {
    return '';
  }
}

export function formatDownloadBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = value / 1024;
  let idx = 0;
  while (n >= 1024 && idx < units.length - 1) {
    n /= 1024;
    idx += 1;
  }
  const fixed = n >= 100 ? n.toFixed(0) : n.toFixed(1).replace(/\.0$/, '');
  return `${fixed} ${units[idx]}`;
}

export function formatDownloadSpeed(bytesPerSec) {
  const value = Number(bytesPerSec);
  if (!Number.isFinite(value) || value <= 0) return '';
  return `${formatDownloadBytes(value)}/s`;
}

export function formatDownloadStatusText(item, language = 'zh') {
  if (!item || typeof item !== 'object') return '';
  switch (item.status) {
    case 'downloading': {
      const received = formatDownloadBytes(item.receivedBytes || 0);
      const sizePart = item.totalBytes > 0 ? `${received} / ${formatDownloadBytes(item.totalBytes)}` : received;
      const speedPart = formatDownloadSpeed(item.speedBytesPerSec);
      return [sizePart, speedPart, translateFor(language, '下载中')].filter(Boolean).join(' · ');
    }
    case 'completed': {
      const total = item.totalBytes || item.receivedBytes || 0;
      return total > 0 ? translateFor(language, '{0} · 完成', formatDownloadBytes(total)) : translateFor(language, '完成');
    }
    case 'failed':
      return translateFor(language, '失败 · {0}', cleanText(item.error || translateFor(language, '下载中断，请重试'), 160));
    case 'cancelled':
      return translateFor(language, '已取消');
    case 'file-deleted':
      return translateFor(language, '文件已删除 · 原文件已移走或删除');
    default:
      return '';
  }
}

export function summarizeDownloads(items = []) {
  const list = Array.isArray(items) ? items : [];
  const active = list.filter(item => item && item.status === 'downloading');
  let knownReceived = 0;
  let knownTotal = 0;
  let unknownCount = 0;
  for (const item of active) {
    const total = Number(item.totalBytes) || 0;
    const received = Math.max(0, Number(item.receivedBytes) || 0);
    if (total > 0) {
      knownTotal += total;
      knownReceived += Math.min(received, total);
    } else {
      unknownCount += 1;
    }
  }
  const totalProgress = knownTotal > 0 ? Math.max(0, Math.min(1, knownReceived / knownTotal)) : null;
  return {
    activeCount: active.length,
    completedCount: list.filter(item => item && item.status === 'completed').length,
    totalProgress,
    hasIndeterminate: active.length > 0 && unknownCount > 0 && knownTotal === 0,
  };
}

function describeFailureState(state) {
  const raw = String(state || '').trim().toLowerCase();
  if (!raw || raw === 'interrupted') return '下载中断，请检查网络连接后重试';
  return `下载失败（${cleanText(raw, 80)}）`;
}

function recordTimestampMs(record) {
  const ts = Date.parse(record?.updatedAt || record?.finishedAt || record?.startedAt || '');
  return Number.isFinite(ts) ? ts : 0;
}

function normalizePersistedRecord(raw, nowIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = cleanText(raw.id || `dl-${randomUUID().slice(0, 12)}`, 64);
  const savePath = typeof raw.savePath === 'string' ? raw.savePath.trim() : '';
  const filename = sanitizeDownloadFilename(raw.filename || (savePath ? path.basename(savePath) : 'download'));
  const status = VALID_STATUSES.has(raw.status) ? raw.status : 'failed';
  const receivedBytes = Math.max(0, Math.floor(Number(raw.receivedBytes) || 0));
  const totalBytes = Math.max(0, Math.floor(Number(raw.totalBytes) || 0));
  return {
    id,
    filename,
    originalFilename: sanitizeDownloadFilename(raw.originalFilename || filename),
    savePath,
    consoleId: raw.consoleId ? cleanText(raw.consoleId, 64) : null,
    consoleName: cleanText(raw.consoleName || '本机控制台', 60) || '本机控制台',
    url: sanitizeStoredUrl(raw.url),
    mimeType: cleanText(raw.mimeType || '', 80),
    status,
    receivedBytes,
    totalBytes,
    speedBytesPerSec: 0,
    progress: totalBytes > 0 ? Math.max(0, Math.min(1, receivedBytes / totalBytes)) : (status === 'completed' ? 1 : null),
    error: cleanText(raw.error || '', 180),
    startedAt: cleanText(raw.startedAt || nowIso, 40) || nowIso,
    updatedAt: cleanText(raw.updatedAt || raw.startedAt || nowIso, 40) || nowIso,
    finishedAt: raw.finishedAt ? cleanText(raw.finishedAt, 40) : null,
  };
}

function serializeDownloadForUi(record, language) {
  return {
    id: record.id,
    filename: record.filename,
    originalFilename: record.originalFilename,
    savePath: record.savePath,
    consoleId: record.consoleId,
    consoleName: record.consoleName,
    status: record.status,
    receivedBytes: record.receivedBytes,
    totalBytes: record.totalBytes,
    speedBytesPerSec: record.speedBytesPerSec,
    progress: record.progress,
    error: record.error,
    retryable: isRetryableConsoleDownloadUrl(record.url),
    statusText: formatDownloadStatusText(record, language),
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
    finishedAt: record.finishedAt,
  };
}

export function buildDownloadCompletedNotification(record) {
  const consoleName = cleanText(record?.consoleName || '本机控制台', 60) || '本机控制台';
  const filename = cleanText(record?.filename || '文件', 120) || '文件';
  const size = record?.totalBytes || record?.receivedBytes || 0;
  const sizeHint = size > 0 ? `（${formatDownloadBytes(size)}）` : '';
  return {
    kind: 'download-complete',
    key: `download-complete:${record?.id || Date.now()}`,
    title: '文件下载完成',
    subtitle: `${consoleName} · ${filename}`,
    longBody: `「${filename}」已保存到下载文件夹${sizeHint}，点击查看下载列表。`,
    downloadId: record?.id || null,
  };
}

export function createDownloadManager({
  downloadsDir = null,
  getDownloadsDir = null,
  storePath = null,
  shell = null,
  now = () => Date.now(),
  progressThrottleMs = 120,
  onChange = () => {},
  onCompleted = () => {},
  onRetry = null,
  canResume = () => false,
  getLanguage = () => 'zh',
} = {}) {
  const serializeForUi = record => serializeDownloadForUi(record, getLanguage());
  let records = [];
  const activeItems = new Map(); // id -> { item, lastBytes, lastAt }
  const reservedPaths = new Set();
  const pendingRetries = new Map(); // `${consoleId}\0${url}` -> { recordId, expiresAt }
  let panelOpen = false;
  let progressTimer = null;

  const resolveDownloadsDir = () => {
    const dir = typeof getDownloadsDir === 'function' ? getDownloadsDir() : downloadsDir;
    return dir || path.join(homedir(), 'Downloads');
  };

  const nowMs = () => Number(now());
  const nowIso = () => new Date(nowMs()).toISOString();

  function prune() {
    const cutoff = nowMs() - DOWNLOAD_RETENTION_MS;
    const before = records.length;
    const active = [];
    const inactive = [];
    for (const item of records) {
      if (item.status === 'downloading' || activeItems.has(item.id)) {
        active.push(item);
        continue;
      }
      const ts = recordTimestampMs(item);
      if (ts > 0 && ts < cutoff) continue;
      inactive.push(item);
    }
    const byNewest = (a, b) => (Date.parse(b.startedAt || '') || 0) - (Date.parse(a.startedAt || '') || 0);
    inactive.sort(byNewest);
    const maxInactive = Math.max(0, MAX_DOWNLOAD_ENTRIES - active.length);
    const trimmedInactive = inactive.slice(0, maxInactive);
    const kept = [...active, ...trimmedInactive];
    kept.sort(byNewest);
    records = kept;
    return records.length !== before;
  }

  function flush() {
    if (!storePath) return;
    try {
      mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
      const tmp = `${storePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const payload = {
        schema: 1,
        maxEntries: MAX_DOWNLOAD_ENTRIES,
        retentionDays: DOWNLOAD_RETENTION_DAYS,
        items: records.map(item => ({
          id: item.id,
          filename: item.filename,
          originalFilename: item.originalFilename,
          savePath: item.savePath,
          consoleId: item.consoleId,
          consoleName: item.consoleName,
          url: item.url,
          mimeType: item.mimeType,
          status: item.status,
          receivedBytes: item.receivedBytes,
          totalBytes: item.totalBytes,
          error: item.error,
          startedAt: item.startedAt,
          updatedAt: item.updatedAt,
          finishedAt: item.finishedAt,
        })),
      };
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, storePath);
    } catch { /* 持久化失败不阻断下载主流程 */ }
  }

  function emitChangeImmediate() {
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    onChange();
  }

  function emitProgressThrottled() {
    if (!progressThrottleMs || progressThrottleMs <= 0) {
      emitChangeImmediate();
      return;
    }
    if (progressTimer) return;
    progressTimer = setTimeout(() => {
      progressTimer = null;
      onChange();
    }, progressThrottleMs);
    progressTimer.unref?.();
  }

  function checkFileStatesInternal() {
    let changed = false;
    for (const item of records) {
      if (item.status === 'completed') {
        if (!item.savePath || !existsSync(item.savePath)) {
          item.status = 'file-deleted';
          item.updatedAt = nowIso();
          changed = true;
        }
      }
    }
    return changed;
  }

  function load() {
    if (!storePath || !existsSync(storePath)) return;
    let dirty = false;
    try {
      const parsed = JSON.parse(readFileSync(storePath, 'utf8'));
      const rawList = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
      const stamp = nowIso();
      records = rawList
        .map(entry => normalizePersistedRecord(entry, stamp))
        .filter(Boolean);
      for (const item of records) {
        if (item.status === 'downloading') {
          item.status = 'failed';
          item.error = '应用重启导致下载中断，可点击重试';
          item.speedBytesPerSec = 0;
          item.updatedAt = stamp;
          item.finishedAt = stamp;
          dirty = true;
        }
      }
      if (checkFileStatesInternal()) dirty = true;
      if (prune()) dirty = true;
      if (dirty) flush();
    } catch {
      records = [];
    }
  }

  function consumePendingRetry(consoleId, url) {
    const current = nowMs();
    for (const [k, entry] of pendingRetries.entries()) {
      if (entry.expiresAt <= current) pendingRetries.delete(k);
    }
    const key = `${consoleId || ''}\0${url}`;
    const hit = pendingRetries.get(key);
    if (!hit) return null;
    pendingRetries.delete(key);
    return records.find(r => r.id === hit.recordId) || null;
  }

  function handleWillDownload(item, { consoleId = null, consoleName = '本机控制台' } = {}) {
    const dir = resolveDownloadsDir();
    mkdirSync(dir, { recursive: true });
    const rawName = typeof item.getFilename === 'function' ? item.getFilename() : 'download';
    const savePath = resolveUniqueSavePath(dir, rawName, { reservedPaths });
    reservedPaths.add(savePath);
    item.setSavePath?.(savePath);

    const rawUrl = typeof item.getURL === 'function' ? item.getURL() : '';
    const storedUrl = sanitizeStoredUrl(rawUrl);
    const stamp = nowIso();
    const receivedBytes = Math.max(0, Math.floor(Number(item.getReceivedBytes?.()) || 0));
    const totalBytes = Math.max(0, Math.floor(Number(item.getTotalBytes?.()) || 0));

    let record = consumePendingRetry(consoleId, storedUrl);
    if (record) {
      record.filename = path.basename(savePath);
      record.originalFilename = sanitizeDownloadFilename(rawName);
      record.savePath = savePath;
      record.consoleId = consoleId ? cleanText(consoleId, 64) : record.consoleId;
      record.consoleName = cleanText(consoleName || record.consoleName || '本机控制台', 60) || '本机控制台';
      record.url = storedUrl || record.url;
      record.mimeType = cleanText(item.getMimeType?.() || record.mimeType || '', 80);
      record.status = 'downloading';
      record.receivedBytes = receivedBytes;
      record.totalBytes = totalBytes;
      record.speedBytesPerSec = 0;
      record.progress = totalBytes > 0 ? Math.max(0, Math.min(1, receivedBytes / totalBytes)) : null;
      record.error = '';
      record.startedAt = stamp;
      record.updatedAt = stamp;
      record.finishedAt = null;
      records = [record, ...records.filter(r => r.id !== record.id)];
    } else {
      record = {
        id: `dl-${randomUUID().slice(0, 12)}`,
        filename: path.basename(savePath),
        originalFilename: sanitizeDownloadFilename(rawName),
        savePath,
        consoleId: consoleId ? cleanText(consoleId, 64) : null,
        consoleName: cleanText(consoleName || '本机控制台', 60) || '本机控制台',
        url: storedUrl,
        mimeType: cleanText(item.getMimeType?.() || '', 80),
        status: 'downloading',
        receivedBytes,
        totalBytes,
        speedBytesPerSec: 0,
        progress: totalBytes > 0 ? Math.max(0, Math.min(1, receivedBytes / totalBytes)) : null,
        error: '',
        startedAt: stamp,
        updatedAt: stamp,
        finishedAt: null,
      };
      records.unshift(record);
    }

    const activeState = {
      item,
      lastBytes: receivedBytes,
      lastAt: nowMs(),
      settled: false,
    };
    activeItems.set(record.id, activeState);

    item.on?.('updated', (_ev, state) => {
      if (activeState.settled) return;
      const curMs = nowMs();
      const nextReceived = Math.max(0, Math.floor(Number(item.getReceivedBytes?.()) || 0));
      const nextTotal = Math.max(0, Math.floor(Number(item.getTotalBytes?.()) || 0));
      const elapsedSec = (curMs - activeState.lastAt) / 1000;
      if (elapsedSec > 0.05 && nextReceived >= activeState.lastBytes) {
        const instantSpeed = (nextReceived - activeState.lastBytes) / elapsedSec;
        record.speedBytesPerSec = record.speedBytesPerSec > 0
          ? Math.round(record.speedBytesPerSec * 0.4 + instantSpeed * 0.6)
          : Math.round(instantSpeed);
        activeState.lastBytes = nextReceived;
        activeState.lastAt = curMs;
      }
      record.receivedBytes = nextReceived;
      record.totalBytes = nextTotal;
      record.progress = nextTotal > 0 ? Math.max(0, Math.min(1, nextReceived / nextTotal)) : null;
      record.updatedAt = nowIso();
      if (state === 'interrupted') {
        record.speedBytesPerSec = 0;
        record.status = 'failed';
        record.error = describeFailureState(state);
        flush();
        emitChangeImmediate();
        return;
      }
      record.status = 'downloading';
      record.error = '';
      emitProgressThrottled();
    });

    const finalize = state => {
      if (activeState.settled) return;
      activeState.settled = true;
      reservedPaths.delete(savePath);
      if (activeItems.get(record.id) === activeState) {
        activeItems.delete(record.id);
      }
      const doneIso = nowIso();
      record.speedBytesPerSec = 0;
      record.updatedAt = doneIso;
      record.finishedAt = doneIso;

      if (state === 'completed') {
        record.status = 'completed';
        record.error = '';
        if (existsSync(savePath)) {
          try {
            const diskSize = statSync(savePath).size;
            if (diskSize > 0) {
              record.receivedBytes = diskSize;
              record.totalBytes = Math.max(record.totalBytes, diskSize);
            }
          } catch { /* ignore stat error */ }
        }
        record.progress = 1;
        prune();
        flush();
        emitChangeImmediate();
        onCompleted(serializeForUi(record));
        return;
      }

      if (state === 'cancelled') {
        record.status = 'cancelled';
        record.error = '';
      } else {
        record.status = 'failed';
        record.error = describeFailureState(state);
      }
      prune();
      flush();
      emitChangeImmediate();
    };

    item.once?.('done', (_ev, state) => finalize(state));

    prune();
    flush();
    emitChangeImmediate();
    return serializeForUi(record);
  }

  function cancelDownload(id) {
    const record = records.find(item => item.id === id);
    if (!record) return { ok: false, error: '未找到该下载记录' };
    if (record.status !== 'downloading' && !(record.status === 'failed' && activeItems.has(id))) return { ok: false, error: '该下载未在进行中' };
    const active = activeItems.get(id);
    if (active) {
      try {
        active.item.cancel?.();
      } catch { /* ignore */ }
      if (!active.settled) {
        active.settled = true;
        reservedPaths.delete(record.savePath);
        activeItems.delete(id);
        record.status = 'cancelled';
        record.speedBytesPerSec = 0;
        record.error = '';
        record.updatedAt = nowIso();
        record.finishedAt = record.updatedAt;
        flush();
        emitChangeImmediate();
      }
    } else {
      record.status = 'cancelled';
      record.speedBytesPerSec = 0;
      record.updatedAt = nowIso();
      record.finishedAt = record.updatedAt;
      flush();
      emitChangeImmediate();
    }
    return { ok: true, item: serializeForUi(record) };
  }

  function cancelDownloadsForConsole(consoleId) {
    if (!consoleId) return;
    for (const record of records) {
      if (record.consoleId === consoleId && (record.status === 'downloading' || activeItems.has(record.id))) {
        cancelDownload(record.id);
      }
    }
  }

  async function retryDownload(id) {
    const record = records.find(item => item.id === id);
    if (!record) return { ok: false, error: '未找到该下载记录' };
    if (record.status !== 'failed' && record.status !== 'cancelled') {
      return { ok: false, error: '仅失败或已取消的下载支持重试' };
    }
    const active = activeItems.get(id);
    if (record.status === 'failed' && active && active.item.canResume?.()) {
      if (!canResume(record.consoleId)) return { ok: false, error: '请先解锁并确认来源控制台仍已绑定' };
      try {
        active.item.resume();
        record.status = 'downloading';
        record.error = '';
        record.updatedAt = nowIso();
        flush();
        emitChangeImmediate();
        return { ok: true, item: serializeForUi(record) };
      } catch { /* 续传不可用时沿用原重试入口 */ }
    }
    if (!isRetryableConsoleDownloadUrl(record.url)) {
      return { ok: false, error: '该下载链接不支持重试，请回到原页面重新发起下载' };
    }
    if (typeof onRetry !== 'function') {
      return { ok: false, error: '当前环境未启用下载重试能力' };
    }
    const key = `${record.consoleId || ''}\0${record.url}`;
    pendingRetries.set(key, { recordId: record.id, expiresAt: nowMs() + RETRY_MATCH_TTL_MS });
    try {
      const res = await onRetry({
        ...serializeForUi(record),
        url: record.url,
      });
      if (!res || res.ok === false) {
        pendingRetries.delete(key);
        const msg = cleanText(res?.error || '无法重新发起下载', 160);
        record.status = 'failed';
        record.error = msg;
        record.updatedAt = nowIso();
        flush();
        emitChangeImmediate();
        return { ok: false, error: msg };
      }
      return { ok: true, item: serializeForUi(record) };
    } catch (error) {
      pendingRetries.delete(key);
      const msg = cleanText(error?.message || '无法重新发起下载', 160);
      record.status = 'failed';
      record.error = msg;
      record.updatedAt = nowIso();
      flush();
      emitChangeImmediate();
      return { ok: false, error: msg };
    }
  }

  async function openDownload(id) {
    const record = records.find(item => item.id === id);
    if (!record) return { ok: false, error: '未找到该下载记录' };
    if (record.status !== 'completed' && record.status !== 'file-deleted') {
      return { ok: false, error: '文件尚未下载完成' };
    }
    if (!record.savePath || !existsSync(record.savePath)) {
      if (record.status !== 'file-deleted') {
        record.status = 'file-deleted';
        record.updatedAt = nowIso();
        flush();
        emitChangeImmediate();
      }
      return { ok: false, code: 'FILE_DELETED', message: '文件已删除 · 原文件已移走或删除' };
    }
    if (typeof shell?.openPath !== 'function') {
      return { ok: false, error: '系统不支持直接打开文件' };
    }
    const errText = await shell.openPath(record.savePath);
    if (errText) {
      return { ok: false, error: cleanText(errText, 160) };
    }
    return { ok: true, savePath: record.savePath };
  }

  function revealDownload(id) {
    const record = records.find(item => item.id === id);
    if (!record) return { ok: false, error: '未找到该下载记录' };
    if (record.status !== 'completed' && record.status !== 'file-deleted') {
      return { ok: false, error: '文件尚未下载完成' };
    }
    if (!record.savePath || !existsSync(record.savePath)) {
      if (record.status !== 'file-deleted') {
        record.status = 'file-deleted';
        record.updatedAt = nowIso();
        flush();
        emitChangeImmediate();
      }
      return { ok: false, code: 'FILE_DELETED', message: '文件已删除 · 原文件已移走或删除' };
    }
    if (typeof shell?.showItemInFolder !== 'function') {
      return { ok: false, error: '系统不支持在 Finder 中显示' };
    }
    shell.showItemInFolder(record.savePath);
    return { ok: true, savePath: record.savePath };
  }

  async function openDownloadsFolder() {
    const dir = resolveDownloadsDir();
    mkdirSync(dir, { recursive: true });
    if (typeof shell?.openPath !== 'function') {
      return { ok: false, error: '系统不支持打开下载文件夹' };
    }
    const errText = await shell.openPath(dir);
    if (errText) return { ok: false, error: cleanText(errText, 160) };
    return { ok: true, dir };
  }

  function clearCompleted() {
    for (const record of records) {
      if (record.status !== 'downloading' && activeItems.has(record.id)) cancelDownload(record.id);
    }
    const before = records.length;
    records = records.filter(item => item.status === 'downloading');
    if (records.length !== before) {
      flush();
      emitChangeImmediate();
    }
    return { ok: true, remaining: records.length };
  }

  function refreshFileStates() {
    const changed = checkFileStatesInternal();
    const pruned = prune();
    if (changed || pruned) {
      flush();
      emitChangeImmediate();
    }
    return changed;
  }

  function setPanelOpen(open) {
    const next = Boolean(open);
    if (next) {
      const filesChanged = checkFileStatesInternal();
      const pruned = prune();
      if (filesChanged || pruned) flush();
    }
    const changed = panelOpen !== next;
    panelOpen = next;
    if (changed || next) {
      emitChangeImmediate();
    }
    return { ok: true, panelOpen };
  }

  function isPanelOpen() {
    return panelOpen;
  }

  function getDownload(id) {
    const record = records.find(item => item.id === id);
    return record ? serializeForUi(record) : null;
  }

  function getSnapshot() {
    const items = records.map(serializeForUi);
    return {
      items,
      ...summarizeDownloads(items),
      panelOpen,
      downloadsDir: resolveDownloadsDir(),
    };
  }

  function updateConsoleName(consoleId, consoleName) {
    if (!consoleId || !consoleName) return;
    const clean = cleanText(consoleName, 60);
    if (!clean) return;
    let changed = false;
    for (const item of records) {
      if (item.consoleId === consoleId && item.consoleName !== clean) {
        item.consoleName = clean;
        changed = true;
      }
    }
    if (changed) {
      flush();
      emitChangeImmediate();
    }
  }

  function dispose() {
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    pendingRetries.clear();
  }

  load();

  return {
    handleWillDownload,
    cancelDownload,
    cancelDownloadsForConsole,
    retryDownload,
    openDownload,
    revealDownload,
    openDownloadsFolder,
    clearCompleted,
    refreshFileStates,
    setPanelOpen,
    isPanelOpen,
    updateConsoleName,
    getDownload,
    getSnapshot,
    dispose,
  };
}
