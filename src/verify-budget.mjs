// 风险分层验证预算（Spec 2026-12-31-efficiency-verify-token-opt §2.3）：
// 按 union(declaredFiles, actualChangedFiles) 最高风险定档 V0–V3，纯逻辑零副作用；
// 精确 (commit, verifyTier, envContractDigest) 三元组缓存契约（绝无跨档包含）；
// 只读已验证审阅摘要、非阻塞 0600 遥测与测试子进程环境净化。
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { SENSITIVE_CONTROL_FILES, isSensitiveFile } from './dag-tier.mjs';

export const VERIFY_TIERS = Object.freeze(['V0', 'V1', 'V2', 'V3']);

// V3（最高档）：门禁/测试执行器/打包发布/服务入口/依赖锁文件等，命中即强制全量 `npm test`。
const V3_EXACT_FILES = Object.freeze(new Set([
  'scripts/run-tests.mjs',
  'scripts/test-inventory.mjs',
  'scripts/release.mjs',
  'scripts/start.mjs',
  'src/verify-budget.mjs',
  'src/dag-publish.mjs',
  'src/dag-runtime.mjs',
  'src/dag-controller.mjs',
  'src/dag-tier.mjs',
  'test/release-runtime-smoke.test.mjs',
  'test/notebooklm-release.test.mjs',
  'src/server.mjs',
  'src/service-restart.mjs',
  'package.json',
  'package-lock.json',
]));
const V3_PREFIXES = Object.freeze(['.github/', 'docs/install/', 'src/plugins/notebooklm/']);

// V2 扩展敏感控制面清单：在 dag-tier 5 项基础上补全控制面/凭据/权限/安全边界文件。
export const EXTENDED_SENSITIVE_CONTROL_FILES = Object.freeze(new Set([
  ...SENSITIVE_CONTROL_FILES,
  'src/session-codex-home.mjs',
  'src/session-full-access.mjs',
  'src/dag-run.mjs',
  'src/design-verify.mjs',
  'src/design-baseline.mjs',
  'src/dag-mirror.mjs',
  'src/config.mjs',
  'src/mobile-write.mjs',
]));

// V0 文档契约守卫注册表：读取 docs/ 或根 .md 的真实契约单测（穷举仓内 new URL('../…md') 直读真实文档的守卫）。
// 注册表缺失/为空或改动未映射文档路径时 fail-closed 回落 V1（test:base），绝不静默放过。
export const DOC_GUARD_REGISTRY = Object.freeze({
  'docs/scheduling-contract.md': Object.freeze(['test/scheduling-contract.test.mjs']),
  'AGENTS.md': Object.freeze(['test/scheduling-contract.test.mjs']),
  'docs/2026-11-29-app-system-push-device-acceptance.md': Object.freeze(['test/doctor.test.mjs']),
});

// V2 UI 确定性映射：public/** → package.json test:browser 套件（含盘点确认的额外 spec）中文件名亲和且有实证的条目；
// 未映射 UI 路径保守运行全量 `npm run test:browser`。
export const UI_BROWSER_SUITE_MAP = Object.freeze({
  'public/harmony-dag.mjs': Object.freeze(['test/browser-harmony-dag.spec.mjs']),
  'public/harmony-dag.css': Object.freeze(['test/browser-harmony-dag.spec.mjs']),
  'public/harmony-session.mjs': Object.freeze(['test/browser-harmony-session.spec.mjs', 'test/browser-plugin-marketplace-mobile.spec.mjs']),
  'public/harmony-session.css': Object.freeze(['test/browser-harmony-session.spec.mjs']),
  'public/harmony-topbar.mjs': Object.freeze(['test/browser-harmony-topbar.spec.mjs']),
  'public/harmony-topbar.css': Object.freeze(['test/browser-harmony-topbar.spec.mjs']),
  'public/dag-app.mjs': Object.freeze(['test/browser-dag.spec.mjs']),
  'public/dag-views.mjs': Object.freeze(['test/browser-dag.spec.mjs']),
  'public/dag-model.mjs': Object.freeze(['test/browser-dag.spec.mjs']),
  'public/dag-authorize.mjs': Object.freeze(['test/browser-dag.spec.mjs']),
  'public/dag.css': Object.freeze(['test/browser-dag.spec.mjs']),
  'public/archive-view.mjs': Object.freeze(['test/browser-archive.spec.mjs']),
  'public/archive.css': Object.freeze(['test/browser-archive.spec.mjs']),
  'public/mission-drawer.mjs': Object.freeze(['test/browser-mission-drawer.spec.mjs']),
  'public/session-plugins.mjs': Object.freeze(['test/browser-session-plugins.spec.mjs', 'test/browser-plugin-marketplace-web.spec.mjs', 'test/browser-plugin-marketplace-mobile.spec.mjs']),
  'public/admin-platform-models.mjs': Object.freeze(['test/browser-admin.spec.mjs']),
  'public/service-restart.mjs': Object.freeze(['test/browser-restart.spec.mjs']),
  'public/progress-view.mjs': Object.freeze(['test/browser-harmony-pura.spec.mjs']),
  'public/index.html': Object.freeze(['test/browser.spec.mjs']),
  'public/app.mjs': Object.freeze(['test/browser.spec.mjs']),
  'public/styles.css': Object.freeze(['test/browser.spec.mjs']),
});

