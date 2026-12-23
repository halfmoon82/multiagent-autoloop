// macOS 用户级独立任务。仅安装时读取既有单元，不从 launchctl 输出复制环境。
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { digest, fixedUnit, reconcile, release, requireSafe as check } from '../src/console-recovery.mjs';
import { createRestartManager, judgeHub, judgeSessions, readHubForPreflight } from '../src/service-restart.mjs';

const [action, home, path, hash] = process.argv.slice(2);
const domain = 'gui/' + process.getuid?.();
const run = (file, args, input) => execFileSync(file, args, {
  encoding: 'utf8', timeout: args[0] === 'kickstart' ? 20000 : 6000, input, stdio: 'pipe', env: { ...process.env, LC_ALL: 'en_US.UTF-8' }
}).trim();
const launch = (...args) => run('/bin/launchctl', args);
const xml = unit => run('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '-'], JSON.stringify(unit));
const local = name => join(home, name);
const json = file => JSON.parse(readFileSync(file));
function atomic(file, value, exclusive = false) {
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, typeof value === 'object' && !Buffer.isBuffer(value) ? JSON.stringify(value) : value,
    { mode: 0o600, flag: 'wx', flush: true });
  if (!exclusive) return renameSync(temp, file);
  try { linkSync(temp, file); } finally { rmSync(temp); }
}
function event(phase, state) {
  appendFileSync(local('events.jsonl'), JSON.stringify({ at: new Date().toISOString(), phase,
    version: state?.current?.version, requestId: state?.requestId, attempts: state?.attempts }) + '\n', { mode: 0o600 });
}
function jobInfo(label) {
  try { return launch('print', domain + '/' + label); }
  catch (e) {
    if (e.stderr?.includes('Could not find service')) return null;
    throw e;
  }
}
function listener(port) {
  try { return run('/usr/sbin/lsof', ['-nP','-t','-iTCP:' + port,'-sTCP:LISTEN']); }
  catch (e) {
    if (e.status === 1 && !e.stdout && !e.stderr) return '';
    throw e;
  }
}
function cwd(pid) {
  return run('/usr/sbin/lsof', ['-a','-p',String(pid),'-d','cwd','-Fn']).split('\n')
    .find(s => s.startsWith('n'))?.slice(1).replace(/(?:\\x[0-9a-f]{2})+/gi,
      seq => Buffer.from(seq.replaceAll('\\x', ''), 'hex').toString());
}
async function until(predicate, ms) {
  const deadline = Date.now() + ms;
  do {
    if (await predicate()) return true;
    await sleep(500);
  } while (Date.now() < deadline);
  return false;
}
async function get(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  check(response.ok, 'bad-response');
  return response.json();
}

function install() {
  const old = JSON.parse(run('/usr/bin/plutil',['-convert','json','-o','-',path]));
  const { Label: label, EnvironmentVariables: env } = old;
  const root = env.AGENT_AUTOLOOP_HOME;
  const port = Number(env.AUTOLOOP_CONSOLE_PORT);
  check(/^[\w.-]+$/.test(label) && isAbsolute(root) && realpathSync(path) === path
    && path === join(dirname(path), label + '.plist') && old.KeepAlive === true
    && Number.isInteger(port) && port > 0 && port <= 65535, 'unsupported-plist');
  const guard = label + '.recovery';
  const agent = join(dirname(path), guard + '.plist');
  check(!existsSync(agent) && !jobInfo(guard) && !existsSync(home), 'already-installed');
  const current = release(old.WorkingDirectory, hash);
  const fixed = xml(fixedUnit(old, home));
  const original = readFileSync(path);
  const info = jobInfo(label);
  const pid = listener(port);
  check(/^\d+$/.test(pid) && info?.match(/^\s*pid = (\d+)$/m)?.[1] === pid
    && cwd(pid) === current.dir && info.includes('path = ' + path), 'not-original');
  mkdirSync(home, { mode: 0o700 });
  check(realpathSync(home) === home, 'home-path');
  for (const file of ['scripts/console-recovery.mjs', 'src/console-recovery.mjs', 'src/service-restart.mjs', 'src/hub.mjs']) {
    mkdirSync(dirname(local(file)), { recursive: true, mode: 0o700 });
    copyFileSync(new URL('../' + file, import.meta.url), local(file));
  }
  atomic(local('original.plist'), original);
  atomic(local('fixed.plist'), fixed);
  atomic(local('config.json'), { label, root, port, plist: path, original: digest(original), fixed: digest(fixed) });
  atomic(local('state.json'), { phase: 'install', current });
  const precheck = 'command -v "$1" >/dev/null || { echo "Node unavailable" >&2; exit 1; }; exec "$@"';
  atomic(agent, xml({ Label: guard, RunAtLoad: true, StartInterval: 10, WorkingDirectory: '/',
    ProgramArguments: ['/bin/sh','-c',precheck,'nomoto-recovery',process.execPath,local('scripts/console-recovery.mjs'),'tick',home],
    StandardErrorPath: local('guard.log'), StandardOutPath: local('guard.log') }), true);
  launch('bootstrap', domain, agent);
  console.log('install queued');
}

