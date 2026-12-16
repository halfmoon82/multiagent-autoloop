// Mac 桌面端多控制台绑定存储：
// - 元数据（名称、地址、设备 ID、偏好）原子落盘到 bindings.json（0600），绝不含设备令牌或控制台主密钥。
// - 设备令牌按控制台 ID 分域加密存放于 Electron safeStorage（macOS Keychain），fail-closed 绝不明文落盘。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const DEFAULT_REQUEST_TIMEOUT_MS = 8000;

export class DesktopBindingError extends Error {
  constructor(code, message, status = null) {
    super(message);
    this.name = 'DesktopBindingError';
    this.code = code;
    this.status = status;
  }
}

function stripControlChars(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function normalizeConsoleOrigin(raw, { allowLocalHttp = true } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new DesktopBindingError('INVALID_ORIGIN', '请填写控制台地址');
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new DesktopBindingError('INVALID_ORIGIN', '控制台地址不是有效的网址');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new DesktopBindingError('INSECURE_ORIGIN', '远程控制台地址必须使用 HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new DesktopBindingError('INVALID_ORIGIN', '控制台地址不能包含账号密码');
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new DesktopBindingError('INVALID_ORIGIN', '控制台地址只能是站点根地址');
  }
  const isLocal = allowLocalHttp && LOCAL_HOSTNAMES.has(parsed.hostname);
  if (parsed.protocol !== 'https:' && !isLocal) {
    throw new DesktopBindingError('INSECURE_ORIGIN', '远程访问必须使用 HTTPS');
  }
  return parsed.origin;
}

// 严格解析网页端「设备授权管理」生成的一次性绑定码/二维码载荷；错误提示绝不复述输入内容。
export function parseBindCode(raw) {
  if (typeof raw !== 'string') {
    throw new DesktopBindingError('INVALID_BIND', '请粘贴目标控制台生成的完整绑定码或二维码内容');
  }
  const value = raw.trim();
  const schemeMatch = /^autoloop:\/\/bind\?token=([0-9a-f]{64})$/.exec(value);
  if (schemeMatch) return { origin: null, token: schemeMatch[1] };
  const bareMatch = /^([0-9a-f]{64})$/.exec(value);
  if (bareMatch) return { origin: null, token: bareMatch[1] };
  try {
    const url = new URL(value);
    const hashMatch = /^#bind=([0-9a-f]{64})$/.exec(url.hash);
    if (hashMatch && !url.username && !url.password && value === `${url.origin}/mobile/${url.hash}`) {
      return { origin: normalizeConsoleOrigin(url.origin), token: hashMatch[1] };
    }
  } catch { /* 统一安全提示，绝不回显令牌 */ }
  throw new DesktopBindingError('INVALID_BIND', '绑定码格式无效，请在目标控制台网页端重新生成');
}

export function consoleIdForOrigin(origin) {
  const normalized = normalizeConsoleOrigin(origin);
  return `con_${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`;
}

export function partitionForConsole(consoleId) {
  const safeId = String(consoleId ?? '').trim();
  if (!/^con_[0-9a-f]{16}$/.test(safeId)) {
    throw new DesktopBindingError('INVALID_CONSOLE_ID', '控制台标识无效');
  }
  return `persist:console-${safeId}`;
}

export function sanitizeDeviceName(raw, fallback = `我的 Mac (${os.hostname().replace(/\.local$/i, '') || 'Desktop'})`) {
  const cleaned = stripControlChars(raw);
  const chosen = cleaned || stripControlChars(fallback) || '我的 Mac';
  return Array.from(chosen).slice(0, 80).join('');
}

export function sanitizeConsoleName(raw, origin, maxLength = 40) {
  const cleaned = stripControlChars(raw);
  if (cleaned) return Array.from(cleaned).slice(0, maxLength).join('');
  try {
    return new URL(normalizeConsoleOrigin(origin)).host;
  } catch {
    return '已绑定控制台';
  }
}

function atomicWriteJson(filePath, payload) {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, filePath);
}

