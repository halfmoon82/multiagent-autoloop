// 孤儿 decided 卡收口巡检（无模型，#713）：card.answered 投递 run 全部终态（被取消/失败/场外交接）
// 或已翻出 /v1/state 首页后，卡片不应无限期停在 decided「等待后续执行」误导主人。
// 与 dag-stall 同一套路：只读 Hub 状态、失败只记日志下轮重试、不碰 open 卡与在途投递。
import { hubRequest } from './hub.mjs';

const TERMINAL_RUN = new Set(['done', 'failed', 'cancelled', 'nothing']);
// 投递宽限：正常 card.answered 投递几分钟内完成；宽限期内不碰，避免与在途投递竞争。
export const DECIDED_GRACE_MS = 30 * 60 * 1000;

export function findOrphanDecidedCards(state, { now = Date.now(), graceMs = DECIDED_GRACE_MS } = {}) {
  const runs = Array.isArray(state?.runs) ? state.runs : [];
  const orphans = [];
  for (const card of (Array.isArray(state?.cards) ? state.cards : [])) {
    if (card?.state !== 'decided') continue;
    const decidedAt = Date.parse(card.decided_at || card.decidedAt || '');
    if (!Number.isFinite(decidedAt) || now - decidedAt < graceMs) continue;
    // answer_event 关联的投递 run：还有任何一条非终态（queued/claimed）就是在途投递，不动。
    // 一条都找不到 = 投递 run 已翻出 /v1/state 首页（~60 轮），叠加宽限期视为已终结。
    const linked = runs.filter(run => (Array.isArray(run?.events) ? run.events : []).some(event => String(event?.id) === String(card.answer_event)));
    if (linked.some(run => !TERMINAL_RUN.has(String(run?.state)))) continue;
    orphans.push(card);
  }
  return orphans;
}

export function createCardCloseoutSweeper({ config, intervalMs = 5 * 60 * 1000, hub = hubRequest, log = console.log,
  setTimer = setInterval, clearTimer = clearInterval } = {}) {
  let timer = null; let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const state = await hub(config, '/v1/state');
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
