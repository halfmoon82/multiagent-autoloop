// 平台可用性实证探查（#501）：多源证据链 + 三级判定，管理后台与 doctor 共用同一实现。
//
// 证据源（按平台适配，逐条记录，UI 直接展示「依据哪条证据」）：
//   executable        可执行文件：登记绝对路径 / PATH / 常见安装位置回退（fnm、nvm、Homebrew、~/.claude/local…）
//   liveness          存活性：最小真实调用（登录状态检查、--version、ACP initialize）能否执行
//   cli-status        CLI 自带的登录状态（codex login status / claude auth status --json）
//   config-provider   Codex config.toml 的自定义 model_provider 段（API key 鉴权，与 ChatGPT 登录无关）
//   config-credentials 本机登录凭据文件是否存在（只查存在性）
//   env-key           环境变量 key 是否存在（只查存在性，值绝不读取/记录）
//   acp-handshake / acp-models  ACP initialize 握手与最小模型清单
//
// 判定：verified = 有正向鉴权证据；broken = 有负向证据（装不上、起不来、显式未登录）；
// unknown = 证据不足。只有 broken 禁用切换；unknown 可选但带警示与原因文案。
// 成本：结果按 TTL 缓存并复用进行中的探查，不阻塞页面渲染；不调用任何模型。
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { probeAcp } from './acp-probe.mjs';
import { cachedModelCatalog } from './model-catalog.mjs';
import { probeAcpMetadata } from './acp-probe.mjs';

export const NATIVE_USES = new Set(['codex', 'claude']);
export const isAcpUse = use => use === 'acp' || use === 'console-acp';
const AUTH_ARGS = { codex: ['login', 'status'], claude: ['auth', 'status', '--json'] };
export const PROBE_TIMEOUT_MS = 5000;
export const PROBE_CACHE_TTL_MS = { verified: 5 * 60_000, broken: 60_000, unknown: 60_000 };
const MAX_EVIDENCE = 12;
const MAX_DETAIL = 240;

const evidence = {
  positive: (source, detail) => ({ source, outcome: 'positive', detail: String(detail).slice(0, MAX_DETAIL) }),
  negative: (source, detail) => ({ source, outcome: 'negative', detail: String(detail).slice(0, MAX_DETAIL) }),
  neutral: (source, detail) => ({ source, outcome: 'neutral', detail: String(detail).slice(0, MAX_DETAIL) }),
};
const cmdLabel = agent => agent.program || (Array.isArray(agent.command) && agent.command[0]) || agent.use || '(未登记命令)';
const isExecutable = file => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } };
const versionedBins = (root, toBin) => {
  try {
    return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory())
      .map(entry => toBin(path.join(root, entry.name)))
      .filter(dir => { try { return statSync(dir).isDirectory(); } catch { return false; } });
  } catch { return []; }
};

// 常见安装位置回退：launchd 等极简 PATH 下 fnm/Homebrew/官方安装器装的 CLI 不会在 PATH 里。
export function executableSearchDirs(env = process.env) {
  const home = env.HOME || env.USERPROFILE || '';
  const pathDirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const homeDirs = home ? [
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.volta', 'bin'),
    ...versionedBins(path.join(env.FNM_DIR || path.join(home, '.local', 'share', 'fnm'), 'node-versions'), dir => path.join(dir, 'installation', 'bin')),
    ...versionedBins(path.join(home, '.nvm', 'versions', 'node'), dir => path.join(dir, 'bin')),
  ] : [];
  const systemDirs = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  return [...new Set([...pathDirs, ...homeDirs, ...systemDirs])];
}