// 令牌密文库：依赖 Electron safeStorage（macOS Keychain）加解密；不可用时 fail-closed，绝不明文落盘。
export function createSecretVault({ dir, safeStorage }) {
  const filePath = path.join(dir, 'tokens.enc.json');
  let entries = {};

  function requireEncryption() {
    if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function' || !safeStorage.isEncryptionAvailable()) {
      throw new DesktopBindingError('KEYCHAIN_UNAVAILABLE', '系统钥匙串安全存储不可用，无法安全保存设备令牌');
    }
  }

  function load() {
    entries = {};
    if (!existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [id, blob] of Object.entries(parsed)) {
          if (typeof blob === 'string' && blob) entries[id] = blob;
        }
      }
    } catch {
      entries = {};
    }
  }

  function flush() {
    atomicWriteJson(filePath, entries);
  }

  return {
    load,
    has(consoleId) {
      return typeof entries[consoleId] === 'string' && entries[consoleId].length > 0;
    },
    get(consoleId) {
      const blob = entries[consoleId];
      if (!blob) return null;
      requireEncryption();
      try {
        const plain = safeStorage.decryptString(Buffer.from(blob, 'base64'));
        return typeof plain === 'string' && plain ? plain : null;
      } catch {
        return null;
      }
    },
    set(consoleId, token) {
      requireEncryption();
      if (typeof token !== 'string' || !token) {
        throw new DesktopBindingError('INVALID_TOKEN', '设备令牌无效');
      }
      const encrypted = safeStorage.encryptString(token);
      entries[consoleId] = Buffer.from(encrypted).toString('base64');
      flush();
    },
    remove(consoleId) {
      if (!(consoleId in entries)) return;
      delete entries[consoleId];
      flush();
    },
  };
}

async function fetchJsonWithTimeout(fetchImpl, url, options = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, { ...options, signal: controller.signal });
    let data = {};
    try { data = await response.json(); } catch { /* 非 JSON 响应按空对象处理 */ }
    return { response, data };
  } catch (error) {
    throw new DesktopBindingError('NETWORK', '无法连接目标控制台，请检查地址与网络');
  } finally {
    clearTimeout(timer);
  }
}

