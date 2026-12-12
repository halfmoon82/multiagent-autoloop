// 台账审阅核查：PR diff 触碰的文件 × 台账 active 条目 → 触碰清单、受信任基线回归测试自动举证与豁免校验。
// 只做核查与结论输出；不判定审阅结论、不合并、不发 Hub 事件。台账解析与查询复用 fix-ledger.mjs。
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { LEDGER_RELATIVE_PATH, queryActive, readLedger, validateEntry } from './fix-ledger.mjs';
import { hardenedGitArgs, sanitizedGitEnv } from './git-safe.mjs';
import { isWithin } from './session-permission.mjs';

const execFileAsync = promisify(execFile);
const WAIVER_LINE = /^\s*ledger-waiver:(?:[ \t]+(\S+)(?:[ \t]+(\S.*?))?)?\s*$/;
const ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const WAIVER_FORMAT = 'ledger-waiver: <entry-id> <理由>';
const BASE_REF_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,128}$/;
const SHELL_OR_CTRL_RE = /[\0-\x1f;&|`$<>()*?[\]{}\\!~#'"]/;
const TEST_FILE_RE = /^test\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.mjs$/;
const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const MAX_VERIFY_TIMEOUT_MS = 300_000;

/** 从 PR 描述解析豁免：返回 { valid:[{id,reason}], invalid:[{line,reason}] }。格式须为 `ledger-waiver: <entry-id> <理由>`。 */
export function parseWaivers(description) {
  const valid = [];
  const invalid = [];
  for (const raw of String(description ?? '').split(/\r?\n/)) {
    if (!/^\s*ledger-waiver\b/.test(raw)) continue;
    const match = WAIVER_LINE.exec(raw);
    if (!match || !match[1] || !match[2]) invalid.push({ line: raw.trim(), reason: `缺少条目 id 或理由，格式应为 ${WAIVER_FORMAT}` });
    else if (!ID_PATTERN.test(match[1])) invalid.push({ line: raw.trim(), reason: `条目 id 不是 kebab-case：${match[1]}` });
    else valid.push({ id: match[1], reason: match[2] });
  }
  return { valid, invalid };
}

const norm = (f) => String(f).replace(/^\.\//, '');
const hits = (guarded, touched) => {
  const g = norm(guarded);
  const t = norm(touched);
  if (g === t) return true;
  if (g.endsWith('/') && (t === g.slice(0, -1) || t.startsWith(g))) return true;
  if (t.endsWith('/') && (g === t.slice(0, -1) || g.startsWith(t))) return true;
  return false;
};

function parseLedgerText(rawText) {
  const entries = [];
  const problems = [];
  String(rawText ?? '').split('\n').forEach((raw, index) => {
    if (!raw.trim()) return;
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { problems.push({ line: index + 1, errors: [{ field: '(line)', message: '不是合法 JSON' }] }); return; }
    const checked = validateEntry(parsed);
    if (checked.ok) entries.push(parsed);
    else problems.push({ line: index + 1, errors: checked.errors });
  });
  return { entries, problems, missing: false, note: '' };
}

function validateBaseRef(baseRef) {
  const ref = String(baseRef ?? '').trim();
  if (!ref || !BASE_REF_RE.test(ref)) return null;
  return ref;
}

function readLedgerFromBaseSync(root, baseRef) {
  const ref = validateBaseRef(baseRef);
  if (!ref) return { ok: false, error: `受信任基线引用格式非法：${String(baseRef ?? '')}` };
  const git = args => execFileSync('git', hardenedGitArgs(args), {
    cwd: root,
    env: sanitizedGitEnv(),
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let baseCommit;
  try { baseCommit = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim(); }
  catch (error) {
    if (ref.startsWith('origin/')) {
      try {
        const isBare = git(['config', '--bool', 'core.bare']).trim() === 'true';
        const remotes = git(['remote']).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        if (isBare && !remotes.includes('origin')) {
          baseCommit = git(['rev-parse', '--verify', '--quiet', `refs/heads/${ref.slice('origin/'.length)}^{commit}`]).trim();
        }
      } catch { /* fall through to fail-closed error */ }
    }
    if (!baseCommit) return { ok: false, error: `无法解析受信任基线 ${ref}：${String(error?.stderr || error?.message || error).trim()}` };
  }
  let treeLine;
  try { treeLine = git(['ls-tree', baseCommit, '--', LEDGER_RELATIVE_PATH]).trim(); }
  catch (error) { return { ok: false, error: `读取基线目录树失败：${String(error?.stderr || error?.message || error).trim()}` }; }
  if (!treeLine) {
    return {
      ok: true,
      baseRef: ref,
      baseCommit,
      ledger: { entries: [], problems: [], missing: true, note: `受信任基线 ${ref}（${baseCommit.slice(0, 8)}）无台账文件（${LEDGER_RELATIVE_PATH}），按无台账处理` },
    };
  }
  try {
    const content = git(['cat-file', 'blob', `${baseCommit}:${LEDGER_RELATIVE_PATH}`]);
    return { ok: true, baseRef: ref, baseCommit, ledger: parseLedgerText(content) };
  } catch (error) {
    return { ok: false, error: `读取基线台账失败：${String(error?.stderr || error?.message || error).trim()}` };
  }
}

async function readLedgerFromBaseAsync(root, baseRef, gitRunner = null) {
  const ref = validateBaseRef(baseRef);
  if (!ref) return { ok: false, error: `受信任基线引用格式非法：${String(baseRef ?? '')}` };
  const git = gitRunner || (async (cwd, args) => {
    const { stdout } = await execFileAsync('git', hardenedGitArgs(args), {
      cwd,
      env: sanitizedGitEnv(),
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  });
  let baseCommit;
  try { baseCommit = String(await git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim(); }
  catch (error) {
    if (ref.startsWith('origin/')) {
      try {
        const isBare = String(await git(root, ['config', '--bool', 'core.bare'])).trim() === 'true';
        const remotes = String(await git(root, ['remote'])).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        if (isBare && !remotes.includes('origin')) {
          baseCommit = String(await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${ref.slice('origin/'.length)}^{commit}`])).trim();
        }
      } catch { /* fall through to fail-closed error */ }
    }
    if (!baseCommit) return { ok: false, error: `无法解析受信任基线 ${ref}：${String(error?.stderr || error?.message || error).trim()}` };
  }
  let treeLine;
  try { treeLine = String(await git(root, ['ls-tree', baseCommit, '--', LEDGER_RELATIVE_PATH])).trim(); }
  catch (error) { return { ok: false, error: `读取基线目录树失败：${String(error?.stderr || error?.message || error).trim()}` }; }
  if (!treeLine) {
    return {
      ok: true,
      baseRef: ref,
      baseCommit,
      ledger: { entries: [], problems: [], missing: true, note: `受信任基线 ${ref}（${baseCommit.slice(0, 8)}）无台账文件（${LEDGER_RELATIVE_PATH}），按无台账处理` },
    };
  }
  try {
    const content = String(await git(root, ['cat-file', 'blob', `${baseCommit}:${LEDGER_RELATIVE_PATH}`]));
    return { ok: true, baseRef: ref, baseCommit, ledger: parseLedgerText(content) };
  } catch (error) {
    return { ok: false, error: `读取基线台账失败：${String(error?.stderr || error?.message || error).trim()}` };
  }
}

