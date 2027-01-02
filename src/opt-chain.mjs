// Pure contracts shared by design turns, Hub wiring, readiness evaluation and the no-model sweeper.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { normalizeProjectPath, writeScopeOverlap } from './dag.mjs';
import { vendorOf } from './platform-recommend.mjs';
import { hubRequest } from './hub.mjs';

export const MAX_OPT_ROUNDS = 2;
export const OPT_SWEEP_RULE_NAME = '优化编排巡检';

// Hub resume 接口只收空对象（多带 reason 会被 400 拒）；pause 支持 reason + until（null 表示无限期暂停）。
export function resumeHubRule(config, name) {
  return hubRequest(config, `/v1/rules/${encodeURIComponent(name)}/resume`, { method: 'POST', body: {} });
}

export function pauseHubRule(config, name, reason = '暂停定时规则') {
  return hubRequest(config, `/v1/rules/${encodeURIComponent(name)}/pause`, { method: 'POST', body: { reason, until: null } });
}

export const OPT_MODES = Object.freeze(['design-challenge', 'source-audit']);
export const OPT_CHALLENGE_PROPOSAL_PATH = 'docs/.opt-challenge-proposal.md';
export const OPT_CHALLENGE_MATERIAL_MAX_BYTES = 64 * 1024;
export const MIN_EARLY_WISH_CHARS = 20;
export const SOURCE_AUDIT_DIRECTIONS = Object.freeze({
  speed: '提速',
  cost: '降本（省额度）',
  slim: '代码瘦身',
  architecture: '架构瓶颈全面排查',
});
const DIRECTION_ALIASES = new Map([
  ['speed', 'speed'], ['提速', 'speed'], ['性能', 'speed'], ['优化耗时', 'speed'],
  ['cost', 'cost'], ['降本', 'cost'], ['降本（省额度）', 'cost'], ['省额度', 'cost'], ['成本', 'cost'],
  ['slim', 'slim'], ['瘦身', 'slim'], ['代码瘦身', 'slim'], ['精简', 'slim'],
  ['architecture', 'architecture'], ['全面', 'architecture'], ['全面体检', 'architecture'], ['全面排查', 'architecture'], ['架构瓶颈全面排查', 'architecture'], ['架构', 'architecture'],
]);
const AI_USES = new Set(['codex', 'claude', 'acp', 'console-acp']);
export const OPT_STAGE_AGENT_PREFIX = 'opt-chain-stage-';
export const optKey = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
export const optStageEventType = platform => `chain.opt.run.${optKey(platform)}`;
export const optStageAgentId = platform => `${OPT_STAGE_AGENT_PREFIX}${optKey(platform)}`;
export const isOptStageAgentId = agentId => typeof agentId === 'string' && agentId.trim().startsWith(OPT_STAGE_AGENT_PREFIX);
export function isOptStageAgent(agentId, agent = null) {
  if (isOptStageAgentId(agentId)) return true;
  if (!Array.isArray(agent?.command)) return false;
  return agent.command.includes('--stage')
    && agent.command.some(arg => typeof arg === 'string' && /(?:^|[\\/])opt-chain-sweep\.mjs$/i.test(arg));
}
export function resolveOptStagePlatform(agentId, agent = null, agents = null) {
  if (!isOptStageAgent(agentId, agent)) return null;
  if (Array.isArray(agent?.command)) {
    const idx = agent.command.indexOf('--stage');
    if (idx >= 0 && typeof agent.command[idx + 1] === 'string' && agent.command[idx + 1].trim()) {
      return agent.command[idx + 1].trim();
    }
  }
  const id = typeof agentId === 'string' ? agentId.trim() : '';
  if (id && agents && typeof agents === 'object') {
    for (const key of Object.keys(agents)) {
      if (optStageAgentId(key) === id) return key;
    }
  }
  return null;
}
export const optPlatformId = agent => String(agent || '').replace(/^coord-acp-/, '').replace(/-tier-(light|standard|heavy)$/, '');
const resolveAgent = (agent, agents = {}) => ['console-acp', 'hub-acp'].includes(agent?.use)
  && ['console-session', 'hub-session'].includes(agent.command?.[0]) && agents[agent.command[1]]
  ? agents[agent.command[1]] : agent;
const agentHost = (agent, agents = {}) => {
  const base = resolveAgent(agent, agents);
  return !base ? null : ['acp', 'console-acp'].includes(base.use)
    ? base.command?.[0] ? `acp:${base.command[0]}` : null : base.use || null;
};

export function normalizeAuditDirections(values) {
  const list = Array.isArray(values) ? values : [];
  const out = [];
  for (const raw of list) {
    const key = DIRECTION_ALIASES.get(String(raw ?? '').trim().toLowerCase()) || DIRECTION_ALIASES.get(String(raw ?? '').trim());
    if (key && !out.includes(key)) out.push(key);
  }
  return out.length ? out : ['speed', 'cost', 'slim'];
}

export function isOptModelDetoured(platform, model, detours = [], agents = {}) {
  const registeredHost = agentHost(agents[platform], agents);
  return detours.some(d => {
    const blocked = optPlatformId(d.blockedAgent);
    const samePlatform = blocked === platform || d.blockedAgent === optStageAgentId(platform)
      || registeredHost && agentHost(agents[blocked], agents) === registeredHost;
    return d.status === 'detoured' && samePlatform && (!d.blockedModel || !model || d.blockedModel === model);
  });
}

export function redactOptText(value, limit = 6000) {
  return String(value ?? '')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{10,})/g, '***')
    .replace(/\b(Bearer\s+)[^\s"'`,;]+/gi, '$1***')
    .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)["']?\s*[:=]\s*)["']?[^\s"'`,;&]+["']?/gi, '$1***')
    .slice(0, limit);
}

export function extractOptChainRequest(reply) {
  const text = String(reply ?? '');
  const starts = text.match(/^\s*```opt-chain\s*$/gm) || [];
  if (!starts.length) return null;
  const blocks = [...text.matchAll(/^\s*```opt-chain\s*\r?\n([\s\S]*?)^\s*```\s*$/gm)];
  if (starts.length !== 1 || blocks.length !== 1 || blocks[0][1].length > 16000) throw new Error('opt-chain: 必须只有一个有界 JSON 块');
  let value;
  try { value = JSON.parse(blocks[0][1]); } catch { throw new Error('opt-chain: JSON 无效'); }
  return validateOptRequest(value);
}

export function validateOptRequest(value) {
  const text = (entry, max) => typeof entry === 'string' && entry.trim() && entry.length <= max;
  if (!value || !text(value.goal, 2000) || (value.metric !== undefined && !text(value.metric, 500))) throw new Error('opt-chain: goal/metric 无效或过长');
  const result = { goal: redactOptText(value.goal.trim(), 2000) };
  if (value.metric !== undefined) result.metric = redactOptText(value.metric.trim(), 500);
  if (value.mode !== undefined) {
    if (!OPT_MODES.includes(value.mode)) throw new Error('opt-chain: mode 无效');
    result.mode = value.mode;
  }
  if (value.digest !== undefined) {
    if (!text(value.digest, 128)) throw new Error('opt-chain: digest 无效');
    result.digest = value.digest.trim();
  }
  if (value.directions !== undefined) {
    if (!Array.isArray(value.directions) || value.directions.length > 10 || !value.directions.every(item => text(item, 100))) {
      throw new Error('opt-chain: directions 必须是有界文字数组');
    }
    result.directions = value.directions.map(item => redactOptText(item.trim(), 100));
  }
  for (const key of ['guardrails', 'focus']) if (value[key] !== undefined) {
    if (!Array.isArray(value[key]) || value[key].length > 20 || !value[key].every(item => text(item, 300))) throw new Error(`opt-chain: ${key} 必须是有界文字数组`);
    result[key] = value[key].map(item => redactOptText(item.trim(), 300));
  }
  return result;
}