const normalizePath = file => String(file ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
const isDocFile = file => /\.mdx?$/i.test(file);
const isUiFile = file => file.startsWith('public/');
const isV3File = file => V3_EXACT_FILES.has(file) || V3_PREFIXES.some(prefix => file.startsWith(prefix));
const isV2SensitiveFile = file => EXTENDED_SENSITIVE_CONTROL_FILES.has(file) || isSensitiveFile(file);

function toFileList(files) {
  if (!Array.isArray(files)) return [];
  return files.map(normalizePath).filter(Boolean);
}

// V1 基础命令：目标分支 package.json 缺 test:base 脚本时自动回落 npm test（向后兼容不变量）。
function baseTestCommand(packageJson, repoRoot) {
  let pkg = packageJson;
  if (!pkg || typeof pkg !== 'object') {
    try {
      pkg = JSON.parse(readFileSync(join(String(repoRoot || process.cwd()), 'package.json'), 'utf8'));
    } catch {
      pkg = null; // 无法读取时按现代仓处理（test:base 存在）
    }
  }
  const scripts = pkg && typeof pkg === 'object' ? pkg.scripts : null;
  const hasTestBase = Boolean(scripts && typeof scripts['test:base'] === 'string' && scripts['test:base'].trim());
  return hasTestBase ? 'npm run test:base' : 'npm test';
}

function resolveBrowserSuites(uiFiles) {
  const suites = [];
  let fullBrowser = false;
  for (const file of uiFiles) {
    const mapped = UI_BROWSER_SUITE_MAP[file];
    if (!mapped || mapped.length === 0) {
      fullBrowser = true;
      break;
    }
    suites.push(...mapped);
  }
  return { suites: [...new Set(suites)].sort(), fullBrowser };
}

// 按 union(declaredFiles, actualChangedFiles) 最高风险定档；返回可执行命令与结构化定档依据。
export function resolveVerifyBudget({
  declaredFiles = [],
  actualChangedFiles = [],
  packageJson = null,
  repoRoot = null,
  docGuardRegistry = DOC_GUARD_REGISTRY,
} = {}) {
  const changedFiles = [...new Set([...toFileList(declaredFiles), ...toFileList(actualChangedFiles)])].sort();
  const baseCommand = baseTestCommand(packageJson, repoRoot);
  const legacyFallback = baseCommand === 'npm test' && packageJson !== null;

  // V3：门禁/测试执行器/打包发布/服务入口/依赖锁文件任一路径 → 全量 `npm test`（同提交含 UI 必要时加浏览器）。
  const v3Hit = changedFiles.find(isV3File);
  if (v3Hit) {
    const browserNeeded = changedFiles.some(isUiFile);
    return {
      verifyTier: 'V3',
      command: browserNeeded ? 'npm test && npm run test:browser' : 'npm test',
      changedFiles,
      reasons: [`v3-gate-file:${v3Hit}`],
      browserSuites: browserNeeded ? ['npm run test:browser'] : [],
      failClosed: false,
    };
  }

  // V2：扩展敏感控制面 / UI 专项档（test:base + 对应确定性浏览器套件）。
  const sensitiveHit = changedFiles.find(isV2SensitiveFile);
  const uiFiles = changedFiles.filter(isUiFile);
  if (sensitiveHit || uiFiles.length > 0) {
    const { suites, fullBrowser } = resolveBrowserSuites(uiFiles);
    const parts = [baseCommand];
    if (fullBrowser) parts.push('npm run test:browser');
    else parts.push(...suites.map(suite => `node ${suite}`));
    const reasons = [];
    if (sensitiveHit) reasons.push(`v2-sensitive-file:${sensitiveHit}`);
    for (const file of uiFiles) reasons.push(`v2-ui-file:${file}`);
    if (fullBrowser) reasons.push('v2-ui-unmapped:full-browser');
    return {
      verifyTier: 'V2',
      command: parts.join(' && '),
      changedFiles,
      reasons,
      browserSuites: fullBrowser ? ['npm run test:browser'] : suites,
      failClosed: false,
    };
  }

  // V0：纯文档档仅当全部改动为 .md 且逐一命中文档契约守卫注册表；否则 fail-closed 回落 V1。
  if (changedFiles.length > 0 && changedFiles.every(isDocFile)) {
    const registry = docGuardRegistry && typeof docGuardRegistry === 'object' && Object.keys(docGuardRegistry).length > 0
      ? docGuardRegistry
      : null;
    const unmapped = registry
      ? changedFiles.filter(file => !Array.isArray(registry[file]) || registry[file].length === 0)
      : changedFiles;
    if (unmapped.length === 0) {
      const guardTests = [...new Set(changedFiles.flatMap(file => [...registry[file]]))].sort();
      return {
        verifyTier: 'V0',
        command: `node --test ${guardTests.join(' ')}`,
        changedFiles,
        reasons: changedFiles.map(file => `v0-doc-guard:${file}`),
        guardTests,
        failClosed: false,
      };
    }
    return {
      verifyTier: 'V1',
      command: baseCommand,
      changedFiles,
      reasons: registry
        ? unmapped.map(file => `v0-fail-closed:unmapped-doc:${file}`)
        : ['v0-fail-closed:registry-missing'],
      failClosed: true,
    };
  }

  // V1：普通非敏感任务档。
  const reasons = [];
  if (legacyFallback) reasons.push('v1-legacy-branch:npm-test-fallback');
  return { verifyTier: 'V1', command: baseCommand, changedFiles, reasons, failClosed: false };
}

// 环境契约摘要：覆盖 Node 版本、依赖锁文件、测试执行器与 package.json 脚本契约（Spec §2.3 三元组之一）。
export function computeEnvContractDigest({ repoRoot = process.cwd(), nodeVersion = process.version } = {}) {
  const root = String(repoRoot || process.cwd());
  const readOrMissing = relative => {
    try {
      return readFileSync(join(root, relative), 'utf8');
    } catch {
      return `missing:${relative}`;
    }
  };
  const inputs = [
    `node=${nodeVersion}`,
    `package.json=${readOrMissing('package.json')}`,
    `package-lock.json=${readOrMissing('package-lock.json')}`,
    `scripts/run-tests.mjs=${readOrMissing('scripts/run-tests.mjs')}`,
  ];
  return createHash('sha256').update(inputs.join('\n')).digest('hex').slice(0, 32);
}

// 精确缓存键：固定三元组 (commit, verifyTier, envContractDigest) 全等才命中，移除一切跨档包含逻辑。
export function computeVerifyCacheKey({ commit, verifyTier, envContractDigest }) {
  const canonical = [String(commit ?? ''), String(verifyTier ?? ''), String(envContractDigest ?? '')].join('|');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 40);
}

