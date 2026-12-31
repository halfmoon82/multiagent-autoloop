#!/usr/bin/env node
// sched.command 命令 agent 入口：Hub command 规则把它当作一轮执行；
// 在 src/sched-action.mjs 基础上接入受控动作 dag.register_patch（#857 原 DAG 整合审阅两阶段多补丁返工）：
// 校验目标业务节点 accepted 与隔离 worktree、记录原开发者/改派原因，绑定项目活跃调度会话登记 PR 独立审阅链。
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ACTION_TYPES,
  DISABLED_ACTIONS,
  MAX_ACTIONS_PER_ROUND,
  SchedActionError,
  actionKey,
  cancelEndpoint,
  consoleFetch,
  parseSchedulingSubject,
  runSchedActions,
  validateCancelRunId,
} from '../src/sched-action.mjs';
import { createRunStore, ROOT_NODE } from '../src/dag-run.mjs';
import { repoFromRemote } from '../src/pr-review-chain.mjs';
import { gitRepoOf, recordRegisteredPr, registerPrForReview } from '../src/pr-review-sweep.mjs';
import { SessionArchive, resolveContinuationChain } from '../src/session-archive.mjs';

const execFileAsync = promisify(execFile);
export const REGISTER_PATCH_ACTION = 'dag.register_patch';
export const CANCEL_DAG_ACTION = 'dag.cancel';
export const EXTENDED_ACTION_TYPES = Object.freeze([...ACTION_TYPES, REGISTER_PATCH_ACTION, CANCEL_DAG_ACTION]);

const AUDIT_DIR = 'sched-actions';
const PROCESSED_DIR = 'sched-actions-processed';
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const text = value => String(value ?? '').trim();
const normPath = value => {
  const s = text(value).replace(/[/\\]+$/, '');
  return s ? path.resolve(s) : '';
};

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

