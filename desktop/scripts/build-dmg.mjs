#!/usr/bin/env node
// Apple Silicon (arm64) DMG 打包与安全守门脚本（Spec §2.6 / PRD d-dmg-distribution）：
// - 自动调用 gen-mac-icons.mjs 生成并校验官方满幅无双层白底 .icns 与透明单色菜单栏模板图标
// - 强制拦截 AGENT_AUTOLOOP_HOME 运行目录、rules.json、config.json、密钥/证书/数据库与硬编码凭据
// - 强制校验 Apple Silicon arm64 二进制架构、ad-hoc 签名、DMG 体积 < 300MB 与同名 .dmg.sha256 一致性
// - 支持 --dry-run（免 Electron.app 预检）与 --verify-only <dmgPath>（挂载 + SHA-256 + 体积 + 净度核验）
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_APP_ICON_SOURCE,
  DEFAULT_TRAY_ICON_SOURCE,
  assertFullBleedNoDoubleWhiteIcon,
  assertMonochromeTemplateIcon,
  generateMacIcons,
} from './gen-mac-icons.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');

export const DEFAULT_MAX_DMG_BYTES = 300 * 1024 * 1024;
export const DEFAULT_DMG_NAME = 'NoMoTo-macOS-arm64.dmg';
export const DESKTOP_BUNDLE_ID = 'cool.autoloop.nomoto.desktop';
export const DEFAULT_OUT_DIR = path.resolve(process.env.NOMOTO_DMG_OUT_DIR || path.join(REPO_ROOT, 'outputs'));

const REQUIRED_DESKTOP_FILES = Object.freeze([
  'package.json',
  'src/main.mjs',
  'src/notifications.mjs',
  'src/unread-store.mjs',
  'src/preload.mjs',
  'src/binding-store.mjs',
  'src/shell.html',
  'src/shell.css',
  'src/shell.mjs',
]);

// 顶层开发/构建目录不打入包，也不作为污染源误拦（污染检查聚焦会被打入或混放在桌面源码目录的运行态资产）。
const SOURCE_IGNORED_TOP_DIRS = new Set(['node_modules', 'build', 'dist', 'outputs', 'test', 'scripts']);

const FORBIDDEN_DIR_NAMES = new Set([
  '.agent-autoloop',
  'agent-autoloop-home',
  'state',
  'console-sessions',
  '.git',
  '.worktrees',
  'worktrees',
]);

const FORBIDDEN_EXACT_FILES = new Set([
  'rules.json',
  'config.json',
  'plugins.json',
  'bindings.json',
  'unread-notifications.json',
  'detours.json',
  'detour-policy.json',
  'platform-models.json',
  'closeouts.jsonl',
  'fix-ledger.jsonl',
  'master.key',
  '.npmrc',
  '.netrc',
]);

const FORBIDDEN_FILE_PATTERNS = Object.freeze([
  /^\.env($|\.)/i,
  /\.(pem|key|p12|pfx|jks|keystore|crt|der|db|db-shm|db-wal|sqlite|sqlite3)$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)($|\.)/i,
]);

const ALLOWED_ENV_EXAMPLES = /^\.env\.(example|sample|template)$/i;
const TEXT_SCAN_EXTENSIONS = new Set(['.mjs', '.js', '.cjs', '.json', '.html', '.css', '.txt', '.yml', '.yaml']);

const SECRET_CONTENT_PATTERNS = Object.freeze([
  ['PEM 私钥', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ['GitHub 个人令牌', /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['API 密钥 (sk-)', /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/],
  ['Slack 令牌', /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/],
  ['AWS 访问密钥', /\bAKIA[0-9A-Z]{16}\b/],
]);

function safeRealpath(target) {
  if (!target) return '';
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function runTool(bin, args, label) {
  if (!existsSync(bin)) throw new Error(`缺少 macOS 打包系统工具 ${bin}（${label}）`);
  const res = spawnSync(bin, args, { encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    throw new Error(`${label}失败：${res.error?.message || res.stderr?.trim() || res.stdout?.trim() || res.status}`);
  }
  return res;
}

function directoryByteSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) total += directoryByteSize(full);
    else if (st.isFile()) total += st.size;
  }
  return total;
}

function listRelativeFiles(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...listRelativeFiles(full, rel));
    else if (st.isFile()) out.push(rel);
  }
  return out;
}

