// 孤儿 decided 卡收口巡检（无模型，#713）：card.answered 投递 run 全部终态（被取消/失败/场外交接）
// 或已翻出快照首页后，卡片不应无限期停在 decided「等待后续执行」误导主人。
// 与 dag-stall 同一套路：只读快照、失败只记日志下轮重试、不碰 open 卡与在途投递。
// 同时承载后台消费方共享的快照读取入口（wave-2 受节点 files 边界约束暂驻本模块）：
// 进程内读内存快照、独立进程读磁盘快照，缺失或超期（>5 分钟）时跨进程限频降级直读一次并写日志。
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { hubRequest } from './hub.mjs';
import { readSnapshotFile } from './hub-snapshot.mjs';

const TERMINAL_RUN = new Set(['done', 'failed', 'cancelled', 'nothing']);
// 投递宽限：正常 card.answered 投递几分钟内完成；宽限期内不碰，避免与在途投递竞争。
export const DECIDED_GRACE_MS = 30 * 60 * 1000;
const FALLBACK_COOLDOWN_MS = 60 * 1000;

export function findOrphanDecidedCards(state, { now = Date.now(), graceMs = DECIDED_GRACE_MS } = {}) {
  const runs = Array.isArray(state?.runs) ? state.runs : [];
  const orphans = [];
  for (const card of (Array.isArray(state?.cards) ? state.cards : [])) {
    if (card?.state !== 'decided') continue;
    const decidedAt = Date.parse(card.decided_at || card.decidedAt || '');
    if (!Number.isFinite(decidedAt) || now - decidedAt < graceMs) continue;
    // answer_event 关联的投递 run：还有任何一条非终态（queued/claimed）就是在途投递，不动。
    // 一条都找不到 = 投递 run 已翻出快照首页（~60 轮），叠加宽限期视为已终结。
    const linked = runs.filter(run => (Array.isArray(run?.events) ? run.events : []).some(event => String(event?.id) === String(card.answer_event)));
    if (linked.some(run => !TERMINAL_RUN.has(String(run?.state)))) continue;
    orphans.push(card);
  }
  return orphans;
}

export async function readHubSnapshotState(config, {
  hub = hubRequest,
  readSnapshot = typeof config?.hubSnapshot?.readSnapshot === 'function'
    ? () => config.hubSnapshot.readSnapshot()
    : null,
  log = console.error,
  now = Date.now,
  maxAgeMs = 300_000,
  cooldownMs = FALLBACK_COOLDOWN_MS,
} = {}) {
  const directRead = () => hub(config, '/v1/state');
  if (process.env.HUB_SNAPSHOT_ENABLED === '0' || config?.hubSnapshot === false) return directRead();
  if (typeof readSnapshot === 'function') return (await readSnapshot()).state;
  if (!config?.root) return directRead();

  const disk = readSnapshotFile(config.root, { maxAgeMs, fallback: null, now });
  if (disk?.state) return disk.state;
  const stale = readSnapshotFile(config.root, { maxAgeMs: Number.MAX_SAFE_INTEGER, fallback: null, now });

  // 跨进程原子占位限频：多个独立脚本同时遇到快照缺失/超期时，同一窗口只放行一次直读。
  // 限频占位用真实墙钟（文件 mtime），不受调用方注入的逻辑时钟影响。
  const wallNow = Date.now;
  const stateDir = path.join(config.root, 'state');
  const stampFile = path.join(stateDir, 'hub-snapshot-fallback.stamp');
  let reusableOwnRead = false;
  try {
    const previous = readFileSync(stampFile, 'utf8').split(':');
    if (wallNow() - statSync(stampFile).mtimeMs < cooldownMs) {
      // 本进程刚成功降级读过后允许按自身轮询节奏再读（控制台快照尚未落盘的启动窗口）；
      // 其他进程或上次直读失败时仍受跨进程冷却约束，避免并发/故障期间连打中台。
      if (previous[0] === String(process.pid) && previous[1] === '1') reusableOwnRead = true;
      else if (stale?.state) {
        log(`[hub-snapshot] 快照已超期且降级直读处于限频窗口，沿用 ${Math.round((now() - stale.fetchedAt) / 1000)} 秒前的快照`);
        return stale.state;
      } else {
        throw new Error('中台磁盘快照缺失，且降级直读处于跨进程限频窗口，请稍后重试');
      }
    }
    unlinkSync(stampFile);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    const fd = openSync(stampFile, 'wx');
    writeFileSync(fd, `${process.pid}:0`);
    closeSync(fd);
  } catch (error) {
    if (error?.code === 'EEXIST' && !reusableOwnRead) {
      if (stale?.state) return stale.state;
      throw new Error('中台磁盘快照缺失，且另一进程正在降级直读中台，请稍后重试');
    }
    log(`[hub-snapshot] 降级限频占位失败（${error.message}），按原约定降级直读`);
  }

  log(`[hub-snapshot] 磁盘快照${stale ? `已超期（${Math.round((now() - stale.fetchedAt) / 1000)} 秒未更新）` : '缺失'}，降级直读中台一次`);
  try {
    const state = await directRead();
    try { writeFileSync(stampFile, `${process.pid}:1`); } catch { /* 标记失败不影响本次返回 */ }
    return state;
  } catch (error) {
    if (stale?.state) {
      log(`[hub-snapshot] 降级直读失败（${error.message}），沿用上一份磁盘快照`);
      return stale.state;
    }
    throw error;
  }
}

export function createCardCloseoutSweeper({ config, intervalMs = 5 * 60 * 1000, hub = hubRequest, fetchState, log = console.log,
  setTimer = setInterval, clearTimer = clearInterval } = {}) {
  let timer = null; let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const state = await (fetchState ? fetchState() : readHubSnapshotState(config, { hub, log: line => log(line) }));
      for (const card of findOrphanDecidedCards(state)) {
        await hub(config, `/v1/cards/${encodeURIComponent(card.id)}/resolve`, { method: 'POST', body: { reason: '投递已终结或已由调度场外接手，卡片收口（孤儿 decided 卡巡检）' } });
        log(`[card-closeout] 孤儿 decided 卡 #${card.id} 已结案`);
      }
    } catch (error) { log(`[card-closeout] 巡检失败（下轮重试）：${error.message}`); }
    finally { running = false; }
  };
  return {
    tick,
    start() { if (timer) return; timer = setTimer(tick, intervalMs); timer.unref?.(); },
    stop() { if (timer) { clearTimer(timer); timer = null; } },
  };
}
