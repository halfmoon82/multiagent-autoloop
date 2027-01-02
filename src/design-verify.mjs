// 定向设计验证：精确 commit + 冻结基线 + 批准 verifier。
// 支持创建前批准样例 smoke、浏览器/依赖故障后的备用采集，以及完整 captures 校验。
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { assertNodeDesignSnapshot, designContractDigest, restoreDesignBaseline } from './design-baseline.mjs';
import { createGitRunner, removeWorktree, restoreWorktree } from './git-safe.mjs';

const execFileAsync = promisify(execFile);
const CHILD_TIMEOUT_MS = 5 * 60 * 1000;
const LOG_LIMIT_BYTES = 1024 * 1024;
const RESULT_LIMIT_BYTES = 4 * 1024 * 1024;
const sha256 = value => createHash('sha256').update(value).digest('hex');

export class DesignVerifyError extends Error {
  constructor(message, { code = 'DESIGN_EVIDENCE_INFRASTRUCTURE', status = 'infrastructure-error', reason = message } = {}) {
    super(message); this.name = 'DesignVerifyError'; this.code = code; this.status = status; this.reason = reason;
  }
}

class LimitedBuffer {
  constructor(limit) { this.limit = limit; this.chunks = []; this.size = 0; this.over = false; }
  push(chunk) {
    if (this.over) return false;
    const buffer = Buffer.from(chunk);
    this.chunks.push(buffer); this.size += buffer.length;
    if (this.size > this.limit) { this.over = true; return false; }
    return true;
  }
  text() { return Buffer.concat(this.chunks).toString('utf8'); }
}

const incomplete = message => new DesignVerifyError(message, { code: 'DESIGN_EVIDENCE_INCOMPLETE', status: 'incomplete' });
const contained = (root, file) => file === root || file.startsWith(`${root}${path.sep}`);

function verifierSpec(designBaseline, relativePath, label) {
  if (typeof relativePath !== 'string' || !relativePath.trim() || path.isAbsolute(relativePath)) {
    throw new DesignVerifyError(`UI 设计清单缺少有效的 ${label}`);
  }
  if (!(designBaseline.readOnlyPaths || []).includes(relativePath)) throw new DesignVerifyError(`${label}不在只读产物清单：${relativePath}`);
  const expected = (designBaseline.manifest.artifacts || []).find(artifact => artifact?.path === relativePath)?.sha256;
  if (!expected) throw new DesignVerifyError(`${label}缺少 artifacts sha256：${relativePath}`);
  return { relativePath, expected };
}

function approvedSamples(designBaseline, source) {
  const artifacts = new Map((designBaseline.manifest.artifacts || []).map(artifact => [artifact.path, artifact.sha256]));
  return (designBaseline.manifest.surfaces || []).flatMap(surface => (surface.referencePaths || []).map(relativePath => {
    const file = realpathSync(path.resolve(source, relativePath));
    if (!contained(realpathSync(source), file)) throw new DesignVerifyError(`批准样例逃逸精确 commit：${relativePath}`);
    const expected = artifacts.get(relativePath);
    if (!expected || sha256(readFileSync(file)) !== expected) throw new DesignVerifyError(`批准样例 hash 不匹配：${relativePath}`);
    return {
      surfaceId: surface.id, route: surface.route, path: file, relativePath, sha256: expected,
      viewports: [...surface.viewports], states: [...surface.states], interactions: [...surface.interactions],
    };
  }));
}