export function scanForbiddenPayload({
  rootDir,
  autoloopHome = process.env.AGENT_AUTOLOOP_HOME || '',
  scanSecretContent = true,
  skipTopLevelDevDirs = false,
} = {}) {
  if (!rootDir || !existsSync(rootDir)) throw new Error(`待扫描目录不存在：${rootDir}`);
  const violations = [];
  const resolvedRoot = safeRealpath(rootDir);
  const resolvedHome = autoloopHome ? safeRealpath(autoloopHome) : '';
  if (resolvedHome && resolvedHome === resolvedRoot) {
    violations.push(`禁止直接以 AGENT_AUTOLOOP_HOME 运行目录作为打包源：${rootDir}`);
    return violations;
  }
  const homeNestedInRoot = Boolean(resolvedHome && resolvedHome.startsWith(resolvedRoot + path.sep));

  const walk = (dir, relPrefix, depth) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (depth === 0 && skipTopLevelDevDirs && SOURCE_IGNORED_TOP_DIRS.has(entry.name)) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      const lower = entry.name.toLowerCase();

      const st = lstatSync(full);
      const resolvedEntry = safeRealpath(full);
      const entryOutsideRoot = resolvedEntry !== resolvedRoot && !resolvedEntry.startsWith(resolvedRoot + path.sep);

      if (st.isSymbolicLink() && (!existsSync(full) || entryOutsideRoot)) {
        violations.push(`禁止包含越界或悬空符号链接：${rel}`);
        continue;
      }

      if (resolvedHome) {
        const hitsHome = resolvedEntry === resolvedHome || resolvedEntry.startsWith(resolvedHome + path.sep);
        if ((homeNestedInRoot && hitsHome) || (entryOutsideRoot && hitsHome)) {
          violations.push(`禁止打入 AGENT_AUTOLOOP_HOME 运行目录内容：${rel}`);
          continue;
        }
      }
      if (st.isDirectory()) {
        if (FORBIDDEN_DIR_NAMES.has(lower) || /^doctor-/i.test(entry.name)) {
          violations.push(`禁止混入运行状态/工作区目录：${rel}`);
          continue;
        }
        walk(full, rel, depth + 1);
        continue;
      }

      if (FORBIDDEN_EXACT_FILES.has(lower)) {
        violations.push(`禁止打入敏感配置或密钥文件：${rel}`);
        continue;
      }
      if (!ALLOWED_ENV_EXAMPLES.test(entry.name) && FORBIDDEN_FILE_PATTERNS.some(re => re.test(entry.name))) {
        violations.push(`禁止打入敏感密钥/证书/数据库文件：${rel}`);
        continue;
      }

      if (scanSecretContent && st.isFile() && st.size <= 2 * 1024 * 1024) {
        const ext = path.extname(entry.name).toLowerCase();
        if (TEXT_SCAN_EXTENSIONS.has(ext) || lower.startsWith('.env')) {
          const text = readFileSync(full, 'utf8');
          for (const [kind, pattern] of SECRET_CONTENT_PATTERNS) {
            if (pattern.test(text)) {
              violations.push(`检测到疑似硬编码敏感凭据（${kind}）：${rel}`);
            }
          }
        }
      }
    }
  };

  walk(rootDir, '', 0);
  return violations;
}

export function assertCleanPayload(options) {
  const violations = scanForbiddenPayload(options);
  if (violations.length > 0) {
    throw new Error(`敏感文件与运行目录安全门禁未通过：${violations.join('；')}`);
  }
}

export function verifyArm64Binary(binaryPath) {
  if (!binaryPath || !existsSync(binaryPath)) {
    throw new Error(`可执行文件缺失：${binaryPath}`);
  }
  const res = runTool('/usr/bin/lipo', ['-archs', binaryPath], `核验二进制架构 ${path.basename(binaryPath)}`);
  const archs = res.stdout.trim().split(/\s+/).filter(Boolean);
  if (!archs.includes('arm64')) {
    throw new Error(`可执行文件不包含 Apple Silicon (arm64) 架构：${path.basename(binaryPath)} [${archs.join(', ') || 'unknown'}]`);
  }
  return archs;
}

export function readBinarySigningIdentifier(binaryPath) {
  if (!binaryPath || !existsSync(binaryPath)) {
    throw new Error(`可执行文件缺失：${binaryPath}`);
  }
  const res = runTool('/usr/bin/codesign', ['-dv', binaryPath], `读取签名标识 ${path.basename(binaryPath)}`);
  const output = `${res.stderr || ''}\n${res.stdout || ''}`;
  const match = /^Identifier=(.+)$/m.exec(output);
  return match ? match[1].trim() : '';
}

export function verifyBinarySigningIdentifier(binaryPath, expectedIdentifier = DESKTOP_BUNDLE_ID) {
  const actual = readBinarySigningIdentifier(binaryPath);
  if (actual !== expectedIdentifier) {
    throw new Error(
      `可执行文件签名标识不一致（${path.basename(binaryPath)}）：实际 ${actual || 'empty'}，预期 ${expectedIdentifier}`,
    );
  }
  return actual;
}

function thinToArm64IfUniversal(binaryPath) {
  const archs = verifyArm64Binary(binaryPath);
  if (archs.length > 1) {
    const tmpThin = `${binaryPath}.arm64`;
    runTool('/usr/bin/lipo', ['-thin', 'arm64', binaryPath, '-output', tmpThin], `裁剪单架构 arm64 (${path.basename(binaryPath)})`);
    chmodSync(tmpThin, 0o755);
    renameSync(tmpThin, binaryPath);
  }
}