export const verifyCacheFileName = key => `verify-${String(key)}.json`;

export function verifyCacheEntryMatches(entry, { commit, verifyTier, envContractDigest } = {}) {
  if (!entry || typeof entry !== 'object') return false;
  return entry.commit === String(commit ?? '')
    && entry.verifyTier === String(verifyTier ?? '')
    && entry.envContractDigest === String(envContractDigest ?? '');
}

// 运行前清理旧缓存：rmSync 精确删除目标三元组缓存文件（幂等，不动其它键）。
export function clearVerifyCache(cacheDir, key) {
  const file = join(String(cacheDir), verifyCacheFileName(key));
  const existed = existsSync(file);
  rmSync(file, { force: true });
  return existed;
}

// 只读已验证审阅摘要：验证通过后注入审阅提示词，字段固定六项，changedFiles 排序稳定，供 JSON 解析。
export function formatVerifiedSummary({ commit, verifyTier, command, changedFiles, envContractDigest, verifiedAt }) {
  return JSON.stringify({
    commit: String(commit ?? ''),
    verifyTier: String(verifyTier ?? ''),
    command: String(command ?? ''),
    changedFiles: [...new Set(toFileList(changedFiles))].sort(),
    envContractDigest: String(envContractDigest ?? ''),
    verifiedAt: String(verifiedAt ?? ''),
  });
}

// 控制器侧可选非阻塞验证耗时遥测：0600 追加写，任何写盘失败仅返回 false 不抛出、不阻塞主链路。
export function recordVerifyTelemetry({ telemetryPath, entry } = {}) {
  const target = String(telemetryPath ?? '').trim();
  if (!target) return false;
  try {
    mkdirSync(dirname(target), { recursive: true });
    appendFileSync(target, `${JSON.stringify(entry ?? {})}\n`);
    chmodSync(target, 0o600);
    return true;
  } catch {
    return false; // 非阻塞：诊断静默，绝不中断验证/调度链路
  }
}

// 测试子进程环境净化：绝不暴露 AGENT_AUTOLOOP_HOME 等任何 AGENT_AUTOLOOP_* 隔离键（保留代理等其余变量）。
export function sanitizeVerifyChildEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !String(key).toUpperCase().startsWith('AGENT_AUTOLOOP_')),
  );
}