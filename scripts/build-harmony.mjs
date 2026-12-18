#!/usr/bin/env node
// 原生鸿蒙客户端（HarmonyOS NEXT Stage 工程）两级构建与契约核验脚本：
// 1) --unsigned-verify（或尚未配置真机 UDID .p7b 时）：核验包名 cool.autoloop.console.hm、权限禁令（零 MICROPHONE / 零 MANAGE_VPN）、
//    零硬编码签名凭据、ArkTS 语法、NomotoSchemeHandler 与 desktopDevicePath 白名单同构及 NativeCapabilities 顶层主框架守卫；
//    缺少真机签名 Profile 时打印 SIGNING_PROFILE_PENDING_DEVICE_UDID 并以 exit 0 返回。
// 2) 配置 ~/.config/autoloop/harmony-signing.env 真机 .p7b 后：在工作区内临时构建目录调用 hvigorw 打包并输出
//    hap/nomoto-harmony-<version>-arm64.hap 及同名 .hap.sha256（全程禁写系统 /tmp，不污染受跟踪 build-profile.json5）。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { desktopDevicePath } from '../desktop/src/device-view.mjs';
import { scanSensitiveText } from './release.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

export const EXPECTED_BUNDLE_NAME = 'cool.autoloop.console.hm';
export const ALLOWED_PERMISSIONS = [
  'ohos.permission.INTERNET',
  'ohos.permission.GET_NETWORK_INFO',
  'ohos.permission.ACCESS_BIOMETRIC',
];
export const FORBIDDEN_PERMISSION_TOKENS = [
  'ohos.permission.MICROPHONE',
  'ohos.permission.MANAGE_VPN',
];
export const PENDING_UDID_STATUS = 'SIGNING_PROFILE_PENDING_DEVICE_UDID';

export const REQUIRED_HARMONY_FILES = [
  'harmony/AppScope/app.json5',
  'harmony/build-profile.json5',
  'harmony/hvigorfile.ts',
  'harmony/entry/src/main/module.json5',
  'harmony/entry/src/main/ets/EntryAbility.ets',
  'harmony/entry/src/main/ets/ConsoleTabPool.ets',
  'harmony/entry/src/main/ets/NomotoSchemeHandler.ets',
  'harmony/entry/src/main/ets/HarmonyTunnelClient.ets',
  'harmony/entry/src/main/ets/NativeCapabilities.ets',
  'harmony/entry/src/main/resources/rawfile/shell.html',
  'harmony/entry/src/main/resources/rawfile/shell.css',
  'harmony/entry/src/main/resources/rawfile/shell.mjs',
];

// 轻量确定性 JSON5 解析：安全跳过字符串字面量，剥离 // 与 /* */ 注释及尾逗号后交给 JSON.parse
export function parseJson5(source) {
  const text = String(source ?? '');
  let out = '';
  let inString = false;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 1;
      } else if (ch === quote) {
        inString = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(withoutTrailingCommas);
}

export function stubHarmonyHostImports(jsSource) {
  return jsSource.replace(
    /^\s*import\s+([^\n;]+?)\s+from\s+['"](?:@kit\.[^'"]+|@ohos\/[^'"]+)['"];?\s*$/gm,
    (_full, clause) => {
      const bindings = [];
      const trimmed = String(clause).trim();
      const braceMatch = /\{([^}]*)\}/.exec(trimmed);
      const beforeBrace = (braceMatch ? trimmed.slice(0, braceMatch.index) : trimmed).replace(/,\s*$/, '').trim();
      if (beforeBrace && !beforeBrace.startsWith('*')) {
        const isClassLike = /^[A-Z]/.test(beforeBrace);
        bindings.push(`const ${beforeBrace} = ${isClassLike ? 'class {}' : '{}'};`);
      }
      if (braceMatch) {
        for (const rawPart of braceMatch[1].split(',')) {
          const part = rawPart.trim();
          if (!part) continue;
          const aliasParts = part.split(/\s+as\s+/);
          const localName = (aliasParts[1] || aliasParts[0]).trim();
          if (!localName) continue;
          const isClassLike = /^[A-Z]/.test(localName);
          bindings.push(`const ${localName} = ${isClassLike ? 'class {}' : '{}'};`);
        }
      }
      return bindings.join(' ');
    },
  );
}

