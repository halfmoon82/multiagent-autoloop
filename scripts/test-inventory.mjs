#!/usr/bin/env node
// 只读 6 维度测试资产盘点与打包烟测冷/共享缓存对照脚本（Spec §2.1）。
// 纯只读：不修改仓内任何测试、源码或真实运行配置；仅向 stdout 输出 JSON 或 Markdown 报告。
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, normalize, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { RELEASE_TEST_FILES, testEnv } from './run-tests.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const defaultRoot = join(here, '..');

export const DIMENSIONS = Object.freeze([
  'defectCapture',
  'singleRunDuration',
  'flakinessFailureRate',
  'overlap',
  'maintenanceCost',
  'riskCoverage',
]);

const SECURITY_PERMISSION_RE = /(session-permission|session-codex-home|session-full-access|protected-push|device-auth|mobile-write|config\.mjs|credential|permission|auth|token|secret)/i;
const GIT_MIRROR_RE = /(git-safe|dag-mirror|dag-publish|dag-worker-workspace|worktree)/i;
const DESIGN_GATE_RE = /(design-baseline|design-verify|design-publish|design-dispatch|design-gate)/i;
const RELEASE_PACKAGING_RE = /(scripts\/release\.mjs|release-runtime-smoke|notebooklm-release|dmg-build|mobile-apk-build|build-apk)/i;
const SERVICE_OPS_RE = /(service-restart|review-claim|hub-guardian|cloudflared-watchdog|dag-controller|dag-runtime|dag-stall|chain-closeout)/i;
const UI_SURFACE_RE = /(@playwright\/test|public\/|mobile\/|harmony\/|browser-|\.browser\.test\.mjs|\.spec\.mjs)/i;

function toPosix(relPath) {
  return String(relPath).replace(/\\/g, '/');
}

