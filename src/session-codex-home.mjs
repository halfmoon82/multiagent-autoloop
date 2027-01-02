// 控制台派生 ACP 会话专用 CODEX_HOME。
// 背景：会话曾继承用户全局 ~/.codex/config.toml 的 approval_policy="never"，旁路控制台权限门。
// 做法：每次启动会话前重写 <home>/config.toml（不信任残留内容）：强制 approval_policy="on-request"，
// 只从用户配置白名单继承模型/供应商段；hooks（notify）、MCP、项目信任、沙箱/审批相关项一律不继承。
import { chmodSync, constants as fsConstants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const INHERITED_KEYS = new Set([
  'model', 'model_provider', 'model_reasoning_effort', 'model_reasoning_summary', 'model_verbosity',
  'model_context_window', 'model_auto_compact_token_limit', 'model_catalog_json', 'web_search', 'preferred_auth_method',
  'cli_auth_credentials_store', 'chatgpt_base_url', 'openai_base_url', 'forced_login_method', 'forced_chatgpt_workspace_id',
]);
// 取舍：model_providers.* 整段继承，可能带内联敏感头（如 api key）；专用配置文件 0600、目录 0700、位于控制台数据目录，不进 git。
const INHERITED_TABLE = /^model_providers(\.|$)/;

// 把 TOML 文本切成语句（顶层键值或表头），多行数组/内联表/多行字符串并入同一语句，避免续行被误判成顶层键。
export function splitTomlStatements(text) {
  const statements = [];
  let current = null;
  let depth = 0; let multiline = null;
  for (const raw of String(text).split(/\r?\n/)) {
    if (current === null) { current = [raw]; depth = 0; } else current.push(raw);
    const isHeader = current.length === 1 && /^\s*\[/.test(raw);
    let quote = null;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (multiline) {
        if (raw.startsWith(multiline, i)) { multiline = null; i += 2; }
        else if (multiline === '"""' && ch === '\\') i += 1;
      } else if (quote) {
        if (quote === '"' && ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (raw.startsWith('"""', i) || raw.startsWith("'''", i)) { multiline = raw.slice(i, i + 3); i += 2; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '#') break;
      else if (!isHeader && (ch === '[' || ch === '{')) depth += 1;
      else if (!isHeader && (ch === ']' || ch === '}')) depth -= 1;
    }
    if (depth <= 0 && !multiline) { statements.push(current.join('\n')); current = null; }
  }
  if (current) statements.push(current.join('\n'));
  return statements;
}

export function mergeInheritedConfig(userToml) {
  const kept = [];
  let section = null; // null=顶层；否则为当前表名
  let keepSection = false;
  for (const statement of splitTomlStatements(userToml)) {
    const first = statement.split('\n')[0].trim();
    const header = first.match(/^\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/);
    if (header && !first.includes('=')) {
      section = header[1];
      keepSection = !first.startsWith('[[') && INHERITED_TABLE.test(section.replace(/"/g, ''));
      if (keepSection) kept.push(statement);
      continue;
    }
    if (section === null) {
      const key = first.match(/^([A-Za-z0-9_-]+)\s*=/)?.[1];
      if (key && INHERITED_KEYS.has(key)) kept.push(statement);
    } else if (keepSection) kept.push(statement);
  }
  return kept.join('\n');
}

const CONSOLE_MANAGED_HEADER_PREFIX = '# 由控制台生成，每次开会话前重写';

function isConsoleManagedOrExcludedHome(candidate, excludeDir) {
  if (!candidate) return false;
  const resolved = path.resolve(String(candidate));
  if (excludeDir) {
    const excluded = path.resolve(String(excludeDir));
    if (resolved === excluded || resolved.startsWith(`${excluded}${path.sep}`)) return true;
  }
  try {
    return readFileSync(path.join(resolved, 'config.toml'), 'utf8').startsWith(CONSOLE_MANAGED_HEADER_PREFIX);
  } catch {
    return false;
  }
}

export function defaultUserCodexHome(env = process.env, { home = null, excludeDir = null } = {}) {
  if (env.CODEX_HOME_USER) return env.CODEX_HOME_USER;
  if (env.CODEX_HOME && !isConsoleManagedOrExcludedHome(env.CODEX_HOME, excludeDir)) return env.CODEX_HOME;
  return path.join(home || env.HOME || os.homedir(), '.codex');
}

function hasSessionRecord(directory, sessionId, depth = 0) {
  if (depth > 4) return false;
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (hasSessionRecord(full, sessionId, depth + 1)) return true;
    } else if (entry.isFile() && entry.name.includes(sessionId)) {
      return true;
    }
  }
  return false;
}

// Legacy model-specific homes are still needed for worker resume after the per-session layout was introduced.
export function findLegacyCodexHome({ codexHomeDir, sessionId } = {}) {
  if (!codexHomeDir || !sessionId) return null;
  const root = path.resolve(codexHomeDir);
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.startsWith('model-')) continue;
    const candidate = path.join(root, entry.name);
    if (hasSessionRecord(path.join(candidate, 'sessions'), String(sessionId))) return candidate;
  }
  return null;
}

// #1621：老会话 resume 时，线程 rollout 可能仍留在用户主 CODEX_HOME（sessions / archived_sessions），
// 而共享 codex-home/sessions 缺失（12-31 起 sessions 软链指向共享库后旧 rollout 不在新库）。
// 按文件名含 sessionId 在用户主库两目录下递归查找，命中则按原相对路径（YYYY/MM/DD/…）复制进共享库。
function copySessionRollouts({ sourceRoot, storeRoot, sessionId }) {
  if (!sourceRoot || !storeRoot || !sessionId) return 0;
  let entries;
  try { entries = readdirSync(sourceRoot, { withFileTypes: true }); } catch { return 0; }
  let moved = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const source = path.join(sourceRoot, entry.name);
    if (entry.isDirectory()) {
      moved += copySessionRollouts({ sourceRoot: source, storeRoot: path.join(storeRoot, entry.name), sessionId });
    } else if (entry.isFile() && entry.name.includes(sessionId)) {
      const dest = path.join(storeRoot, entry.name);
      if (existsSync(dest)) continue;
      mkdirSync(storeRoot, { recursive: true, mode: 0o700 });
      // 临时文件 + 0600 + linkSync 原子不覆盖落位：并发或中途退出既不会留半截 rollout，也不会覆盖既有文件。
      const tmp = `${dest}.${randomUUID()}.tmp`;
      let placed = false;
      try {
        copyFileSync(source, tmp, fsConstants.COPYFILE_EXCL);
        chmodSync(tmp, 0o600);
        try {
          linkSync(tmp, dest);
          placed = true;
        } catch (linkError) {
          if (linkError?.code === 'EEXIST') continue;
          if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes(linkError?.code)) throw linkError;
          if (existsSync(dest)) continue;
          renameSync(tmp, dest);
          placed = true;
        }
      } catch {
        continue;
      } finally {
        try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
      }
      if (placed) moved += 1;
    }
  }
  return moved;
}