// publisher 与真实 verifier 共用同一份完整性判定。缺文件、hash 变化、部分矩阵或逃逸路径均 fail closed。
export function validateDesignEvidence({ evidence, designBaseline, contract, nodeId = 'ui', evidenceDir, requireCaptures = true } = {}) {
  if (evidence?.knownDeviations !== undefined && !Array.isArray(evidence.knownDeviations)) throw incomplete('设计 knownDeviations 形态无效');
  if (!evidence || !Array.isArray(evidence.checks) || evidence.checks.length === 0 || evidence.checks.some(check => !check || typeof check.ok !== 'boolean')) {
    throw incomplete('设计证据缺少定向 checks 或 checks 形态无效');
  }
  // 兼容早期手写安全 fixture；真实 loadDesignManifest 必定带 surfaces。
  if (!Array.isArray(designBaseline?.manifest?.surfaces)) return { ...evidence, captures: Array.isArray(evidence.captures) ? evidence.captures : [] };
  const design = assertNodeDesignSnapshot({ designBaseline }, { id: nodeId, contract: { design: contract } }).design;
  if (!design) return evidence;
  const surfaces = design.surfaces || [];
  if (!surfaces.length) return { ...evidence, captures: Array.isArray(evidence.captures) ? evidence.captures : [] };
  if (!requireCaptures) return evidence;
  if (!String(evidenceDir ?? '').trim()) throw incomplete('设计证据缺少 evidenceDir，无法核对 captures');
  mkdirSync(evidenceDir, { recursive: true });
  const evidenceRoot = realpathSync(evidenceDir);
  const expected = new Map();
  for (const surface of surfaces) {
    for (const viewport of surface.viewports) for (const state of surface.states) expected.set(`${surface.id}\0${viewport}\0${state}`, { surfaceId: surface.id, viewport, state });
  }
  const captures = Array.isArray(evidence.captures) ? evidence.captures : (Array.isArray(evidence.artifacts) ? evidence.artifacts : []);
  const found = new Set(); const seenPaths = new Set();
  const normalized = captures.map(capture => {
    if (!capture || typeof capture.path !== 'string' || !capture.path.trim()) throw incomplete('设计 capture 缺少文件路径');
    const resolved = path.isAbsolute(capture.path) ? path.resolve(capture.path) : path.resolve(evidenceRoot, capture.path);
    if (!path.isAbsolute(capture.path) && !contained(evidenceRoot, resolved)) throw incomplete(`设计 capture 逃逸证据目录：${capture.path}`);
    let file;
    try { file = realpathSync(resolved); } catch { throw incomplete(`设计 capture 文件丢失：${capture.path}`); }
    if (!contained(evidenceRoot, file) || !statSync(file).isFile()) throw incomplete(`设计 capture 不是证据目录内文件：${capture.path}`);
    if (seenPaths.has(file)) throw incomplete(`设计 capture 路径重复：${capture.path}`);
    seenPaths.add(file);
    const surface = surfaces.find(item => item.id === capture.surfaceId);
    if (!surface) throw incomplete(`设计 capture surface 不属于合同：${String(capture.surfaceId)}`);
    const viewport = capture.viewport || (surface.viewports.length === 1 ? surface.viewports[0] : null);
    const state = capture.state || (surface.states.length === 1 ? surface.states[0] : null);
    const key = `${capture.surfaceId}\0${viewport}\0${state}`;
    if (!expected.has(key)) throw incomplete(`设计 capture 维度不属于合同：${capture.surfaceId}/${viewport}/${state}`);
    if (found.has(key)) throw incomplete(`设计 capture 维度重复：${capture.surfaceId}/${viewport}/${state}`);
    found.add(key);
    const actualSha256 = sha256(readFileSync(file));
    if (capture.sha256 && capture.sha256 !== actualSha256) throw incomplete(`设计 capture sha256 已变化：${capture.path}`);
    return { ...capture, viewport, state, path: file, sha256: actualSha256 };
  });
  const missing = [...expected].filter(([key]) => !found.has(key)).map(([, item]) => `${item.surfaceId}/${item.viewport}/${item.state}`);
  if (missing.length) throw incomplete(`设计 captures 不完整，缺少：${missing.join(', ')}`);
  for (const surface of surfaces) {
    for (const interaction of surface.interactions) {
      const covered = evidence.checks.some(check => check.surfaceId === surface.id && check.kind === 'interaction' && check.id === interaction);
      if (!covered) throw incomplete(`设计交互 checks 不完整：${surface.id}/${interaction}`);
    }
  }
  return {
    ...evidence, captures: normalized,
    coverage: { captures: normalized.length, requiredCaptures: expected.size, complete: true },
    collectedAt: evidence.collectedAt || new Date().toISOString(),
  };
}