// 剥离单行/块注释（保留换行），防止注释中提及的其他测试或文件路径污染静态依赖图。
function stripComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') { out += ' '; i++; }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (source[i] === '\n' && quote !== '`') break;
        out += source[i];
        i++;
      }
      if (source[i] === quote) { out += quote; i++; }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function readFixLedgerReferences(root) {
  const map = new Map();
  const ledgerPath = join(root, 'docs', 'fix-ledger.jsonl');
  if (!existsSync(ledgerPath)) return map;
  const lines = readFileSync(ledgerPath, 'utf8').split('\n');
  const testPathRe = /test\/[A-Za-z0-9_.-]+\.(?:test|spec)\.mjs/g;
  const addRef = (testPath, id) => {
    if (!id) return;
    if (!map.has(testPath)) map.set(testPath, new Set());
    map.get(testPath).add(id);
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try { entry = JSON.parse(trimmed); } catch { continue; }
    const id = typeof entry?.id === 'string' ? entry.id : null;
    if (!id) continue;
    const candidates = [];
    if (typeof entry.regressionTest === 'string') candidates.push(entry.regressionTest);
    else if (Array.isArray(entry.regressionTest)) candidates.push(...entry.regressionTest);
    if (Array.isArray(entry.files)) candidates.push(...entry.files);
    for (const raw of candidates) {
      if (typeof raw !== 'string') continue;
      for (const match of raw.matchAll(testPathRe)) addRef(match[0], id);
    }
  }
  return map;
}

function readHistoryTelemetry(historyPath) {
  const map = new Map();
  if (!historyPath || !existsSync(historyPath)) return map;
  for (const line of readFileSync(historyPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try { row = JSON.parse(trimmed); } catch { continue; }
    const file = typeof row?.file === 'string' ? toPosix(row.file) : null;
    if (!file) continue;
    if (!map.has(file)) map.set(file, { runs: 0, failures: 0, durations: [] });
    const stat = map.get(file);
    stat.runs += 1;
    const failed = row.passed === false || row.ok === false || row.status === 'fail' || (typeof row.exitCode === 'number' && row.exitCode !== 0);
    if (failed) stat.failures += 1;
    if (typeof row.durationMs === 'number' && Number.isFinite(row.durationMs) && row.durationMs >= 0) {
      stat.durations.push(row.durationMs);
    }
  }
  return map;
}

function parsePackageBrowserSpecs(root) {
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return [];
  let pkg;
  try { pkg = JSON.parse(readFileSync(pkgPath, 'utf8')); } catch { return []; }
  const script = String(pkg?.scripts?.['test:browser'] || '');
  const ordered = [];
  const seen = new Set();
  for (const match of script.matchAll(/\btest\/[A-Za-z0-9_.-]+\.spec\.mjs\b/g)) {
    const spec = match[0];
    if (!seen.has(spec)) {
      seen.add(spec);
      ordered.push(spec);
    }
  }
  return ordered;
}

function extractRelativeImports(code, fileRelPath) {
  const imports = new Set();
  const baseDir = dirname(fileRelPath);
  // 静态 import/export ... from：说明符允许跨行（{ ... } 与 from 子句可含换行）；
  // 中段字符类排除引号/分号/括号/等号/点，避免跨语句误匹配。
  const staticRe = /\b(?:import|export)\s+(?:(?:[\w$*{},\s]+?)\s+from\s+)?['"]([^'"\n]+)['"]/g;
  // 动态 import('...') 与 require('...')
  const dynamicRe = /\b(?:import|require)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    for (const match of code.matchAll(re)) {
      const spec = match[1];
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const resolved = toPosix(normalize(join(baseDir, spec)));
        imports.add(resolved);
      }
    }
  }
  return [...imports].sort();
}

function extractDocReferences(code) {
  const refs = new Set();
  // 字面量：'docs/...'、'../docs/...'、'./AGENTS.md'、new URL('../docs/...', import.meta.url)
  // 及模板串（含 ${} 插值）等，统一去除前导 ./ 与 ../ 归一化为 repo-relative 路径。
  const docLiteralRe = /['"`]((?:\.{1,2}\/)*(?:docs\/[A-Za-z0-9_./${}-]+|(?:README|AGENTS|CHANGELOG|CLAUDE)\.md))['"`]/g;
  for (const match of code.matchAll(docLiteralRe)) {
    refs.add(match[1].replace(/^(?:\.\.\/|\.\/)+/, ''));
  }
  // 识别 join(root, 'docs', ...) 或 'docs/' 拼接模式
  if (/\b(?:join|resolve)\s*\([^)\n]*['"]docs['"]/.test(code) || /['"]docs\/['"]/.test(code)) {
    if (refs.size === 0) refs.add('docs/*');
  }
  return [...refs].sort();
}

function classifyCost({ relPath, code, isRelease, usesPlaywright, spawnsSubprocess }) {
  if (isRelease || (/\bnpm\b/.test(code) && /['"]ci['"]/.test(code) && /buildRelease/.test(code))) {
    return 'heavy-packaging';
  }
  if (usesPlaywright || relPath.endsWith('.spec.mjs') || relPath.endsWith('.browser.test.mjs')) {
    return 'browser-playwright';
  }
  if (spawnsSubprocess) return 'process-spawn';
  return 'fast-unit';
}

function classifyMaintenance({ lineCount, fixtureComplexity }) {
  const score = (lineCount >= 400 ? 2 : lineCount >= 180 ? 1 : 0)
    + (fixtureComplexity.usesPlaywright ? 2 : 0)
    + (fixtureComplexity.spawnsSubprocess ? 1 : 0)
    + (fixtureComplexity.createsTempGit ? 1 : 0)
    + (fixtureComplexity.writesRepoCwd ? 1 : 0);
  if (score >= 4) return 'high';
  if (score >= 2) return 'medium';
  return 'low';
}

function classifyRiskDomains({ relPath, importedModules, docReferences, usesPlaywright, isRelease }) {
  const haystack = [relPath, ...importedModules].join('\n');
  const domains = [];
  if (SECURITY_PERMISSION_RE.test(haystack)) domains.push('security-permission');
  if (GIT_MIRROR_RE.test(haystack)) domains.push('git-mirror-isolation');
  if (DESIGN_GATE_RE.test(haystack)) domains.push('design-gate');
  if (isRelease || RELEASE_PACKAGING_RE.test(haystack)) domains.push('release-packaging');
  if (SERVICE_OPS_RE.test(haystack)) domains.push('service-ops');
  if (docReferences.length > 0) domains.push('docs-contract');
  if (usesPlaywright || UI_SURFACE_RE.test(haystack)) domains.push('ui-surface');
  if (domains.length === 0) domains.push('core-runtime');

  const criticality = domains.some((d) =>
    d === 'security-permission' || d === 'git-mirror-isolation' || d === 'design-gate' || d === 'release-packaging' || d === 'service-ops',
  )
    ? 'critical'
    : domains.some((d) => d === 'docs-contract' || d === 'ui-surface')
      ? 'elevated'
      : 'standard';

  return { domains, criticality };
}

function analyzeFile({ root, relPath, profile, kind, ledgerMap, historyMap }) {
  const absPath = join(root, relPath);
  const raw = readFileSync(absPath, 'utf8');
  const code = stripComments(raw);
  const lines = raw.split('\n');
  const byteSize = statSync(absPath).size;

  const importedModules = extractRelativeImports(code, relPath);
  const docReferences = extractDocReferences(code);
  const usesPlaywright = /(?:from\s+|import\s*\(\s*)['"]@?playwright(?:\/test)?['"]/.test(code);
  const spawnsSubprocess = /\b(?:spawn|spawnSync|execFile|execFileSync|execSync|fork)\s*\(/.test(code);
  const createsTempGit = /\bgit\b/.test(code) && /\b(?:init|commit|clone|worktree)\b/.test(code);
  const writesRepoCwd = /mkdtempSync\s*\(\s*(?:path\.)?(?:join|resolve)\s*\(\s*(?:root|process\.cwd\(\)|['"]\.['"])/.test(code);
  const mocksHttpHub = /\b(?:fakeHub|createServer)\s*\(/.test(code);
  const isRelease = profile === 'release';

  const testCaseMatches = [...code.matchAll(/\b(?:test|it|t\.test)\s*\(/g)];
  const regressionMatches = [...raw.matchAll(/(?:#\d+|回归|regression|卡\s*\d+)/gi)];
  const ledgerReferences = [...(ledgerMap.get(relPath) || [])].sort();

  const timeoutMatches = [...code.matchAll(/timeout\s*:\s*(\d+)/g)].map((m) => Number(m[1])).filter(Number.isFinite);
  const timeoutMs = timeoutMatches.length ? Math.max(...timeoutMatches) : null;

  const riskSignals = [];
  if (/\bnpm\b/.test(code) && /['"]ci['"]/.test(code)) riskSignals.push('real-network-npm-ci');
  if (usesPlaywright) riskSignals.push('browser-chromium');
  if (/\bsetTimeout\s*\(/.test(code)) riskSignals.push('timers-setTimeout');
  if (/\bwaitForTimeout\s*\(/.test(code)) riskSignals.push('fixed-timeout-wait');
  if (writesRepoCwd) riskSignals.push('cwd-temp-dir');

  const hist = historyMap.get(relPath) || null;
  const measuredMs = hist && hist.durations.length
    ? Math.round(hist.durations.reduce((sum, n) => sum + n, 0) / hist.durations.length)
    : null;
  const observedRuns = hist ? hist.runs : null;
  const observedFailures = hist ? hist.failures : null;
  const failureRate = hist && hist.runs > 0 ? Number((hist.failures / hist.runs).toFixed(4)) : null;

  const fixtureComplexity = {
    spawnsSubprocess,
    usesPlaywright,
    createsTempGit,
    writesRepoCwd,
    mocksHttpHub,
  };
  const { domains, criticality } = classifyRiskDomains({ relPath, importedModules, docReferences, usesPlaywright, isRelease });

  return {
    path: relPath,
    kind,
    profile,
    importedModules,
    dimensions: {
      defectCapture: {
        ledgerReferences,
        ledgerReferenceCount: ledgerReferences.length,
        regressionMarkerCount: regressionMatches.length,
        testCaseCount: testCaseMatches.length,
      },
      singleRunDuration: {
        measuredMs,
        costClass: classifyCost({ relPath, code, isRelease, usesPlaywright, spawnsSubprocess }),
        timeoutMs,
      },
      flakinessFailureRate: {
        observedRuns,
        observedFailures,
        failureRate,
        riskSignals,
      },
      overlap: {
        importedSourceModules: importedModules.filter((m) => /^(?:src|scripts|public|mobile|desktop|vpn-service)\//.test(m)),
        sharedWithFiles: [],
        overlapCount: 0,
        overlapBucket: 'unique',
      },
      maintenanceCost: {
        lineCount: lines.length,
        byteSize,
        fixtureComplexity,
        level: classifyMaintenance({ lineCount: lines.length, fixtureComplexity }),
      },
      riskCoverage: {
        domains,
        criticality,
        readsDocs: docReferences.length > 0,
        docReferences,
      },
    },
  };
}

function populateOverlap(entries) {
  const MAX_SHARED_SAMPLE = 10;
  const moduleToTests = new Map();
  for (const entry of entries) {
    for (const mod of entry.dimensions.overlap.importedSourceModules) {
      if (!moduleToTests.has(mod)) moduleToTests.set(mod, new Set());
      moduleToTests.get(mod).add(entry.path);
    }
  }
  for (const entry of entries) {
    const peers = new Set();
    for (const mod of entry.dimensions.overlap.importedSourceModules) {
      for (const peer of moduleToTests.get(mod) || []) {
        if (peer !== entry.path) peers.add(peer);
      }
    }
    const sortedPeers = [...peers].sort();
    entry.dimensions.overlap.sharedWithFiles = sortedPeers.slice(0, MAX_SHARED_SAMPLE);
    entry.dimensions.overlap.sharedWithTruncated = sortedPeers.length > MAX_SHARED_SAMPLE;
    entry.dimensions.overlap.overlapCount = sortedPeers.length;
    entry.dimensions.overlap.overlapBucket = sortedPeers.length === 0
      ? 'unique'
      : sortedPeers.length <= 2
        ? 'low'
        : sortedPeers.length <= 6
          ? 'medium'
          : 'high';
  }
}

export function collectTestInventory({ root = defaultRoot, historyPath = null } = {}) {
  const resolvedRoot = resolve(root);
  const releaseSet = new Set(RELEASE_TEST_FILES);
  const ledgerMap = readFixLedgerReferences(resolvedRoot);
  const historyMap = readHistoryTelemetry(historyPath);

  const unitFiles = globSync('test/*.test.mjs', { cwd: resolvedRoot }).map(toPosix).sort();
  const browserSpecFiles = globSync('test/*.spec.mjs', { cwd: resolvedRoot }).map(toPosix).sort();
  const subprojectFiles = [
    ...globSync('desktop/test/*.test.mjs', { cwd: resolvedRoot }),
    ...globSync('vpn-service/test/*.test.mjs', { cwd: resolvedRoot }),
  ].map(toPosix).sort();

  const unitTests = unitFiles.map((relPath) => analyzeFile({
    root: resolvedRoot,
    relPath,
    profile: releaseSet.has(relPath) ? 'release' : 'base',
    kind: relPath.endsWith('.browser.test.mjs') ? 'browser-unit' : 'unit',
    ledgerMap,
    historyMap,
  }));

  const wiredDirectList = parsePackageBrowserSpecs(resolvedRoot);
  const wiredDirectSet = new Set(wiredDirectList);
  const specSet = new Set(browserSpecFiles);

  const rawBrowserSpecs = browserSpecFiles.map((relPath) => analyzeFile({
    root: resolvedRoot,
    relPath,
    profile: 'browser',
    kind: 'browser-spec',
    ledgerMap,
    historyMap,
  }));

  // 基于去注释后的真实 import 边，从 package.json test:browser 直接入口做 BFS 判定间接归属。
  const specImports = new Map();
  const importedBy = new Map(browserSpecFiles.map((p) => [p, new Set()]));
  for (const spec of rawBrowserSpecs) {
    const targets = spec.importedModules.filter((m) => specSet.has(m) && m !== spec.path);
    specImports.set(spec.path, targets);
    for (const target of targets) importedBy.get(target)?.add(spec.path);
  }
  const reachableFromDirect = new Set(wiredDirectList.filter((p) => specSet.has(p)));
  const queue = [...reachableFromDirect];
  while (queue.length) {
    const current = queue.shift();
    for (const target of specImports.get(current) || []) {
      if (!reachableFromDirect.has(target)) {
        reachableFromDirect.add(target);
        queue.push(target);
      }
    }
  }

  const browserSpecs = rawBrowserSpecs.map((spec) => {
    const inPackageTestBrowser = wiredDirectSet.has(spec.path);
    const importers = [...(importedBy.get(spec.path) || [])].sort();
    const ownership = inPackageTestBrowser
      ? 'wired-direct'
      : reachableFromDirect.has(spec.path)
        ? 'wired-via-import'
        : 'unwired-standalone';
    return {
      ...spec,
      inPackageTestBrowser,
      ownership,
      importedBy: importers,
    };
  });

  populateOverlap([...unitTests, ...browserSpecs]);

  const countBy = (items, fn) => {
    const out = {};
    for (const item of items) {
      const key = fn(item);
      out[key] = (out[key] || 0) + 1;
    }
    return out;
  };

  const allEntries = [...unitTests, ...browserSpecs];
  const summary = {
    unitTotal: unitTests.length,
    baseUnitTotal: unitTests.filter((t) => t.profile === 'base').length,
    releaseUnitTotal: unitTests.filter((t) => t.profile === 'release').length,
    browserUnitTotal: unitTests.filter((t) => t.kind === 'browser-unit').length,
    browserSpecTotal: browserSpecs.length,
    browserOwnership: {
      wiredDirect: browserSpecs.filter((s) => s.ownership === 'wired-direct').length,
      wiredViaImport: browserSpecs.filter((s) => s.ownership === 'wired-via-import').length,
      unwiredStandalone: browserSpecs.filter((s) => s.ownership === 'unwired-standalone').length,
    },
    subprojectTestTotal: subprojectFiles.length,
    docsReadingTestsTotal: allEntries.filter((t) => t.dimensions.riskCoverage.readsDocs).length,
    ledgerReferencedTestsTotal: allEntries.filter((t) => t.dimensions.defectCapture.ledgerReferenceCount > 0).length,
    costClassBreakdown: countBy(allEntries, (t) => t.dimensions.singleRunDuration.costClass),
    maintenanceBreakdown: countBy(allEntries, (t) => t.dimensions.maintenanceCost.level),
    criticalityBreakdown: countBy(allEntries, (t) => t.dimensions.riskCoverage.criticality),
    telemetryAttached: Boolean(historyPath && existsSync(historyPath)),
  };

  return {
    schema: 1,
    readOnly: true,
    generatedAt: new Date().toISOString(),
    dimensions: [...DIMENSIONS],
    summary,
    unitTests,
    browserSpecs,
    subprojectTests: subprojectFiles,
  };
}

function defaultCacheBenchRunner({ root, target, env, timeoutMs }) {
  const start = performance.now();
  const res = spawnSync(process.execPath, [join(root, 'scripts', 'run-tests.mjs'), target], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  const durationMs = Math.round(performance.now() - start);
  const exitCode = res.status ?? (res.signal ? 130 : 1);
  const stderrTail = exitCode !== 0 && res.stderr ? res.stderr.trim().slice(-400) : null;
  return {
    exitCode,
    durationMs,
    ...(res.signal ? { signal: res.signal } : {}),
    ...(res.error ? { error: res.error.message } : {}),
    ...(stderrTail ? { stderrTail } : {}),
  };
}

// 打包烟测冷 npm_config_cache vs 共享/热缓存对照实测：
// 始终在系统临时沙箱内创建冷缓存并在结束后清理，绝不修改仓内文件或用户真实 ~/.npm 配置。
export function benchmarkReleaseCache({
  root = defaultRoot,
  targets = [...RELEASE_TEST_FILES],
  sharedCacheDir = null,
  baseEnv = process.env,
  timeoutMs = 240_000,
  execRunner = defaultCacheBenchRunner,
} = {}) {
  const resolvedRoot = resolve(root);
  const sandbox = mkdtempSync(join(tmpdir(), 'autoloop-cache-bench-'));
  const explicitSharedDir = sharedCacheDir ? resolve(sharedCacheDir) : null;
  const sharedCacheSource = explicitSharedDir ? 'explicit' : 'reused-after-cold';

  const makeEnv = (cacheDir) => {
    const clean = testEnv(baseEnv);
    delete clean.NODE_TEST_CONTEXT;
    clean.npm_config_cache = cacheDir;
    return clean;
  };

  try {
    const results = [];
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      // 每个目标独立使用空冷缓存目录，避免前一个目标预热污染后续目标的冷缓存实测。
      const targetColdCacheDir = join(sandbox, `npm-cache-cold-${i}`);
      mkdirSync(targetColdCacheDir, { recursive: true });
      const targetSharedCacheDir = explicitSharedDir || targetColdCacheDir;
      const cold = execRunner({
        mode: 'cold',
        root: resolvedRoot,
        target,
        cacheDir: targetColdCacheDir,
        env: makeEnv(targetColdCacheDir),
        timeoutMs,
      });
      const shared = execRunner({
        mode: 'shared',
        root: resolvedRoot,
        target,
        cacheDir: targetSharedCacheDir,
        env: makeEnv(targetSharedCacheDir),
        timeoutMs,
      });
      const bothSucceeded = cold.exitCode === 0 && shared.exitCode === 0;
      const deltaMs = (bothSucceeded && typeof cold.durationMs === 'number' && typeof shared.durationMs === 'number')
        ? cold.durationMs - shared.durationMs
        : null;
      const speedupRatio = (bothSucceeded && typeof cold.durationMs === 'number' && typeof shared.durationMs === 'number' && shared.durationMs > 0)
        ? Number((cold.durationMs / shared.durationMs).toFixed(2))
        : null;
      results.push({ target, cold, shared, deltaMs, speedupRatio });
    }
    return {
      schema: 1,
      readOnlyRepo: true,
      sharedCacheSource,
      targets: results,
    };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

export function formatInventoryMarkdown(report, cacheBenchmark = null) {
  const s = report.summary;
  const lines = [
    '# 测试资产 6 维度只读盘点报告',
    '',
    `- 盘点维度：${report.dimensions.join(' / ')}`,
    `- 单测总数（\`test/*.test.mjs\`）：**${s.unitTotal}**（\`test:base\`：**${s.baseUnitTotal}**，\`test:release\`：**${s.releaseUnitTotal}**，含 \`*.browser.test.mjs\`：**${s.browserUnitTotal}**）`,
    `- 浏览器 Spec 总数（\`test/*.spec.mjs\`）：**${s.browserSpecTotal}**（直接接入 \`test:browser\`：**${s.browserOwnership.wiredDirect}**，经 import 间接接入：**${s.browserOwnership.wiredViaImport}**，独立未接入：**${s.browserOwnership.unwiredStandalone}**）`,
    `- 子项目单测：${s.subprojectTestTotal}（\`desktop/test\` + \`vpn-service/test\`）`,
    `- 读取文档契约测试：${s.docsReadingTestsTotal}｜修复台账引用测试：${s.ledgerReferencedTestsTotal}`,
    `- 运行耗时/失败率遥测接入：${s.telemetryAttached ? '已接入' : '未提供（仅静态盘点，未编造数据）'}`,
    '',
    '## 浏览器 Spec 归属核查',
    '',
    '| 文件 | 归属状态 | 在 package.json `test:browser` | 被导入方 | 风险域 | 行数 |',
    '| --- | --- | --- | --- | --- | ---: |',
  ];
  for (const spec of report.browserSpecs) {
    lines.push(
      `| \`${spec.path}\` | \`${spec.ownership}\` | ${spec.inPackageTestBrowser ? '是' : '否'} | ${spec.importedBy.length ? spec.importedBy.map((p) => `\`${p}\``).join(', ') : '—'} | ${spec.dimensions.riskCoverage.domains.join(', ')} | ${spec.dimensions.maintenanceCost.lineCount} |`,
    );
  }
  lines.push('', '## 重型发布烟测（`test:release`）', '', '| 文件 | 耗时分类 | 超时声明(ms) | 波动信号 | 台账引用数 |', '| --- | --- | ---: | --- | ---: |');
  for (const item of report.unitTests.filter((t) => t.profile === 'release')) {
    lines.push(
      `| \`${item.path}\` | \`${item.dimensions.singleRunDuration.costClass}\` | ${item.dimensions.singleRunDuration.timeoutMs ?? '默认'} | ${item.dimensions.flakinessFailureRate.riskSignals.join(', ') || '—'} | ${item.dimensions.defectCapture.ledgerReferenceCount} |`,
    );
  }
  if (cacheBenchmark) {
    lines.push('', '## 打包烟测冷/共享 `npm_config_cache` 对照实测', '', `- 共享缓存来源：\`${cacheBenchmark.sharedCacheSource}\``, '', '| 目标测试 | 冷缓存(ms) | 冷退出码 | 共享缓存(ms) | 共享退出码 | 差值(ms) | 倍率 |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const row of cacheBenchmark.targets) {
      lines.push(
        `| \`${row.target}\` | ${row.cold.durationMs} | ${row.cold.exitCode} | ${row.shared.durationMs} | ${row.shared.exitCode} | ${row.deltaMs ?? '—'} | ${row.speedupRatio ?? '—'}x |`,
      );
    }
  }
  return lines.join('\n') + '\n';
}

function sameFile(a, b) {
  if (!a || !b) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    options: {
      root: { type: 'string' },
      format: { type: 'string', default: 'json' },
      history: { type: 'string' },
      'benchmark-cache': { type: 'boolean', default: false },
      'benchmark-target': { type: 'string', multiple: true },
      'shared-cache-dir': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    console.log([
      '用法：node scripts/test-inventory.mjs [选项]',
      '  --format=json|markdown      输出格式（默认 json）',
      '  --root <dir>                目标仓库根目录（默认当前仓库）',
      '  --history <jsonl>           可选只读历史运行遥测 JSONL',
      '  --benchmark-cache           可选：实测打包烟测冷/共享 npm_config_cache 耗时对照',
      '  --benchmark-target <path>   指定缓存实测目标测试（可重复，默认 RELEASE_TEST_FILES）',
      '  --shared-cache-dir <dir>    指定共享 npm 缓存目录（未提供则复用冷轮预热的临时缓存）',
    ].join('\n'));
    return;
  }

  if (values.format !== 'json' && values.format !== 'markdown') {
    console.error(`不支持的 --format=${values.format}，允许值：json | markdown`);
    process.exit(2);
  }

  const repoRoot = values.root ? resolve(values.root) : defaultRoot;
  const inventory = collectTestInventory({ root: repoRoot, historyPath: values.history || null });
  const cacheBenchmark = values['benchmark-cache']
    ? benchmarkReleaseCache({
      root: repoRoot,
      targets: values['benchmark-target']?.length ? values['benchmark-target'] : [...RELEASE_TEST_FILES],
      sharedCacheDir: values['shared-cache-dir'] || null,
    })
    : null;

  if (values.format === 'markdown') {
    process.stdout.write(formatInventoryMarkdown(inventory, cacheBenchmark));
  } else {
    process.stdout.write(JSON.stringify(cacheBenchmark ? { ...inventory, cacheBenchmark } : inventory, null, 2) + '\n');
  }
}

if (sameFile(process.argv[1], fileURLToPath(import.meta.url))) {
  main();
}
