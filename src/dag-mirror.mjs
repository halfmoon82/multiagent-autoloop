// 控制器拥有的项目 mirror：base 与 push 不再读取 worker 可写的项目 .git/config/ref。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createGitRunner } from './git-safe.mjs';

export class DagMirrorError extends Error {
  constructor(message) { super(message); this.name = 'DagMirrorError'; }
}

export function validateRemoteUrl(remoteUrl) {
  const value = String(remoteUrl || '').trim();
  if (!value) throw new DagMirrorError('缺少 remote URL');
  if (value.includes('::') || value.startsWith('ext::')) throw new DagMirrorError('禁止 ext transport');
  if (!value.startsWith('https://') && !value.startsWith('/')) throw new DagMirrorError('remote URL 仅支持 https 或本机绝对路径');
  return value;
}

const MIRROR_FETCH_ATTEMPTS = 3;
const MIRROR_FETCH_BACKOFF_MS = 2000;
// 2026-12-10 事故：直连 GitHub 抖动时 dag.create 卡在「同步远端镜像」并静默失败（错误只留 10 分钟）。
// 只对网络类错误做有限重试；仓库不存在、鉴权失败、URL 非法等确定性错误立即抛出，避免掩盖真实原因。
const TRANSIENT_FETCH = /could not resolve host|unable to access|timed out|connection (?:refused|reset|timed out)|early eof|rpc failed|tls|temporary failure|network is unreachable|transfer closed/i;

export function isTransientFetchError(error) {
  return TRANSIENT_FETCH.test(String(error?.message || error || ''));
}

async function fetchWithRetry(git, directory, url, branch, { attempts = MIRROR_FETCH_ATTEMPTS, backoffMs = MIRROR_FETCH_BACKOFF_MS, sleep = defaultSleep } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= Math.max(1, attempts); attempt += 1) {
    try {
      return await git(directory, ['fetch', '--quiet', url, `+refs/heads/${branch}:refs/heads/${branch}`]);
    } catch (error) {
      lastError = error;
      if (!isTransientFetchError(error) || attempt >= attempts) throw error;
      await sleep(backoffMs * 2 ** (attempt - 1));
    }
  }
  throw lastError;
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function ensureMirror({ root, remoteUrl, baseBranch = 'main' } = {}) {
  const url = validateRemoteUrl(remoteUrl);
  const branch = String(baseBranch || 'main').replace(/[^a-z0-9._/-]+/gi, '-');
  const id = createHash('sha256').update(`${url}\0${branch}`).digest('hex').slice(0, 24);
  const directory = path.join(root, 'dag-mirrors', id);
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true });
  const git = createGitRunner({ env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  if (!existsSync(path.join(directory, 'HEAD'))) await git(directory, ['init', '-q', '--bare', '-b', branch]);
  await fetchWithRetry(git, directory, url, branch);
  await git(directory, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  const baseCommit = String(await git(directory, ['rev-parse', 'HEAD'])).trim();
  if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(baseCommit)) throw new DagMirrorError('mirror 未取得有效 base commit');
  return { mirrorPath: directory, baseBranch: branch, baseCommit, remoteUrl: url };
}
