#!/usr/bin/env node
// PR 审阅事件链巡检 CLI（无模型）：跑一轮 src/pr-review-sweep.mjs 后退出。
// 运行形态：Hub 规则「PR审阅链巡检」cron */5 调用本脚本（规则登记属运行目录，部署时按授权写入）。
// 用法：AGENT_AUTOLOOP_HOME=<运行目录> node scripts/pr-review-sweep.mjs [--console http://127.0.0.1:50761] [--json]
// 登记：读权限审计里普通会话成功的 gh pr create → 按分支查 PR 号 → 按会话项目投该项目审阅规则的事件。
// 回传：读中台状态里审阅/返工 run 的结论 → 唤醒作者会话（控制台会话消息 API）→ CHANGES 串返工、返工完成串复审。
// 自愈：审阅中 head 前进自动重派审阅；审阅轮次僵死（claimed 超 20 分钟无终态，PR_REVIEW_STUCK_MS 可调）自动取消并释放占位后按同 head 重投（满 2 次升级作者会话）；审阅通过但过宽限未合并自动重派合并（满 3 次升级作者会话）。
// 单项失败只打印、退出码仍为 0（巡检不阻塞主流程，下轮重试）；读不到运行目录配置才以 1 退出。
import path from 'node:path';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadConsoleConfig } from '../src/config.mjs';
import { DetourError, withStateLockAsync } from '../src/detour.mjs';
import { hubRequest, readSchedulingEvent } from '../src/hub.mjs';
import { numericEventId } from '../src/hub-scheduling-session.mjs';
import { canonicalizeRepo, repoAliasesFor } from '../src/pr-review-chain.mjs';
import {
  SWEEP_LOCK_BUSY_EXIT_CODE,
  SWEEP_LOCK_BUSY_STATUS,
  checkSweepVersion,
  createPrReviewSweeper,
  readRecentAudit,
  resolveGhExecutable,
} from '../src/pr-review-sweep.mjs';
import { createReviewClaims } from '../src/review-claim.mjs';
import { readHubSnapshotState } from '../src/card-closeout.mjs';
import { closeAllSharedHubDbs, createUsageRunsReader } from '../src/hub-usage-db.mjs';

const execFileAsync = promisify(execFile);
const CONSOLE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function args(argv = process.argv.slice(2)) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '');
    options[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return options;
}

function localConsole(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('--console 只接受本机 http://127.0.0.1:<端口>');
  return url.origin;
}