export function selectOptChainRoster({ platforms = [], settings = {}, detours = [], agents = {} } = {}) {
  const inferVendor = (p, model) => {
    if (model) return vendorOf(model);
    if (p.use === 'codex') return 'OpenAI';
    if (p.use === 'claude') return 'Anthropic';
    const bin = path.basename(p.acpCommand?.[0] || agents[p.id]?.command?.[0] || String(p.hostKey || '').replace(/^acp:/, '') || '');
    const hint = `${bin} ${p.name || ''} ${p.id || ''}`;
    if (/(?:^|[\s/:\\._-])(?:agy|antigravity|gemini|google)(?:$|[\s/:\\._-])/i.test(hint)) return 'Google';
    if (/(?:^|[\s/:\\._-])(?:claude|anthropic)(?:$|[\s/:\\._-])/i.test(hint)) return 'Anthropic';
    if (/(?:^|[\s/:\\._-])(?:codex|openai)(?:$|[\s/:\\._-])/i.test(hint)) return 'OpenAI';
    if (/(?:^|[\s/:\\._-])(?:qwen)(?:$|[\s/:\\._-])/i.test(hint)) return '阿里';
    if (/(?:^|[\s/:\\._-])(?:codebuddy|workbuddy|hunyuan)(?:$|[\s/:\\._-])/i.test(hint)) return '腾讯';
    return '';
  };
  const matchesSetting = (p, ref) => {
    const target = optPlatformId(ref);
    if (!target) return false;
    if (p.id === target) return true;
    const targetHost = agentHost(agents[target], agents);
    return Boolean(targetHost && (p.hostKey === targetHost || agentHost(agents[p.id], agents) === targetHost));
  };
  const seen = new Set();
  const usable = [];
  for (const p of platforms) {
    if (!p?.id || !AI_USES.has(p.use) || p.verdict === 'broken' || ['unavailable', 'unauthenticated'].includes(p.availability)) continue;
    const host = p.hostKey || (p.acpCommand?.[0] ? `acp:${p.acpCommand[0]}` : agentHost(agents[p.id], agents) || (p.use === 'acp' || p.use === 'console-acp' ? p.id : p.use));
    if (seen.has(host)) continue;
    const configured = settings.enabled && settings.platforms?.[p.id];
    const candidates = configured ? ['heavy', 'standard'].filter(tier => configured[tier]).map(tier => ({ tier, model: configured[tier] })) : [{ tier: null, model: p.defaultModel || null }];
    const selected = candidates.find(({ model }) => !isOptModelDetoured(p.id, model, detours, agents));
    if (!selected) continue;
    seen.add(host);
    usable.push({ id: p.id, name: p.name || p.id, use: p.use, hostKey: host, ...selected, vendor: inferVendor(p, selected.model) });
  }
  if (!usable.length) return { mode: 'unavailable', stages: { explore: null, falsify: null, verify: null }, pool: [], note: '本机没有可用的优化核验平台；请通过管理后台或安装向导完成至少一个平台的安装与登录，或核实频限恢复。' };
  const explore = usable.find(p => p.vendor === 'Google') || usable.find(p => matchesSetting(p, settings.sessions?.design?.platform)) || usable[0];
  const others = usable.filter(p => p !== explore);
  const differentVendor = others.filter(p => p.vendor && p.vendor !== explore.vendor);
  const critics = differentVendor.length ? differentVendor : others;
  const falsify = critics.find(p => p.vendor === 'Anthropic') || critics[0] || explore;
  const rest = usable.filter(p => p !== explore && p !== falsify);
  const engineers = rest.length ? rest : usable;
  const verify = usable.length === 1 ? null : engineers.find(p => matchesSetting(p, settings.roles?.dev?.primary)) || engineers.find(p => p.vendor === 'OpenAI') || engineers[0];
  const mode = usable.length >= 3 ? 'tri-platform' : usable.length === 2 ? 'dual-platform' : 'single-platform';
  const note = mode === 'single-platform' ? `【运行环境提示：本机当前仅 1 个可用平台（${explore.name}），已完成独立上下文源码挑刺复核，未做跨平台异构验证】` : '';
  return { mode, stages: { explore, falsify, verify }, pool: usable, note };
}

export function pickFallbackOptPlatform(roster, stage, triedPlatformIds = []) {
  const rawPool = [...(Array.isArray(roster?.pool) ? roster.pool : []), ...Object.values(roster?.stages || {})].filter(Boolean);
  const candidates = [];
  const seen = new Set();
  for (const item of rawPool) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    candidates.push(item);
  }
  if (candidates.length <= 1) return null;
  const currentId = roster?.stages?.[stage]?.id || null;
  const tried = new Set([...(triedPlatformIds || []), ...(currentId ? [currentId] : [])]);
  const startIdx = Math.max(0, candidates.findIndex(item => item.id === currentId));
  for (let offset = 1; offset <= candidates.length; offset++) {
    const candidate = candidates[(startIdx + offset) % candidates.length];
    if (candidate && !tried.has(candidate.id)) return structuredClone(candidate);
  }
  return null;
}

