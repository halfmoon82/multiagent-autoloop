import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HUB_MODULE_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(HUB_MODULE_FILE), '..');

function redactSecret(value, ...secrets) {
  const list = secrets.flat().filter(Boolean);
  if (!list.length) return value;
  return list.reduce((acc, secret) => redactOne(acc, secret), value);
}

function redactOne(value, secret) {
  if (typeof value === 'string') return value.replaceAll(secret, '[已隐藏]');
  if (Array.isArray(value)) return value.map(item => redactOne(item, secret));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactOne(item, secret)]));
  return value;
}

export class HubError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// 中台状态共享缓存（2026-11-20 中台卡顿根因：中台单线程同步读库，内存紧张时每次 /v1/state 都要
// 逐页从磁盘读，整个中台随之停摆；控制台通知、台账、DAG、会话、接口各自轮询，重复加重负载）。
// 缓存 owner 身份的 GET /v1/state 首页与 ?before= 翻页：
//   - 在途请求合并，成功后开始计算有效期；每个调用方拿独立副本；
//   - 首页默认 1s；历史翻页只增不删，默认 3s，同页重复/并发只打一次中台；
//   - 控制台对中台的任何写请求都会让缓存代际失效，写之前发起的在途读不会在写之后被复用；
//   - 失败不缓存；HUB_STATE_CACHE_MS / HUB_STATE_PAGE_CACHE_MS 或调用方 cacheMs=0 关闭。
//   - 按轮次精确计费的台账（chain-usage）传 cacheMs=0：翻页一致性优先，且它自身 30s 才刷新一次。
const DEFAULT_STATE_CACHE_MS = 1000;
const DEFAULT_STATE_PAGE_CACHE_MS = 3000;
const STATE_CACHE_MAX_ENTRIES = 64;
const stateCache = new Map();   // `${hubUrl}\0${ownerKey}\0${path}` → { generation, completedAt, promise }
const generations = new Map();  // hubUrl → 写代际
const generationOf = hubUrl => generations.get(hubUrl) || 0;
const STATE_READ_PROBE_MAX = 2000;
const stateReadProbe = [];
export function resetHubStateCache() { stateCache.clear(); generations.clear(); }

export function getHubWriteGeneration(hubUrl) { return generationOf(hubUrl); }

