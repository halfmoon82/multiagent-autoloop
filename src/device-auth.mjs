// 网页设备授权管理后端：一次性二维码绑定、设备列表、解除授权、重命名与审计。
// 数据落在运行目录（与 config.json/rules.json 同级），不进仓库。
// 令牌只以 sha256 落盘；公开结构与审计都不携带令牌或凭证。
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createSyncState, normalizeSyncState, applySubmission, SyncStateError } from '../mobile/src/features/device-sync/index.mjs';

export const BINDING_TTL_MS = 5 * 60 * 1000;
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

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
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
const PUSH_PLATFORMS = ['hms'];
const PUSH_TOKEN_PATTERN = /^[\x21-\x7e]{8,4096}$/;

// 公开同步状态：normalizeSyncState 返回规范化副本，不暴露任何凭证或原始上游字段。
function publicSyncState(state) {
  return normalizeSyncState(state);
}

export function createDeviceStore({ file = null, now = () => new Date(), ttlMs = BINDING_TTL_MS, random = randomBytes } = {}) {
  let data = { devices: [], bindings: [], audit: [], sync: createSyncState() };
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

  return {
    // 一次性二维码：只返回一次明文令牌，台账里只有哈希；绑定后作废并写审计。
    createBinding(source = 'admin', { origin = null } = {}) {
      let base = null;
      if (origin !== null) {
        try {
          const url = new URL(origin);
          const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
          if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password ||
            (origin !== url.origin && origin !== `${url.origin}/`)) throw new Error();
          base = url.origin;
        } catch { throw new DeviceAuthError(400, '绑定二维码的控制台地址无效', 'INVALID_ORIGIN'); }
      }
      const token = random(32).toString('hex');
      const createdAt = stamp();
      const expiresAt = new Date(Date.parse(createdAt) + ttlMs).toISOString();
      const binding = { id: `bind_${random(8).toString('hex')}`, tokenHash: sha256(token), createdAt, expiresAt, usedAt: null };
      data.bindings.push(binding);
      if (data.bindings.length > MAX_BINDINGS) data.bindings = data.bindings.slice(-MAX_BINDINGS);
      record('qr.create', { bindingId: binding.id }, source);
      flush();
      // 返回 bindingId 供网页在审计里识别这张码是否已被设备端消费；凭证明文只在此刻出现一次。
      return { token, qrPayload: base ? `${base}/mobile/#bind=${token}` : `autoloop://bind?token=${token}`, bindingId: binding.id, createdAt, expiresAt };
    },

    bindDevice({ token, name, platform } = {}, source = 'device') {
      if (typeof token !== 'string' || !token) throw new DeviceAuthError(400, '绑定令牌无效', 'BINDING_INVALID');
      const safeName = requireText(name, '设备名称', 80);
      const safePlatform = requireText(platform, '设备系统', 40);
      const binding = data.bindings.find(item => item && item.tokenHash === sha256(token));
      if (!binding) throw new DeviceAuthError(400, '绑定二维码无效', 'BINDING_INVALID');
      if (binding.usedAt) throw new DeviceAuthError(409, '绑定二维码已使用', 'BINDING_USED');
      if (Date.parse(binding.expiresAt) <= now().getTime()) throw new DeviceAuthError(410, '绑定二维码已过期', 'BINDING_EXPIRED');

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
      data.devices.push(device);
      record('bind', { deviceId: device.id, deviceName: safeName, platform: safePlatform, bindingId: binding.id }, source);
      flush();
      return { device: publicDevice(device), deviceToken };
    },

    listDevices() { return data.devices.map(publicDevice); },
    listAudit() { return data.audit.map(item => ({ ...item })); },

    // 解除授权：网页管理后台（admin）可解除任意设备；设备凭据只能解除自身。
    revokeDevice(deviceId, actor = { type: 'admin' }) {
      const device = findDevice(deviceId);
      authorizeActor('revoke', actor, device, { deviceId: device.id, deviceName: device.name });
      if (device.status === 'revoked') return publicDevice(device);
      device.status = 'revoked';
      device.revokedAt = stamp();
      delete device.push; // 解除授权即失效：推送 token 一并清除，不再接收推送
      record('revoke', { deviceId: device.id, deviceName: device.name, byDevice: actorDeviceId(actor) }, actor.type);
      flush();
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

    // 推送 token 注册（Spec §3：{ token, platform: 'hms' }）：绑定到调用设备自身，token 明文只落盘、不进公开结构与审计。
    // origin 为 App 访问本控制台所用的地址，推送载荷以它作 consoleOrigin，App 据此切到来源控制台。
    setPushToken(token, { token: pushToken, platform, consoleName } = {}, { origin = null } = {}) {
      const device = authorizedByToken(token);
      if (!device) throw new DeviceAuthError(403, '设备未授权或已解除授权', 'FORBIDDEN');
      if (!PUSH_PLATFORMS.includes(platform)) throw new DeviceAuthError(400, '不支持的推送通道', 'INVALID_INPUT');
      if (typeof pushToken !== 'string' || !PUSH_TOKEN_PATTERN.test(pushToken)) throw new DeviceAuthError(400, '推送 token 不合法', 'INVALID_INPUT');
      // 同一 token 只属于一台设备：重装/换绑后旧设备记录不再重复推送。
      for (const other of data.devices) if (other !== device && other?.push?.token === pushToken) delete other.push;
      const name = typeof consoleName === 'string' ? Array.from(consoleName.replace(/[\x00-\x1f\x7f]/g, '').trim()).slice(0, 40).join('') : '';
      device.push = { token: pushToken, platform, origin: typeof origin === 'string' && origin ? origin : null, consoleName: name || null, updatedAt: stamp() };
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
        .map(item => ({ id: item.id, platform: item.push.platform || 'hms', pushToken: item.push.token, origin: item.push.origin || null, consoleName: item.push.consoleName || null, prefs: normalizePrefs(item.prefs) }));
    },

    // 其他设备拉取最新一致状态；被解除授权的凭据无法读取。
    getSyncState(token) {
      const device = authorizedByToken(token);
      if (!device) throw new DeviceAuthError(403, '设备未授权或已解除授权', 'FORBIDDEN');
      return publicSyncState(data.sync);
    },
  };
}