// npm 同时放置了同名 sh、.cmd 和 .ps1；Node 无 shell 启动必须找到真正的原生程序。
function windowsPrograms(name) {
  if (/\.exe$/i.test(name)) return [name];
  if (!['codex', 'claude', 'git'].includes(name)) return [`${name}.exe`, name];
  const candidates = [`${name}.exe`];
  if (name === 'codex') {
    const triple = `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`;
    for (const dir of ['node_modules/@openai/codex/node_modules', 'node_modules']) {
      const vendor = `${dir}/@openai/codex-win32-${process.arch}/vendor/${triple}`;
      candidates.push(`${vendor}/bin/codex.exe`, `${vendor}/codex/codex.exe`);
    }
  }
  if (name === 'claude') candidates.push('node_modules/@anthropic-ai/claude-code/bin/claude.exe',
    `node_modules/@anthropic-ai/claude-code/node_modules/@anthropic-ai/claude-code-win32-${process.arch}/claude.exe`);
  return candidates;
}

// 探测与实际启动用同一个解析结果：登记了绝对路径就原样用，裸命令先查 PATH 再回退常见安装位置。
export function resolveExecutable(command, env = process.env) {
  const value = String(command || '');
  if (!value) return null;
  if (value.includes(path.sep)) return isExecutable(value) ? { path: value, source: 'command' } : null;
  const pathDirs = new Set((env.PATH || env.Path || '').split(path.delimiter).filter(Boolean));
  const files = process.platform === 'win32' ? windowsPrograms(value) : [value];
  for (const dir of executableSearchDirs(env)) {
    for (const file of files) {
      const candidate = path.join(dir, file);
      if (!isExecutable(candidate)) continue;
      return { path: candidate, source: pathDirs.has(dir) ? 'PATH' : 'fallback' };
    }
  }
  return null;
}

export function antigravityAgent({ env = process.env, worker, resolve = resolveExecutable } = {}) {
  const resolved = resolve('agy', env);
  if (!resolved || !worker) return null;
  return { name: 'Antigravity', worker, use: 'acp', command: [resolved.path, 'acp'], access: 'edit' };
}

const EASYCODE_BIN_RE = /^easycode(?:-acp)?(?:\.(?:js|cjs|mjs|cmd|exe))?$/i;
export function isEasyCodeCommand(command) {
  if (!Array.isArray(command)) return false;
  return command.slice(0, 2).some(part => typeof part === 'string' && EASYCODE_BIN_RE.test(path.basename(part)));
}

export function easycodeAgent({ env = process.env, worker, resolve = resolveExecutable } = {}) {
  const resolved = resolve('easycode', env);
  if (!resolved || !worker) return null;
  // console-acp 标记可写 ACP 开发平台，生成的分档执行者会落到 hub-acp。
  return { name: 'Easy Code', worker, use: 'console-acp', command: [resolved.path, '--acp'], access: 'edit' };
}

function easyCodeCredentialEvidence(env) {
  if (!env.HOME) return { status: 'unknown', evidence: [] };
  const file = path.join(env.HOME, '.easycode-user', 'jwt-token.json');
  if (!existsSync(file)) {
    return { status: 'unauthenticated', evidence: [evidence.negative('config-credentials', '未找到 ~/.easycode-user/jwt-token.json（只查存在性）；请先运行 easycode --login-browser 或 easycode --login 完成登录')] };
  }
  let token;
  try { token = JSON.parse(readFileSync(file, 'utf8')); }
  catch { return { status: 'unknown', evidence: [evidence.neutral('config-credentials', '~/.easycode-user/jwt-token.json 无法解析，登录状态未核实')] }; }
  const hasAccess = typeof token?.accessToken === 'string' && token.accessToken.length > 0;
  const refreshable = typeof token?.refreshToken === 'string' && token.refreshToken.length > 0;
  const expiresAt = Number(token?.expiresAt);
  const fresh = !Number.isFinite(expiresAt) || expiresAt > Date.now();
  if (refreshable || (hasAccess && fresh)) {
    return { status: 'authenticated', evidence: [evidence.positive('config-credentials', '存在 Easy Code 登录凭据 ~/.easycode-user/jwt-token.json（只查有效期，不读取凭据值）')] };
  }
  return { status: 'unauthenticated', evidence: [evidence.negative('config-credentials', '未找到有效 Easy Code 登录凭据或已过期；请重新运行 easycode --login-browser 或 easycode --login 登录')] };
}

