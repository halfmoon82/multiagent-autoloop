// 华为 Push Kit 推送分发器：复用 CardNotifier 产出的通知描述（四类事件：待办/节点完成/整链完成/会话回复），
// 按设备 × 偏好过滤后调 Push Kit REST API。
// - 通知内容只取描述里已白名单+凭据清洗过的字段（mobile/src/features/notifications），这里再清洗一次；
// - 去重键沿用描述的 key（含 revision），每台设备同一 key 只推一次；
// - 单设备失败静默隔离（脱敏日志），不影响其他设备与主流程；
// - OAuth client token 缓存，到期前提前刷新，被拒（过期）时刷新后重试一次；
// - 凭据（clientId/secret）、推送 token、access token 不进日志。
import { createHash, createSign } from 'node:crypto';
import { clean, cleanMultiline, sessionKindBadge, splitGraphemes, toWellFormedText, truncateGraphemes } from '../mobile/src/features/notifications/index.mjs';

// 点击拉起的 App：与 mobile/app/capacitor.config.json 的 appId、MainActivity 包名一致（测试锁定）。
export const APP_PACKAGE = 'cool.autoloop.console';
// 华为 Push Kit 消息体硬上限 4096B；预留 96B 安全裕量，按实际序列化 JSON UTF-8 字节预算动态截断。
const SAFE_HUAWEI_MESSAGE_BYTES = 4000;
const REFRESH_MARGIN_MS = 60 * 1000;
const MAX_PUSHED_KEYS = 2000;
const SUCCESS_CODE = '80000000';
// Push Kit：access token 无效/过期。
const TOKEN_EXPIRED_CODES = new Set(['80200001', '80200003']);

// design:notify-tag-has-session：通知 tag = <kind>:<来源控制台摘要><会话或卡片 id 摘要>，App 打开会话/处理决策后按 tag 撤销。
// 华为 Push Kit 文档（https-send-api，2025-08-30 版）对 AndroidNotification.tag 只说明「同一应用下同 tag 的消息相互覆盖，
// 只展示最新一条」，未给出长度上限；这里沿用原 40 字符上限（类型最长 18 + ':' + 4 + 16 位 hex = 39），并只受 4096B 消息体约束。
// 来源摘要 = SHA-256(规范化 origin) 前 2 字节 hex：一部手机绑多台控制台时，App 只清理当前控制台的通知（复审 P2）；
// 缺来源（旧设备记录无 origin）时省略，App 的批量清理不会匹配这类 tag。
// id 摘要 = SHA-256(UTF-8 id) 前 8 字节小写 hex，与原生 AutoLoopPushService.notifyTag 同算法（测试锁定）。
// 同 tag 覆盖的副作用：同一会话（或卡片）只留最新一条通知，新回复照常产生新通知（去重键含回复序号）。
const TAG_ID_FIELD = { todo: 'cardId', 'session-reply': 'sessionId', 'permission-request': 'sessionId' };
const TAG_MAX = 40;
const sha256Hex = value => createHash('sha256').update(value, 'utf8').digest('hex');
export function sourceDigest(origin) {
  try { return origin ? sha256Hex(new URL(String(origin)).origin).slice(0, 4) : ''; } catch { return ''; }
}
export function notifyTag(descriptor, origin = '') {
  const kind = String(descriptor?.kind || 'autoloop').slice(0, TAG_MAX);
  const field = TAG_ID_FIELD[kind];
  const raw = field ? descriptor?.click?.[field] : undefined;
  const id = raw === undefined || raw === null ? '' : String(raw);
  if (!id) return kind;
  const suffix = sourceDigest(origin) + sha256Hex(id).slice(0, 16);
  return `${kind.slice(0, TAG_MAX - 1 - suffix.length)}:${suffix}`;
}

class PushError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

// 日志只输出结构化错误码（oauth-401 / 80300007 / http-500），绝不带原始 message：它可能含 token 或凭据。
function safeReason(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return /^[A-Za-z0-9_\-]{1,24}$/.test(code) ? code : 'error';
}