export function verifyDmgSizeLimit(dmgPath, { maxBytes = DEFAULT_MAX_DMG_BYTES } = {}) {
  if (!dmgPath || !existsSync(dmgPath)) throw new Error(`DMG 文件不存在：${dmgPath}`);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new Error(`无效的体积上限：${maxBytes}`);
  const { size } = statSync(dmgPath);
  if (size <= 0) throw new Error('产出的 DMG 文件为空（0 字节）');
  if (size >= maxBytes) {
    const mb = (size / (1024 * 1024)).toFixed(2);
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(2);
    throw new Error(`DMG 体积 (${mb}MB / ${size}B) 超过上限 (< ${limitMb}MB / ${maxBytes}B)`);
  }
  return size;
}

export function computeFileSha256(filePath) {
  if (!filePath || !existsSync(filePath)) throw new Error(`待计算哈希的文件不存在：${filePath}`);
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function verifyDmgSha256File(
  dmgPath,
  sha256Path = `${dmgPath}.sha256`,
  { expectedFileName = path.basename(dmgPath) } = {},
) {
  if (!dmgPath || !existsSync(dmgPath)) throw new Error(`DMG 文件缺失：${dmgPath}`);
  if (!sha256Path || !existsSync(sha256Path)) throw new Error(`SHA-256 校验文件缺失：${sha256Path}`);

  const raw = readFileSync(sha256Path, 'utf8').trim();
  const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(raw);
  if (!match) throw new Error(`SHA-256 校验文件格式非法：${sha256Path}`);

  const expectedHash = match[1].toLowerCase();
  const recordedName = match[2].trim();
  if (expectedFileName && recordedName !== expectedFileName) {
    throw new Error(`SHA-256 校验文件记录的文件名 (${recordedName}) 与预期 (${expectedFileName}) 不一致`);
  }
  const actualHash = computeFileSha256(dmgPath);
  if (actualHash !== expectedHash) {
    throw new Error(`SHA-256 校验不一致：记录值 ${expectedHash}，实际值 ${actualHash}`);
  }
  return { sha256: actualHash, fileName: recordedName };
}

function resolveElectronApp({ sourceDir, electronAppPath, allowAutoElectron = true }) {
  if (electronAppPath) {
    const abs = path.resolve(electronAppPath);
    if (!existsSync(abs)) throw new Error(`指定的 Electron.app 不存在：${abs}`);
    return abs;
  }
  const envPath = String(process.env.NOMOTO_ELECTRON_APP || '').trim();
  if (envPath) {
    const abs = path.resolve(envPath);
    if (!existsSync(abs)) throw new Error(`NOMOTO_ELECTRON_APP 指向的 Electron.app 不存在：${abs}`);
    return abs;
  }
  if (allowAutoElectron) {
    const candidates = [
      path.join(sourceDir, 'node_modules/electron/dist/Electron.app'),
      path.join(DESKTOP_ROOT, 'node_modules/electron/dist/Electron.app'),
      path.join(REPO_ROOT, 'node_modules/electron/dist/Electron.app'),
    ];
    const found = candidates.find(candidate => existsSync(candidate));
    if (found) return found;
  }
  throw new Error(
    '未找到 Apple Silicon (arm64) Electron.app 运行时：请先在 desktop 目录准备 Electron 依赖或通过 --electron-app 指定路径，禁止静默产出空壳坏包',
  );
}

function setPlistStrings(plistPath, entries, jsonEntries = {}) {
  for (const [key, value] of Object.entries(entries)) {
    runTool('/usr/bin/plutil', ['-replace', key, '-string', String(value), plistPath], `更新 Info.plist ${key}`);
  }
  for (const [key, jsonValue] of Object.entries(jsonEntries)) {
    runTool('/usr/bin/plutil', ['-replace', key, '-json', JSON.stringify(jsonValue), plistPath], `更新 Info.plist ${key}`);
  }
}

function rebrandHelperApps(frameworksDir) {
  if (!existsSync(frameworksDir)) return;
  for (const entry of readdirSync(frameworksDir, { withFileTypes: true })) {
    const st = lstatSync(path.join(frameworksDir, entry.name));
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    const match = /^Electron Helper(.*)\.app$/.exec(entry.name);
    if (!match) continue;
    const suffix = match[1]; // '' | ' (Renderer)' | ' (GPU)' | ' (Plugin)'
    const oldName = `Electron Helper${suffix}`;
    const newName = `NoMoTo Helper${suffix}`;
    const oldHelperApp = path.join(frameworksDir, entry.name);
    const oldBin = path.join(oldHelperApp, 'Contents/MacOS', oldName);
    const newBin = path.join(oldHelperApp, 'Contents/MacOS', newName);
    if (existsSync(oldBin)) {
      thinToArm64IfUniversal(oldBin);
      renameSync(oldBin, newBin);
      chmodSync(newBin, 0o755);
    }
    const slug = suffix.toLowerCase().replace(/[^a-z0-9]+/g, '').trim();
    const bundleId = slug ? `cool.autoloop.nomoto.desktop.helper.${slug}` : 'cool.autoloop.nomoto.desktop.helper';
    const helperPlist = path.join(oldHelperApp, 'Contents/Info.plist');
    if (existsSync(helperPlist)) {
      setPlistStrings(helperPlist, {
        CFBundleExecutable: newName,
        CFBundleName: newName,
        CFBundleDisplayName: newName,
        CFBundleIdentifier: bundleId,
      });
    }
    renameSync(oldHelperApp, path.join(frameworksDir, `${newName}.app`));
  }
}

function signMachOFilesUnder(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      signMachOFilesUnder(full);
    } else if (st.isFile() && (/\.(dylib|so)$/i.test(entry.name) || (st.mode & 0o111) !== 0)) {
      const fileType = spawnSync('/usr/bin/file', ['-b', full], { encoding: 'utf8' });
      if (/Mach-O/i.test(fileType.stdout || '')) {
        thinToArm64IfUniversal(full);
        runTool('/usr/bin/codesign', ['--force', '--sign', '-', full], `签名内部二进制 ${entry.name}`);
      }
    }
  }
}