function adapter(cfg, initial) {
  const { root, port, label, plist } = cfg;
  const unit = domain + '/' + label;
  const base = 'http://127.0.0.1:' + port;
  const readState = () => json(local('state.json'));
  const migrating = () => ['install', 'migrating', 'install-blocked', 'restored-original'].includes(readState().phase);
  function allowed() {
    if (existsSync(local('paused')) || ['.session-wiring-maintenance','.session-wiring-transaction.json']
      .some(name => existsSync(join(root, name)))) return false;
    const disabled = launch('print-disabled',domain);
    return !disabled.split('\n').some(line => line.includes('"' + label + '"') && line.includes('disabled'));
  }
  function inspect() {
    const liveHash = digest(readFileSync(plist));
    if (liveHash !== cfg.fixed && !(migrating() && liveHash === cfg.original)) return { kind: 'conflict' };
    const info = jobInfo(label);
    const pid = listener(port);
    if (!info) return { kind: pid ? 'conflict' : 'missing' };
    if (info.match(/^\s*path = (.+)$/m)?.[1] !== plist) return { kind: 'conflict' };
    if (!migrating() && !info.includes(local('scripts/console-recovery.mjs'))) return { kind: 'conflict' };
    if (!pid) return { kind: 'loaded' };
    if (info.match(/^\s*pid = (\d+)$/m)?.[1] !== pid) return { kind: 'conflict' };
    const dir = cwd(pid);
    const state = readState();
    if (![initial.current, state.current, ...(state.phase === 'switching' ? [state.previous] : []), ...(state.phase === 'rollback' ? [state.rejected] : [])].some(v => v?.dir && v.dir === dir)) {
      return { kind: 'conflict' };
    }
    return { kind: 'running', pid, dir, original: liveHash === cfg.original && !info.includes(local('scripts/console-recovery.mjs')) };
  }
  function hubConfig() {
    const { url, owner } = json(join(root, 'config.json'));
    const hub = new URL(url);
    check(['127.0.0.1','localhost','[::1]'].includes(hub.hostname) && /^https?:$/.test(hub.protocol) && owner, 'local-hub');
    return { hubUrl: hub.href.replace(/\/$/, ''), ownerKey: owner };
  }
  async function idle() {
    try {
      const state = await readHubForPreflight(hubConfig());
      return judgeHub(state).idle && judgeSessions(await get(base + '/api/scheduling-sessions')).idle;
    } catch { return false; }
  }
  async function healthy() {
    try { return (await get(base + '/api/session-limit')).maxSessions > 0; }
    catch { return false; }
  }
  function register() {
    check(allowed() && inspect().kind === 'missing', 'not-missing');
    launch('bootstrap',domain,plist);
  }
  async function replace(mode) {
    const bytes = readFileSync(local(mode + '.plist'));
    const job = inspect();
    check(digest(bytes) === cfg[mode] && allowed() && ['loaded','running','missing'].includes(job.kind), 'migration-identity');
    if (job.kind !== 'missing') launch('bootout',unit);
    check(await until(() => !jobInfo(label) && !listener(port), 15000), 'unload-timeout');
    check(allowed() && inspect().kind === 'missing', 'migration-busy');
    atomic(plist, bytes);
    register();
  }
  function restart(before) {
    const job = inspect();
    check(allowed() && job.kind === before.kind && job.pid === before.pid && job.dir === before.dir, 'identity-changed');
    launch('kickstart','-k',unit);
  }
  async function verify(target, oldPid) {
    return until(async () => {
      try {
        const job = inspect();
        if (job.kind !== 'running' || job.pid === oldPid || job.dir !== target.dir || !await healthy()) return false;
        if (json(join(job.dir,'package.json')).version !== target.version) return false;
        const hub = await get(hubConfig().hubUrl + '/healthz');
        return hub.ok === true && Array.isArray((await get(base + '/api/state')).runs) && inspect().pid === job.pid;
      } catch { return false; }
    }, 25000);
  }
  return { inspect, idle, allowed, register, restart, replace, verify, healthy,
    validate: v => check(release(v.dir,v.hash).version === v.version, 'version-mismatch'),
    save(state) { atomic(local('state.json'), state); event(state.phase, state); },
    alert(phase) {
      event('alert-' + phase, readState());
      if (label.startsWith('net.nomoto.drill.')) return;
      const message = phase === 'rolled-back' || phase === 'restored-original'
        ? '更新失败，已恢复原控制台' : '控制台自动恢复受阻，请检查本地恢复日志';
      try { run('/usr/bin/osascript', ['-e','display notification "' + message + '" with title "NoMoTo"']); }
      catch { event('notification-failed'); }
    }
  };
}

