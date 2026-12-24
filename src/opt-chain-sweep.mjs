import { execFile } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isWithin } from './session-permission.mjs';
import { withStateLockAsync, readDetours } from './detour.mjs';
import { readHubSnapshotState } from './card-closeout.mjs';
import { loadConsoleConfig as loadConsoleConfigSync } from './config.mjs';
import { defaultGit, hardenedGitArgs, parseStatusEntries, removeWorktree, sanitizedGitEnv } from './git-safe.mjs';
import { normalizeProjectPath } from './dag.mjs';
import { defaultModelOf, resolveSessionExecution } from './session-execution.mjs';
import { resolveExecutable } from './platform-probe.mjs';
import { localConsoleUrl } from './console-acp-plugin.mjs';
import { createDesignConfirmService } from './design-confirm.mjs';
import {
  applyOptStageFailover,
  buildOptReport,
  buildOptStageEvent,
  buildOptStagePrompt,
  buildSourceAuditCard,
  buildSourceAuditDagPlan,
  extractDesignChallengeMaterial,
  formatOptStageFailures,
  isOptModelDetoured,
  nextOptStage,
  normalizeAuditDirections,
  normalizeDesignChallengeMaterial,
  OPT_CHALLENGE_PROPOSAL_PATH,
  OPT_MODES,
  OPT_SWEEP_RULE_NAME,
  pauseHubRule,
  resumeHubRule,
  optKey,
  optStageAgentId,
  optStageEventType,
  parseDesignChallengeDualTrack,
  parseSourceAuditOutcome,
  pickFallbackOptPlatform,
  redactOptText,
  resolveSourceAuditFindingSubset,
  selectOptChainRoster,
  validateOptRequest,
} from './opt-chain.mjs';

export const OPT_STATE_FILE = 'opt-chain-state.json';
export const OPT_SNAPSHOT_AUDIT_FILE = 'opt-snapshot-audit.jsonl';
export const OPT_MAX_BASELINE_FILE_BYTES = 300 * 1024 * 1024;
export const OPT_MAX_SNAPSHOT_DOC_BYTES = 5 * 1024 * 1024;
const execFileAsync = promisify(execFile);
const SNAPSHOT_COMMIT_ENV = {
  GIT_AUTHOR_NAME: 'Autoloop Opt Snapshot',
  GIT_AUTHOR_EMAIL: 'opt-snapshot@autoloop.local',
  GIT_COMMITTER_NAME: 'Autoloop Opt Snapshot',
  GIT_COMMITTER_EMAIL: 'opt-snapshot@autoloop.local',
};
const OPT_SNAPSHOT_MARKER_KIND = 'opt-chain-frozen-snapshot';
const OPT_SNAPSHOT_MARKER_FILE = 'autoloop-opt-snapshot.json';
const OPT_SNAPSHOT_LEDGER_DIR = 'autoloop-opt-snapshots';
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

