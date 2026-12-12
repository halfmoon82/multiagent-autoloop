import { chmodSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isWithin } from './session-permission.mjs';
import { withStateLockAsync, readDetours } from './detour.mjs';
import { defaultGit, parseStatusEntries } from './git-safe.mjs';
import { normalizeProjectPath } from './dag.mjs';
import { defaultModelOf, resolveSessionExecution } from './session-execution.mjs';
import { resolveExecutable } from './platform-probe.mjs';
import { localConsoleUrl } from './console-acp-plugin.mjs';
import {
  applyOptStageFailover,
  buildOptReport,
  buildOptStageEvent,
  buildOptStagePrompt,
  buildSourceAuditCard,
  buildSourceAuditDagPlan,
  formatOptStageFailures,
  isOptModelDetoured,
  nextOptStage,
  normalizeAuditDirections,
  OPT_MODES,
  OPT_SWEEP_RULE_NAME,
  optKey,
  optStageAgentId,
  optStageEventType,
  parseSourceAuditOutcome,
  pickFallbackOptPlatform,
  redactOptText,
  selectOptChainRoster,
  validateOptRequest,
} from './opt-chain.mjs';

export const OPT_STATE_FILE = 'opt-chain-state.json';
export const OPT_MAX_BASELINE_FILE_BYTES = 300 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
const STATE_LIMIT = 200;
const STAGE_TIMEOUT_MS = 30 * 60_000;
const IGNORED_TRANSIENT_PREFIXES = ['.review-artifacts/', '.release-staging/', '.worktrees/', 'worktrees/'];
const NON_CODE_SHARED_PREFIXES = ['docs/', 'apk/', ...IGNORED_TRANSIENT_PREFIXES];
function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw new Error(`opt-chain 状态无法读取：${path.basename(file)}`); }
}
function atomic(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); chmodSync(tmp, 0o600); renameSync(tmp, file); }
  finally { if (existsSync(tmp)) unlinkSync(tmp); }
}
function readState(root) {
  const state = readJson(path.join(root, OPT_STATE_FILE), { chains: {} });
  if (!state?.chains || typeof state.chains !== 'object' || Array.isArray(state.chains)) throw new Error('opt-chain 状态格式无效');
  return state;
}

export function readOptChainState(root) {
  if (!root || !path.isAbsolute(root)) return { chains: {} };
  try { return readState(root); }
  catch { return { chains: {} }; }
}

const resultPath = (root, eventId) => path.join(root, 'opt-chains', `${optKey(eventId)}.result.json`);
function readStageResult(root, chain) {
  const result = readJson(resultPath(root, chain.eventId), null);
  const platform = chain.roster.stages[chain.stage];
  if (result?.eventId !== chain.eventId || result.platform !== platform.id || (result.model ?? null) !== (platform.model ?? null)
    || typeof result.summary !== 'string' || !result.summary.trim() || result.summary.length > 6000) throw new Error('优化棒次缺少匹配的完整结论；不能用 Hub 首行摘要代替源码证据');
  return redactOptText(result.summary);
}