const codexHome = env => env.CODEX_HOME || path.join(env.HOME || '', '.codex');
const readText = file => { try { return readFileSync(file, 'utf8'); } catch { return null; } };

// config.toml 里的自定义 model_provider（如 Kimi / cc-switch）：若存在对应 [model_providers.<name>] 段，
// 鉴权由 provider key 承担，`codex login status`（只反映 ChatGPT 登录）的未登录不能作为负向结论（#496 口径）。
export function codexProviderInfo(env = process.env) {
  const toml = readText(path.join(codexHome(env), 'config.toml'));
  if (!toml) return null;
  const provider = toml.match(/^\s*model_provider\s*=\s*"([^"]+)"/m)?.[1];
  if (!provider || provider === 'openai') return null;
  const escaped = provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const section = new RegExp(`^\\s*\\[model_providers\\.${escaped}\\]\\s*$([\\s\\S]*?)(?:^\\s*\\[|$)`, 'm').exec(toml)?.[1];
  if (section === undefined) return null;
  const envKey = /^\s*env_key\s*=\s*"([^"]+)"/m.exec(section)?.[1] || null;
  return { provider, envKey };
}
export function codexHasCustomProvider(env = process.env) { return Boolean(codexProviderInfo(env)); }

export function parseNativeAuthStatus(use, output = '') {
  if (use === 'codex') {
    if (/^not logged in\b/im.test(output)) return 'unauthenticated';
    if (/^logged in\b/im.test(output)) return 'authenticated';
    return 'unknown';
  }
  if (use === 'claude') {
    try {
      const status = JSON.parse(output);
      if (status?.loggedIn === true) return 'authenticated';
      if (status?.loggedIn === false) return 'unauthenticated';
    } catch { /* Unknown CLI output is not authentication evidence. */ }
    return 'unknown';
  }
  return 'unknown';
}

function resolutionEvidence(command, resolved) {
  if (!resolved) return [evidence.negative('executable', `未找到可执行文件 ${command || '(未登记)'}（已查 PATH 与常见安装目录）`)];
  const where = resolved.source === 'command' ? '登记绝对路径' : resolved.source === 'PATH' ? 'PATH 命中' : '常见安装目录回退命中';
  return [evidence.positive('executable', `可执行文件：${resolved.path}（${where}）`)];
}

function baseCapability(agent, resolved) {
  return {
    executable: Boolean(resolved),
    executablePath: resolved?.path || null,
    authStatus: 'unknown',
    sessionAdapter: NATIVE_USES.has(agent.use) ? 'native' : isAcpUse(agent.use) ? 'unknown' : null,
    verdict: 'unknown',
    evidence: [],
  };
}

const wantsProviderEvidence = source => ['config-provider', 'config-credentials', 'env-key'].includes(source);

function addConfigEvidence(use, capability, list, env) {
  if (use === 'codex') {
    const info = codexProviderInfo(env);
    if (info) {
      list.push(evidence.positive('config-provider', `config.toml 声明自定义 model_provider「${info.provider}」（按 provider key 鉴权，与 ChatGPT 登录无关）`));
      if (info.envKey) {
        list.push(env[info.envKey]
          ? evidence.positive('env-key', `provider 声明的环境变量 ${info.envKey} 已设置（只查存在性，不读取值）`)
          : evidence.neutral('env-key', `provider 声明的环境变量 ${info.envKey} 未设置`));
      }
    }
    if (env.HOME || env.CODEX_HOME) {
      const authFile = path.join(codexHome(env), 'auth.json');
      if (existsSync(authFile)) list.push(evidence.positive('config-credentials', '存在 Codex 登录凭据文件 auth.json（只查存在性）'));
    }
  } else if (use === 'claude') {
    if (env.HOME && existsSync(path.join(env.HOME, '.claude', '.credentials.json'))) {
      list.push(evidence.positive('config-credentials', '存在 ~/.claude/.credentials.json（只查存在性）'));
    }
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
      if (env[name]) list.push(evidence.positive('env-key', `环境变量 ${name} 已设置（只查存在性，不读取值）`));
    }
  }
  if (list.some(item => item.outcome === 'positive' && wantsProviderEvidence(item.source))) capability.authStatus = 'authenticated';
}

