// 会话收口扫描器（无模型，parity-closeout 问题 1「会话太监」）：
// 读控制台会话列表，对最近 busy→idle 的会话核查机器痕迹——
//   ① 会话项目 repo 有未推送提交（本地分支领先其上游）；
//   ② 分支已随 PR 合并的 worktree 未回收；
//   ③ 会话开始后合并的 PR 在 docs/fix-ledger.jsonl 无对应条目；
//   ④ 登记的 followup 到期未兑现（登记格式第二期定，本期只留 checkFollowups 接口，默认无事项）。
// 欠账按「归属 + 类型 + 事项键」派生事项 ID 去重（同 dag-stall 的持久化去重表）；
// ①–③ 是仓库级痕迹，归属取仓库（同一仓库的旧欠账只催一次，不分摊到每个结束一轮的会话），其余归属会话。
// 事项键带状态（如分支头提交），状态变化即新事项、再催一次。
// 先经 /api/scheduling-sessions/:id/messages 直达唤醒责任会话，再投 session.closeout 事件留审计。
// 任何一步失败只记错误、不抛出，下轮重试；唤醒失败的事项不记已催。
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { defaultGit } from './git-safe.mjs';
import { LEDGER_RELATIVE_PATH, readLedger } from './fix-ledger.mjs';
import { createSentStore } from './dag-stall.mjs';

const execFileAsync = promisify(execFile);

export const CHECK_WINDOW_MS = 30 * 60 * 1000; // busy→idle 后持续核查的时长；窗口内每轮复查，靠事项去重防重复催
export const MAX_MESSAGE_CHARS = 3800; // 会话消息上限 4000，留余量
export const SENT_FILE = 'session-closeout-sent.json';
export const STATE_FILE = 'session-closeout-state.json';
const MAX_EVIDENCE_CHARS = 300;
const INACTIVE = new Set(['closing', 'closed']);
// unknown：中台会话发出一轮后、第一次对账前的状态，可能正在跑，按忙处理。
const BUSY = new Set(['running', 'initializing', 'unknown']);

const sha = text => createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
const seg = value => String(value).replace(/[^A-Za-z0-9._-]/g, '_');
const short = commit => String(commit || '').slice(0, 7);
const clip = (text, max) => { const value = String(text ?? ''); return value.length > max ? `${value.slice(0, max - 1)}…` : value; };

/**
 * 事项 ID：只由归属、类型、事项键决定。同一事项多次扫描同 ID；事项键变化（状态变化）得到新 ID。
 * 归属默认是会话；事项带 scope（仓库级痕迹，如 repo:<git 公共目录>）时按 scope，跨会话共用一个 ID。
 */
export function closeoutItemId(sessionId, item) {
  const owner = item?.scope ? `scope-${sha(item.scope)}` : seg(sessionId);
  return `console:session-closeout:${owner}:${seg(item.kind)}:${sha(item.key)}`;
}

/**
 * 会话忙闲跟踪（纯函数）：返回 { due, state }。
 * - 第一次见到的会话只记基线，不触发（上线时不追溯催全部旧会话）；
 * - 上次 busy、这次 idle，或两次都 idle 但 updatedAt 变了（两次扫描之间跑完了一轮），记 idleSince=now；
 * - idleSince 起 CHECK_WINDOW_MS 内每轮都列入核查；关闭中/已关闭不查；不在册的会话清出状态。
 */
export function trackSessionTransitions(sessions, state = {}, now = Date.now()) {
  const previous = state?.sessions && typeof state.sessions === 'object' ? state.sessions : {};
  const next = {};
  const due = [];
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const id = typeof session?.id === 'string' ? session.id : '';
    if (!id) continue;
    const busy = session.busy === true || BUSY.has(session.status);
    const updatedAt = String(session.updatedAt ?? '');
    const prev = previous[id];
    let idleSince = Number.isFinite(prev?.idleSince) ? prev.idleSince : null;
    if (!prev || busy) idleSince = null;
    else if (prev.busy || prev.updatedAt !== updatedAt) idleSince = now;
    next[id] = { busy, updatedAt, idleSince };
    if (INACTIVE.has(session.status) || busy || idleSince == null) continue;
    if (now - idleSince <= CHECK_WINDOW_MS) due.push(session);
  }
  return { due, state: { sessions: next } };
}

