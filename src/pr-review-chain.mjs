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

export const REVIEW_RULE = 'PR独立审阅';
export const REWORK_RULE = 'PR返工';
export const MAX_REVIEW_ROUNDS = 3;

const sha = text => createHash('sha256').update(String(text)).digest('hex').slice(0, 12);
const clip = (text, max) => { const value = String(text ?? ''); return value.length > max ? `${value.slice(0, max - 1)}…` : value; };
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._\/-]+$/;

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
  for (const statement of splitStatements(command)) {
    const tokens = words(statement);
    const at = tokens.findIndex((token, i) => token === 'gh' && tokens[i + 1] === 'pr' && tokens[i + 2] === 'create');
    if (at < 0) continue;
    const rest = tokens.slice(at + 3);
    const headRaw = flagValue(rest, '--head', '-H');
    const head = headRaw ? headRaw.split(':').pop() : null;
    const repo = flagValue(rest, '--repo', '-R');
    const base = flagValue(rest, '--base', '-B');
    if (head && !BRANCH_RE.test(head)) return null;
    if (repo && !REPO_RE.test(repo)) return null;
    return { head: head || null, repo: repo || null, base: base || null };
  }
  return null;
}

/** 审阅请求事件 ID：同一 PR 同一提交只投一次（Hub 对重复 id 幂等去重）。 */
export function reviewRequestId({ repo, pr, head }) {
  return `console:pr-review:${String(repo).replace(/[^A-Za-z0-9._-]/g, '_')}:${pr}:${sha(head || '')}`;
}

/**
 * 审阅请求的 Hub 事件：subject=pr-<号>（规则提示词按它找 PR），detail 带 pr/branch/author 会话，
 * 供审阅结论回传。type 沿用规则已有的触发类型 chain.pr.review。
 */
export function buildReviewRequest({ repo, pr, branch, headSha = '', session = null, project = null, round = 1 } = {}) {
  if (!Number.isSafeInteger(Number(pr)) || Number(pr) <= 0) throw new Error('缺少有效的 PR 号');
  if (!REPO_RE.test(String(repo ?? ''))) throw new Error('缺少有效的仓库 owner/name');
  return {
    id: reviewRequestId({ repo, pr: Number(pr), head: headSha }),
    type: 'chain.pr.review',
    subject: `pr-${Number(pr)}`,
    summary: clip(`PR #${Number(pr)} 独立审阅（作者会话自动登记，第 ${round} 轮）`, 80),
    detail: JSON.stringify({ pr: Number(pr), branch: branch ?? null, repo, headSha: headSha || null, authorSession: session, project, round }),
  };
}

/**
 * 解析审阅/返工规则输出的第一行结论。
 * MERGED: #<n> | VERDICT: CHANGES | VERDICT: CLEAN <sha> | VERDICT: APPROVE-PENDING-CONFIRM
 * REWORK-DONE: <n> | REWORK-BLOCKED: <原因> | SKIPPED: <原因> | BLOCKED: <原因> | NEED-DESIGN-CONFIRM
 */
export function parseReviewVerdict(summary) {
  const line = String(summary ?? '').trim().split('\n')[0].trim();
  let m;
  if ((m = /^MERGED:\s*#?(\d+)/.exec(line))) return { kind: 'merged', pr: Number(m[1]), line };
  if (/^VERDICT:\s*CHANGES\b/.test(line)) return { kind: 'changes', line };
  if (/^VERDICT:\s*(CLEAN|APPROVE)\b/.test(line) && !/PENDING-CONFIRM/.test(line)) return { kind: 'clean', line };
  if (/PENDING-CONFIRM|NEED-DESIGN-CONFIRM/.test(line)) return { kind: 'needs-owner', line };
  if (/^SKIPPED:/.test(line)) return { kind: 'skipped', line };
  if (/^(REWORK-DONE|REWORK):/.test(line)) return { kind: 'rework-done', line };
  if (/^(REWORK-BLOCKED|BLOCKED):/.test(line)) return { kind: 'blocked', line };
  return { kind: 'unknown', line };
}

/**
 * 审阅结论回传给作者会话的唤醒文案。无模型生成；只陈述机器证据和下一步，不替会话做决定。
 * 返回 null 表示这个结论不需要叫醒作者（例如他人占位、无法识别）。
 */
export function buildReviewReport({ verdict, pr, round = 1 } = {}) {
  const v = verdict?.kind;
  const head = `【PR 审阅结论】PR #${pr}（第 ${round} 轮）：${clip(verdict?.line ?? '', 120)}`;
  if (v === 'merged') return `${head}\n独立审阅已无 P0–P2 并已合并。请收尾：回收本 PR 的 worktree 与本地分支，核对台账是否需要补条目；不要重复合并。`;
  if (v === 'changes') return `${head}\n独立审阅发现 P0–P2，已投返工请求（findings 在 PR 评论与返工事件里）。你不需要自己再派审阅者或等通知；返工修完后会自动请求复审。第 ${MAX_REVIEW_ROUNDS} 轮仍未清零时，请把分歧点汇报给主人。`;
  if (v === 'needs-owner') return `${head}\n审阅停在需要主人确认的事项（设计假设或设计稿），不会自动合并。请把待确认项写清楚交给主人。`;
  if (v === 'blocked') return `${head}\n审阅或返工被阻塞，需要你看一下原因再决定是否重新请求审阅。`;
  return null;
}

/** 是否已达返工上限：round 从 1 开始，满 MAX_REVIEW_ROUNDS 轮仍有 P0–P2 就不再自动请求复审。 */
export function reviewRoundsExhausted(round) {
  return Number(round) >= MAX_REVIEW_ROUNDS;
}