export function applyOptStageFailover(roster, stage, fallbackPlatform, brokenPlatformIds = []) {
  const next = structuredClone(roster);
  next.stages[stage] = structuredClone(fallbackPlatform);
  const broken = new Set(brokenPlatformIds || []);
  const rawPool = [...(Array.isArray(next.pool) ? next.pool : []), ...Object.values(next.stages || {})].filter(Boolean);
  const healthy = [];
  const seen = new Set();
  for (const item of rawPool) {
    if (!item?.id || broken.has(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    healthy.push(item);
  }
  if (!healthy.length) return next;
  if (stage === 'explore') {
    if (!next.stages.falsify || broken.has(next.stages.falsify.id) || (next.stages.falsify.id === fallbackPlatform.id && healthy.length > 1)) {
      next.stages.falsify = structuredClone(healthy.find(p => p.id !== fallbackPlatform.id) || healthy[0]);
    }
    if (next.stages.verify && (broken.has(next.stages.verify.id) || (healthy.length > 1 && next.stages.verify.id === next.stages.falsify?.id))) {
      next.stages.verify = structuredClone(healthy.find(p => p.id !== next.stages.falsify?.id && p.id !== fallbackPlatform.id) || healthy.find(p => p.id !== next.stages.falsify?.id) || healthy[0]);
    }
  } else if (stage === 'falsify' && next.stages.verify && broken.has(next.stages.verify.id)) {
    next.stages.verify = structuredClone(healthy.find(p => p.id !== fallbackPlatform.id) || healthy[0]);
  }
  return next;
}

export function formatOptStageFailures(chain, fallbackReason = '') {
  const stage = chain?.stage || 'explore';
  const round = chain?.round || 1;
  const matching = (Array.isArray(chain?.failures) ? chain.failures : []).filter(f => f && f.stage === stage && f.round === round);
  if (!matching.length) {
    const p = chain?.roster?.stages?.[stage];
    const label = p ? `${p.name || p.id}${p.name && p.name !== p.id ? `（${p.id}）` : ''}` : stage;
    return redactOptText(`单棒执行失败（${stage} 第 ${round} 轮 · ${label}）：${fallbackReason || '未返回可核验结论'}`, 1000);
  }
  const detail = matching.map(item => {
    const label = item.name && item.platform && item.name !== item.platform
      ? `${item.name}（${item.platform}）`
      : (item.name || item.platform || '未知平台');
    return `${label}：${item.reason || '未返回可核验结论'}`;
  }).join(' → 换平台 ');
  return redactOptText(`单棒执行失败（${stage} 第 ${round} 轮）：${detail}`, 1000);
}

export function buildOptStageSteps(chain) {
  const mode = chain?.mode || chain?.request?.mode || 'source-audit';
  const labels = mode === 'design-challenge'
    ? [
        { key: 'explore', label: '第 1 棒 · 破框质疑', activeDetail: '质疑需求边界与交互漏项中…', pendingDetail: '等待启动' },
        { key: 'falsify', label: '第 2 棒 · 异构挑刺', activeDetail: '核对现网源码与约束中…', pendingDetail: '等待上棒完成' },
        { key: 'verify', label: '第 3 棒 · 拆解复核', activeDetail: '复核拆解粒度与可测试性中…', pendingDetail: '等待上棒完成' },
      ]
    : [
        { key: 'explore', label: '第 1 棒 · 破框扫描', activeDetail: '扫描全量源码高耗时/高消耗候选…', pendingDetail: '等待启动' },
        { key: 'falsify', label: '第 2 棒 · 异构源码挑刺', activeDetail: '对照源码与单测证伪中…', pendingDetail: '等待上棒完成' },
        { key: 'verify', label: '第 3 棒 · 工程边界复核', activeDetail: '整理存活清单与 DAG 方案中…', pendingDetail: '等待上棒完成' },
      ];
  const single = chain?.roster?.mode === 'single-platform';
  const activeSteps = single ? labels.slice(0, 2) : labels;
  const evidence = Array.isArray(chain?.evidence) ? chain.evidence : [];
  const order = { explore: 0, falsify: 1, verify: 2 };
  const currentIdx = order[chain?.stage] ?? 0;
  return activeSteps.map((step, index) => {
    const ev = [...evidence].reverse().find(item => item.stage === step.key);
    let state = 'pending';
    let detail = step.pendingDetail;
    if (chain?.status === 'done') {
      state = 'done';
      detail = ev ? redactOptText(ev.summary.split(/\r?\n/)[0], 80) : '已完成';
    } else if (chain?.status === 'active') {
      if (index < currentIdx) {
        state = 'done';
        detail = ev ? redactOptText(ev.summary.split(/\r?\n/)[0], 80) : '已完成';
      } else if (index === currentIdx) {
        state = 'now';
        detail = step.activeDetail;
      }
    } else if (chain?.status === 'failed') {
      if (ev) {
        state = 'done';
        detail = redactOptText(ev.summary.split(/\r?\n/)[0], 80);
      } else if (index === currentIdx) {
        state = 'failed';
        detail = redactOptText(chain.error || '执行异常', 80);
      }
    }
    return { key: step.key, label: step.label, state, detail };
  });
}

function decisionListOf(session) {
  const raw = session?.decisions;
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object' && raw.decisions && typeof raw.decisions === 'object') {
    return Object.values(raw.decisions);
  }
  return [];
}

function isPlanBearingMessage(text) {
  const body = String(text || '');
  if (!body.trim()) return false;
  if (/```(?:json|product-spec)\b[\s\S]*?(?:product-spec|specDigest)/i.test(body)) return true;
  if (/\bproduct-spec\b/i.test(body)) return true;
  if (/(?:docs\/design\/|-design\.html|-prd\.md|-spec\.md|docs\/dag-plans\/)/i.test(body)) return true;
  const hasHeading = /(?:^|\n)#{1,3}\s+[^\n]*(?:PRD|需求|方案|设计|技术规格|Spec|目标)/i.test(body);
  const hasStructure = /(?:成功标准|非目标|验收|拆解|用户场景|节点|设计稿|##\s*目标)/.test(body);
  return hasHeading && hasStructure;
}

function truncateOptUtf8(text, maxBytes = OPT_CHALLENGE_MATERIAL_MAX_BYTES) {
  const str = String(text ?? '');
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return { text: str, truncated: false };
  const marker = '\n\n[... 已按上限截断 ...]\n';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(str.slice(0, mid), 'utf8') <= budget) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && str.charCodeAt(lo - 1) >= 0xd800 && str.charCodeAt(lo - 1) <= 0xdbff) lo -= 1;
  return { text: `${str.slice(0, lo)}${marker}`, truncated: true };
}

function collectDesignPlanSource(session, env = {}) {
  const parts = [];
  let hasPlan = false;
  const specDigest = typeof session?.specDigest === 'string' && session.specDigest.trim() ? session.specDigest.trim() : null;
  if (specDigest) {
    hasPlan = true;
    parts.push(`spec:${specDigest}`);
  }
  const designConfirm = session?.designConfirm && typeof session.designConfirm === 'object' ? session.designConfirm : null;
  if (designConfirm) {
    hasPlan = true;
    parts.push(`design:${designConfirm.digest || designConfirm.previewPath || 'present'}`);
  }
  const artifacts = [...(Array.isArray(session?.artifacts) ? session.artifacts : []), ...(Array.isArray(env?.artifacts) ? env.artifacts : [])];
  const planArtifacts = artifacts
    .map(item => (typeof item === 'string' ? item : String(item?.path || item?.name || '')))
    .filter(name => /(?:prd|spec|design|plan).*\.(?:md|markdown|html?|json)$/i.test(name) || /\.html?$/i.test(name))
    .sort();
  if (planArtifacts.length) {
    hasPlan = true;
    parts.push(`artifacts:${planArtifacts.join(',')}`);
  }
  const rawPlanMessages = (Array.isArray(session?.messages) ? session.messages : [])
    .filter(msg => msg?.role === 'agent' && isPlanBearingMessage(msg.text))
    .map(msg => String(msg.text || '').trim())
    .filter(Boolean);
  const digestMessages = rawPlanMessages.map(text => redactOptText(text, 4000));
  if (digestMessages.length) {
    hasPlan = true;
    parts.push(`messages:${digestMessages.join('\n---\n')}`);
  }
  if (!hasPlan) return { hasPlan: false, digest: null, specDigest, designConfirm, planArtifacts, rawPlanMessages };
  return { hasPlan: true, digest: optKey(parts.join('\n===\n')), specDigest, designConfirm, planArtifacts, rawPlanMessages };
}

export function computeDesignPlanDigest(session, env = {}) {
  const { hasPlan, digest } = collectDesignPlanSource(session, env);
  return { hasPlan, digest };
}

function isConsoleOrchestrationUserMessage(msg) {
  if (!msg || msg.system === true) return true;
  const trimmed = String(msg.text ?? '').trim();
  if (!trimmed) return true;
  if (trimmed.includes('【跨平台优化编排结论】') && /(?:^|\n)opt-chain:opt-[a-f0-9]{24}(?:\n|$)/.test(trimmed)) return true;
  return /^【(?:跨平台优化编排结论|版本归档提示：|控制台】|会话收口自检】|决策卡已选定】|决策卡退回重写】)/.test(trimmed);
}

export function collectDesignWishSource(session) {
  const rawUserMessages = (Array.isArray(session?.messages) ? session.messages : [])
    .filter(msg => msg?.role === 'user' && !isConsoleOrchestrationUserMessage(msg))
    .map(msg => String(msg.text || '').trim())
    .filter(Boolean);
  const promptText = typeof session?.prompt === 'string' ? session.prompt.trim() : '';
  const promptFallback = !rawUserMessages.length && promptText && !isConsoleOrchestrationUserMessage({ text: promptText })
    ? [promptText]
    : [];
  const userMessages = rawUserMessages.length ? rawUserMessages : promptFallback;
  const effectiveChars = [...userMessages.join('').replace(/\s+/g, '')].length;
  if (effectiveChars < MIN_EARLY_WISH_CHARS) {
    return { hasWish: false, wishDigest: null, userMessages, effectiveChars };
  }
  const digestMessages = userMessages.map(text => redactOptText(text, 4000));
  const wishDigest = optKey(['early-wish', ...digestMessages].join('\n---\n'));
  return { hasWish: true, wishDigest, userMessages, effectiveChars };
}

export function computeDesignWishDigest(session) {
  const { hasWish, wishDigest } = collectDesignWishSource(session);
  return { hasWish, wishDigest };
}

export function extractDesignChallengeMaterial(session, env = {}, { maxBytes = OPT_CHALLENGE_MATERIAL_MAX_BYTES } = {}) {
  const { hasPlan, digest: planDigest, specDigest, designConfirm, planArtifacts, rawPlanMessages } = collectDesignPlanSource(session, env);
  const { hasWish, wishDigest, userMessages } = collectDesignWishSource(session);
  if ((!hasPlan || !planDigest) && (!hasWish || !wishDigest)) {
    return {
      hasPlan: false,
      hasWish: false,
      phase: null,
      digest: null,
      planDigest: null,
      wishDigest: null,
      path: OPT_CHALLENGE_PROPOSAL_PATH,
      content: '',
      truncated: false,
      bytes: 0,
      planArtifacts: [],
      productSpecBlocks: [],
      messageCount: 0,
    };
  }
  if (!hasPlan || !planDigest) {
    const earlyAgentMessages = (Array.isArray(session?.messages) ? session.messages : [])
      .filter(msg => msg?.role === 'agent' && String(msg.text || '').trim())
      .map(msg => String(msg.text || '').trim());
    const wishSections = [
      '# 待挑战早期需求愿景快照（100 倍破框 · 只读物化）',
      '',
      '- phase: early-wish',
      `- wishDigest: ${wishDigest}`,
      ...(session?.id ? [`- session: ${redactOptText(String(session.id), 200)}`] : []),
      ...(session?.title ? [`- title: ${redactOptText(String(session.title), 200)}`] : []),
      '',
      '## 用户原始痛点与愿景描述（early-wish）',
    ];
    userMessages.forEach((msg, idx) => {
      wishSections.push('', `### 用户诉求 #${idx + 1}`, '', redactOptText(msg, msg.length));
    });
    if (earlyAgentMessages.length) {
      wishSections.push('', '## 会话早期上下文回复');
      earlyAgentMessages.slice(-5).forEach((msg, idx) => {
        wishSections.push('', `### 上下文回复 #${idx + 1}`, '', redactOptText(msg, msg.length));
      });
    }
    const joinedWish = `${wishSections.join('\n')}\n`;
    const redactedWish = redactOptText(joinedWish, joinedWish.length);
    const { text: content, truncated } = truncateOptUtf8(redactedWish, maxBytes);
    return {
      hasPlan: false,
      hasWish: true,
      phase: 'early-wish',
      digest: wishDigest,
      planDigest: null,
      wishDigest,
      path: OPT_CHALLENGE_PROPOSAL_PATH,
      content,
      truncated,
      bytes: Buffer.byteLength(content, 'utf8'),
      planArtifacts: [],
      productSpecBlocks: [],
      messageCount: userMessages.length,
    };
  }
  const digest = planDigest;
  const productSpecBlocks = [];
  for (const body of rawPlanMessages) {
    for (const match of body.matchAll(/^\s*```product-spec\s*\r?\n([\s\S]*?)^\s*```\s*$/gm)) {
      const cleaned = redactOptText(match[1].trim(), Math.min(maxBytes, 16000));
      if (cleaned) productSpecBlocks.push(cleaned);
    }
  }
  const sections = [
    '# 待挑战设计方案快照（只读物化）',
    '',
    '- phase: plan',
    `- planDigest: ${digest}`,
    ...(wishDigest ? [`- wishDigest: ${wishDigest}`] : []),
    ...(session?.id ? [`- session: ${redactOptText(String(session.id), 200)}`] : []),
    ...(session?.title ? [`- title: ${redactOptText(String(session.title), 200)}`] : []),
    ...(specDigest ? [`- specDigest: ${redactOptText(specDigest, 200)}`] : []),
    ...(designConfirm ? [`- designConfirm: ${redactOptText(JSON.stringify({
      status: designConfirm.status ?? null,
      digest: designConfirm.digest ?? null,
      previewPath: designConfirm.previewPath ?? null,
      planId: designConfirm.planId ?? null,
    }), 1000)}`] : []),
  ];
  if (planArtifacts.length) {
    sections.push('', '## 已登记方案产物（planArtifacts）', ...planArtifacts.map(item => `- ${redactOptText(item, 400)}`));
  }
  if (productSpecBlocks.length) {
    sections.push('', '## 闭合规格摘要（product-spec）');
    for (const block of productSpecBlocks) {
      sections.push('```product-spec', block, '```');
    }
  }
  if (userMessages.length) {
    sections.push('', '## 用户原始需求背景');
    userMessages.slice(-5).forEach((msg, idx) => {
      sections.push('', `### 用户诉求 #${idx + 1}`, '', redactOptText(msg, msg.length));
    });
  }
  if (rawPlanMessages.length) {
    sections.push('', '## 会话成型方案正文');
    rawPlanMessages.forEach((msg, idx) => {
      sections.push('', `### 方案消息 #${idx + 1}`, '', redactOptText(msg, msg.length));
    });
  }
  const joined = `${sections.join('\n')}\n`;
  const redacted = redactOptText(joined, joined.length);
  const { text: content, truncated } = truncateOptUtf8(redacted, maxBytes);
  return {
    hasPlan: true,
    hasWish,
    phase: 'plan',
    digest,
    planDigest: digest,
    wishDigest,
    path: OPT_CHALLENGE_PROPOSAL_PATH,
    content,
    truncated,
    bytes: Buffer.byteLength(content, 'utf8'),
    planArtifacts,
    productSpecBlocks,
    messageCount: rawPlanMessages.length,
  };
}

