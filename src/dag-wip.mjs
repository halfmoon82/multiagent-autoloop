// WIP 精确保留：临时索引 + commit-tree + refs/dag-wip，不动真实索引/分支；
// 释放槽位前核验 WIP 完整（含未跟踪文件），再 restore + clean（不加 -x，不用 reset --hard）。
import path from 'node:path';
import { SlotError, seg } from './dag-slots.mjs';
import { buildWorktreeTree, restoreWorktree } from './git-safe.mjs';

export const wipRef = (runId, nodeId, attempt) => `refs/dag-wip/${seg(runId)}/${seg(nodeId)}/${Number(attempt)}`;

// 返回 { tree, commit } 或 null（槽位干净）。tree 构造不触碰真实索引。
async function buildWip(rt, slot, message) {
  const dir = rt.slotPath(slot);
  if (!(await rt.dirty(slot))) return null;
  const { tree, skipped = [] } = await buildWorktreeTree({ git: rt.git, cwd: dir, base: 'HEAD' });
  const head = String(await rt.git(dir, ['rev-parse', 'HEAD'])).trim();
  const commit = String(await rt.git(dir, ['commit-tree', tree, '-p', head, '-m', message], { env: {
    GIT_AUTHOR_NAME: 'dag-controller', GIT_AUTHOR_EMAIL: 'dag-controller@localhost',
    GIT_COMMITTER_NAME: 'dag-controller', GIT_COMMITTER_EMAIL: 'dag-controller@localhost',
  } })).trim();
  // 核验：HEAD 对比该 tree 的差异必须覆盖全部未跟踪文件（buildWorktreeTree 明确跳过的根外符号链接除外）。
  const skippedSet = new Set(skipped);
  const untracked = String(await rt.git(dir, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  const inTree = new Set(String(await rt.git(dir, ['ls-tree', '-r', '--name-only', '-z', tree])).split('\0').filter(Boolean));
  const missing = untracked.filter(file => !inTree.has(file) && !skippedSet.has(file));
  if (missing.length) throw new SlotError(`WIP 未包含未跟踪文件：${missing.join(',')}`, 'WIP_INCOMPLETE');
  return { tree, commit, head };
}

// 存档只增不改：清理中途失败后重试时工作区可能已残缺，不得覆盖已有存档。
// 同状态复用原 ref；状态不同写到 <attempt>-r1、-r2…
export async function saveWip(rt, { slot, nodeId, attempt }) {
  const base = wipRef(rt.runId, nodeId, attempt);
  const built = await buildWip(rt, slot, `${rt.runId}:${nodeId}:${attempt}`);
  if (!built) return null;
  const saved = String(await rt.git(rt.project, ['for-each-ref', '--format=%(refname) %(tree) %(parent)', base, `${base}-r*`]))
    .split('\n').filter(Boolean).map(line => line.split(' '));
  const same = saved.find(([, tree, parent]) => tree === built.tree && parent === built.head);
  if (same) return same[0];
  const taken = new Set(saved.map(([name]) => name));
  let ref = base;
  for (let i = 1; taken.has(ref); i++) ref = `${base}-r${i}`;
  await rt.git(rt.project, ['update-ref', ref, built.commit, '']); // 旧值为空：只新建，不覆盖
  return ref;
}

export async function releaseSlotWorktree(rt, { slot, nodeId, attempt }) {
  const dir = rt.slotPath(slot);
  const ref = await saveWip(rt, { slot, nodeId, attempt }); // 失败即抛出，不清理
  if (ref) {
    // 清理前再核验：ref 的树与当前工作区全量一致（临时索引下 add -A 后 diff 为空）。
    const { tree } = await buildWorktreeTree({ git: rt.git, cwd: dir, base: 'HEAD' });
    const same = tree === String(await rt.git(rt.project, ['rev-parse', `${ref}^{tree}`])).trim();
    if (!same) throw new SlotError('WIP 与工作区不一致，拒绝清理', 'WIP_MISMATCH');
  }
  const keptDir = await rt.keepIgnored(slot, nodeId, attempt); // 移不走即抛出，不清理
  if (ref) await restoreWorktree({ git: rt.git, cwd: dir, commit: 'HEAD' });
  const state = rt.loadState(); delete state[slot]; rt.saveState(state);
  return { wipRef: ref, keptDir };
}
