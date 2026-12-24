// 控制台「新建项目」：在项目根目录下建文件夹 → git init → 初始提交 → gh 创建所选可见性的远端 → 关联 origin → 首次推送。
// 失败按类型分类：validation（名称非法，400）/ local（本地失败，已清理新建目录）/ remote（远端失败，保留本地并可重试关联）。
// Git 一律走 git-safe 的 hardened 执行器；远端创建走 gh CLI 既有登录态，不读取、不保存任何 token。
import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createGitRunner } from './git-safe.mjs';
import { renderAgentsMd } from './agents-md-template.mjs';
import { dagEventType } from './dag-routing.mjs';
import { prChainEventType } from './pr-review-chain.mjs';

const execFileAsync = promisify(execFile);

// 默认放在当前用户主目录下，不写死任何机器的路径；需要别处时在 config.json 设置绝对路径 projectsRoot。
export const DEFAULT_PROJECTS_ROOT = path.join(homedir(), 'Projects');
const NAME_PATTERN = /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u;
const REMOTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_NAME_LENGTH = 100; // GitHub 仓库名上限
const GH_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const INITIAL_MESSAGE = 'chore: 初始提交（控制台新建项目）';
// 全局 git 配置被 hardened 执行器屏蔽，初始提交必须自带身份，不依赖本机 user.name/email。
const COMMIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Autoloop Console', GIT_AUTHOR_EMAIL: 'autoloop-console@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Autoloop Console', GIT_COMMITTER_EMAIL: 'autoloop-console@users.noreply.github.com',
};

export class ProjectCreateError extends Error {
  constructor(kind, code, message, { status, retryable = false, project = null, visibility = undefined } = {}) {
    super(message);
    this.name = 'ProjectCreateError';
    this.kind = kind;
    this.code = code;
    this.status = status ?? (kind === 'validation' ? 400 : kind === 'remote' ? 502 : 500);
    this.retryable = retryable;
    this.project = project;
    if (visibility !== undefined) this.visibility = visibility;
  }
}

export function isProjectName(name) {
  return typeof name === 'string' && name.length <= MAX_NAME_LENGTH && NAME_PATTERN.test(name);
}
export function isRemoteRepoName(name) {
  return typeof name === 'string' && name.length <= MAX_NAME_LENGTH && REMOTE_NAME_PATTERN.test(name) && !/\.git$/i.test(name);
}
// Older clients omit localOnly but specify remote fields when submitting a GitHub form.
export function projectCreationModeMatches({ localOnly: requested, remoteName, visibility }, localOnly) {
  if (requested !== undefined) return requested === localOnly;
  return !localOnly || (remoteName === undefined && visibility === undefined);
}

function assertName(name) {
  if (!isProjectName(name)) throw new ProjectCreateError('validation', 'invalid-name', '名称仅支持字母、数字与中划线，不能以中划线开头结尾（最长 100 个字符）');
}
function remoteOptions(name, remoteName, visibility) {
  const remote = remoteName === undefined ? name : remoteName;
  if (!isRemoteRepoName(remote)) throw new ProjectCreateError('validation', 'invalid-remote-name', 'GitHub 仓库名称仅支持英文字母、数字、点、下划线及中划线，须以字母或数字开头且不能以 .git 结尾');
  if (!['private', 'public'].includes(visibility)) throw new ProjectCreateError('validation', 'invalid-visibility', '请选择私有或公开仓库');
  return { remoteName: remote, visibility };
}

// 事件路由按目录名生成 ASCII 段：纯中文或仅大小写不同的名字会与已有项目撞成同一事件类型，派发会落到对方规则，建目录前拒绝。
function assertRouteFree(name, existingProjects) {
  const types = project => [dagEventType(project, 'dev'), prChainEventType(project, 'review')];
  const mine = types(name);
  const clash = existingProjects.find(project => path.basename(String(project)) !== name && types(project).some(type => mine.includes(type)));
  if (clash) throw new ProjectCreateError('validation', 'route-conflict', `项目名「${name}」与已有项目「${path.basename(String(clash))}」的调度路由重名，请改用含不同英文字母或数字的名称`, { status: 409 });
}

/** 预览：只做字符串拼接，不触碰文件系统（真实路径以创建时 realpath 为准）。 */
export function previewProject({ name, root = DEFAULT_PROJECTS_ROOT } = {}) {
  return { name, path: path.join(root, name) };
}

const defaultGit = createGitRunner();
// 推送需要用户已配置的凭据助手（gh auth setup-git）：仅这一步放行真实的全局 git 配置，hooks 仍被 hardened 参数禁用。
const pushEnv = () => (process.env.HOME ? { GIT_CONFIG_GLOBAL: path.join(process.env.HOME, '.gitconfig') } : {});

export async function defaultGh(args, { cwd } = {}) {
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: process.env.HOME || tmpdir(), TMPDIR: process.env.TMPDIR || tmpdir(), LANG: process.env.LANG };
  for (const key of ['GH_CONFIG_DIR', 'GH_HOST']) if (process.env[key]) env[key] = process.env[key];
  const { stdout } = await execFileAsync('gh', args, { cwd, env, timeout: 60000, maxBuffer: 1024 * 1024 });
  return stdout;
}