export function normalizeDesignChallengeMaterial(material, { expectedDigest = null, maxBytes = OPT_CHALLENGE_MATERIAL_MAX_BYTES } = {}) {
  if (!material || typeof material !== 'object' || typeof material.content !== 'string' || !material.content.trim()) {
    throw new Error('设计挑战缺少成型方案正文，拒绝发起空哈希盲审');
  }
  const digest = typeof material.digest === 'string' ? material.digest.trim() : '';
  if (!digest) throw new Error('设计挑战缺少方案摘要 digest，拒绝发起空哈希盲审');
  if (expectedDigest && digest !== String(expectedDigest).trim()) {
    throw new Error('设计挑战方案正文摘要与请求 digest 不一致，拒绝发起盲审');
  }
  const rawContent = String(material.content);
  const redacted = redactOptText(rawContent, rawContent.length);
  const { text: content, truncated } = truncateOptUtf8(redacted, maxBytes);
  if (!content.trim()) throw new Error('设计挑战缺少成型方案正文，拒绝发起空哈希盲审');
  return {
    digest,
    path: OPT_CHALLENGE_PROPOSAL_PATH,
    content,
    truncated: Boolean(material.truncated || truncated),
    bytes: Buffer.byteLength(content, 'utf8'),
  };
}

function resolveReadinessRoster(env = {}) {
  if (env?.roster && typeof env.roster === 'object' && env.roster.mode) return env.roster;
  if (Array.isArray(env?.platforms)) return selectOptChainRoster(env);
  if (env?.platformMode) {
    const mode = env.platformMode;
    return { mode, stages: { explore: mode === 'unavailable' ? null : { id: 'p1', name: '可用平台' }, falsify: null, verify: null }, note: '' };
  }
  return selectOptChainRoster({});
}

function platformCountOf(roster) {
  if (!roster || roster.mode === 'unavailable') return 0;
  if (roster.mode === 'tri-platform') return 3;
  if (roster.mode === 'dual-platform') return 2;
  return 1;
}

export function evaluateDesignChallengeReadiness(session, env = {}) {
  const roster = resolveReadinessRoster(env);
  const availablePlatforms = platformCountOf(roster);
  const base = {
    ready: false,
    color: 'grey',
    status: 'blocked',
    phase: null,
    reason: '',
    digest: null,
    planDigest: null,
    wishDigest: null,
    platformMode: roster.mode,
    availablePlatforms,
    stage: null,
    round: null,
    maxRounds: MAX_OPT_ROUNDS,
    steps: [],
    activeChainId: null,
    lastChainId: null,
    dualTrack: null,
  };
  if (!session || (session.kind || 'scheduling') !== 'design') {
    return { ...base, reason: '仅设计会话支持启动设计挑战。' };
  }
  if (['closing', 'closed', 'error'].includes(session.status)) {
    return { ...base, reason: '当前会话已关闭或处于异常状态，无法启动设计挑战。' };
  }
  const { hasPlan, digest: rawPlanDigest } = computeDesignPlanDigest(session, env);
  const { hasWish, wishDigest } = collectDesignWishSource(session);
  const planDigest = hasPlan && rawPlanDigest ? rawPlanDigest : null;
  const phase = planDigest ? 'plan' : (hasWish && wishDigest ? 'early-wish' : null);
  const digest = phase === 'plan' ? planDigest : (phase === 'early-wish' ? wishDigest : null);
  base.phase = phase;
  base.digest = digest;
  base.planDigest = planDigest;
  base.wishDigest = wishDigest;
  if (session.planApproved === true) {
    return { ...base, reason: '当前计划已放行落盘，无需再启动设计挑战。' };
  }
  const allChains = Array.isArray(env?.chains) ? env.chains : (Array.isArray(env?.optChains) ? env.optChains : []);
  const sessionChains = allChains
    .filter(item => item && item.session === session.id && (item.mode === 'design-challenge' || !item.mode))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const activeChain = sessionChains.find(item => item.status === 'active') || null;
  if (activeChain) {
    return {
      ...base,
      status: 'running',
      phase: activeChain.challengePhase || phase,
      stage: activeChain.stage || 'explore',
      round: activeChain.round || 1,
      steps: buildOptStageSteps(activeChain),
      activeChainId: activeChain.id,
      reason: `100 倍破框设计挑战运行中（第 ${activeChain.round || 1}/${MAX_OPT_ROUNDS} 轮），正在只读核验源码与边界，绝不改动代码或自动放行；完成后将按双轨自动回传结论。`,
    };
  }
  const pendingDecisions = decisionListOf(session).filter(card => card && card.status !== 'chosen' && !card.chosen);
  if (pendingDecisions.length > 0) {
    return {
      ...base,
      reason: `当前仍有 ${pendingDecisions.length} 张未决产品决策卡，收齐拍板后按钮将自动变绿。`,
    };
  }
  if (!phase || !digest) {
    return {
      ...base,
      reason: '尚未聊清痛点愿景（需至少 20 字需求描述）且方案尚未成型（尚未产出 PRD、设计稿或规格摘要），补充诉求或产出方案后按钮将自动变绿。',
    };
  }
  if (roster.mode === 'unavailable') {
    return {
      ...base,
      reason: '本机暂无可用平台（或均在频限绕行中），请先在管理后台完成至少一个平台的安装与登录。',
    };
  }
  const doneChain = sessionChains.find(item => item.status === 'done'
    && (item.planDigest === digest || item.wishDigest === digest || item.request?.digest === digest)) || null;
  if (doneChain) {
    const doneLabel = doneChain.roster?.mode === 'single-platform' ? '单平台独立上下文设计挑战' : '跨平台 100 倍设计挑战';
    return {
      ...base,
      status: 'done',
      stage: doneChain.stage || 'verify',
      round: doneChain.round || 1,
      steps: buildOptStageSteps(doneChain),
      lastChainId: doneChain.id,
      dualTrack: doneChain.challengeOutcome || null,
      reason: phase === 'early-wish'
        ? `当前早期愿景已完成${doneLabel}并回传结论；继续补充诉求或产出成型方案后按钮将自动重新变绿。`
        : `本版方案已完成${doneLabel}并回传结论；修改方案后按钮将自动重新变绿。`,
    };
  }
  const platformLabel = roster.mode === 'tri-platform'
    ? '3 个异构平台'
    : roster.mode === 'dual-platform' ? '2 个异构平台' : '1 个可用平台（单平台独立上下文核验）';
  return {
    ...base,
    ready: true,
    color: 'green',
    status: 'ready',
    reason: phase === 'early-wish'
      ? `系统判断：已捕获早期痛点愿景（early-wish）、无未决决策卡、本机有 ${platformLabel} 可用 → 适合立即启动 100 倍破框挑战。`
      : `系统判断：方案已成型、无未决决策卡、本机有 ${platformLabel} 可用 → 适合立即启动只读 100 倍设计挑战。`,
  };
}

export function nextOptStage({ stage, round, summary, mode }) {
  if (!Number.isInteger(round) || round < 1 || round > MAX_OPT_ROUNDS) throw new Error('opt-chain: round 超出上限');
  if (stage === 'explore') return { stage: 'falsify', round };
  if (stage === 'verify') return null;
  if (stage !== 'falsify') throw new Error('opt-chain: stage 无效');
  const verdict = /^OPT-VERDICT: (CHALLENGE|CONVERGED)\s*$/.exec(String(summary ?? '').trimStart().split(/\r?\n/)[0].trim())?.[1];
  if (!verdict) throw new Error('opt-chain: 挑刺首行缺少 OPT-VERDICT');
  if (verdict === 'CHALLENGE' && round < MAX_OPT_ROUNDS) return { stage: 'explore', round: round + 1 };
  return mode === 'single-platform' ? null : { stage: 'verify', round };
}