export function migrateUserCodexSessions({ userCodexHome, sessionStoreDir, sessionId } = {}) {
  if (!userCodexHome || !sessionStoreDir || !sessionId) return 0;
  const store = path.resolve(sessionStoreDir);
  let moved = 0;
  for (const name of ['sessions', 'archived_sessions']) {
    moved += copySessionRollouts({ sourceRoot: path.join(path.resolve(userCodexHome), name), storeRoot: path.join(store, name), sessionId });
  }
  return moved;
}

// 返回专用 CODEX_HOME 绝对路径；任何一步失败都抛错，由调用方拒绝启动（不回退全局配置）。
export function prepareSessionCodexHome({ targetDir, userCodexHome = defaultUserCodexHome(), model = null, sessionStoreDir = null } = {}) {
  if (!targetDir) throw new Error('未指定会话专用 CODEX_HOME 目录');
  const target = path.resolve(targetDir);
  // 预置软链可能指向 ~/.codex，随后的重写/删凭据会波及用户全局配置：软链一律拒绝启动。
  let existing = null;
  try { existing = lstatSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing?.isSymbolicLink()) throw new Error(`会话专用 CODEX_HOME 不能是符号链接：${target}`);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  // Isolated configs still share console-owned rollouts so native resume survives a new launch.
  if (sessionStoreDir && path.resolve(sessionStoreDir) !== target) {
    for (const name of ['sessions', 'archived_sessions']) {
      const source = path.join(path.resolve(sessionStoreDir), name);
      try { if (lstatSync(source).isSymbolicLink()) throw new Error('会话历史目录不能是符号链接'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      mkdirSync(source, { recursive: true, mode: 0o700 });
      const link = path.join(target, name);
      try { symlinkSync(source, link, process.platform === 'win32' ? 'junction' : 'dir'); }
      catch (error) { if (error.code !== 'EEXIST' || realpathSync(link) !== realpathSync(source)) throw error; }
    }
  }
  let userToml = '';
  try { userToml = readFileSync(path.join(userCodexHome, 'config.toml'), 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  let inherited = mergeInheritedConfig(userToml);
  // 管理后台为本类会话选定的档位模型：替换继承来的顶层 model（模型名已在 platform-models 校验为安全字符）。
  if (model) {
    if (!/^[A-Za-z0-9][\w.:/@+-]{0,99}$/.test(String(model))) throw new Error(`会话模型名不合法：${model}`);
    // TOML：表头之后的键属于该表，只能去掉/插入顶层（首个表头之前）的 model。
    const statements = splitTomlStatements(inherited);
    let topLevel = true;
    const kept = statements.filter(statement => {
      const first = statement.split('\n')[0].trim();
      if (/^\[/.test(first) && !first.includes('=')) topLevel = false;
      return !(topLevel && /^model\s*=/.test(first));
    });
    inherited = [`model = "${model}"`, ...kept].join('\n');
  }
  const content = [
    '# 由控制台生成，每次开会话前重写，请勿手改（改动会被覆盖）。',
    '# 权限由控制台 #decidePermission 裁定：审批请求必须回到控制台，不继承用户全局 approval_policy。',
    'approval_policy = "on-request"',
    'sandbox_mode = "workspace-write"',
    inherited,
    '',
    '[sandbox_workspace_write]',
    'network_access = true',
    '',
  ].join('\n');
  // 先写临时文件再原子替换，避免会话读到半截配置
  const temp = path.join(target, `config.toml.${randomUUID()}.tmp`);
  writeFileSync(temp, content, { mode: 0o600 });
  renameSync(temp, path.join(target, 'config.toml'));
  // 凭证沿用用户登录态：软链而非复制，避免复制出第二份密钥；防止 userCodexHome 误指当前 target 造成自指 ELOOP。
  const authSource = path.join(userCodexHome, 'auth.json');
  const authLink = path.join(target, 'auth.json');
  if (path.resolve(authSource) !== path.resolve(authLink) && existsSync(authSource)) {
    let resolvedAuth = path.resolve(authSource);
    try { resolvedAuth = realpathSync(authSource); } catch { /* keep resolved path */ }
    if (resolvedAuth !== path.resolve(authLink)) {
      const authTemp = `${authLink}.${randomUUID()}.tmp`;
      try { symlinkSync(resolvedAuth, authTemp); renameSync(authTemp, authLink); }
      finally { rmSync(authTemp, { force: true }); }
    }
  }
  try { chmodSync(target, 0o700); } catch { /* 非致命 */ }
  return target;
}