function resolveChainLockedFiles({ root, project, session, request, artifacts = null, mode = null, sessionMessages = null }) {
  const locked = new Set();
  const isDesignChallenge = (mode || request?.mode) === 'design-challenge';
  let realProject = null;
  try { realProject = project ? realpathSync.native(project) : null; } catch { realProject = null; }
  const resolvedProject = project ? path.resolve(project) : null;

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

  // 设计挑战广谱引用扫描只收实际存在且位于项目内、<=5MB 的 docs/** 普通文件（拒绝符号链接逃逸与超限大文件）。
  const addExistingRegularDoc = raw => {
    if (locked.size >= 200 || typeof raw !== 'string' || !raw.trim() || !project || !realProject) return;
    const cleaned = raw.trim().replace(/[?#][\s\S]*$/, '').replace(/^\.\//, '');
    let normalized;
    try { normalized = normalizeProjectPath(cleaned); } catch { return; }
    if (!normalized || !normalized.startsWith('docs/') || normalized === OPT_CHALLENGE_PROPOSAL_PATH || isTransientIgnored(normalized)) return;
    const abs = path.join(project, normalized);
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile() || st.size > OPT_MAX_SNAPSHOT_DOC_BYTES) return;
      if (!isWithin(realProject, realpathSync.native(abs))) return;
      locked.add(normalized);
    } catch { /* ignore missing/unreadable */ }
  };

  const scanMessageDocs = text => {
    if (typeof text !== 'string' || !text) return;
    for (const hit of text.matchAll(/\b(docs\/(?:design\/[A-Za-z0-9._/-]+|dag-plans\/[A-Za-z0-9._/-]+|[A-Za-z0-9._/-]*(?:prd|spec|design|issues|plan)[A-Za-z0-9._/-]*)\.(?:md|markdown|html?|json|png|svg|mjs))\b/gi)) {
      addCandidate(hit[1]);
    }
    if (!isDesignChallenge) return;
    for (const hit of text.matchAll(/file:\/\/([^\s"'<>)\]]+)/gi)) {
      let decoded = hit[1].replace(/[?#][\s\S]*$/, '').replace(/[.,;:)\]'"`，。、；：！？]+$/, '');
      try { decoded = decodeURIComponent(decoded); } catch { /* keep raw */ }
      for (const base of [resolvedProject, realProject].filter(Boolean)) {
        const rel = path.relative(base, decoded);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          addExistingRegularDoc(rel.replaceAll('\\', '/'));
          break;
        }
      }
    }
    for (const hit of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = hit[1].replace(/[?#][\s\S]*$/, '').replace(/^\.\//, '');
      if (target.startsWith('docs/')) addExistingRegularDoc(target);
    }
    for (const hit of text.matchAll(/(?:^|[\s`"'(\[（【《：:,;，。、])(?:\.\/)?(docs\/[^\s`"'<>()\[\]{}（）【】《》，。、；：！？]+)/g)) {
      addExistingRegularDoc(hit[1].replace(/[.,;:)\]'"`]+$/, ''));
    }
  };

  for (const item of Array.isArray(request?.focus) ? request.focus : []) addCandidate(item);
  for (const item of Array.isArray(artifacts) ? artifacts : []) {
    addCandidate(typeof item === 'string' ? item : item?.path);
  }
  for (const msg of Array.isArray(sessionMessages) ? sessionMessages : []) {
    if (typeof msg?.text === 'string') scanMessageDocs(msg.text);
  }
  if (root && session && !/[/\\]/.test(session) && !session.includes('..')) {
    const sessDir = path.join(root, 'console-sessions');
    for (const confirmFile of [path.join(root, `${session}.design-confirm.json`), path.join(sessDir, `${session}.design-confirm.json`)]) {
      if (!existsSync(confirmFile)) continue;
      try {
        const confirmData = JSON.parse(readFileSync(confirmFile, 'utf8'));
        addCandidate(confirmData?.previewPath);
        if (typeof confirmData?.planId === 'string' && /^[A-Za-z0-9._-]+$/.test(confirmData.planId)) {
          for (const rel of [`docs/design/${confirmData.planId}`, `docs/dag-plans/${confirmData.planId}.json`]) {
            if (existsSync(path.join(project, rel))) addCandidate(rel);
          }
        }
      } catch { /* ignore */ }
    }
    const regFile = path.join(root, 'session-artifacts', `${session}.json`);
    if (existsSync(regFile)) {
      try {
        for (const item of JSON.parse(readFileSync(regFile, 'utf8')) || []) {
          addCandidate(typeof item === 'string' ? item : item?.path);
        }
      } catch { /* ignore */ }
    }
    const sessFile = path.join(sessDir, `${session}.json`);
    if (existsSync(sessFile)) {
      try {
        const archived = JSON.parse(readFileSync(sessFile, 'utf8'));
        for (const item of Array.isArray(archived?.artifacts) ? archived.artifacts : []) {
          addCandidate(typeof item === 'string' ? item : item?.path);
        }
        for (const msg of Array.isArray(archived?.messages) ? archived.messages : []) {
          if (typeof msg?.text !== 'string') continue;
          if (isDesignChallenge || msg?.role === 'agent') scanMessageDocs(msg.text);
        }
      } catch { /* ignore */ }
    }
  }
  if (isDesignChallenge && project && realProject) {
    const ledgerRel = 'docs/fix-ledger.jsonl';
    const ledgerAbs = path.join(project, ledgerRel);
    try {
      const st = lstatSync(ledgerAbs);
      if (!st.isSymbolicLink() && st.isFile() && st.size <= OPT_MAX_SNAPSHOT_DOC_BYTES && isWithin(realProject, realpathSync.native(ledgerAbs))) {
        locked.add(ledgerRel);
        for (const line of readFileSync(ledgerAbs, 'utf8').split(/\r?\n/)) {
          if (!line.trim()) continue;
          let entry;
          try { entry = JSON.parse(line); } catch { continue; }
          if (!entry || entry.status === 'superseded' || !Array.isArray(entry.files)) continue;
          for (const rel of entry.files) {
            if (typeof rel === 'string' && rel.trim().replace(/^\.\//, '').startsWith('docs/')) {
              addExistingRegularDoc(rel);
            }
          }
        }
      }
    } catch { /* 台账缺失或不可读不影响冻结 */ }
  }
  return [...locked].sort();
}

function loadArchivedChallengeSession(root, session) {
  if (!root || !session || /[/\\]/.test(session) || session.includes('..')) return null;
  const sessDir = path.join(root, 'console-sessions');
  const sessFile = path.join(sessDir, `${session}.json`);
  if (!existsSync(sessFile)) return null;
  let archived;
  try { archived = JSON.parse(readFileSync(sessFile, 'utf8')); }
  catch { return null; }
  if (!archived || typeof archived !== 'object') return null;
  let designConfirm = archived.designConfirm || null;
  if (!designConfirm) {
    for (const confirmFile of [path.join(root, `${session}.design-confirm.json`), path.join(sessDir, `${session}.design-confirm.json`)]) {
      if (!existsSync(confirmFile)) continue;
      try { designConfirm = JSON.parse(readFileSync(confirmFile, 'utf8')); break; } catch { /* ignore */ }
    }
  }
  const extraArtifacts = [];
  const regFile = path.join(root, 'session-artifacts', `${session}.json`);
  if (existsSync(regFile)) {
    try {
      const parsed = JSON.parse(readFileSync(regFile, 'utf8'));
      if (Array.isArray(parsed)) extraArtifacts.push(...parsed);
    } catch { /* ignore */ }
  }
  if (!designConfirm && (archived.cwd || archived.project)) {
    const mergedArtifacts = [...(Array.isArray(archived.artifacts) ? archived.artifacts : []), ...extraArtifacts];
    designConfirm = createDesignConfirmService().view({
      ...archived,
      cwd: archived.cwd || archived.project,
      ...(mergedArtifacts.length ? { artifacts: mergedArtifacts } : {}),
    });
  }
  return {
    session: designConfirm ? { ...archived, designConfirm } : archived,
    artifacts: extraArtifacts,
  };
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

function snapshotDirName(chainId) {
  const raw = String(chainId || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw) || raw.includes('..')) throw new Error('opt-chain 标识非法，拒绝创建快照目录');
  return raw.startsWith('opt-') ? raw : `opt-${raw}`;
}

function lexicallyExists(targetPath) {
  try { lstatSync(targetPath); return true; } catch { return false; }
}

function readRegularJson(filePath) {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function snapshotLedgerFile(projectRoot, dirName) {
  return path.join(projectRoot, '.git', OPT_SNAPSHOT_LEDGER_DIR, `${dirName}.json`);
}

function writeSnapshotLedgerMarker(projectRoot, dirName, marker) {
  const dir = path.join(projectRoot, '.git', OPT_SNAPSHOT_LEDGER_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomic(path.join(dir, `${dirName}.json`), marker);
}

function writeSnapshotMetaMarker(projectRoot, dirName, marker) {
  const metaDir = path.join(projectRoot, '.git', 'worktrees', dirName);
  try {
    const st = lstatSync(metaDir);
    if (st.isDirectory() && !st.isSymbolicLink()) atomic(path.join(metaDir, OPT_SNAPSHOT_MARKER_FILE), marker);
  } catch { /* mock git without .git/worktrees falls back to ledger marker */ }
}

function removeSnapshotLedgerMarker(projectRoot, dirName) {
  const file = snapshotLedgerFile(projectRoot, dirName);
  try { if (lexicallyExists(file)) unlinkSync(file); } catch { /* ignore */ }
}

function isValidSnapshotMarker(marker, dirName) {
  return Boolean(marker && marker.kind === OPT_SNAPSHOT_MARKER_KIND && marker.dirName === dirName);
}

function hasWorktreeGitFile(wtPath, expectedMetaDir = null) {
  const gitFile = path.join(wtPath, '.git');
  try {
    const st = lstatSync(gitFile);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const raw = readFileSync(gitFile, 'utf8').trim();
    if (!raw.startsWith('gitdir:')) return false;
    if (expectedMetaDir) {
      const target = path.resolve(wtPath, raw.slice('gitdir:'.length).trim());
      if (target !== expectedMetaDir) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isInitializingMetaDir(metaDir) {
  const lockFile = path.join(metaDir, 'locked');
  try {
    const st = lstatSync(lockFile);
    return st.isFile() && !st.isSymbolicLink() && readFileSync(lockFile, 'utf8').trim() === 'initializing';
  } catch {
    return false;
  }
}

export function isOwnedFrozenSnapshot(project, dirName, { ownerRoot = null, allowCrossRoot = false } = {}) {
  if (!project || typeof dirName !== 'string' || !dirName.startsWith('opt-')) return false;
  try { if (snapshotDirName(dirName) !== dirName) return false; } catch { return false; }
  let projectRoot;
  try { projectRoot = realpathSync.native(project); } catch { return false; }
  const dotGit = path.join(projectRoot, '.git');
  try {
    const gitSt = lstatSync(dotGit);
    if (!gitSt.isDirectory() || gitSt.isSymbolicLink()) return false;
  } catch { return false; }

  const wtDir = path.join(projectRoot, '.worktrees');
  if (lexicallyExists(wtDir)) {
    try {
      const wtSt = lstatSync(wtDir);
      if (!wtSt.isDirectory() || wtSt.isSymbolicLink() || !isWithin(projectRoot, realpathSync.native(wtDir))) return false;
    } catch { return false; }
  }
  const expectedWtPath = path.join(wtDir, dirName);
  const metaDir = path.join(dotGit, 'worktrees', dirName);
  const hasWtDir = lexicallyExists(expectedWtPath);
  const hasMetaDir = lexicallyExists(metaDir);
  if (!hasWtDir && !hasMetaDir) return false;

  let wtSt = null;
  if (hasWtDir) {
    try {
      wtSt = lstatSync(expectedWtPath);
      if (!wtSt.isDirectory() || wtSt.isSymbolicLink()) return false;
      const innerGit = path.join(expectedWtPath, '.git');
      if (lexicallyExists(innerGit) && lstatSync(innerGit).isDirectory()) return false;
    } catch { return false; }
  }

  let metaSt = null;
  if (hasMetaDir) {
    try {
      metaSt = lstatSync(metaDir);
      if (!metaSt.isDirectory() || metaSt.isSymbolicLink()) return false;
      const headFile = path.join(metaDir, 'HEAD');
      if (lexicallyExists(headFile)) {
        const headRaw = readFileSync(headFile, 'utf8').trim();
        if (headRaw.startsWith('ref:')) return false;
      }
      const gitdirFile = path.join(metaDir, 'gitdir');
      if (lexicallyExists(gitdirFile)) {
        const gitdirTarget = path.resolve(metaDir, readFileSync(gitdirFile, 'utf8').trim());
        if (path.dirname(gitdirTarget) !== expectedWtPath) return false;
      }
    } catch { return false; }
  }

  const metaMarker = hasMetaDir ? readRegularJson(path.join(metaDir, OPT_SNAPSHOT_MARKER_FILE)) : null;
  const ledgerMarker = readRegularJson(snapshotLedgerFile(projectRoot, dirName));
  let marker = null;
  if (hasMetaDir) {
    if (isValidSnapshotMarker(metaMarker, dirName)) {
      if (Number.isInteger(metaMarker.metaIno) && metaSt.ino !== metaMarker.metaIno) return false;
      marker = metaMarker;
    } else if (isValidSnapshotMarker(ledgerMarker, dirName) && ledgerMarker.phase === 'creating' && isInitializingMetaDir(metaDir)) {
      marker = ledgerMarker;
    } else {
      return false;
    }
  } else {
    if (!isValidSnapshotMarker(ledgerMarker, dirName) || ledgerMarker.phase !== 'ready') return false;
    marker = ledgerMarker;
  }

  if (hasWtDir && marker.phase === 'ready') {
    if (Number.isInteger(marker.snapshotIno) && wtSt.ino !== marker.snapshotIno) return false;
    if (marker.hasDotGitFile && !hasWorktreeGitFile(expectedWtPath, metaDir)) return false;
  }

  if (!allowCrossRoot && ownerRoot && marker.ownerRoot && marker.ownerRoot !== path.resolve(ownerRoot) && existsSync(marker.ownerRoot)) {
    return false;
  }
  return true;
}

function assertNoEscapingSymlink(rootReal, absPath, label) {
  const parentReal = realpathSync.native(path.dirname(absPath));
  if (!isWithin(rootReal, parentReal)) throw new Error(`冻结快照拒绝越界符号链接：${label}`);
  const st = lstatSync(absPath);
  if (st.isSymbolicLink()) {
    const lexicalTarget = path.resolve(parentReal, readlinkSync(absPath));
    if (!isWithin(rootReal, lexicalTarget)) throw new Error(`冻结快照拒绝越界符号链接：${label}`);
    try {
      const targetReal = realpathSync.native(absPath);
      if (!isWithin(rootReal, targetReal)) throw new Error(`冻结快照拒绝越界符号链接：${label}`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return st;
  }
  const resolved = realpathSync.native(absPath);
  if (!isWithin(rootReal, resolved)) throw new Error(`冻结快照拒绝越界符号链接：${label}`);
  return st;
}

function inspectRelativePathInRoot(rootReal, normalized) {
  let cur = rootReal;
  let lastStat = null;
  for (const part of normalized.split('/')) {
    cur = path.join(cur, part);
    try { lastStat = assertNoEscapingSymlink(rootReal, cur, normalized); }
    catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }
  return lastStat;
}

export async function createFrozenOptSnapshot(project, { chain = null, lockedFiles = null, challengeMaterial = null, git = defaultGit, removeSnapshot = removeWorktree, ownerRoot = null } = {}) {
  if (!project || !existsSync(project)) throw new Error('目标项目目录不存在，无法创建冻结快照');
  const projectRoot = realpathSync.native(project);
  let dotGitStat = null;
  try { dotGitStat = lstatSync(path.join(projectRoot, '.git')); } catch { dotGitStat = null; }
  if (!dotGitStat?.isDirectory() || dotGitStat.isSymbolicLink()) {
    throw new Error(`创建冻结快照失败：目标目录不是独立的 Git 仓库根目录（${projectRoot}）`);
  }
  let headCommit;
  try {
    const topLevel = realpathSync.native(String(await git(projectRoot, ['rev-parse', '--show-toplevel'])).trim());
    if (topLevel !== projectRoot) throw new Error(`Git 顶层目录不匹配（${topLevel} !== ${projectRoot}）`);
    headCommit = String(await git(projectRoot, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  } catch (error) {
    throw new Error(`创建冻结快照失败（无法解析 HEAD）：${error.message}`);
  }

  const dirName = snapshotDirName(chain?.id || randomUUID());
  const worktreesDir = path.join(projectRoot, '.worktrees');
  if (lexicallyExists(worktreesDir)) {
    const wtStat = lstatSync(worktreesDir);
    if (wtStat.isSymbolicLink() || !wtStat.isDirectory() || !isWithin(projectRoot, realpathSync.native(worktreesDir))) {
      throw new Error('冻结快照拒绝越界符号链接：.worktrees');
    }
  }
  mkdirSync(worktreesDir, { recursive: true });
  const snapshotPath = path.join(worktreesDir, dirName);
  const snapshotMeta = path.join(projectRoot, '.git', 'worktrees', dirName);
  if (lexicallyExists(snapshotPath) || lexicallyExists(snapshotMeta)) {
    if (!isOwnedFrozenSnapshot(projectRoot, dirName, { allowCrossRoot: true })) {
      throw new Error(`创建冻结快照失败：目标快照路径已被非快照工作树占用（${dirName}）`);
    }
    removeSnapshot({ project: projectRoot, worktree: snapshotPath });
    removeSnapshotLedgerMarker(projectRoot, dirName);
  }
  const patchDir = path.join(projectRoot, '.git', OPT_SNAPSHOT_LEDGER_DIR);
  mkdirSync(patchDir, { recursive: true, mode: 0o700 });
  const patchFile = path.join(patchDir, `${dirName}.${randomUUID()}.patch.tmp`);

  const effectiveLocked = Array.isArray(lockedFiles) ? lockedFiles : (Array.isArray(chain?.lockedFiles) ? chain.lockedFiles : []);
  let createdOwnedMarker = false;
  try {
    const isDesignChallenge = (chain?.mode || 'source-audit') === 'design-challenge';
    const trackedSet = isDesignChallenge && effectiveLocked.length > 0
      ? new Set(String(await git(projectRoot, ['ls-files', '-z'])).split('\0').filter(Boolean))
      : null;
    const candidateDocs = [];
    for (const rel of [...new Set(effectiveLocked)].sort()) {
      let normalized;
      try { normalized = normalizeProjectPath(rel); } catch { continue; }
      if (!normalized || isTransientIgnored(normalized)) continue;
      const st = inspectRelativePathInRoot(projectRoot, normalized);
      if (!st) continue;
      if (isDesignChallenge && normalized.startsWith('docs/') && !trackedSet.has(normalized)) {
        candidateDocs.push({ normalized, st });
      }
    }

    const baseMarker = {
      schema: 1,
      kind: OPT_SNAPSHOT_MARKER_KIND,
      dirName,
      chainId: chain?.id || null,
      project: projectRoot,
      snapshotPath,
      ownerRoot: ownerRoot ? path.resolve(ownerRoot) : null,
      createdAt: Date.now(),
    };
    writeSnapshotLedgerMarker(projectRoot, dirName, { ...baseMarker, phase: 'creating' });
    createdOwnedMarker = true;

    await git(projectRoot, ['worktree', 'add', '--detach', snapshotPath, headCommit]);
    const realSnapshot = realpathSync.native(snapshotPath);
    const snapSt = lstatSync(realSnapshot);
    const metaIno = lexicallyExists(snapshotMeta) ? lstatSync(snapshotMeta).ino : null;
    const readyMarker = {
      ...baseMarker,
      snapshotPath: realSnapshot,
      phase: 'ready',
      snapshotIno: snapSt.ino,
      metaIno,
      hasDotGitFile: hasWorktreeGitFile(realSnapshot, snapshotMeta),
    };
    writeSnapshotMetaMarker(projectRoot, dirName, readyMarker);
    writeSnapshotLedgerMarker(projectRoot, dirName, readyMarker);

    // shortcut: 64MB in-memory diff buffer for tracked uncommitted edits, switch to git diff --output=<patchFile> if >64MB tracked binary diffs arise.
    const diffArgs = ['diff', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '--ignore-submodules=all', '--binary', 'HEAD', '--'];
    let diffBuffer;
    if (git === defaultGit) {
      const { stdout } = await execFileAsync('git', hardenedGitArgs(diffArgs), {
        cwd: projectRoot, env: sanitizedGitEnv(), timeout: 60000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer',
      });
      diffBuffer = stdout;
    } else {
      const raw = await git(projectRoot, diffArgs);
      diffBuffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
    }
    if (diffBuffer.length > 0) {
      writeFileSync(patchFile, diffBuffer, { mode: 0o600 });
      await git(realSnapshot, ['apply', '--binary', '--whitespace=nowarn', patchFile]);
    }

    const copiedDocs = [];
    for (const { normalized, st } of candidateDocs) {
      const srcAbs = path.join(projectRoot, normalized);
      const dstAbs = path.join(realSnapshot, normalized);
      const parentRel = path.posix.dirname(normalized);
      if (parentRel && parentRel !== '.') inspectRelativePathInRoot(realSnapshot, parentRel);
      if (st.isSymbolicLink()) {
        let targetOk = true;
        try {
          const targetStat = lstatSync(realpathSync.native(srcAbs));
          if (!targetStat.isFile() || targetStat.size > OPT_MAX_SNAPSHOT_DOC_BYTES) targetOk = false;
        } catch { targetOk = false; }
        if (!targetOk) continue;
        mkdirSync(path.dirname(dstAbs), { recursive: true });
        if (!isWithin(realSnapshot, realpathSync.native(path.dirname(dstAbs)))) throw new Error(`冻结快照拒绝越界符号链接：${normalized}`);
        if (existsSync(dstAbs)) unlinkSync(dstAbs);
        symlinkSync(readlinkSync(srcAbs), dstAbs);
        copiedDocs.push(normalized);
      } else if (st.isFile() && st.size <= OPT_MAX_SNAPSHOT_DOC_BYTES) {
        mkdirSync(path.dirname(dstAbs), { recursive: true });
        if (!isWithin(realSnapshot, realpathSync.native(path.dirname(dstAbs)))) throw new Error(`冻结快照拒绝越界符号链接：${normalized}`);
        copyFileSync(srcAbs, dstAbs);
        if (st.mode & 0o111) chmodSync(dstAbs, 0o755);
        copiedDocs.push(normalized);
      }
    }

    let proposalPath = null;
    if (isDesignChallenge && challengeMaterial && typeof challengeMaterial.content === 'string' && challengeMaterial.content.trim()) {
      const normalizedProposal = normalizeProjectPath(challengeMaterial.path || OPT_CHALLENGE_PROPOSAL_PATH);
      if (!normalizedProposal.startsWith('docs/')) throw new Error(`冻结快照拒绝异常方案物化路径：${normalizedProposal}`);
      const proposalAbs = path.join(realSnapshot, normalizedProposal);
      const proposalParent = path.posix.dirname(normalizedProposal);
      if (proposalParent && proposalParent !== '.') inspectRelativePathInRoot(realSnapshot, proposalParent);
      mkdirSync(path.dirname(proposalAbs), { recursive: true });
      if (!isWithin(realSnapshot, realpathSync.native(path.dirname(proposalAbs)))) throw new Error(`冻结快照拒绝越界符号链接：${normalizedProposal}`);
      if (lexicallyExists(proposalAbs) && lstatSync(proposalAbs).isSymbolicLink()) throw new Error(`冻结快照拒绝越界符号链接：${normalizedProposal}`);
      writeFileSync(proposalAbs, challengeMaterial.content, { encoding: 'utf8', mode: 0o644 });
      proposalPath = normalizedProposal;
    }

    if (diffBuffer.length > 0 || copiedDocs.length > 0 || proposalPath) {
      const dirtyStatus = await git(realSnapshot, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
      const allUntracked = String(await git(realSnapshot, ['ls-files', '-z', '--others'])).split('\0').filter(Boolean);
      const checkPaths = new Set([
        ...parseStatusEntries(dirtyStatus).filter(e => !e.deleted).map(e => e.file),
        ...allUntracked,
        ...copiedDocs,
        ...(proposalPath ? [proposalPath] : []),
      ]);
      for (const rel of checkPaths) {
        let normalized;
        try { normalized = normalizeProjectPath(rel); }
        catch { throw new Error(`冻结快照拒绝异常路径：${rel}`); }
        inspectRelativePathInRoot(realSnapshot, normalized);
      }
      await git(realSnapshot, ['add', '-A', '-f', '--']);
    }
    await git(realSnapshot, [
      '-c', 'user.name=Autoloop Opt Snapshot',
      '-c', 'user.email=opt-snapshot@autoloop.local',
      '-c', 'commit.gpgsign=false',
      'commit', '-q', '--allow-empty', '--no-verify', '--no-gpg-sign', '-m', `opt-chain frozen snapshot ${dirName}`,
    ], { env: SNAPSHOT_COMMIT_ENV });

    const frozenDocsSet = new Set(copiedDocs);
    if (isDesignChallenge) {
      for (const rel of effectiveLocked) {
        let normalized;
        try { normalized = normalizeProjectPath(rel); } catch { continue; }
        if (!normalized.startsWith('docs/') || normalized === proposalPath) continue;
        if (existsSync(path.join(realSnapshot, normalized))) frozenDocsSet.add(normalized);
      }
    }
    const [snapshotCommit, snapshotTree] = String(await git(realSnapshot, ['rev-parse', 'HEAD', 'HEAD^{tree}'])).trim().split(/\r?\n/);
    return { snapshotPath: realSnapshot, snapshotCommit, baseline: snapshotTree, proposalPath, frozenDocs: [...frozenDocsSet].sort() };
  } catch (error) {
    if (createdOwnedMarker) {
      try {
        if (isOwnedFrozenSnapshot(projectRoot, dirName, { allowCrossRoot: true })) {
          removeSnapshot({ project: projectRoot, worktree: snapshotPath });
        }
        if (!lexicallyExists(snapshotPath) && !lexicallyExists(snapshotMeta)) {
          removeSnapshotLedgerMarker(projectRoot, dirName);
        }
      } catch { /* 清理半成品失败保留归属标记，交由巡检兜底 */ }
    }
    throw error.message?.startsWith('冻结快照') || error.message?.startsWith('创建冻结快照')
      ? error
      : new Error(`创建冻结快照失败：${error.message}`);
  } finally {
    if (existsSync(patchFile)) {
      try { unlinkSync(patchFile); } catch { /* ignore */ }
    }
  }
}

export async function verifyFrozenOptSnapshot(chain, { git = defaultGit } = {}) {
  if (!chain?.snapshotPath || !chain?.snapshotCommit || !lexicallyExists(chain.snapshotPath)) return false;
  try {
    const st = lstatSync(chain.snapshotPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const head = String(await git(chain.snapshotPath, ['rev-parse', 'HEAD'])).trim();
    if (head !== chain.snapshotCommit) return false;
    const status = await git(chain.snapshotPath, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching']);
    return parseStatusEntries(status).length === 0;
  } catch {
    return false;
  }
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
  readHubState = null, resumeRule = null, pauseRule = null, snapshot = null, git = defaultGit, removeSnapshot = removeWorktree, now = Date.now, stageTimeoutMs = STAGE_TIMEOUT_MS } = {}) {
  if (!path.isAbsolute(root || '') || ![postEvent, readEvent, wake].every(fn => typeof fn === 'function')) throw new Error('opt-chain 需要运行目录和 Hub/会话接口');
  const directory = path.join(root, 'opt-chains');
  const save = state => atomic(path.join(root, OPT_STATE_FILE), state);
  const customSnapshot = typeof snapshot === 'function' ? snapshot : null;
  function appendSnapshotAudit(entry) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      appendFileSync(path.join(directory, OPT_SNAPSHOT_AUDIT_FILE), `${JSON.stringify({ at: new Date(now()).toISOString(), ...entry })}\n`, { mode: 0o600 });
    } catch { /* 审计落盘失败不影响链结论 */ }
  }
  function reclaimSnapshot({ project, worktree, chain = null, chainId = null, reason = 'terminal' }) {
    if (!project || !worktree) return;
    let projectRoot;
    try { projectRoot = realpathSync.native(project); } catch { return; }
    const lexicalWorktree = path.resolve(worktree);
    const dirName = path.basename(lexicalWorktree);
    let parentDir = path.dirname(lexicalWorktree);
    try { parentDir = realpathSync.native(parentDir); } catch { /* keep lexical parent when .worktrees was already removed */ }
    let underProjectWorktrees = parentDir === path.join(projectRoot, '.worktrees');
    if (!underProjectWorktrees && !lexicallyExists(parentDir) && path.basename(parentDir) === '.worktrees') {
      try { underProjectWorktrees = realpathSync.native(path.dirname(parentDir)) === projectRoot; } catch { underProjectWorktrees = false; }
    }
    if (!dirName.startsWith('opt-') || !underProjectWorktrees) return;
    const resolvedWorktree = path.join(projectRoot, '.worktrees', dirName);
    const metaDir = path.join(projectRoot, '.git', 'worktrees', dirName);
    if (!lexicallyExists(resolvedWorktree) && !lexicallyExists(metaDir)) {
      removeSnapshotLedgerMarker(projectRoot, dirName);
      return;
    }
    if (!isOwnedFrozenSnapshot(projectRoot, dirName, { ownerRoot: root, allowCrossRoot: Boolean(chain) })) return;
    try {
      removeSnapshot({ project: projectRoot, worktree: resolvedWorktree });
      removeSnapshotLedgerMarker(projectRoot, dirName);
      if (reason === 'orphan-sweep') {
        appendSnapshotAudit({ action: 'orphan-snapshot-reclaimed', chainId: chainId || chain?.id || null, project: projectRoot, snapshotPath: resolvedWorktree, reason });
      }
    } catch (error) {
      const msg = redactOptText(error?.message || String(error), 500);
      if (chain) chain.snapshotCleanupError = msg;
      appendSnapshotAudit({ action: 'snapshot-reclaim-failed', chainId: chainId || chain?.id || null, project: projectRoot, snapshotPath: resolvedWorktree, reason, error: msg });
    }
  }
  function sweepOrphanSnapshots(state) {
    const activeByProject = new Map();
    const addActive = (rawProject, dirName) => {
      if (!rawProject || !dirName) return;
      let key = path.resolve(rawProject);
      try { key = realpathSync.native(rawProject); } catch { /* keep resolved */ }
      let set = activeByProject.get(key);
      if (!set) { set = new Set(); activeByProject.set(key, set); }
      set.add(dirName);
    };
    const projects = new Set();
    for (const chain of Object.values(state.chains)) {
      if (!chain) continue;
      if (chain.project && path.isAbsolute(chain.project)) projects.add(chain.project);
      if (chain.status === 'active') {
        try { addActive(chain.project, snapshotDirName(chain.id)); } catch { /* ignore */ }
        if (chain.snapshotPath) addActive(chain.project, path.basename(chain.snapshotPath));
      } else if (chain.snapshotPath) {
        reclaimSnapshot({ project: chain.project, worktree: chain.snapshotPath, chain, reason: chain.status || 'terminal' });
      }
    }
    if (existsSync(path.join(root, 'rules.json'))) {
      try {
        for (const rule of readJson(path.join(root, 'rules.json'), {})?.rules || []) {
          if (rule?.cwd && path.isAbsolute(rule.cwd)) projects.add(rule.cwd);
        }
      } catch { /* ignore unreadable rules.json during orphan sweep */ }
    }
    for (const rawProj of projects) {
      if (!existsSync(rawProj)) continue;
      let proj;
      try { proj = realpathSync.native(rawProj); } catch { continue; }
      const activeNames = activeByProject.get(proj) || new Set();
      const candidates = new Set();
      const wtDir = path.join(proj, '.worktrees');
      if (lexicallyExists(wtDir)) {
        let wtStat = null;
        try { wtStat = lstatSync(wtDir); } catch { wtStat = null; }
        if (wtStat?.isDirectory() && !wtStat.isSymbolicLink()) {
          let entries = [];
          try { entries = readdirSync(wtDir, { withFileTypes: true }); } catch { entries = []; }
          for (const entry of entries) {
            if (entry.name.startsWith('opt-') && !entry.name.endsWith('.patch.tmp')) candidates.add(entry.name);
          }
        }
      }
      const gitWtDir = path.join(proj, '.git', 'worktrees');
      if (lexicallyExists(gitWtDir)) {
        let gitWtStat = null;
        try { gitWtStat = lstatSync(gitWtDir); } catch { gitWtStat = null; }
        if (gitWtStat?.isDirectory() && !gitWtStat.isSymbolicLink()) {
          let metaEntries = [];
          try { metaEntries = readdirSync(gitWtDir, { withFileTypes: true }); } catch { metaEntries = []; }
          for (const entry of metaEntries) {
            if (entry.name.startsWith('opt-')) candidates.add(entry.name);
          }
        }
      }
      const ledgerDir = path.join(proj, '.git', OPT_SNAPSHOT_LEDGER_DIR);
      if (lexicallyExists(ledgerDir)) {
        let ledgerStat = null;
        try { ledgerStat = lstatSync(ledgerDir); } catch { ledgerStat = null; }
        if (ledgerStat?.isDirectory() && !ledgerStat.isSymbolicLink()) {
          let ledgerEntries = [];
          try { ledgerEntries = readdirSync(ledgerDir, { withFileTypes: true }); } catch { ledgerEntries = []; }
          for (const entry of ledgerEntries) {
            if (entry.name.startsWith('opt-') && entry.name.endsWith('.json')) {
              candidates.add(entry.name.slice(0, -5));
            }
          }
        }
      }
      for (const name of candidates) {
        if (activeNames.has(name)) continue;
        const full = path.join(proj, '.worktrees', name);
        const meta = path.join(proj, '.git', 'worktrees', name);
        if (!lexicallyExists(full) && !lexicallyExists(meta)) {
          const staleMarker = readRegularJson(snapshotLedgerFile(proj, name));
          if (!staleMarker?.ownerRoot || staleMarker.ownerRoot === path.resolve(root) || !existsSync(staleMarker.ownerRoot)) {
            removeSnapshotLedgerMarker(proj, name);
          }
          continue;
        }
        if (!isOwnedFrozenSnapshot(proj, name, { ownerRoot: root })) {
          const stale = readRegularJson(snapshotLedgerFile(proj, name));
          if (stale && (!stale.ownerRoot || stale.ownerRoot === path.resolve(root) || !existsSync(stale.ownerRoot))) {
            if (!isOwnedFrozenSnapshot(proj, name, { allowCrossRoot: true })) {
              removeSnapshotLedgerMarker(proj, name);
            }
          }
          continue;
        }
        reclaimSnapshot({ project: proj, worktree: full, chainId: name, reason: 'orphan-sweep' });
      }
    }
  }
  async function verifyChainWorkspace(chain) {
    if (chain.snapshotPath || chain.snapshotCommit) return verifyFrozenOptSnapshot(chain, { git });
    const legacyFn = customSnapshot || snapshotOptWorkspace;
    return (await legacyFn(chain.project, { git, isolated: true, lockedFiles: chain.lockedFiles || [], chain })) === chain.baseline;
  }
  let hubCfgCache;
  const getHubCfg = () => {
    if (hubCfgCache !== undefined) return hubCfgCache;
    hubCfgCache = null;
    try {
      if (existsSync(path.join(root, 'config.json'))) {
        hubCfgCache = loadConsoleConfigSync(root);
      }
    } catch { hubCfgCache = null; }
    return hubCfgCache;
  };
  const sweepRulePausedInState = hubState => {
    const nowMs = now();
    const pausedInList = Array.isArray(hubState?.pauses) && hubState.pauses.some(p =>
      p?.name === OPT_SWEEP_RULE_NAME && (!p.until || Date.parse(String(p.until)) > nowMs));
    const pausedInRules = Array.isArray(hubState?.rules) && hubState.rules.some(r =>
      r?.name === OPT_SWEEP_RULE_NAME && (r.paused === true || Boolean(r.paused && typeof r.paused === 'object') || r.status === 'paused'));
    const pausedInLines = Array.isArray(hubState?.lines) && hubState.lines.some(r =>
      r?.name === OPT_SWEEP_RULE_NAME && Boolean(r.paused));
    return Boolean(pausedInList || pausedInRules || pausedInLines);
  };
  const fetchSweepHubState = async () => {
    const fetchState = readHubState || (getHubCfg() ? () => readHubSnapshotState(getHubCfg()) : null);
    if (!fetchState) return null;
    try { return await fetchState(); } catch { return null; }
  };
  const sweepRuleKnownLocally = cfg => {
    try {
      const file = cfg?.rulesFile || path.join(root, 'rules.json');
      if (!existsSync(file)) return true;
      const rules = JSON.parse(readFileSync(file, 'utf8'))?.rules || [];
      return rules.some(rule => rule?.name === OPT_SWEEP_RULE_NAME);
    } catch { return false; }
  };
  const callSweepResume = async reason => {
    const cfg = getHubCfg();
    if (resumeRule) {
      try { return await resumeRule(OPT_SWEEP_RULE_NAME, reason); }
      catch (error) {
        if (!cfg) throw error;
        return await resumeHubRule(cfg, OPT_SWEEP_RULE_NAME);
      }
    }
    if (cfg) return resumeHubRule(cfg, OPT_SWEEP_RULE_NAME);
    throw new Error('缺少恢复规则通道');
  };
  const callSweepPause = async reason => {
    const cfg = getHubCfg();
    if (pauseRule) {
      try { return await pauseRule(OPT_SWEEP_RULE_NAME, reason); }
      catch (error) {
        if (!cfg) throw error;
        return await pauseHubRule(cfg, OPT_SWEEP_RULE_NAME, reason);
      }
    }
    if (cfg) return pauseHubRule(cfg, OPT_SWEEP_RULE_NAME, reason);
    throw new Error('缺少暂停规则通道');
  };
  async function ensureSweepRuleResumed() {
    const cfg = getHubCfg();
    if (!readHubState && !resumeRule && (!cfg || !sweepRuleKnownLocally(cfg))) return false;
    // Hub 恢复操作幂等，不凭约 30 秒才刷新的快照判断是否已暂停（快照滞后会让新链卡在暂停态）。
    try {
      await callSweepResume('启动设计挑战或源码体检，自动恢复优化编排巡检');
      return true;
    } catch { return false; }
  }
  // 在途链或未成功回传的终态链都需要巡检继续跑（下一轮重试投递），缺一条都不能休眠。
  const hasUnfinishedOrUnreported = state => Object.values(state.chains).some(chain => chain?.status === 'active' || !chain?.reported);
  async function alignSweepRuleAfterSweep() {
    const current = readState(root);
    if (hasUnfinishedOrUnreported(current)) {
      const resumed = await ensureSweepRuleResumed();
      if (resumed) {
        if (current.sweepResumePending || current.sweepRulePaused) {
          delete current.sweepResumePending;
          current.sweepRulePaused = false;
          save(current);
        }
      } else if (!current.sweepResumePending) {
        current.sweepResumePending = true;
        save(current);
      }
      return;
    }
    const hubState = readHubState ? await fetchSweepHubState() : null;
    const alreadyPaused = hubState ? sweepRulePausedInState(hubState) : Boolean(current.sweepRulePaused);
    if (alreadyPaused) return;
    if (!pauseRule && !getHubCfg()) return;
    if (!pauseRule && !sweepRuleKnownLocally(getHubCfg())) return;
    // 暂停前重查一次状态表，防网络往返/收尾期间新登记了编排链或新增未回传终态链
    if (hasUnfinishedOrUnreported(readState(root))) return;
    try {
      await callSweepPause('无在途设计挑战或源码体检，自动休眠优化编排巡检');
      current.sweepRulePaused = true;
      delete current.sweepResumePending;
      save(current);
    } catch { /* 下轮巡检重试，不阻塞链结论 */ }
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
        if (customSnapshot && Array.isArray(prev.lockedFiles)) {
          let prevCurrentBaseline = null;
          try { prevCurrentBaseline = await customSnapshot(project, { isolated: true, lockedFiles: prev.lockedFiles, chain: prev }); }
          catch { prevCurrentBaseline = null; }
          if (prevCurrentBaseline !== prev.baseline) continue;
        } else {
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
    project: chain.project, snapshotPath: chain.snapshotPath || null, snapshotCommit: chain.snapshotCommit || null,
    proposalPath: chain.proposalPath || null, frozenDocs: chain.frozenDocs || [],
    session: chain.session ?? null, challengePhase: chain.challengePhase ?? null,
    planDigest: chain.planDigest ?? null, wishDigest: chain.wishDigest ?? null,
    resumedFrom: chain.resumedFrom || null, lockedFiles: chain.lockedFiles || [],
    directions: chain.directions || [], request: chain.request, roster: chain.roster,
    status: chain.status, evidence: chain.evidence, failures: chain.failures || [], error: chain.error,
    challengeOutcome: chain.challengeOutcome || null, dualTrackResultPath: chain.dualTrackResultPath || null,
    auditOutcome: chain.auditOutcome || null, approvedFindingIds: chain.approvedFindingIds || null,
    approvalState: chain.approvalState || null,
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
    if (chain.snapshotPath) reclaimSnapshot({ project: chain.project, worktree: chain.snapshotPath, chain, reason: chain.status });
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
    if (chain.mode === 'design-challenge' && chain.status === 'done') {
      const finalEv = [...(chain.evidence || [])].reverse().find(item => item?.eventId) || null;
      const finalDisk = finalEv?.eventId && existsSync(resultPath(root, finalEv.eventId))
        ? readJson(resultPath(root, finalEv.eventId), null)
        : null;
      const dualOutcome = parseDesignChallengeDualTrack(chain, finalDisk ? [finalDisk] : []);
      chain.challengeOutcome = dualOutcome;
      const chainResultFile = resultPath(root, chain.id);
      mkdirSync(path.join(root, 'opt-chains'), { recursive: true, mode: 0o700 });
      atomic(chainResultFile, {
        chainId: chain.id,
        mode: 'design-challenge',
        session: chain.session,
        project: chain.project,
        phase: chain.challengePhase || (chain.wishDigest && !chain.planDigest ? 'early-wish' : 'plan'),
        digest: chain.planDigest || chain.wishDigest || chain.request?.digest || null,
        wishDigest: chain.wishDigest || null,
        planDigest: chain.planDigest || null,
        dualTrack: dualOutcome.dualTrack,
        engineeringFixes: dualOutcome.engineeringFixes,
        boldProposals: dualOutcome.boldProposals,
        filteredUnverifiedCount: dualOutcome.filteredUnverifiedCount,
        updatedAt: now(),
      });
      if (finalEv?.eventId && finalDisk && dualOutcome.dualTrack) {
        atomic(resultPath(root, finalEv.eventId), {
          ...finalDisk,
          dualTrack: true,
          engineeringFixes: dualOutcome.engineeringFixes,
          boldProposals: dualOutcome.boldProposals,
        });
      }
      chain.dualTrackResultPath = chainResultFile;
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
      if (!(await verifyChainWorkspace(chain))) { terminal(chain, '只读护栏：冻结快照或目标工作区相对登记基线发生改动，停止后续派发'); return; }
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
  async function initialize(state, chain, { challengeMaterial = null } = {}) {
    let environment = null;
    try {
      environment = await readEnvironment();
      chain.roster = selectOptChainRoster(environment);
      if (chain.roster.mode === 'unavailable') terminal(chain, chain.roster.note);
      else {
        if (customSnapshot) {
          chain.baseline = await customSnapshot(chain.project, { isolated: true, lockedFiles: chain.lockedFiles, chain, challengeMaterial });
          if (challengeMaterial?.path) chain.proposalPath = challengeMaterial.path;
          chain.frozenDocs = (chain.lockedFiles || []).filter(f => String(f || '').startsWith('docs/'));
        } else {
          const frozen = await createFrozenOptSnapshot(chain.project, { chain, lockedFiles: chain.lockedFiles, challengeMaterial, git, removeSnapshot, ownerRoot: root });
          chain.snapshotPath = frozen.snapshotPath;
          chain.snapshotCommit = frozen.snapshotCommit;
          chain.baseline = frozen.baseline;
          if (frozen.proposalPath) chain.proposalPath = frozen.proposalPath;
          chain.frozenDocs = frozen.frozenDocs || [];
        }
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
  async function register({ session = null, project, request, consoleUrl, mode, backgroundAudit = false, deferStart = false, challengePhase = null, planDigest = null, wishDigest = null, directions, triggerSource = null, artifacts = null, challengeMaterial, sessionMessages = null }) {
    const effectiveMode = mode || request?.mode || 'source-audit';
    if (!OPT_MODES.includes(effectiveMode)) throw new Error('opt-chain: mode 无效');
    const isBackgroundAudit = effectiveMode === 'source-audit' && (backgroundAudit === true || !session);
    if (!isBackgroundAudit && (typeof session !== 'string' || !session || session.length > 200)) throw new Error('opt-chain 缺少原设计会话或目标工作区');
    if (session !== null && session !== undefined && (typeof session !== 'string' || session.length > 200)) throw new Error('opt-chain 会话标识无效');
    if (!path.isAbsolute(project || '')) throw new Error('opt-chain 缺少原设计会话或目标工作区');
    request = validateOptRequest(request);
    if (consoleUrl !== undefined) consoleUrl = localConsoleUrl(consoleUrl);
    if (effectiveMode === 'design-challenge' && planDigest && request.digest && String(planDigest).trim() !== String(request.digest).trim()) {
      throw new Error('设计挑战 planDigest 与 request.digest 不一致，拒绝发起盲审');
    }
    let effectiveDigest = planDigest || wishDigest || request.digest || null;
    let resolvedPhase = challengePhase || null;
    let resolvedWishDigest = wishDigest || null;
    let resolvedMaterial = null;
    if (effectiveMode === 'design-challenge') {
      if (challengeMaterial !== undefined) {
        resolvedMaterial = normalizeDesignChallengeMaterial(challengeMaterial, { expectedDigest: effectiveDigest });
        effectiveDigest ||= resolvedMaterial.digest;
        resolvedPhase ||= challengeMaterial?.phase || (resolvedWishDigest ? 'early-wish' : 'plan');
      } else {
        const archived = loadArchivedChallengeSession(root, session);
        if (archived) {
          const mergedArtifacts = [...(Array.isArray(artifacts) ? artifacts : []), ...archived.artifacts];
          const extracted = extractDesignChallengeMaterial(archived.session, { artifacts: mergedArtifacts });
          const isRealDigest = typeof effectiveDigest === 'string' && /^[0-9a-f]{24}$/.test(effectiveDigest);
          if (extracted.hasPlan || extracted.hasWish) {
            if (!effectiveDigest) {
              resolvedMaterial = extracted;
              effectiveDigest = extracted.digest;
              resolvedPhase ||= extracted.phase;
              resolvedWishDigest ||= extracted.wishDigest;
            } else if (extracted.digest === effectiveDigest) {
              resolvedMaterial = extracted;
              resolvedPhase ||= extracted.phase;
              resolvedWishDigest ||= extracted.wishDigest;
            } else if (isRealDigest) {
              throw new Error('设计挑战方案正文摘要与请求 digest 不一致（方案已变更），拒绝发起盲审');
            }
          } else if (!effectiveDigest || isRealDigest) {
            throw new Error('设计挑战缺少成型方案正文或有效早期需求，拒绝发起空哈希盲审');
          }
        }
      }
    }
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
      // 同一设计会话同一方案/愿景版本：活跃或已完成时幂等复用；先前失败允许重新发起新尝试。
      if (effectiveMode === 'design-challenge' && effectiveDigest) {
        const existing = entries.find(c => c.mode === 'design-challenge' && c.session === session && c.project === project
          && (c.planDigest === effectiveDigest || c.wishDigest === effectiveDigest || c.request?.digest === effectiveDigest)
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
        if (oldest.snapshotPath) reclaimSnapshot({ project: oldest.project, worktree: oldest.snapshotPath, chain: oldest, reason: 'state-limit-evict' });
        delete state.chains[oldest.id];
      }
      const lockedFiles = resolveChainLockedFiles({ root, project, session, request, artifacts, mode: effectiveMode, sessionMessages });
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
      if (effectiveDigest) chain.planDigest = String(effectiveDigest);
      if (resolvedPhase) chain.challengePhase = String(resolvedPhase);
      if (resolvedWishDigest) chain.wishDigest = String(resolvedWishDigest);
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
      const initialEnvironment = await initialize(state, chain, { challengeMaterial: resolvedMaterial });
      await deliver(state, chain, result, initialEnvironment);
      if (chain.status === 'active') {
        await ensureSweepRuleResumed();
      }
      if (chain.status !== 'active') await report(state, chain, result);
      save(state);
      return structuredClone(chain);
    });
  }
  async function approveSourceAudit(chainId, { approve = true, selectedFindingIds, by = '主人', source = 'web', createDag, plan: overridePlan } = {}) {
    return locked(async () => {
      const state = readState(root);
      const chain = state.chains[String(chainId || '')];
      if (!chain || chain.mode !== 'source-audit') throw new Error('源码体检记录不存在');
      if (chain.status !== 'done' || !chain.auditOutcome?.hasHighValue) throw new Error('该体检没有等待确认的高价值存活项');
      if (approve && chain.approvalState === 'approved') {
        if (selectedFindingIds !== undefined) {
          resolveSourceAuditFindingSubset(chain, selectedFindingIds, { requireExplicitForV2: false });
        }
        return structuredClone(chain);
      }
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
      const subset = resolveSourceAuditFindingSubset(chain, selectedFindingIds, { requireExplicitForV2: false });
      const newlyLocked = !Array.isArray(chain.approvedFindingIds) || chain.approvedFindingIds.length === 0;
      if (newlyLocked) {
        chain.approvedFindingIds = subset.approvedFindingIds;
      }
      const subsetOutcome = { ...chain.auditOutcome, findings: subset.selectedFindings };
      const plan = overridePlan || buildSourceAuditDagPlan(chain, subsetOutcome);
      const idempotencyKey = `${chain.id}:${plan.plan_id}:${optKey(chain.approvedFindingIds.join(','))}`;
      chain.candidatePlan = plan;
      chain.approvalIdempotencyKey = idempotencyKey;
      evidence(chain); save(state);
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
        if (newlyLocked && error?.code === 'DESIGN_BASELINE_MISSING' && !chain.dagRunId) {
          delete chain.approvedFindingIds;
        }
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
      sweepOrphanSnapshots(state);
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
            if (!(await verifyChainWorkspace(chain))) {
              terminal(chain, '只读护栏：冻结快照或目标工作区出现新增或变化的脏改动；保留已得证据并停止编排');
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
      await alignSweepRuleAfterSweep();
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
  let stageWorkspace;
  if (chain.snapshotPath) {
    if (!existsSync(chain.snapshotPath)) {
      return writeDeterministicFailure('冻结快照工作区不存在或已被回收，拒绝退回主工作区运行');
    }
    if (!(await verifyFrozenOptSnapshot(chain))) {
      return writeDeterministicFailure('只读护栏：冻结快照工作区相对基线已发生改动，拒绝启动棒次');
    }
    stageWorkspace = realpathSync(chain.snapshotPath);
  } else {
    stageWorkspace = realpathSync(chain.project);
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
    manager = new SchedulingSessionManager({ cwd: stageWorkspace, archiveRoot: root, projectRoots, hubScheduling: false, reviewDispatch: false, optChain: false, backgroundWorker: true });
    owned = true;
  }
  try {
    const session = await manager.start({ kind: 'design', project: stageWorkspace, planApproved: false, prompt: buildOptStagePrompt(chain),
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
        if (chain.snapshotPath && !(await verifyFrozenOptSnapshot(chain))) {
          return writeDeterministicFailure('只读护栏：冻结快照工作区在棒次执行中出现未授权改动');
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