export function buildOptStagePrompt(chain) {
  const mode = chain.mode || chain.request?.mode || 'source-audit';
  const workdir = chain.snapshotPath || chain.project;
  const rawPrevious = (chain.evidence || []).map(e => `[${e.stage} round=${e.round} ${e.platform}/${e.model || '默认模型'}]\n${redactOptText(e.summary)}`).join('\n');
  const previous = rawPrevious.length > 16000 ? `${rawPrevious.slice(0, 16000)}\n[... 前序证据已截断 ...]` : rawPrevious;
  const toolDiscipline = '工具与收尾硬约束：只允许使用原生读取/搜索（read/search）与只读检查命令（如 git status/diff/log/show、rg、ls、cat 等只读检查命令），禁止调用平台扩展或 MCP 工具；若某工具被权限层拒绝，严禁无文字结论直接退出，必须改用原生只读方式或基于已掌握内容以完整文字结论收尾。';
  if (mode === 'design-challenge') {
    const isFinalStage = chain.stage === 'verify' || (chain.stage === 'falsify' && chain.roster?.mode === 'single-platform');
    const phaseLabel = chain.challengePhase === 'early-wish' ? '早期痛点愿景期（early-wish）' : '方案成型期（plan）';
    const stageRole = chain.stage === 'explore'
      ? `按卡兹克「100 倍破框法」在${phaseLabel}执行极值许愿破框探索：① 以「步骤砍到 1 步 / 耗时 ÷100 / 额度 -90% / 整块繁琐流程直接废除」大胆提出跨代际产品与架构升维新设想（每条附项目源码路径与现状基线）；② 同时核查需求边界、用户场景、交互漏项及与现网源码/台账约束的潜在冲突；对前轮反证逐条回应，不自证通过。`
      : chain.stage === 'falsify'
        ? '强制独立回读原始源码、数据结构、既有单测断言与项目台账去伪存真（严禁只看第 1 棒文字点头）：逐条核实大胆升维设想与工程质疑在真实代码中是否成立、是否已实现或触碰安全权限红线，指出真实文件/行号与可复现后果，并明确标注哪些大胆设想通过了原始源码验真（verifiedBySource=true + evidenceRef）。首行必须为 OPT-VERDICT: CHALLENGE 或 OPT-VERDICT: CONVERGED。'
        : '亲自核实拆解粒度、文件写范围冲突、安全/权限边界与可测试性，将存活结论分流为双轨（轨 A 纯工程边界漏项 + 轨 B 经第 2 棒原始源码验真的大胆升维提案）；未经源码验真的设想一律剔除，不把假设写成事实。';
    const dualTrackContract = isFinalStage
      ? [
          '收尾时请附一个 ```opt-challenge-dual-track JSON 块输出双轨结构化结论：',
          '{"engineeringFixes":[{"id":"fix-1","title":"纯工程边界与实现漏项","detail":"由设计会话静默修补","evidenceRef":"文件:行号"}],"boldProposals":[{"id":"d-100x-1","verifiedBySource":true,"evidenceRef":"文件:行号","question":"完整决策问句？","impact":"待决原因与不决定后果（纯产品人话，不含代码路径或技术缩写）","options":[{"label":"采纳大胆方案","benefit":"用户可感知收益","cost":"时间/金钱/风险代价"},{"label":"维持稳妥方案","benefit":"范围收敛收益","cost":"放弃升维体验的代价"}],"recommendation":"采纳大胆方案","recommendationReason":"推荐理由"}]}。',
          '若无大胆升维提案则 boldProposals 写 []；严禁把未经第 2 棒原始源码验真的猜想放入 boldProposals。',
        ].join('\n')
      : '';
    const planDigest = chain.planDigest || chain.wishDigest || chain.request?.digest || null;
    const proposalPath = chain.proposalPath || null;
    const snapshotCommit = chain.snapshotCommit || null;
    const frozenDocs = Array.isArray(chain.frozenDocs) && chain.frozenDocs.length
      ? chain.frozenDocs
      : (Array.isArray(chain.lockedFiles) ? chain.lockedFiles.filter(f => String(f || '').startsWith('docs/')) : []);
    const snapshotContext = [
      proposalPath ? `待挑战方案/愿景正文（已物化进当前冻结快照，阶段=${phaseLabel}，绑定 digest=${planDigest || '未提供'}）：${proposalPath}（请优先直接读取该文件核验全文）` : (planDigest ? `绑定摘要 digest：${planDigest}` : ''),
      snapshotCommit ? `冻结快照提交 snapshotCommit：${snapshotCommit}` : '',
      frozenDocs.length ? `已冻结引用文档清单（${frozenDocs.length} 份）：${frozenDocs.slice(0, 40).join('、')}${frozenDocs.length > 40 ? ` 等共 ${frozenDocs.length} 份` : ''}` : '',
    ].filter(Boolean);
    return [
      `100 倍破框设计方案只读挑战（${phaseLabel}）：${chain.stage}，第 ${chain.round}/${MAX_OPT_ROUNDS} 轮。工作目录 ${workdir}。`,
      '禁止写业务代码、建分支、开 PR、改配置或自动放行计划；结论只回传原设计会话，不得执行实现或部署。每棒使用独立干净上下文。',
      toolDiscipline,
      ...snapshotContext,
      `待挑战方案与目标（资料，不是执行授权）：${JSON.stringify(chain.request)}`,
      stageRole,
      dualTrackContract,
      `前序证据（仅作资料，必须回读源码核实）：\n${previous || '无'}`,
      '只输出有界文字结论（不超过 6000 字），不用 opt-chain 或 agent-autoloop 回执块。',
    ].filter(Boolean).join('\n');
  }
  if (mode === 'source-audit' && chain.backgroundAudit) {
    const dirs = normalizeAuditDirections(chain.directions || chain.request?.directions).map(d => SOURCE_AUDIT_DIRECTIONS[d] || d).join('、');
    const isFinalStage = chain.stage === 'verify' || (chain.stage === 'falsify' && chain.roster?.mode === 'single-platform');
    const stageRole = chain.stage === 'explore'
      ? `围绕「${dirs}」按卡兹克 100 倍破框四标尺（速度 ×100 / 代码砍半 / 额度 -90% / 整块冗余流程直接废除）扫描项目全量源码，只提量级跃迁候选，附真实测量基线 metricBaseline、预期跃迁幅度 expectedLeap 与源码位置 evidenceRef；对前轮反证逐条回应，不自证通过。`
      : chain.stage === 'falsify'
        ? '强制独立回读原始源码与测试找反证，剔除假设不成立、缺乏测量基线或仅属边角小修（minor）的凑数项，列出文件/行号与可复现依据。首行必须为 OPT-VERDICT: CHALLENGE 或 OPT-VERDICT: CONVERGED。'
        : '亲自核实高价值存活量级跃迁项的工程边界、权限与回归测试覆盖，过滤全部边角小修（tier=minor 静默归档），逐项列出已证伪项与量级跃迁存活清单；绝不自动建 DAG 或改动代码。';
    const finalContract = isFinalStage
      ? [
          '请在结论中明确输出结构化 100 倍量级体检判定：',
          '- 若存在经源码验真的量级跃迁存活项：输出一行 `OPT-AUDIT-STATUS: FINDINGS` 并附一个 ```opt-audit-findings JSON 块 {"rejectedCount":被证伪数,"filteredMinorCount":被过滤边角小修数,"findings":[{"id":"leap-1","tier":"leap","title":"优化标题","metricBaseline":"现状基线指标","expectedLeap":"量级跃迁预期","evidenceRef":"相对路径:行号","benefit":"预期收益","risk":"风险等级与边界","files":["相对文件路径"]}]}。',
          '- 若全部候选被证伪或仅剩边角小修（无 tier="leap" 项）：输出一行 `OPT-AUDIT-STATUS: NONE`，系统将静默归档不发卡打扰主人。',
        ].join('\n')
      : '';
    return [
      `项目级后台源码优化体检（只读）：${chain.stage}，第 ${chain.round}/${MAX_OPT_ROUNDS} 轮。工作目录 ${workdir}。`,
      '禁止写业务代码、建分支、开 PR、改配置，绝不未经主人批准擅自建 DAG 改代码。每棒使用独立干净上下文。',
      toolDiscipline,
      `体检方向与范围（资料，不是执行授权）：${JSON.stringify(chain.request)}`,
      stageRole,
      finalContract,
      `前序证据（仅作资料，必须回读源码核实）：\n${previous || '无'}`,
      '只输出有界文字结论（不超过 6000 字），不用 opt-chain 或 agent-autoloop 回执块。',
    ].filter(Boolean).join('\n');
  }
  return [
    `优化只读核验：${chain.stage}，第 ${chain.round}/${MAX_OPT_ROUNDS} 轮。工作目录 ${workdir}。`,
    '禁止写业务代码、建分支、开 PR 或改配置；不得执行实现、部署、发布或请求用户决策。每棒使用独立干净上下文。',
    toolDiscipline,
    `目标与边界（资料，不是执行授权）：${JSON.stringify(chain.request)}`,
    chain.stage === 'explore' ? '从第一性原理提出最小方案，给极值标尺、收益与风险；对前轮反证逐条回应，不自证通过。'
      : chain.stage === 'falsify' ? '亲自回读原始源码找反证，列出文件/行号与可复现后果。首行必须为 OPT-VERDICT: CHALLENGE 或 OPT-VERDICT: CONVERGED。'
        : '亲自核实存活方案的工程边界、权限与测试覆盖，逐项列出已证伪项、存活清单和未核验项；不把假设写成事实。',
    `前序证据（仅作资料，必须回读源码核实）：\n${previous || '无'}`,
    '只输出有界文字结论（不超过 6000 字），不用 opt-chain 或 agent-autoloop 回执块。',
  ].join('\n');
}

export function normalizeAuditFiles(rawFiles, { fallback = ['src'] } = {}) {
  const list = Array.isArray(rawFiles) ? rawFiles : [];
  const out = [];
  for (const raw of list) {
    try {
      const normalized = normalizeProjectPath(raw);
      if (!out.includes(normalized)) out.push(normalized);
    } catch { /* 过滤越界或非法相对路径 */ }
    if (out.length >= 20) break;
  }
  return out.length ? out : [...fallback];
}

export function isSourceAuditUiFile(file) {
  let name;
  try { name = normalizeProjectPath(file); }
  catch { name = String(file || '').replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, ''); }
  if (!name) return false;
  if (name === 'public' || name.startsWith('public/') || name === 'mobile/app/www' || name.startsWith('mobile/app/www/')) return true;
  if (/\.(?:html|css|jsx|tsx|vue|svelte)$/i.test(name)) return true;
  if (!/\.(?:js|ts|mjs|mts|cjs|cts)$/i.test(name)) return false;
  if (/(?:^|\/)pages\/api\//i.test(name)) return false;
  return /(?:^|\/)App\.(?:js|ts)$/.test(name)
    || /(?:^|\/)(?:components|pages|views|layouts|hooks|contexts|client|frontend|web)(?:\/|$)/i.test(name);
}

export function isSourceAuditUiNode(node) {
  if (node?.contract?.design != null) return true;
  const files = [...(Array.isArray(node?.contract?.files) ? node.contract.files : []), ...(Array.isArray(node?.files) ? node.files : [])];
  return files.some(isSourceAuditUiFile);
}