function safePushEndpoint(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    const u = new URL(raw.trim());
    if (u.protocol === 'https:' || ['127.0.0.1', 'localhost'].includes(u.hostname)) {
      return raw.trim().replace(/\/$/, '');
    }
  } catch { /* 非法地址回退默认 */ }
  return fallback;
}

// HarmonyOS NEXT 独立应用推送凭据归一：支持 OAuth clientId/clientSecret 或服务账号私钥（与安卓 huawei 隔离）。
export function resolveHuaweiHarmony(value) {
  if (!value || typeof value !== 'object') return null;
  const clientId = typeof (value.clientId ?? value.oauthClientId) === 'string' ? String(value.clientId ?? value.oauthClientId).trim() : '';
  const clientSecret = typeof (value.clientSecret ?? value.oauthClientSecret) === 'string' ? String(value.clientSecret ?? value.oauthClientSecret).trim() : '';
  const subAccount = typeof (value.subAccount ?? value.sub_account ?? value.iss) === 'string' ? String(value.subAccount ?? value.sub_account ?? value.iss).trim() : '';
  const keyId = typeof (value.keyId ?? value.key_id ?? value.kid) === 'string' ? String(value.keyId ?? value.key_id ?? value.kid).trim() : '';
  const privateKey = typeof (value.privateKey ?? value.private_key) === 'string' ? String(value.privateKey ?? value.private_key).trim() : '';
  const appId = typeof value.appId === 'string' && value.appId.trim() ? value.appId.trim() : clientId;
  const projectId = typeof value.projectId === 'string' && value.projectId.trim() ? value.projectId.trim() : appId;
  const hasOauth = Boolean(clientId && clientSecret);
  const hasServiceAccount = Boolean(subAccount && privateKey);
  if (!projectId || (!hasOauth && !hasServiceAccount)) return null;
  const rawClass = value.selfClassification ?? value.harmonySelfClassification;
  const selfClassification = rawClass === 'approved' || value.selfClassificationApproved === true ? 'approved' : 'pending';
  return {
    projectId,
    appId: appId || projectId,
    clientId,
    clientSecret,
    subAccount,
    keyId,
    privateKey,
    selfClassification,
    tokenUrl: safePushEndpoint(value.tokenUrl, 'https://oauth-login.cloud.huawei.com/oauth2/v3/token'),
    apiBase: safePushEndpoint(value.apiBase, 'https://push-api.cloud.huawei.com'),
  };
}