const spawnDenied = error => error && ['ENOENT', 'EACCES', 'EPERM'].includes(error.code);

// 把一次真实调用归一化成：进程起不来 / 超时 / 退出码 / 输出。
function normalizeCall({ error, exitCode, output }) {
  return { spawnError: spawnDenied(error) ? error : null, timedOut: Boolean(error?.killed || error?.code === 'ETIMEDOUT'), exitCode: typeof exitCode === 'number' ? exitCode : null, output: output || '' };
}

function addLiveness(list, call, command) {
  if (call.spawnError) { list.push(evidence.negative('liveness', `进程无法启动：${call.spawnError.code}（${command}）`)); return false; }
  if (call.timedOut) { list.push(evidence.neutral('liveness', `最小真实调用超时（${PROBE_TIMEOUT_MS}ms）`)); return true; }
  if (call.exitCode === 127 || /command not found|No such file or directory/i.test(call.output)) {
    list.push(evidence.negative('liveness', `进程无法启动：包装脚本内命令未找到（exit ${call.exitCode ?? '?'}）`));
    return false;
  }
  return true;
}

function evaluateNative(use, call, capability, list, env, command) {
  if (!addLiveness(list, call, command)) return;
  list.push(call.exitCode === 0
    ? evidence.positive('liveness', `${AUTH_ARGS[use].join(' ')} 正常执行`)
    : evidence.neutral('liveness', `登录状态检查退出码 ${call.exitCode ?? '?'}，仅按输出判定`));
  const status = parseNativeAuthStatus(use, call.output);
  if (status === 'authenticated') {
    capability.authStatus = 'authenticated';
    list.push(evidence.positive('cli-status', use === 'codex' ? 'codex login status：已登录' : 'claude auth status：loggedIn=true'));
    return;
  }
  if (status === 'unauthenticated') {
    capability.authStatus = 'unauthenticated';
    list.push(evidence.negative('cli-status', use === 'codex' ? 'codex login status：未登录（只反映 ChatGPT 账号登录）' : 'claude auth status：loggedIn=false'));
  } else {
    list.push(evidence.neutral('cli-status', '登录状态输出无法识别'));
  }
  addConfigEvidence(use, capability, list, env);
}

function evaluateLivenessOnly(call, list, command) {
  if (!addLiveness(list, call, command)) return;
  if (call.exitCode === 0) list.push(evidence.positive('liveness', '--version 正常执行'));
  else if (!call.timedOut) list.push(evidence.neutral('liveness', `--version 退出码 ${call.exitCode ?? '?'}，进程可启动`));
}

export function finalizeCapability(capability, agent) {
  const negativeSources = new Set(capability.evidence.filter(item => item.outcome === 'negative').map(item => item.source));
  const adapterOk = !isAcpUse(agent.use) || capability.sessionAdapter === 'verified-acp';
  capability.verdict = capability.executable === false || negativeSources.has('liveness') || capability.authStatus === 'unauthenticated'
    ? 'broken'
    : capability.authStatus === 'authenticated' && adapterOk ? 'verified' : 'unknown';
  if (capability.evidence.length > MAX_EVIDENCE) capability.evidence = capability.evidence.slice(0, MAX_EVIDENCE);
  return capability;
}

// 未携带 verdict 的探查结果（如既有注入/同步实现）按同一口径推导三级判定。
export function verdictOf(agent, capability = {}) {
  if (capability.verdict) return capability.verdict;
  if (capability.executable === false) return 'broken';
  if (capability.authStatus === 'unauthenticated') return 'broken';
  const adapterOk = !isAcpUse(agent.use) || capability.sessionAdapter === 'verified-acp';
  return capability.authStatus === 'authenticated' && adapterOk ? 'verified' : 'unknown';
}

