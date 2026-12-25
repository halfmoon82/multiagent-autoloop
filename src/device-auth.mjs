// 网页设备授权管理后端：一次性二维码绑定、设备列表、解除授权、重命名与审计。
// 数据落在运行目录（与 config.json/rules.json 同级），不进仓库。
// 令牌只以 sha256 落盘；公开结构与审计都不携带令牌或凭证。
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createSyncState, normalizeSyncState, applySubmission, SyncStateError } from '../mobile/src/features/device-sync/index.mjs';

export const BINDING_TTL_MS = 10 * 60 * 1000;
export const MAX_PAIR_CODE_ATTEMPTS = 3;
const MAX_AUDIT = 500;
const MAX_BINDINGS = 200;

export class DeviceAuthError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'DeviceAuthError';
    this.status = status;
    this.code = code;
  }
}

function cleanAuditMetaText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function auditMetaFields(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const out = {};
  const channel = cleanAuditMetaText(meta.channel, 40);
  const remoteAddress = cleanAuditMetaText(meta.remoteAddress, 80);
  const forwardedFor = cleanAuditMetaText(meta.forwardedFor, 120);
  const userAgent = cleanAuditMetaText(meta.userAgent, 120);
  const clientTagRaw = cleanAuditMetaText(meta.clientTag, 32);
  const clientTag = /^[A-Za-z0-9_-]+$/.test(clientTagRaw) ? clientTagRaw : '';
  if (channel) out.channel = channel;
  if (remoteAddress) out.remoteAddress = remoteAddress;
  if (forwardedFor) out.forwardedFor = forwardedFor;
  if (userAgent) out.userAgent = userAgent;
  if (clientTag) out.clientTag = clientTag;
  return out;
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function consoleIdForPeer(peerId) {
  const safe = typeof peerId === 'string' ? peerId.trim() : '';
  if (!safe) throw new DeviceAuthError(400, '控制台 peerId 无效', 'INVALID_INPUT');
  return `con_${sha256(safe).slice(0, 16)}`;
}

function normalizeSafeOriginUrl(raw, { allowWs = false, errorCode = 'INVALID_ORIGIN', errorMessage = '绑定二维码的控制台地址无效' } = {}) {
  try {
    const url = new URL(raw);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const allowedHttps = url.protocol === 'https:' || (allowWs && url.protocol === 'wss:');
    const allowedLocal = local && (url.protocol === 'http:' || (allowWs && url.protocol === 'ws:'));
    if ((!allowedHttps && !allowedLocal) || url.username || url.password || (raw !== url.origin && raw !== `${url.origin}/`)) {
      throw new Error();
    }
    return url.origin;
  } catch {
    throw new DeviceAuthError(400, errorMessage, errorCode);
  }
}

export function parseBindPayload(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new DeviceAuthError(400, '绑定码格式无效', 'BINDING_INVALID');
  }
  const value = raw.trim();
  if (/^[0-9a-f]{64}$/.test(value)) {
    return { kind: 'bare-token', token: value, origin: null, route: null, peerId: null, fp: null };
  }
  if (value.startsWith('autoloop://bind')) {
    let url;
    try { url = new URL(value); } catch { throw new DeviceAuthError(400, '绑定码格式无效', 'BINDING_INVALID'); }
    if (url.username || url.password || url.hash) {
      throw new DeviceAuthError(400, '绑定码格式无效', 'BINDING_INVALID');
    }
    const token = url.searchParams.get('token') || '';
    if (!/^[0-9a-f]{64}$/.test(token)) {
      throw new DeviceAuthError(400, '绑定令牌无效', 'BINDING_INVALID');
    }
    const routeRaw = url.searchParams.get('route');
    const peerId = url.searchParams.get('peer') || null;
    const fp = url.searchParams.get('fp') || null;
    if (routeRaw !== null) {
      const route = normalizeSafeOriginUrl(routeRaw, {
        allowWs: true,
        errorCode: 'BINDING_INVALID',
        errorMessage: '官方通道中转地址无效',
      });
      if (!peerId || !fp) throw new DeviceAuthError(400, '官方通道绑定串缺少主机身份参数', 'BINDING_INVALID');
      return { kind: 'official-vpn', token, origin: null, route, peerId, fp };
    }
    return { kind: 'token-uri', token, origin: null, route: null, peerId: null, fp: null };
  }
  let url;
  try { url = new URL(value); } catch { throw new DeviceAuthError(400, '绑定二维码无效', 'BINDING_INVALID'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const hashMatch = /^#bind=([0-9a-f]{64})$/.exec(url.hash);
  if (
    !hashMatch ||
    url.username ||
    url.password ||
    url.search ||
    url.pathname !== '/mobile/' ||
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
  ) {
    throw new DeviceAuthError(400, '绑定二维码无效', 'BINDING_INVALID');
  }
  return { kind: 'origin-url', token: hashMatch[1], origin: url.origin, route: null, peerId: null, fp: null };
}

function generateSixDigitPairCode(randomFn, activePairSlots) {
  const occupied = new Set([...activePairSlots.values()].map(s => s.pairCode));
  for (let i = 0; i < 32; i++) {
    const buf = randomFn(4);
    let num;
    if (buf.length === 4) {
      const u32 = buf.readUInt32BE(0);
      if (u32 >= 4_294_000_000) continue; // 消除模偏差，严格均匀 CSPRNG
      num = u32 % 1_000_000;
    } else {
      num = createHash('sha256').update(buf).digest().readUInt32BE(0) % 1_000_000;
    }
    const code = String(num).padStart(6, '0');
    if (!occupied.has(code)) return code;
  }
  return String(createHash('sha256').update(randomFn(16)).digest().readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

function publicDevice(device) {
  return {
    id: device.id,
    name: device.name,
    platform: device.platform,
    status: device.status,
    boundAt: device.boundAt,
    lastActiveAt: device.lastActiveAt ?? null,
    revokedAt: device.revokedAt ?? null,
  };
}

// 通知偏好缺省=开启；只认布尔值，脏数据按缺省处理。
// 落盘口径：master=全局总开关，console=本控制台位（Spec §3：按控制台开关由各控制台各自存储本机位）。
export function normalizePrefs(value) {
  const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return { master: src.master !== false, console: src.console !== false };
}
// 对外（Spec §3 冻结）：{ master, consoles: { <本控制台 origin>: boolean } }，consoles 恒只含本控制台自身。
function publicPrefs(prefs, origin) {
  return { master: prefs.master, consoles: { [origin]: prefs.console } };
}
export const PUSH_PLATFORMS = Object.freeze(['hms', 'harmony']);
const PUSH_TOKEN_PATTERN = /^[\x21-\x7e]{8,4096}$/;

// 公开同步状态：normalizeSyncState 返回规范化副本，不暴露任何凭证或原始上游字段。
function publicSyncState(state) {
  return normalizeSyncState(state);
}

export function createDeviceStore({ file = null, now = () => new Date(), ttlMs = BINDING_TTL_MS, random = randomBytes } = {}) {
  let data = { devices: [], bindings: [], audit: [], sync: createSyncState() };
  // 6 位对位码仅驻留进程内存配对槽，绝不落盘或进公开审计。
  const pairSlots = new Map();
  const invalidationListeners = new Set();
  const revokeListeners = new Set();
  const deniedAuditBuckets = new Map();

  function emitBindingInvalidated(bindingId, reason) {
    for (const fn of invalidationListeners) {
      try { fn(bindingId, reason); } catch { /* 监听器异常不阻断主状态事务 */ }
    }
  }
  function emitRevoke(payload) {
    for (const fn of revokeListeners) {
      try { Promise.resolve(fn(payload)).catch(() => {}); } catch { /* ignore */ }
    }
  }
  const load = () => {
    if (!file || !existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      data = {
        devices: Array.isArray(parsed?.devices) ? parsed.devices : [],
        bindings: Array.isArray(parsed?.bindings) ? parsed.bindings : [],
        audit: Array.isArray(parsed?.audit) ? parsed.audit : [],
        sync: normalizeSyncState(parsed?.sync),
      };
    } catch { /* 台账损坏按空表处理，不阻断授权通道 */ }
  };
  const flush = () => {
    if (!file) return;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  };
  const stamp = () => now().toISOString();

  function record(action, fields, source, result = 'ok') {
    data.audit.push({ id: random(16).toString('hex'), at: stamp(), action, source, result, ...fields });
    if (data.audit.length > MAX_AUDIT) data.audit = data.audit.slice(-MAX_AUDIT);
  }
  // 未授权请求也要留痕，但同一来源每分钟最多一条，避免攻击流量挤掉正常审计。
  function recordDeniedDeviceEvent(token, action, fields = {}, source = 'mobile') {
    if (typeof action !== 'string' || !/^[a-z][a-z.]{1,40}$/.test(action)) return false;
    const sourceText = String(source || 'unknown').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) || 'unknown';
    const bucket = Math.floor(now().getTime() / 60000);
    const key = `${sourceText}:${bucket}`;
    if (deniedAuditBuckets.has(key)) return false;
    deniedAuditBuckets.set(key, true);
    for (const oldKey of deniedAuditBuckets.keys()) {
      const oldBucket = Number(oldKey.slice(oldKey.lastIndexOf(':') + 1));
      if (Number.isFinite(oldBucket) && oldBucket < bucket - 1) deniedAuditBuckets.delete(oldKey);
    }
    const safe = {};
    for (const [field, value] of Object.entries(fields || {})) {
      if (['string', 'number', 'boolean'].includes(typeof value)) safe[field] = typeof value === 'string' ? value.slice(0, 200) : value;
    }
    const tokenText = typeof token === 'string' ? token : '';
    record(action, { ...safe, tokenHashPrefix: tokenText ? sha256(tokenText).slice(0, 12) : '缺失' }, sourceText, 'denied');
    flush();
    return true;
  }
  function checkActor(actor, device) {
    if (actor?.type === 'admin') return;
    if (actor?.type === 'device') {
      if (actor.deviceId && actor.deviceId === device.id) return;
      if (actor.token && typeof actor.token === 'string' && sha256(actor.token) === device.tokenHash) return;
    }
    throw new DeviceAuthError(403, '无权操作该设备', 'FORBIDDEN');
  }
  // 来源设备 id：设备凭据（deviceId 或令牌）才有；管理后台操作没有来源设备。
  function actorDeviceId(actor) {
    if (actor?.type !== 'device') return undefined;
    if (actor.deviceId) return actor.deviceId;
    return typeof actor.token === 'string' && actor.token ? authorizedByToken(actor.token)?.id : undefined;
  }
  // 越权尝试也要留痕（result=denied），再原样抛出，不吞为成功。
  function authorizeActor(action, actor, device, fields) {
    try { checkActor(actor, device); } catch (error) {
      record(action, { ...fields, byDevice: actorDeviceId(actor) }, actor?.type || 'unknown', 'denied');
      flush();
      throw error;
    }
  }
  function findDevice(deviceId) {
    const device = data.devices.find(item => item && item.id === deviceId);
    if (!device) throw new DeviceAuthError(404, '设备不存在', 'DEVICE_NOT_FOUND');
    return device;
  }
  function requireText(value, label, max) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new DeviceAuthError(400, `${label}不合法`, 'INVALID_INPUT');
    return value.trim();
  }
  // 已授权设备判定：解除授权后 status 变为 revoked，同一凭据立即失效。
  function authorizedByToken(token) {
    if (typeof token !== 'string' || !token) return null;
    const hash = sha256(token);
    return data.devices.find(item => item && item.status === 'authorized' && item.tokenHash === hash) || null;
  }

  load();

  function issueDeviceForBinding(binding, { safeName, safePlatform, source, consumedVia }) {
    const deviceToken = random(32).toString('hex');
    const device = {
      id: `dev_${random(8).toString('hex')}`,
      name: safeName,
      platform: safePlatform,
      tokenHash: sha256(deviceToken),
      status: 'authorized',
      boundAt: stamp(),
      lastActiveAt: null,
      revokedAt: null,
    };
    binding.usedAt = device.boundAt;
    binding.consumedVia = consumedVia;
    pairSlots.delete(binding.id);
    data.devices.push(device);
    record('bind', { deviceId: device.id, deviceName: safeName, platform: safePlatform, bindingId: binding.id }, source);
    flush();
    emitBindingInvalidated(binding.id, 'consumed');
    return { device: publicDevice(device), deviceToken, bindingId: binding.id };
  }

  function recordPairFailure(bindingId, source = 'wifi-pair') {
    const binding = data.bindings.find(item => item && item.id === bindingId);
    if (!binding) throw new DeviceAuthError(400, '配对会话不存在', 'BINDING_INVALID');
    if (binding.usedAt) throw new DeviceAuthError(409, '绑定凭证已使用', 'BINDING_ALREADY_USED');
    if (binding.destroyedAt) throw new DeviceAuthError(410, '绑定凭证已作废，请重新生成', 'BINDING_DESTROYED');
    if (Date.parse(binding.expiresAt) <= now().getTime()) {
      pairSlots.delete(binding.id);
      throw new DeviceAuthError(410, '绑定凭证已过期', 'BINDING_EXPIRED');
    }
    const slot = pairSlots.get(binding.id);
    if (!slot) throw new DeviceAuthError(410, '配对窗口已关闭或过期', 'BINDING_EXPIRED');

    slot.attempts += 1;
    if (slot.attempts >= MAX_PAIR_CODE_ATTEMPTS) {
      pairSlots.delete(binding.id);
      binding.destroyedAt = stamp();
      binding.destroyReason = 'pair_max_attempts';
      record('pair.denied', { bindingId: binding.id, attempts: slot.attempts }, source, 'denied');
      flush();
      emitBindingInvalidated(binding.id, 'pair_max_attempts');
      throw new DeviceAuthError(403, '6 位对位码连续输错满 3 次，本次绑定已作废，请重新生成', 'BINDING_DESTROYED');
    }
    throw new DeviceAuthError(401, '6 位对位码不正确', 'PAIR_CODE_INVALID');
  }

  function requireLivePairBinding(bindingId) {
    const binding = bindingId ? data.bindings.find(item => item && item.id === bindingId) || null : null;
    if (!binding) throw new DeviceAuthError(400, '配对窗口未开启或绑定凭证无效', 'BINDING_INVALID');
    if (binding.usedAt) throw new DeviceAuthError(409, '绑定凭证已使用', 'BINDING_ALREADY_USED');
    if (binding.destroyedAt) throw new DeviceAuthError(410, '绑定凭证已作废，请重新生成', 'BINDING_DESTROYED');
    if (Date.parse(binding.expiresAt) <= now().getTime()) {
      pairSlots.delete(binding.id);
      throw new DeviceAuthError(410, '绑定凭证已过期', 'BINDING_EXPIRED');
    }
    if (!pairSlots.has(binding.id)) throw new DeviceAuthError(410, '6 位对位码已失效，请重新生成', 'BINDING_EXPIRED');
    return binding;
  }

  // 仅供 wifi-pair 在 AES-GCM 信封解密成功（即已证明对端持有正确 6 位码）后内部调用，不接受任何明文对位码。
  function consumeLanPairBinding(bindingId, { name, platform } = {}, source = 'wifi-pair') {
    const safeName = requireText(name, '设备名称', 80);
    const safePlatform = requireText(platform, '设备系统', 40);
    const binding = requireLivePairBinding(bindingId);
    return issueDeviceForBinding(binding, { safeName, safePlatform, source, consumedVia: 'pair' });
  }

  function consumeBinding(input = {}, source = 'device') {
    const { bindingId = null, token = null, qrPayload = null, backupCode = null, bindCode = null, pairCode = null, name, platform } = input || {};
    const safeName = requireText(name, '设备名称', 80);
    const safePlatform = requireText(platform, '设备系统', 40);

    // 6 位码只在局域网 X25519/AES-GCM 信封里验证；公网与通用入口一律拒收且不计错码，防止绕过配对窗口暴力作废他人二维码。
    if (pairCode !== null && pairCode !== undefined) {
      throw new DeviceAuthError(400, '6 位对位码仅限同 Wi-Fi 配对使用', 'PAIR_CODE_LAN_ONLY');
    }

    const raw = qrPayload ?? backupCode ?? bindCode ?? token;
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new DeviceAuthError(400, '绑定令牌无效', 'BINDING_INVALID');
    }
    const parsed = parseBindPayload(raw);
    const binding = data.bindings.find(item => item && item.tokenHash === sha256(parsed.token));
    if (!binding) throw new DeviceAuthError(400, '绑定凭证无效', 'BINDING_INVALID');
    if (binding.usedAt) throw new DeviceAuthError(409, '绑定凭证已使用', 'BINDING_ALREADY_USED');
    if (binding.destroyedAt) throw new DeviceAuthError(410, '绑定凭证已作废，请重新生成', 'BINDING_DESTROYED');
    if (Date.parse(binding.expiresAt) <= now().getTime()) {
      pairSlots.delete(binding.id);
      throw new DeviceAuthError(410, '绑定凭证已过期', 'BINDING_EXPIRED');
    }
    const consumedVia = qrPayload ? 'qr' : (backupCode || bindCode ? 'backup' : 'token');
    return issueDeviceForBinding(binding, { safeName, safePlatform, source, consumedVia });
  }

  return {
    // 三合一单次原子消费绑定：10 分钟有效，同时派生二维码载荷、完整备用绑定串与仅驻内存的 6 位 CSPRNG 对位码。
    createBinding(source = 'admin', options = {}) {
      const {
        origin = null,
        vpn = null,
        route = null,
        relayOrigin = null,
        peerId = null,
        fp = null,
        pubFp = null,
        hostPubKeyFp = null,
      } = options || {};
      let base = null;
      if (origin !== null) {
        base = normalizeSafeOriginUrl(origin, {
          allowWs: false,
          errorCode: 'INVALID_ORIGIN',
          errorMessage: '绑定二维码的控制台地址无效',
        });
      }
      const rawRoute = vpn?.route ?? vpn?.relayOrigin ?? route ?? relayOrigin ?? null;
      const resolvedPeerId = vpn?.peerId ?? peerId ?? null;
      const resolvedFp = vpn?.fp ?? vpn?.pubFp ?? vpn?.hostPubKeyFp ?? fp ?? pubFp ?? hostPubKeyFp ?? null;
      let normalizedRoute = null;
      if (rawRoute !== null) {
        normalizedRoute = normalizeSafeOriginUrl(rawRoute, {
          allowWs: true,
          errorCode: 'INVALID_ROUTE',
          errorMessage: '官方通道中转地址无效',
        });
        if (!resolvedPeerId || !resolvedFp) {
          throw new DeviceAuthError(400, '官方通道绑定缺少主机身份参数', 'INVALID_INPUT');
        }
      }

      const token = random(32).toString('hex');
      const pairCode = generateSixDigitPairCode(random, pairSlots);
      const createdAt = stamp();
      const expiresAt = new Date(Date.parse(createdAt) + ttlMs).toISOString();
      const binding = {
        id: `bind_${random(8).toString('hex')}`,
        tokenHash: sha256(token),
        createdAt,
        expiresAt,
        usedAt: null,
        destroyedAt: null,
      };
      data.bindings.push(binding);
      if (data.bindings.length > MAX_BINDINGS) {
        const evicted = data.bindings.splice(0, data.bindings.length - MAX_BINDINGS);
        for (const item of evicted) if (item?.id) pairSlots.delete(item.id);
      }
      pairSlots.set(binding.id, {
        bindingId: binding.id,
        pairCode,
        expiresAt,
        attempts: 0,
      });
      record('qr.create', { bindingId: binding.id }, source);
      flush();

      const payload = normalizedRoute
        ? `autoloop://bind?route=${encodeURIComponent(normalizedRoute)}&peer=${encodeURIComponent(String(resolvedPeerId))}&fp=${encodeURIComponent(String(resolvedFp))}&token=${token}`
        : (base ? `${base}/mobile/#bind=${token}` : `autoloop://bind?token=${token}`);

      // 返回 bindingId 供网页在审计里识别这张码是否已被设备端消费；凭证明文与 6 位码只在此刻返回一次。
      return {
        token,
        qrPayload: payload,
        backupCode: payload,
        pairCode,
        bindingId: binding.id,
        createdAt,
        expiresAt,
      };
    },

    consumeBinding,
    consumeLanPairBinding,
    assertPairBindingLive: bindingId => { requireLivePairBinding(bindingId); },
    recordPairFailure,

    getActivePairSlot(bindingId = null) {
      let slot = null;
      if (bindingId) {
        slot = pairSlots.get(bindingId) || null;
      } else {
        for (const item of pairSlots.values()) slot = item;
      }
      if (!slot) return null;
      const binding = data.bindings.find(item => item && item.id === slot.bindingId);
      if (!binding || binding.usedAt || binding.destroyedAt || Date.parse(binding.expiresAt) <= now().getTime()) {
        pairSlots.delete(slot.bindingId);
        return null;
      }
      return { ...slot };
    },

    onBindingInvalidated(listener) {
      invalidationListeners.add(listener);
      return () => invalidationListeners.delete(listener);
    },

    onRevoke(listener) {
      revokeListeners.add(listener);
      return () => revokeListeners.delete(listener);
    },

    bindDevice(input = {}, source = 'device') {
      if (input && (input.qrPayload || input.backupCode || input.bindCode || input.pairCode !== undefined || input.bindingId)) {
        const { device, deviceToken } = consumeBinding(input, source);
        return { device, deviceToken };
      }
      const { token, name, platform } = input || {};
      if (typeof token !== 'string' || !token) throw new DeviceAuthError(400, '绑定令牌无效', 'BINDING_INVALID');
      const safeName = requireText(name, '设备名称', 80);
      const safePlatform = requireText(platform, '设备系统', 40);
      let resolvedToken = token;
      let consumedVia = 'legacy-token';
      if (token.includes('://')) {
        const parsed = parseBindPayload(token);
        resolvedToken = parsed.token;
        consumedVia = parsed.kind === 'official-vpn' ? 'backup' : 'uri';
      }
      const binding = data.bindings.find(item => item && item.tokenHash === sha256(resolvedToken));
      if (!binding) throw new DeviceAuthError(400, '绑定二维码无效', 'BINDING_INVALID');
      if (binding.destroyedAt) throw new DeviceAuthError(410, '绑定二维码已作废，请重新生成', 'BINDING_DESTROYED');
      if (binding.usedAt) {
        const code = (consumedVia !== 'legacy-token' || (binding.consumedVia && binding.consumedVia !== 'legacy-token'))
          ? 'BINDING_ALREADY_USED'
          : 'BINDING_USED';
        throw new DeviceAuthError(409, '绑定二维码已使用', code);
      }
      if (Date.parse(binding.expiresAt) <= now().getTime()) {
        pairSlots.delete(binding.id);
        throw new DeviceAuthError(410, '绑定二维码已过期', 'BINDING_EXPIRED');
      }
      const { device, deviceToken } = issueDeviceForBinding(binding, {
        safeName,
        safePlatform,
        source,
        consumedVia,
      });
      return { device, deviceToken };
    },

    listDevices() { return data.devices.map(publicDevice); },
    listAudit() { return data.audit.map(item => ({ ...item })); },

    // 解除授权：网页管理后台（admin）可解除任意设备；设备凭据只能解除自身。
    revokeDevice(deviceId, actor = { type: 'admin' }) {
      const device = findDevice(deviceId);
      authorizeActor('revoke', actor, device, { deviceId: device.id, deviceName: device.name });
      if (device.status === 'revoked') {
        emitRevoke({ deviceId: device.id, tokenHash: device.tokenHash, revokedAt: device.revokedAt });
        return publicDevice(device);
      }
      device.status = 'revoked';
      device.revokedAt = stamp();
      delete device.push; // 解除授权即失效：推送 token 一并清除，不再接收推送
      record('revoke', { deviceId: device.id, deviceName: device.name, platform: device.platform, byDevice: actorDeviceId(actor), ...auditMetaFields(actor?.meta) }, actor.type);
      flush();
      emitRevoke({ deviceId: device.id, tokenHash: device.tokenHash, revokedAt: device.revokedAt });
      return publicDevice(device);
    },

    renameDevice(deviceId, name, actor = { type: 'admin' }) {
      const device = findDevice(deviceId);
      authorizeActor('rename', actor, device, { deviceId: device.id, deviceName: device.name });
      const safeName = requireText(name, '设备名称', 80);
      device.name = safeName;
      record('rename', { deviceId: device.id, deviceName: safeName, byDevice: actorDeviceId(actor) }, actor.type);
      flush();
      return publicDevice(device);
    },

    // 访问与通知的统一判定入口：解除授权后同一凭据立即失效。
    isAuthorizedToken(token) {
      return Boolean(authorizedByToken(token));
    },

    recordDeniedDeviceEvent,

    touch(token, { recordActivity = true } = {}) {
      const device = authorizedByToken(token);
      if (!device) return null;
      if (recordActivity) {
        device.lastActiveAt = stamp();
        flush();
      }
      return publicDevice(device);
    },

    // 多设备同步：任意已授权设备提交结论即推进共享状态并写审计；解除授权后同一凭据立即失效。
    submitDecision(token, submission) {
      const device = authorizedByToken(token);
      if (!device) throw new DeviceAuthError(403, '设备未授权或已解除授权', 'FORBIDDEN');
      let next;
      try {
        next = applySubmission(data.sync, { ...submission, deviceId: device.id }, stamp());
      } catch (error) {
        if (error instanceof SyncStateError) throw new DeviceAuthError(error.status, error.message, error.code);
        throw error;
      }
      // 重复提交（版本未推进）不双写、不重复审计。
      if (next.revision === data.sync.revision) return publicSyncState(data.sync);
      // 审计或落盘失败时回滚内存并抛出，不把未留痕的提交当成功。
      const prevSync = data.sync; const prevAudit = data.audit;
      try {
        data.sync = next;
        record('sync.submit', { cardId: String(submission?.cardId ?? submission?.key ?? ''), byDevice: device.id, revision: next.revision }, 'device');
        flush();
      } catch (error) {
        data.sync = prevSync; data.audit = prevAudit;
        throw error;
      }
      return publicSyncState(next);
    },

    // 移动端关键操作（卡片回答/授权、规则操作等）留痕：来源设备、时间、结果。写失败向上抛出，不吞。
    recordDeviceEvent(token, action, fields = {}, result = 'ok') {
      const device = authorizedByToken(token);
      if (!device) throw new DeviceAuthError(403, '设备未授权或已解除授权', 'FORBIDDEN');
      if (typeof action !== 'string' || !/^[a-z][a-z.]{1,40}$/.test(action)) throw new DeviceAuthError(400, '审计动作不合法', 'INVALID_INPUT');
      const safe = {};
      for (const [key, value] of Object.entries(fields)) if (['string', 'number', 'boolean'].includes(typeof value)) safe[key] = typeof value === 'string' ? value.slice(0, 200) : value;
      const prevAudit = data.audit;
      try {
        record(action, { ...safe, byDevice: device.id }, 'device', result);
        flush();
      } catch (error) { data.audit = prevAudit; throw error; }
    },

    // 推送 token 注册（Spec §3：{ token, platform: 'hms' | 'harmony' }）：绑定到调用设备自身，token 明文只落盘、不进公开结构与审计。
    // origin 为客户端访问本控制台所用的地址，推送载荷以它作 consoleOrigin，客户端据此切到来源控制台。
    setPushToken(token, { token: pushToken, platform, consoleName, consoleId } = {}, { origin = null } = {}) {
      const device = authorizedByToken(token);
      if (!device) throw new DeviceAuthError(403, '设备未授权或已解除授权', 'FORBIDDEN');
      if (!PUSH_PLATFORMS.includes(platform)) throw new DeviceAuthError(400, '不支持的推送通道', 'INVALID_INPUT');
      if (typeof pushToken !== 'string' || !PUSH_TOKEN_PATTERN.test(pushToken)) throw new DeviceAuthError(400, '推送 token 不合法', 'INVALID_INPUT');
      // 同一 token 只属于一台设备：重装/换绑后旧设备记录不再重复推送。
      for (const other of data.devices) if (other !== device && other?.push?.token === pushToken) delete other.push;
      const name = typeof consoleName === 'string' ? Array.from(consoleName.replace(/[\x00-\x1f\x7f]/g, '').trim()).slice(0, 40).join('') : '';
      const safeConsoleId = typeof consoleId === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(consoleId.trim()) ? consoleId.trim() : null;
      device.push = {
        token: pushToken,
        platform,
        origin: typeof origin === 'string' && origin ? origin : null,
        consoleName: name || null,
        ...(safeConsoleId ? { consoleId: safeConsoleId } : {}),
        updatedAt: stamp(),
      };
      record('push.register', { deviceId: device.id, platform }, 'device');
      flush();
      return publicDevice(device);
    },

    clearPushToken(token) {
      const device = authorizedByToken(token);
      if (!device) throw new DeviceAuthError(403, '设备未授权或已解除授权', 'FORBIDDEN');
      if (device.push) {
        delete device.push;
        record('push.unregister', { deviceId: device.id }, 'device');
        flush();
      }
      return publicDevice(device);
    },

    getNotificationPrefs(token, { origin } = {}) {
      const device = authorizedByToken(token);
      if (!device) throw new DeviceAuthError(403, '设备未授权或已解除授权', 'FORBIDDEN');
      return publicPrefs(normalizePrefs(device.prefs), origin);
    },

    // 局部更新：master 与 consoles[本控制台] 各自可选；consoles 里其他控制台的位不归本机存，忽略。
    setNotificationPrefs(token, patch = {}, { origin } = {}) {
      const device = authorizedByToken(token);
      if (!device) throw new DeviceAuthError(403, '设备未授权或已解除授权', 'FORBIDDEN');
      const body = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
      if (body.master !== undefined && typeof body.master !== 'boolean') throw new DeviceAuthError(400, '通知偏好 master 必须是布尔值', 'INVALID_INPUT');
      if (body.consoles !== undefined && (!body.consoles || typeof body.consoles !== 'object' || Array.isArray(body.consoles))) throw new DeviceAuthError(400, '通知偏好 consoles 必须是对象', 'INVALID_INPUT');
      const own = body.consoles ? body.consoles[origin] : undefined;
      if (own !== undefined && typeof own !== 'boolean') throw new DeviceAuthError(400, '通知偏好 consoles 的取值必须是布尔值', 'INVALID_INPUT');
      const prev = normalizePrefs(device.prefs);
      const next = normalizePrefs({ master: body.master ?? prev.master, console: own ?? prev.console });
      device.prefs = next;
      record('push.prefs', { deviceId: device.id, master: next.master, console: next.console }, 'device');
      flush();
      return publicPrefs(next, origin);
    },

    // 推送分发用：仅已授权且登记了 token 的设备，附偏好与来源地址；不含设备访问凭据哈希。
    listPushTargets() {
      return data.devices
        .filter(item => item && item.status === 'authorized' && item.push?.token)
        .map(item => ({
          id: item.id,
          platform: item.push.platform || 'hms',
          pushToken: item.push.token,
          origin: item.push.origin || null,
          consoleName: item.push.consoleName || null,
          ...(item.push.consoleId ? { consoleId: item.push.consoleId } : {}),
          prefs: normalizePrefs(item.prefs),
        }));
    },

    // 其他设备拉取最新一致状态；被解除授权的凭据无法读取。
    getSyncState(token) {
      const device = authorizedByToken(token);
      if (!device) throw new DeviceAuthError(403, '设备未授权或已解除授权', 'FORBIDDEN');
      return publicSyncState(data.sync);
    },
  };
}