function signServiceAccountJwt(cfg, nowMs) {
  const iat = Math.floor(nowMs / 1000);
  const header = { alg: 'RS256', typ: 'JWT', ...(cfg.keyId ? { kid: cfg.keyId } : {}) };
  const payload = { iss: cfg.subAccount, iat, exp: iat + 3600, aud: cfg.tokenUrl };
  const encode = obj => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const unsigned = `${encode(header)}.${encode(payload)}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  return `${unsigned}.${signer.sign(cfg.privateKey, 'base64url')}`;
}

export function createPushDispatcher({
  huawei,
  huaweiHarmony = null,
  consoleName = null,
  consoleId = null,
  publicHost = null,
  listTargets,
  fetchImpl = globalThis.fetch,
  log = () => {},
  now = Date.now,
  timeoutMs = 8000,
} = {}) {
  const canDispatch = typeof listTargets === 'function' && typeof fetchImpl === 'function';
  const hmsEnabled = Boolean(huawei?.clientId && huawei?.clientSecret && canDispatch);
  const harmonyCfg = resolveHuaweiHarmony(huaweiHarmony);
  const harmonyEnabled = Boolean(harmonyCfg && canDispatch);
  const enabled = hmsEnabled || harmonyEnabled;
  const harmonySelfClassification = harmonyEnabled ? harmonyCfg.selfClassification : 'unconfigured';
  let cached = null; // 安卓 HMS OAuth: { value, expiresAt }
  let inflight = null;
  let harmonyCached = null; // 鸿蒙 Push v3 独立 OAuth/JWT: { value, expiresAt }
  let harmonyInflight = null;
  const pushed = new Map(); // `${deviceId}|${key}` → true
  const safeLog = message => { try { log(message); } catch { /* 日志失败不影响分发 */ } };

  async function request(url, init) {
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
    const response = await fetchImpl(url, { ...init, signal });
    let body = null;
    try { body = await response.json(); } catch { /* 非 JSON 视为空 */ }
    return { status: response.status, body };
  }

  async function fetchAccessToken() {
    const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: huawei.clientId, client_secret: huawei.clientSecret });
    const { status, body } = await request(huawei.tokenUrl, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(),
    });
    if (status !== 200 || typeof body?.access_token !== 'string' || !body.access_token) throw new PushError('oauth failed', `oauth-${status}`);
    const ttl = Number(body.expires_in);
    const lifetime = Number.isFinite(ttl) && ttl > 0 ? ttl * 1000 : 3600 * 1000;
    cached = { value: body.access_token, expiresAt: now() + lifetime };
    return cached.value;
  }

  // 并发调用共用一次刷新；未到期（含提前量）直接复用缓存。
  async function accessToken(force = false) {
    if (!force && cached && cached.expiresAt - REFRESH_MARGIN_MS > now()) return cached.value;
    if (!inflight) inflight = fetchAccessToken().finally(() => { inflight = null; });
    return inflight;
  }

  async function fetchHarmonyAccessToken() {
    if (harmonyCfg.privateKey && harmonyCfg.subAccount) {
      const nowMs = now();
      const jwt = signServiceAccountJwt(harmonyCfg, nowMs);
      harmonyCached = { value: jwt, expiresAt: nowMs + 3600 * 1000 };
      return harmonyCached.value;
    }
    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: harmonyCfg.clientId,
      client_secret: harmonyCfg.clientSecret,
    });
    const { status, body } = await request(harmonyCfg.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    if (status !== 200 || typeof body?.access_token !== 'string' || !body.access_token) {
      throw new PushError('harmony oauth failed', `oauth-${status}`);
    }
    const ttl = Number(body.expires_in);
    const lifetime = Number.isFinite(ttl) && ttl > 0 ? ttl * 1000 : 3600 * 1000;
    harmonyCached = { value: body.access_token, expiresAt: now() + lifetime };
    return harmonyCached.value;
  }

  async function harmonyAccessToken(force = false) {
    if (!force && harmonyCached && harmonyCached.expiresAt - REFRESH_MARGIN_MS > now()) return harmonyCached.value;
    if (!harmonyInflight) harmonyInflight = fetchHarmonyAccessToken().finally(() => { harmonyInflight = null; });
    return harmonyInflight;
  }

  // 主机配置的正式名称优先于旧版设备缓存。
  function sourceName(origin, deviceName) {
    const configured = fitUtf8Bytes(clean(consoleName || deviceName || publicHost), 120);
    if (configured) return configured;
    try {
      const url = new URL(origin);
      if (url.hostname === 'localhost' || url.hostname.endsWith('.local') || /^[\d.]+$/.test(url.hostname) || url.hostname.includes(':')) return '';
      return fitUtf8Bytes(url.host, 120);
    } catch { return ''; }
  }

  // 桌面角标（#450）：todo 与 permission-request 计入角标（口径=开放待办+未决权限会话）。
  // 描述符带 badgeCount（CardNotifier 按当时开放数盖章）时用 set_num 精确设置，杀 App 场景角标也准确；
  // 缺数时回退 add_num:1 保持单调递增，App 打开后由本地华为角标广播校准/清零。
  const BADGE_KINDS = new Set(['todo', 'permission-request']);
  function badgeField(descriptor) {
    if (!BADGE_KINDS.has(String(descriptor.kind || ''))) return null;
    const badge = { class: `${APP_PACKAGE}.MainActivity` };
    const count = Number(descriptor.badgeCount);
    if (Number.isFinite(count) && count >= 0) badge.set_num = Math.min(99, Math.floor(count));
    else badge.add_num = 1;
    return badge;
  }

  function harmonyBadgeField(descriptor) {
    if (!BADGE_KINDS.has(String(descriptor.kind || ''))) return null;
    const count = Number(descriptor.badgeCount);
    if (Number.isFinite(count) && count >= 0) return { setNum: Math.min(99, Math.floor(count)) };
    return { addNum: 1 };
  }

  function resolveTargetConsoleId(target, consoleOrigin) {
    if (typeof target?.consoleId === 'string' && target.consoleId.trim()) {
      return fitUtf8Bytes(clean(target.consoleId), 64);
    }
    const configured = typeof consoleId === 'function' ? consoleId() : consoleId;
    if (typeof configured === 'string' && configured.trim()) {
      return fitUtf8Bytes(clean(configured), 64);
    }
    try {
      return consoleOrigin ? `con_${sha256Hex(new URL(consoleOrigin).origin).slice(0, 16)}` : '';
    } catch {
      return '';
    }
  }

  // 在给定字节上限内按字素簇二分截断，永不拆坏 UTF-8 多字节、UTF-16 代理对或 Emoji 组合簇。
  function fitTextToEnvelopeBudget(rawText, maxEnvelopeBytes, measureBytes, ellipsis = '…') {
    const safe = toWellFormedText(rawText);
    if (measureBytes(safe) <= maxEnvelopeBytes) return safe;
    const units = splitGraphemes(safe);
    let low = 0;
    let high = units.length;
    let best = '';
    while (low <= high) {
      const mid = (low + high) >> 1;
      const candidate = mid === units.length ? safe : (mid > 0 ? `${units.slice(0, mid).join('')}${ellipsis}` : '');
      if (measureBytes(candidate) <= maxEnvelopeBytes) {
        best = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return best;
  }

  function fitUtf8Bytes(value, maxBytes, ellipsis = '') {
    return fitTextToEnvelopeBudget(value, maxBytes, candidate => Buffer.byteLength(candidate, 'utf8'), ellipsis);
  }

  // Spec §3 & §2.2 载荷：取消 30 字硬上限，启用华为 style=1 大文本展开，并严守 4096B 字节上限；不含密钥/token。
  function buildMessage(descriptor, target) {
    const click = descriptor.click && typeof descriptor.click === 'object' ? descriptor.click : {};
    // 点击定位只带页面与对象 id，不带任何正文；按 UTF-8 字节预算安全截断，杜绝拆裂代理对或撑爆 intent。
    const route = {};
    for (const key of ['page', 'cardId', 'runId', 'nodeId', 'sessionId', 'permissionId']) {
      if (click[key] !== undefined && click[key] !== null) route[key] = fitUtf8Bytes(click[key], 120);
    }
    const consoleOrigin = typeof target.origin === 'string' ? fitUtf8Bytes(target.origin, 200) : '';
    const resolvedConsoleName = sourceName(consoleOrigin, target.consoleName);
    const titles = { todo: '有事项待决策', 'node-done': '节点已完成', 'chain-done': '任务已完成', 'session-reply': '你有新会话回复', 'permission-request': '有操作待允许' };
    const title = titles[descriptor.kind] || fitUtf8Bytes(truncateGraphemes(clean(descriptor.title), 60, '…'), 120, '…') || '有新通知';
    const consoleLabel = resolvedConsoleName || '控制台';
    const project = fitUtf8Bytes(truncateGraphemes(clean(descriptor.project), 60, '…'), 120, '…') || '未识别';
    const kindBadge = descriptor.kind === 'session-reply'
      ? sessionKindBadge(descriptor.sessionType ?? descriptor.sessionKind ?? descriptor.click?.sessionType)
      : '';
    const prefix = `【${consoleLabel}】【${project}】${kindBadge}`;

    const fallbackHeading = truncateGraphemes(clean(descriptor.sessionTitle || descriptor.summary || ''), 120, '…');
    const fallbackSingleExtra = truncateGraphemes(clean(descriptor.pushDetail || descriptor.detail || ''), 200, '…');
    const shortCore = descriptor.shortBody
      ? truncateGraphemes(clean(descriptor.shortBody), 200, '…')
      : (fallbackHeading && fallbackSingleExtra && fallbackSingleExtra !== fallbackHeading
        ? `${fallbackHeading}：${fallbackSingleExtra}`
        : (fallbackHeading || fallbackSingleExtra || truncateGraphemes(clean(descriptor.body), 200, '…') || '新通知'));
    const fallbackMultiExtra = cleanMultiline(descriptor.pushDetail || descriptor.detail || descriptor.report || '', 1600);
    const longCore = descriptor.longBody
      ? cleanMultiline(descriptor.longBody, 1600)
      : (fallbackHeading && fallbackMultiExtra && fallbackMultiExtra !== fallbackHeading
        ? `${fallbackHeading}\n\n${fallbackMultiExtra}`
        : (fallbackMultiExtra || cleanMultiline(descriptor.body || shortCore, 1600)));

    const rawShort = truncateGraphemes(shortCore.startsWith(prefix) ? shortCore : `${prefix}${shortCore}`, 220, '…');
    const rawLong = cleanMultiline(longCore.startsWith(prefix) ? longCore : `${prefix}${longCore}`, 1800);

    // 消息分类（2026-12-01 推送全灭事故；2026-12-02 更正层级）：category 置于 AndroidConfig（message.android）层级。
    // 杀 App 冷启动点击直达：S.data 只带 consoleOrigin+route，不复制正文。
    const targetConsoleId = typeof target?.consoleId === 'string' && /^con_[0-9a-f]{16}$/.test(target.consoleId) ? target.consoleId : null;
    const intentRoute = JSON.stringify({ consoleOrigin, ...(targetConsoleId ? { consoleId: targetConsoleId } : {}), route });
    const intent = `#Intent;compo=${APP_PACKAGE}/.MainActivity;S.data=${encodeURIComponent(intentRoute)};launchFlags=0x04000000;end`;
    const tag = notifyTag(descriptor, consoleOrigin);
    const badge = badgeField(descriptor);
    const key = fitUtf8Bytes(descriptor.key || '', 200);

    const assemble = (shortText, longText) => {
      const dataPayload = JSON.stringify({
        kind: String(descriptor.kind || ''),
        key,
        consoleOrigin,
        ...(targetConsoleId ? { consoleId: targetConsoleId } : {}),
        consoleName: resolvedConsoleName,
        title,
        body: shortText,
        longBody: longText,
        route,
      });
      const androidNotification = {
        style: 1,
        big_title: title,
        big_body: longText,
        click_action: { type: 1, intent },
        tag,
        ...(badge ? { badge } : {}),
      };
      return {
        validate_only: false,
        message: {
          notification: { title, body: shortText },
          android: { category: 'WORK', notification: androidNotification },
          data: dataPayload,
          token: [target.pushToken],
        },
      };
    };

    const envelopeBytes = (shortText, longText) => Buffer.byteLength(JSON.stringify(assemble(shortText, longText)), 'utf8');
    if (envelopeBytes(rawShort, rawLong) <= SAFE_HUAWEI_MESSAGE_BYTES) {
      return assemble(rawShort, rawLong);
    }
    const baseBytes = envelopeBytes('', '');
    const remaining = Math.max(0, SAFE_HUAWEI_MESSAGE_BYTES - baseBytes);
    const shortBudget = baseBytes + Math.min(720, Math.max(120, Math.floor(remaining * 0.28)));
    const shortBody = fitTextToEnvelopeBudget(rawShort, shortBudget, candidate => envelopeBytes(candidate, ''));
    const longBody = fitTextToEnvelopeBudget(rawLong, SAFE_HUAWEI_MESSAGE_BYTES, candidate => envelopeBytes(shortBody, candidate));
    return assemble(shortBody, longBody);
  }

  // HarmonyOS NEXT Push Kit REST v3 通知载荷（请求头 push-type: 0）：与安卓 hms 完全分离，共用双层脱敏与 4000B 预算。
  function buildHarmonyMessage(descriptor, target) {
    const click = descriptor.click && typeof descriptor.click === 'object' ? descriptor.click : {};
    const route = {};
    for (const key of ['page', 'cardId', 'runId', 'nodeId', 'sessionId', 'permissionId']) {
      if (click[key] !== undefined && click[key] !== null) route[key] = fitUtf8Bytes(click[key], 120);
    }
    const consoleOrigin = typeof target.origin === 'string' ? fitUtf8Bytes(target.origin, 200) : '';
    const resolvedConsoleName = sourceName(consoleOrigin, target.consoleName);
    const resolvedConsoleId = resolveTargetConsoleId(target, consoleOrigin);
    const titles = { todo: '有事项待决策', 'node-done': '节点已完成', 'chain-done': '任务已完成', 'session-reply': '你有新会话回复', 'permission-request': '有操作待允许' };
    const title = titles[descriptor.kind] || fitUtf8Bytes(truncateGraphemes(clean(descriptor.title), 60, '…'), 120, '…') || '有新通知';
    const consoleLabel = resolvedConsoleName || '控制台';
    const project = fitUtf8Bytes(truncateGraphemes(clean(descriptor.project), 60, '…'), 120, '…') || '未识别';
    const kindBadge = descriptor.kind === 'session-reply'
      ? sessionKindBadge(descriptor.sessionType ?? descriptor.sessionKind ?? descriptor.click?.sessionType)
      : '';
    const prefix = `【${consoleLabel}】【${project}】${kindBadge}`;

    const fallbackHeading = truncateGraphemes(clean(descriptor.sessionTitle || descriptor.summary || ''), 120, '…');
    const fallbackSingleExtra = truncateGraphemes(clean(descriptor.pushDetail || descriptor.detail || ''), 200, '…');
    const shortCore = descriptor.shortBody
      ? truncateGraphemes(clean(descriptor.shortBody), 200, '…')
      : (fallbackHeading && fallbackSingleExtra && fallbackSingleExtra !== fallbackHeading
        ? `${fallbackHeading}：${fallbackSingleExtra}`
        : (fallbackHeading || fallbackSingleExtra || truncateGraphemes(clean(descriptor.body), 200, '…') || '新通知'));
    const fallbackMultiExtra = cleanMultiline(descriptor.pushDetail || descriptor.detail || descriptor.report || '', 1600);
    const longCore = descriptor.longBody
      ? cleanMultiline(descriptor.longBody, 1600)
      : (fallbackHeading && fallbackMultiExtra && fallbackMultiExtra !== fallbackHeading
        ? `${fallbackHeading}\n\n${fallbackMultiExtra}`
        : (fallbackMultiExtra || cleanMultiline(descriptor.body || shortCore, 1600)));
    const rawBody = cleanMultiline(longCore.startsWith(prefix) ? longCore : `${prefix}${longCore}`, 1800);

    const tag = notifyTag(descriptor, consoleOrigin);
    const notifyId = Number.parseInt(sha256Hex(tag).slice(0, 8), 16) >>> 1;

    const assemble = bodyText => ({
      payload: {
        notification: {
          category: 'WORK',
          title,
          body: bodyText,
          notifyId,
          clickAction: {
            actionType: 1,
            action: 'autoloop.intent.OPEN',
            data: {
              consoleOrigin,
              consoleId: resolvedConsoleId,
              route,
              tag,
            },
          },
        },
      },
      target: {
        token: [target.pushToken],
      },
    });

    const envelopeBytes = bodyText => Buffer.byteLength(JSON.stringify(assemble(bodyText)), 'utf8');
    if (envelopeBytes(rawBody) <= SAFE_HUAWEI_MESSAGE_BYTES) return assemble(rawBody);
    return assemble(fitTextToEnvelopeBudget(rawBody, SAFE_HUAWEI_MESSAGE_BYTES, envelopeBytes));
  }

  async function sendOnce(target, descriptor, force) {
    const access = await accessToken(force);
    const { status, body } = await request(`${huawei.apiBase}/v1/${encodeURIComponent(huawei.appId)}/messages:send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access}` },
      body: JSON.stringify(buildMessage(descriptor, target)),
    });
    const code = String(body?.code ?? '');
    if (status === 200 && code === SUCCESS_CODE) return;
    if (status === 401 || TOKEN_EXPIRED_CODES.has(code)) throw new PushError('token rejected', 'token-rejected');
    throw new PushError('send failed', code || `http-${status}`);
  }

  async function sendHarmonyRequest(pushType, payloadBody, force) {
    const access = await harmonyAccessToken(force);
    const { status, body } = await request(`${harmonyCfg.apiBase}/v3/${encodeURIComponent(harmonyCfg.projectId)}/messages:send`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${access}`,
        'push-type': String(pushType),
      },
      body: JSON.stringify(payloadBody),
    });
    const code = String(body?.code ?? '');
    if (status === 200 && code === SUCCESS_CODE) return;
    if (status === 401 || TOKEN_EXPIRED_CODES.has(code)) throw new PushError('token rejected', 'token-rejected');
    throw new PushError('send failed', code || `http-${status}`);
  }

  async function sendHarmonyWithRetry(pushType, payloadBody) {
    try {
      await sendHarmonyRequest(pushType, payloadBody, false);
    } catch (error) {
      if (error?.code !== 'token-rejected') throw error;
      await sendHarmonyRequest(pushType, payloadBody, true);
    }
  }

  // 结构化推送结果（#520）：成功/失败各一行，写进 notifications.jsonl；不含 token、正文或凭据。
  const pushLog = (target, descriptor, ok, reason) => safeLog({
    type: 'push', deviceId: truncateGraphemes(toWellFormedText(target.id ?? ''), 120, ''), kind: truncateGraphemes(toWellFormedText(descriptor.kind ?? ''), 80, ''), key: truncateGraphemes(clean(descriptor.key ?? ''), 200, ''), ok,
    ...(ok ? {} : { reason: safeReason(reason) }),
  });

  async function sendToDevice(target, descriptor) {
    try {
      if ((target.platform || 'hms') === 'harmony') {
        await sendHarmonyWithRetry('0', buildHarmonyMessage(descriptor, target));
        const badge = harmonyBadgeField(descriptor);
        if (badge) {
          try {
            await sendHarmonyWithRetry('6', { payload: { badge }, target: { token: [target.pushToken] } });
          } catch { /* 通知已送达设备，角标失败不回退去重键防重复弹通知 */ }
        }
      } else {
        try { await sendOnce(target, descriptor, false); }
        catch (error) {
          if (error?.code !== 'token-rejected') throw error;
          await sendOnce(target, descriptor, true); // access token 过期：刷新后重试一次
        }
      }
      pushLog(target, descriptor, true);
      return true;
    } catch (error) {
      pushLog(target, descriptor, false, error);
      return false;
    }
  }

  function remember(id, key) {
    pushed.set(`${id}|${key}`, true);
    if (pushed.size > MAX_PUSHED_KEYS) pushed.delete(pushed.keys().next().value);
  }

  const status = () => ({
    enabled,
    hmsPushConfigured: hmsEnabled,
    harmonyPushConfigured: harmonyEnabled,
    harmonySelfClassification,
  });

  return {
    enabled,
    harmonyPushConfigured: harmonyEnabled,
    harmonySelfClassification,
    status,
    // 分发一条通知描述；永不抛出。返回已成功推送的设备 id 列表。
    async dispatch(descriptor) {
      if (!enabled || !descriptor || typeof descriptor !== 'object' || !descriptor.key) return [];
      let targets;
      try { targets = listTargets(); } catch { return []; }
      const eligible = (Array.isArray(targets) ? targets : []).filter(target => {
        if (!target || !target.pushToken || target.prefs?.master === false || target.prefs?.console === false) return false;
        if (pushed.has(`${target.id}|${descriptor.key}`)) return false;
        const platform = target.platform || 'hms';
        if (platform === 'harmony') return harmonyEnabled;
        if (platform === 'hms') return hmsEnabled;
        return false;
      });
      // 先占位去重键（并发重复触发不会双推），失败再释放，允许下次重试。
      for (const target of eligible) remember(target.id, descriptor.key);
      const results = await Promise.all(eligible.map(async target => {
        const ok = await sendToDevice(target, descriptor);
        if (!ok) pushed.delete(`${target.id}|${descriptor.key}`);
        return ok ? target.id : null;
      }));
      return results.filter(Boolean);
    },
  };
}

// 包装 CardNotifier 的 notify：先走原通知，再 fire-and-forget 推送；推送异常绝不影响原通知。
export function withPush(notify, dispatcher) {
  return descriptor => {
    try { notify?.(descriptor); } finally {
      if (dispatcher?.enabled) void dispatcher.dispatch(descriptor).catch(() => {});
    }
  };
}