// 由内向外执行 Apple Silicon ad-hoc 签名并严格校验，避免无签名 arm64 二进制在 macOS 内核层被 SIGKILL。
function adHocSignAppBundle(appBundleDir) {
  const frameworksDir = path.join(appBundleDir, 'Contents/Frameworks');
  if (existsSync(frameworksDir)) {
    for (const entry of readdirSync(frameworksDir, { withFileTypes: true })) {
      const full = path.join(frameworksDir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (entry.name.endsWith('.framework')) {
        signMachOFilesUnder(path.join(full, 'Versions'));
        runTool('/usr/bin/codesign', ['--force', '--sign', '-', full], `签名框架 ${entry.name}`);
      }
    }
    for (const entry of readdirSync(frameworksDir, { withFileTypes: true })) {
      const full = path.join(frameworksDir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (entry.name.endsWith('.app')) {
        runTool('/usr/bin/codesign', ['--force', '--sign', '-', full], `签名子应用 ${entry.name}`);
      }
    }
  }
  runTool('/usr/bin/codesign', ['--force', '--sign', '-', appBundleDir], '签名 NoMoTo.app');
  runTool('/usr/bin/codesign', ['--verify', '--deep', '--strict', appBundleDir], '校验 NoMoTo.app 签名完整性');
}

function assertRequiredDesktopSource(sourceDir) {
  if (!sourceDir || !existsSync(sourceDir)) {
    throw new Error(`桌面客户端源码目录不存在：${sourceDir}`);
  }
  for (const rel of REQUIRED_DESKTOP_FILES) {
    const abs = path.join(sourceDir, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new Error(`缺失桌面客户端核心文件：${rel}`);
    }
  }
}

export function stageDesktopSharedModules(resourcesDir) {
  mkdirSync(path.join(resourcesDir, 'src'), { recursive: true });
  for (const name of ['device-auth.mjs', 'app-vpn.mjs', 'wifi-pair.mjs', 'archive-artifacts.mjs', 'artifacts.mjs']) {
    copyFileSync(path.join(REPO_ROOT, 'src', name), path.join(resourcesDir, 'src', name));
  }
  const syncDir = 'mobile/src/features/device-sync';
  mkdirSync(path.join(resourcesDir, syncDir), { recursive: true });
  for (const name of ['index.mjs', 'contract.mjs', 'sync.mjs', 'view.mjs']) {
    copyFileSync(path.join(REPO_ROOT, syncDir, name), path.join(resourcesDir, syncDir, name));
  }
  const i18nDir = 'mobile/src/core';
  mkdirSync(path.join(resourcesDir, i18nDir), { recursive: true });
  for (const name of ['i18n.mjs', 'i18n-en.mjs']) {
    copyFileSync(path.join(REPO_ROOT, i18nDir, name), path.join(resourcesDir, i18nDir, name));
  }
}

function assertPackagedVpnLoads(resourcesDir) {
  const entry = path.join(resourcesDir, 'app/src/vpn-client.mjs');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1])', entry], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`桌面 VPN 模块加载失败：${result.stderr || result.error?.message || '未知错误'}`);
}

function assertPackagedDeviceViewLoads(resourcesDir) {
  const entry = path.join(resourcesDir, 'app/src/device-view.mjs');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1])', entry], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`桌面设备视图模块加载失败：${result.stderr || result.error?.message || '未知错误'}`);
}

