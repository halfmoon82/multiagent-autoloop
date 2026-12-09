// 华为 Push Kit 推送分发器：复用 CardNotifier 产出的通知描述（四类事件：待办/节点完成/整链完成/会话回复），
// 按设备 × 偏好过滤后调 Push Kit REST API。
// - 通知内容只取描述里已白名单+凭据清洗过的字段（mobile/src/features/notifications），这里再清洗一次；
// - 去重键沿用描述的 key（含 revision），每台设备同一 key 只推一次；
// - 单设备失败静默隔离（脱敏日志），不影响其他设备与主流程；
// - OAuth client token 缓存，到期前提前刷新，被拒（过期）时刷新后重试一次；
// - 凭据（clientId/secret）、推送 token、access token 不进日志。
import { createHash } from 'node:crypto';
import { clean } from '../mobile/src/features/notifications/index.mjs';

// 点击拉起的 App：与 mobile/app/capacitor.config.json 的 appId、MainActivity 包名一致（测试锁定）。
export const APP_PACKAGE = 'cool.autoloop.console';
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

export function createPushDispatcher({ huawei, consoleName = null, publicHost = null, listTargets, fetchImpl = globalThis.fetch, log = () => {}, now = Date.now, timeoutMs = 8000 } = {}) {
  const enabled = Boolean(huawei?.clientId && huawei?.clientSecret && typeof listTargets === 'function' && typeof fetchImpl === 'function');
  let cached = null; // { value, expiresAt }
  let inflight = null;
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

  // 来源显示名按设备名称、服务端名称、公网域名、设备访问域名依次回退。
  function sourceName(origin, deviceName) {
    const configured = clean(deviceName || consoleName || publicHost).slice(0, 60);
    if (configured) return configured;
    try {
      const url = new URL(origin);
      if (url.hostname === 'localhost' || url.hostname.endsWith('.local') || /^[\d.]+$/.test(url.hostname) || url.hostname.includes(':')) return '';
      return url.host.slice(0, 60);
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

  // Spec §3 冻结载荷：data = { kind, key, consoleOrigin, consoleName, title, body, route }；不含密钥/token。
  function buildMessage(descriptor, target) {
    const click = descriptor.click && typeof descriptor.click === 'object' ? descriptor.click : {};
    // 点击定位只带页面与对象 id，不带任何正文。
    const route = {};
    for (const key of ['page', 'cardId', 'runId', 'nodeId', 'sessionId', 'permissionId']) {
      if (click[key] !== undefined && click[key] !== null) route[key] = String(click[key]).slice(0, 120);
    }
    const consoleOrigin = typeof target.origin === 'string' ? target.origin.slice(0, 200) : '';
    const titles = { todo: '有事项待决策', 'node-done': '节点已完成', 'chain-done': '任务已完成', 'session-reply': '你有新会话回复', 'permission-request': '有操作待允许' };
    const title = titles[descriptor.kind] || '有新通知';
    const chars = value => Array.from(clean(value));
    const names = [sourceName(consoleOrigin, target.consoleName) || '控制台', descriptor.project || '未识别', descriptor.sessionTitle || descriptor.summary || '任务'];
    const detail = chars(descriptor.pushDetail || descriptor.detail || '');
    const values = [...names.map(chars), detail];
    // 2026-12-08 主人定分配口径：标题+正文（含两对【】）满 30 字；任务摘要固定优先（≤12 字、给内容留 4 字底），
    // 输出内容接在摘要后占满剩余；内容短时剩余回补摘要→项目→控制台（不截断优先），内容仍是最后的填充项。
    const budget = 30 - chars(title).length - 4;
    const lengths = [Math.min(values[0].length, 4), Math.min(values[1].length, 8), 0, 0];
    const reserve = values[3].length ? 4 : 0;
    lengths[2] = Math.min(values[2].length, 12, Math.max(0, budget - lengths[0] - lengths[1] - reserve));
    lengths[3] = Math.min(values[3].length, Math.max(0, budget - lengths[0] - lengths[1] - lengths[2]));
    let remaining = budget - lengths.reduce((sum, length) => sum + length, 0);
    for (const index of [2, 1, 0]) {
      const extra = Math.min(remaining, values[index].length - lengths[index]);
      lengths[index] += extra;
      remaining -= extra;
    }
    const parts = values.map((part, index) => part.slice(0, lengths[index]).join(''));
    const body = `【${parts[0]}】【${parts[1]}】${parts[2]}${parts[3]}`;
    // 消息分类（2026-12-01 推送全灭事故；2026-12-02 更正层级）：缺 category 的消息被华为按资讯营销类频控
    // （每设备每日 2~5 条），超额异步丢弃且 REST 仍返回 80000000，表现为「API 成功但手机收不到」。
    // 主人已获批「工作事项提醒」自分类权益，本控制台全部通知均属工作事项/流程提醒场景，统一按官方云端取值 WORK 携带。
    // 注意：category 是 AndroidConfig（android 层级）字段；AndroidNotification 结构体没有 category，
    // 放进 notification 会被华为当未知字段静默忽略，消息仍按 MARKETING 频控（官方 https-send-api 文档）。
    const dataPayload = JSON.stringify({
      kind: String(descriptor.kind || ''), key: String(descriptor.key || '').slice(0, 200),
      consoleOrigin, consoleName: sourceName(consoleOrigin, target.consoleName), title, body, route,
    });
    // 杀 App 冷启动点击直达：HMS 的消息 data 点击透传仅 NC≥9.1.1 生效（官方自定义点击文档），
    // 可靠做法是把路由编进 intent URI 的 S.data extra——App 端 AutoLoopPush.captureLaunchRoute
    // 读 intent.getStringExtra("data") 还原路由；launchFlags=0x04000000（CLEAR_TOP）为官方要求，
    // 配合 MainActivity singleTask 热启动走 onNewIntent，不重复建 Activity。
    // S.data 只带 consoleOrigin+route（App 端 parsePushRoute 仅消费这两个字段）：全量复制 data 会让
    // 最长中文正文的消息体超华为 4096B 硬上限被确定性拒收（复审 P2-1）。
    const intentRoute = JSON.stringify({ consoleOrigin, route });
    const intent = `#Intent;compo=${APP_PACKAGE}/.MainActivity;S.data=${encodeURIComponent(intentRoute)};launchFlags=0x04000000;end`;
    const androidNotification = {
      click_action: { type: 1, intent },
      tag: notifyTag(descriptor, consoleOrigin),
    };
    const badge = badgeField(descriptor);
    if (badge) androidNotification.badge = badge;
    return {
      validate_only: false,
      message: {
        notification: { title, body },
        android: { category: 'WORK', notification: androidNotification },
        data: dataPayload,
        token: [target.pushToken],
      },
    };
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

  // 结构化推送结果（#520）：成功/失败各一行，写进 notifications.jsonl；不含 token、正文或凭据。
  const pushLog = (target, descriptor, ok, reason) => safeLog({
    type: 'push', deviceId: String(target.id ?? ''), kind: String(descriptor.kind ?? ''), key: String(descriptor.key ?? '').slice(0, 200), ok,
    ...(ok ? {} : { reason: safeReason(reason) }),
  });

  async function sendToDevice(target, descriptor) {
    try {
      try { await sendOnce(target, descriptor, false); }
      catch (error) {
        if (error?.code !== 'token-rejected') throw error;
        await sendOnce(target, descriptor, true); // access token 过期：刷新后重试一次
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

  return {
    enabled,
    // 分发一条通知描述；永不抛出。返回已成功推送的设备 id 列表。
    async dispatch(descriptor) {
      if (!enabled || !descriptor || typeof descriptor !== 'object' || !descriptor.key) return [];
      let targets;
      try { targets = listTargets(); } catch { return []; }
      const eligible = (Array.isArray(targets) ? targets : []).filter(target => (
        target && target.pushToken && target.prefs?.master !== false && target.prefs?.console !== false
        && !pushed.has(`${target.id}|${descriptor.key}`)
      ));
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
