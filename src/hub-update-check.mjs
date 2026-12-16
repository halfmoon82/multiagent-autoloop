import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { compareVersions } from './update-check.mjs';

export const HUB_RELEASES_API = 'https://api.github.com/repos/KKKKhazix/agent-autoloop/releases?per_page=50';
const TAG = /^v(\d+\.\d+\.\d+)$/;
const OFFICIAL_REMOTE = /^(?:https:\/\/github\.com\/|git@github\.com:)KKKKhazix\/agent-autoloop(?:\.git)?\/?$/i;

export async function checkHubUpdate({ root, fetchImpl = globalThis.fetch } = {}) {
  const app = path.join(root, 'app');
  const git = (...args) => execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', app, ...args], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } }).trim();
  let current;
  let localCommits = 0;
  let headShort = null;
  try {
    if (!OFFICIAL_REMOTE.test(git('remote', 'get-url', 'origin')) || git('status', '--porcelain')) return { status: 'unknown', message: '安装来源或本地修改需要会话核实。' };
    let tag;
    try { tag = git('describe', '--tags', '--exact-match', 'HEAD'); }
    catch {
      // 本机常跑「正式 tag + 若干本地补丁」分支：回退取最近祖先 tag，并如实记录领先的提交数。
      tag = git('describe', '--tags', '--abbrev=0', 'HEAD');
    }
    current = TAG.exec(tag)?.[1];
    if (!current) throw new Error('not a release');
    localCommits = Number(git('rev-list', '--count', `${tag}..HEAD`)) || 0;
    if (localCommits > 0) headShort = git('rev-parse', '--short', 'HEAD');
  } catch { return { status: 'unknown', message: '无法确定本机 Hub 版本，请交给会话检查。' }; }
  let response;
  try { response = await fetchImpl(HUB_RELEASES_API, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'nomoto-update-check' }, signal: AbortSignal.timeout(10000) }); }
  catch { return { status: 'error', current, message: '无法连接上游，请稍后重试。' }; }
  if (!response.ok) return { status: 'error', current, message: '获取上游发布失败，请稍后重试。' };
  let releases;
  try { releases = await response.json(); if (!Array.isArray(releases)) throw new Error('invalid'); }
  catch { return { status: 'error', current, message: '上游发布信息无法解析，请稍后重试。' }; }
  const valid = releases.filter(r => !r?.draft && !r?.prerelease && TAG.test(String(r?.tag_name || '')));
  valid.sort((a, b) => compareVersions(TAG.exec(b.tag_name)[1], TAG.exec(a.tag_name)[1]));
  const latest = valid[0];
  if (!latest) return { status: 'unknown', current, message: '未找到可比较的上游正式发布。' };
  const version = TAG.exec(latest.tag_name)[1];
  const cmp = compareVersions(version, current);
  if (cmp < 0) return { status: 'unknown', current, message: '本机版本高于已找到的上游发布，请交给会话核实。' };
  return { status: cmp > 0 ? 'update-available' : 'up-to-date', current, tag: latest.tag_name, ...(localCommits > 0 ? { localCommits, headShort } : {}),
    releaseUrl: `https://github.com/KKKKhazix/agent-autoloop/releases/tag/${latest.tag_name}`,
    notes: String(latest.body || '').trim().split('\n').slice(0, 6).join('\n').slice(0, 600) };
}