// 同进程内同名串行化；跨进程由 mkdir 的原子「已存在」判断兜底。
const inFlight = new Set();
async function withLock(key, fn) {
  if (inFlight.has(key)) throw new ProjectCreateError('local', 'busy', '同名项目正在创建中，请稍后再试', { status: 409 });
  inFlight.add(key);
  try { return await fn(); } finally { inFlight.delete(key); }
}

function errorText(error) { return `${error?.stderr || ''}\n${error?.message || ''}`; }

function classifyRemote(error, project) {
  const text = errorText(error);
  const keep = '本地仓库已建好并保留，修复后可重试关联，不会重复建本地目录。';
  const options = { retryable: true, project };
  if (error?.code === 'ENOENT') return new ProjectCreateError('remote', 'gh-missing', `远端创建失败：本机未安装 gh 命令行工具。${keep}`, options);
  if (/already exists|name already|Name already/i.test(text)) return new ProjectCreateError('remote', 'remote-exists', `远端创建失败：GitHub 上已有同名仓库。${keep}`, options);
  if (/auth login|not logged|authentication|GH_TOKEN|HTTP 401|bad credentials/i.test(text)) return new ProjectCreateError('remote', 'gh-not-logged-in', `远端创建失败：gh 未登录。${keep}`, options);
  return new ProjectCreateError('remote', 'remote-failed', `远端创建失败：${text.replace(/\s+/g, ' ').trim().slice(0, 200) || '未知错误'}。${keep}`, options);
}
function classifyPush(error, project) {
  const detail = errorText(error).replace(/\s+/g, ' ').trim().slice(0, 200) || '未知错误';
  return new ProjectCreateError('remote', 'push-failed', `首次推送失败：${detail}。本地仓库已保留，修复后可重试关联。`, { retryable: true, project });
}
function classifyVisibilityCheck(error, project) {
  const detail = errorText(error).replace(/\s+/g, ' ').trim().slice(0, 200) || '未知错误';
  return new ProjectCreateError('remote', 'visibility-check-failed', `远端可见性核验失败（已中止推送）：${detail}。本地仓库已建好并保留，修复后可重试关联，不会重复建本地目录。`, { retryable: true, project });
}
function parseVisibility(stdout) {
  let parsed;
  try { parsed = JSON.parse(String(stdout || '').trim()); }
  catch { return null; }
  const value = typeof parsed?.visibility === 'string' ? parsed.visibility.trim().toUpperCase() : '';
  return value || null;
}
function repoViewArgs(repoUrl) {
  const slug = repoUrl && GH_URL.test(repoUrl) ? repoUrl.slice('https://github.com/'.length) : null;
  return slug ? ['repo', 'view', slug, '--json', 'visibility'] : ['repo', 'view', '--json', 'visibility'];
}
async function verifyRemoteVisibility({ gh, repoUrl, target, project, expectedVisibility }) {
  let output;
  try { output = await gh(repoViewArgs(repoUrl), { cwd: target }); }
  catch (error) { throw classifyVisibilityCheck(error, project); }
  const visibility = parseVisibility(output);
  if (!visibility) throw new ProjectCreateError('remote', 'visibility-check-failed', '远端可见性核验失败（已中止推送）：无法解析 gh 返回的 visibility 字段。本地仓库已建好并保留，修复后可重试关联，不会重复建本地目录。', { retryable: true, project });
  if (visibility !== expectedVisibility) {
    throw new ProjectCreateError('remote', expectedVisibility === 'PRIVATE' ? 'remote-not-private' : 'remote-visibility-mismatch', `远端仓库实际可见性为 ${visibility}（要求 ${expectedVisibility}），已中止推送。本地仓库已建好并保留，请核实远端可见性后重试关联。`, { retryable: true, project, visibility });
  }
  return visibility;
}

function resolveRoot(root, { create }) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new ProjectCreateError('local', 'root-unavailable', '项目根目录配置无效（需为绝对路径）', { status: 500 });
  try {
    if (create) mkdirSync(root, { recursive: true });
    return realpathSync(root);
  } catch (error) {
    if (!create && error?.code === 'ENOENT') throw new ProjectCreateError('local', 'not-found', '项目根目录不存在', { status: 404 });
    throw new ProjectCreateError('local', 'root-unavailable', `项目根目录不可用：${error?.code || error?.message}`, { status: 500 });
  }
}
const inside = (root, file) => file.startsWith(`${root}${path.sep}`);