const npmCi = (cwd, env) => execFileAsync('npm', ['ci', '--ignore-scripts', '--prefer-offline'], {
  cwd, env, timeout: 10 * 60 * 1000, maxBuffer: 32 * 1024 * 1024,
});

// 一次创建前预检内共享的 verifier 依赖（2026-12-03：9 个 UI 节点 × smoke/fallback = 18 次 npm ci，
// 单次创建约 35 分钟）。按 package.json + package-lock.json 内容摘要各装一份，同摘要复用；
// 只在同一次预检（同一 commit、同一信任范围）内共享，结束即 dispose，不跨预检、不进发布期验证。
export function createVerifierDepsCache({ install = npmCi } = {}) {
  const entries = new Map(); // digest → Promise<node_modules 目录>
  const dirs = [];
  const read = file => (existsSync(file) ? readFileSync(file) : Buffer.alloc(0));
  return {
    async modulesFor(execDir, env) {
      const pkg = read(path.join(execDir, 'package.json'));
      const lock = read(path.join(execDir, 'package-lock.json'));
      const digest = sha256(Buffer.concat([pkg, Buffer.from('\0'), lock]));
      if (!entries.has(digest)) {
        const job = (async () => {
          const dir = mkdtempSync(path.join(tmpdir(), 'design-verify-deps-'));
          dirs.push(dir);
          writeFileSync(path.join(dir, 'package.json'), pkg);
          writeFileSync(path.join(dir, 'package-lock.json'), lock);
          await install(dir, env);
          const modules = path.join(dir, 'node_modules');
          if (!existsSync(modules)) mkdirSync(modules);
          return modules;
        })();
        entries.set(digest, job);
        // 失败不缓存：下一个 verifier 照旧重试安装，错误语义与逐次 npm ci 一致。
        job.catch(() => { if (entries.get(digest) === job) entries.delete(digest); });
      }
      return entries.get(digest);
    },
    dispose() { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); entries.clear(); },
  };
}

