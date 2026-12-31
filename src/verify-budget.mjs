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
  // card-quality 经 read() 助手（readFileSync(new URL(rel, import.meta.url))）直读真实契约文档做口径断言，是真实文档守卫。
  'docs/scheduling-contract.md': Object.freeze(['test/scheduling-contract.test.mjs', 'test/ponytail-injection.test.mjs', 'test/card-quality.test.mjs']),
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

// 读取 package.json：显式传入优先，否则尝试从 repoRoot 读取，最后才回落到 cwd
function readRepoPackageJson(packageJson, repoRoot) {
  // 1. 若显式传入非空对象，直接使用
  if (packageJson && typeof packageJson === 'object' && Object.keys(packageJson).length > 0) {
    return packageJson;
  }
  // 2. 若提供了 repoRoot，尝试读取其下的 package.json
  const root = String(repoRoot || process.cwd());
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    // 3. 读取失败，检查是否显式传入了 packageJson（即使为 null）
    if (packageJson === null) {
      return null; // 明确的 null 信号，非 Node 项目
    }
    // 未提供 repoRoot 或读取失败，尝试 cwd
    try {
      return JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
    } catch {
      return null;
    }
  }
}

// V1 基础命令：目标分支 package.json 缺 test:base 脚本时自动回落 npm test（向后兼容不变量）。
function baseTestCommand(packageJson, repoRoot) {
  const pkg = readRepoPackageJson(packageJson, repoRoot);
  const scripts = pkg && typeof pkg === 'object' ? pkg.scripts : null;
  const hasTestBase = Boolean(scripts && typeof scripts['test:base'] === 'string' && scripts['test:base'].trim());
  return hasTestBase ? 'npm run test:base' : 'npm test';
}

// 检查 package.json 中是否存在指定脚本
function hasScript(pkg, scriptName) {
  if (!pkg || typeof pkg !== 'object') return false;
  const scripts = pkg.scripts;
  if (!scripts || typeof scripts !== 'object') return false;
  return Boolean(scripts[scriptName] && typeof scripts[scriptName] === 'string' && scripts[scriptName].trim());
}