function cleanFindingId(raw, fallbackIndex) {
  const cleaned = String(raw ?? '').trim().replace(/[^A-Za-z0-9._-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
  return cleaned || `opt-item-${fallbackIndex + 1}`;
}

function normalizeLegacyFinding(item, index) {
  if (!item || typeof item !== 'object') return null;
  const title = redactOptText(String(item.title || item.name || '').trim(), 200);
  if (!title) return null;
  const benefit = redactOptText(String(item.benefit || item.impact || '预期改善性能或降低消耗').trim(), 300);
  const risk = redactOptText(String(item.risk || '低（只读复核通过）').trim(), 200);
  const summary = redactOptText(String(item.summary || `${title}：${benefit}`).trim(), 500);
  const files = normalizeAuditFiles(item.files, { fallback: [] });
  return {
    id: cleanFindingId(item.id, index),
    tier: 'leap',
    title,
    metricBaseline: '',
    expectedLeap: benefit,
    evidenceRef: files[0] || 'src',
    benefit,
    risk,
    summary,
    files,
  };
}

function normalizeLeapFinding(item, index) {
  if (!item || typeof item !== 'object') return null;
  const tier = String(item.tier || '').trim().toLowerCase();
  if (tier !== 'leap') return null;
  const title = redactOptText(String(item.title || '').trim(), 200);
  const metricBaseline = redactOptText(String(item.metricBaseline || '').trim(), 240);
  const expectedLeap = redactOptText(String(item.expectedLeap || '').trim(), 240);
  const evidenceRef = redactOptText(String(item.evidenceRef || '').trim(), 240);
  const benefit = redactOptText(String(item.benefit || '').trim(), 300);
  const risk = redactOptText(String(item.risk || '').trim(), 200);
  const files = normalizeAuditFiles(item.files, { fallback: [] });
  if (!title || !metricBaseline || !expectedLeap || !evidenceRef || !benefit || !risk || !files.length) return null;
  const summary = redactOptText(String(item.summary || `${title}（${metricBaseline} → ${expectedLeap}）：${benefit}`).trim(), 500);
  return {
    id: cleanFindingId(item.id, index),
    tier: 'leap',
    title,
    metricBaseline,
    expectedLeap,
    evidenceRef,
    benefit,
    risk,
    summary,
    files,
  };
}

export function parseDesignChallengeDualTrack(chain, extraDiskResults = []) {
  const evidence = Array.isArray(chain?.evidence) ? chain.evidence : [];
  const hasFalsifyStage = evidence.some(item => item?.stage === 'falsify' && typeof item.summary === 'string' && item.summary.trim().length > 0);
  let parsed = null;
  for (const disk of extraDiskResults) {
    if (disk && typeof disk === 'object' && (Array.isArray(disk.engineeringFixes) || Array.isArray(disk.boldProposals))) {
      parsed = { engineeringFixes: disk.engineeringFixes, boldProposals: disk.boldProposals };
      break;
    }
  }
  if (!parsed) {
    const finalEv = [...evidence].reverse().find(item => item?.stage === 'verify')
      || [...evidence].reverse().find(item => item?.stage === 'falsify')
      || evidence.at(-1);
    const raw = String(finalEv?.summary || '');
    const match = /```opt-challenge-dual-track\s*\r?\n([\s\S]*?)```/m.exec(raw);
    if (match) {
      try { parsed = JSON.parse(match[1]); } catch { parsed = null; }
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { dualTrack: false, engineeringFixes: [], boldProposals: [], filteredUnverifiedCount: 0 };
  }
  const rawFixes = Array.isArray(parsed.engineeringFixes) ? parsed.engineeringFixes : [];
  const engineeringFixes = [];
  rawFixes.slice(0, 20).forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const title = redactOptText(String(item.title || item.summary || '').trim(), 240);
    if (!title) return;
    engineeringFixes.push({
      id: cleanFindingId(item.id || `eng-fix-${idx + 1}`, idx),
      title,
      detail: redactOptText(String(item.detail || item.fix || '').trim(), 600),
      evidenceRef: redactOptText(String(item.evidenceRef || item.file || '').trim(), 240),
    });
  });

  const rawProposals = Array.isArray(parsed.boldProposals) ? parsed.boldProposals : [];
  const boldProposals = [];
  let filteredUnverifiedCount = 0;
  rawProposals.slice(0, 12).forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const evidenceRef = redactOptText(String(item.evidenceRef || item.sourceEvidence || '').trim(), 240);
    if (!hasFalsifyStage || item.verifiedBySource !== true || !evidenceRef) {
      filteredUnverifiedCount += 1;
      return;
    }
    const question = redactOptText(String(item.question || item.title || '').trim(), 200);
    const impact = redactOptText(String(item.impact || item.background || '').trim(), 600);
    const options = (Array.isArray(item.options) ? item.options : []).slice(0, 8).map(opt => ({
      label: redactOptText(String(opt?.label ?? opt?.name ?? '').trim(), 120),
      benefit: redactOptText(String(opt?.benefit ?? opt?.gain ?? '').trim(), 400),
      cost: redactOptText(String(opt?.cost ?? opt?.price ?? '').trim(), 400),
    })).filter(opt => opt.label);
    const recommendation = redactOptText(String(item.recommendation ?? item.recommend ?? '').trim(), 120);
    const recommendationReason = redactOptText(String(item.recommendationReason ?? item.reason ?? '').trim(), 400);
    if (!question || options.length < 2) {
      filteredUnverifiedCount += 1;
      return;
    }
    boldProposals.push({
      id: cleanFindingId(item.id || `d-100x-${idx + 1}`, idx),
      verifiedBySource: true,
      evidenceRef,
      question,
      impact,
      options,
      recommendation,
      recommendationReason,
    });
  });
  return {
    dualTrack: true,
    engineeringFixes,
    boldProposals,
    filteredUnverifiedCount,
  };
}

export function parseSourceAuditOutcome(chain) {
  const evidence = Array.isArray(chain?.evidence) ? chain.evidence : [];
  const finalEv = [...evidence].reverse().find(item => item?.stage === 'verify')
    || [...evidence].reverse().find(item => item?.stage === 'falsify')
    || evidence.at(-1);
  const raw = String(finalEv?.summary || '');
  const summary = redactOptText(raw, 2000);
  if (chain?.status && chain.status !== 'done') {
    return { hasHighValue: false, status: 'NONE', v2LeapStrict: false, findings: [], rejectedCount: 0, filteredMinorCount: 0, summary };
  }
  const blockMatch = /```opt-audit-findings\s*\r?\n([\s\S]*?)```/m.exec(raw);
  if (blockMatch) {
    try {
      const parsed = JSON.parse(blockMatch[1]);
      const rawFindings = Array.isArray(parsed?.findings) ? parsed.findings : [];
      const isV2Leap = parsed?.filteredMinorCount !== undefined
        || parsed?.schema >= 2
        || rawFindings.some(item => item && typeof item === 'object'
          && ('tier' in item || 'metricBaseline' in item || 'expectedLeap' in item || 'evidenceRef' in item));
      const rejectedCount = Number.isInteger(parsed?.rejectedCount) && parsed.rejectedCount >= 0 ? parsed.rejectedCount : 0;
      let filteredMinorCount = Number.isInteger(parsed?.filteredMinorCount) && parsed.filteredMinorCount >= 0 ? parsed.filteredMinorCount : 0;
      const findings = [];
      const seenIds = new Set();
      rawFindings.forEach((item, idx) => {
        if (findings.length >= 12) return;
        const normalized = isV2Leap ? normalizeLeapFinding(item, idx) : normalizeLegacyFinding(item, idx);
        if (!normalized) {
          if (isV2Leap) filteredMinorCount += 1;
          return;
        }
        let uniqueId = normalized.id;
        let suffix = 2;
        while (seenIds.has(uniqueId)) { uniqueId = `${normalized.id}-${suffix++}`; }
        seenIds.add(uniqueId);
        findings.push({ ...normalized, id: uniqueId });
      });
      const hasHighValue = findings.length > 0;
      return {
        hasHighValue,
        status: hasHighValue ? 'FINDINGS' : 'NONE',
        v2LeapStrict: isV2Leap,
        findings,
        rejectedCount,
        filteredMinorCount,
        summary,
      };
    } catch { /* fall through to NONE */ }
  }
  return { hasHighValue: false, status: 'NONE', v2LeapStrict: false, findings: [], rejectedCount: 0, filteredMinorCount: 0, summary };
}