async function executeVerifier({ source, execRoot, spec, exportKind, payload, childEnv, timeoutMs, depsCache = null }) {
  const root = realpathSync(source);
  const file = realpathSync(path.resolve(root, spec.relativePath));
  if (!contained(root, file)) throw new DesignVerifyError(`设计 verifier 逃逸精确 commit worktree：${spec.relativePath}`);
  const sourceBytes = readFileSync(file);
  if (sha256(sourceBytes) !== spec.expected) throw new DesignVerifyError(`设计 verifier sha256 摘要不符：${spec.relativePath}`);
  const execDir = mkdtempSync(path.join(tmpdir(), 'design-verify-exec-'));
  let linkedModules = null;
  try {
    cpSync(source, execDir, { recursive: true });
    rmSync(path.join(execDir, '.git'), { recursive: true, force: true });
    const executablePath = path.join(execDir, spec.relativePath);
    writeFileSync(executablePath, sourceBytes); chmodSync(executablePath, 0o600);
    if (existsSync(path.join(execDir, 'package-lock.json'))) {
      if (depsCache && !existsSync(path.join(execDir, 'node_modules'))) symlinkSync(await depsCache.modulesFor(execDir, childEnv), path.join(execDir, 'node_modules'), 'dir');
      else await npmCi(execDir, childEnv);
    }
    // 项目 verifier 常在 payload.worktree 里 spawn 自己的证据脚本（如 test/*-design-evidence.mjs）。
    // 该工作树没有 node_modules，ESM 解析沿目录向上找不到依赖会 ERR_MODULE_NOT_FOUND；
    // 把刚装好（或共享缓存）的依赖链给 source，被 spawn 的脚本才能解析到同一份依赖（2027-01-01 事故）。
    const sourceModules = path.join(source, 'node_modules');
    if (existsSync(path.join(execDir, 'node_modules')) && !existsSync(sourceModules)) {
      symlinkSync(path.join(execDir, 'node_modules'), sourceModules, 'dir');
      linkedModules = sourceModules;
    }
    const nonce = randomBytes(32).toString('hex');
    const wirePayload = { ...payload, verifierUrl: pathToFileURL(executablePath).href, exportKind, nonce };
    // payload 只经 stdin；nonce 不进入 execArgv/env，也不传给项目 verifier。
    const script = `
      const readStdin = () => new Promise((resolve, reject) => {
        let text = ''; process.stdin.setEncoding('utf8');
        process.stdin.on('data', chunk => { text += chunk; });
        process.stdin.on('end', () => resolve(text)); process.stdin.on('error', reject);
      });
      const input = await readStdin();
      const parse = JSON.parse; const primitiveStringify = JSON.stringify;
      const objectKeys = Object.keys; const isArray = Array.isArray;
      const fs = await import('node:fs'); const writeResult = fs.writeSync;
      const payload = parse(input);
      const verifierPayload = { nodeId: payload.nodeId, worktree: payload.worktree, contract: payload.contract,
        designBaseline: payload.designBaseline, evidenceDir: payload.evidenceDir, commit: payload.commit,
        mode: payload.mode, approvedSamples: payload.approvedSamples };
      const safeStringify = value => {
        if (value === null) return 'null'; const type = typeof value;
        if (type === 'boolean' || type === 'number' || type === 'string') return primitiveStringify(value);
        if (isArray(value)) { let out = '['; for (let i = 0; i < value.length; i++) out += (i ? ',' : '') + safeStringify(value[i]); return out + ']'; }
        if (type === 'object') {
          let out = '{'; let first = true;
          for (const key of objectKeys(value)) { if (key === 'toJSON' || key === '__proto__') continue;
            out += (first ? '' : ',') + primitiveStringify(key) + ':' + safeStringify(value[key]); first = false; }
          return out + '}';
        } return 'null';
      };
      try {
        const module = await import(payload.verifierUrl);
        const names = payload.exportKind === 'fallback' ? ['capture', 'verify'] : payload.exportKind === 'smoke' ? ['smoke', 'verify'] : ['verify'];
        const name = names.find(candidate => typeof module[candidate] === 'function');
        if (!name) throw new Error(' verifier export missing: ' + names.join('/'));
        const result = await module[name](verifierPayload);
        writeResult(3, safeStringify({ nonce: payload.nonce, result }) + '\\n');
      } catch (error) {
        writeResult(3, safeStringify({ nonce: payload.nonce, result: { __error: String(error?.message || error) } }) + '\\n');
        process.exitCode = 1;
      }
    `;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: execDir, env: childEnv, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: true,
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(wirePayload));
    const stdout = new LimitedBuffer(LOG_LIMIT_BYTES); const stderr = new LimitedBuffer(LOG_LIMIT_BYTES); const resultChannel = new LimitedBuffer(RESULT_LIMIT_BYTES);
    let timedOut = false;
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    child.stdout.on('data', chunk => { if (!stdout.push(chunk)) killGroup(); });
    child.stderr.on('data', chunk => { if (!stderr.push(chunk)) killGroup(); });
    child.stdio[3].on('data', chunk => { if (!resultChannel.push(chunk)) killGroup(); });
    const exitCode = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', code => resolve(code)); }).finally(() => clearTimeout(timer));
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 进程组已退出 */ }
    if (timedOut) throw new DesignVerifyError(`设计 verifier 子进程超时（${timeoutMs}ms）`);
    if (stdout.over || stderr.over || resultChannel.over) throw new DesignVerifyError('设计 verifier 输出超过上限，fail closed');
    const rawResult = resultChannel.text().trim();
    if (!rawResult) throw new DesignVerifyError(`设计 verifier 未返回结果：${stderr.text().slice(-500) || stdout.text().slice(-500)}`);
    let message;
    try { message = JSON.parse(rawResult); } catch { throw new DesignVerifyError('设计 verifier 结果通道不是合法 JSON'); }
    if (message?.nonce !== nonce) throw new DesignVerifyError('设计 verifier 结果 nonce 不匹配，拒绝不可信结果通道');
    const result = message.result;
    if (sha256(readFileSync(executablePath)) !== spec.expected) throw new DesignVerifyError('设计 verifier 执行字节与批准 hash 不一致');
    if (result?.__error) throw new DesignVerifyError(`设计 verifier 执行失败：${result.__error}`, { reason: String(result.__error) });
    if (exitCode !== 0) throw new DesignVerifyError(`设计 verifier 子进程退出码 ${exitCode}：${stderr.text().slice(-500) || stdout.text().slice(-500)}`);
    if (!result || typeof result.ok !== 'boolean' || !Array.isArray(result.checks) || result.checks.some(check => !check || typeof check.ok !== 'boolean')) {
      throw new DesignVerifyError('设计 verifier 返回形态无效：需要 ok 与 checks');
    }
    // 必须在规范化前拒绝：非数组值若被改成 []，会把已声明偏差静默变成主路径 pass。
    if (result.knownDeviations !== undefined && !Array.isArray(result.knownDeviations)) {
      throw new DesignVerifyError('设计 verifier 返回形态无效：knownDeviations 必须是数组');
    }
    return result;
  } finally {
    if (linkedModules) unlinkSync(linkedModules);
    rmSync(execDir, { recursive: true, force: true });
  }
}