// 同步探查：供 readPlatformModels 的同步路径使用。ACP 握手是异步协议，这里只做到可执行文件与 CLI 状态。
export function probePlatformSync(agent, { env = process.env } = {}) {
  const command = cmdLabel(agent);
  const resolved = resolveExecutable(command, env);
  const capability = baseCapability(agent, resolved);
  capability.evidence = resolutionEvidence(command, resolved);
  if (resolved && NATIVE_USES.has(agent.use)) {
    const result = spawnSync(resolved.path, AUTH_ARGS[agent.use], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exitCode = result.error ? (typeof result.error.code === 'number' ? result.error.code : null) : (typeof result.status === 'number' ? result.status : null);
    evaluateNative(agent.use, normalizeCall({ error: result.error, exitCode, output: [result.stdout, result.stderr].filter(Boolean).join('\n') }), capability, capability.evidence, env, resolved.path);
  } else if (resolved && !isAcpUse(agent.use)) {
    const result = spawnSync(resolved.path, ['--version'], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exitCode = result.error ? (typeof result.error.code === 'number' ? result.error.code : null) : (typeof result.status === 'number' ? result.status : null);
    evaluateLivenessOnly(normalizeCall({ error: result.error, exitCode, output: [result.stdout, result.stderr].filter(Boolean).join('\n') }), capability.evidence, resolved.path);
  }
  return finalizeCapability(capability, agent);
}

const runCli = (command, args, env, timeoutMs = PROBE_TIMEOUT_MS) => new Promise(resolve => {
  execFile(command, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] }, (error, stdout, stderr) => {
    const exitCode = typeof error?.code === 'number' ? error.code : error ? null : 0;
    resolve(normalizeCall({ error, exitCode, output: [stdout, stderr].filter(Boolean).join('\n') }));
  });
});

const cache = new Map();
export function clearProbeCache() { cache.clear(); }

// 探查结论依赖整个 env（provider 声明的 env_key、API key 存在性等）；env 只以 sha256 摘要进缓存键，不落明文。
const envDigest = env => createHash('sha256').update(JSON.stringify(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))).digest('hex').slice(0, 32);

function cacheKey(agent, command, resolved, env, models) {
  let fingerprint = '';
  if (resolved) { try { const stat = statSync(resolved.path); fingerprint = `${stat.mtimeMs}:${stat.size}`; } catch { /* 文件刚被替换：按路径缓存 */ } }
  return JSON.stringify([agent.use, command, resolved?.path || null, fingerprint, envDigest(env), models?.length || 0]);
}

