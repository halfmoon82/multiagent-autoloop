// PR 审阅走 Hub 事件链（普通会话不自己派发审阅、不在会话里等结果）。
//
// 背景：普通会话开 PR 后自己派后台子代理审阅并「等通知」。本链路里纯文本回复即结束回合，回合一结束
// 通知就没有接收方，claude 平台上复审 100% 断链。Hub 已有「PR独立审阅」规则（审阅 + 合并），
// 但没有人在开 PR 时去触发它，审完也没有串到返工与回传。
//
// 本模块是无模型、可单测的纯逻辑：
//   1. 从会话执行的 shell 命令里识别「成功创建 PR」，解析目标分支；
//   2. 用分支名查 PR 号（不依赖读取命令输出，各平台都能读到命令本身）；
//   3. 按 PR 号投一条审阅请求（经 Hub 规则「PR独立审阅」，subject=pr-<号>），同一 PR 只投一次；
//   4. 审阅/返工结论（MERGED / VERDICT / REWORK）生成回传给作者会话的唤醒文案。
// 触发与回传都只走控制台既有通道，不给普通会话开 Hub 权限。
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { TIERS, isSensitiveFile, nodeTier } from './dag-tier.mjs';
import { sanitizeCompressedOutput } from './plugins/billion-context/sanitize.mjs';
import { fileURLToPath } from 'node:url';

export const REVIEW_RULE = 'PR独立审阅';
/** 生成规则的并发上限：事件 subject（pr-N）作 lane，同 PR 仍串行，不同 PR 最多并发这么多轮。 */
export const PR_RULE_PARALLEL = 2;
export const REWORK_RULE = 'PR返工';
export const MAX_REVIEW_ROUNDS = 3;
// 同一 head 上显式请求重审的次数上限（#1499）：超过就必须人工介入，不允许无限自动重审。
export const MAX_SAME_HEAD_REREVIEWS = 3;
export const CANONICAL_NOMOTO_REPO = 'halfmoon82/nomoto';
export const LEGACY_NOMOTO_REPO = 'halfmoon82/multiagent-autoloop';
export const NOMOTO_REPO_ALIASES = Object.freeze([CANONICAL_NOMOTO_REPO, LEGACY_NOMOTO_REPO]);

const TIER_RANK = Object.fromEntries(TIERS.map((tier, idx) => [tier, idx]));
export function normalizePrTier(tier, fallback = 'light') {
  const value = String(tier ?? '').trim().toLowerCase();
  if (value === 'xhigh') return 'heavy';
  if (TIERS.includes(value)) return value;
  return TIERS.includes(fallback) ? fallback : 'light';
}
export function maxPrTier(a, b) {
  const left = normalizePrTier(a, 'light');
  const right = normalizePrTier(b, 'light');
  return TIER_RANK[left] >= TIER_RANK[right] ? left : right;
}
export function nextPrTier(tier) {
  const idx = TIER_RANK[normalizePrTier(tier, 'light')];
  return idx >= 0 && idx < TIERS.length - 1 ? TIERS[idx + 1] : null;
}
function normalizeEscalationRound(value) {
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : 0;
}
// 同 head 重审轮次归一：非法/<=0 归 0，正数向下取整（不静默吞错——上限校验由 buildReviewRequest 显式抛出）。
export function normalizeRereviewRound(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const floored = Math.floor(num);
  return floored > 0 ? floored : 0;
}

const sha = text => createHash('sha256').update(String(text)).digest('hex').slice(0, 12);
const clip = (text, max) => { const value = String(text ?? ''); return value.length > max ? `${value.slice(0, max - 1)}…` : value; };
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._\/-]+$/;

/** 判断是否为 NoMoTo 仓库新旧名称之一（大小写不敏感）。 */
export function isNomotoRepoAlias(repo) {
  const lowered = String(repo ?? '').trim().toLowerCase();
  return lowered === CANONICAL_NOMOTO_REPO || lowered === LEGACY_NOMOTO_REPO;
}

/** 仓库名标准化：新旧 NoMoTo 仓库大小写不敏感统一归一为 halfmoon82/nomoto；其他合法 owner/name 原样保留，非法返回 null。 */
export function canonicalizeRepo(repo) {
  const trimmed = String(repo ?? '').trim();
  if (!REPO_RE.test(trimmed)) return null;
  return isNomotoRepoAlias(trimmed) ? CANONICAL_NOMOTO_REPO : trimmed;
}

/** 大小写不敏感且兼容 NoMoTo 新旧仓库名的双向等价比较。 */
export function sameRepo(a, b) {
  const left = canonicalizeRepo(a);
  const right = canonicalizeRepo(b);
  return Boolean(left && right && left.toLowerCase() === right.toLowerCase());
}

/** 返回仓库所有等价别名（优先保留调用方字面别名，再附其余等价别名），用于状态键与线上更名前后 gh 查询兜底。 */
export function repoAliasesFor(repo) {
  const trimmed = String(repo ?? '').trim();
  if (!REPO_RE.test(trimmed)) return [];
  if (!isNomotoRepoAlias(trimmed)) return [trimmed];
  const preferred = trimmed.toLowerCase() === LEGACY_NOMOTO_REPO ? LEGACY_NOMOTO_REPO : CANONICAL_NOMOTO_REPO;
  return [preferred, ...NOMOTO_REPO_ALIASES.filter(alias => alias !== preferred)];
}