const isTransientIgnored = rel => {
  const clean = String(rel || '').replaceAll('\\', '/').replace(/^\.\//, '');
  return IGNORED_TRANSIENT_PREFIXES.some(prefix => clean === prefix.slice(0, -1) || clean.startsWith(prefix));
};

const isNonCodeSharedPath = rel => {
  const clean = String(rel || '').replaceAll('\\', '/').replace(/^\.\//, '');
  return NON_CODE_SHARED_PREFIXES.some(prefix => clean === prefix.slice(0, -1) || clean.startsWith(prefix));
};

async function hashFileStream(file, maxBytes = OPT_MAX_BASELINE_FILE_BYTES, projectRoot = null) {
  const stat = lstatSync(file);
  if (projectRoot && !stat.isSymbolicLink()) {
    const realRoot = realpathSync.native(projectRoot);
    const realTarget = realpathSync.native(file);
    if (!isWithin(realRoot, realTarget)) throw new Error(`只读基线拒绝工作区外符号链接路径：${path.basename(file)}`);
  }
  if (stat.size > maxBytes) throw new Error(`只读核验无法为超过 300MB 的超大文件建立基线（${path.basename(file)}）`);
  const fileHash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file, { highWaterMark: 64 * 1024 });
    stream.on('data', chunk => fileHash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return fileHash.digest();
}

function expandFocusDirectory(project, relDir, out, depth = 0) {
  if (depth > 3 || out.size >= 120) return;
  const absDir = path.join(project, relDir);
  let entries = [];
  try { entries = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (isTransientIgnored(childRel)) continue;
    if (entry.isDirectory()) expandFocusDirectory(project, childRel, out, depth + 1);
    else if (entry.isFile() || entry.isSymbolicLink()) out.add(childRel);
    if (out.size >= 120) break;
  }
}

function resolveChainLockedFiles({ root, project, session, request, artifacts = null }) {
  const locked = new Set();
  const addCandidate = raw => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    let normalized;
    try { normalized = normalizeProjectPath(raw.trim()); } catch { return; }
    if (!normalized || isTransientIgnored(normalized)) return;
    const abs = path.join(project, normalized);
    if (existsSync(abs)) {
      try {
        const st = lstatSync(abs);
        if (st.isDirectory()) { expandFocusDirectory(project, normalized, locked); return; }
        locked.add(normalized);
        return;
      } catch { /* ignore */ }
    }
    if (/[/.]/.test(normalized) && !/\s/.test(normalized)) locked.add(normalized);
  };
  for (const item of Array.isArray(request?.focus) ? request.focus : []) addCandidate(item);
  for (const item of Array.isArray(artifacts) ? artifacts : []) {
    addCandidate(typeof item === 'string' ? item : item?.path);
  }
  if (root && session) {
    const sessDir = path.join(root, 'console-sessions');
    const confirmFile = path.join(sessDir, `${session}.design-confirm.json`);
    if (existsSync(confirmFile)) {
      try { addCandidate(JSON.parse(readFileSync(confirmFile, 'utf8'))?.previewPath); } catch { /* ignore */ }
    }
    const sessFile = path.join(sessDir, `${session}.json`);
    if (existsSync(sessFile)) {
      try {
        const archived = JSON.parse(readFileSync(sessFile, 'utf8'));
        for (const item of Array.isArray(archived?.artifacts) ? archived.artifacts : []) {
          addCandidate(typeof item === 'string' ? item : item?.path);
        }
        for (const msg of Array.isArray(archived?.messages) ? archived.messages : []) {
          if (msg?.role !== 'agent' || typeof msg.text !== 'string') continue;
          for (const hit of msg.text.matchAll(/\b(docs\/(?:design\/[A-Za-z0-9._/-]+|dag-plans\/[A-Za-z0-9._/-]+|[A-Za-z0-9._/-]*(?:prd|spec|design|issues|plan)[A-Za-z0-9._/-]*)\.(?:md|html|json))\b/gi)) addCandidate(hit[1]);
        }
      } catch { /* ignore */ }
    }
  }
  return [...locked].sort();
}

export async function snapshotOptWorkspace(project, { git = defaultGit, isolated = false, lockedFiles = null, chain = null } = {}) {
  const effectiveLocked = Array.isArray(lockedFiles) ? lockedFiles : (Array.isArray(chain?.lockedFiles) ? chain.lockedFiles : null);
  const useIsolated = Boolean(isolated || chain || effectiveLocked);
  if (useIsolated) {
    const head = await git(project, ['rev-parse', 'HEAD']);
    const hash = createHash('sha256').update('isolated-v1\0').update(head).update('\0');
    for (const rel of [...new Set(effectiveLocked || [])].sort()) {
      if (isTransientIgnored(rel)) continue;
      let normalized;
      try { normalized = normalizeProjectPath(rel); } catch { continue; }
      const abs = path.join(project, normalized);
      if (!existsSync(abs)) {
        hash.update(`missing\0${normalized}\0`);
        continue;
      }
      const stat = lstatSync(abs);
      if (stat.isSymbolicLink()) hash.update(`link\0${normalized}\0${readlinkSync(abs)}\0`);
      else if (stat.isFile()) {
        hash.update(`file\0${normalized}\0`);
        hash.update(await hashFileStream(abs, OPT_MAX_BASELINE_FILE_BYTES, project));
      }
    }
    // 对非共享产物目录的已跟踪源码改动保留只读保护，彻底忽略同仓未跟踪文件与隔壁会话的 docs/apk/.review-artifacts/.release-staging 写入
    const trackedStatus = await git(project, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=no']);
    for (const entry of parseStatusEntries(trackedStatus)) {
      if (isNonCodeSharedPath(entry.file)) continue;
      hash.update(`tracked\0${entry.code || ''}\0${entry.file}\0`);
      if (entry.deleted) continue;
      const abs = path.join(project, entry.file);
      if (!existsSync(abs)) continue;
      const stat = lstatSync(abs);
      if (stat.isSymbolicLink()) hash.update(readlinkSync(abs));
      else if (stat.isFile()) hash.update(await hashFileStream(abs, OPT_MAX_BASELINE_FILE_BYTES, project));
    }
    return hash.digest('hex');
  }

  const head = await git(project, ['rev-parse', 'HEAD']);
  const status = await git(project, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const diff = await git(project, ['diff', '--binary', 'HEAD', '--']);
  const hash = createHash('sha256').update(head).update(status).update(diff);
  for (const entry of parseStatusEntries(status)) {
    if (entry.deleted || isTransientIgnored(entry.file)) continue;
    const file = path.join(project, entry.file);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) hash.update(readlinkSync(file));
    else if (stat.isFile()) hash.update(await hashFileStream(file));
  }
  return hash.digest('hex');
}

export async function readOptEnvironment(root, { probePlatform: probe } = {}) {
  const { discoverPlatforms } = await import('./platform-models.mjs');
  const { probePlatform, verdictOf } = await import('./platform-probe.mjs');
  const raw = readJson(path.join(root, 'rules.json'), {});
  const settings = readJson(path.join(root, 'platform-models.json'), {});
  const policy = readJson(path.join(root, 'detour-policy.json'), {});
  if (!settings.roles) settings.roles = policy.defaults || {};
  // Aliases of a host share discovery, but only the installed platform ID has a stage receiver.
  const installed = Object.keys(raw.agents || {}).filter(id => raw.rules?.some(rule => rule.to === optStageAgentId(id) && rule.when?.types?.includes(optStageEventType(id))));
  const platforms = discoverPlatforms({ ...raw, agents: Object.fromEntries(installed.map(id => [id, raw.agents[id]])) }, {
    catalog: {}, probe: () => ({}), includeAntigravity: false,
  });
  await Promise.all(platforms.map(async p => {
    const capability = await (probe || probePlatform)(raw.agents[p.id]);
    p.verdict = verdictOf(raw.agents[p.id], capability);
    p.availability = p.verdict === 'broken' ? 'unavailable' : 'unknown';
  }));
  return { platforms, settings, detours: readDetours({ root }), agents: raw.agents };
}

export function createOptChainSweeper({ root, readEnvironment = () => readOptEnvironment(root), postEvent, readEvent, wake, postCard = null,
  readHubState = null, resumeRule = null, snapshot = snapshotOptWorkspace, now = Date.now, stageTimeoutMs = STAGE_TIMEOUT_MS } = {}) {
  if (!path.isAbsolute(root || '') || ![postEvent, readEvent, wake].every(fn => typeof fn === 'function')) throw new Error('opt-chain 需要运行目录和 Hub/会话接口');
  const directory = path.join(root, 'opt-chains');
  const save = state => atomic(path.join(root, OPT_STATE_FILE), state);
  async function ensureSweepRuleResumed() {
    let fetchState = readHubState;
    let callResume = resumeRule;
    if ((!fetchState || !callResume) && existsSync(path.join(root, 'config.json'))) {
      try {
        const [{ loadConsoleConfig }, { hubRequest }] = await Promise.all([import('./config.mjs'), import('./hub.mjs')]);
        const cfg = loadConsoleConfig(root);
        if (cfg?.hubUrl) {
          fetchState ||= () => hubRequest(cfg, '/v1/state');
          callResume ||= (name, reason) => hubRequest(cfg, `/v1/rules/${encodeURIComponent(name)}/resume`, { method: 'POST', body: { reason } });
        }
      } catch { return false; }
    }
    if (typeof fetchState !== 'function' || typeof callResume !== 'function') return false;
    try {
      const hubState = await fetchState();
      const nowMs = now();
      const pausedInList = Array.isArray(hubState?.pauses) && hubState.pauses.some(p =>
        p?.name === OPT_SWEEP_RULE_NAME && (!p.until || Date.parse(String(p.until)) > nowMs));
      const pausedInRules = Array.isArray(hubState?.rules) && hubState.rules.some(r =>
        r?.name === OPT_SWEEP_RULE_NAME && (r.paused === true || r.status === 'paused'));
      if (!pausedInList && !pausedInRules) return false;
      await callResume(OPT_SWEEP_RULE_NAME, '启动设计挑战或源码体检，自动恢复优化编排巡检');
      return true;
    } catch { return false; }
  }
  async function recoverCheckpoint(entries, { effectiveMode, session, project, effectiveDigest, request, baseline, roster }) {
    if (!roster || roster.mode === 'unavailable') return null;
    const candidates = entries
      .filter(c => c && c.status === 'failed'
        && (c.mode || 'source-audit') === effectiveMode
        && c.project === project
        && (c.session || null) === (session || null)
        && (effectiveDigest
          ? (c.planDigest === effectiveDigest || c.request?.digest === effectiveDigest)
          : JSON.stringify(c.request) === JSON.stringify(request)))
      .sort((a, b) => ((b.createdAt || 0) - (a.createdAt || 0)) || ((b.evidence?.length || 0) - (a.evidence?.length || 0)));
    for (const prev of candidates) {
      if (prev.baseline && baseline && prev.baseline !== baseline) {
        if (Array.isArray(prev.lockedFiles)) {
          let prevCurrentBaseline = null;
          try { prevCurrentBaseline = await snapshot(project, { isolated: true, lockedFiles: prev.lockedFiles, chain: prev }); }
          catch { prevCurrentBaseline = null; }
          if (prevCurrentBaseline !== prev.baseline) continue;
        } else if (!effectiveDigest) {
          continue;
        }
      }
      const verified = [];
      const priorEvidence = Array.isArray(prev.evidence) ? prev.evidence : [];
      let corrupted = false;
      for (const item of priorEvidence) {
        if (!item?.stage || typeof item.summary !== 'string' || !item.summary.trim()) { corrupted = true; break; }
        let summary = redactOptText(item.summary);
        const candidateIds = item.eventId
          ? [item.eventId]
          : [1, 2, 3, 4].map(att => `${prev.id}:${item.stage}:${item.round || 1}:${att}`);
        let matchedDisk = null;
        let sawDisk = false;
        for (const eid of candidateIds) {
          const file = resultPath(root, eid);
          if (!existsSync(file)) continue;
          sawDisk = true;
          const disk = readJson(file, null);
          if (disk && !disk.failed && disk.ok !== false && typeof disk.summary === 'string' && disk.summary.trim() && disk.summary.length <= 6000) {
            matchedDisk = { ...disk, eventId: eid };
          }
        }
        if (sawDisk && !matchedDisk) { corrupted = true; break; }
        if (matchedDisk) summary = redactOptText(matchedDisk.summary);
        verified.push({ ...structuredClone(item), summary, ...(matchedDisk?.eventId ? { eventId: matchedDisk.eventId } : {}) });
      }
      if (corrupted) continue;
      if (prev.eventId && !verified.some(v => v.eventId === prev.eventId || (v.stage === prev.stage && v.round === prev.round))) {
        const pendingFile = resultPath(root, prev.eventId);
        if (existsSync(pendingFile)) {
          const disk = readJson(pendingFile, null);
          const stagePlatform = prev.roster?.stages?.[prev.stage];
          if (disk && disk.eventId === prev.eventId && !disk.failed && disk.ok !== false
            && (!stagePlatform || disk.platform === stagePlatform.id)
            && typeof disk.summary === 'string' && disk.summary.trim() && disk.summary.length <= 6000) {
            verified.push({
              stage: prev.stage,
              round: prev.round || 1,
              platform: disk.platform,
              name: stagePlatform?.name || disk.platform,
              model: disk.model ?? null,
              summary: redactOptText(disk.summary),
              run: null,
              eventId: prev.eventId,
            });
          }
        }
      }
      if (!verified.length) continue;
      let cursor = { stage: 'explore', round: 1 };
      let validSequence = true;
      for (const ev of verified) {
        if (!cursor || ev.stage !== cursor.stage || (ev.round || 1) !== cursor.round) { validSequence = false; break; }
        try {
          cursor = nextOptStage({ stage: ev.stage, round: cursor.round, summary: ev.summary, mode: roster.mode });
        } catch {
          validSequence = false;
          break;
        }
      }
      if (!validSequence) continue;
      return { prevId: prev.id, evidence: verified, next: cursor };
    }
    return null;
  }
  const evidence = chain => atomic(chain.evidencePath, {
    id: chain.id, mode: chain.mode || 'source-audit', backgroundAudit: Boolean(chain.backgroundAudit),
    project: chain.project, session: chain.session ?? null, planDigest: chain.planDigest ?? null,
    resumedFrom: chain.resumedFrom || null, lockedFiles: chain.lockedFiles || [],
    directions: chain.directions || [], request: chain.request, roster: chain.roster,
    status: chain.status, evidence: chain.evidence, failures: chain.failures || [], error: chain.error,
    auditOutcome: chain.auditOutcome || null, approvalState: chain.approvalState || null,
    approvalPending: Boolean(chain.approvalPending), approvalReason: chain.approvalReason || null,
    approvalError: chain.approvalError || null, approvalIdempotencyKey: chain.approvalIdempotencyKey || null,
    archivedSilent: Boolean(chain.archivedSilent), candidatePlan: chain.candidatePlan || null,
    cardId: chain.cardId || null, dagRunId: chain.dagRunId || null,
  });
  const locked = fn => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    return withStateLockAsync({ root: directory }, fn, { staleMs: 15 * 60_000 });
  };
  function terminal(chain, error = null) {
    chain.status = error ? 'failed' : 'done';
    chain.error = error ? redactOptText(error, 1000) : null;
  }
  async function report(state, chain, result) {
    if (chain.reported) return;
    const isBackgroundAudit = chain.mode === 'source-audit' && (chain.backgroundAudit || !chain.session);
    if (isBackgroundAudit) {
      const outcome = parseSourceAuditOutcome(chain);
      chain.auditOutcome = outcome;
      if (chain.status === 'done' && outcome.hasHighValue) {
        chain.candidatePlan = chain.candidatePlan || buildSourceAuditDagPlan(chain, outcome);
        chain.approvalCard = chain.approvalCard || buildSourceAuditCard(chain, outcome);
        chain.cardId = chain.cardId || chain.approvalCard.id;
        chain.approvalState = 'pending';
        chain.archivedSilent = false;
        evidence(chain); save(state);
        try {
          if (typeof postCard === 'function') {
            const posted = await postCard(chain.approvalCard, chain);
            if (posted?.id !== undefined) {
              chain.cardId = posted.id;
              chain.approvalCard = { ...chain.approvalCard, id: posted.id };
            }
          }
          if (chain.session) {
            try { await wake(chain.session, `【后台源码优化体检完成】发现 ${outcome.findings.length} 项高价值存活优化，已在「待我处理」生成确认卡；点批准后才会自动建 DAG 执行。`, chain.consoleUrl); }
            catch { /* 后台体检以确认卡为主，原会话唤醒失败不阻断发卡 */ }
          }
          chain.reported = true; chain.reportedAt = now(); delete chain.wakeError;
          evidence(chain); save(state); result.reported.push(chain.id);
        } catch (error) {
          chain.wakeError = redactOptText(error.message, 500);
          save(state); result.errors.push(chain.wakeError);
        }
        return;
      }
      if (chain.status === 'done' && !outcome.hasHighValue) {
        // 无高价值存活发现：静默归档到体检历史，不发待办卡、不打扰主人。
        chain.archivedSilent = true;
        chain.approvalState = 'archived-silent';
      } else {
        chain.archivedSilent = false;
        chain.approvalState = 'failed';
      }
      chain.reported = true; chain.reportedAt = now();
      evidence(chain); save(state); result.reported.push(chain.id);
      return;
    }
    evidence(chain); save(state);
    try {
      await wake(chain.session, buildOptReport(chain), chain.consoleUrl);
      chain.reported = true; chain.reportedAt = now(); delete chain.wakeError;
      save(state); result.reported.push(chain.id);
    } catch (error) {
      chain.wakeError = redactOptText(error.message, 500);
      if (error?.permanent) { chain.reported = true; chain.wakeRetiredAt = now(); }
      save(state); result.errors.push(chain.wakeError);
    }
  }
  async function deliver(state, chain, result, initialEnvironment = null) {
    if (chain.status !== 'active' || chain.eventNo) return;
    try {
      // Recheck active detours and installed routing before every dispatch, without silently changing the pinned roster.
      const environment = initialEnvironment || await readEnvironment();
      const chosen = chain.roster.stages[chain.stage];
      const platform = environment.platforms.find(p => p.id === chosen.id);
      const configured = environment.settings?.enabled && environment.settings.platforms?.[chosen.id];
      const models = configured ? [configured.heavy, configured.standard] : [platform?.defaultModel || null];
      const available = selectOptChainRoster({ ...environment, settings: { enabled: false }, platforms: platform ? [{ ...platform, defaultModel: chosen.model }] : [] });
      if (available.mode === 'unavailable' || !models.includes(chosen.model)) throw new Error(`平台 ${chosen.name} 当前不可用或模型已变更，请重新核验编排阵容`);
      if (await snapshot(chain.project, { isolated: true, lockedFiles: chain.lockedFiles || [], chain }) !== chain.baseline) { terminal(chain, '只读护栏：目标工作区相对登记基线发生改动，停止后续派发'); return; }
      evidence(chain);
      const event = buildOptStageEvent(chain);
      chain.eventId = event.id; save(state);
      const posted = await postEvent(event);
      if (!Number.isSafeInteger(posted?.event) || posted.event <= 0) throw new Error('Hub 投递未返回有效事件编号');
      chain.eventNo = posted.event; chain.dispatchedAt = now(); chain.deliveryFailures = 0;
      delete chain.error; save(state); result.dispatched.push(chain.id);
    } catch (error) {
      chain.deliveryFailures = (chain.deliveryFailures || 0) + 1;
      chain.error = redactOptText(error.message, 1000);
      if (chain.deliveryFailures >= MAX_ATTEMPTS) terminal(chain, `Hub 派发连续失败：${chain.error}`);
      save(state); result.errors.push(chain.error);
    }
  }
  function failStage(chain, reason, { fastFailover = false } = {}) {
    const currentPlatform = chain.roster?.stages?.[chain.stage] || null;
    const cleanReason = redactOptText(reason, 500);
    chain.failures ||= [];
    chain.failures.push({
      stage: chain.stage,
      round: chain.round,
      attempt: chain.attempt,
      platform: currentPlatform?.id || null,
      name: currentPlatform?.name || currentPlatform?.id || null,
      model: currentPlatform?.model ?? null,
      reason: cleanReason,
    });
    if (fastFailover) {
      const tried = [...new Set([...(chain.stageTriedPlatforms || []), ...(currentPlatform?.id ? [currentPlatform.id] : [])])];
      chain.stageTriedPlatforms = tried;
      const switches = Number(chain.stageSwitches || 0);
      const fallback = switches < 1 ? pickFallbackOptPlatform(chain.roster, chain.stage, tried) : null;
      if (fallback) {
        chain.roster = applyOptStageFailover(chain.roster, chain.stage, fallback, tried);
        chain.stageSwitches = switches + 1;
        chain.attempt++;
        chain.eventNo = null;
        chain.eventId = null;
        chain.readFailures = 0;
        chain.deliveryFailures = 0;
        return;
      }
      terminal(chain, formatOptStageFailures(chain, cleanReason));
      return;
    }
    if (chain.attempt >= MAX_ATTEMPTS) terminal(chain, `单棒异常重试达到上限：${formatOptStageFailures(chain, cleanReason)}`);
    else { chain.attempt++; chain.eventNo = null; chain.eventId = null; chain.readFailures = 0; chain.deliveryFailures = 0; }
  }
  async function initialize(state, chain) {
    let environment = null;
    try {
      environment = await readEnvironment();
      chain.roster = selectOptChainRoster(environment);
      if (chain.roster.mode === 'unavailable') terminal(chain, chain.roster.note);
      else {
        chain.baseline = await snapshot(chain.project, { isolated: true, lockedFiles: chain.lockedFiles, chain });
        const checkpoint = await recoverCheckpoint(Object.values(state.chains), {
          effectiveMode: chain.mode,
          session: chain.session,
          project: chain.project,
          effectiveDigest: chain.planDigest || chain.request.digest || null,
          request: chain.request,
          baseline: chain.baseline,
          roster: chain.roster,
        });
        if (checkpoint) {
          chain.resumedFrom = checkpoint.prevId;
          chain.evidence = checkpoint.evidence;
          if (!checkpoint.next) terminal(chain);
          else {
            chain.stage = checkpoint.next.stage;
            chain.round = checkpoint.next.round;
          }
        }
      }
    } catch (error) {
      chain.roster ||= selectOptChainRoster(); terminal(chain, error.message);
    }
    delete chain.baselinePending;
    save(state);
    return environment;
  }
  async function register({ session = null, project, request, consoleUrl, mode, backgroundAudit = false, deferStart = false, planDigest = null, directions, triggerSource = null, artifacts = null }) {
    const effectiveMode = mode || request?.mode || 'source-audit';
    if (!OPT_MODES.includes(effectiveMode)) throw new Error('opt-chain: mode 无效');
    const isBackgroundAudit = effectiveMode === 'source-audit' && (backgroundAudit === true || !session);
    if (!isBackgroundAudit && (typeof session !== 'string' || !session || session.length > 200)) throw new Error('opt-chain 缺少原设计会话或目标工作区');
    if (session !== null && session !== undefined && (typeof session !== 'string' || session.length > 200)) throw new Error('opt-chain 会话标识无效');
    if (!path.isAbsolute(project || '')) throw new Error('opt-chain 缺少原设计会话或目标工作区');
    request = validateOptRequest(request);
    if (consoleUrl !== undefined) consoleUrl = localConsoleUrl(consoleUrl);
    return locked(async () => {
      const state = readState(root);
      const result = { dispatched: [], reported: [], errors: [] };
      const entries = Object.values(state.chains);
      // 同一项目同时只跑一条活跃后台源码体检，避免重复消耗额度；已完结后允许发起新一轮。
      if (isBackgroundAudit) {
        const running = entries.find(c => c.mode === 'source-audit' && c.backgroundAudit && c.project === project && c.status === 'active');
        if (running) {
          await ensureSweepRuleResumed();
          return structuredClone(running);
        }
      }
      // 同一设计会话同一方案版本：活跃或已完成时幂等复用；先前失败允许重新发起新尝试。
      const effectiveDigest = planDigest || request.digest || null;
      if (effectiveMode === 'design-challenge' && effectiveDigest) {
        const existing = entries.find(c => c.mode === 'design-challenge' && c.session === session && c.project === project
          && (c.planDigest === effectiveDigest || c.request?.digest === effectiveDigest)
          && (c.status === 'active' || c.status === 'done'));
        if (existing) {
          if (existing.status === 'active') await ensureSweepRuleResumed();
          return structuredClone(existing);
        }
      }
      const createdAt = now();
      const idSource = isBackgroundAudit
        ? JSON.stringify(['source-audit', project, request, createdAt, randomUUID()])
        : effectiveMode === 'design-challenge'
          ? JSON.stringify(['design-challenge', session, project, effectiveDigest || request, createdAt, randomUUID()])
          : JSON.stringify([session, project, request]);
      const id = `opt-${optKey(idSource)}`;
      if (state.chains[id]) return structuredClone(state.chains[id]);
      if (entries.length >= STATE_LIMIT) {
        const oldest = entries.filter(c => c.reported && c.approvalState !== 'pending').sort((a, b) => a.createdAt - b.createdAt)[0];
        if (!oldest) throw new Error('opt-chain 在途状态达到 200 条上限，请先处理已有编排');
        delete state.chains[oldest.id];
      }
      const lockedFiles = resolveChainLockedFiles({ root, project, session, request, artifacts });
      const chain = {
        id,
        mode: effectiveMode,
        backgroundAudit: isBackgroundAudit,
        session: session || null,
        project,
        request,
        lockedFiles,
        stage: 'explore',
        round: 1,
        attempt: 1,
        stageSwitches: 0,
        stageTriedPlatforms: [],
        status: 'active',
        createdAt,
        evidence: [],
        evidencePath: path.join(directory, `${id}.json`),
      };
      if (planDigest) chain.planDigest = String(planDigest);
      if (isBackgroundAudit) chain.directions = normalizeAuditDirections(directions || request.directions);
      if (triggerSource) chain.triggerSource = String(triggerSource);
      if (consoleUrl) chain.consoleUrl = consoleUrl;
      state.chains[id] = chain;
      if (isBackgroundAudit && deferStart) {
        chain.baselinePending = true;
        save(state);
        // Persist first so the periodic sweeper can also recover an interrupted start.
        setImmediate(() => { void sweep().catch(error => console.error('后台源码体检启动失败：', redactOptText(error.message, 500))); });
        return structuredClone(chain);
      }
      const initialEnvironment = await initialize(state, chain);
      await deliver(state, chain, result, initialEnvironment);
      if (chain.status === 'active') {
        await ensureSweepRuleResumed();
      }
      if (chain.status !== 'active') await report(state, chain, result);
      save(state);
      return structuredClone(chain);
    });
  }
  async function approveSourceAudit(chainId, { approve = true, by = '主人', source = 'web', createDag, plan: overridePlan } = {}) {
    return locked(async () => {
      const state = readState(root);
      const chain = state.chains[String(chainId || '')];
      if (!chain || chain.mode !== 'source-audit') throw new Error('源码体检记录不存在');
      if (chain.status !== 'done' || !chain.auditOutcome?.hasHighValue) throw new Error('该体检没有等待确认的高价值存活项');
      if (chain.approvalState === 'approved' || chain.approvalState === 'dismissed') {
        return structuredClone(chain);
      }
      if (!approve) {
        chain.approvalState = 'dismissed';
        chain.approvalPending = false;
        delete chain.approvalError;
        delete chain.approvalReason;
        chain.dismissedAt = now();
        chain.dismissedBy = by;
        chain.dismissedSource = source;
        evidence(chain); save(state);
        return structuredClone(chain);
      }
      if (typeof createDag !== 'function') throw new Error('缺少 DAG 创建通道，无法自动建 DAG 执行');
      const plan = overridePlan || chain.candidatePlan || buildSourceAuditDagPlan(chain, chain.auditOutcome);
      const idempotencyKey = `${chain.id}:${plan.plan_id}`;
      chain.candidatePlan = plan;
      chain.approvalIdempotencyKey = idempotencyKey;
      try {
        const created = await createDag(structuredClone(chain), structuredClone(plan), { idempotencyKey });
        if (created?.status === 202 || created?.pending === true || created?.creating === true) {
          chain.approvalState = 'pending';
          chain.dagRunId = null;
          chain.approvalPending = true;
          delete chain.approvalError;
          chain.approvalReason = redactOptText(
            created?.message || created?.creation?.text || 'DAG 正在后台创建（镜像同步或设计预检进行中），请稍后重试确认结果，不会重复创建。',
            400,
          );
          evidence(chain); save(state);
          return structuredClone(chain);
        }
        const runId = typeof created?.runId === 'string' && created.runId.trim() ? created.runId.trim() : null;
        if (!runId) throw new Error(created?.error || '自动创建 DAG 未返回有效运行编号');
        chain.approvalState = 'approved';
        chain.dagRunId = runId;
        chain.approvalPending = false;
        delete chain.approvalError;
        delete chain.approvalReason;
        chain.approvedAt = now();
        chain.approvedBy = by;
        chain.approvedSource = source;
        evidence(chain); save(state);
        return structuredClone(chain);
      } catch (error) {
        chain.approvalState = 'pending';
        chain.approvalPending = false;
        chain.approvalError = redactOptText(error?.message || '自动创建 DAG 失败', 400);
        chain.approvalReason = chain.approvalError;
        evidence(chain); save(state);
        throw error;
      }
    });
  }
  function list() {
    return Object.values(readOptChainState(root).chains).map(chain => structuredClone(chain));
  }
  async function sweep() {
    return locked(async () => {
      const state = readState(root);
      const result = { dispatched: [], reported: [], errors: [] };
      const started = now();
      for (const chain of Object.values(state.chains).sort((a, b) => (a.checkedAt || 0) - (b.checkedAt || 0))) {
        if (now() - started > 20_000) break;
        if (chain.reported) continue;
        chain.checkedAt = now();
        const initializing = chain.status === 'active' && chain.baselinePending;
        const initialEnvironment = initializing ? await initialize(state, chain) : null;
        if (chain.status === 'active' && chain.eventNo) {
          try {
            const payload = await readEvent(chain.eventNo);
            const runs = payload?.runs || [];
            if (runs.length > 1) throw new Error('优化事件存在多个接收者，拒绝采信混合结果');
            const run = runs[0];
            const diskFile = chain.eventId ? resultPath(root, chain.eventId) : null;
            const diskResult = diskFile && existsSync(diskFile) ? readJson(diskFile, null) : null;
            const diskFailed = Boolean(diskResult && diskResult.eventId === chain.eventId && (diskResult.failed === true || diskResult.ok === false));
            const terminalRunState = Boolean(run && ['failed', 'error', 'cancelled', 'canceled', 'nothing', 'timeout'].includes(run.state));
            const inRetryError = Boolean(run && run.state !== 'done' && !terminalRunState && (run.error || run.lastError || Number(run.attempts) > 1));
            const useFastFailover = diskFailed || inRetryError || chain.mode === 'design-challenge' || Boolean(chain.backgroundAudit);
            if (await snapshot(chain.project, { isolated: true, lockedFiles: chain.lockedFiles || [], chain }) !== chain.baseline) {
              terminal(chain, '只读护栏：目标工作区出现新增或变化的脏改动；保留已得证据并停止编排');
            } else if (diskFailed) {
              failStage(chain, diskResult.error || run?.error || '未返回可核验结论', { fastFailover: true });
            } else if (run?.state === 'done') {
              const p = chain.roster.stages[chain.stage];
              const summary = readStageResult(root, chain);
              let next;
              try { next = nextOptStage({ ...chain, summary, mode: chain.roster.mode }); }
              catch (error) { failStage(chain, error.message, { fastFailover: useFastFailover }); }
              if (next !== undefined) {
                chain.evidence.push({ stage: chain.stage, round: chain.round, platform: p.id, name: p.name, model: p.model, summary, run: run.run ?? null, eventId: chain.eventId });
                if (next) Object.assign(chain, next, { attempt: 1, stageSwitches: 0, stageTriedPlatforms: [], eventNo: null, eventId: null, deliveryFailures: 0 });
                else terminal(chain);
              }
            } else if (inRetryError || terminalRunState) {
              failStage(chain, run.error || run.lastError || run.summary || '未返回可核验结论', { fastFailover: useFastFailover });
            } else if (now() - chain.dispatchedAt >= stageTimeoutMs) {
              const p = chain.roster?.stages?.[chain.stage];
              const pLabel = p ? `${p.name || p.id}${p.name && p.name !== p.id ? `（${p.id}）` : ''}` : chain.stage;
              const priorNote = chain.failures?.length ? `；已记录故障：${formatOptStageFailures(chain)}` : '';
              terminal(chain, `单棒等待超过上限（${chain.stage} · ${pLabel}${run?.error ? `：${redactOptText(run.error, 200)}` : ''}${priorNote}）；未完成的执行不再重派，保留已有证据`);
            }
            chain.readFailures = 0;
          } catch (error) {
            chain.readFailures = (chain.readFailures || 0) + 1;
            chain.error = redactOptText(error.message, 1000); result.errors.push(chain.error);
            if (chain.readFailures >= MAX_ATTEMPTS) terminal(chain, `单棒读取或核验连续失败：${chain.error}`);
          }
          save(state);
        }
        await deliver(state, chain, result, initialEnvironment);
        if (initializing && chain.status === 'active') await ensureSweepRuleResumed();
        if (chain.status !== 'active') await report(state, chain, result);
        save(state);
      }
      return result;
    });
  }
  return { register, sweep, approveSourceAudit, list };
}

export async function resolveOptStageLaunch({ root, platform, model }) {
  const raw = readJson(path.join(root, 'rules.json'), {});
  const original = raw.agents?.[platform];
  if (!original || !['codex', 'claude', 'acp', 'console-acp'].includes(original.use)) throw new Error('优化核验平台未登记');
  if (isOptModelDetoured(platform, model, readDetours({ root }), raw.agents)) throw new Error('优化核验平台当前处于频限绕行');
  const agent = { ...original, access: 'edit' };
  if (Array.isArray(agent.command)) {
    const executable = resolveExecutable(agent.command[0]);
    if (!executable) throw new Error('优化平台启动程序无法解析');
    agent.command = [executable.path, ...agent.command.slice(1)];
  } else {
    const executable = resolveExecutable(agent.program || agent.use);
    if (!executable) throw new Error('优化平台启动程序无法解析');
    agent.program = executable.path;
  }
  const nonBuddyAcp = /^(?:agy|antigravity|gemini|opencode|qwen)(?:\.exe)?$/i.test(path.basename(original.command?.[0] || ''));
  const effectiveModel = model !== undefined ? model : (nonBuddyAcp ? defaultModelOf({ ...original, use: 'claude' }) : defaultModelOf(original));
  return resolveSessionExecution({ root }, platform, agent, { model: effectiveModel });
}

// Command rules supply context via AGENT_AUTOLOOP_CONTEXT; event text cannot override the persisted scope.
export async function runOptChainStage({ root, platform, events, manager, resolveLaunch = resolveOptStageLaunch, signal, timeoutMs = 10 * 60_000 } = {}) {
  const matches = (events || []).filter(event => event.type === optStageEventType(platform));
  if (matches.length !== 1) throw new Error('优化平台棒次事件缺失或混合');
  const event = matches[0];
  const detail = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
  const chain = readState(root).chains[detail?.chainId];
  // 链已终结（失败/完成/已回传）时，Hub 对旧棒次的重派只是过期回放：不再执行也不报错，
  // 否则 Hub 会按失败连续重试直至发卡打扰主人（2026-12-12 卡片 411 实证）。
  if (chain && detail.platform === platform && (chain.status !== 'active' || chain.reported)) {
    return `优化链已终结（${chain.status}），过期棒次跳过`;
  }
  if (!chain || chain.status !== 'active' || chain.reported || detail.platform !== platform || chain.roster.stages[chain.stage]?.id !== platform) throw new Error('优化平台或链状态不符');
  const expected = buildOptStageEvent(chain);
  if (event.id !== expected.id || event.detail !== expected.detail || chain.eventId !== expected.id) throw new Error('优化事件已过期或与登记合同不符');
  const writeDeterministicFailure = reason => {
    const clean = redactOptText(reason || '优化核验没有返回结论', 1000);
    mkdirSync(path.join(root, 'opt-chains'), { recursive: true, mode: 0o700 });
    atomic(resultPath(root, expected.id), {
      eventId: expected.id,
      platform,
      model: detail.model ?? null,
      ok: false,
      failed: true,
      error: clean,
    });
    return `优化棒次失败（${platform}）：${redactOptText(clean, 240)}`;
  };
  let launch;
  try {
    launch = await resolveLaunch({ root, platform, model: detail.model });
  } catch (error) {
    if (signal?.aborted) throw error;
    return writeDeterministicFailure(error.message);
  }
  let owned = false;
  let sessionId;
  if (!manager) {
    const { SchedulingSessionManager } = await import('./scheduling-session.mjs');
    const resolvedProject = realpathSync(chain.project);
    let projectRoots = [path.dirname(resolvedProject)];
    if (existsSync(path.join(root, 'config.json'))) {
      try {
        const { loadConsoleConfig } = await import('./config.mjs');
        const cfg = loadConsoleConfig(root);
        if (Array.isArray(cfg?.projectRoots) && cfg.projectRoots.length) {
          projectRoots = [...new Set([...cfg.projectRoots, path.dirname(resolvedProject)])];
        }
      } catch { /* fallback to registered chain project parent */ }
    }
    manager = new SchedulingSessionManager({ cwd: resolvedProject, archiveRoot: root, projectRoots, hubScheduling: false, reviewDispatch: false, optChain: false, backgroundWorker: true });
    owned = true;
  }
  try {
    const session = await manager.start({ kind: 'design', project: realpathSync(chain.project), planApproved: false, prompt: buildOptStagePrompt(chain),
      workerLaunch: { ...launch, readOnly: true, fullAccess: { enabled: false } }, workerSignal: signal });
    sessionId = session.id;
    const deadline = Date.now() + timeoutMs;
    let followedUp = false;
    for (;;) {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) return writeDeterministicFailure('优化只读核验超时');
      const view = manager.list().find(s => s.id === session.id);
      if (!view || ['error', 'closed', 'closing'].includes(view.status)) {
        return writeDeterministicFailure(view?.error || '优化核验会话提前结束');
      }
      if (view.status === 'idle') {
        if (view.stopReason && view.stopReason !== 'end_turn') return writeDeterministicFailure('优化核验未正常完成');
        const messages = Array.isArray(view.messages) ? view.messages : [];
        const lastUserIdx = messages.findLastIndex(m => m?.role === 'user');
        const turnMessages = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages;
        const reply = turnMessages.filter(m => m?.role === 'agent').at(-1)?.text;
        const missingVerdict = Boolean(reply?.trim()) && chain.stage === 'falsify'
          && !/^OPT-VERDICT:\s*(CHALLENGE|CONVERGED)\s*$/.test(reply.trimStart().split(/\r?\n/)[0].trim());
        if (!reply?.trim() || missingVerdict) {
          if (!followedUp && typeof manager.send === 'function') {
            followedUp = true;
            const followUpText = chain.stage === 'falsify'
              ? '上一轮工具调用已被只读权限层拒绝或未输出合规首行判定。禁止继续调用扩展或 MCP 工具（仅允许原生读取/搜索或直接基于已掌握内容作答），请立即输出完整只读核验文字结论，首行必须严格为 OPT-VERDICT: CHALLENGE 或 OPT-VERDICT: CONVERGED。'
              : '上一轮工具调用已被只读权限层拒绝或未输出文字结论。禁止继续调用扩展或 MCP 工具（仅允许原生读取/搜索或直接基于已掌握内容作答），请立即基于已读内容给出完整只读核验文字结论收尾。';
            await manager.send(session.id, followUpText);
            continue;
          }
          return writeDeterministicFailure(missingVerdict
            ? 'opt-chain: 挑刺首行缺少 OPT-VERDICT（同会话追问后仍缺失）'
            : '优化核验没有返回结论（工具被拒或会话空输出，同会话追问后仍无结论）');
        }
        const summary = redactOptText(reply.trim());
        // Hub stores only the first stdout line; preserve complete evidence before reporting success.
        mkdirSync(path.join(root, 'opt-chains'), { recursive: true, mode: 0o700 });
        atomic(resultPath(root, expected.id), { eventId: expected.id, platform, model: detail.model ?? null, summary });
        return summary;
      }
      await delay(100, undefined, { signal });
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    return writeDeterministicFailure(error.message);
  } finally {
    try { if (sessionId && typeof manager.close === 'function') await manager.close(sessionId); }
    finally { if (owned) manager.dispose(); }
  }
}