async function consoleFetch(base, pathname, { method = 'GET', body, timeoutMs = 15000 } = {}) {
  let response;
  try {
    response = await fetch(`${base}${pathname}`, {
      method,
      headers: method === 'GET' ? {} : { 'x-console-request': '1', 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) { throw new Error(`连不上控制台：${error.message}`); }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const err = new Error(data?.error || `控制台 ${pathname} 返回 ${response.status}`);
    err.status = response.status;
    throw err;
  }
  return data;
}

let config;
const options = args();
try { config = loadConsoleConfig(); }
catch (error) { console.error(`没跑成：${error.message}`); process.exit(1); }

const base = localConsole(options.console || process.env.AUTOLOOP_CONSOLE_URL || `http://127.0.0.1:${process.env.AUTOLOOP_CONSOLE_PORT || 50761}`);

// gh 绝对路径：优先 AUTOLOOP_GH，其次按 PATH 与常见安装目录（含 Homebrew）解析可执行文件，避免 launchd 极简 PATH 报 ENOENT（AGENTS §9）。
const GH = resolveGhExecutable(process.env);

// 分支查询只看 open；已知 PR 号时可核实 MERGED / CLOSED。
async function lookupPr({ repo, head, pr, project }) {
  const requestedCwd = project && path.isAbsolute(project) ? project : process.cwd();
  // 已回收的 worktree 目录不存在时 execFile 会报 spawn gh ENOENT，回退到当前目录。
  const cwd = existsSync(requestedCwd) ? requestedCwd : process.cwd();
  // 同 head 有界重审（#1504）要据此判断 CI 是否跑完/失败，必须随查询取回 statusCheckRollup。
  const ghArgs = pr
    ? ['pr', 'view', String(pr), '--json', 'number,state,headRefOid,statusCheckRollup']
    : ['pr', 'list', '--state', 'open', '--head', head, '--limit', '5', '--json', 'number,title,headRefOid,url,statusCheckRollup'];
  if (repo) ghArgs.push('--repo', repo);
  const { stdout } = await execFileAsync(GH, ghArgs, { cwd, timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
  const list = JSON.parse(stdout);
  if (pr) return list;
  const hit = Array.isArray(list) ? list[0] : null;
  if (!hit?.number) return null;
  const match = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(String(hit.url ?? ''));
  return { number: hit.number, title: hit.title, headSha: hit.headRefOid, statusCheckRollup: hit.statusCheckRollup, repo: repo || (match ? match[1] : null) };
}

async function ensureWakeMarker({ repo, pr, verdict, body }) {
  const canonical = canonicalizeRepo(repo);
  if (!canonical) throw new Error('PR 仓库缺失');
  const options = { timeout: 30000, maxBuffer: 16 * 1024 * 1024 };
  const candidates = [];
  for (const cand of [String(repo ?? '').trim(), ...repoAliasesFor(repo), canonical]) {
    if (cand && !candidates.some(item => item.toLowerCase() === cand.toLowerCase())) candidates.push(cand);
  }
  const prefix = `<!-- autoloop-review-wake:v1 {"pr":${pr},"verdict":"${verdict}","at":"`;
  let lastError;
  for (let i = 0; i < candidates.length; i += 1) {
    const targetRepo = candidates[i];
    try {
      // 先查同结论标记，覆盖 GitHub 已写入但请求响应中断的情况。
      const { stdout } = await execFileAsync(GH, [
        'api', '--paginate', '--slurp', `repos/${targetRepo}/issues/${pr}/comments?per_page=100`,
      ], options);
      if (JSON.parse(stdout).flat().some(comment => String(comment.body || '').startsWith(prefix))) return;
      await execFileAsync(GH, ['pr', 'comment', String(pr), '--repo', targetRepo, '--body', body], options);
      return;
    } catch (error) {
      lastError = error;
      const msg = String(error?.stderr || error?.message || error || '');
      if (i + 1 < candidates.length && /Could not resolve to a Repository|repository.*not found|HTTP 404/i.test(msg)) continue;
      throw error;
    }
  }
  throw lastError;
}

async function wakeSession(id, text, { eventId, retry }) {
  const tail = `<!-- ${eventId} -->`;
  if (retry) {
    const sessions = await consoleFetch(base, `/api/scheduling-sessions?id=${encodeURIComponent(id)}`);
    const session = Array.isArray(sessions) ? sessions.find(entry => entry.id === id) : null;
    // 本地和 Hub 会话均通过现有会话视图暴露转录和排队消息。
    if ([...(session?.messages || []).filter(message => message.role === 'user'), ...(session?.queued || [])]
      .some(message => String(message.text || '').trimEnd().endsWith(tail))) return;
  }
  return consoleFetch(base, `/api/scheduling-sessions/${encodeURIComponent(id)}/messages`, {
    method: 'POST',
    body: { text: `${text}\n\n${tail}`, idempotencyKey: eventId },
  });
}

// 缺 --head 时回退：会话项目目录当前所在分支。
async function resolveBranch({ project }) {
  if (!project || !path.isAbsolute(project)) return null;
  const { stdout } = await execFileAsync('git', ['-C', project, 'branch', '--show-current'], { timeout: 10000 });
  return stdout.trim() || null;
}

const reviewClaims = createReviewClaims({ gh: GH });

let localRunsReader = null;
// 已滚出快照首页的终态审阅 run 优先按编号读本地 hub.db（复用同一连接），无本地库时按 ?before=<id+1> 定向取回。
async function findHubRun(runId) {
  const num = Number(runId);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  if (process.env.HUB_SNAPSHOT_ENABLED !== '0' && existsSync(path.join(config.root, 'hub.db'))) {
    try {
      localRunsReader ||= createUsageRunsReader(config.root);
      const rows = await localRunsReader.readRunsByIds([num]);
      if (rows.length) return rows[0];
    } catch { /* 本地库不可读时退回定向页 */ }
  }
  const snapshot = await hubRequest(config, `/v1/state?before=${num + 1}`);
  return (snapshot?.runs || []).find(r => Number(r?.id) === num) || null;
}

let rawRules = null;
try { rawRules = JSON.parse(readFileSync(config.rulesFile, 'utf8')); } catch { rawRules = null; }
const versionCheck = checkSweepVersion({
  scriptDir: CONSOLE_DIR,
  root: config.root,
  rawRules,
  expectedVersion: process.env.AUTOLOOP_EXPECTED_VERSION || null,
});
if (versionCheck.mismatch && versionCheck.warning) {
  console.error(`[pr-review-chain] ${versionCheck.warning}`);
}

let cachedStatePromise = null;
const readHubState = () => {
  cachedStatePromise ||= readHubSnapshotState(config, { log: line => console.error(line) });
  return cachedStatePromise;
};

async function postEvent(event) {
  const posted = await hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' });
  if (event.id.startsWith('console:pr-review-wake:') && posted?.duplicate
    && Array.isArray(posted.routed) && !posted.routed.length && numericEventId(posted)) {
    const previous = await readSchedulingEvent(config, posted.event);
    if (previous?.routed !== true && !Array.isArray(previous?.routed)) throw new Error('未核实到 Hub 事件路由');
    return { ...posted, routed: previous.routed };
  }
  return posted;
}

const sweeper = createPrReviewSweeper({
  root: config.root,
  readAudit: () => readRecentAudit(path.join(config.root, 'permission-audit.jsonl')),
  lookupPr,
  lookupPrState: lookupPr,
  resolveBranch,
  readRules: () => (rawRules || JSON.parse(readFileSync(config.rulesFile, 'utf8'))).rules || [],
  postEvent,
  readRuns: async () => (await readHubState())?.runs || [],
  readCards: async () => (await readHubState())?.cards || [],
  listSessions: () => consoleFetch(base, '/api/scheduling-sessions', { timeoutMs: 5000 }).catch(() => null),
  findRun: findHubRun,
  wake: wakeSession,
  ensureWakeMarker,
  // 僵死审阅自愈（#790）与终态真实 holder 占位即时释放（#938）：取消卡住的 run、读取并精确释放已终态 run 的占位。
  cancelRun: id => hubRequest(config, `/v1/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }),
  inspectClaim: ({ repo, pr }) => reviewClaims.inspect({ repo, pr }),
  releaseClaim: ({ repo, pr, holder }) => reviewClaims.release({ repo, pr, holder }),
  edgeObservedAt: typeof options['observed-at'] === 'string' ? options['observed-at'] : (process.env.PR_REVIEW_EDGE_OBSERVED_AT || null),
  log: line => console.error(line),
});

const lockDir = path.join(config.root, '.pr-review-sweep');
let exitCode = 0;
try {
  let result;
  try {
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    result = await withStateLockAsync({ root: lockDir }, sweeper.sweep, { timeoutMs: 100, staleMs: 30 * 60_000 });
  } catch (error) {
    const lockBusy = error instanceof DetourError || /状态被其他操作占用/.test(String(error?.message || ''));
    if (lockBusy) {
      // G4：撞锁不再静默以 0 退出，返回机器可读 lock_busy 状态与独立退出码供父进程保留边沿标记并自动重试。
      const payload = {
        ok: false,
        status: SWEEP_LOCK_BUSY_STATUS,
        lockBusy: true,
        code: 'LOCK_BUSY',
        message: error.message,
      };
      if (options.json === true) console.log(JSON.stringify(payload, null, 2));
      else console.error(`[pr-review-chain] 巡检状态锁被占用（${SWEEP_LOCK_BUSY_STATUS}）：${error.message}`);
      exitCode = SWEEP_LOCK_BUSY_EXIT_CODE;
    } else {
      console.error(`[pr-review-chain] 巡检无法取得状态锁：${error.message}`);
      exitCode = 1;
    }
    result = null;
  }
  if (result) {
    const output = {
      ...result,
      versionCheck,
      ...(versionCheck.mismatch && versionCheck.warning ? { warnings: [versionCheck.warning] } : {}),
    };
    if (options.json === true) console.log(JSON.stringify(output, null, 2));
    else if (result.requested.length || result.reported.length || result.reworked.length || (result.healed || []).length || (result.releasedClaims || []).length) {
      console.log(`PR 审阅链：登记审阅 ${result.requested.length}，回传结论 ${result.reported.length}，串返工/复审 ${result.reworked.length}，卡住自愈 ${(result.healed || []).length}，释放终态占位 ${(result.releasedClaims || []).length}。`);
      if (versionCheck.mismatch && versionCheck.warning) console.log(versionCheck.warning);
    } else {
      console.log(versionCheck.mismatch && versionCheck.warning
        ? `没事可做：没有新开的 PR，也没有待回传的审阅结论。${versionCheck.warning}`
        : '没事可做：没有新开的 PR，也没有待回传的审阅结论。');
    }
    for (const error of result.errors) console.error(`  ${error}`);
  }
} finally {
  localRunsReader?.close?.();
  closeAllSharedHubDbs();
}
process.exit(exitCode);