/** 把一条 shell 命令拆成顶层语句（按 && ; || 和换行；引号内的分隔符不拆）。 */
export function splitStatements(command) {
  const text = String(command ?? '');
  const out = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"') { current += text[i + 1] ?? ''; i += 1; } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === '\n' || ch === ';' || (ch === '&' && text[i + 1] === '&') || (ch === '|' && text[i + 1] === '|')) {
      if (ch === '&' || ch === '|') i += 1;
      if (current.trim()) out.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

// 极简 shell 词法：只用于读 gh 的 --head/--repo/-R 取值，引号内保持原样。
function words(statement) {
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(statement))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : (m[2] !== undefined ? m[2] : m[3]));
  return out;
}

function flagValue(tokens, long, short = null) {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === long || (short && token === short)) { const next = tokens[i + 1] ?? null; return next && !next.startsWith('-') ? next : null; }
    if (token.startsWith(`${long}=`)) return token.slice(long.length + 1);
  }
  return null;
}

/**
 * 从一条 shell 命令识别「创建 PR」。返回 { head, repo, base } 或 null。
 * 只认顶层语句里的 `gh pr create`（引号内提到它不算；heredoc 正文未做识别）；
 * --head 取值可带 `owner:branch`，只留分支名；缺 --head 时返回 head=null，由调用方回退当前分支。
 */
export function parsePrCreate(command) {
  let cwd = null;
  for (const statement of splitStatements(command)) {
    const tokens = words(statement);
    if (tokens[0] === 'cd' && tokens.length === 2 && !/[~$*?]/.test(tokens[1])) cwd = tokens[1];
    const at = tokens.findIndex((token, i) => token === 'gh' && tokens[i + 1] === 'pr' && tokens[i + 2] === 'create');
    if (at < 0) continue;
    const rest = tokens.slice(at + 3);
    const headRaw = flagValue(rest, '--head', '-H');
    const head = headRaw ? headRaw.split(':').pop() : null;
    const repo = flagValue(rest, '--repo', '-R');
    const base = flagValue(rest, '--base', '-B');
    if (head && !BRANCH_RE.test(head)) return null;
    if (repo && !REPO_RE.test(repo)) return null;
    return { head: head || null, repo: repo || null, base: base || null, ...(cwd ? { cwd } : {}) };
  }
  return null;
}

/**
 * 审阅请求事件 ID：同一 PR 同一提交同升档轮次只投一次（Hub 对重复 id 幂等去重；升档轮次 >0 时纳入轮次防去重）。
 * rereviewRound >0 时追加 `:r<轮次>`（#1499 同 head 显式重审生成新幂等 ID）；普通重复投递（两者均 0）保持原格式继续去重。
 */
export function reviewRequestId({ repo, pr, head, escalationRound = 0, rereviewRound = 0 }) {
  const normalized = canonicalizeRepo(repo) || String(repo ?? '');
  const base = `console:pr-review:${normalized.replace(/[^A-Za-z0-9._-]/g, '_')}:${pr}:${sha(head || '')}`;
  const esc = normalizeEscalationRound(escalationRound);
  const rr = normalizeRereviewRound(rereviewRound);
  let id = base;
  if (esc > 0) id += `:esc-${esc}`;
  if (rr > 0) id += `:r${rr}`;
  return id;
}

/**
 * 审阅请求的 Hub 事件：subject=pr-<号>（规则提示词按它找 PR），detail 带 pr/branch/author 会话、minTier 与 escalationRound，
 * 供审阅分档路由与结论回传。type 沿用规则已有的触发类型 chain.pr.review。
 */
export function buildReviewRequest({ repo, pr, branch, headSha = '', session = null, project = null, round = 1, minTier = 'light', escalationRound = 0, rereviewRound = 0, rereviewReason = null, type = 'chain.pr.review', subject = null, priorReview = null, overLimit = false } = {}) {
  if (!Number.isSafeInteger(Number(pr)) || Number(pr) <= 0) throw new Error('缺少有效的 PR 号');
  const literalRepo = String(repo ?? '').trim();
  const canonical = canonicalizeRepo(literalRepo);
  if (!canonical) throw new Error('缺少有效的仓库 owner/name');
  const effectiveMinTier = normalizePrTier(minTier, 'light');
  const effectiveEscalationRound = normalizeEscalationRound(escalationRound);
  const effectiveRereviewRound = normalizeRereviewRound(rereviewRound);
  if (effectiveRereviewRound > MAX_SAME_HEAD_REREVIEWS) {
    const error = new Error(`同 head 重审轮次超过上限 ${MAX_SAME_HEAD_REREVIEWS}（收到 ${effectiveRereviewRound}），请人工介入而非继续自动重审`);
    error.code = 'REREVIEW_LIMIT_EXCEEDED';
    throw error;
  }
  return {
    id: reviewRequestId({ repo: canonical, pr: Number(pr), head: headSha, escalationRound: effectiveEscalationRound, rereviewRound: effectiveRereviewRound }),
    type,
    subject: subject || `pr-${Number(pr)}`,
    summary: clip(overLimit
      ? `PR #${Number(pr)} 超限复审（第 ${round} 轮）`
      : (effectiveEscalationRound > 0
        ? `PR #${Number(pr)} 升档复审（第 ${round} 轮，minTier=${effectiveMinTier}，升档 #${effectiveEscalationRound}）`
        : `PR #${Number(pr)} 独立审阅（作者会话自动登记，第 ${round} 轮）`), 80),
    detail: JSON.stringify({
      pr: Number(pr),
      branch: branch ?? null,
      repo: literalRepo,
      headSha: headSha || null,
      authorSession: session,
      project,
      round,
      minTier: effectiveMinTier,
      escalationRound: effectiveEscalationRound,
      ...(effectiveRereviewRound > 0 ? { rereviewRound: effectiveRereviewRound } : {}),
      ...(rereviewReason ? { rereviewReason: String(rereviewReason) } : {}),
      ...(overLimit ? { overLimit: true } : {}),
      ...(priorReview && typeof priorReview === 'object' ? { priorReview } : {}),
    }),
  };
}

