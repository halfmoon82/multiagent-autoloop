// 固定入口与独立巡检共用。只依赖 Node，不能从待升级版本导入恢复逻辑。
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export function requireSafe(condition, reason) {
  if (!condition) throw new Error(reason);
}

export function release(dir, hash) {
  requireSafe(isAbsolute(dir) && realpathSync(dir) === dir, 'release-path');
  const bytes = readFileSync(join(dir, 'manifest.json'));
  requireSafe(digest(bytes) === hash, 'manifest-digest');
  const { name, version, files } = JSON.parse(bytes);
  const ALLOWED_RELEASE_NAMES = new Set(['multiagent-autoloop', 'nomoto']);
  requireSafe(ALLOWED_RELEASE_NAMES.has(name) && /^\d+\.\d+\.\d+$/.test(version), 'release-name');
  const required = new Set(['package.json', 'package-lock.json', 'scripts/start.mjs']);
  for (const file of files) {
    const path = join(dir, file.path);
    requireSafe(path.startsWith(dir + sep) && realpathSync(path) === path, 'file-path');
    const data = readFileSync(path);
    requireSafe(data.length === file.size && digest(data) === file.sha256, 'file-digest');
    required.delete(file.path);
  }
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json')));
  requireSafe(!required.size && pkg.version === version && pkg.name === name, 'release-incomplete');
  for (const [key, expected] of Object.entries(pkg.dependencies || {})) {
    const installed = JSON.parse(readFileSync(join(dir, 'node_modules', key, 'package.json')));
    requireSafe(installed.version === expected, 'dependency-version');
  }
  return { dir, hash, version };
}

export function fixedUnit(original, home) {
  const args = original.ProgramArguments;
  requireSafe(isAbsolute(args[0]) && args.at(-1) === join(original.WorkingDirectory, 'scripts/start.mjs')
    && args.slice(1, -1).every(a => /^--env-file(-if-exists)?=\//.test(a)) && !original.Program, 'unsupported-unit');
  // 避免 launchd 在巡检达到重试上限后继续无限启动坏包。
  return { ...original, WorkingDirectory: home, RunAtLoad: true, KeepAlive: false,
    ProgramArguments: [...args.slice(0, -1), join(home, 'scripts/console-recovery.mjs'), 'start', home] };
}

// 控制台与版本指针共享同一份原子记录。写入中间态之后即使断电，下轮也先回退。
export async function reconcile(state, host, request) {
  const save = (phase, patch = {}) => {
    state = { ...state, ...patch, phase };
    host.save(state);
  };
  const finish = phase => save(phase, { failures: 0, attempts: 0 });
  const alert = phase => { save(phase); host.alert(phase); };
  const accessible = job => ['running', 'missing', 'loaded'].includes(job.kind);
  if (['failed', 'restored-original', 'install-blocked'].includes(state.phase) || !host.allowed()) return;
  const job = await host.inspect();
  if (!accessible(job) || (job.dir && job.dir !== state.current.dir && !['switching','rollback'].includes(state.phase))) {
    if (!state.warned) { save(state.phase, { warned: true }); host.alert('conflict'); }
    return;
  }
  async function activate(target, before) {
    if (!host.allowed()) return false;
    if (before.kind === 'missing') await host.register();
    else await host.restart(before);
    return host.verify(target, before.pid);
  }
  async function rollback() {
    if (state.phase !== 'rollback') {
      save('rollback', { current: state.previous, previous: null, rejected: state.current, attempts: 0 });
    }
    if (!state.current || state.attempts >= 3) return alert('failed');
    save('rollback', { attempts: (state.attempts || 0) + 1 });
    try {
      host.validate(state.current);
      const before = await host.inspect();
      if (accessible(before) && await activate(state.current, before)) {
        finish('rolled-back');
        host.alert('rolled-back');
        return;
      }
    } catch { /* 下一次独立巡检继续，不启动嵌套重试。 */ }
    if (state.attempts >= 3) alert('failed');
  }
  if (['switching', 'rollback'].includes(state.phase)) return rollback();

  // 只有首次从直连 start.mjs 迁移需要重载 plist。
  if (state.phase === 'install' || state.phase === 'migrating') {
    if (state.phase === 'install') {
      if (job.kind !== 'running' || !await host.idle()) return alert('install-blocked');
      host.validate(state.current);
      save('migrating');
      try {
        await host.replace('fixed');
        if (await host.verify(state.current, job.pid)) return finish('ready');
      } catch { /* 旧服务仍可能在退出，恢复操作也必须等待。 */ }
    }
    if (job.original && state.attempts && await host.verify(state.current)) return alert('restored-original');
    if (state.attempts >= 3) return alert('failed');
    save('migrating', { attempts: (state.attempts || 0) + 1 });
    try {
      await host.replace('original');
      if (await host.verify(state.current, job.pid)) return alert('restored-original');
    } catch { /* 保留 migrating 状态供独立任务接续。 */ }
    if (state.attempts >= 3) alert('failed');
    return;
  }

  if (job.kind === 'running' && await host.healthy()) {
    if (state.failures || state.warned || state.attempts) save('recovered', { failures: 0, attempts: 0, warned: false });
    if (!request || request.id && request.id === state.requestId) return;
    const next = request.release;
    if (!await host.idle()) return save('blocked', { requestId: request.id });
    try {
      host.validate(state.current);
      host.validate(next);
    } catch {
      save('blocked', { requestId: request.id });
      host.alert('invalid-package');
      return;
    }
    save('switching', { current: next, previous: state.current, rejected: null, requestId: request.id });
    try {
      if (await activate(next, job)) return finish('upgraded');
    } catch { /* 可用性由健康验证裁定。 */ }
    return rollback();
  }

  const failures = (state.failures || 0) + 1;
  if (failures < 3) return save(state.phase, { failures });
  if (job.kind === 'running' && !await host.idle()) {
    if (!state.warned) { save(state.phase, { warned: true }); host.alert('idle-unconfirmed'); }
    return;
  }
  // 只有已无监听者时才将反复启动失败归因于当前包。Hub 异常不触发降级。
  if (state.previous && job.kind === 'loaded' && state.attempts >= 2) return rollback();
  const attempts = (state.attempts || 0) + 1;
  if (attempts > 3) return alert('failed');
  save('repairing', { attempts, failures });
  try {
    host.validate(state.current);
    if (await activate(state.current, job)) return finish('recovered');
  } catch { /* 不在本轮循环。 */ }
  if (attempts >= 3) alert('failed');
}