// 异步探查（管理后台 / doctor）：并行执行、TTL 缓存、复用进行中的同一探查，不阻塞页面渲染。
export async function probePlatform(agent, { env = process.env, acp = probeAcp, models, ttlMs = null, now = Date.now } = {}) {
  const command = cmdLabel(agent);
  const resolved = resolveExecutable(command, env);
  const catalogModels = isAcpUse(agent.use) ? (models !== undefined ? models : cachedModelCatalog(agent) || null) : null;
  const key = cacheKey(agent, command, resolved, env, catalogModels);
  const hit = cache.get(key);
  const ttl = ttlMs ?? PROBE_CACHE_TTL_MS[hit?.capability?.verdict] ?? 60_000;
  if (hit?.capability && now() - hit.at < ttl) return hit.capability;
  if (hit?.pending) return hit.pending;

  const entry = { at: now(), pending: null, capability: null };
  entry.pending = (async () => {
    const capability = baseCapability(agent, resolved);
    capability.evidence = resolutionEvidence(command, resolved);
    if (resolved) {
      if (NATIVE_USES.has(agent.use)) {
        evaluateNative(agent.use, await runCli(resolved.path, AUTH_ARGS[agent.use], env), capability, capability.evidence, env, resolved.path);
      } else if (isAcpUse(agent.use)) {
        // ACP 服务的 --version 只是存活探测（有的 ACP 程序会因此进入服务模式），超时按中性记录，交给握手定性。
        evaluateLivenessOnly(await runCli(resolved.path, ['--version'], env, 1200), capability.evidence, resolved.path);
        // 与真实启动同一命令、同一 env：command 里带 --acp 等参数，探测不自行改写。
        const acpCommand = Array.isArray(agent.command) && agent.command.length ? agent.command : [resolved.path];
        const basename = path.basename(resolved.path);
        const antigravity = basename === 'agy' || basename === 'agy.exe';
        const isCodeBuddy = /^codebuddy(?:\.exe)?$/i.test(basename);
        const easycode = isEasyCodeCommand(agent.command || acpCommand);
        // 仅对需要 session/new 判定的宿主（agy、codebuddy、easycode）在默认探测下读取会话元数据，避免通用假 ACP 在测试里等 session/new 超时。
        const metadata = antigravity || easycode || (acp === probeAcp && isCodeBuddy) ? await probeAcpMetadata(acpCommand, { env, fresh: ttlMs === 0 || easycode }) : null;
        const adapter = metadata?.sessionAdapter || await acp(acpCommand, { env });
        if (adapter === 'verified-acp') {
          capability.sessionAdapter = 'verified-acp';
          capability.evidence.push(evidence.positive('acp-handshake', 'ACP initialize 握手成功'));
          capability.acpModes = (metadata?.session?.configOptions || []).filter(option => typeof option.id === 'string' && Array.isArray(option.options))
            .map(option => ({ configId: option.id, values: option.options.filter(item => typeof item.value === 'string').map(item => item.value) }));
          if (easycode && Array.isArray(metadata?.session?.modes?.availableModes)) {
            capability.acpModes = [...(capability.acpModes || []), { configId: 'mode', values: metadata.session.modes.availableModes.map(item => item.id).filter(Boolean) }];
          }
          if (catalogModels?.length || metadata?.session?.models?.availableModels?.length) capability.evidence.push(evidence.positive('acp-models', `ACP 模型清单返回 ${catalogModels?.length || metadata.session.models.availableModels.length} 个模型`));
          if (easycode) {
            const credential = easyCodeCredentialEvidence(env);
            capability.authStatus = credential.status;
            capability.evidence.push(...credential.evidence);
            const reported = metadata?.session?.models?.availableModels || [];
            if (capability.authStatus !== 'authenticated' && reported.some(item => typeof item?.modelId === 'string' && item.modelId !== 'auto')) {
              capability.authStatus = 'authenticated';
              capability.evidence.push(evidence.positive('acp-models', 'Easy Code ACP 已返回非 auto 模型（据此判定登录可用）'));
            }
          } else capability.authStatus = metadata?.authStatus || (catalogModels?.length ? 'authenticated' : 'unknown');
          if (capability.authStatus === 'unauthenticated' && !capability.evidence.some(item => item.outcome === 'negative' && /登录/.test(item.detail))) {
            capability.evidence.push(evidence.negative('cli-status', isCodeBuddy
              ? 'ACP 明确要求先完成登录（session/new 返回 Authentication required；若已扫码登录仍报错，请检查是否运行在沙盒或受限权限下）'
              : 'ACP 明确要求先完成登录'));
          }
        } else {
          capability.authStatus = metadata?.authStatus || 'unknown';
          if (capability.authStatus === 'unauthenticated') capability.evidence.push(evidence.negative('cli-status', 'ACP 明确要求先完成登录'));
          else capability.evidence.push(evidence.neutral('acp-handshake', 'ACP 握手未通过（未返回有效 initialize 结果）'));
        }
      } else {
        evaluateLivenessOnly(await runCli(resolved.path, ['--version'], env), capability.evidence, resolved.path);
      }
    }
    entry.capability = finalizeCapability(capability, agent);
    entry.at = now();
    entry.pending = null;
    return entry.capability;
  })().catch(error => { cache.delete(key); throw error; });
  cache.set(key, entry);
  if (cache.size > 64) cache.delete(cache.keys().next().value);
  return entry.pending;
}
