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
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadConsoleConfig } from '../src/config.mjs';
import { hubRequest } from '../src/hub.mjs';
import { checkSweepVersion, createPrReviewSweeper, readRecentAudit } from '../src/pr-review-sweep.mjs';
import { createReviewClaims } from '../src/review-claim.mjs';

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

// gh 绝对路径：launchd 环境 PATH 不含 homebrew，裸 'gh' 会 ENOENT（2026-12-09 巡检实证），按 AGENTS §9 写绝对路径。
const GH = process.env.AUTOLOOP_GH || (existsSync('/opt/homebrew/bin/gh') ? '/opt/homebrew/bin/gh' : (existsSync('/usr/local/bin/gh') ? '/usr/local/bin/gh' : 'gh'));

// 按分支查 open PR：在会话项目目录里跑 gh（仓库由该目录的 git 远端决定，--repo 缺省时不猜）。
async function lookupPr({ repo, head, project }) {
  const cwd = project && path.isAbsolute(project) ? project : process.cwd();
  const ghArgs = ['pr', 'list', '--state', 'open', '--head', head, '--limit', '5', '--json', 'number,title,headRefOid,url', ...(repo ? ['--repo', repo] : [])];
  const { stdout } = await execFileAsync(GH, ghArgs, { cwd, timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
  const list = JSON.parse(stdout || '[]');
  const hit = Array.isArray(list) ? list[0] : null;
  if (!hit?.number) return null;
  const match = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(String(hit.url ?? ''));
  return { number: hit.number, title: hit.title, headSha: hit.headRefOid, repo: repo || (match ? match[1] : null) };
}

// 跟踪中 PR 从 open 列表消失时单查真实状态，区分 MERGED（补发唤醒）与未合并 CLOSED（静默收口）。
async function lookupPrState({ repo, pr, project }) {
  const cwd = project && path.isAbsolute(project) ? project : process.cwd();
  const ghArgs = ['pr', 'view', String(pr), '--json', 'state,mergedAt,title,url', ...(repo ? ['--repo', repo] : [])];
  const { stdout } = await execFileAsync(GH, ghArgs, { cwd, timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
  const data = JSON.parse(stdout || '{}');
  const state = String(data?.state || '').toUpperCase();
  return {
    number: Number(pr),
    state,
    merged: state === 'MERGED' || Boolean(data?.mergedAt),
    mergedAt: data?.mergedAt || null,
    title: data?.title || null,
    url: data?.url || null,
  };
}

// deliveredAt 确认成功后，向 PR 追加脱敏机器评论标记供作者会话自查。
async function commentPr({ repo, pr, body, project }) {
  const cwd = project && path.isAbsolute(project) ? project : process.cwd();
  const ghArgs = ['pr', 'comment', String(pr), '--body', String(body), ...(repo ? ['--repo', repo] : [])];
  await execFileAsync(GH, ghArgs, { cwd, timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
  return { ok: true };
}

// 缺 --head 时回退：会话项目目录当前所在分支。
async function resolveBranch({ project }) {
  if (!project || !path.isAbsolute(project)) return null;
  const { stdout } = await execFileAsync('git', ['-C', project, 'branch', '--show-current'], { timeout: 10000 });
  return stdout.trim() || null;
}

const reviewClaims = createReviewClaims({ gh: GH });

// 已滚出 /v1/state 首页的终态审阅 run 按 ?before=<id+1> 单次定向取回（与 dag-service collectHubRuns 同口径）。
async function findHubRun(runId) {
  const num = Number(runId);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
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
  cachedStatePromise ||= hubRequest(config, '/v1/state');
  return cachedStatePromise;
};

const sweeper = createPrReviewSweeper({
  root: config.root,
  readAudit: () => readRecentAudit(path.join(config.root, 'permission-audit.jsonl')),
  lookupPr,
  lookupPrState,
  commentPr,
  resolveBranch,
  readRules: () => (rawRules || JSON.parse(readFileSync(config.rulesFile, 'utf8'))).rules || [],
  postEvent: event => hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }),
  readRuns: async () => (await readHubState())?.runs || [],
  readCards: async () => (await readHubState())?.cards || [],
  listSessions: () => consoleFetch(base, '/api/scheduling-sessions', { timeoutMs: 5000 }).catch(() => null),
  findRun: findHubRun,
  wake: (id, text) => consoleFetch(base, `/api/scheduling-sessions/${encodeURIComponent(id)}/messages`, { method: 'POST', body: { text } }),
  // 僵死审阅自愈（#790）与终态真实 holder 占位即时释放（#938）：取消卡住的 run、读取并精确释放已终态 run 的占位。
  cancelRun: id => hubRequest(config, `/v1/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }),
  inspectClaim: ({ repo, pr }) => reviewClaims.inspect({ repo, pr }),
  releaseClaim: ({ repo, pr, holder }) => reviewClaims.release({ repo, pr, holder }),
  log: line => console.error(line),
});

const result = await sweeper.sweep();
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
process.exit(0);