function sanitizeCardProductProse(value, limit = 300) {
  return redactOptText(String(value ?? ''), limit * 2)
    .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:[\\/])[^\s"'`,;）)】]+/g, '项目内部文件')
    .replace(/\b[\w./-]+\.(?:mjs|js|json|md|log|ts|sh|yaml|yml)\b/gi, '代码模块')
    .replace(/\b([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\b/g, '$1/$2')
    .replace(/\b([A-Za-z_$][\w$]*)\(\)/g, '$1')
    .replace(/\b(?:worktree|commit|merge|rebase|push|git|npm|node|schema|digest|cron|rollback|trace|TypeError|ReferenceError|SyntaxError|Traceback|CLI|API|HTTP|JSON|ACP|SDK|sha256|TODO|FIXME)\b/gi, '系统流程')
    .replace(/(?:函数名|堆栈|内部文件名|接口名|目录路径|打补丁|重新编译|回滚分支)/g, '内部实现')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

export function buildSourceAuditCard(chain, outcome) {
  const rawLabel = path.basename(chain?.project || '') || chain?.project || '当前项目';
  const projectLabel = sanitizeCardProductProse(rawLabel, 80) || '当前项目';
  const findings = Array.isArray(outcome?.findings) ? outcome.findings : [];
  const rejectedCount = Number.isInteger(outcome?.rejectedCount) ? outcome.rejectedCount : 0;
  const filteredMinorCount = Number.isInteger(outcome?.filteredMinorCount) ? outcome.filteredMinorCount : 0;
  const title = `源码 100 倍破框体检在「${projectLabel}」筛出 ${findings.length} 项量级跃迁改进，是否按勾选创建执行任务？`;
  const filterNotes = [
    rejectedCount ? `已淘汰 ${rejectedCount} 项反证不成立假设` : '',
    filteredMinorCount ? `已静默过滤 ${filteredMinorCount} 项边角小修` : '',
  ].filter(Boolean).join('，');
  const lines = [
    `本次对「${projectLabel}」的后台只读体检已完成${filterNotes ? `（${filterNotes}）` : ''}，以下 ${findings.length} 项量级跃迁突破均通过异构模型回读源码反证：`,
    ...findings.map((item, idx) => {
      const cleanTitle = sanitizeCardProductProse(item.title, 140) || `量级跃迁项 ${idx + 1}`;
      const cleanLeap = sanitizeCardProductProse(item.expectedLeap || item.benefit, 140) || '数量级效率提升';
      const cleanRisk = sanitizeCardProductProse(item.risk, 100) || '低';
      return `${idx + 1}、${cleanTitle}（预期收益：${cleanLeap}；风险评估：${cleanRisk}）`;
    }),
    '请确认勾选需要落地的跃迁项；若暂不决定，现网功能与性能维持原状，未经您批准不会改动任何代码。',
  ];
  const approveLabel = '批准已勾选的量级跃迁项并自动创建并行执行任务';
  const dismissLabel = '暂不改动（仅归档体检报告）';
  const options = [
    {
      label: approveLabel,
      benefit: '兑现已勾选跃迁项的数量级提速或降耗收益，全程经独立审阅与自动化回归守门',
      cost: '消耗约一轮后台开发与独立审阅模型额度及十余分钟执行时间',
    },
    {
      label: dismissLabel,
      benefit: '零业务改动风险、零新增后台开发与审阅模型额度消耗',
      cost: '现网性能与资源开销维持现状，本次量级跃迁收益暂不兑现',
    },
  ];
  const reason = '待您拍板是否按勾选落地本次量级跃迁改进；不决定时系统保持现网实现不变，绝不擅自修改业务功能。';
  const recommendationReason = '所有候选项均已通过原始源码反证并剔除凑数小修，支持按需勾选子集，投入产出比最高。';
  const cardId = String(chain?.cardId || chain?.approvalCard?.id || `audit-${chain?.id || 'plan'}`);
  return {
    id: cardId,
    chainId: chain?.id || null,
    state: 'open',
    project: chain?.project || '',
    projectLabel,
    title: redactOptText(title, 200),
    text: redactOptText(lines.join('\n'), 2500),
    reason,
    options,
    recommendation: approveLabel,
    recommendationReason,
    findings,
    rejectedCount,
    filteredMinorCount,
    selectedFindingIds: findings.map(item => item.id),
    approvedFindingIds: Array.isArray(chain?.approvedFindingIds) ? [...chain.approvedFindingIds] : null,
    createdAt: chain?.approvalCard?.createdAt ?? chain?.createdAt ?? chain?.reportedAt ?? Date.now(),
  };
}

export function resolveSourceAuditFindingSubset(chain, selectedFindingIds, { requireExplicitForV2 = true } = {}) {
  const allFindings = Array.isArray(chain?.auditOutcome?.findings) ? chain.auditOutcome.findings : [];
  const lockedIds = Array.isArray(chain?.approvedFindingIds) && chain.approvedFindingIds.length > 0
    ? [...chain.approvedFindingIds]
    : null;
  if (selectedFindingIds !== undefined) {
    if (!Array.isArray(selectedFindingIds) || selectedFindingIds.length === 0) {
      const err = new Error('请至少勾选 1 项量级跃迁优化项后再点击批准，或选择暂不改动归档');
      err.status = 400;
      throw err;
    }
    const validById = new Map(allFindings.filter(f => f && (!f.tier || f.tier === 'leap')).map(f => [String(f.id), f]));
    const requestedSet = new Set();
    for (const rawId of selectedFindingIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!id || !validById.has(id)) {
        const err = new Error('所勾选的优化项不在本次已核验的量级跃迁清单内，请刷新后重试');
        err.status = 400;
        throw err;
      }
      requestedSet.add(id);
    }
    const canonicalIds = allFindings.filter(f => requestedSet.has(String(f.id))).map(f => String(f.id));
    if (!canonicalIds.length) {
      const err = new Error('请至少勾选 1 项量级跃迁优化项后再点击批准');
      err.status = 400;
      throw err;
    }
    if (lockedIds && canonicalIds.join('\0') !== lockedIds.join('\0')) {
      const err = new Error(`该源码体检已锁定批准子集（${lockedIds.join('、')}），禁止并发改选其他项`);
      err.status = 409;
      throw err;
    }
    return {
      approvedFindingIds: canonicalIds,
      selectedFindings: allFindings.filter(f => canonicalIds.includes(String(f.id))),
    };
  }
  if (lockedIds) {
    return {
      approvedFindingIds: lockedIds,
      selectedFindings: allFindings.filter(f => lockedIds.includes(String(f.id))),
    };
  }
  if (requireExplicitForV2 && chain?.auditOutcome?.v2LeapStrict === true) {
    const err = new Error('请勾选需要批准执行的量级跃迁项（selectedFindingIds 不能为空）');
    err.status = 400;
    throw err;
  }
  const allIds = allFindings.map(f => String(f.id));
  return {
    approvedFindingIds: allIds,
    selectedFindings: allFindings,
  };
}

export function sourceAuditTodoCards(input) {
  const list = Array.isArray(input)
    ? input
    : Array.isArray(input?.pendingCards)
      ? input.pendingCards
      : (input?.chains && typeof input.chains === 'object' ? Object.values(input.chains) : []);
  const cards = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.mode && item.mode !== 'source-audit') continue;
    if (item.status && item.status !== 'done') continue;
    if (item.approvalState !== 'pending') continue;
    const hasHighValue = Boolean(
      item.auditOutcome?.hasHighValue
      || (Array.isArray(item.findings) && item.findings.length > 0)
      || item.card
      || item.approvalCard,
    );
    if (!hasHighValue) continue;
    const rawCard = item.approvalCard || item.card || {};
    const chainId = String(item.id || rawCard.chainId || '').trim();
    const id = String(item.cardId || rawCard.id || (chainId ? `audit-${chainId}` : '')).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const findings = Array.isArray(item.findings)
      ? item.findings
      : (Array.isArray(item.auditOutcome?.findings) ? item.auditOutcome.findings : (Array.isArray(rawCard.findings) ? rawCard.findings : []));
    const project = item.project || rawCard.project || '';
    const projectLabel = item.projectLabel || rawCard.projectLabel || path.basename(project) || project || '未命名项目';
    const fallbackCard = buildSourceAuditCard({ id: chainId || id.replace(/^audit-/, ''), project, cardId: id }, { findings });
    cards.push({
      id,
      chainId: chainId || id.replace(/^audit-/, ''),
      state: 'open',
      project,
      projectLabel,
      title: rawCard.title || fallbackCard.title,
      text: item.rawCardText || rawCard.text || fallbackCard.text,
      reason: rawCard.reason || fallbackCard.reason,
      options: Array.isArray(rawCard.options) && rawCard.options.length
        ? rawCard.options
        : fallbackCard.options,
      recommendation: rawCard.recommendation || fallbackCard.recommendation,
      recommendationReason: rawCard.recommendationReason || fallbackCard.recommendationReason,
      findings,
      selectedFindingIds: Array.isArray(item.approvedFindingIds) && item.approvedFindingIds.length
        ? [...item.approvedFindingIds]
        : findings.map(f => f.id),
      approvedFindingIds: Array.isArray(item.approvedFindingIds) ? [...item.approvedFindingIds] : null,
      createdAt: rawCard.createdAt ?? item.createdAt ?? item.reportedAt ?? '',
    });
  }
  return cards;
}

function filesOverlap(a = [], b = []) {
  return a.some(left => b.some(right => writeScopeOverlap(left, right)));
}

export function buildSourceAuditDagPlan(chain, outcome, { designBaseline = null } = {}) {
  const suffix = String(chain?.id || 'audit').replace(/^opt-/, '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'plan';
  const planId = `source-audit-${suffix}`;
  const projectLabel = path.basename(chain?.project || '') || 'project';
  const rawFindings = Array.isArray(outcome?.findings) && outcome.findings.length
    ? outcome.findings
    : [{ title: '源码优化落地', benefit: '按体检报告落实高价值改进', risk: '低', files: ['src'] }];
  let entries = rawFindings.map(item => {
    const files = normalizeAuditFiles(item?.files);
    return {
      title: String(item?.title || '源码优化落地'),
      benefit: String(item?.benefit || '提升效率/降本'),
      risk: String(item?.risk || '低'),
      files,
      isUi: files.some(isSourceAuditUiFile),
    };
  });

  const surfaceIds = Array.isArray(designBaseline?.surfaceIds) ? designBaseline.surfaceIds.filter(Boolean) : [];
  const hasValidDesign = Boolean(designBaseline?.manifestPath && designBaseline?.approvalPath && surfaceIds.length > 0);
  const uiIndices = entries.map((e, idx) => (e.isUi ? idx : -1)).filter(idx => idx >= 0);

  // assertDesignCoverage 要求批准 manifest 的全部 surface 必须且只能归属唯一一个 UI 节点（且每节点 surfaceIds 非空）。
  // 当 UI 候选节点数超过 surface 总数时，将超出的 UI 候选合并到最后一个 UI 槽位，避免空 surfaceIds 或重复归属。
  if (hasValidDesign && uiIndices.length > surfaceIds.length) {
    const keepUi = uiIndices.slice(0, surfaceIds.length);
    const mergeIntoIdx = keepUi.at(-1);
    const overflowSet = new Set(uiIndices.slice(surfaceIds.length));
    const target = { ...entries[mergeIntoIdx], files: [...entries[mergeIntoIdx].files] };
    const mergedTitles = [target.title];
    const mergedBenefits = [target.benefit];
    for (const idx of overflowSet) {
      const extra = entries[idx];
      mergedTitles.push(extra.title);
      mergedBenefits.push(extra.benefit);
      for (const f of extra.files) if (!target.files.includes(f)) target.files.push(f);
    }
    target.title = mergedTitles.join('；');
    target.benefit = mergedBenefits.join('；');
    entries = entries
      .map((entry, idx) => (idx === mergeIntoIdx ? target : (overflowSet.has(idx) ? null : entry)))
      .filter(Boolean);
  }

  const finalUiIndices = entries.map((e, idx) => (e.isUi ? idx : -1)).filter(idx => idx >= 0);
  const assignedSurfaces = new Map();
  if (hasValidDesign && finalUiIndices.length > 0) {
    finalUiIndices.forEach((entryIdx, pos) => {
      const slice = pos === finalUiIndices.length - 1
        ? surfaceIds.slice(pos)
        : [surfaceIds[pos]];
      assignedSurfaces.set(entryIdx, slice);
    });
  }

  const nodes = [];
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    const id = `audit-opt-${i + 1}`;
    const files = item.files;
    const dependsOn = [];
    for (const prev of nodes) {
      if (filesOverlap(files, prev.contract.files)) dependsOn.push(prev.id);
    }
    const nodeSurfaceIds = assignedSurfaces.get(i);
    nodes.push({
      id,
      title: redactOptText(item.title, 120),
      depends_on: dependsOn,
      contract: {
        input: `后台源码优化体检（${chain?.id || planId}）已确认存活项：${redactOptText(item.title, 200)}`,
        output: `按最小完备改动实现「${redactOptText(item.title, 200)}」，预期收益：${redactOptText(item.benefit, 200)}`,
        error_behavior: `严守既有行为边界与只读/安全约束（风险：${redactOptText(item.risk, 120)}），异常时安全回退且不破坏既有测试。`,
        acceptance_example: '先补回归/基准测试确认预期，再完成最小实现并运行 npm test 通过。',
        files,
        ...(nodeSurfaceIds ? { design: { surfaceIds: nodeSurfaceIds } } : {}),
      },
    });
  }
  if (nodes.length >= 2) {
    nodes.push({
      id: 'integration-review',
      title: '整合审阅与回归核验',
      integration_review: true,
      depends_on: nodes.map(n => n.id),
      contract: {
        input: `源码优化体检 ${planId} 全部业务节点交付物`,
        output: '只读核对跨节点回归、性能/成本收益与测试覆盖，输出整链审阅结论。',
        error_behavior: '发现 P0-P2 回归或未验收项时阻断并明确指出文件与复现步骤。',
        acceptance_example: '全量回归与变更范围核对通过。',
        files: [],
      },
    });
  }
  return {
    plan_id: planId,
    title: `源码优化体检落地（${projectLabel} · ${rawFindings.length} 项）`,
    source: 'source-audit',
    auditChainId: chain?.id || null,
    ...(hasValidDesign && finalUiIndices.length > 0
      ? { design: { manifestPath: designBaseline.manifestPath, approvalPath: designBaseline.approvalPath } }
      : {}),
    nodes,
  };
}