// 记录 /v1/state 的调用来源文件（供守卫测试区分快照唯一读取者与绕过快照的直读），不记录密钥。
function stateReadCaller(options) {
  for (const line of new Error().stack?.split('\n').slice(2) || []) {
    const match = line.match(/\(?([^\s()]+):(\d+):(\d+)\)?$/);
    if (!match) continue;
    let file = match[1].replace(/^file:\/\//, '');
    try { file = decodeURIComponent(file); } catch { /* 保留原始路径 */ }
    if (file === HUB_MODULE_FILE) continue;
    return file.startsWith(`${REPO_ROOT}${path.sep}`)
      ? file.slice(REPO_ROOT.length + 1).split(path.sep).join('/')
      : file;
  }
  return typeof options.source === 'string' && options.source.trim() ? options.source.trim() : 'unknown';
}

export function getHubStateReadProbe() {
  return stateReadProbe.map(entry => ({ ...entry }));
}

export function resetHubStateReadProbe() {
  stateReadProbe.length = 0;
}

function stateCacheMs(override, paged) {
  if (Number.isFinite(override) && override >= 0) return override;
  const envName = paged ? 'HUB_STATE_PAGE_CACHE_MS' : 'HUB_STATE_CACHE_MS';
  const fallback = paged ? DEFAULT_STATE_PAGE_CACHE_MS : DEFAULT_STATE_CACHE_MS;
  const env = Number(process.env[envName]);
  return Number.isFinite(env) && env >= 0 ? env : fallback;
}

function trimStateCache() {
  while (stateCache.size > STATE_CACHE_MAX_ENTRIES) stateCache.delete(stateCache.keys().next().value);
}

async function cachedState(config, path, options) {
  const paged = path.includes('?');
  const ttl = stateCacheMs(options.cacheMs, paged);
  // 显式自定义超时不进入共享 single-flight 缓存，避免短超时拖垮并发默认读取，也确保短超时不被长在途请求拖住。
  if (!ttl || options.timeout !== STATE_DEFAULT_TIMEOUT_MS) return rawHubRequest(config, path, options);
  const cacheKey = `${config.hubUrl}\0${config.ownerKey}\0${path}`;
  const generation = generationOf(config.hubUrl);
  const hit = stateCache.get(cacheKey);
  if (hit && hit.generation === generation && (hit.completedAt === null || Date.now() - hit.completedAt < ttl)) {
    return structuredClone(await hit.promise);
  }
  const entry = { generation, completedAt: null, promise: rawHubRequest(config, path, options) };
  stateCache.set(cacheKey, entry);
  trimStateCache();
  try {
    const state = await entry.promise;
    entry.completedAt = Date.now();
    return structuredClone(state);
  }
  catch (error) { if (stateCache.get(cacheKey) === entry) stateCache.delete(cacheKey); throw error; }
}

// /v1/state 是全量投影，缓存冷时首包随 runs 表增长（2026-12-07 实测冷读 ~6.5s、热读 ~0.45s）；
// 沿用默认 5s 会把「中台活着但慢」误判成「连不上 Autoloop 中台」（chain-usage 一夜 680 次超时）。
// 三十秒同样已经不够：2026-12-18 实测 runs 表 6.2 万行时冷读 24–63 秒、热读 0.04–1.2 秒，
// 排队中的 PR 分档轮因此被判失败并重试到 PR 已被合并（run 62630）。放宽到 90 秒；
// 结构性问题（全量状态随历史增长）记在 docs/fix-ledger.jsonl 的 gap 里，另等主人定是否裁历史。
// 只放宽 /v1/state 的缺省超时；调用方显式传 timeout 仍以调用方为准。
const STATE_DEFAULT_TIMEOUT_MS = 90000;

export async function hubRequest(config, path, options = {}) {
  const { method = 'GET', auth = 'owner' } = options;
  if (method === 'GET' && auth === 'owner' && (path === '/v1/state' || path.startsWith('/v1/state?'))) {
    stateReadProbe.push({ at: Date.now(), caller: stateReadCaller(options), path });
    if (stateReadProbe.length > STATE_READ_PROBE_MAX) stateReadProbe.splice(0, stateReadProbe.length - STATE_READ_PROBE_MAX);
    const timeout = options.timeout ?? STATE_DEFAULT_TIMEOUT_MS;
    return cachedState(config, path, { ...options, timeout });
  }
  if (method !== 'GET') {
    // 写之前与写之后各推进一次代际：写进行中发起的读、写之前的在途读都不会在写之后被复用。
    generations.set(config.hubUrl, generationOf(config.hubUrl) + 1);
    try { return await rawHubRequest(config, path, options); }
    finally { generations.set(config.hubUrl, generationOf(config.hubUrl) + 1); }
  }
  return rawHubRequest(config, path, options);
}

async function rawHubRequest(config, path, { method = 'GET', body, timeout = 5000, auth = 'owner' } = {}) {
  const key = auth === 'source' ? config.sourceKey : config.ownerKey;
  if (auth === 'source' && !key) {
    throw new HubError(503, '缺少事件来源密钥：state/config.json 的 source.key 未配置或无效，调度事件未发送');
  }
  // 慢请求计时（只读观察，不给中台加任何请求）：卡顿排查靠它，而不是靠猜。
  // 阈值 HUB_SLOW_LOG_MS，默认 1500ms；只记路径与耗时，不带凭据和查询串。
  const startedAt = Date.now();
  const noteSlow = () => {
    const elapsed = Date.now() - startedAt;
    const threshold = Number(process.env.HUB_SLOW_LOG_MS) || 1500;
    if (elapsed < threshold) return;
    try { console.warn(`[hub] 慢请求 ${method} ${String(path).split('?')[0]} ${elapsed}ms`); } catch { /* 日志失败不影响请求 */ }
  };
  let response;
  try {
    response = await fetch(config.hubUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    noteSlow();
    throw new HubError(502, `连不上 Autoloop 中台：${error.message}`);
  }
  noteSlow();
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : null; }
  catch { throw new HubError(502, 'Autoloop 中台返回了无法读取的响应'); }
  const safeData = redactSecret(data, config.ownerKey, config.sourceKey);
  if (!response.ok) throw new HubError(response.status, safeData?.error || `中台返回 ${response.status}`);
  return safeData;
}

// §6.2 调度会话 Hub 原生接线：事件写入与事件结果读取。
// 首轮与后续消息走同一 POST /v1/events；event.id 由调用方按 sessionUUID + 单调轮次生成，
// 重复 id 由 Hub 幂等去重。凭据只经 config 在服务端使用，绝不进入浏览器。
export async function postSchedulingEvent(config, event) {
  return hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' });
}

// 通过事件查询获得 run/状态；控制台不另登记一套执行状态。
export async function readSchedulingEvent(config, eventId) {
  return hubRequest(config, `/v1/events/${encodeURIComponent(eventId)}`, { auth: 'source' });
}

// review-via-chain：普通会话开 PR 后由控制台登记「待审阅 PR」事件（type=chain.pr.review，触发「PR独立审阅」规则）。
// 用事件来源密钥投递；event.id 按 PR + 提交生成，重复投递由 Hub 幂等去重（返回 duplicate）。
export async function postReviewRequestEvent(config, event) {
  return hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' });
}