// 只有 launchd 的独立巡检进程能消费请求。沿用安全重启的 owner/claim 协议，
// 崩溃后由同一遗留锁识别逻辑释放，不能因短暂的空闲窗口并发两次切换。
async function tick(cfg, state) {
  const { root, label } = cfg;
  check(process.ppid === 1 && process.env.XPC_SERVICE_NAME === label + '.recovery', 'not-independent');
  const host = adapter(cfg, state);
  const queue = local('request.json');
  if (existsSync(queue) && json(queue).id === state.requestId) rmSync(queue);
  const request = existsSync(queue) ? json(queue) : null;
  if (!host.allowed() || ['failed','restored-original','install-blocked'].includes(state.phase)) return;
  if (!request && !state.failures && !state.warned && ['ready','upgraded','rolled-back','recovered','blocked'].includes(state.phase)
    && host.inspect().kind === 'running' && await host.healthy()) return;
  const dir = join(root,'service-restart');
  const lock = join(dir,'active');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await createRestartManager({ root }).active();
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (e) { if (e.code === 'EEXIST') return; throw e; }
  const operationId = randomUUID();
  const record = join(dir, operationId + '.json');
  const detail = { operationId, createdAt: new Date().toISOString(), target: 'console', stage: 'recovery' };
  try {
    atomic(join(lock,'owner.json'), { operationId, createdAt: Date.now() });
    atomic(join(lock,'claim.json'), { pid: process.pid });
    atomic(record, { ...detail, phase: 'verifying' });
    await reconcile(state, host, request);
    const after = json(local('state.json'));
    const ok = ['ready','upgraded','recovered','rolled-back'].includes(after.phase) && !after.failures && !after.warned;
    atomic(record, { ...detail, phase: ok ? 'succeeded' : 'failed', reason: after.phase, finishedAt: new Date().toISOString() });
    if (request && after.requestId === request.id) rmSync(queue);
  } finally {
    if (json(join(lock,'owner.json')).operationId === operationId) rmSync(lock, { recursive: true });
  }
}

async function main() {
  check(process.platform === 'darwin' && isAbsolute(home), 'requires-macos-and-absolute-home');
  if (action === 'install') return install();
  const stat = statSync(home);
  check(realpathSync(home) === home && stat.uid === process.getuid() && !(stat.mode & 0o077), 'private-home-required');
  const state = json(local('state.json'));
  const cfg = json(local('config.json'));
  const paused = local('paused');
  const queue = local('request.json');
  if (action === 'start') {
    const { dir, hash, version } = state.current;
    check(release(dir, hash).version === version, 'changed-release');
    process.chdir(dir);
    process.argv = [process.execPath, join(dir, 'scripts/start.mjs')];
    return import(pathToFileURL(process.argv[1]));
  }
  if (action === 'tick') return tick(cfg, state);
  if (action === 'status') {
    console.log(JSON.stringify({ ...state, paused: existsSync(paused), pending: existsSync(queue),
      guard: Boolean(jobInfo(cfg.label + '.recovery')), listener: adapter(cfg,state).inspect() }));
    return;
  }
  check(['upgrade','pause','resume','retry-install'].includes(action), 'invalid-command');
  check(!existsSync(join(cfg.root,'service-restart/active')), 'maintenance-active');
  if (action === 'retry-install') {
    check(state.phase === 'install-blocked' && !existsSync(paused), 'not-blocked');
    return atomic(local('state.json'), { ...state, phase:'install' });
  }
  if (action === 'pause') {
    check(!existsSync(queue), 'request-pending');
    return atomic(paused, 'paused');
  }
  if (action === 'resume') return rmSync(paused, { force: true });
  check(['ready','upgraded','rolled-back','recovered','blocked'].includes(state.phase)
    && !existsSync(paused) && jobInfo(cfg.label + '.recovery'), 'not-ready');
  const next = release(path,hash);
  check(next.dir !== state.current.dir, 'same-release');
  const id = randomUUID();
  atomic(queue, { id, release: next }, true);
  console.log(JSON.stringify({ phase: 'queued', id, version: next.version }));
}

try { await main(); }
catch (error) {
  const code = /^[a-z-]{3,60}$/.test(error.message) ? error.message : error.code || 'operation-failed';
  console.error('console-recovery:', code);
  process.exitCode = 1;
}