/**
 * 解析并校验台账 regressionTest：兼容单文件与 `node --test <file...>` 多文件格式，
 * 严禁任何 shell 语法或额外 node flag，且所有路径须为工作区内真实存在的普通文件 `test/**\/*.mjs`。
 */
export function parseRegressionTestSpec(rawSpec, { root } = {}) {
  if (typeof rawSpec !== 'string' || !rawSpec.trim()) return { ok: false, reason: '缺少 regressionTest', files: [] };
  if (SHELL_OR_CTRL_RE.test(rawSpec)) return { ok: false, reason: 'regressionTest 含非法字符或 shell 语法', files: [] };
  let tokens = rawSpec.trim().split(/\s+/).filter(Boolean);
  if (tokens[0] === 'node') {
    if (tokens[1] !== '--test' || tokens.length < 3) {
      return { ok: false, reason: 'node 命令格式仅允许 node --test test/**/*.mjs', files: [] };
    }
    tokens = tokens.slice(2);
  }
  if (!tokens.length) return { ok: false, reason: '缺少回归测试文件路径', files: [] };
  const files = [];
  for (const token of tokens) {
    if (token.startsWith('-')) return { ok: false, reason: `禁止在 regressionTest 中携带额外参数：${token}`, files: [] };
    const normalized = token.replace(/^\.\//, '');
    if (!TEST_FILE_RE.test(normalized) || normalized.split('/').some(seg => seg === '.' || seg === '..')) {
      return { ok: false, reason: `回归测试路径必须位于工作区 test/**/*.mjs：${token}`, files: [] };
    }
    if (!files.includes(normalized)) files.push(normalized);
  }
  if (root) {
    let realRoot;
    try { realRoot = realpathSync.native(root); }
    catch { return { ok: false, reason: '工作区根目录不存在或不可读', files: [] }; }
    const testRootCandidate = path.join(realRoot, 'test');
    if (!existsSync(testRootCandidate)) return { ok: false, reason: '工作区内缺少 test 目录', files: [] };
    let realTestRoot;
    try { realTestRoot = realpathSync.native(testRootCandidate); }
    catch { return { ok: false, reason: '工作区 test 目录不可读', files: [] }; }
    if (!isWithin(realRoot, realTestRoot)) return { ok: false, reason: '工作区 test 目录越界', files: [] };
    for (const rel of files) {
      const candidate = path.join(realRoot, rel);
      if (!existsSync(candidate)) return { ok: false, reason: `回归测试文件不存在：${rel}`, files: [] };
      let realFile;
      let st;
      try {
        realFile = realpathSync.native(candidate);
        st = statSync(realFile);
      } catch {
        return { ok: false, reason: `回归测试文件不可读：${rel}`, files: [] };
      }
      if (!st.isFile()) return { ok: false, reason: `回归测试路径不是普通文件：${rel}`, files: [] };
      if (!isWithin(realRoot, realFile) || !isWithin(realTestRoot, realFile)) {
        return { ok: false, reason: `回归测试文件符号链接越出工作区 test 目录：${rel}`, files: [] };
      }
    }
  }
  return { ok: true, files };
}

/**
 * 核查 PR：root 为目标项目根，files 为 diff 文件清单，description 为 PR 描述。
 * baseRef 给出时只从受信任基线读取 active 台账（绝不回退工作区台账）；缺省时读 root 下台账文件以兼容离线预检。
 * verdict：no-ledger / clear / waived / blocked（P2）。
 */
export function reviewLedger({ root, files = [], description = '', baseRef = null }) {
  const waivers = parseWaivers(description);
  let ledger;
  let baseCommit = null;
  if (baseRef != null) {
    const loaded = readLedgerFromBaseSync(root, baseRef);
    if (!loaded.ok) {
      return {
        touched: [],
        invalidWaivers: waivers.invalid,
        unusedWaivers: waivers.valid,
        ledgerProblems: [],
        baseRef: String(baseRef),
        baseError: loaded.error,
        verdict: 'blocked',
        severity: 'P2',
        summary: `受信任基线台账读取失败（${loaded.error}），按 P2 阻断`,
      };
    }
    ledger = loaded.ledger;
    baseCommit = loaded.baseCommit;
  } else {
    ledger = readLedger(root);
  }
  const base = {
    touched: [],
    invalidWaivers: waivers.invalid,
    unusedWaivers: [],
    ledgerProblems: ledger.problems,
    ...(baseRef != null ? { baseRef: String(baseRef).trim(), baseCommit } : {}),
  };
  if (ledger.missing) {
    return { ...base, verdict: 'no-ledger', severity: null, summary: `无台账：${ledger.note}；不阻塞审阅` };
  }
  const changed = [...new Set(files.map(norm).filter(Boolean))];
  const hitEntries = changed.length ? queryActive(ledger, { files: changed }).entries : [];
  const touched = hitEntries.map((entry) => {
    const matchedFiles = changed.filter((t) => entry.files.some((g) => hits(g, t)));
    const waiver = waivers.valid.find((w) => w.id === entry.id) ?? null;
    return { id: entry.id, type: entry.type, title: entry.title, matchedFiles, waived: Boolean(waiver), waiver };
  });
  const touchedIds = new Set(touched.map((t) => t.id));
  const unusedWaivers = waivers.valid.filter((w) => !touchedIds.has(w.id));
  const unwaived = touched.filter((t) => !t.waived);
  const result = { ...base, touched, unusedWaivers };
  const invalidNote = waivers.invalid.length ? `；${waivers.invalid.length} 条豁免格式非法，按无豁免处理` : '';
  if (touched.length === 0) return { ...result, verdict: 'clear', severity: null, summary: `未触碰任何 active 台账条目${invalidNote}` };
  if (unwaived.length) {
    return { ...result, verdict: 'blocked', severity: 'P2', summary: `触碰 ${touched.length} 条 active 台账条目，其中 ${unwaived.map((t) => t.id).join('、')} 无豁免，按 P2 处理${invalidNote}` };
  }
  return { ...result, verdict: 'waived', severity: null, summary: `触碰 ${touched.length} 条 active 台账条目，均有豁免；须 reviewer 确认理由成立${invalidNote}` };
}

function summarizeTestFailure(error) {
  const stderr = String(error?.stderr ?? '').trim();
  if (stderr) return stderr.slice(-500);
  const stdout = String(error?.stdout ?? '').trim();
  if (stdout) {
    const marker = stdout.indexOf('✖ failing tests:');
    return (marker >= 0 ? stdout.slice(marker) : stdout.slice(-500)).slice(0, 500);
  }
  return String(error?.message || '回归测试未通过').trim().slice(0, 500);
}

function buildProofComment({ baseRef, baseCommit, touched, executedFiles }) {
  const verified = touched.filter(item => item.verifiedByTest);
  const waived = touched.filter(item => !item.verifiedByTest && item.waived);
  return [
    '### 台账回归自动举证（`verified-by-test`）',
    `- 受信任基线：\`${baseRef}\`（\`${String(baseCommit || '').slice(0, 12)}\`）`,
    `- 命中 active 台账：${touched.length} 条（回归实跑通过 ${verified.length} 条${waived.length ? `，显式豁免 ${waived.length} 条` : ''}，共实跑 ${executedFiles.length} 个测试文件全绿，免手写机械豁免）`,
    ...verified.map(item => `  - \`${item.id}\`：\`${item.testFiles.join(' ')}\``),
    ...waived.map(item => `  - \`${item.id}\`：显式豁免（${item.waiver.reason}）`),
  ].join('\n');
}

/**
 * 受信任基线台账回归自动举证（#938）：
 * 只从 baseRef（默认 origin/main）读取 active 台账 regressionTest，校验为工作区内 test/**\/*.mjs 后，
 * 以 execFile(process.execPath, ['--test', ...])（无 shell、TMPDIR 在 worktree 内、有界超时）执行。
 * 回归全绿自动判 verified-by-test 并生成可写入 PR 评论的 proofComment；失败/缺文件/无测试且无豁免仍按 P2 阻断。
 */
export async function verifyLedger({
  root,
  files = [],
  description = '',
  baseRef = 'origin/main',
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  runner = null,
  git = null,
} = {}) {
  const waivers = parseWaivers(description);
  const loaded = await readLedgerFromBaseAsync(root, baseRef, git);
  if (!loaded.ok) {
    return {
      touched: [],
      invalidWaivers: waivers.invalid,
      unusedWaivers: waivers.valid,
      ledgerProblems: [],
      baseRef: String(baseRef ?? ''),
      baseError: loaded.error,
      verifiedTests: [],
      proofComment: '',
      verdict: 'blocked',
      severity: 'P2',
      summary: `受信任基线台账读取失败（${loaded.error}），按 P2 阻断`,
    };
  }
  const { ledger, baseCommit } = loaded;
  const normalizedBaseRef = loaded.baseRef;
  const base = {
    touched: [],
    invalidWaivers: waivers.invalid,
    unusedWaivers: [],
    ledgerProblems: ledger.problems,
    baseRef: normalizedBaseRef,
    baseCommit,
    verifiedTests: [],
    proofComment: '',
  };
  const invalidNote = waivers.invalid.length ? `；${waivers.invalid.length} 条豁免格式非法，按无豁免处理` : '';
  if (ledger.missing) {
    return { ...base, verdict: 'no-ledger', severity: null, summary: `无台账：${ledger.note}；不阻塞审阅` };
  }

  const changed = [...new Set(files.map(norm).filter(Boolean))];
  const activeHitEntries = changed.length ? queryActive(ledger, { files: changed }).entries : [];
  const touched = activeHitEntries.map(entry => {
    const matchedFiles = changed.filter(t => entry.files.some(g => hits(g, t)));
    const waiver = waivers.valid.find(w => w.id === entry.id) ?? null;
    const spec = waiver ? { ok: false, files: [], reason: null } : parseRegressionTestSpec(entry.regressionTest, { root });
    return {
      id: entry.id,
      type: entry.type,
      title: entry.title,
      matchedFiles,
      regressionTest: entry.regressionTest ?? null,
      testFiles: spec.ok ? spec.files : [],
      verifiedByTest: false,
      ...(spec.ok || waiver ? {} : { testError: spec.reason }),
      waived: Boolean(waiver),
      waiver,
    };
  });

  const touchedIds = new Set(touched.map(t => t.id));
  const unusedWaivers = waivers.valid.filter(w => !touchedIds.has(w.id));
  if (touched.length === 0) {
    return { ...base, touched, unusedWaivers, verdict: 'clear', severity: null, summary: `未触碰任何 active 台账条目${invalidNote}` };
  }

  const uniqueTestFiles = [];
  for (const item of touched) {
    if (item.waived || !item.testFiles.length) continue;
    for (const file of item.testFiles) if (!uniqueTestFiles.includes(file)) uniqueTestFiles.push(file);
  }

  const passedFiles = new Set();
  const failedFileReasons = new Map();
  if (uniqueTestFiles.length > 0) {
    const realRoot = realpathSync.native(root);
    const boundedTimeout = Math.min(Math.max(1000, Number(timeoutMs) || DEFAULT_VERIFY_TIMEOUT_MS), MAX_VERIFY_TIMEOUT_MS);
    const execTest = runner || ((cmd, args, opts) => execFileAsync(cmd, args, opts));
    const artifactsDir = path.join(realRoot, '.review-artifacts');
    const existedArtifacts = existsSync(artifactsDir);
    const tmpParent = path.join(artifactsDir, 'ledger-tmp');
    const existedTmpParent = existsSync(tmpParent);
    mkdirSync(tmpParent, { recursive: true, mode: 0o700 });
    const worktreeTmp = mkdtempSync(path.join(tmpParent, 'run-'));
    const env = { ...process.env, TMPDIR: worktreeTmp, TMP: worktreeTmp, TEMP: worktreeTmp };
    // 父进程若本身处于 `node --test`、Git 钩子或 Hub worker 中，剥离嵌套测试流、Git 定位变量与宿主运行目录，避免断言失败误返 0 或污染子测试建库。
    for (const key of ['NODE_TEST_CONTEXT', 'AGENT_AUTOLOOP_HOME', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
      delete env[key];
    }
    const startedAt = Date.now();
    const isolationCapMs = Math.min(Math.max(boundedTimeout * 2, DEFAULT_VERIFY_TIMEOUT_MS), MAX_VERIFY_TIMEOUT_MS);
    try {
      await execTest(process.execPath, ['--test', ...uniqueTestFiles], {
        cwd: realRoot,
        env,
        shell: false,
        timeout: boundedTimeout,
        maxBuffer: 16 * 1024 * 1024,
      });
      for (const file of uniqueTestFiles) passedFiles.add(file);
    } catch (batchError) {
      if (uniqueTestFiles.length === 1) {
        failedFileReasons.set(uniqueTestFiles[0], summarizeTestFailure(batchError));
      } else {
        const isolationStart = Date.now();
        let nextIdx = 0;
        const runIsolatedWorker = async () => {
          while (nextIdx < uniqueTestFiles.length) {
            const file = uniqueTestFiles[nextIdx++];
            const remaining = isolationCapMs - (Date.now() - isolationStart);
            if (remaining <= 200 || Date.now() - startedAt >= MAX_VERIFY_TIMEOUT_MS) {
              failedFileReasons.set(file, '回归测试总超时预算耗尽');
              continue;
            }
            try {
              await execTest(process.execPath, ['--test', file], {
                cwd: realRoot,
                env,
                shell: false,
                timeout: Math.min(boundedTimeout, remaining),
                maxBuffer: 16 * 1024 * 1024,
              });
              passedFiles.add(file);
            } catch (fileError) {
              failedFileReasons.set(file, summarizeTestFailure(fileError));
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, uniqueTestFiles.length) }, () => runIsolatedWorker()));
      }
    } finally {
      rmSync(worktreeTmp, { recursive: true, force: true });
      try { if (!existedTmpParent && readdirSync(tmpParent).length === 0) rmdirSync(tmpParent); } catch { /* ignore */ }
      try { if (!existedArtifacts && readdirSync(artifactsDir).length === 0) rmdirSync(artifactsDir); } catch { /* ignore */ }
    }
  }

  for (const item of touched) {
    if (item.waived || !item.testFiles.length) continue;
    if (item.testFiles.every(file => passedFiles.has(file))) {
      item.verifiedByTest = true;
    } else {
      const failedFile = item.testFiles.find(file => !passedFiles.has(file));
      item.testError = failedFileReasons.get(failedFile) || `回归测试失败：${failedFile}`;
    }
  }

  const unresolved = touched.filter(t => !t.waived && !t.verifiedByTest);
  const verifiedTests = uniqueTestFiles.filter(file => passedFiles.has(file));
  if (unresolved.length > 0) {
    return {
      ...base,
      touched,
      unusedWaivers,
      verifiedTests,
      verdict: 'blocked',
      severity: 'P2',
      summary: `触碰 ${touched.length} 条受信任基线 active 台账条目，其中 ${unresolved.map(t => t.id).join('、')} 回归未通过且无豁免，按 P2 处理${invalidNote}`,
    };
  }

  const verifiedCount = touched.filter(t => t.verifiedByTest).length;
  if (verifiedCount > 0) {
    const waivedCount = touched.length - verifiedCount;
    const proofComment = buildProofComment({ baseRef: normalizedBaseRef, baseCommit, touched, executedFiles: verifiedTests });
    return {
      ...base,
      touched,
      unusedWaivers,
      verifiedTests,
      proofComment,
      verdict: 'verified-by-test',
      severity: null,
      summary: `触碰 ${touched.length} 条受信任基线 active 台账条目，${verifiedCount} 条经回归测试实跑全绿自动通过${waivedCount ? `（另有 ${waivedCount} 条显式豁免待 reviewer 确认理由）` : '（免手写豁免）'}${invalidNote}`,
    };
  }

  return {
    ...base,
    touched,
    unusedWaivers,
    verifiedTests,
    verdict: 'waived',
    severity: null,
    summary: `触碰 ${touched.length} 条 active 台账条目，均有豁免；须 reviewer 确认理由成立${invalidNote}`,
  };
}
