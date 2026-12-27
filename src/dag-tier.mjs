// DAG 节点模型档位（无模型、纯逻辑 + 只读开关）：成本优先，按风险与不确定性给出 light / standard / heavy。
// 档位 → 具体执行者/模型由 Hub 规则决定（事件类型 dag.<slug>.<role>.<tier>）；本模块不认识任何模型名。
// 2026-12-27 模型分档重定：保持 TIERS=[light,standard,heavy] 绝不自动进 xhigh；取消按文件数推档；
// 精确豁免 docs/fix-ledger.jsonl 并补齐控制面安全文件底线；整合审阅改由全链风险事实定档。
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const TIERS = ['light', 'standard', 'heavy'];
export const TIER_FILE = 'platform-models.json';
export const HEAVY_REASON_CODES = [
  'security-boundary',
  'funds-or-privacy',
  'data-migration-or-consistency',
  'concurrency-recovery',
  'cross-system-protocol',
  'unknown-root-cause',
  'failed-standard-approach',
];
const HEAVY_REASON_SET = new Set(HEAVY_REASON_CODES);

const RISKS = new Set(['funds', 'data', 'security']);
export const SENSITIVE_CONTROL_FILES = new Set([
  'src/session-permission.mjs',
  'src/protected-push.mjs',
  'src/git-safe.mjs',
  'src/review-claim.mjs',
  'src/service-restart.mjs',
]);
const EXEMPT_SENSITIVE_FILES = new Set(['docs/fix-ledger.jsonl']);
// 按词边界匹配敏感路径，避免 author→auth 之类误判；驼峰先拆成 kebab 再匹配（paymentService → payment-service）。
const SENSITIVE_PATH = /(^|[/._-])(pay(ment)?s?|billing|invoices?|ledger|funds?|wallets?|accounts?|accounting|refunds?|checkout|transactions?|auth|oauth|authentication|authoriz\w*|login|passwords?|secrets?|credentials?|crypto|migrations?|schema|db)([/._-]|$)|\.sql$|(^|\/)\.env(\.|$)/i;
const normalizePath = file => String(file || '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
const kebab = file => String(file).replace(/([a-z0-9])([A-Z])/g, '$1-$2');

const rank = tier => TIERS.indexOf(tier);
const atLeast = (tier, floor) => (rank(tier) < rank(floor) ? floor : tier);

export function bumpTier(tier, steps = 0) {
  const start = Math.max(0, rank(tier));
  return TIERS[Math.min(TIERS.length - 1, start + Math.max(0, Number(steps) || 0))];
}

export function isSensitiveFile(file) {
  const norm = normalizePath(file);
  if (!norm || EXEMPT_SENSITIVE_FILES.has(norm)) return false;
  if (SENSITIVE_CONTROL_FILES.has(norm)) return true;
  return SENSITIVE_PATH.test(kebab(norm));
}

export function isSensitiveNode(node) {
  const risk = Array.isArray(node?.risk) ? node.risk : node?.risk ? [node.risk] : [];
  if (risk.some(item => RISKS.has(String(item)))) return true;
  const files = [...(node?.contract?.files || []), ...(node?.files || [])];
  return files.some(isSensitiveFile);
}

export function validHeavyReasons(target) {
  const list = Array.isArray(target?.heavyReasons) ? target.heavyReasons : Array.isArray(target) ? target : [];
  return [...new Set(list.map(item => String(item || '').trim()).filter(code => HEAVY_REASON_SET.has(code)))];
}

// 整合审阅节点：文件列表固定为空、以 dev 角色派发。
export const isIntegrationReview = node => node?.id === 'integration-review' || Boolean(node?.integration_review);

function chainTopology(businessNodes, irNode) {
  const byId = new Map(businessNodes.map(n => [n.id, n]));
  const depthOf = new Map();
  const visiting = new Set();
  const depth = id => {
    if (depthOf.has(id)) return depthOf.get(id);
    if (visiting.has(id)) return 1;
    visiting.add(id);
    const node = byId.get(id);
    const deps = (node?.depends_on || []).filter(d => byId.has(d));
    const value = deps.length ? 1 + Math.max(...deps.map(depth)) : 1;
    visiting.delete(id);
    depthOf.set(id, value);
    return value;
  };
  const waves = new Map();
  let maxDepth = 0;
  for (const node of businessNodes) {
    const d = depth(node.id);
    maxDepth = Math.max(maxDepth, d);
    waves.set(d, (waves.get(d) || 0) + 1);
  }
  const parallelWaveCount = [...waves.values()].filter(count => count >= 2).length;
  const maxWaveWidth = waves.size ? Math.max(...waves.values()) : 0;
  const irDeps = Array.isArray(irNode?.depends_on) ? irNode.depends_on.filter(d => byId.has(d)).length : 0;
  const maxBusinessFanIn = businessNodes.reduce((max, n) => Math.max(max, (n.depends_on || []).filter(d => byId.has(d)).length), 0);
  const convergenceCount = Math.max(irDeps, maxBusinessFanIn);
  return { maxDepth, parallelWaveCount, maxWaveWidth, convergenceCount };
}

// 整合审阅全链事实定档：输入为全链真实事实（敏感边界、合法 heavyReasons、依赖汇聚与并行波、
// 共享契约/跨端交互声明、实际换打法证据），绝不简单继承业务节点历史 complexity: heavy 标签；
// 未声明是否含共享契约时保守按 standard。
export function resolveIntegrationReviewTier(plan = null, chainFacts = {}) {
  const facts = chainFacts && typeof chainFacts === 'object' ? chainFacts : {};
  const allNodes = Array.isArray(plan) ? plan : Array.isArray(plan?.nodes) ? plan.nodes : [];
  const businessNodes = allNodes.filter(n => n && n.id !== '__root__' && !isIntegrationReview(n));
  const irNode = allNodes.find(n => n && isIntegrationReview(n)) || null;

  // 1. 敏感边界（任意业务节点、整合审阅或实际触达文件）→ heavy
  if (facts.sensitive === true
    || (Array.isArray(facts.touchedFiles) && facts.touchedFiles.some(isSensitiveFile))
    || businessNodes.some(isSensitiveNode)
    || (irNode && isSensitiveNode(irNode))) {
    return 'heavy';
  }

  // 2. 合法 heavyReasons（不采信无理由的历史 complexity: heavy）→ heavy
  if (validHeavyReasons(facts).length > 0
    || (irNode && validHeavyReasons(irNode).length > 0)
    || businessNodes.some(n => validHeavyReasons(n).length > 0)) {
    return 'heavy';
  }

  // 3. 实际换打法证据（含能力升档、多次换打法或显式 hadApproachChange）→ heavy
  const approachChanges = Array.isArray(facts.approachChanges) ? facts.approachChanges : [];
  const hasCapabilityOrMultiApproach = facts.hadApproachChange === true
    || Number(facts.approachChangeCount) >= 2
    || approachChanges.length >= 2
    || approachChanges.some(c => !c?.failureCategory || c.failureCategory === 'capability_gap' || Number(c?.tierBump) > 0);
  if (hasCapabilityOrMultiApproach) return 'heavy';

  // 4. 共享契约 / 跨端交互声明 + 依赖汇聚与并行波拓扑
  const sharedContract = facts.sharedContract ?? irNode?.sharedContract ?? plan?.sharedContract;
  const uiNodesCount = businessNodes.filter(n => n?.contract?.design != null).length;
  const crossSurface = facts.crossSurface ?? facts.crossEnd ?? irNode?.crossSurface ?? plan?.crossSurface
    ?? ((plan?.designBaseline && uiNodesCount >= 2) ? true : undefined);
  const hasSharedOrCross = sharedContract === true || crossSurface === true;

  const topo = chainTopology(businessNodes, irNode);
  const parallelWaves = Number.isFinite(Number(facts.parallelWaves))
    ? Number(facts.parallelWaves)
    : Array.isArray(facts.parallelWaves) ? facts.parallelWaves.length : topo.parallelWaveCount;
  const convergence = Number.isFinite(Number(facts.convergenceCount))
    ? Number(facts.convergenceCount)
    : topo.convergenceCount;

  if (hasSharedOrCross && (convergence >= 3 || parallelWaves >= 2 || (topo.maxWaveWidth >= 2 && topo.maxDepth >= 2))) {
    return 'heavy';
  }

  // 存在单次非能力类换打法时至少 standard
  if (approachChanges.length > 0 || Number(facts.approachChangeCount) > 0) return 'standard';

  // 显式声明无共享契约与跨端交互、且无复杂多波汇聚时 → light
  if (sharedContract === false && crossSurface !== true && parallelWaves <= 1 && convergence <= 2 && topo.maxDepth <= 2) {
    return 'light';
  }

  // 未声明是否含共享契约（或含共享契约但拓扑简单）→ 保守按 standard
  return 'standard';
}

// shortcut: 存量 prDispatchTier({ files }, 'review') 在 pr-review-escalation 节点脱钩前直调 nodeTier，
// 且 test/pr-config-dispatch.test.mjs 断言其为 standard 并受旧 buildRules 无 review.light 约束；
// 仅对无 id/contract/complexity/depends_on/risk/heavyReasons/integration_review 的纯 { files } 审阅保底 standard，待 pr-review-escalation 脱钩后移除。
const isLegacyPrFilesOnly = node => Boolean(
  node && typeof node === 'object'
  && Array.isArray(node.files)
  && node.id === undefined
  && node.contract === undefined
  && node.complexity === undefined
  && node.depends_on === undefined
  && node.risk === undefined
  && node.heavyReasons === undefined
  && node.integration_review === undefined,
);

// 节点 + 角色 → 档位。bump 为该角色累计升档次数；先升档再套底线，永不进入 xhigh。
export function nodeTier(node, role, { bump = 0, plan = null, chainFacts = null, reviewFloor } = {}) {
  if (isIntegrationReview(node)) {
    const base = (plan || chainFacts)
      ? resolveIntegrationReviewTier(plan, chainFacts)
      : (isSensitiveNode(node) || validHeavyReasons(node).length > 0)
        ? 'heavy'
        : TIERS.includes(node?.complexity) ? node.complexity : 'standard';
    return bumpTier(base, bump);
  }
  const base = TIERS.includes(node?.complexity) ? node.complexity : 'light';
  let tier = bumpTier(base, bump);
  const sensitive = isSensitiveNode(node);
  if (role === 'review') {
    if (sensitive) tier = atLeast(tier, 'heavy');
    else if (reviewFloor && TIERS.includes(reviewFloor)) tier = atLeast(tier, reviewFloor);
    else if (isLegacyPrFilesOnly(node)) tier = atLeast(tier, 'standard');
  } else if (sensitive) {
    tier = atLeast(tier, 'standard');
  }
  return tier;
}

const hasTextEvidence = value => {
  if (typeof value === 'string') return /[\p{L}\p{N}]/u.test(value.trim());
  if (Array.isArray(value)) return value.some(item => typeof item === 'string' && /[\p{L}\p{N}]/u.test(item.trim()));
  return false;
};

// 新版计划（tierPolicyVersion >= 2）高档理由与 xhigh 禁止校验；存量历史计划（无 tierPolicyVersion 或 < 2）保持只读兼容。
export function validatePlanTierPolicy(data, nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const planObj = !Array.isArray(data) && data && typeof data === 'object' ? data : null;
  const version = planObj && Number.isFinite(Number(planObj.tierPolicyVersion)) ? Number(planObj.tierPolicyVersion) : 0;

  // 任意计划均不允许申报 xhigh（历史计划不存在 xhigh 字段，不破坏只读兼容）。
  if (planObj && (planObj.complexity === 'xhigh' || planObj.tier === 'xhigh')) {
    return { ok: false, code: 'TIER_XHIGH_FORBIDDEN', message: 'DAG 计划禁止申报 xhigh（专家档仅限显式新建会话手选）', details: { field: planObj.complexity === 'xhigh' ? 'complexity' : 'tier' } };
  }
  for (const node of list) {
    if (node?.complexity === 'xhigh' || node?.tier === 'xhigh') {
      return { ok: false, code: 'TIER_XHIGH_FORBIDDEN', message: `节点 ${node.id} 禁止申报 xhigh（专家档仅限显式新建会话手选）`, details: { nodeId: node.id } };
    }
  }

  if (version < 2) return { ok: true };

  for (const node of list) {
    if (node?.complexity !== undefined && !TIERS.includes(node.complexity)) {
      return { ok: false, code: 'TIER_INVALID', message: `节点 ${node.id} 的 complexity 非法：${node.complexity}（仅允许 ${TIERS.join(' / ')}）`, details: { nodeId: node.id, complexity: node.complexity } };
    }
    if (node?.heavyReasons !== undefined) {
      if (!Array.isArray(node.heavyReasons) || node.heavyReasons.some(item => typeof item !== 'string' || !HEAVY_REASON_SET.has(item.trim()))) {
        const invalid = Array.isArray(node.heavyReasons) ? node.heavyReasons.filter(item => typeof item !== 'string' || !HEAVY_REASON_SET.has(item.trim())) : [node.heavyReasons];
        return { ok: false, code: 'HEAVY_REASON_INVALID', message: `节点 ${node.id} 包含非法高档理由：${invalid.join(', ')}（允许：${HEAVY_REASON_CODES.join(', ')}）`, details: { nodeId: node.id, invalid } };
      }
    }
    if (node?.complexity === 'heavy') {
      const ir = isIntegrationReview(node);
      const sensitive = isSensitiveNode(node);
      if (ir || !sensitive) {
        if (validHeavyReasons(node).length === 0) {
          return { ok: false, code: 'HEAVY_REASON_REQUIRED', message: `${ir ? '整合审阅' : '非敏感'}节点 ${node.id} 申报 heavy 必须提供至少一项合法 heavyReasons（${HEAVY_REASON_CODES.join(', ')}）`, details: { nodeId: node.id } };
        }
        const hasEvidence = hasTextEvidence(node.complexityReason) || hasTextEvidence(node.heavyEvidence);
        if (!hasEvidence) {
          return { ok: false, code: 'HEAVY_EVIDENCE_REQUIRED', message: `节点 ${node.id} 申报 heavy 必须附带具体文件/契约证据（complexityReason 或 heavyEvidence）`, details: { nodeId: node.id } };
        }
      }
    }
  }
  return { ok: true };
}

// 分档开关：管理后台「平台与模型」保存的 platform-models.json（enabled=true 即三档全开）。
// 缺失/损坏/未开启一律视为未启用，派发回落原事件类型（fail closed 到旧行为）。
// 派发时再核实是否有规则接收分档事件。
export function loadEnabledTiers(root) {
  if (!root) return new Set();
  try {
    const data = JSON.parse(readFileSync(path.join(String(root), TIER_FILE), 'utf8'));
    return data?.enabled === true ? new Set(TIERS) : new Set();
  } catch { return new Set(); }
}
