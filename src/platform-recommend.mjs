// 一键配置的建议引擎（纯函数）：任务 → 最看重 → 证据。设计稿 docs/design/2026-12-05-platform-oneclick-draft.html ⑤。
// 输入：平台清单、真实探测结果、第三方评分、当前设置、近 14 天限流统计；输出：完整设置草案 + 每项理由。
import { matchScore } from './eci-scores.mjs';

const TIERS = ['light', 'standard', 'heavy'];
const KEEP_GAP = 0.05; // 当前设置与第一名评分差在 5% 内就保留，不为换而换。
// 按「-」分段整段匹配：gemini 里含 mini，不能算小模型。
const SMALL = /(^|[-.])(flash|mini|haiku|lite|nano|free|luna|air|small)([-.]|$)/i;
const VENDORS = [
  [/gemini|google/i, 'Google'], [/claude|opus|sonnet|haiku|fable|anthropic/i, 'Anthropic'], [/gpt|openai|\bo\d/i, 'OpenAI'],
  [/kimi|moonshot|^k\d/i, 'Moonshot'], [/glm|zhipu|z\.ai/i, '智谱'], [/deepseek/i, 'DeepSeek'], [/qwen|alibaba/i, '阿里'],
  [/^hy\d|hunyuan|tencent/i, '腾讯'], [/minimax/i, 'MiniMax'], [/step/i, '阶跃'], [/mimo|xiaomi/i, '小米'],
];
export const vendorOf = (model, score) => score?.org || VENDORS.find(([pattern]) => pattern.test(model))?.[1] || model.split(/[-.]/)[0];

const fmt = value => (value == null ? '无评分' : `评分 ${value.toFixed(1)}`);
const close = (current, best) => current != null && best != null && current >= best * (1 - KEEP_GAP);

// 每个平台内：重 = 评分最高；轻 = 小模型类里评分最高（没有小模型类则评分最低）；标准 = 评分最接近两者中点。
function platformTiers(platform, usable) {
  const scored = [...usable].sort((a, b) => (b.eci ?? -1) - (a.eci ?? -1) || a.ms - b.ms);
  const heavy = scored[0];
  const smalls = scored.filter(item => SMALL.test(item.model));
  const light = smalls[0] || [...scored].reverse().find(item => item.eci != null) || scored.at(-1);
  const mid = heavy.eci != null && light.eci != null ? (heavy.eci + light.eci) / 2 : null;
  const standard = mid == null ? heavy : [...scored].filter(item => item.eci != null).sort((a, b) => Math.abs(a.eci - mid) - Math.abs(b.eci - mid))[0] || heavy;
  const why = {
    heavy: `${heavy.model}：本平台可用模型里${heavy.eci != null ? '评分最高' : '无第三方评分，按响应最快'}（${fmt(heavy.eci)}）`,
    light: `${light.model}：${smalls[0] ? '小模型类里评分最高' : '没有小模型类，取评分最低的可用模型'}（${fmt(light.eci)}）`,
    standard: `${standard.model}：评分介于轻、重两档之间（${fmt(standard.eci)}）`,
  };
  return { picks: { light, standard, heavy }, why };
}