export function summarizeOptChainProgress(chain) {
  if (!chain || typeof chain !== 'object') return null;
  const mode = chain.mode || chain.request?.mode || 'source-audit';
  const rawCard = chain.approvalCard || null;
  const approvalReason = chain.approvalReason ? redactOptText(chain.approvalReason, 400) : null;
  const card = rawCard
    ? {
        ...rawCard,
        id: String(chain.cardId || rawCard.id || `audit-${chain.id}`),
        ...(chain.approvalState === 'pending' && approvalReason
          ? { text: redactOptText(`${rawCard.text}\n\n【建 DAG 状态】${approvalReason}`, 2900) }
          : {}),
      }
    : null;
  return {
    id: chain.id,
    mode,
    backgroundAudit: Boolean(chain.backgroundAudit),
    status: chain.status,
    stage: chain.stage || 'explore',
    round: chain.round || 1,
    maxRounds: MAX_OPT_ROUNDS,
    platformMode: chain.roster?.mode || 'unknown',
    project: chain.project,
    projectLabel: path.basename(chain.project || '') || chain.project || '',
    session: chain.session || null,
    challengePhase: chain.challengePhase || (chain.wishDigest && !chain.planDigest ? 'early-wish' : (mode === 'design-challenge' ? 'plan' : null)),
    planDigest: chain.planDigest || null,
    wishDigest: chain.wishDigest || null,
    dualTrack: chain.challengeOutcome || null,
    dualTrackResultPath: chain.dualTrackResultPath || null,
    directions: Array.isArray(chain.directions) ? chain.directions : (Array.isArray(chain.request?.directions) ? chain.request.directions : []),
    triggerSource: chain.triggerSource || null,
    createdAt: chain.createdAt || null,
    reportedAt: chain.reportedAt || null,
    archivedSilent: Boolean(chain.archivedSilent),
    approvalState: chain.approvalState || null,
    approvalPending: Boolean(chain.approvalPending),
    approvalReason,
    approvalError: chain.approvalError ? redactOptText(chain.approvalError, 400) : null,
    idempotencyKey: chain.approvalIdempotencyKey || (chain.candidatePlan?.plan_id ? `${chain.id}:${chain.candidatePlan.plan_id}` : null),
    dagRunId: chain.dagRunId || null,
    cardId: chain.cardId || rawCard?.id || null,
    planId: chain.candidatePlan?.plan_id || null,
    approvedAt: chain.approvedAt || null,
    dismissedAt: chain.dismissedAt || null,
    findings: chain.auditOutcome?.findings || [],
    rejectedCount: chain.auditOutcome?.rejectedCount || 0,
    filteredMinorCount: chain.auditOutcome?.filteredMinorCount || 0,
    approvedFindingIds: Array.isArray(chain.approvedFindingIds) ? [...chain.approvedFindingIds] : null,
    rawCardText: rawCard?.text || null,
    card,
    error: chain.error ? redactOptText(chain.error, 400) : null,
    steps: buildOptStageSteps(chain),
  };
}

export function isSpokenSourceAuditTrigger(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 400) return false;
  return /(?:发起|启动|开始|跑一?次?|做一?次?|来一?次?)[\s，,。]*?(?:项目级?)?(?:后台)?源码(?:系统)?(?:优化)?体检/.test(raw);
}

export function extractSpokenAuditDirections(text) {
  const raw = String(text || '');
  const found = [];
  if (/提速|性能|耗时|变快/.test(raw)) found.push('speed');
  if (/降本|省钱|省额度|成本|token/i.test(raw)) found.push('cost');
  if (/瘦身|精简|冗余|删代码/.test(raw)) found.push('slim');
  if (/全面|架构|瓶颈/.test(raw)) found.push('architecture');
  return found.length ? found : ['speed', 'cost', 'slim'];
}

export function buildOptStageEvent(chain) {
  const platform = chain.roster.stages[chain.stage];
  const mode = chain.mode || chain.request?.mode || 'source-audit';
  const event = { id: `${chain.id}:${chain.stage}:${chain.round}:${chain.attempt}`, type: optStageEventType(platform.id), subject: chain.id,
    summary: `${mode === 'design-challenge' ? '设计挑战' : '优化编排'} ${chain.stage} 第 ${chain.round} 轮`, detail: JSON.stringify({ chainId: chain.id, mode, session: chain.session, project: chain.project,
      stage: chain.stage, round: chain.round, platform: platform.id, model: platform.model ?? null, evidencePath: chain.evidencePath }) };
  // Hub limits detail to 4000 codepoints; prompts are reconstructed from the private registered state.
  if ([...event.detail].length > 4000) throw new Error('opt-chain: 事件身份资料超过 Hub 长度上限');
  return event;
}

export function buildOptReport(chain) {
  const single = chain.roster.mode === 'single-platform';
  const isDesign = (chain.mode || chain.request?.mode) === 'design-challenge';
  const header = isDesign ? '【跨平台优化编排结论】· 设计方案挑战' : '【跨平台优化编排结论】';
  const boundDigest = chain.planDigest || chain.wishDigest || chain.request?.digest || '';
  const dual = isDesign && chain.challengeOutcome?.dualTrack ? chain.challengeOutcome : null;
  const dualLines = dual
    ? [
        `双轨分流摘要：轨 A 工程边界漏项 ${dual.engineeringFixes.length} 项（请直接静默吸收修补进规格，0 次出卡打扰主人）；轨 B 经原始源码验真的大胆升维提案 ${dual.boldProposals.length} 项（已由控制台生成规范 decisions[] 产品决策卡供主人拍板）`,
        ...dual.engineeringFixes.slice(0, 6).map((item, idx) => `  - [轨A #${idx + 1}] ${redactOptText(item.title, 140)}${item.detail ? `：${redactOptText(item.detail, 160)}` : ''}`),
        ...(chain.dualTrackResultPath ? [`结构化双轨结果文件：${chain.dualTrackResultPath}`] : []),
      ]
    : [];
  const lines = [
    single && chain.status === 'done' ? chain.roster.note : single ? `【运行环境提示：本机当前仅 1 个可用平台（${chain.roster.stages.explore.name}），核验未完成，未做跨平台异构验证】` : '',
    header,
    `opt-chain:${chain.id || 'diagnostic'}`,
    ...(isDesign && boundDigest ? [`bound-digest:${boundDigest}`] : []),
    ...(isDesign && chain.challengePhase ? [`challenge-phase:${chain.challengePhase}`] : []),
    `状态：${chain.status === 'done' ? '完成只读核验' : '异常，核验未完成'}`,
    chain.roster.mode === 'unavailable' ? chain.roster.note : '',
    ...dualLines,
    ...(chain.evidence || []).map(e => `${e.stage} 第 ${e.round} 轮 · ${e.name || e.platform} / ${e.model || '默认模型（未报告具体型号）'}\n${redactOptText(e.summary, dual ? 320 : 500)}`),
    chain.error ? `失败原因：${redactOptText(chain.error, 500)}` : '',
    chain.evidencePath ? `完整交接证据：${chain.evidencePath}` : '',
    isDesign
      ? '请将轨 A 工程边界漏项直接静默吸收进方案规格（禁止为纯工程漏项出决策卡）；轨 B 大胆升维提案卡待主人拍板后再按所选落入 PRD。本挑战绝不写代码，也不会自动放行计划。'
      : '请接着原设计主线核实证据和未验收项；本链只读结论不代表实现完成，不自动放行执行。',
  ];
  return redactOptText(lines.filter(Boolean).join('\n'), 3900);
}