// 代理环境变量必须透传给 verifier 子进程：临时 HOME 下没有 ~/.npmrc，丢掉代理后
// executeVerifier 的 npm ci 访问 registry 会 ECONNRESET，主 verifier 永远起不来
// （2027-01-01 设计验证死循环事故）。大小写两种写法都透传，npm 两边都认。
const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy'];

function verifierChildEnv(childHome, env = process.env) {
  const childEnv = { PATH: env.PATH || '/usr/bin:/bin', HOME: childHome, TMPDIR: tmpdir(), NODE_OPTIONS: '', GIT_TERMINAL_PROMPT: '0' };
  for (const key of PROXY_ENV_KEYS) {
    const value = env[key];
    if (typeof value === 'string' && value.trim()) childEnv[key] = value;
  }
  return childEnv;
}

async function runDesignVerification({ nodeId, project, commit, designBaseline, contract, evidenceDir, timeoutMs = CHILD_TIMEOUT_MS, smoke = false, depsCache = null } = {}) {
  if (!String(project ?? '').trim()) throw new DesignVerifyError('设计 verifier 需要 project');
  if (!String(commit ?? '').trim()) throw new DesignVerifyError('设计 verifier 需要 commit');
  if (!String(evidenceDir ?? '').trim()) throw new DesignVerifyError('设计 verifier 需要 evidenceDir');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new DesignVerifyError('设计 verifier timeoutMs 必须为正数');
  mkdirSync(evidenceDir, { recursive: true });
  const primary = verifierSpec(designBaseline, designBaseline?.manifest?.verifierPath, 'verifierPath');
  const worktrees = path.join(project, '.worktrees'); mkdirSync(worktrees, { recursive: true });
  const source = mkdtempSync(path.join(worktrees, 'design-verify-'));
  const childHome = mkdtempSync(path.join(tmpdir(), 'design-verify-home-'));
  const childEnv = verifierChildEnv(childHome);
  const safeGit = createGitRunner({ env: childEnv });
  try {
    await safeGit(project, ['worktree', 'add', '--no-checkout', '--detach', source, commit]);
    await restoreWorktree({ git: safeGit, cwd: source, commit });
    if (designBaseline.snapshotDirectory) restoreDesignBaseline({ designBaseline, targetRoot: source });
    const samples = smoke ? approvedSamples(designBaseline, source) : [];
    if (smoke && !samples.length) throw incomplete('批准样例 smoke 需要至少一个 hash-covered referencePath');
    const basePayload = { nodeId, worktree: source, contract, designBaseline, evidenceDir, commit, mode: smoke ? 'approved-sample' : 'implementation', approvedSamples: samples };
    const collect = async (spec, exportKind, directory) => {
      const result = await executeVerifier({ source, spec, exportKind, payload: { ...basePayload, evidenceDir: directory }, childEnv, timeoutMs, depsCache });
      const rawEvidence = {
        commit, designDigest: designBaseline.designDigest,
        contractDigest: designContractDigest({ designDigest: designBaseline.designDigest, contract }),
        checks: result.checks,
        captures: Array.isArray(result.captures) ? result.captures : (Array.isArray(result.artifacts) ? result.artifacts : []),
        knownDeviations: Array.isArray(result.knownDeviations) ? result.knownDeviations : [],
        collector: smoke ? 'approved-sample' : exportKind, verifierOk: result.ok,
        ...(result.visualDiffs ? { visualDiffs: result.visualDiffs } : {}),
        ...(result.artifacts ? { artifacts: result.artifacts } : {}),
        ...(result.renderer ? { renderer: result.renderer } : {}),
        ...(result.collectedAt ? { collectedAt: result.collectedAt } : {}),
      };
      // 偏差事实必须先于 captures 完整性校验保存：部分证据可触发备用采集，
      // 但备用全绿结果绝不能抹掉主 verifier 已确认的实现偏差。
      const deviation = !result.ok || rawEvidence.checks.some(check => !check.ok) || rawEvidence.knownDeviations.length > 0;
      const deviationFacts = deviation ? {
        verifierOk: rawEvidence.verifierOk, checks: [...rawEvidence.checks], knownDeviations: [...rawEvidence.knownDeviations],
      } : null;
      let evidence;
      try { evidence = validateDesignEvidence({ evidence: rawEvidence, designBaseline, contract, nodeId, evidenceDir: directory }); }
      catch (error) {
        if (exportKind === 'primary' && deviationFacts) error.primaryDeviation = deviationFacts;
        throw error;
      }
      return { ok: result.ok, status: deviation ? 'deviation' : 'pass', evidence };
    };
    try {
      return await collect(primary, smoke ? 'smoke' : 'primary', evidenceDir);
    } catch (primaryError) {
      if (smoke || !designBaseline?.manifest?.fallbackVerifierPath) throw primaryError;
      const fallback = verifierSpec(designBaseline, designBaseline.manifest.fallbackVerifierPath, 'fallbackVerifierPath');
      const fallbackDir = path.join(evidenceDir, 'fallback'); mkdirSync(fallbackDir, { recursive: true });
      try {
        const recovered = await collect(fallback, 'fallback', fallbackDir);
        const primaryDeviation = primaryError?.primaryDeviation;
        if (primaryDeviation) {
          // fallback 只负责补齐采集矩阵；主侧 ok/checks/knownDeviations 必须进入最终证据与缓存。
          recovered.ok = false; recovered.status = 'deviation';
          recovered.evidence = {
            ...recovered.evidence,
            verifierOk: primaryDeviation.verifierOk && recovered.evidence.verifierOk,
            checks: [...primaryDeviation.checks, ...recovered.evidence.checks],
            knownDeviations: [...primaryDeviation.knownDeviations, ...recovered.evidence.knownDeviations],
          };
        }
        recovered.evidence.recovery = {
          primaryError: String(primaryError?.reason || primaryError?.message || primaryError).slice(0, 1000),
          ...(primaryDeviation ? { primaryDeviationPreserved: true } : {}),
        };
        return recovered;
      } catch (fallbackError) {
        if (primaryError?.status === 'incomplete' && fallbackError?.status === 'incomplete') {
          throw incomplete(`主/备采集证据均不完整：${primaryError.message}；${fallbackError.message}`);
        }
        throw new DesignVerifyError(`主/备设计采集设施均失败：${primaryError?.message || primaryError}；${fallbackError?.message || fallbackError}`);
      }
    }
  } finally {
    removeWorktree({ project, worktree: source });
    rmSync(childHome, { recursive: true, force: true });
  }
}

export async function verifyDesign(options = {}) { return runDesignVerification(options); }
export async function smokeApprovedDesign(options = {}) { return runDesignVerification({ ...options, smoke: true }); }