function appendAudit(root, entry) {
  const dir = path.join(root, AUDIT_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
  appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
}

function parseActionsWithSubject(context) {
  const events = Array.isArray(context?.events) ? context.events : [];
  const out = [];
  for (const event of events) {
    if (event?.type !== 'sched.command') continue;
    let detail = event.detail;
    if (typeof detail === 'string') {
      try { detail = JSON.parse(detail); } catch { detail = null; }
    }
    if (!detail || typeof detail !== 'object') continue;
    const list = Array.isArray(detail.actions) ? detail.actions : [detail];
    for (const item of list) {
      if (!item || typeof item !== 'object' || typeof item.action !== 'string') continue;
      const { action, ...params } = item;
      out.push({ eventId: event.id, subject: text(event.subject), action: action.trim(), params });
    }
  }
  return out;
}

function sessionFromSubject(subject) {
  return parseSchedulingSubject(subject);
}

function repoFromPrUrl(url) {
  return /github\.com[:/]([^/]+\/[^/]+?)(?:\/pull\/\d+|\.git)?(?:[/?#]|$)/.exec(text(url))?.[1] || null;
}

async function defaultLookupPr({ repo, pr }) {
  const { stdout } = await execFileAsync('gh', [
    'pr', 'view', String(pr), '--repo', repo, '--json', 'number,state,title,isDraft,headRefName,headRefOid,mergeCommit',
  ], { timeout: 30_000, maxBuffer: 1024 * 1024 });
  const data = JSON.parse(stdout || 'null');
  if (!data) return null;
  return {
    number: data.number,
    state: data.state,
    title: data.title,
    isDraft: data.isDraft,
    headRefName: data.headRefName,
    headSha: data.headRefOid,
    mergeCommit: data.mergeCommit?.oid ?? null,
  };
}

export async function findActiveProjectSchedulingSession(root, project, { requestedSession = null } = {}) {
  const targetProject = normPath(project);
  if (!targetProject) throw new SchedActionError('目标 DAG run 缺少有效项目路径');
  const archive = new SessionArchive(root);
  const { sessions } = await archive.loadAllDetailed({ markActive: false });
  const requested = text(requestedSession);
  if (requested && !SESSION_ID_RE.test(requested)) {
    throw new SchedActionError(`指定的调度会话 ID 格式非法：${requested}`);
  }
  if (requested) {
    const found = sessions.find(s => s.id === requested);
    if (found && (found.kind !== 'scheduling' || normPath(found.project) !== targetProject)) {
      throw new SchedActionError(`会话 ${requested} 不属于项目 ${project} 的调度会话`);
    }
    if (found && found.endStatus === 'active') return found.id;
  }
  const active = sessions.find(s => s.kind === 'scheduling' && s.endStatus === 'active' && normPath(s.project) === targetProject);
  if (active) return active.id;
  throw new SchedActionError(`项目 ${project} 当前没有活跃的调度会话，无法绑定修复 PR 审阅链`);
}

async function requireSubjectSchedulingSession(root, project, subject) {
  const sessionId = sessionFromSubject(subject);
  if (!sessionId) throw new SchedActionError('dag.cancel requires a scheduling:<session-id> subject');
  const targetProject = normPath(project);
  if (!targetProject) throw new SchedActionError('target DAG run has no valid project path');
  const archive = new SessionArchive(root);
  const { sessions } = await archive.loadAllDetailed({ markActive: false });
  const session = sessions.find(item => item.id === sessionId);
  if (!session) throw new SchedActionError('scheduling session ' + sessionId + ' does not exist; refusing DAG cancellation');
  if (session.kind !== 'scheduling') throw new SchedActionError('session ' + sessionId + ' is not a scheduling session');
  if (session.endStatus !== 'active') throw new SchedActionError('scheduling session ' + sessionId + ' is no longer active');
  if (normPath(session.project) !== targetProject) throw new SchedActionError('scheduling session ' + sessionId + ' belongs to another project');
  return session.id;
}

export async function dagCancel({ params, eventSubject = '', root, store, consoleCall = consoleFetch } = {}) {
  // 输入规范化 + 端点构造复用 src 单一口径，杜绝任意 URL / 越界 runId。
  const runId = validateCancelRunId(params?.runId);
  const runStore = store || createRunStore({ directory: path.join(root, 'dag-runs') });
  let dagRoot;
  try { dagRoot = runStore.getRun(runId); }
  catch (error) {
    const notFound = error?.code === 'ENOENT' || /ENOENT/.test(String(error?.message || ''));
    throw new SchedActionError('failed to read DAG run ' + runId + ': ' + error.message, { status: notFound ? 404 : 400, permanent: true });
  }
  if (dagRoot.nodeId !== ROOT_NODE) throw new SchedActionError('run ' + runId + ' is not a DAG root run');
  const sessionId = await requireSubjectSchedulingSession(root, dagRoot.project, eventSubject);
  const ownerSessionId = text(dagRoot.publish?.authorizationBasis?.sessionId);
  const owner = ownerSessionId ? resolveContinuationChain(root, ownerSessionId, { project: dagRoot.project, kind: 'scheduling' }) : null;
  if (!owner?.resolved || owner.sessionId !== sessionId) {
    throw new SchedActionError('DAG run is not proven to belong to the scheduling session in the command subject');
  }
  const result = await consoleCall(cancelEndpoint(runId), { body: {} });
  return { ok: true, runId, sessionId, result };
}

export async function dagRegisterPatch({
  params,
  eventSubject = '',
  root,
  store,
  rules = [],
  hub,
  lookupPr = null,
  repoOf = gitRepoOf,
} = {}) {
  const runId = text(params?.runId);
  const targetNodeId = text(params?.targetNodeId ?? params?.nodeId);
  if (!runId || !targetNodeId) throw new SchedActionError('dag.register_patch 缺 runId 或 targetNodeId');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(runId)) throw new SchedActionError('dag.register_patch 的 runId 格式无效');
  const runStore = store || createRunStore({ directory: path.join(root, 'dag-runs') });
  let dagRoot;
  try { dagRoot = runStore.getRun(runId); }
  catch (error) {
    const notFound = error?.code === 'ENOENT' || /ENOENT/.test(String(error?.message || ''));
    throw new SchedActionError(`读取 DAG run ${runId} 失败：${error.message}`, { status: notFound ? 404 : 400, permanent: true });
  }

  const sessionId = await findActiveProjectSchedulingSession(root, dagRoot.project, {
    requestedSession: params.session || params.sessionId || sessionFromSubject(eventSubject),
  });
  const repo = text(params.repo)
    || repoFromPrUrl(params.prUrl)
    || repoFromRemote(dagRoot.remoteUrl || '')
    || (await Promise.resolve(repoOf?.(dagRoot.project)).catch(() => null))
    || '';

  // 先做纯本地契约预检（目标节点已 accepted、隔离 worktree、改派原因齐全），不合法时绝不向外投递审阅事件。
  let preview;
  try {
    preview = runStore.validateReworkPatch(runId, { ...params, targetNodeId, repo, sessionId });
  } catch (error) {
    throw new SchedActionError(error.message, { status: 400, permanent: true });
  }

  const desiredState = preview.patch.state;
  let reviewRegistration = null;
  let headSha = params.headSha;
  let mergeCommit = params.mergeCommit;

  if (desiredState === 'open') {
    if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
      throw new SchedActionError('dag.register_patch 无法解析 GitHub 仓库 owner/name，无法登记 PR 审阅链');
    }
    if (typeof hub !== 'function') {
      throw new SchedActionError('缺少 Hub 连接，无法投递修复 PR 独立审阅事件', { status: 502, permanent: false });
    }
    const prLookup = lookupPr || defaultLookupPr;
    let foundPr = null;
    const wrappedLookup = async arg => {
      foundPr = await prLookup(arg);
      return foundPr;
    };
    const round = Number.isSafeInteger(Number(params.round)) && Number(params.round) > 0 ? Number(params.round) : 1;
    let reg;
    try {
      reg = await registerPrForReview({
        repo,
        pr: preview.patch.prNumber,
        round,
        session: sessionId,
        project: dagRoot.project,
        rules,
        repoOf,
        lookupPr: wrappedLookup,
        postEvent: event => hub('/v1/events', { method: 'POST', body: event, auth: 'source' }),
      });
    } catch (error) {
      throw new SchedActionError(`投递修复 PR 审阅事件失败：${error.message}`, { status: 502, permanent: false });
    }
    if (!reg.registered) {
      throw new SchedActionError(`修复 PR #${preview.patch.prNumber} 审阅链登记未通过：${reg.reason}`, { status: 400, permanent: true });
    }
    recordRegisteredPr(root, {
      repo,
      pr: reg.number,
      branch: reg.branch,
      session: sessionId,
      project: dagRoot.project,
      round,
    });
    if (headSha === undefined && foundPr?.headSha) headSha = foundPr.headSha;
    reviewRegistration = { event: reg.event, rule: reg.rule, session: sessionId, duplicate: reg.duplicate };
  } else if (repo && (headSha === undefined || mergeCommit === undefined)) {
    const prLookup = lookupPr || (dagRoot.mirrorPath && existsSync(dagRoot.mirrorPath) ? defaultLookupPr : null);
    const foundPr = prLookup ? await Promise.resolve(prLookup({ repo, pr: preview.patch.prNumber })).catch(() => null) : null;
    if (headSha === undefined && foundPr?.headSha) headSha = foundPr.headSha;
    if (mergeCommit === undefined && foundPr?.mergeCommit) mergeCommit = foundPr.mergeCommit;
  }

  let saved;
  try {
    saved = runStore.registerReworkPatch(runId, {
      ...params,
      targetNodeId,
      repo,
      sessionId,
      ...(headSha !== undefined ? { headSha } : {}),
      ...(mergeCommit !== undefined ? { mergeCommit } : {}),
    });
  } catch (error) {
    if (error?.name === 'DagRunError') throw new SchedActionError(error.message, { status: 400, permanent: true });
    throw new SchedActionError(error.message, { status: 503, permanent: false });
  }
  return {
    ok: true,
    runId,
    nodeId: saved.nodeId,
    sessionId,
    patch: saved.patch,
    ...(reviewRegistration ? { reviewRegistration } : {}),
  };
}

export async function runExtendedSchedActions({
  context,
  root,
  store = null,
  hub,
  rules = [],
  fetch: consoleCall = consoleFetch,
  lookupPr = null,
  repoOf = gitRepoOf,
  now = new Date(),
} = {}) {
  if (!root) throw new SchedActionError('缺运行目录 root');
  const actions = parseActionsWithSubject(context);
  if (!actions.some(item => item.action === REGISTER_PATCH_ACTION || item.action === CANCEL_DAG_ACTION)) {
    return runSchedActions({ context, root, hub, rules, fetch: consoleCall, now });
  }
  const results = [];
  const skipped = [];
  actions.forEach((item, index) => {
    if (index >= MAX_ACTIONS_PER_ROUND) {
      skipped.push({ action: item.action, reason: `超过每轮上限 ${MAX_ACTIONS_PER_ROUND} 个动作` });
    }
  });
  for (const item of actions.slice(0, MAX_ACTIONS_PER_ROUND)) {
    const { action, params, eventId, subject } = item;
    if (action !== REGISTER_PATCH_ACTION && action !== CANCEL_DAG_ACTION) {
      const sub = await runSchedActions({
        context: { events: [{ id: eventId, type: 'sched.command', subject, detail: JSON.stringify({ action, ...params }) }] },
        root, hub, rules, fetch: consoleCall, now,
      });
      results.push(...sub.results);
      skipped.push(...sub.skipped);
      continue;
    }
    const key = actionKey({ eventId, action, params });
    if (DISABLED_ACTIONS[action]) {
      const result = { error: DISABLED_ACTIONS[action] };
      results.push({ action, key, ok: false, permanent: true, result });
      appendAudit(root, { action, key, ok: false, result });
      continue;
    }
    const marker = path.join(root, PROCESSED_DIR, `${key}.json`);
    if (existsSync(marker)) {
      skipped.push({ action, key, reason: '已处理（幂等）' });
      continue;
    }
    let result;
    let permanent = true;
    try {
      result = action === CANCEL_DAG_ACTION
        ? await dagCancel({ params, eventSubject: subject, root, store, consoleCall })
        : await dagRegisterPatch({ params, eventSubject: subject, root, store, rules, hub, lookupPr, repoOf });
    } catch (error) {
      result = { error: String(error?.message || error) };
      permanent = error instanceof SchedActionError
        ? error.permanent !== false
        : Number(error?.status) >= 400 && Number(error?.status) < 500;
    }
    const ok = !result?.error;
    results.push({ action, key, ok, permanent, result });
    if (ok || permanent) writeJsonAtomic(marker, { action, key, ok, result, at: new Date().toISOString() });
    appendAudit(root, { action, key, ok, permanent, result });
  }
  const failed = results.filter(item => !item.ok);
  return { processed: results.length, results, skipped, failed };
}

export async function main({ env = process.env, ...deps } = {}) {
  const contextFile = env.AGENT_AUTOLOOP_CONTEXT;
  if (!contextFile || !existsSync(contextFile)) {
    console.error('没跑成：AGENT_AUTOLOOP_CONTEXT 未指向可读的 context.json');
    return { ok: false };
  }
  const context = readJson(contextFile);
  const root = env.AGENT_AUTOLOOP_HOME;
  if (!root) {
    console.error('没跑成：缺 AGENT_AUTOLOOP_HOME');
    return { ok: false };
  }
  const { loadConsoleConfig } = await import('../src/config.mjs');
  const { hubRequest } = await import('../src/hub.mjs');
  const config = loadConsoleConfig(root);
  const rules = deps.rules ?? (readJson(config.rulesFile)?.rules || []);
  const hub = deps.hub ?? ((pathname, opts) => hubRequest(config, pathname, opts));
  const out = await runExtendedSchedActions({
    context,
    root,
    hub,
    rules,
    store: deps.store ?? null,
    fetch: deps.fetch ?? consoleFetch,
    lookupPr: deps.lookupPr ?? null,
    repoOf: deps.repoOf ?? gitRepoOf,
  });
  const transient = out.failed.filter(item => !item.permanent);
  if (transient.length) console.log(`没跑成：${transient.length} 个调度动作临时失败（${transient.map(item => item.result.error).join('；').slice(0, 300)}）`);
  else if (out.failed.length) console.log(`调度动作被拒 ${out.failed.length} 个：${out.failed.map(item => `${item.action}：${item.result.error}`).join('；').slice(0, 300)}`);
  else if (!out.processed) console.log(`没事可做：没有需要执行的调度动作${out.skipped.length ? `（跳过 ${out.skipped.length} 个）` : ''}`);
  else console.log(`已执行 ${out.processed} 个调度动作：${out.results.map(item => item.action).join('、')}`);
  return { ok: transient.length === 0, transient: transient.length, failed: out.failed.length };
}

const isCliEntry = Boolean(process.argv[1]) && (() => {
  const selfPath = fileURLToPath(import.meta.url);
  try { return realpathSync(process.argv[1]) === realpathSync(selfPath); }
  catch { return path.resolve(process.argv[1]) === selfPath; }
})();

if (isCliEntry) {
  main().then(result => {
    if (!result?.ok) process.exitCode = 1;
  }).catch(error => {
    console.error(`sched-action 没跑成：${error?.message || error}`);
    process.exitCode = 1;
  });
}