export function createBindingStore({
  dir,
  safeStorage,
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => new Date(),
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  if (!dir) throw new TypeError('createBindingStore 需要 dir');
  const metaPath = path.join(dir, 'bindings.json');
  const vault = createSecretVault({ dir, safeStorage });

  let state = {
    version: 1,
    defaultDeviceName: sanitizeDeviceName('', '我的 MacBook Pro'),
    launchAtLogin: false,
    consoles: [],
  };

  function toPublicConsole(entry) {
    return {
      id: entry.id,
      origin: entry.origin,
      name: entry.name,
      ...(entry.nameFromHost ? { nameFromHost: true } : {}),
      deviceId: entry.deviceId,
      deviceName: entry.deviceName,
      platform: entry.platform || 'macOS',
      boundAt: entry.boundAt,
      lastActiveAt: entry.lastActiveAt || null,
      partition: partitionForConsole(entry.id),
    };
  }

  function flushMeta() {
    atomicWriteJson(metaPath, {
      version: 1,
      defaultDeviceName: state.defaultDeviceName,
      launchAtLogin: Boolean(state.launchAtLogin),
      consoles: state.consoles.map(entry => ({
        id: entry.id,
        origin: entry.origin,
        name: entry.name,
        ...(entry.nameFromHost ? { nameFromHost: true } : {}),
        deviceId: entry.deviceId,
        deviceName: entry.deviceName,
        platform: entry.platform || 'macOS',
        boundAt: entry.boundAt,
        lastActiveAt: entry.lastActiveAt || null,
      })),
    });
  }

  function findEntry(consoleId) {
    return state.consoles.find(item => item.id === consoleId) || null;
  }

  return {
    async load() {
      vault.load();
      state.consoles = [];
      if (!existsSync(metaPath)) return this.listConsoles();
      try {
        const parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
        if (typeof parsed?.defaultDeviceName === 'string' && parsed.defaultDeviceName.trim()) {
          state.defaultDeviceName = sanitizeDeviceName(parsed.defaultDeviceName);
        }
        state.launchAtLogin = Boolean(parsed?.launchAtLogin);
        const seen = new Set();
        for (const item of Array.isArray(parsed?.consoles) ? parsed.consoles : []) {
          try {
            const origin = normalizeConsoleOrigin(item?.origin);
            const id = consoleIdForOrigin(origin);
            if (seen.has(id)) continue;
            // 无有效钥匙串令牌的条目不视为已绑定（fail-closed）
            if (!vault.has(id) || !vault.get(id)) continue;
            seen.add(id);
            state.consoles.push({
              id,
              origin,
              name: sanitizeConsoleName(item?.name, origin, item?.nameFromHost ? 60 : 40),
              nameFromHost: item?.nameFromHost === true,
              deviceId: String(item?.deviceId || ''),
              deviceName: sanitizeDeviceName(item?.deviceName, state.defaultDeviceName),
              platform: stripControlChars(item?.platform) || 'macOS',
              boundAt: String(item?.boundAt || now().toISOString()),
              lastActiveAt: item?.lastActiveAt ? String(item.lastActiveAt) : null,
            });
          } catch { /* 丢弃损坏条目，不阻断其他控制台 */ }
        }
      } catch {
        state.consoles = [];
      }
      return this.listConsoles();
    },

    listConsoles() {
      return state.consoles.map(toPublicConsole);
    },

    getConsole(consoleId) {
      const entry = findEntry(consoleId);
      return entry ? toPublicConsole(entry) : null;
    },

    isBound(consoleId) {
      const entry = findEntry(consoleId);
      if (!entry || !vault.has(entry.id)) return false;
      try {
        return Boolean(vault.get(entry.id));
      } catch {
        return false;
      }
    },

    hasAnyBinding() {
      return state.consoles.some(entry => this.isBound(entry.id));
    },

    // 仅限主进程使用：返回指定控制台的设备令牌，绝不透传给渲染层或跨控制台共享。
    getDeviceToken(consoleId) {
      const entry = findEntry(consoleId);
      if (!entry) return null;
      try {
        return vault.get(entry.id);
      } catch {
        return null;
      }
    },

    getSettings() {
      return {
        defaultDeviceName: state.defaultDeviceName,
        launchAtLogin: Boolean(state.launchAtLogin),
      };
    },

    setSettings(patch = {}) {
      if (patch.defaultDeviceName !== undefined) {
        state.defaultDeviceName = sanitizeDeviceName(patch.defaultDeviceName, state.defaultDeviceName);
      }
      if (patch.launchAtLogin !== undefined) {
        state.launchAtLogin = Boolean(patch.launchAtLogin);
      }
      flushMeta();
      return this.getSettings();
    },

    async bindConsole({ bindCode, fallbackOrigin = '', deviceName, consoleName, platform = 'macOS' } = {}) {
      const parsed = parseBindCode(bindCode);
      const fallbackTrimmed = typeof fallbackOrigin === 'string' ? fallbackOrigin.trim() : '';
      let origin = parsed.origin;
      if (fallbackTrimmed) {
        const normalizedFallback = normalizeConsoleOrigin(fallbackTrimmed);
        if (origin && origin !== normalizedFallback) {
          throw new DesktopBindingError('ORIGIN_MISMATCH', '绑定码与控制台地址不一致');
        }
        origin = origin || normalizedFallback;
      }
      if (!origin) {
        throw new DesktopBindingError('ORIGIN_REQUIRED', '旧版绑定码缺少控制台地址，请填写备用控制台地址');
      }
      const safeDeviceName = sanitizeDeviceName(deviceName, state.defaultDeviceName);
      const safePlatform = stripControlChars(platform) || 'macOS';

      const { response, data } = await fetchJsonWithTimeout(
        fetchImpl,
        new URL('/api/mobile/bind', origin).toString(),
        {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-console-request': '1',
          },
          body: JSON.stringify({ token: parsed.token, name: safeDeviceName, platform: safePlatform }),
        },
        timeoutMs,
      );

      if (!response.ok) {
        if (response.status === 410) throw new DesktopBindingError('BIND_EXPIRED', '绑定码已过期，请在目标控制台网页端重新生成', 410);
        if (response.status === 409) throw new DesktopBindingError('BIND_USED', '绑定码已使用，请在目标控制台网页端重新生成', 409);
        if (response.status === 400) throw new DesktopBindingError('BIND_INVALID', '绑定码无效，请在目标控制台网页端重新生成', 400);
        throw new DesktopBindingError('BIND_FAILED', `绑定失败（${response.status}），请稍后重试`, response.status);
      }
      if (typeof data?.deviceToken !== 'string' || !data.deviceToken) {
        throw new DesktopBindingError('BIND_FAILED', '绑定失败：服务端未返回设备凭证');
      }

      const id = consoleIdForOrigin(origin);
      const existingIndex = state.consoles.findIndex(item => item.id === id);
      const previousToken = existingIndex >= 0 ? vault.get(id) : null;
      const snapshotConsoles = state.consoles.map(item => ({ ...item }));
      const nextEntry = {
        id,
        origin,
        name: sanitizeConsoleName(data?.consoleName || consoleName, origin, data?.consoleName ? 60 : 40),
        nameFromHost: Boolean(data?.consoleName),
        deviceId: String(data?.device?.id || ''),
        deviceName: safeDeviceName,
        platform: safePlatform,
        boundAt: String(data?.device?.boundAt || now().toISOString()),
        lastActiveAt: now().toISOString(),
      };

      try {
        vault.set(id, data.deviceToken);
        if (existingIndex >= 0) state.consoles[existingIndex] = nextEntry;
        else state.consoles.push(nextEntry);
        state.defaultDeviceName = safeDeviceName;
        flushMeta();
      } catch (error) {
        state.consoles = snapshotConsoles;
        try {
          if (previousToken) vault.set(id, previousToken);
          else vault.remove(id);
        } catch { /* 回滚失败不覆盖原始错误 */ }
        throw error;
      }

      return { console: toPublicConsole(nextEntry), created: existingIndex < 0 };
    },

    async verifyConsoleSession(consoleId, { probe = false } = {}) {
      const entry = findEntry(consoleId);
      const token = entry ? vault.get(entry.id) : null;
      if (!entry || !token) {
        return { ok: false, status: 401, revoked: true, error: '该控制台尚未绑定或授权已失效' };
      }
      try {
        const { response, data } = await fetchJsonWithTimeout(
          fetchImpl,
          new URL(probe ? '/api/mobile/session?probe=1' : '/api/mobile/session', entry.origin).toString(),
          {
            method: 'GET',
            headers: {
              accept: 'application/json',
              'x-console-request': '1',
              'x-device-token': token,
            },
          },
          probe ? Math.min(timeoutMs, 2500) : timeoutMs,
        );
        if (response.status === 401) {
          return { ok: false, status: 401, revoked: true, error: '设备授权已失效，请重新绑定' };
        }
        if (!response.ok) {
          return { ok: false, status: response.status, offline: true, error: `控制台暂不可达（${response.status}）` };
        }
        if (findEntry(consoleId) !== entry || vault.get(entry.id) !== token) {
          return { ok: false, status: null, offline: true, error: '绑定已变更，请重试' };
        }
        if (probe && !data?.device) return { ok: false, status: response.status, offline: true, error: '控制台探活响应无效' };
        const previousName = entry.name;
        const previousNameFromHost = entry.nameFromHost;
        if (typeof data?.consoleName === 'string' && data.consoleName.trim()) {
          entry.name = sanitizeConsoleName(data.consoleName, entry.origin, 60);
          entry.nameFromHost = true;
        } else if (data?.consoleName === null && entry.nameFromHost) {
          entry.name = sanitizeConsoleName('', entry.origin);
          entry.nameFromHost = false;
        }
        const at = now();
        if (!probe || at.getTime() - (Date.parse(entry.lastActiveAt) || 0) >= 60_000
          || entry.name !== previousName || entry.nameFromHost !== previousNameFromHost) {
          entry.lastActiveAt = at.toISOString();
          flushMeta();
        }
        return { ok: true, status: 200, device: data?.device || null, consoleName: entry.name };
      } catch (error) {
        return { ok: false, status: null, offline: true, error: error?.message || '网络超时，正在自动重连' };
      }
    },

    renameConsole(consoleId, nextName) {
      const entry = findEntry(consoleId);
      if (!entry) throw new DesktopBindingError('CONSOLE_NOT_FOUND', '未找到该控制台');
      if (entry.nameFromHost) return toPublicConsole(entry);
      entry.name = sanitizeConsoleName(nextName, entry.origin);
      flushMeta();
      return toPublicConsole(entry);
    },

    // 解绑：先向服务端自撤销本设备令牌，确认服务端已撤销（或已返回 401 失效）后再清除本地绑定与钥匙串凭证；
    // 撤销失败时保留本地绑定并提示重试，绝不提前宣称已解绑。
    async unbindConsole(consoleId) {
      const entry = findEntry(consoleId);
      if (!entry) return { removed: false, id: consoleId, origin: null, partition: null };
      let token = null;
      try { token = vault.get(entry.id); } catch { token = null; }
      const partition = partitionForConsole(entry.id);

      if (token) {
        let response;
        let data;
        try {
          ({ response, data } = await fetchJsonWithTimeout(
            fetchImpl,
            new URL('/api/mobile/revoke', entry.origin).toString(),
            {
              method: 'POST',
              headers: {
                accept: 'application/json',
                'content-type': 'application/json',
                'x-console-request': '1',
                'x-device-token': token,
              },
              body: JSON.stringify({}),
            },
            timeoutMs,
          ));
        } catch {
          throw new DesktopBindingError(
            'REVOKE_FAILED',
            '解绑失败：无法连接控制台撤销设备授权，本地绑定已保留，请检查网络后重试',
          );
        }
        const confirmedRevoked = (
          response.ok
          && data?.device?.status === 'revoked'
          && (!entry.deviceId || data.device.id === entry.deviceId)
        ) || response.status === 401;
        if (!confirmedRevoked) {
          throw new DesktopBindingError(
            'REVOKE_FAILED',
            `解绑失败：服务端未能撤销设备授权（${response.status}），本地绑定已保留，请稍后重试`,
            response.status,
          );
        }
      }

      if (findEntry(consoleId) !== entry) return { removed: false, id: consoleId, origin: null, partition: null };
      const snapshotConsoles = state.consoles;
      state.consoles = state.consoles.filter(item => item.id !== entry.id);
      try {
        flushMeta();
      } catch (error) {
        state.consoles = snapshotConsoles;
        throw error;
      }
      vault.remove(entry.id);
      return { removed: true, id: entry.id, origin: entry.origin, partition };
    },
  };
}