/**
 * 解析审阅/返工规则输出的第一行结论。
 * MERGED: #<n> | VERDICT: CHANGES | VERDICT: CLEAN <sha> | VERDICT: APPROVE-PENDING-CONFIRM
 * REWORK-DONE: <n> | REWORK-BLOCKED: <原因> | SKIPPED: <原因> | BLOCKED: <原因> | NEED-DESIGN-CONFIRM
 */
// 结论行必须独立成行：模型常先在前面写一两句过程（2026-12-17 实证 run 60711 第三行才是 VERDICT: CHANGES），
// 只认第一行会把真结论当 unknown 丢掉、返工与合并都不触发。允许结论行落在开头几行，但必须整行以判定词开头，
// 避免正文里顺口提到的「VERDICT: CLEAN」被误判。
const VERDICT_SCAN_LINES = 10;

function parseEscalateTargetTier(raw) {
  const token = String(raw ?? '').trim().toLowerCase();
  if (!token) return null;
  if (token === 'xhigh' || token === 'heavy') return 'heavy';
  if (token === 'standard') return 'standard';
  if (token === 'light') return 'light';
  return null;
}

function verdictOfLine(line) {
  let m;
  if ((m = /^MERGED:\s*#?(\d+)/.exec(line))) return { kind: 'merged', pr: Number(m[1]), line };
  if (/^VERDICT:\s*CHANGES\b/.test(line)) return { kind: 'changes', line };
  if ((m = /^VERDICT[:：]\s*ESCALATE\b(?:\s+(light|standard|heavy|xhigh)\b)?/i.exec(line))) {
    return { kind: 'escalate', targetTier: parseEscalateTargetTier(m[1]), line };
  }
  if ((m = /^ESCALATE[:：]\s*(?:(light|standard|heavy|xhigh)\b)?/i.exec(line))) {
    return { kind: 'escalate', targetTier: parseEscalateTargetTier(m[1]), line };
  }
  if (/^VERDICT:\s*(CLEAN|APPROVE)\b/.test(line) && !/PENDING-CONFIRM/.test(line)) return { kind: 'clean', line };
  if (/PENDING-CONFIRM|NEED-DESIGN-CONFIRM/.test(line)) return { kind: 'needs-owner', line };
  if (/^SKIPPED:/.test(line)) return { kind: 'skipped', line };
  if (/^(REWORK-DONE|REWORK):/.test(line)) {
    const cnt = /^(?:REWORK-DONE|REWORK):\s*(\d+)\b/.exec(line);
    return { kind: 'rework-done', count: cnt ? Number(cnt[1]) : null, line };
  }
  if (/^(REWORK-BLOCKED|BLOCKED):/.test(line)) return { kind: 'blocked', line };
  // 结论接在过程说明后面（「…占位。VERDICT: CHANGES」）：中台回执只保留最后一条消息的第一行，
  // 行首判定认不到就整轮变 unknown（2026-12-18 实证 run 62500：OpenMontage PR #10 第 2 轮复审的 P1
  // 至今没人返工，链静默停摆）。只放宽 CHANGES——漏判会让整条链停摆且没人发现，误判最多多跑一轮返工；
  // MERGED / CLEAN 仍要求行首，避免把过程里顺口提到的词当成已合并。
  // 不要求分隔符：ACP 流式聚合丢换行时结论会直接粘在英文句点或单词后面
  // （2026-12-19 实证 run 67180：`…failure modes.VERDICT: CHANGES`），只靠「落在行尾」防误判。
  // line 只留结论本身：前面粘着的对齐门卡片、进度播报不进回传文案的标题。
  if ((m = /VERDICT[:：]\s*CHANGES(?=[\s*`。.]*$)/i.exec(line))) return { kind: 'changes', line: m[0] };
  if ((m = /VERDICT[:：]\s*ESCALATE(?:\s+(light|standard|heavy|xhigh))?(?=[\s*`。.]*$)/i.exec(line))) {
    return { kind: 'escalate', targetTier: parseEscalateTargetTier(m[1]), line: m[0] };
  }
  // 结论前是句末标点、结论后接「破折号（em/en dash/连字符，空格可有可无）+ 说明」（2026-12-23 实证 run 21564：
  // `…只跑只读核对。VERDICT: CHANGES — PR #1389…暂不合并…`）。同样只放宽 CHANGES 且要求破折号后确有说明文本：
  // 假设句（`如果 CI 红就输出 VERDICT: CHANGES — 说明`）前面没有句末标点，不会被误认；
  // MERGED / CLEAN / APPROVE 仍不放宽（理由见上）。回传行从 VERDICT 开始，前面的过程叙述不进标题。
  if ((m = /[。.！!；;]\s*VERDICT[:：]\s*CHANGES[ \t]*[—–-][ \t]*(\S.*)$/.exec(line))) {
    return { kind: 'changes', line: m[0].replace(/^[。.！!；;]\s*/, '') };
  }
  if ((m = /[。.！!；;]\s*VERDICT[:：]\s*ESCALATE(?:\s+(light|standard|heavy|xhigh))?[ \t]*[—–-][ \t]*(\S.*)$/i.exec(line))) {
    return { kind: 'escalate', targetTier: parseEscalateTargetTier(m[1]), line: m[0].replace(/^[。.！!；;]\s*/, '') };
  }
  // ACP 聚合可能吞掉换行，让过程叙述与明确的合并回执粘在同一行（2026-12-30 实证 run 26302）。
  // 合并会结案，误判代价高；所以只接受句末标点之后、带 PR 号、破折号和实际说明直到行尾的回执。
  // 「审阅者写『MERGED: #10』」等转述不会满足此前置句末标点与后置说明的组合。
  if ((m = /[。.！!；;]\s*(MERGED:\s*#?(\d+)[ \t]*[—–-][ \t]*\S.*)$/.exec(line))) {
    return { kind: 'merged', pr: Number(m[2]), line: m[1] };
  }
  // 返工轮的 REWORK-DONE 同样常被接在句末（run 62711：`…context.REWORK-DONE: 2`）。
  // 放宽它的代价很小：误判最多多派一轮复审（复审会按当时 head 重新判定）；漏判时 head 变动的兜底还在，
  // 但作者少一次「返工完成」的回传。MERGED 不放宽——误判成已合并会把条目结案、把作者叫去回收 worktree，
  // 比漏判更糟，宁可等占位对账按 PR 实际状态收尾。
  if ((m = /REWORK-DONE[:：]\s*(\d+)(?=[\s*`。.]*$)/i.exec(line))) return { kind: 'rework-done', count: Number(m[1]), line: m[0] };
  return null;
}

// 全文末尾的结论（末尾优先）：模型先写对齐门卡片、进度播报，最后才给结论，且换行在聚合时丢失，
// 整段粘成一行（run 67180）。只认整段输出的最后一个结论记号、且其后只剩空白或标点，
// 所以正文中间顺口提到的「VERDICT: CLEAN」不会误判。MERGED 仍只认行首（理由见 verdictOfLine）。
const TAIL_END = String.raw`[\s*\`。.!！]*$`;
const TAIL_PATTERNS = [
  [new RegExp(String.raw`VERDICT[:：]\s*APPROVE-PENDING-CONFIRM${TAIL_END}`), () => ({ kind: 'needs-owner' })],
  [new RegExp(String.raw`NEED-DESIGN-CONFIRM${TAIL_END}`), () => ({ kind: 'needs-owner' })],
  [new RegExp(String.raw`VERDICT[:：]\s*CHANGES${TAIL_END}`), () => ({ kind: 'changes' })],
  [new RegExp(String.raw`VERDICT[:：]\s*ESCALATE(?:\s+(light|standard|heavy|xhigh))?${TAIL_END}`, 'i'), m => ({ kind: 'escalate', targetTier: parseEscalateTargetTier(m[1]) })],
  [new RegExp(String.raw`VERDICT[:：]\s*(?:CLEAN|APPROVE)(?:\s+[0-9a-f]{7,40})?${TAIL_END}`), () => ({ kind: 'clean' })],
  [new RegExp(String.raw`REWORK-DONE[:：]\s*(\d+)${TAIL_END}`), m => ({ kind: 'rework-done', count: Number(m[1]) })],
];

// 末尾的 agent-autoloop 回执代码块是给中台的结构化动作，不算正文；找末尾结论前先剥掉。
const TRAILING_RECEIPT = /\n?[ \t]*```agent-autoloop[\s\S]*?```[\s]*$/;

function verdictAtTail(text) {
  for (const [re, build] of TAIL_PATTERNS) {
    const m = re.exec(text);
    if (m) return { ...build(m), line: m[0].replace(/[\s*`。.!！]+$/, '').trim() };
  }
  return null;
}

export function parseReviewVerdict(summary) {
  // 先净化 billion-context 压缩提示行，避免夹带行干扰首行结论判定与末尾 TRAILING_RECEIPT 剥离。
  const text = sanitizeCompressedOutput(String(summary ?? '')).trim();
  const lines = text.split('\n').map(part => part.trim());
  const first = lines[0] ?? '';
  // 顺序：协议规定的首行 → 开头几行里独立成行的结论 → 全文末尾（允许任意长的前置叙述）。
  // 末尾放最后：结论行之后的 findings 里可能写着「修完应得到 VERDICT: CLEAN」，不能盖过前面真正的结论。
  const direct = verdictOfLine(first);
  if (direct) return direct;
  for (const line of lines.slice(1, VERDICT_SCAN_LINES)) {
    const found = line && verdictOfLine(line);
    if (found) return found;
  }
  const tail = verdictAtTail(text.replace(TRAILING_RECEIPT, '').trim());
  if (tail) return tail;
  return { kind: 'unknown', line: first };
}

/**
 * 输出是否只有对齐门卡片、没有任何实质结论（#1499）：去除空白后每个非空行都以 `[对齐门]` 开头，
 * 且行内没有粘着结论记号（run 67180 那类「卡片+结论粘成一行」不算 only）。这类输出不是审阅结论。
 */
export function isAlignmentGateOnlySummary(text) {
  const lines = String(text ?? '').split(/\r?\n/).map(part => part.trim()).filter(Boolean);
  if (!lines.length) return false;
  return lines.every(line => /^\[对齐门\]/.test(line) && !/VERDICT|MERGED:|REWORK[-—]/i.test(line));
}

// 等待 CI 的表述（#1504）：末尾行明确在等 CI 且全文没有可识别的终态结论时才算「等待中」。
const WAITING_CI_RE = /(waiting\s+(?:for|on)\s+ci\b|等待\s*CI|CI\s*(?:尚未|还没|仍未)(?:完成|跑完)|CI\s*尚未完成)/i;
export function isWaitingForCiSummary(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return false;
  // 已有任何终态结论（含 MERGED/VERDICT/REWORK/BLOCKED 等）就不再是纯等待。
  if (parseReviewVerdict(raw).kind !== 'unknown') return false;
  // 尾部或正文明确表示在等 CI（前提是无终态结论，避免把「等 CI 之前的过程播报」当成结论盖过真判定）。
  return WAITING_CI_RE.test(raw);
}

/** 输出尾部片段（认不出结论时随回传附上，便于判断模型到底说了什么）。 */
export function summaryTail(summary, maxChars = 400) {
  const chars = [...sanitizeCompressedOutput(String(summary ?? '')).trim()];
  return chars.length > maxChars ? `…${chars.slice(-(maxChars - 1)).join('')}` : chars.join('');
}

/**
 * 从审阅/返工轮输出的正文（去掉第一行结论）提取 findings / 原因摘要，用于 #778 回传兜底与返工事件附带。
 */
export function extractFindingsSummary(summary, maxChars = 1200) {
  const lines = sanitizeCompressedOutput(String(summary ?? '')).trim().split(/\r?\n/);
  if (lines.length <= 1) return '';
  const body = lines.slice(1).join('\n').trim();
  if (!body) return '';
  return clip(body, maxChars);
}

/**
 * 审阅结论回传给作者会话的唤醒文案。无模型生成；只陈述机器证据和下一步，不替会话做决定。
 * 返回 null 表示这个结论不需要叫醒作者（例如他人占位、无法识别）。
 */
export function buildReviewReport({ verdict, pr, round = 1, findingsSummary = '' } = {}) {
  const v = verdict?.kind;
  const head = `【PR 审阅结论】PR #${pr}（第 ${round} 轮）：${v === 'unparsed' ? '未识别到结论' : clip(verdict?.line ?? '', 120)}`;
  const extra = typeof findingsSummary === 'string' && findingsSummary.trim()
    ? `\n审阅轮输出摘要：\n${clip(findingsSummary.trim(), 1200)}`
    : '';
  if (v === 'merged') return `${head}\n独立审阅已无 P0–P2 并已合并。请收尾：回收本 PR 的 worktree 与本地分支，核对台账是否需要补条目；不要重复合并。`;
  if (v === 'changes') return `${head}\n独立审阅发现 P0–P2，已投返工请求（findings 在 PR 评论与返工事件里）。你不需要自己再派审阅者或等通知；返工修完后会自动请求复审。第 ${MAX_REVIEW_ROUNDS} 轮仍未清零时，请把分歧点汇报给主人。${extra}`;
  if (v === 'needs-owner') return `${head}\n审阅停在需要主人确认的事项（设计假设或设计稿），不会自动合并。请把待确认项写清楚交给主人。${extra}`;
  if (v === 'over-limit-changes') return `${head}\n超限复审仍发现 P0–P2，已停止自动循环，请项目调度会话接手处理分歧。${extra}`;
  if (v === 'escalate-capped') return `${head}\n审阅已达最高档（heavy）仍请求升档，已停止自动升档循环，请项目调度会话或人工接手裁定。${extra}`;
  if (v === 'rework-empty') return `${head}\nPR 返工本轮未产生新改动（REWORK-DONE: 0），未触发复审且不再续排定时复查，请项目调度会话确认下一步。${extra}`;
  if (v === 'blocked') return `${head}\n审阅或返工被阻塞，需要你看一下原因再决定是否重新请求审阅。${extra}`;
  if (v === 'unparsed') {
    const stage = verdict?.stage === 'rework' ? '返工' : '审阅';
    const run = verdict?.runId ? `（run ${verdict.runId}）` : '';
    const tail = typeof verdict?.tail === 'string' && verdict.tail.trim() ? `\n输出尾部：\n${clip(verdict.tail.trim(), 600)}` : '';
    return `${head}\n${stage}轮${run}已结束，但输出里认不出结论行（MERGED / VERDICT / REWORK-DONE / BLOCKED 等），本轮没有触发返工、合并或复审。请看输出尾部判断结论；需要重审时重新登记审阅，或交主人人工处理。${tail}`;
  }
  return null;
}

/** 是否已达返工上限：round 从 1 开始，满 MAX_REVIEW_ROUNDS 轮仍有 P0–P2 就不再自动请求复审。 */
export function reviewRoundsExhausted(round) {
  return Number(round) >= MAX_REVIEW_ROUNDS;
}

// ---- 按项目路由（2026-12-06 主人定：控制台里的项目都进审阅链，审完自动合并） ----
// 每个项目一对审阅/返工规则，工作目录就是该项目；事件类型由本函数唯一计算，规则生成与巡检投递共用，
// 保证「生成的规则」=「投递的事件」。项目已有自己的 <前缀>.pr.review 规则（本仓库的 chain.pr.review、
// 留学辅导的 liuxue.pr.review）时沿用它，不再生成。
const PR_SUFFIX = '.pr.review';
export function prDispatchTier(files, role) {
  if (!Array.isArray(files) || files.length === 0 || files.some(file => typeof file !== 'string' || !file)) throw new Error('PR 文件清单缺失或可能不完整，无法判定派发档位');
  if (role === 'review') {
    return files.some(isSensitiveFile) ? 'heavy' : 'light';
  }
  return nodeTier({ files }, 'dev');
}

export function tieredPrType(type, tier) {
  const suffix = `.${tier}`;
  return type.length + suffix.length <= 64 ? type + suffix : `${type.slice(0, 64 - suffix.length - 9)}-${sha(type).slice(0, 8)}${suffix}`;
}

export function prDispatchType(rules, baseType, tier) {
  const safeTier = String(tier ?? '').trim().toLowerCase() === 'xhigh' ? 'heavy' : tier;
  const type = tieredPrType(baseType, safeTier);
  if (rules.some(rule => rule.when?.types?.includes(type))) return type;
  // 旧规则尚未重新保存、缺少 light 档审阅规则时，确定性回落 standard（不抛错、不静默落回平台默认模型）。
  if (baseType.endsWith('.pr.review') && safeTier === 'light') {
    const standardType = tieredPrType(baseType, 'standard');
    if (rules.some(rule => rule.when?.types?.includes(standardType))) return standardType;
  }
  if (rules.some(rule => (rule.when?.types?.includes(baseType) && /-tier-(light|standard|heavy)$/.test(rule.to || '')) || ['light', 'standard', 'heavy'].some(level => rule.when?.types?.includes(tieredPrType(baseType, level))))) throw new Error(`PR 派发缺少 ${safeTier} 档规则`);
  return baseType;
}

/**
 * #1655 独立 PR 审阅链轻模型二轮返工阶梯升档判定：
 * 第 2 轮返工（round >= 2）且已观测原返工档为 light 时升一档至 standard；
 * 未观测到真实返工档位（null/空/非法）时不猜测为 light、保持未升档以交由 pr-dispatch-router 按文件风险定档；
 * 其余情况保持原档位（封顶 heavy，绝不自动进 xhigh）。
 */
export function resolvePrReworkTier({ round = 1, currentTier = null } = {}) {
  const raw = String(currentTier ?? '').trim().toLowerCase();
  const fromTier = raw === 'xhigh' ? 'heavy' : (TIERS.includes(raw) ? raw : null);
  if (!fromTier) return { tier: null, escalated: false, fromTier: null };
  const roundNum = Number(round);
  if (Number.isFinite(roundNum) && roundNum >= 2 && fromTier === 'light') {
    return { tier: 'standard', escalated: true, fromTier };
  }
  return { tier: fromTier, escalated: false, fromTier };
}

/**
 * #1655 解析 PR 返工事件类型：
 * 仅当触发 light -> standard 二轮阶梯升档时经 prDispatchType 定位分档返工规则；
 * 若未观测到原返工档位或当前配置无分档返工规则（或缺 standard 档），安全保持/回落基础返工规则，绝不阻断返工闭环或绕过路由误降档。
 */
export function resolvePrReworkDispatchType(rules, reworkType, { round = 1, currentTier = null } = {}) {
  const decision = resolvePrReworkTier({ round, currentTier });
  if (!decision.escalated || !reworkType) return { type: reworkType, ...decision };
  const list = Array.isArray(rules) ? rules : [];
  try {
    const type = prDispatchType(list, reworkType, decision.tier);
    return { type, ...decision };
  } catch {
    return { type: reworkType, ...decision, fallbackToBase: true };
  }
}
const seg = value => String(value).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
export function prChainEventType(project, role) {
  let slug = seg(path.basename(String(project)));
  const room = 64 - `prchain..pr.${role}`.length;
  if (slug.length > room) slug = `${slug.slice(0, room - 9)}-${sha(slug).slice(0, 8)}`;
  return `prchain.${slug}.pr.${role}`;
}

export const sameDir = (a, b) => {
  if (!a || !b) return false;
  const real = value => { try { return realpathSync(value); } catch { return path.resolve(value); } };
  return real(a) === real(b);
};

/**
 * 找项目的审阅路由：同一工作目录下消费 <前缀>.pr.review 的规则即审阅规则，<前缀>.pr.rework 为返工规则。
 * selfLoop：审阅规则自己发返工事件（项目自带闭环），巡检只转告结论、不插手返工。
 * 返回 null 表示该项目还没有审阅规则（需先接入）。
 */
export function resolvePrRoute(rules, project) {
  const list = Array.isArray(rules) ? rules : [];
  const typeOf = (rule, suffix) => (rule.when?.types || []).find(type => typeof type === 'string' && type.endsWith(suffix) && type !== suffix);
  const review = list.find(rule => sameDir(rule.cwd, project) && typeOf(rule, PR_SUFFIX));
  if (!review) return null;
  const reviewType = typeOf(review, PR_SUFFIX);
  const prefix = reviewType.slice(0, -PR_SUFFIX.length);
  const reworkType = `${prefix}.pr.rework`;
  const rework = list.find(rule => sameDir(rule.cwd, project) && (rule.when?.types || []).includes(reworkType)) || null;
  const selfLoop = Boolean(review.emits?.types?.includes(reworkType));
  // 自带闭环的规则沿用它们自己的 subject 约定（<前缀>-pr-<号>）；本链生成的与 chain.* 用 pr-<号>
  const legacySubject = prefix === 'chain' || prefix.startsWith('prchain.');
  return {
    reviewType, reviewRule: review.name, reworkType: rework ? reworkType : null, reworkRule: rework?.name || null, selfLoop,
    subject: pr => (legacySubject ? `pr-${Number(pr)}` : `${prefix}-pr-${Number(pr)}`),
  };
}

/** run 的 subject → PR 号；兼容 pr-<号> 与 <前缀>-pr-<号>。 */
export function prNumberFromSubject(subject) {
  const m = /(?:^|-)pr-(\d+)$/.exec(String(subject ?? ''));
  return m ? Number(m[1]) : null;
}

/** 审阅/返工事件 ID（console:pr-review:<repo>:<n>:… / console:pr-rework:<repo>:<n>:…）→ PR 号。 */
export function prNumberFromEventId(id) {
  const m = /console:pr-(?:review|rework):[^:\s]+:(\d+)(?::|$)/.exec(String(id ?? ''));
  return m && Number(m[1]) > 0 ? Number(m[1]) : null;
}

/** 从卡片 about/文本、timer about、事件 detail 等自由文本里提取明确的 PR 号（避免误把 REWORK-DONE 计数当 PR 号）。 */
export function prNumberFromText(text) {
  const raw = String(text ?? '');
  if (!raw) return null;
  const fromEventId = prNumberFromEventId(raw);
  if (fromEventId) return fromEventId;
  const fromUrl = /github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/(\d+)\b/i.exec(raw);
  if (fromUrl && Number(fromUrl[1]) > 0) return Number(fromUrl[1]);
  const fromHash = /(?:^|[\s（(\[：:,，/])(?:[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\s+)?PR(?:\s*#|\s+)(\d+)\b/i.exec(raw);
  if (fromHash && Number(fromHash[1]) > 0) return Number(fromHash[1]);
  const fromSlug = /(?:^|[\s（(\[：:,，\-_])pr-(\d+)(?=$|[\s）)\]:：,，.。\-_])/i.exec(raw);
  if (fromSlug && Number(fromSlug[1]) > 0) return Number(fromSlug[1]);
  const merged = parseReviewVerdict(raw);
  if (merged.kind === 'merged' && merged.pr > 0) return merged.pr;
  return null;
}

const CLAIM_SCRIPT = fileURLToPath(new URL('../scripts/review-claim.mjs', import.meta.url));
const LEDGER_SCRIPT = fileURLToPath(new URL('../scripts/ledger-review.mjs', import.meta.url));

/** 给一个项目生成审阅/返工两条规则（仓库名在运行时从事件 detail.repo 取，规则本身不绑定仓库）。 */
export function generatedPrRules({ project, source, reviewTo, reworkTo }) {
  const name = path.basename(String(project));
  const claim = verb => `node ${JSON.stringify(CLAIM_SCRIPT)} ${verb} --pr <PR号> --repo <detail.repo> --holder hub-pr-review-<runId>-<attempt>`;
  const review = {
    name: `PR独立审阅·${name}`, when: { source, types: [prChainEventType(project, 'review')] }, to: reviewTo, cwd: project, resume: false, parallel: PR_RULE_PARALLEL,
    prompt: [
      `你是独立 reviewer（非作者视角）。事件 subject=pr-<编号>，detail 含 pr/branch/repo（owner/name）；本轮 <runId>-<attempt> 取自资料文件路径 worker/runs/<runId>-<attempt>/context.json（严禁用 PR 号冒充）。先确认 detail.repo 与本目录 git remote origin 是同一仓库（halfmoon82/multiagent-autoloop 与 halfmoon82/nomoto 大小写不敏感视为同一仓库），不一致输出第一行「BLOCKED: 仓库不符」后结束。`,
      `1. 占位：${claim('claim')}。退出码 3 表示他人在审，输出第一行「SKIPPED: 他人占位」后结束；退出码 1 按工具故障处理，不得绕过占位合并。`,
      `2. 审阅：gh pr view <n> --repo <detail.repo>（若线上尚未完成更名切换报 Could not resolve to a Repository，则按本目录默认远端 halfmoon82/multiagent-autoloop 查询）与 gh pr diff；git fetch origin && git worktree add .worktrees/review-tmp-<n> -b review/tmp-<n> origin/main，合并 origin/<分支> 后亲自复跑测试。若仓库含 docs/fix-ledger.jsonl，运行 node ${JSON.stringify(LEDGER_SCRIPT)} --root .worktrees/review-tmp-<n> --base origin/main --files-from <diff文件列表> --body-file <PR描述文件> 核查受信任基线台账（verified-by-test 自动举证免手写豁免，可将 proofComment 附入审阅评论；blocked 按 P2 拦截）。测试命令以本项目 AGENTS.md / CLAUDE.md 写明的为准（其次 package.json scripts、Makefile、pytest 配置）；找不到可信的测试命令时不合并，先释放本轮占位再输出第一行「BLOCKED: 测试命令不明」。`,
      `3. 分级：拦截三条件同时满足才算 P0–P2：①会真实发生（worker、作者 Agent 按合作方）；②是本 PR 引入或让其变得可触发的；③后果够级（P0 丢钱/丢数据/泄露隐私或凭据，P1 主流程坏或结果错，P2 常见场景回归）。改到外部不可信输入、多租户、资金、隐私/凭据路径时按对抗场景审，只防外部一方。必然变红的测试按 P1 拦。其余一律 P3，写进「已知后续」，不拦合并。`,
      `4. 设计稿门：PR 描述含「【设计稿未写死】」「假设」「待主人确认」等字样，或 diff 改了界面却没有主人确认过的设计稿记录 → 不合并，先释放本轮占位再输出第一行「VERDICT: APPROVE-PENDING-CONFIRM」或「NEED-DESIGN-CONFIRM」并列出待确认项。`,
      `5. 合并：P0–P2 清零、gh 报 mergeable 且无冲突、验证全绿，视为已获合并授权（2026-11-30 主人定，2026-12-06 扩展到控制台全部项目），执行 ${claim('merge')} --head <审过的完整提交>。不加 --delete-branch，不删远端分支；不得直接 gh pr merge 或 git push main。退出码 3（审后有新提交/CI 未绿）不合并，如实说明。成功后 git worktree remove .worktrees/review-tmp-<n> --force && git branch -D review/tmp-<n>，输出第一行「MERGED: #<n>」，其后附审阅要点与验证命令结果。`,
      `6. 有 P0–P2：不合并，先写 PR 评论并执行 ${claim('release')} 释放本轮占位，再输出第一行「VERDICT: CHANGES」，其后逐条 findings（编号/文件:行/证据/修法）。全程只动这一个 PR 与其分支。`,
      `7. 需升档复审：低档/中档审阅发现超出当前推理把握的跨模块、并发、协议或边界风险时，不视为通过、不合并，先写明具体风险证据并执行 ${claim('release')} 释放本轮占位，再输出第一行「VERDICT: ESCALATE」（可附目标档如「VERDICT: ESCALATE heavy — 理由」），由控制台改派更高档位独立复审。`,
      `8. 回执约束：禁止在回执中自设 timers / later 定时复查闹钟（PR 审阅与返工闭环由控制台无模型巡检事件驱动；确需人工介入或被阻塞时直接输出对应结论首行）。`,
    ].join('\n'),
  };
  const rework = {
    name: `PR返工·${name}`, when: { source, types: [prChainEventType(project, 'rework')] }, to: reworkTo, cwd: project, resume: false, parallel: PR_RULE_PARALLEL,
    prompt: [
      '你是开发 worker。事件 subject=pr-<编号>，detail 含 pr/branch/repo/reviewRun；审阅 findings 见 PR 评论与该审阅轮输出（核实后再修，不盲从）。',
      'git fetch origin；在该分支既有 worktree 工作，不存在则 git worktree add .worktrees/<kebab> origin/<分支>。逐条修复并补回归测试；按本项目 AGENTS.md 的测试命令全量跑绿；小步提交 push 到原分支（不新开 PR、不合并、不 force push、不删远端分支、不直推 main）。',
      '命令重定向与临时文件一律写在项目工作区内（如 .tmp/），不要写 /tmp 或项目外路径——后台 worker 无法补问，越界写入会让整轮被拒。',
      '【禁止破坏性命令】git reset --hard 需主人确认，后台无人确认等于整轮作废，不要用；换基线时区分两种情况——已推送的分支用 git fetch origin && git merge origin/<目标分支>（rebase 会改写已推送提交、随后的普通 push 会被拒，而强推在本控制台是硬拒绝）；只有尚未推送的提交才能 git rebase；临时存改动用 git stash；清理自己生成的临时产物只在项目工作区内做。',
      '输出第一行「REWORK-DONE: <条数>」或「REWORK-BLOCKED: <原因>」，其后附逐条处理说明。',
      '禁止在回执中自设 timers / later 定时复查闹钟（PR 审阅与返工闭环由控制台无模型巡检事件驱动；无改动或被阻塞时直接输出 REWORK-DONE: 0 或 REWORK-BLOCKED: <原因>）。',
    ].join('\n'),
  };
  return [review, rework];
}

/** git remote URL → owner/name（只认 GitHub，保留原字面量供 URL 精确比对；跨名等价判别用 sameRepo / canonicalizeRepo）；认不出返回 null。 */
export function repoFromRemote(url) {
  const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(String(url ?? '').trim());
  return m && REPO_RE.test(m[1]) ? m[1] : null;
}
