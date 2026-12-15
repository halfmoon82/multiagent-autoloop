import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { completePrFiles } from './pr-files.mjs';
import { prDispatchTier, prDispatchType, prNumberFromSubject, sameRepo } from './pr-review-chain.mjs';
import { gitRepoOf } from './pr-review-sweep.mjs';
import { consumes } from './dag-routing.mjs';

const run = promisify(execFile);

export async function routePrEvents({ events, project, rules, readRules = async () => rules, postEvent, repoOf = gitRepoOf, execute = run, gh = process.env.AUTOLOOP_GH || (existsSync('/opt/homebrew/bin/gh') ? '/opt/homebrew/bin/gh' : '/usr/local/bin/gh') }) {
  if (!Array.isArray(events) || !project) throw new Error('PR 路由缺少事件或项目');
  const repo = await repoOf(project);
  if (!repo) throw new Error('无法核验项目仓库');
  let count = 0;
  for (const event of events) {
    const role = /\.pr\.(review|rework)$/.exec(String(event?.type || ''))?.[1];
    if (!role) continue;
    const pr = prNumberFromSubject(event.subject);
    let detail;
    try { detail = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail || {}; } catch { throw new Error('PR 事件详情无效'); }
    if (!pr || (detail.pr && Number(detail.pr) !== pr) || (detail.repo && !sameRepo(detail.repo, repo))) throw new Error('PR 事件仓库或编号不匹配');
    const result = await execute(gh, ['pr', 'view', String(pr), '--repo', repo, '--json', 'state,headRefOid,changedFiles'], { cwd: project, timeout: 30000, maxBuffer: 1024 * 1024 });
    const found = JSON.parse(result.stdout);
    if (found.state !== 'OPEN') throw new Error('PR 已关闭或合并');
    if (detail.headSha && !String(detail.headSha).startsWith('rework-') && detail.headSha !== found.headRefOid) throw new Error('PR 提交已变化');
    const files = await completePrFiles({ repo, number: pr, headSha: found.headRefOid, changedFiles: found.changedFiles, cwd: project, gh }, { execute });
    const currentRules = await readRules();
    const type = prDispatchType(currentRules, event.type, prDispatchTier(files, role === 'review' ? 'review' : 'dev'));
    if (type === event.type) throw new Error('PR 分档规则不可用');
    const base = currentRules.find(rule => rule.cwd === project && rule.when?.types?.includes(event.type));
    if (!base || currentRules.filter(rule => consumes(rule, base.when.source, type)).length !== 1) throw new Error('PR 分档事件没有唯一接收规则');
    const id = `pr-tier:${createHash('sha256').update(String(event.id || '')).digest('hex').slice(0, 48)}`;
    if (!event.id) throw new Error('PR 事件缺少幂等标识');
    const posted = await postEvent({ id, type, subject: event.subject, summary: event.summary || `PR #${pr}`, detail: typeof event.detail === 'string' ? event.detail : JSON.stringify(detail) });
    if (!posted?.duplicate && (!Array.isArray(posted?.routed) || posted.routed.length !== 1)) throw new Error('PR 分档事件没有唯一接收规则');
    count++;
  }
  if (!count) throw new Error('没有可分档的 PR 事件');
  return count;
}
