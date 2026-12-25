// 官方中转公开汇总（仅两个整数：在线台数、累计注册主机数）的抓取、缓存与同源 JSON 上传。
// 不改中转服务、不重启线上服务；只保留汇总数字与成功时间戳，绝不记录或上传 peerId/IP/公钥。
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createOssClient, sha256Hex } from './oss-logs.mjs';

export const DEFAULT_RELAY_ORIGIN = 'https://relay.westatement.cn';
export const RELAY_STATS_OBJECT_KEY = 'relay-stats.json';
const DEFAULT_REGISTERED_INTERVAL_MS = 5 * 60_000;
// 只读 python 输出主机台账条数（vpn-hosts.json 只增不删主机项，revoke 只吊销设备）
const REMOTE_REGISTERED_CMD = 'python3 -c "import json;d=json.load(open(\'/var/lib/nomoto-vpn-service/vpn-hosts.json\'));h=d.get(\'hosts\',[]) if isinstance(d,dict) else d;print(\'REGISTERED_COUNT=\'+str(len(h)))"';

const validCount = v => Number.isInteger(v) && v >= 0 && v <= 1_000_000_000;
const validStamp = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;

export function defaultRelayStatePath(env = {}) {
  if (String(env.RELAY_STATS_STATE_PATH ?? '').trim()) return resolve(env.RELAY_STATS_STATE_PATH.trim());
  if (String(env.STATS_DB_PATH ?? '').trim()) return join(dirname(resolve(env.STATS_DB_PATH.trim())), 'relay-stats-cache.json');
  return null;
}