async function isGitRepo(git, cwd) {
  if (!cwd || !existsSync(cwd)) return false;
  try { return (await git(cwd, ['rev-parse', '--is-inside-work-tree'])).trim() === 'true'; } catch { return false; }
}

/** 仓库级事项的归属：git 公共目录（同一仓库的各 worktree 共用）。取不到时返回 null（退回按会话归属）。 */
export async function repoScope({ cwd, git = defaultGit } = {}) {
  try {
    const dir = (await git(cwd, ['rev-parse', '--git-common-dir'])).trim();
    return dir ? `repo:${path.resolve(cwd, dir)}` : null;
  } catch { return null; }
}

/**
 * ① 未推送提交：本地分支领先同名远端分支时列出（只看本地已知的远端跟踪分支，不联网）。
 * 只和同名远端分支比较：配置的上游若是另一个名字（git checkout -b x origin/main 得到 origin/main），
 * squash 合并后分支仍「领先」main，比较它只会误报，所以改看 <远端>/<分支>；没有同名远端分支的不算（可能是草稿）。
 * 分支已随 merged PR 合并（headRefName 命中）的也不算。
 */
export async function checkUnpushedCommits({ cwd, git = defaultGit, mergedPrs = [] } = {}) {
  if (!await isGitRepo(git, cwd)) return [];
  const refs = await git(cwd, ['for-each-ref', '--format=%(refname:short)%00%(upstream:short)', 'refs/heads']);
  const remotes = new Set((await git(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'])).split('\n').filter(Boolean));
  const merged = new Set((mergedPrs || []).map(pr => pr?.headRefName).filter(Boolean));
  const items = [];
  for (const line of refs.split('\n')) {
    const [branch, configured] = line.split('\0');
    if (!branch || merged.has(branch)) continue;
    // 上游同名（<远端>/<分支>）按它比较；否则（没配上游、或上游是别的分支）看同名 origin/<分支>。
    const sameName = configured && configured.endsWith(`/${branch}`) && remotes.has(configured) ? configured : '';
    const upstream = sameName || (remotes.has(`origin/${branch}`) ? `origin/${branch}` : '');
    if (!upstream) continue;
    let ahead;
    try { ahead = Number((await git(cwd, ['rev-list', '--count', `${upstream}..${branch}`])).trim()); } catch { continue; } // 上游已删等：跳过
    if (!Number.isInteger(ahead) || ahead <= 0) continue;
    const [head, ...subject] = (await git(cwd, ['log', '-1', '--format=%H %s', branch])).trim().split(' ');
    items.push({
      kind: 'unpushed', key: `${branch}:${head}`,
      evidence: clip(`分支 ${branch} 领先上游 ${ahead} 个提交（${upstream}），最新 ${short(head)} ${subject.join(' ')}`, MAX_EVIDENCE_CHARS),
    });
  }
  return items;
}

function parseWorktrees(output) {
  const list = [];
  let current = null;
  for (const line of String(output).split('\n')) {
    if (line.startsWith('worktree ')) { current = { path: line.slice(9), branch: null }; list.push(current); }
    else if (current && line.startsWith('branch ')) current.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return list;
}

/** ② 残留 worktree：附加 worktree 的分支已随 merged PR 合并（按 headRefName 匹配）。主工作区不算。 */
export async function checkMergedWorktrees({ cwd, git = defaultGit, mergedPrs = [] } = {}) {
  if (!await isGitRepo(git, cwd)) return [];
  const [main, ...extra] = parseWorktrees(await git(cwd, ['worktree', 'list', '--porcelain']));
  const byBranch = new Map();
  for (const pr of mergedPrs || []) if (pr?.headRefName && !byBranch.has(pr.headRefName)) byBranch.set(pr.headRefName, pr);
  const items = [];
  for (const worktree of extra) {
    const pr = worktree.branch && byBranch.get(worktree.branch);
    if (!pr) continue;
    const rel = main && worktree.path.startsWith(`${main.path}${path.sep}`) ? path.relative(main.path, worktree.path) : worktree.path;
    items.push({ kind: 'worktree', key: `${worktree.branch}:${worktree.path}`, evidence: clip(`worktree ${rel}（分支 ${worktree.branch}）已随 PR #${pr.number} 合并，未回收`, MAX_EVIDENCE_CHARS) });
  }
  return items;
}

// 台账宽松读取：能解析成对象的行都算（格式校验没过的行也写明了 PR，丢掉它会误报缺条目）。
function readLedgerLoose(cwd) {
  try {
    return readFileSync(path.join(cwd, LEDGER_RELATIVE_PATH), 'utf8').split('\n').flatMap(raw => {
      if (!raw.trim()) return [];
      try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' ? [parsed] : []; } catch { return []; }
    });
  } catch { return []; }
}

function ledgerCovers(entry, number) {
  if (Number(entry?.source?.pr) === number) return true;
  if (new RegExp(`-${number}$`).test(String(entry?.id ?? ''))) return true;
  return new RegExp(`#${number}(?!\\d)`).test(`${entry?.title ?? ''} ${entry?.summary ?? ''}`);
}

/** ③ 台账缺条目：since 之后合并的 PR 在 docs/fix-ledger.jsonl 里找不到对应条目。项目没有台账文件则不查。 */
export function checkLedgerGaps({ cwd, mergedPrs = [], since = null } = {}) {
  if (!cwd) return [];
  if (readLedger(cwd).missing) return [];
  const entries = readLedgerLoose(cwd);
  const sinceMs = since ? Date.parse(since) : NaN;
  const items = [];
  for (const pr of mergedPrs || []) {
    const number = Number(pr?.number);
    if (!Number.isSafeInteger(number) || number <= 0) continue;
    if (Number.isFinite(sinceMs) && !(Date.parse(pr.mergedAt) >= sinceMs)) continue;
    if (entries.some(entry => ledgerCovers(entry, number))) continue;
    items.push({ kind: 'ledger', key: `pr-${number}`, evidence: clip(`PR #${number}「${pr.title ?? ''}」已合并，docs/fix-ledger.jsonl 无对应条目`, MAX_EVIDENCE_CHARS) });
  }
  return items;
}

/** ④ 到期 followup：登记格式第二期定，本期只留接口。实现返回 [{ kind:'followup', key, evidence }]。 */
export async function checkFollowups() { return []; }

/** 默认取 merged PR：gh 在项目目录下列最近合并的 PR。gh 不可用时抛错，由调用方记错误。 */
export async function listMergedPrsWithGh(cwd, { limit = 30 } = {}) {
  const { stdout } = await execFileAsync('gh', ['pr', 'list', '--state', 'merged', '--limit', String(limit), '--json', 'number,title,headRefName,mergedAt'], { cwd, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  const list = JSON.parse(stdout || '[]');
  return Array.isArray(list) ? list : [];
}

const NEXT_STEP = {
  unpushed: '把未推送提交 git push 到远端（不该推的说明原因）',
  worktree: '回收已合并分支的 worktree（git worktree remove <路径>，必要时删本地分支）',
  ledger: '给已合并 PR 补 docs/fix-ledger.jsonl 条目（不需要登记的说明原因）',
  followup: '兑现到期的 followup，或说明改期原因',
};

/** 催办文案：列机器证据 + 对应自检步骤；超长截断，保证不超会话消息上限。 */
export function buildCloseoutMessage(session, items) {
  const head = [
    `【会话收口自检】本会话刚结束一轮，收口巡检在所在项目（${String(session?.project ?? '')}）的机器痕迹里发现以下未收口事项（仓库级事项每项只提醒一次，不一定都是本会话留下的）：`,
  ];
  const kinds = [...new Set(items.map(item => item.kind))];
  const tail = [
    '请逐项处理：',
    ...kinds.map((kind, index) => `${index + 1}. ${NEXT_STEP[kind] || '处理上述事项'}`),
    '处理完在本会话写一段收口汇报（做了什么、哪些不需要处理及原因）。本消息由无模型巡检自动发出，同一事项只提醒一次，状态变化才再提醒。',
  ].join('\n');
  const lines = [];
  let used = head.join('\n').length + tail.length + 40;
  for (const [index, item] of items.entries()) {
    const line = `- ${item.evidence}`;
    if (used + line.length + 1 > MAX_MESSAGE_CHARS) { lines.push(`- …另有 ${items.length - index} 项未列出`); break; }
    lines.push(line); used += line.length + 1;
  }
  return clip([...head, ...lines, tail].join('\n'), MAX_MESSAGE_CHARS);
}

function readState(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; }
}

function writeState(file, state) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * 扫描器。依赖全部可注入（测试用假实现）：
 * - listSessions()：会话列表（控制台 /api/scheduling-sessions 视图：id/status/busy/project/cwd/createdAt/updatedAt）；
 * - sendMessage(id, text)：直达唤醒（控制台 /api/scheduling-sessions/:id/messages）；
 * - postEvent(event)：session.closeout 审计事件（中台 /v1/events）；
 * - collectItems(session, { errors })：给出欠账事项；默认跑 ①–④ 四项核查，单项出错记入 errors 不影响其他项。
 * root 下落两个文件：去重表 session-closeout-sent.json、忙闲基线 session-closeout-state.json（重启不重催、不丢 busy→idle）。
 */
export function createSessionCloseoutScanner({
  root, listSessions, sendMessage, postEvent, now = () => Date.now(), log = console.log,
  git = defaultGit, listMergedPrs = listMergedPrsWithGh, checkDueFollowups = checkFollowups, collectItems = null,
} = {}) {
  if (!root) throw new Error('收口巡检需要运行目录');
  const sent = createSentStore({ file: path.join(root, SENT_FILE) });
  const stateFile = path.join(root, STATE_FILE);

  const defaultCollect = async (session, { errors }) => {
    const cwd = session.cwd;
    const items = [];
    const attempt = async (label, fn) => {
      try { items.push(...await fn()); } catch (error) { errors.push(`${session.id}/${label}：${error.message}`); }
    };
    let merged = null; // 每个会话只调一次 gh（失败也只调一次，后续各项拿同一个错误）
    const mergedPrs = () => (merged ||= Promise.resolve().then(() => listMergedPrs(cwd)));
    const repo = await isGitRepo(git, cwd);
    if (repo) {
      const scope = await repoScope({ cwd, git });
      const scoped = fn => async () => (await fn()).map(item => (scope ? { ...item, scope } : item));
      // merged PR 取不到时未推送核查照常跑（只是少了已合并排除）。
      const prsOrEmpty = async () => { try { return await mergedPrs(); } catch { return []; } };
      await attempt('未推送提交', scoped(async () => checkUnpushedCommits({ cwd, git, mergedPrs: await prsOrEmpty() })));
      await attempt('残留 worktree', scoped(async () => checkMergedWorktrees({ cwd, git, mergedPrs: await mergedPrs() })));
      await attempt('台账', scoped(async () => checkLedgerGaps({ cwd, mergedPrs: await mergedPrs(), since: session.createdAt })));
    }
    await attempt('followup', () => checkDueFollowups(session));
    return items;
  };
  const collect = collectItems || defaultCollect;

  async function scan() {
    const result = { checked: [], woken: [], errors: [] };
    try {
      const at = now();
      const tracked = trackSessionTransitions(await listSessions(), readState(stateFile), at);
      writeState(stateFile, tracked.state);
      for (const session of tracked.due) {
        result.checked.push(session.id);
        let items;
        try { items = await collect(session, { errors: result.errors }); }
        catch (error) { result.errors.push(`${session.id}：核查失败：${error.message}`); continue; }
        const fresh = (items || []).filter(item => item?.kind && item.key && !sent.has(closeoutItemId(session.id, item)));
        if (!fresh.length) continue;
        const ids = fresh.map(item => closeoutItemId(session.id, item));
        try { await sendMessage(session.id, buildCloseoutMessage(session, fresh)); }
        catch (error) { result.errors.push(`${session.id}：唤醒失败：${error.message}`); continue; }
        for (const id of ids) sent.add(id);
        result.woken.push(session.id);
        log(`[session-closeout] 已唤醒会话 ${session.id}：${fresh.length} 项欠账`);
        try {
          await postEvent({
            id: `console:session-closeout:${seg(session.id)}:${sha(ids.join(','))}`,
            type: 'session.closeout',
            subject: `session-closeout:${seg(session.id)}`,
            summary: clip(`会话收口欠账 ${fresh.length} 项：${fresh.map(item => item.kind).join('、')}`, 80),
            detail: JSON.stringify({ sessionId: session.id, project: session.project ?? null, kind: session.kind ?? null, wokenAt: new Date(at).toISOString(), items: fresh.map(item => ({ id: closeoutItemId(session.id, item), kind: item.kind, key: item.key, scope: item.scope ?? null, evidence: item.evidence })) }),
          });
        } catch (error) { result.errors.push(`${session.id}：审计事件投递失败：${error.message}`); }
      }
    } catch (error) {
      result.errors.push(`巡检失败：${error.message}`);
    }
    if (result.errors.length) log(`[session-closeout] 部分失败（下轮重试）：${result.errors.join('；')}`);
    return result;
  }

  return { scan };
}