export function recommendSettings({ platforms = [], probes = [], scores = [], current = {}, stats = {} } = {}) {
  const reasons = {};
  const out = { platforms: {}, roles: {}, sessions: {} };
  const info = new Map();
  for (const platform of platforms) {
    const usable = probes.filter(item => item.platformId === platform.id && item.status === 'ok' && item.model)
      .map(item => { const score = matchScore(scores, item.model); return { ...item, eci: score?.eci ?? null, vendor: vendorOf(item.model, score) }; });
    const entry = { platform, usable: usable.length > 0, limited: stats[platform.id]?.rateLimited || 0, success: stats[platform.id]?.successRate ?? null };
    if (usable.length) {
      const { picks, why } = platformTiers(platform, usable);
      entry.picks = picks;
      const tiers = Object.fromEntries(TIERS.map(tier => [tier, picks[tier].model]));
      // 选填 xhigh 不混入自动三档：当前配置里的 xhigh 模型仍可用就保留，否则不臆造第四档（留空即可正常保存）。
      const xhigh = String(current.platforms?.[platform.id]?.xhigh ?? '').trim();
      if (xhigh && usable.some(item => item.model === xhigh)) {
        tiers.xhigh = xhigh;
        reasons[`platforms.${platform.id}.xhigh`] = `保留选填 xhigh：${xhigh}（本次探测仍可用）`;
      }
      out.platforms[platform.id] = tiers;
      for (const tier of TIERS) reasons[`platforms.${platform.id}.${tier}`] = why[tier];
    } else {
      // 一个可用模型都没有：不派活给它，分档保持原值不清空。
      out.platforms[platform.id] = { ...(current.platforms?.[platform.id] || { light: '', standard: '', heavy: '' }) };
      reasons[`platforms.${platform.id}`] = '本次探测没有可用模型：不分配任何工作，分档保持原值';
    }
    info.set(platform.id, entry);
  }
  const list = [...info.values()];
  const writable = entry => entry.platform.access !== 'read';
  const eciOf = (entry, tier) => entry?.picks?.[tier]?.eci ?? null;
  const vendor = (entry, tier = 'standard') => entry?.picks?.[tier]?.vendor || null;
  const evidence = (entry, tier) => [fmt(eciOf(entry, tier)), `近 14 天限流 ${entry.limited} 次`, entry.success != null ? `成功率 ${Math.round(entry.success * 100)}%` : null].filter(Boolean).join('，');

  // 按指标排序挑第一名；当前设置仍可用且评分差在 5% 内则保留。
  const choose = ({ key, candidates, rank, tier, keepId, label }) => {
    const ranked = [...candidates].sort(rank);
    const best = ranked[0];
    if (!best) return null;
    const kept = keepId && keepId !== best.platform.id ? candidates.find(entry => entry.platform.id === keepId) : null;
    const pick = kept && close(eciOf(kept, tier), eciOf(best, tier)) && kept.limited <= best.limited ? kept : best;
    reasons[key] = pick === kept
      ? `保留 ${pick.platform.name}：与第一名 ${best.platform.name} 评分差在 5% 内（${evidence(pick, tier)}）`
      : `${pick.platform.name}：${label}（${evidence(pick, tier)}）`;
    return pick;
  };
  const byScore = tier => (a, b) => (eciOf(b, tier) ?? -1) - (eciOf(a, tier) ?? -1) || a.limited - b.limited;
  const byStable = tier => (a, b) => a.limited - b.limited || (b.success ?? 0) - (a.success ?? 0) || byScore(tier)(a, b);
  const byFast = (a, b) => a.limited - b.limited || (b.success ?? 1) - (a.success ?? 1) || (a.picks.light.ms - b.picks.light.ms) || byScore('light')(a, b);
  const fallbackFor = (key, primary, candidates, rank, tier) => {
    const others = candidates.filter(entry => entry !== primary);
    const differentVendor = others.filter(entry => vendor(entry, tier) !== vendor(primary, tier));
    const pick = [...(differentVendor.length ? differentVendor : others)].sort(rank)[0];
    if (pick) { reasons[key] = `${pick.platform.name}：${differentVendor.length ? '与主平台不同厂商，避免同时出问题' : '没有其他厂商可用，取同标准第二名'}（${evidence(pick, tier)}）`; return pick; }
    // 只有一个可用平台：备用退回一个已配分档的其他平台，保证保存校验通过。
    const spare = list.find(entry => entry !== primary && (!WRITE(key) || writable(entry)) && Object.values(out.platforms[entry.platform.id] || {}).every(Boolean));
    if (spare) reasons[key] = `${spare.platform.name}：没有其他可用平台，备用暂用已配分档的平台（本次探测不可用）`;
    return spare || null;
  };
  const WRITE = key => !key.startsWith('roles.review');
  const usableWritable = list.filter(entry => entry.usable && writable(entry));
  const usableAny = list.filter(entry => entry.usable);

  const roles = current.roles || {};
  const dev = choose({ key: 'roles.dev.primary', candidates: usableWritable, rank: byFast, tier: 'light', keepId: roles.dev?.primary, label: '可写平台里轻档最快、近期没被限流' });
  const devVendor = vendor(dev, 'standard');
  const reviewPool = usableAny.filter(entry => vendor(entry, 'heavy') !== devVendor);
  const review = choose({ key: 'roles.review.primary', candidates: reviewPool.length ? reviewPool : usableAny, rank: byScore('heavy'), tier: 'heavy', keepId: roles.review?.primary, label: reviewPool.length ? '避开开发主平台的厂商后评分最高（独立视角）' : '只有同一厂商可用，取评分最高' });
  const coord = choose({ key: 'roles.coord.primary', candidates: usableWritable, rank: byStable('standard'), tier: 'standard', keepId: roles.coord?.primary, label: '近期最稳定（限流少、成功率高）' });
  for (const [role, primary, pool, rank, tier] of [['dev', dev, usableWritable, byFast, 'light'], ['review', review, usableAny, byScore('heavy'), 'heavy'], ['coord', coord, usableWritable, byStable('standard'), 'standard']]) {
    if (!primary) { out.roles[role] = { ...(roles[role] || {}) }; reasons[`roles.${role}.primary`] = '没有可用平台，保持原设置'; continue; }
    const fallback = fallbackFor(`roles.${role}.fallback`, primary, pool, rank, tier);
    out.roles[role] = { primary: primary.platform.id, fallback: fallback?.platform.id || roles[role]?.fallback || primary.platform.id };
  }

  const sessions = current.sessions || {};
  const sessionPool = usableWritable.filter(entry => entry.platform.sessionCapable);
  const design = choose({ key: 'sessions.design.platform', candidates: sessionPool, rank: byScore('heavy'), tier: 'heavy', keepId: sessions.design?.platform, label: '可开会话的平台里评分最高' });
  const normal = choose({ key: 'sessions.normal.platform', candidates: sessionPool, rank: (a, b) => (b.success ?? 0) - (a.success ?? 0) || byScore('standard')(a, b), tier: 'standard', keepId: sessions.normal?.platform, label: '可开会话的平台里标准档成功率与评分最好' });
  // 新会话默认档位（2026-12-27 分档重定）：design=xhigh（所选平台未保留/未配 xhigh 时回退 heavy）、normal=standard、coord=light。
  const designTiers = design ? out.platforms[design.platform.id] : null;
  out.sessions = {
    coord: { tier: 'light' },
    design: design ? { platform: design.platform.id, tier: designTiers?.xhigh ? 'xhigh' : 'heavy' } : { ...(sessions.design || {}) },
    normal: normal ? { platform: normal.platform.id, tier: 'standard' } : { ...(sessions.normal || {}) },
  };
  reasons['sessions.coord.tier'] = '调度会话看重稳定，用轻档';
  if (design && out.sessions.design.tier === 'xhigh') reasons['sessions.design.tier'] = '设计会话默认 xhigh（该平台已保留选填 xhigh 模型）';
  return { settings: out, reasons };
}

// 近 14 天限流次数：detours.json 里按被绕行的执行者计（分档执行者 <平台>-tier-<档> 归到平台）。
// shortcut: 成功率暂无可靠的按平台历史来源，先只用限流次数；Hub 提供按执行者的历史成功率后再接入 successRate。
export function rateLimitStats(detours = [], { now = Date.now, days = 14 } = {}) {
  const since = now() - days * 24 * 60 * 60_000;
  const stats = {};
  for (const detour of detours) {
    if (!detour?.blockedAgent || !(Date.parse(detour.blockedAt) >= since)) continue;
    const id = String(detour.blockedAgent).replace(/-tier-(light|standard|heavy)$/, '');
    stats[id] = { rateLimited: (stats[id]?.rateLimited || 0) + 1 };
  }
  return stats;
}
