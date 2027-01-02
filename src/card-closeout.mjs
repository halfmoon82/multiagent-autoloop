// 孤儿 decided 卡收口巡检（无模型，#713）：card.answered 投递 run 全部终态（被取消/失败/场外交接）
// 或已翻出快照首页后，卡片不应无限期停在 decided「等待后续执行」误导主人。
// 与 dag-stall 同一套路：只读快照、失败只记日志下轮重试、不碰 open 卡与在途投递。
// 同时承载后台消费方共享的快照读取入口：进程内读内存快照、独立进程读磁盘快照。
// 磁盘已有快照（含超期）时只回快照、绝不降级直打；仅冷启动快照文件完全缺失时按原跨进程限频回退一次。
import path from 'node:path';
import { hubRequest } from './hub.mjs';
import { readSnapshotFile } from './hub-snapshot.mjs';
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isPureNoticeCard } from './card-router.mjs';
import { readCardProjectionFromHubDb, readRunRuleFromHubDb } from './card-delegate.mjs';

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

  // 只要磁盘已有快照（新鲜或超期）就只读快照：超期沿用旧数据并写明日志，绝不直打全量接口形成自我放大。
  const disk = readSnapshotFile(config.root, { maxAgeMs: Number.MAX_SAFE_INTEGER, fallback: null, now });
  if (disk?.state) {
    const ageMs = now() - disk.fetchedAt;
    if (ageMs > maxAgeMs) log(`[hub-snapshot] 磁盘快照超期（${Math.round(ageMs / 1000)} 秒未更新），沿用最近快照，不直读中台`);
    return disk.state;
  }

  // 仅冷启动磁盘快照文件完全缺失时回退直读：跨进程 60 秒限频 + 启动窗口同进程复用（首份快照落盘后永不进入此分支）。
  const wallNow = Date.now;
  const stateDir = path.join(config.root, 'state');
  const stampFile = path.join(stateDir, 'hub-snapshot-fallback.stamp');
  let reusableOwnRead = false;
  try {
    const previous = readFileSync(stampFile, 'utf8').split(':');
    if (wallNow() - statSync(stampFile).mtimeMs < cooldownMs) {
      if (previous[0] === String(process.pid)) reusableOwnRead = true;
      else throw new Error('中台磁盘快照尚未生成，且直读处于跨进程限频窗口，请稍后重试');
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
      throw new Error('中台磁盘快照尚未生成，且另一进程正在回退直读中台，请稍后重试');
    }
  }
  return directRead();
}

// Spec §2.4：仍停留在 open 的纯通知卡（无 ≥2 真实选项、非凭据/真机授权、非兜底/重新升级）自动收口归档，
// 避免历史遗留通知卡继续留在「待我处理」与人工通知里。
// /v1/state 的 cardView 会剥离 key/kind/rule/lane/thread 等字段，先从 hub.db 卡片投影只读补齐再判纯通知，
// 避免把 key=run:<id>:failing|stopped 的 Hub 失败/停止通知卡（或财务/凭据确认卡）误当纯通知自动结案。
function enrichCardForNoticeCheck(root, card) {
  if (!root || !card || typeof card !== 'object') return card;
  const cardId = Number(card.id);
  if (!Number.isSafeInteger(cardId) || cardId <= 0) return card;
  const proj = readCardProjectionFromHubDb(root, cardId);
  if (!proj) return card;
  const next = { ...card };
  let changed = false;
  for (const field of ['key', 'project', 'lane', 'thread', 'rule', 'kind']) {
    if ((next[field] === undefined || next[field] === null || next[field] === '') && proj[field] !== undefined && proj[field] !== null && proj[field] !== '') {
      next[field] = proj[field];
      changed = true;
    }
  }
  const projRunId = Number(proj.run_id);
  if (next.run_id === undefined && next.runId === undefined && Number.isSafeInteger(projRunId) && projRunId > 0) {
    next.run_id = projRunId;
    changed = true;
  }
  if (!next.rule) {
    const runId = Number(next.run_id ?? next.runId) || Number(/^run:([1-9][0-9]*):/.exec(String(next.key || ''))?.[1]);
    if (Number.isSafeInteger(runId) && runId > 0) {
      const runRule = readRunRuleFromHubDb(root, runId);
      if (runRule) { next.rule = runRule; changed = true; }
    }
  }
  return changed ? next : card;
}

export function findPureOpenNoticeCards(state, { root = null } = {}) {
  const cards = Array.isArray(state?.cards) ? state.cards : [];
  return cards
    .filter(card => card && typeof card === 'object' && card.state === 'open')
    .map(card => enrichCardForNoticeCheck(root, card))
    .filter(card => isPureNoticeCard(card));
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
      for (const card of findPureOpenNoticeCards(state, { root: config?.root || null })) {
        await hub(config, `/v1/cards/${encodeURIComponent(card.id)}/resolve`, { method: 'POST', body: { reason: '纯通知卡不构成人工决策，自动收口归档（纯通知卡巡检）' } });
        log(`[card-closeout] 纯通知卡 #${card.id} 已自动收口`);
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