export function verifyBuiltDmg(
  dmgPath,
  {
    sha256Path = `${dmgPath}.sha256`,
    maxBytes = DEFAULT_MAX_DMG_BYTES,
    autoloopHome = process.env.AGENT_AUTOLOOP_HOME || '',
    mountCheck = process.platform === 'darwin',
  } = {},
) {
  const absDmg = path.resolve(dmgPath);
  const absSha = path.resolve(sha256Path);
  const sizeBytes = verifyDmgSizeLimit(absDmg, { maxBytes });
  const { sha256 } = verifyDmgSha256File(absDmg, absSha, { expectedFileName: path.basename(absDmg) });

  if (mountCheck) {
    const mnt = mkdtempSync(path.join(tmpdir(), 'nomoto-dmg-verify-'));
    let attached = false;
    try {
      runTool('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noverify', '-mountpoint', mnt, absDmg], '挂载校验 DMG');
      attached = true;
      const appBundle = path.join(mnt, 'NoMoTo.app');
      if (!existsSync(appBundle)) throw new Error('挂载的 DMG 中缺失 NoMoTo.app');
      const mainPlist = path.join(appBundle, 'Contents/Info.plist');
      if (!existsSync(mainPlist)) throw new Error('挂载的 NoMoTo.app 缺失 Contents/Info.plist');
      const plistJson = runTool('/usr/bin/plutil', ['-convert', 'json', '-o', '-', mainPlist], '核验 Info.plist 通知样式');
      const parsedPlist = JSON.parse(plistJson.stdout || '{}');
      if (parsedPlist.NSUserNotificationAlertStyle !== 'alert') {
        throw new Error(`NoMoTo.app Info.plist NSUserNotificationAlertStyle 必须为 alert（实际：${parsedPlist.NSUserNotificationAlertStyle || 'missing'}）`);
      }
      verifyArm64Binary(path.join(appBundle, 'Contents/MacOS/NoMoTo'));
      const packagedNotifyProbe = path.join(appBundle, 'Contents/MacOS/notify-permission');
      if (existsSync(packagedNotifyProbe)) {
        verifyArm64Binary(packagedNotifyProbe);
        verifyBinarySigningIdentifier(packagedNotifyProbe, DESKTOP_BUNDLE_ID);
      }
      const bundleIcns = path.join(appBundle, 'Contents/Resources/icon.icns');
      if (!existsSync(bundleIcns)) throw new Error('挂载的 NoMoTo.app 缺失 Contents/Resources/icon.icns');
      const extractedSet = path.join(tmpdir(), `nomoto-icns-check-${process.pid}-${Date.now()}.iconset`);
      try {
        runTool('/usr/bin/iconutil', ['-c', 'iconset', bundleIcns, '-o', extractedSet], '反解校验包内 icon.icns');
        assertFullBleedNoDoubleWhiteIcon(path.join(extractedSet, 'icon_128x128.png'), { label: 'packaged icon.icns' });
      } finally {
        rmSync(extractedSet, { recursive: true, force: true });
      }
      const packagedAppDir = path.join(appBundle, 'Contents/Resources/app');
      assertRequiredDesktopSource(packagedAppDir);
      assertPackagedVpnLoads(path.dirname(packagedAppDir));
      assertPackagedDeviceViewLoads(path.dirname(packagedAppDir));
      assertFullBleedNoDoubleWhiteIcon(path.join(packagedAppDir, 'assets/icon.png'), { label: 'packaged icon.png' });
      assertMonochromeTemplateIcon(path.join(packagedAppDir, 'assets/trayTemplate.png'), { label: 'packaged trayTemplate.png' });
      assertCleanPayload({ rootDir: appBundle, autoloopHome, scanSecretContent: false });
      assertCleanPayload({ rootDir: packagedAppDir, autoloopHome, scanSecretContent: true });
      assertCleanPayload({ rootDir: path.join(appBundle, 'Contents/Resources/src'), autoloopHome, scanSecretContent: true });
      assertCleanPayload({ rootDir: path.join(appBundle, 'Contents/Resources/mobile'), autoloopHome, scanSecretContent: true });
    } finally {
      if (attached) {
        const detach = spawnSync('/usr/bin/hdiutil', ['detach', mnt], { encoding: 'utf8' });
        if (detach.status !== 0) spawnSync('/usr/bin/hdiutil', ['detach', '-force', mnt], { encoding: 'utf8' });
      }
      rmSync(mnt, { recursive: true, force: true });
    }
  }

  return { dmgPath: absDmg, sha256Path: absSha, sha256, sizeBytes };
}