export function readRelayStatsState(statePath) {
  if (!statePath) return null;
  try {
    const raw = JSON.parse(readFileSync(resolve(statePath), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return {
      online: validCount(raw.online) ? raw.online : null,
      registered: validCount(raw.registered) ? raw.registered : null,
      onlineUpdatedAt: validStamp(raw.onlineUpdatedAt),
      registeredUpdatedAt: validStamp(raw.registeredUpdatedAt),
    };
  } catch {
    return null;
  }
}

function writeRelayStatsState(statePath, state) {
  const abs = resolve(statePath);
  mkdirSync(dirname(abs), { recursive: true });
  const stage = `${abs}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(stage, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o644 });
    renameSync(stage, abs);
  } catch (err) {
    try { unlinkSync(stage); } catch { /* 临时文件已不存在 */ }
    throw err;
  }
}

export function parseRegisteredCountFromSwasOutput(text) {
  const m = String(text ?? '').match(/REGISTERED_COUNT=(\d+)\b/);
  if (!m) throw new Error('无法解析 swasctl 返回的注册台数');
  const n = Number(m[1]);
  if (!validCount(n)) throw new Error('swasctl 返回的注册台数超出有效范围');
  return n;
}

function runCommand(execFileImpl, file, args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFileImpl(file, args, options, (error, stdout, stderr) => {
      if (error) rejectPromise(new Error(`swasctl 执行失败：${error.message || error}`));
      else resolvePromise({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

async function fetchOnlineCount(fetchImpl, origin) {
  const res = await fetchImpl(`${origin.replace(/\/+$/, '')}/healthz`, {
    signal: AbortSignal.timeout(8000),
    headers: { accept: 'application/json' },
  });
  if (!res || !res.ok) throw new Error(`中转健康接口返回异常：${res?.status ?? '无响应'}`);
  const data = await res.json();
  if (!data || !validCount(data.connectedHosts)) throw new Error('中转健康接口 connectedHosts 字段无效');
  return data.connectedHosts;
}

export async function syncRelayStats({
  env = process.env,
  fetchImpl = globalThis.fetch,
  execFileImpl = execFile,
  now = () => new Date(),
  forceRegistered = false,
  statePath: statePathOpt,
  ossClient,
} = {}) {
  const statePath = statePathOpt || defaultRelayStatePath(env);
  if (!statePath) throw new Error('缺少 STATS_DB_PATH 或 RELAY_STATS_STATE_PATH，无法定位缓存文件');
  const prev = readRelayStatsState(statePath) || { online: null, registered: null, onlineUpdatedAt: null, registeredUpdatedAt: null };
  const nowIso = now().toISOString();
  const next = { ...prev };
  const warnings = [];

  const origin = String(env.RELAY_ORIGIN || DEFAULT_RELAY_ORIGIN).trim();
  try {
    next.online = await fetchOnlineCount(fetchImpl, origin);
    next.onlineUpdatedAt = nowIso;
  } catch (err) {
    warnings.push(`在线数抓取失败（保留上次值）：${err?.message || err}`);
  }

  const intervalMs = Number(env.RELAY_REGISTERED_INTERVAL_MS) > 0 ? Number(env.RELAY_REGISTERED_INTERVAL_MS) : DEFAULT_REGISTERED_INTERVAL_MS;
  const registeredAgeMs = prev.registeredUpdatedAt ? Date.parse(nowIso) - Date.parse(prev.registeredUpdatedAt) : Infinity;
  if (forceRegistered || prev.registered === null || registeredAgeMs >= intervalMs) {
    try {
      const swasctlPath = String(env.SWASCTL_PATH || join(homedir(), 'bin', 'swasctl')).trim();
      const { stdout } = await runCommand(execFileImpl, swasctlPath, ['run', REMOTE_REGISTERED_CMD], {
        timeout: 45_000,
        maxBuffer: 1024 * 1024,
        env: { PATH: ['/opt/homebrew/bin', process.env.PATH || '/usr/local/bin:/usr/bin:/bin'].join(':'), HOME: env.HOME || process.env.HOME || '' },
      });
      next.registered = parseRegisteredCountFromSwasOutput(stdout);
      next.registeredUpdatedAt = nowIso;
    } catch (err) {
      warnings.push(`累计注册数抓取失败（保留上次值）：${err?.message || err}`);
    }
  }

  if (next.online === null && next.registered === null) {
    throw new Error(`在线与累计注册均未获取到有效数据，不上传空值（${warnings.join('；')}）`);
  }

  const payload = {
    online: next.online,
    registered: next.registered,
    onlineUpdatedAt: next.onlineUpdatedAt,
    registeredUpdatedAt: next.registeredUpdatedAt,
  };
  const body = `${JSON.stringify(payload)}\n`;
  const client = ossClient || createOssClient({
    accessKeyId: env.OSS_ACCESS_KEY_ID,
    accessKeySecret: env.OSS_ACCESS_KEY_SECRET,
    endpoint: env.OSS_ENDPOINT,
    bucket: env.OSS_SITE_BUCKET,
  });
  const opts = { contentType: 'application/json; charset=utf-8', cacheControl: 'no-cache' };
  const put = await client.putObject(RELAY_STATS_OBJECT_KEY, Buffer.from(body, 'utf8'), opts);
  const back = Buffer.from(await client.getObjectBuffer(RELAY_STATS_OBJECT_KEY));
  if (back.length !== Buffer.byteLength(body) || sha256Hex(back) !== sha256Hex(Buffer.from(body, 'utf8')) || (put && put.sha256 && put.sha256 !== sha256Hex(back))) {
    throw new Error('relay-stats.json 上传后回读校验失败');
  }
  writeRelayStatsState(statePath, payload);
  return { ok: true, payload, warnings };
}

// 单机互斥：launchd 周期任务与手动执行重叠时跳过本轮，避免并发写同一 OSS 对象导致回读误报；超过 3 分钟视为遗留锁回收。
export function acquireRelaySyncLock(lockDir, { now = () => Date.now(), staleMs = 180_000 } = {}) {
  const abs = resolve(lockDir);
  mkdirSync(dirname(abs), { recursive: true });
  try {
    mkdirSync(abs);
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    try {
      if (now() - statSync(abs).mtimeMs <= staleMs) return null;
      rmdirSync(abs);
      mkdirSync(abs);
    } catch {
      return null;
    }
  }
  return () => { try { rmdirSync(abs); } catch { /* 已释放 */ } };
}
