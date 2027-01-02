// Mac 桌面端多控制台绑定存储：
// - 元数据（名称、地址、设备 ID、偏好）原子落盘到 bindings.json（0600），绝不含设备令牌或控制台主密钥。
// - 设备令牌按控制台 ID 分域加密存放于 Electron safeStorage（macOS Keychain），fail-closed 绝不明文落盘。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const DEFAULT_REQUEST_TIMEOUT_MS = 8000;
export const FONT_SCALE_OPTIONS = Object.freeze([0.95, 1, 1.15, 1.25, 1.35]);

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

function isPrivateLanHost(hostname) {
  const parts = String(hostname || '').split('.');
  if (parts.length !== 4 || !parts.every(p => /^\d{1,3}$/.test(p))) return false;
  const nums = parts.map(Number);
  if (nums.some(n => n < 0 || n > 255)) return false;
  return nums[0] === 10 || (nums[0] === 172 && nums[1] >= 16 && nums[1] <= 31) || (nums[0] === 192 && nums[1] === 168);
}

export function normalizeConsoleOrigin(raw, { allowLocalHttp = true, allowPrivateLanHttp = false } = {}) {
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
  const isPrivateLan = allowPrivateLanHttp && isPrivateLanHost(parsed.hostname);
  if (parsed.protocol !== 'https:' && !isLocal && !isPrivateLan) {
    throw new DesktopBindingError('INSECURE_ORIGIN', '远程访问必须使用 HTTPS');
  }
  return parsed.origin;
}