async function currentBranch(git, target) {
  return String(await git(target, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() || 'main';
}

async function remoteUrlOf(git, target) {
  try {
    const url = String(await git(target, ['remote', 'get-url', 'origin'])).trim().replace(/\.git$/, '');
    return GH_URL.test(url) ? url : null;
  } catch { return null; }
}

/** gh 创建远端并关联 origin（origin 已存在则跳过创建）→ 核验可见性 → 首次推送。幂等：重复调用只补缺的步骤。 */
async function linkRemote({ target, name, remoteName, visibility, gh, git }) {
  const project = { name, path: target };
  let hasOrigin = true;
  try { await git(target, ['remote', 'get-url', 'origin']); } catch { hasOrigin = false; }
  let url = null;
  if (!hasOrigin) {
    let output;
    try { output = await gh(['repo', 'create', remoteName, `--${visibility}`, '--source', target, '--remote', 'origin'], { cwd: target }); }
    catch (error) { throw classifyRemote(error, project); }
    const printed = String(output || '').trim().split(/\s+/).find(item => GH_URL.test(item.replace(/\.git$/, '')));
    url = printed ? printed.replace(/\.git$/, '') : null;
  }
  const repoUrl = url || await remoteUrlOf(git, target);
  const actualVisibility = await verifyRemoteVisibility({ gh, repoUrl, target, project, expectedVisibility: visibility.toUpperCase() });
  try { await git(target, ['push', '-u', 'origin', await currentBranch(git, target)], pushEnv()); }
  catch (error) { throw classifyPush(error, project); }
  return { name, path: target, visibility: actualVisibility, remote: { url: repoUrl, visibility: actualVisibility } };
}

async function localSteps({ target, name, git, agentsMd, directDeploy, localOnly }) {
  await git(target, ['init', '-b', 'main']);
  writeFileSync(path.join(target, 'README.md'), `# ${name}\n`);
  const files = ['README.md'];
  // 可选：将适用的架构与 Git 工作规则加入初始提交。
  if (agentsMd) {
    writeFileSync(path.join(target, 'AGENTS.md'), renderAgentsMd({ name, directDeploy, localOnly }));
    files.push('AGENTS.md');
  }
  await git(target, ['add', '--', ...files]);
  await git(target, ['commit', '-m', INITIAL_MESSAGE], COMMIT_IDENTITY);
}

// agentsMd / directDeploy / localOnly 必须是严格布尔 true 才生效；directDeploy 只在 agentsMd 开启时有意义，否则忽略。
// localOnly=true 时完全跳过远端（不校验远端名/可见性、不调用 gh、不建 origin），只走本地初始化并返回 remote:null。
export async function createProject({ name, remoteName, visibility = 'private', root = DEFAULT_PROJECTS_ROOT, gh = defaultGh, git = defaultGit, agentsMd = false, directDeploy = false, localOnly = false, existingProjects = [] } = {}) {
  assertName(name);
  localOnly = localOnly === true;
  if (!localOnly) ({ remoteName, visibility } = remoteOptions(name, remoteName, visibility));
  assertRouteFree(name, existingProjects);
  agentsMd = agentsMd === true;
  directDeploy = agentsMd && directDeploy === true;
  const realRoot = resolveRoot(root, { create: true });
  const target = path.join(realRoot, name);
  return withLock(target, async () => {
    try { mkdirSync(target); }
    catch (error) {
      if (error?.code === 'EEXIST') throw new ProjectCreateError('local', 'exists', `同名文件夹已存在（${target}）。本地与远端均未产生任何变更。`, { status: 409 });
      throw new ProjectCreateError('local', 'local-failed', `创建失败：无法在项目根目录建文件夹（${error?.code || error?.message}）。本地与远端均未产生任何变更。`);
    }
    try {
      if (!inside(realRoot, realpathSync(target))) throw new Error('目标路径越出项目根目录');
      await localSteps({ target, name, git, agentsMd, directDeploy, localOnly });
    } catch (error) {
      rmSync(target, { recursive: true, force: true }); // 只清理本次新建的目录
      throw new ProjectCreateError('local', 'local-failed', `创建失败：本地初始化出错（${String(error?.message || error).split('\n')[0].slice(0, 160)}）。已清理，本地与远端均未产生任何变更。`);
    }
    if (localOnly) return { name, path: target, remote: null };
    return linkRemote({ target, name, remoteName, visibility, gh, git });
  });
}

/** 远端失败后的重试入口：本地仓库已在，只补建远端 / origin / 推送，不重复建目录。 */
export async function retryProjectRemote({ name, remoteName, visibility = 'private', root = DEFAULT_PROJECTS_ROOT, gh = defaultGh, git = defaultGit } = {}) {
  assertName(name);
  ({ remoteName, visibility } = remoteOptions(name, remoteName, visibility));
  const realRoot = resolveRoot(root, { create: false });
  const target = path.join(realRoot, name);
  return withLock(target, async () => {
    let stat;
    try { stat = lstatSync(target); } catch { throw new ProjectCreateError('local', 'not-found', `本地项目不存在（${target}），无法重试关联远端`, { status: 404 }); }
    if (!stat.isDirectory() || !inside(realRoot, realpathSync(target))) throw new ProjectCreateError('local', 'not-found', `本地项目不存在（${target}），无法重试关联远端`, { status: 404 });
    try { lstatSync(path.join(target, '.git')); await git(target, ['rev-parse', '--verify', 'HEAD']); }
    catch { throw new ProjectCreateError('local', 'not-a-repo', '该文件夹不是带提交的 Git 仓库，无法重试关联远端', { status: 409 }); }
    return linkRemote({ target, name, remoteName, visibility, gh, git });
  });
}