function resolveBrowserSuites(uiFiles, repoRoot = null, packageJson = null) {
  const root = String(repoRoot || process.cwd());
  const suites = [];
  let fullBrowser = false;
  for (const file of uiFiles) {
    const mapped = UI_BROWSER_SUITE_MAP[file];
    if (!mapped || mapped.length === 0) {
      fullBrowser = true;
      break;
    }
    // 检查映射的测试文件在目标仓是否存在，不存在则回落全量浏览器测试
    const allExist = mapped.every(suite => existsSync(join(root, suite)));
    if (!allExist) {
      // 若映射文件不存在，检查是否有 test:browser 脚本
      if (hasScript(packageJson, 'test:browser')) {
        fullBrowser = true;
      } else {
        // 既无测试文件也无 test:browser 脚本，只运行基础测试
        fullBrowser = false;
      }
      break;
    }
    suites.push(...mapped);
  }
  // 如果没有 fullBrowser 且有映射的测试文件，返回排序后的套件
  if (!fullBrowser && suites.length > 0) {
    return { suites: [...new Set(suites)].sort(), fullBrowser };
  }
  // fullBrowser：未映射 UI 路径，或映射套件在目标仓缺失但存在 test:browser 脚本 → 保守全量浏览器测试
  if (fullBrowser) {
    return { suites: [], fullBrowser: true };
  }
  // 既无 fullBrowser 也无可用测试文件时，需要检查 test:browser 脚本
  return { suites: [], fullBrowser: false, noAvailableTests: true };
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
  const root = String(repoRoot || process.cwd());

  // 读取 package.json：显式传入优先，否则从 repoRoot 或 cwd 读取
  const pkg = readRepoPackageJson(packageJson, repoRoot);

  // 非 Node 项目检测：保留完整风险定档（V0-V3），仅将命令置空并标 projectKind: 'nonNode'，让 dag-runtime 保留原项目类型探测。
  const isNonNode = pkg === null;
  const finalize = (result) => (isNonNode
    ? {
        ...result,
        command: '',
        projectKind: 'nonNode',
        reasons: [...(result.reasons || []), 'non-node-project:fallback'],
      }
    : result);

  const baseCommand = hasScript(pkg, 'test:base') ? 'npm run test:base' : 'npm test';
  const legacyFallback = baseCommand === 'npm test' && packageJson !== null;

  // V3：门禁/测试执行器/打包发布/服务入口/依赖锁文件任一路径 → 全量 `npm test`（同提交含 UI 必要时加浏览器）。
  const v3Hit = changedFiles.find(isV3File);
  if (v3Hit) {
    const browserNeeded = changedFiles.some(isUiFile);
    // 仅当存在 test:browser 脚本时才拼接浏览器测试
    const hasBrowserScript = hasScript(pkg, 'test:browser');
    return finalize({
      verifyTier: 'V3',
      command: (browserNeeded && hasBrowserScript) ? 'npm test && npm run test:browser' : 'npm test',
      changedFiles,
      reasons: [`v3-gate-file:${v3Hit}`],
      browserSuites: (browserNeeded && hasBrowserScript) ? ['npm run test:browser'] : [],
      failClosed: false,
    });
  }

  // V2：扩展敏感控制面 / UI 专项档（test:base + 对应确定性浏览器套件）。
  const sensitiveHit = changedFiles.find(isV2SensitiveFile);
  const uiFiles = changedFiles.filter(isUiFile);
  if (sensitiveHit || uiFiles.length > 0) {
    const { suites, fullBrowser } = resolveBrowserSuites(uiFiles, root, pkg);
    const parts = [baseCommand];
    const reasons = [];
    if (sensitiveHit) reasons.push(`v2-sensitive-file:${sensitiveHit}`);
    for (const file of uiFiles) reasons.push(`v2-ui-file:${file}`);

    // 如果有 UI 文件或无可用测试文件，需要检查浏览器测试
    const hasBrowserScript = hasScript(pkg, 'test:browser');
    if (fullBrowser && hasBrowserScript) {
      parts.push('npm run test:browser');
      reasons.push('v2-ui-unmapped:full-browser');
    } else if (suites.length > 0) {
      // 有映射的测试文件且存在
      parts.push(...suites.map(suite => `node ${suite}`));
    }
    // 若既无 fullBrowser 也无可用测试文件且无 test:browser 脚本，则只运行基础测试

    return finalize({
      verifyTier: 'V2',
      command: parts.join(' && '),
      changedFiles,
      reasons,
      browserSuites: (fullBrowser && hasBrowserScript) ? ['npm run test:browser'] : (suites.length > 0 ? suites : []),
      failClosed: false,
    });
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
      // 检查所有守卫测试文件在 effectiveRoot 下是否都存在
      const allGuardsExist = guardTests.every(guard => existsSync(join(root, guard)));
      if (allGuardsExist) {
        return finalize({
          verifyTier: 'V0',
          command: `node --test ${guardTests.join(' ')}`,
          changedFiles,
          reasons: changedFiles.map(file => `v0-doc-guard:${file}`),
          guardTests,
          failClosed: false,
        });
      }
      // 守卫测试文件不存在，fail-closed 回落到 baseCommand
      return finalize({
        verifyTier: 'V1',
        command: baseCommand,
        changedFiles,
        reasons: changedFiles.map(file => `v0-guard-missing:${file}`),
        failClosed: true,
      });
    }
    return finalize({
      verifyTier: 'V1',
      command: baseCommand,
      changedFiles,
      reasons: registry
        ? unmapped.map(file => `v0-fail-closed:unmapped-doc:${file}`)
        : ['v0-fail-closed:registry-missing'],
      failClosed: true,
    });
  }

  // V1：普通非敏感任务档。
  const reasons = [];
  if (legacyFallback) reasons.push('v1-legacy-branch:npm-test-fallback');
  return finalize({ verifyTier: 'V1', command: baseCommand, changedFiles, reasons, failClosed: false });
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

// 测试子进程环境净化：严格最小白名单，仅透传 PATH/HOME/TMPDIR/NODE_OPTIONS 四项（且仅当存在且有值）。
export function sanitizeVerifyChildEnv(env = process.env) {
  const ALLOWED_KEYS = ['PATH', 'HOME', 'TMPDIR', 'NODE_OPTIONS'];
  const result = {};
  for (const key of ALLOWED_KEYS) {
    const value = env[key];
    if (typeof value === 'string' && value.length > 0) {
      result[key] = value;
    }
  }
  return result;
}