export function compileArkTsSource(rawSource, filename = 'module.ets') {
  const stripped = stripTypeScriptTypes(rawSource, { mode: 'strip' });
  const runnable = stubHarmonyHostImports(stripped);
  // 用 vm.SourceTextModule 不可用时回退将 ESM export 转为语法核验脚本检查语法合法性
  const syntaxProbe = runnable
    .replace(/^\s*export\s+default\s+/gm, 'const __default_export__ = ')
    .replace(/^\s*export\s+(async\s+function|function|class|const|let)\s+/gm, '$1 ')
    .replace(/^\s*export\s+\{[^}]*\};?\s*$/gm, '');
  new vm.Script(syntaxProbe, { filename });
  return runnable;
}

async function importCompiledArkTs(rawSource, filename) {
  const runnable = compileArkTsSource(rawSource, filename);
  const b64 = Buffer.from(runnable, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${b64}`);
}

export function parseEnvFile(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  const env = {};
  for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    env[key] = val;
  }
  return env;
}

export async function verifyHarmonyContract({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  for (const rel of REQUIRED_HARMONY_FILES) {
    const abs = path.join(repoRoot, rel);
    if (!existsSync(abs)) {
      throw new Error(`缺少鸿蒙工程必需文件: ${rel}`);
    }
    const content = readFileSync(abs, 'utf8');
    if (!content.trim()) {
      throw new Error(`鸿蒙工程文件为空: ${rel}`);
    }
    const hits = scanSensitiveText(content, rel);
    if (hits.length > 0) {
      throw new Error(`敏感信息守门拦截: ${hits.join(', ')}`);
    }
    for (const forbidden of FORBIDDEN_PERMISSION_TOKENS) {
      if (content.includes(forbidden)) {
        throw new Error(`${rel} 违反权限禁令，出现禁止声明: ${forbidden}`);
      }
    }
  }

  const appJson = parseJson5(readFileSync(path.join(repoRoot, 'harmony/AppScope/app.json5'), 'utf8'));
  if (appJson?.app?.bundleName !== EXPECTED_BUNDLE_NAME) {
    throw new Error(`app.json5 bundleName 必须为 ${EXPECTED_BUNDLE_NAME}`);
  }

  const buildProfile = parseJson5(readFileSync(path.join(repoRoot, 'harmony/build-profile.json5'), 'utf8'));
  if (!Array.isArray(buildProfile?.app?.signingConfigs) || buildProfile.app.signingConfigs.length !== 0) {
    throw new Error('harmony/build-profile.json5 仓库内 signingConfigs 必须保持为空数组');
  }

  const moduleJson = parseJson5(readFileSync(path.join(repoRoot, 'harmony/entry/src/main/module.json5'), 'utf8'));
  const perms = (moduleJson?.module?.requestPermissions || []).map(item => item.name);
  if (JSON.stringify(perms) !== JSON.stringify(ALLOWED_PERMISSIONS)) {
    throw new Error(`module.json5 权限声明不符: ${JSON.stringify(perms)}`);
  }

  const entryAbility = (moduleJson?.module?.abilities || []).find(item => item.name === 'EntryAbility');
  if (!entryAbility) throw new Error('module.json5 缺少 EntryAbility');
  for (const mode of ['fullscreen', 'split', 'floating']) {
    if (!(entryAbility.supportWindowMode || []).includes(mode)) {
      throw new Error(`EntryAbility 缺少窗口模式支持: ${mode}`);
    }
  }
  const actions = (entryAbility.skills || []).flatMap(item => item.actions || []);
  const uris = (entryAbility.skills || []).flatMap(item => item.uris || []);
  if (!actions.includes('autoloop.intent.OPEN')) {
    throw new Error('EntryAbility 缺少 autoloop.intent.OPEN Want 路由');
  }
  if (!uris.some(u => u.scheme === 'autoloop' && u.host === 'bind')) {
    throw new Error('EntryAbility 缺少 autoloop://bind URI 路由');
  }

  // 编译语法与契约行为自检
  compileArkTsSource(readFileSync(path.join(repoRoot, 'harmony/hvigorfile.ts'), 'utf8'), 'hvigorfile.ts');
  for (const etsRel of REQUIRED_HARMONY_FILES.filter(f => f.endsWith('.ets'))) {
    compileArkTsSource(readFileSync(path.join(repoRoot, etsRel), 'utf8'), etsRel);
  }

  const schemeMod = await importCompiledArkTs(
    readFileSync(path.join(repoRoot, 'harmony/entry/src/main/ets/NomotoSchemeHandler.ets'), 'utf8'),
    'NomotoSchemeHandler.ets',
  );
  const probeRoutes = [
    ['GET', '/api/state'],
    ['GET', '/api/scheduling-sessions'],
    ['POST', '/api/scheduling-sessions'],
    ['GET', '/api/session-plugins'],
    ['GET', '/api/session-plugins/demo/panel-frame'],
    ['GET', '/api/update-check'],
    ['POST', '/api/admin/platform-models/probe'],
    ['GET', '/api/devices'],
    ['POST', '/api/devices'],
    ['GET', '/api/state%2fdevices'],
  ];
  for (const [verb, route] of probeRoutes) {
    if (schemeMod.harmonyDevicePath(verb, route) !== desktopDevicePath(verb, route)) {
      throw new Error(`NomotoSchemeHandler 路由白名单与 desktopDevicePath 不一致: ${verb} ${route}`);
    }
  }
  if (schemeMod.harmonyDevicePath('GET', '/api/devices') !== null) {
    throw new Error('NomotoSchemeHandler 未硬拦截 /api/devices');
  }

  const nativeMod = await importCompiledArkTs(
    readFileSync(path.join(repoRoot, 'harmony/entry/src/main/ets/NativeCapabilities.ets'), 'utf8'),
    'NativeCapabilities.ets',
  );
  if (nativeMod.isTrustedMainFrame({ isMainFrame: false, origin: 'nomoto://console' }) !== false) {
    throw new Error('NativeCapabilities 未拦截非顶层子 frame');
  }
  if (nativeMod.isTrustedMainFrame({ isMainFrame: true, origin: 'null' }) !== false) {
    throw new Error('NativeCapabilities 未拦截无源沙箱 origin');
  }
  if (nativeMod.isTrustedMainFrame({ isMainFrame: true, origin: 'nomoto://console' }) !== true) {
    throw new Error('NativeCapabilities 顶层 nomoto://console 守卫异常');
  }

  return {
    ok: true,
    bundleName: EXPECTED_BUNDLE_NAME,
    permissions: perms,
    checkedFiles: REQUIRED_HARMONY_FILES.length,
  };
}

function findSignedHapFile(dir) {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = findSignedHapFile(full);
      if (nested) return nested;
    } else if (entry.isFile() && entry.name.endsWith('.hap')) {
      return full;
    }
  }
  return null;
}

export async function runBuildHarmony(argv = process.argv.slice(2), { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  let unsignedVerify = false;
  let signingEnvPath = path.join(homedir(), '.config', 'autoloop', 'harmony-signing.env');
  let outDir = path.join(repoRoot, 'hap');
  let jsonMode = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--unsigned-verify') unsignedVerify = true;
    else if (arg === '--json') jsonMode = true;
    else if (arg === '--signing-env' && argv[i + 1]) { signingEnvPath = path.resolve(argv[i + 1]); i += 1; }
    else if (arg === '--out-dir' && argv[i + 1]) { outDir = path.resolve(argv[i + 1]); i += 1; }
  }

  const contractReport = await verifyHarmonyContract({ repoRoot });
  const signingEnv = parseEnvFile(signingEnvPath);
  const p7bFile = signingEnv?.HARMONY_PROFILE_P7B || '';
  const hasRealDeviceProfile = Boolean(p7bFile && existsSync(p7bFile));

  if (unsignedVerify || !hasRealDeviceProfile) {
    const result = {
      ...contractReport,
      mode: 'unsigned-verify',
      status: hasRealDeviceProfile ? 'SIGNING_PROFILE_READY_UNSIGNED_VERIFY' : PENDING_UDID_STATUS,
    };
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      process.stdout.write(`[harmony-verify] bundle=${result.bundleName} files=${result.checkedFiles} status=${result.status}\n`);
    }
    return result;
  }

  const storeFile = signingEnv.HARMONY_STORE_FILE || '';
  const certFile = signingEnv.HARMONY_CERT_FILE || '';
  const keyAlias = signingEnv.HARMONY_KEY_ALIAS || '';
  const storePassword = signingEnv.HARMONY_STORE_PASSWORD || '';
  const keyPassword = signingEnv.HARMONY_KEY_PASSWORD || '';
  if (!existsSync(storeFile) || !existsSync(certFile) || !keyAlias || !storePassword || !keyPassword) {
    throw new Error('harmony-signing.env 缺少完整的签名证书或密钥库配置（HARMONY_STORE_FILE / HARMONY_CERT_FILE / HARMONY_KEY_ALIAS）');
  }

  const hvigorBin = signingEnv.HARMONY_HVIGORW || process.env.HARMONY_HVIGORW || 'hvigorw';
  // 临时构建目录严格落在项目工作区内（禁写 /tmp），用完即删，保持受跟踪 harmony/build-profile.json5 零凭据污染
  const workStageDir = path.join(repoRoot, `.harmony-build-${process.pid}`);
  rmSync(workStageDir, { recursive: true, force: true });
  try {
    cpSync(path.join(repoRoot, 'harmony'), workStageDir, { recursive: true });
    const stagedProfilePath = path.join(workStageDir, 'build-profile.json5');
    const stagedProfile = parseJson5(readFileSync(stagedProfilePath, 'utf8'));
    stagedProfile.app.signingConfigs = [{
      name: 'default',
      type: 'HarmonyOS',
      material: {
        profile: p7bFile,
        storeFile,
        certpath: certFile,
        keyAlias,
        storePassword,
        keyPassword,
        signAlg: 'SHA256withECDSA',
      },
    }];
    writeFileSync(stagedProfilePath, `${JSON.stringify(stagedProfile, null, 2)}\n`, { mode: 0o600 });

    const buildProc = spawnSync(hvigorBin, [
      'assembleHap',
      '--mode', 'module',
      '-p', 'product=default',
      '-p', 'buildMode=release',
      '--no-daemon',
    ], {
      cwd: workStageDir,
      encoding: 'utf8',
    });
    if (buildProc.status !== 0) {
      throw new Error(`hvigorw 打包失败 (exit=${buildProc.status}): ${buildProc.stderr || buildProc.stdout}`);
    }

    const builtHap = findSignedHapFile(path.join(workStageDir, 'entry', 'build'));
    if (!builtHap) {
      throw new Error('hvigorw 执行成功但未在 entry/build 下找到生成的 .hap 产物');
    }

    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const version = String(pkg.version || '2.3.1');
    const hapName = `nomoto-harmony-${version}-arm64.hap`;
    mkdirSync(outDir, { recursive: true });
    const targetHap = path.join(outDir, hapName);
    const targetSha = `${targetHap}.sha256`;
    cpSync(builtHap, targetHap);
    const digest = createHash('sha256').update(readFileSync(targetHap)).digest('hex');
    writeFileSync(targetSha, `${digest}  ${hapName}\n`, 'utf8');

    const result = {
      ...contractReport,
      mode: 'signed-hap',
      status: 'SIGNED_HAP_READY',
      hapPath: targetHap,
      sha256Path: targetSha,
      sha256: digest,
    };
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      process.stdout.write(`[harmony-build] built ${hapName} sha256=${digest}\n`);
    }
    return result;
  } finally {
    rmSync(workStageDir, { recursive: true, force: true });
  }
}

const isDirectCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectCli) {
  runBuildHarmony().catch(err => {
    process.stderr.write(`[harmony-build] ERROR: ${err.message}\n`);
    process.exit(1);
  });
}