// 严格解析网页端「设备授权管理」生成的一次性绑定码/二维码载荷（含官方通道 autoloop://bind?route=...）；错误提示绝不复述输入内容。
export function parseBindCode(raw) {
  if (typeof raw !== 'string') {
    throw new DesktopBindingError('INVALID_BIND', '请粘贴目标控制台生成的完整绑定码或二维码内容');
  }
  const value = raw.trim();
  const schemeMatch = /^autoloop:\/\/bind\?token=([0-9a-f]{64})$/.exec(value);
  if (schemeMatch) return { origin: null, token: schemeMatch[1] };
  const bareMatch = /^([0-9a-f]{64})$/.exec(value);
  if (bareMatch) return { origin: null, token: bareMatch[1] };
  if (value.startsWith('autoloop://bind?')) {
    try {
      const u = new URL(value);
      const keys = [...u.searchParams.keys()];
      const allowed = new Set(['route', 'peer', 'fp', 'token']);
      if (!u.username && !u.password && !u.hash && keys.length === 4 && keys.every(k => allowed.has(k))) {
        const token = u.searchParams.get('token') || '';
        const peerId = (u.searchParams.get('peer') || '').trim();
        const fp = (u.searchParams.get('fp') || '').trim();
        const routeRaw = (u.searchParams.get('route') || '').trim();
        if (/^[0-9a-f]{64}$/.test(token) && peerId && fp && routeRaw) {
          const normalizedRoute = normalizeConsoleOrigin(routeRaw.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:'));
          return { origin: null, token, route: normalizedRoute, peerId, fp };
        }
      }
    } catch { /* fallthrough */ }
    throw new DesktopBindingError('INVALID_BIND', '绑定码格式无效，请在目标控制台网页端重新生成');
  }
  try {
    const url = new URL(value);
    const hashMatch = /^#bind=([0-9a-f]{64})$/.exec(url.hash);
    if (hashMatch && !url.username && !url.password && value === `${url.origin}/mobile/${url.hash}`) {
      return { origin: normalizeConsoleOrigin(url.origin), token: hashMatch[1] };
    }
  } catch { /* 统一安全提示，绝不回显令牌 */ }
  throw new DesktopBindingError('INVALID_BIND', '绑定码格式无效，请在目标控制台网页端重新生成');
}

export function consoleIdForPeer(peerId) {
  const safe = typeof peerId === 'string' ? peerId.trim() : '';
  if (!safe) throw new DesktopBindingError('INVALID_PEER', '控制台 peerId 无效');
  return `con_${createHash('sha256').update(safe).digest('hex').slice(0, 16)}`;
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
  vpnClient = null,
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
    startupLockEnabled: false,
    startupLockPromptedVersion: '',
    fontScale: 1,
    language: 'zh',
    consoles: [],
  };

  function resolveRouteLabelForEntry(entry) {
    if (!entry.peerId) return /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(entry.origin || '') ? '本机连接' : '需要重新绑定';
    const st = vpnClient?.getRouteState?.(entry.id, { hasPeer: true });
    return st?.label || (entry.lanOrigin ? '点对点直连' : '官方兜底中转');
  }

  function toPublicConsole(entry) {
    return {
      id: entry.id,
      origin: entry.origin,
      name: entry.name,
      ...(entry.nameFromHost ? { nameFromHost: true } : {}),
      ...(entry.peerId ? {
        peerId: entry.peerId,
        hostPubKeyFp: entry.hostPubKeyFp || null,
        lanOrigin: entry.lanOrigin || null,
        vpnRoute: entry.vpnRoute || null,
      } : {}),
      routeLabel: resolveRouteLabelForEntry(entry),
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
      startupLockEnabled: Boolean(state.startupLockEnabled),
      startupLockPromptedVersion: String(state.startupLockPromptedVersion || ''),
      fontScale: state.fontScale || 1,
      language: state.language,
      consoles: state.consoles.map(entry => ({
        id: entry.id,
        origin: entry.origin,
        name: entry.name,
        ...(entry.nameFromHost ? { nameFromHost: true } : {}),
        ...(entry.peerId ? {
          peerId: entry.peerId,
          hostPubKeyFp: entry.hostPubKeyFp || null,
          lanOrigin: entry.lanOrigin || null,
          vpnRoute: entry.vpnRoute || null,
        } : {}),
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

  function getVpnTicket(consoleId) {
    try { return vault.get(`${consoleId}:vpn-ticket`); } catch { return null; }
  }

  function syncPeerWithVpnClient(entry) {
    if (!entry?.peerId || !vpnClient?.registerConsolePeer) return;
    let token = null;
    try { token = vault.get(entry.id); } catch { token = null; }
    vpnClient.registerConsolePeer({
      consoleId: entry.id,
      peerId: entry.peerId,
      hostPubKeyFp: entry.hostPubKeyFp || null,
      lanOrigin: entry.lanOrigin || null,
      vpnRoute: entry.vpnRoute || null,
      vpnTicket: getVpnTicket(entry.id),
      deviceToken: token,
    });
  }

  function saveBoundConsole({
    id,
    origin,
    peerId = null,
    hostPubKeyFp = null,
    lanOrigin = null,
    vpnRoute = null,
    vpnTicket = null,
    deviceToken,
    device,
    hostConsoleName = null,
    customConsoleName = '',
    safeDeviceName,
    safePlatform,
  }) {
    const existingIndex = state.consoles.findIndex(item => item.id === id);
    const previousToken = existingIndex >= 0 ? vault.get(id) : null;
    const previousTicket = existingIndex >= 0 ? getVpnTicket(id) : null;
    const snapshotConsoles = state.consoles.map(item => ({ ...item }));
    const nextEntry = {
      id,
      origin,
      ...(peerId ? {
        peerId,
        hostPubKeyFp: hostPubKeyFp || state.consoles[existingIndex]?.hostPubKeyFp || null,
        lanOrigin: lanOrigin || state.consoles[existingIndex]?.lanOrigin || null,
        vpnRoute: vpnRoute || state.consoles[existingIndex]?.vpnRoute || null,
      } : {}),
      name: sanitizeConsoleName(hostConsoleName || customConsoleName, origin, hostConsoleName ? 60 : 40),
      nameFromHost: Boolean(hostConsoleName),
      deviceId: String(device?.id || ''),
      deviceName: safeDeviceName,
      platform: safePlatform,
      boundAt: String(device?.boundAt || now().toISOString()),
      lastActiveAt: now().toISOString(),
    };

    try {
      vault.set(id, deviceToken);
      if (vpnTicket) vault.set(`${id}:vpn-ticket`, vpnTicket);
      if (existingIndex >= 0) state.consoles[existingIndex] = nextEntry;
      else state.consoles.push(nextEntry);
      state.defaultDeviceName = safeDeviceName;
      flushMeta();
    } catch (error) {
      state.consoles = snapshotConsoles;
      try {
        if (previousToken) vault.set(id, previousToken);
        else vault.remove(id);
        if (previousTicket) vault.set(`${id}:vpn-ticket`, previousTicket);
        else vault.remove(`${id}:vpn-ticket`);
      } catch { /* 回滚失败不覆盖原始错误 */ }
      throw error;
    }

    syncPeerWithVpnClient(nextEntry);
    return { console: toPublicConsole(nextEntry), created: existingIndex < 0 };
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
        state.startupLockEnabled = Boolean(parsed?.startupLockEnabled);
        state.startupLockPromptedVersion = typeof parsed?.startupLockPromptedVersion === 'string' ? parsed.startupLockPromptedVersion : '';
        state.fontScale = FONT_SCALE_OPTIONS.includes(Number(parsed?.fontScale)) ? Number(parsed.fontScale) : 1;
        state.language = parsed?.language === 'en' ? 'en' : 'zh';
        const seen = new Set();
        for (const item of Array.isArray(parsed?.consoles) ? parsed.consoles : []) {
          try {
            const peerId = typeof item?.peerId === 'string' && item.peerId.trim() ? item.peerId.trim() : null;
            const origin = normalizeConsoleOrigin(item?.origin, { allowPrivateLanHttp: Boolean(peerId) });
            const id = peerId ? consoleIdForPeer(peerId) : consoleIdForOrigin(origin);
            if (seen.has(id)) continue;
            // 无有效钥匙串令牌的条目不视为已绑定（fail-closed）
            if (!vault.has(id) || !vault.get(id)) continue;
            seen.add(id);
            const entry = {
              id,
              origin,
              ...(peerId ? {
                peerId,
                hostPubKeyFp: item?.hostPubKeyFp ? String(item.hostPubKeyFp) : null,
                lanOrigin: item?.lanOrigin ? String(item.lanOrigin) : null,
                vpnRoute: item?.vpnRoute ? String(item.vpnRoute) : null,
              } : {}),
              name: sanitizeConsoleName(item?.name, origin, item?.nameFromHost ? 60 : 40),
              nameFromHost: item?.nameFromHost === true,
              deviceId: String(item?.deviceId || ''),
              deviceName: sanitizeDeviceName(item?.deviceName, state.defaultDeviceName),
              platform: stripControlChars(item?.platform) || 'macOS',
              boundAt: String(item?.boundAt || now().toISOString()),
              lastActiveAt: item?.lastActiveAt ? String(item.lastActiveAt) : null,
            };
            state.consoles.push(entry);
            syncPeerWithVpnClient(entry);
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
        startupLockEnabled: Boolean(state.startupLockEnabled),
        startupLockPromptedVersion: String(state.startupLockPromptedVersion || ''),
        fontScale: state.fontScale || 1,
        language: state.language,
      };
    },

    setSettings(patch = {}) {
      if (patch.defaultDeviceName !== undefined) {
        state.defaultDeviceName = sanitizeDeviceName(patch.defaultDeviceName, state.defaultDeviceName);
      }
      if (patch.launchAtLogin !== undefined) {
        state.launchAtLogin = Boolean(patch.launchAtLogin);
      }
      if (patch.startupLockEnabled !== undefined) {
        state.startupLockEnabled = Boolean(patch.startupLockEnabled);
      }
      if (patch.startupLockPromptedVersion !== undefined) {
        state.startupLockPromptedVersion = String(patch.startupLockPromptedVersion || '');
      }
      if (patch.fontScale !== undefined && FONT_SCALE_OPTIONS.includes(Number(patch.fontScale))) {
        state.fontScale = Number(patch.fontScale);
      }
      if (patch.language === 'zh' || patch.language === 'en') state.language = patch.language;
      flushMeta();
      return this.getSettings();
    },

    async pairWifiConsole({
      host = '127.0.0.1',
      udpPort = null,
      tcpPort = null,
      pairCode,
      deviceName,
      consoleName = '',
      platform = 'macOS',
    } = {}) {
      if (!vpnClient?.pairWithSixDigitCode) {
        throw new DesktopBindingError('VPN_UNAVAILABLE', '当前环境未启用同 Wi-Fi 6 位码通道桥');
      }
      const safeDeviceName = sanitizeDeviceName(deviceName, state.defaultDeviceName);
      const safePlatform = stripControlChars(platform) || 'macOS';
      let paired;
      try {
        paired = await vpnClient.pairWithSixDigitCode({
          host,
          udpPort,
          tcpPort,
          pairCode,
          name: safeDeviceName,
          platform: safePlatform,
        });
      } catch (err) {
        throw new DesktopBindingError(err?.code || 'PAIR_FAILED', err?.message || '同 Wi-Fi 6 位码配对失败', err?.status || 400);
      }
      const origin = normalizeConsoleOrigin(paired.lanOrigin || paired.vpnRoute || 'http://127.0.0.1', {
        allowPrivateLanHttp: true,
      });
      const id = paired.peerId ? consoleIdForPeer(paired.peerId) : consoleIdForOrigin(origin);
      return saveBoundConsole({
        id,
        origin,
        peerId: paired.peerId || null,
        hostPubKeyFp: paired.hostPubKeyFp || null,
        lanOrigin: paired.lanOrigin || null,
        vpnRoute: paired.vpnRoute || null,
        vpnTicket: paired.vpnTicket || null,
        deviceToken: paired.deviceToken,
        device: paired.device,
        hostConsoleName: paired.consoleName,
        customConsoleName: consoleName,
        safeDeviceName,
        safePlatform,
      });
    },

    async bindLocalConsole({ origin, deviceName, consoleName } = {}) {
      const target = normalizeConsoleOrigin(origin);
      if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(target)) {
        throw new DesktopBindingError('INVALID_ORIGIN', '本机连接只支持 127.0.0.1 回环地址');
      }
      const { response, data } = await fetchJsonWithTimeout(
        fetchImpl,
        new URL('/api/devices/bindings', target).toString(),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-console-request': '1' },
          body: JSON.stringify({ mode: 'local' }),
        },
        timeoutMs,
      );
      if (!response.ok || typeof data?.qrPayload !== 'string') {
        throw new DesktopBindingError('BIND_FAILED', '本机控制台未能创建绑定，请确认服务版本和状态');
      }
      return this.bindConsole({
        bindCode: data.qrPayload,
        fallbackOrigin: target,
        deviceName,
        consoleName,
        localOnly: true,
      });
    },

    async bindConsole({ bindCode, fallbackOrigin = '', deviceName, consoleName, platform = 'macOS', localOnly = false } = {}) {
      const parsed = parseBindCode(bindCode);
      const safeDeviceName = sanitizeDeviceName(deviceName, state.defaultDeviceName);
      const safePlatform = stripControlChars(platform) || 'macOS';

      if (parsed.route && parsed.peerId) {
        if (!vpnClient?.bindWithOfficialCode) {
          throw new DesktopBindingError('VPN_UNAVAILABLE', '官方免域名通道桥尚未初始化');
        }
        let bound;
        try {
          bound = await vpnClient.bindWithOfficialCode({
            bindCode: String(bindCode).trim(),
            name: safeDeviceName,
            platform: safePlatform,
          });
        } catch (err) {
          if (err?.status === 410) throw new DesktopBindingError('BIND_EXPIRED', '绑定码已过期，请在目标控制台网页端重新生成', 410);
          if (err?.status === 409) throw new DesktopBindingError('BIND_USED', '绑定码已使用，请在目标控制台网页端重新生成', 409);
          if (err?.status === 400) throw new DesktopBindingError('BIND_INVALID', '绑定码无效，请在目标控制台网页端重新生成', 400);
          throw new DesktopBindingError('BIND_FAILED', err?.message || '官方通道绑定失败，请稍后重试', err?.status || 502);
        }
        const origin = normalizeConsoleOrigin(bound.lanOrigin || parsed.route, { allowPrivateLanHttp: true });
        const id = consoleIdForPeer(parsed.peerId);
        return saveBoundConsole({
          id,
          origin,
          peerId: parsed.peerId,
          hostPubKeyFp: parsed.fp,
          lanOrigin: bound.lanOrigin || null,
          vpnRoute: parsed.route,
          vpnTicket: bound.vpnTicket || null,
          deviceToken: bound.deviceToken,
          device: bound.device,
          hostConsoleName: bound.consoleName,
          customConsoleName: consoleName,
          safeDeviceName,
          safePlatform,
        });
      }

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

      const peerId = !localOnly && typeof data?.peerId === 'string' && data.peerId.trim() ? data.peerId.trim() : null;
      const id = peerId ? consoleIdForPeer(peerId) : consoleIdForOrigin(origin);
      return saveBoundConsole({
        id,
        origin,
        peerId,
        hostPubKeyFp: localOnly ? null : (data?.hostPubKeyFp || null),
        lanOrigin: localOnly ? null : (data?.lanOrigin || null),
        vpnRoute: localOnly ? null : (data?.vpnRoute || null),
        vpnTicket: localOnly ? null : (data?.vpnTicket || null),
        deviceToken: data.deviceToken,
        device: data.device,
        hostConsoleName: data?.consoleName,
        customConsoleName: consoleName,
        safeDeviceName,
        safePlatform,
      });
    },

    async verifyConsoleSession(consoleId, { probe = false } = {}) {
      const entry = findEntry(consoleId);
      const token = entry ? vault.get(entry.id) : null;
      if (!entry || !token) {
        return { ok: false, status: 401, revoked: true, error: '该控制台尚未绑定或授权已失效' };
      }
      const sessionPath = probe ? '/api/mobile/session?probe=1' : '/api/mobile/session';
      try {
        let response;
        let data = {};
        if (entry.peerId && vpnClient?.fetchForConsole) {
          response = await vpnClient.fetchForConsole(
            { ...entry, vpnTicket: getVpnTicket(entry.id), deviceToken: token },
            sessionPath,
            {
              method: 'GET',
              headers: {
                accept: 'application/json',
                'x-console-request': '1',
                'x-device-token': token,
              },
              signal: AbortSignal.timeout(probe ? Math.min(timeoutMs, 2500) : timeoutMs),
            },
          );
          try { data = await response.json(); } catch { data = {}; }
        } else {
          ({ response, data } = await fetchJsonWithTimeout(
            fetchImpl,
            new URL(sessionPath, entry.origin).toString(),
            {
              method: 'GET',
              headers: {
                accept: 'application/json',
                'x-console-request': '1',
                'x-device-token': token,
              },
            },
            probe ? Math.min(timeoutMs, 2500) : timeoutMs,
          ));
        }
        if (response.status === 401 || (response.status === 403 && data?.code === 'DEVICE_REVOKED')) {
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
          if (entry.peerId && vpnClient?.fetchForConsole) {
            response = await vpnClient.fetchForConsole(
              { ...entry, vpnTicket: getVpnTicket(entry.id), deviceToken: token },
              '/api/mobile/revoke',
              {
                method: 'POST',
                headers: {
                  accept: 'application/json',
                  'content-type': 'application/json',
                  'x-console-request': '1',
                  'x-device-token': token,
                  'x-nomoto-client': 'mac-desktop',
                },
                body: JSON.stringify({}),
                signal: AbortSignal.timeout(timeoutMs),
              },
            );
            try { data = await response.json(); } catch { data = {}; }
          } else {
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
                  'x-nomoto-client': 'mac-desktop',
                },
                body: JSON.stringify({}),
              },
              timeoutMs,
            ));
          }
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
      vault.remove(`${entry.id}:vpn-ticket`);
      vpnClient?.disconnectConsolePeer?.(entry.id, 'UNBOUND');
      return { removed: true, id: entry.id, origin: entry.origin, partition };
    },
  };
}