export function buildDmg({
  sourceDir = DESKTOP_ROOT,
  outDir = DEFAULT_OUT_DIR,
  dmgName = DEFAULT_DMG_NAME,
  electronAppPath = '',
  allowAutoElectron = true,
  dryRun = false,
  maxBytes = DEFAULT_MAX_DMG_BYTES,
  autoloopHome = process.env.AGENT_AUTOLOOP_HOME || '',
  appSourceIconPath = DEFAULT_APP_ICON_SOURCE,
  traySourceIconPath = DEFAULT_TRAY_ICON_SOURCE,
  _corruptPendingShaForTest = false,
} = {}) {
  if (process.platform !== 'darwin') {
    throw new Error(`Apple Silicon DMG 打包仅支持 macOS 环境（当前 ${process.platform}）`);
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error(`无效的 DMG 体积上限：${maxBytes}`);
  }
  const resolvedSource = path.resolve(sourceDir);
  const resolvedOutDir = path.resolve(outDir);
  const rawDmgName = String(dmgName || DEFAULT_DMG_NAME).trim();
  if (!rawDmgName || rawDmgName !== path.basename(rawDmgName) || rawDmgName === '.dmg' || !rawDmgName.endsWith('.dmg')) {
    throw new Error(`非法的 DMG 文件名：${dmgName}`);
  }
  const safeDmgName = rawDmgName;

  // 1) 源码完整性与污染扫描（存在任何敏感文件/运行目录/密钥立即阻断，绝不仅靠静默跳过放行）
  assertRequiredDesktopSource(resolvedSource);
  assertCleanPayload({
    rootDir: resolvedSource,
    autoloopHome,
    scanSecretContent: true,
    skipTopLevelDevDirs: true,
  });

  const pkgRaw = JSON.parse(readFileSync(path.join(resolvedSource, 'package.json'), 'utf8'));
  const appVersion = String(pkgRaw.version || '2.0.0').trim() || '2.0.0';
  const resolvedElectronApp = dryRun ? null : resolveElectronApp({
    sourceDir: resolvedSource,
    electronAppPath,
    allowAutoElectron,
  });
  if (resolvedElectronApp) {
    const plist = path.join(resolvedElectronApp, 'Contents/Info.plist');
    const version = runTool('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist], '读取 Electron 版本').stdout.trim();
    const major = /^(\d+)\.\d+\.\d+(?:[-+][\w.-]+)?$/.exec(version)?.[1];
    if (!(Number(major) >= 42)) throw new Error(`Electron 版本 ${version || '未知'} 不受支持，打包要求 Electron 42 或以上`);
    verifyArm64Binary(path.join(resolvedElectronApp, 'Contents/MacOS/Electron'));
  }

  const workDir = mkdtempSync(path.join(tmpdir(), 'nomoto-dmg-build-'));
  const targetDmgPath = path.join(resolvedOutDir, safeDmgName);
  const targetShaPath = `${targetDmgPath}.sha256`;
  let pendingDmgPath = '';
  let pendingShaPath = '';
  let publishedToTarget = false;

  try {
    // 2) 生成并核验官方满幅无白底 .icns 与透明单色菜单栏模板图
    const iconsDir = path.join(workDir, 'icons');
    const icons = generateMacIcons({
      appSourcePath: appSourceIconPath,
      traySourcePath: traySourceIconPath,
      outDir: iconsDir,
    });
    assertFullBleedNoDoubleWhiteIcon(icons.appIconPngPath, { label: 'staged icon.png' });
    assertMonochromeTemplateIcon(icons.trayTemplatePath, { label: 'staged trayTemplate.png' });
    assertMonochromeTemplateIcon(icons.trayTemplate2xPath, { label: 'staged trayTemplate@2x.png' });

    // 3) 严格按白名单组装 Contents/Resources/app 载荷，并二次执行敏感内容与运行目录扫描
    const resourcesDir = path.join(workDir, 'resources-payload');
    const payloadDir = path.join(resourcesDir, 'app');
    mkdirSync(path.join(payloadDir, 'assets'), { recursive: true });
    const runtimePkg = {
      name: pkgRaw.name || 'nomoto-desktop',
      version: appVersion,
      private: true,
      type: pkgRaw.type || 'module',
      description: pkgRaw.description || 'NoMoTo macOS 桌面客户端',
      main: pkgRaw.main || 'src/main.mjs',
      ...(pkgRaw.engines ? { engines: pkgRaw.engines } : {}),
    };
    writeFileSync(path.join(payloadDir, 'package.json'), `${JSON.stringify(runtimePkg, null, 2)}\n`);
    cpSync(path.join(resolvedSource, 'src'), path.join(payloadDir, 'src'), { recursive: true });
    stageDesktopSharedModules(resourcesDir);
    assertPackagedVpnLoads(resourcesDir);
    assertPackagedDeviceViewLoads(resourcesDir);
    const nativeUnlock = path.join(resolvedSource, 'native/device-unlock.swift');
    if (existsSync(nativeUnlock)) {
      const deviceUi = path.join(payloadDir, 'device-ui');
      cpSync(path.join(REPO_ROOT, 'public'), path.join(deviceUi, 'public'), { recursive: true });
      cpSync(path.join(REPO_ROOT, 'mobile/src'), path.join(deviceUi, 'mobile/src'), { recursive: true });
      mkdirSync(path.join(deviceUi, 'mobile/app/www'), { recursive: true });
      copyFileSync(path.join(REPO_ROOT, 'mobile/app/www/icon.svg'), path.join(deviceUi, 'mobile/app/www/icon.svg'));
      if (!dryRun) {
        const helper = path.join(payloadDir, 'device-unlock');
        runTool('/usr/bin/xcrun', ['swiftc', '-target', 'arm64-apple-macos13.0', nativeUnlock, '-o', helper], '构建 macOS 系统解锁组件');
        runTool('/usr/bin/codesign', ['--force', '--sign', '-', helper], '签名 macOS 系统解锁组件');
      }
    }
    copyFileSync(icons.appIconPngPath, path.join(payloadDir, 'assets/icon.png'));
    copyFileSync(icons.trayTemplatePath, path.join(payloadDir, 'assets/trayTemplate.png'));
    copyFileSync(icons.trayTemplate2xPath, path.join(payloadDir, 'assets/trayTemplate@2x.png'));

    assertCleanPayload({ rootDir: resourcesDir, autoloopHome, scanSecretContent: true });
    const stagedFiles = listRelativeFiles(payloadDir);
    const payloadBytes = directoryByteSize(resourcesDir);
    if (payloadBytes >= maxBytes) {
      throw new Error(`应用载荷体积 (${payloadBytes}B) 已超过上限 (${maxBytes}B)`);
    }

    if (dryRun) {
      return {
        dryRun: true,
        dmgPath: targetDmgPath,
        sha256Path: targetShaPath,
        sha256: null,
        sizeBytes: payloadBytes,
        stagedFiles,
        icons: { cropBox: icons.cropBox },
      };
    }

    // 4) 使用 ditto 保留 Framework 内部符号链接构建 NoMoTo.app 与 DMG 拖拽卷目录
    const dmgStageDir = path.join(workDir, 'dmg-stage');
    mkdirSync(dmgStageDir, { recursive: true });
    const appBundleDir = path.join(dmgStageDir, 'NoMoTo.app');
    runTool('/usr/bin/ditto', [resolvedElectronApp, appBundleDir], 'ditto 克隆 Electron.app');

    rmSync(path.join(appBundleDir, 'Contents/Resources/default_app.asar'), { force: true });
    rmSync(path.join(appBundleDir, 'Contents/Resources/electron.icns'), { force: true });
    copyFileSync(icons.icnsPath, path.join(appBundleDir, 'Contents/Resources/icon.icns'));
    cpSync(resourcesDir, path.join(appBundleDir, 'Contents/Resources'), { recursive: true });

    const oldExec = path.join(appBundleDir, 'Contents/MacOS/Electron');
    const newExec = path.join(appBundleDir, 'Contents/MacOS/NoMoTo');
    thinToArm64IfUniversal(oldExec);
    renameSync(oldExec, newExec);
    chmodSync(newExec, 0o755);

    const mainPlist = path.join(appBundleDir, 'Contents/Info.plist');
    setPlistStrings(
      mainPlist,
      {
        CFBundleExecutable: 'NoMoTo',
        CFBundleName: 'NoMoTo',
        CFBundleDisplayName: 'NoMoTo',
        CFBundleIdentifier: DESKTOP_BUNDLE_ID,
        CFBundleIconFile: 'icon.icns',
        CFBundleShortVersionString: appVersion,
        CFBundleVersion: appVersion,
        LSMinimumSystemVersion: '13.0',
        LSApplicationCategoryType: 'public.app-category.developer-tools',
        NSCameraUsageDescription: '用于扫描 NoMoTo 控制台绑定二维码',
        // 请求系统将首次安装的默认通知样式设为常驻（提醒）；已安装用户仍以系统设置为准。
        NSUserNotificationAlertStyle: 'alert',
      },
      {
        LSArchitecturePriority: ['arm64'],
      },
    );

    rebrandHelperApps(path.join(appBundleDir, 'Contents/Frameworks'));

    // 原生通知权限探针（UNUserNotificationCenter）：置于 Contents/MacOS 且用主程序 CFBundleIdentifier 签名，
    // 否则 ad-hoc 签名会退回文件名标识，导致 usernoted 以独立身份查询返回 notDetermined。
    const nativeNotifyProbe = path.join(resolvedSource, 'native/notify-permission.swift');
    let probeBin = '';
    if (existsSync(nativeNotifyProbe)) {
      probeBin = path.join(appBundleDir, 'Contents/MacOS/notify-permission');
      runTool(
        '/usr/bin/xcrun',
        ['swiftc', '-target', 'arm64-apple-macos13.0', nativeNotifyProbe, '-o', probeBin],
        '构建 macOS 原生通知权限探针',
      );
      chmodSync(probeBin, 0o755);
      verifyArm64Binary(probeBin);
      runTool(
        '/usr/bin/codesign',
        ['--force', '--sign', '-', '--identifier', DESKTOP_BUNDLE_ID, probeBin],
        '签名 macOS 原生通知权限探针',
      );
      verifyBinarySigningIdentifier(probeBin, DESKTOP_BUNDLE_ID);
    }

    // 打包前对完整 .app 包再次做敏感文件扫描，确保运行时目录内也未夹带任何凭据/配置
    assertCleanPayload({ rootDir: appBundleDir, autoloopHome, scanSecretContent: false });
    for (const dir of ['app', 'src', 'mobile']) {
      assertCleanPayload({ rootDir: path.join(appBundleDir, 'Contents/Resources', dir), autoloopHome, scanSecretContent: true });
    }

    adHocSignAppBundle(appBundleDir);
    if (probeBin && existsSync(probeBin)) {
      verifyBinarySigningIdentifier(probeBin, DESKTOP_BUNDLE_ID);
    }

    symlinkSync('/Applications', path.join(dmgStageDir, 'Applications'));
    copyFileSync(icons.icnsPath, path.join(dmgStageDir, '.VolumeIcon.icns'));
    if (existsSync('/usr/bin/SetFile')) {
      spawnSync('/usr/bin/SetFile', ['-a', 'C', dmgStageDir], { encoding: 'utf8' });
    }

    // 5) 生成压缩 UDZO DMG -> 体积 < 300MB 守门 -> 镜像结构校验 -> SHA-256 写入与读回自检 -> 原子落盘
    mkdirSync(resolvedOutDir, { recursive: true });
    const nonce = `${process.pid}-${Date.now()}`;
    pendingDmgPath = path.join(resolvedOutDir, `.${safeDmgName}.pending-${nonce}.dmg`);
    pendingShaPath = `${pendingDmgPath}.sha256`;

    runTool(
      '/usr/bin/hdiutil',
      ['create', '-volname', 'NoMoTo', '-srcfolder', dmgStageDir, '-ov', '-format', 'UDZO', pendingDmgPath],
      'hdiutil 构建 UDZO DMG',
    );
    const sizeBytes = verifyDmgSizeLimit(pendingDmgPath, { maxBytes });
    runTool('/usr/bin/hdiutil', ['imageinfo', pendingDmgPath], 'hdiutil 校验 DMG 镜像头');

    const computedSha = computeFileSha256(pendingDmgPath);
    const writtenSha = _corruptPendingShaForTest
      ? `${computedSha.startsWith('0') ? '1' : '0'}${computedSha.slice(1)}`
      : computedSha;
    writeFileSync(pendingShaPath, `${writtenSha}  ${safeDmgName}\n`);

    verifyDmgSha256File(pendingDmgPath, pendingShaPath, { expectedFileName: safeDmgName });

    renameSync(pendingDmgPath, targetDmgPath);
    renameSync(pendingShaPath, targetShaPath);
    publishedToTarget = true;

    const verified = verifyDmgSha256File(targetDmgPath, targetShaPath, { expectedFileName: safeDmgName });
    return {
      dryRun: false,
      dmgPath: targetDmgPath,
      sha256Path: targetShaPath,
      sha256: verified.sha256,
      sizeBytes,
      stagedFiles,
      icons: { cropBox: icons.cropBox },
    };
  } catch (error) {
    if (pendingDmgPath) rmSync(pendingDmgPath, { force: true });
    if (pendingShaPath) rmSync(pendingShaPath, { force: true });
    if (publishedToTarget) {
      rmSync(targetDmgPath, { force: true });
      rmSync(targetShaPath, { force: true });
    }
    throw error;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function isDirectCliRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  }
}

if (isDirectCliRun()) {
  try {
    const { values } = parseArgs({
      options: {
        'dry-run': { type: 'boolean', default: false },
        'verify-only': { type: 'string' },
        'source-dir': { type: 'string' },
        'out-dir': { type: 'string' },
        'dmg-name': { type: 'string' },
        'electron-app': { type: 'string' },
        'no-auto-electron': { type: 'boolean', default: false },
        'max-bytes': { type: 'string' },
      },
      strict: true,
    });

    if (values['verify-only']) {
      const verified = verifyBuiltDmg(values['verify-only'], {
        ...(values['max-bytes'] ? { maxBytes: Number(values['max-bytes']) } : {}),
      });
      console.log(JSON.stringify({ ok: true, mode: 'verify-only', ...verified }, null, 2));
      process.exit(0);
    }

    const result = buildDmg({
      sourceDir: values['source-dir'] ? path.resolve(values['source-dir']) : DESKTOP_ROOT,
      outDir: values['out-dir'] ? path.resolve(values['out-dir']) : DEFAULT_OUT_DIR,
      dmgName: values['dmg-name'] || DEFAULT_DMG_NAME,
      electronAppPath: values['electron-app'] || '',
      allowAutoElectron: !values['no-auto-electron'],
      dryRun: Boolean(values['dry-run']),
      maxBytes: values['max-bytes'] ? Number(values['max-bytes']) : DEFAULT_MAX_DMG_BYTES,
    });
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  } catch (error) {
    console.error(`[build-dmg] 失败：${error.message}`);
    process.exit(1);
  }
}
