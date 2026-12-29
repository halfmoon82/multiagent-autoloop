// Native Windows launcher. No shell interpolation, system service or PATH change.
import { execFileSync, fork, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { UPSTREAM_URL, checkConsole, runDoctor } from '../src/doctor.mjs';
import { resolveExecutable } from '../src/platform-probe.mjs';
import { assertNoRuntimeMaintenance } from '../src/runtime-maintenance.mjs';
import { migrateSessionWiring } from '../src/session-wiring-migration.mjs';
import { defaultCheck } from '../src/rules.mjs';

const consoleDir = path.resolve(import.meta.dirname, '..');
const root = path.normalize(process.env.AGENT_AUTOLOOP_HOME || path.join(homedir(), '.agent-autoloop'));
const app = path.join(root, 'app');
const cliPath = path.join(app, 'bin', 'agent-autoloop.ts');
const rulesFile = path.join(root, 'rules.json');
const configFile = path.join(root, 'config.json');
const host = '127.0.0.1';
const port = process.env.AUTOLOOP_CONSOLE_PORT || '50761';
const consoleUrl = `http://${host}:${port}`;
const env = { ...process.env, AGENT_AUTOLOOP_HOME: root, AUTOLOOP_CONSOLE_PORT: port,
  HOME: process.env.HOME || homedir(), AUTOLOOP_NOTIFY: '0' };
const read = file => {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw new Error(`无法读取 ${path.basename(file)}，请核实安装目录。`); }
};

export function validatePorts(consolePort, hubPort) {
  if (![consolePort, hubPort].every(p => /^[1-9]\d{0,4}$/.test(p) && Number(p) <= 65535)
    || Number(consolePort) === Number(hubPort)) throw new Error('端口无效或相同，需使用两个不同的 1–65535 端口。');
}

export function validateLocal(config, consolePort) {
  const match = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(config.url);
  if (!match || config.hub?.listen !== `${host}:${match[1]}` || config.publicHost
    || (config.hub.publicUrl && config.hub.publicUrl !== config.url)) throw new Error('此启动器只接受本机回环地址。');
  validatePorts(consolePort, match[1]);
  if (!config.owner || !config.worker?.key || !config.source?.key) throw new Error('运行配置不完整，不重建或覆盖密钥。');
  return match[1];
}

async function freePorts(hubPort) {
  validatePorts(port, hubPort);
  for (const value of [hubPort, port]) {
    await new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once('error', e => reject(new Error(`端口 ${value} 不可用（${e.code}）。不会终止已有进程。`)));
      probe.listen(Number(value), host, () => probe.close(resolve));
    });
  }
}

function run(file, args, label, timeout = 15000) {
  try {
    return execFileSync(file, args, { env: { ...env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true,
      timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) { throw new Error(`${label}失败（${e.code || e.status}）。请检查环境或网络。`); }
}

function installed() {
  const config = read(configFile);
  const hubPort = validateLocal(config, port);
  assertNoRuntimeMaintenance(root);
  const command = read(rulesFile).agents?.['sched-action']?.command;
  if (!existsSync(cliPath) || command?.[1] !== path.join(consoleDir, 'scripts', 'sched-action.mjs')) {
    throw new Error('未找到本目录对应的完整接线。已有安装不要覆盖，移动目录后需先迁移接线。');
  }
  return { hubPort, config };
}

async function install(id) {
  if (!['codex', 'claude'].includes(id)) throw new Error('请指定 codex 或 claude。');
  if (existsSync(configFile)) {
    installed();
    console.log('已有安装，未更改平台、规则或密钥。');
    return;
  }
  if (existsSync(root) && readdirSync(root).some(name => name !== 'app')) {
    throw new Error('运行目录含已有数据，拒绝初始化。请先核对原安装。');
  }
  const hubPort = process.env.NOMOTO_HUB_PORT || '3350';
  await freePorts(hubPort);
  const program = resolveExecutable(id, env)?.path;
  if (!program || !path.isAbsolute(program) || !/\.exe$/i.test(program)) throw new Error(`未找到 ${id}.exe，请先安装所选 CLI。`);
  const args = [id === 'codex' ? 'exec' : '--print', '{prompt}'];
  if (!run(program, ['--help'], `${id} 命令检查`).includes(args[0])) throw new Error(`${id} 缺少所需命令。`);
  const git = resolveExecutable('git', env)?.path;
  if (!git) throw new Error('请先安装 Git for Windows。');
  if (!existsSync(app)) {
    mkdirSync(root, { recursive: true });
    console.log('正在从上游 GitHub 下载 Hub 内核…');
    run(git, ['clone', '--depth=1', `${UPSTREAM_URL}.git`, app], '下载上游内核', 180000);
  }
  if (lstatSync(app).isSymbolicLink() || !existsSync(cliPath)
    || run(git, ['-C', app, 'remote', 'get-url', 'origin'], '核验来源').replace(/\.git$/, '') !== UPSTREAM_URL
    || run(git, ['-C', app, 'status', '--porcelain'], '核验内核')) throw new Error('内核来源或完整性不符，未初始化。');
  run(process.execPath, [cliPath, 'init', '--no-service', '--port', hubPort, '--command', `"${program}" ${args.join(' ')}`], '上游初始化', 60000);
  const config = read(configFile);
  const raw = read(rulesFile);
  const agent = raw.agents?.agent;
  if (validateLocal(config, port) !== hubPort || agent?.worker !== config.worker.name || agent?.use !== 'command'
    || JSON.stringify(agent.command) !== JSON.stringify([program, ...args])) throw new Error('上游生成的执行者或端口不匹配，停止接线。');
  delete agent.command;
  Object.assign(agent, { use: id, program, name: id === 'codex' ? 'Codex' : 'Claude Code' });
  config.selectedPlatforms = [{ id, model: '' }];
  config.projectsRoot = path.join(homedir(), 'NoMoTo-Projects');
  const wiring = { root, consoleDir, consoleUrl, projects: [], env };
  await migrateSessionWiring({ ...wiring, config, raw, dryRun: true });
  await migrateSessionWiring({ ...wiring, config, raw, maintenance: true });
  if ((await migrateSessionWiring({ ...wiring, dryRun: true })).changed) throw new Error('接线复核未通过，未启动。');
  installed();
  console.log(`已安装 ${id} 本机版，未设自启。未绑定真实项目，未调用模型。`);
}

async function start(openBrowser) {
  const { hubPort, config } = installed();
  await freePorts(hubPort);
  defaultCheck({ root, cliPath }, rulesFile);
  const children = [];
  let stopping = false;
  let failure;
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  const stop = () => { stopping = true; finish(); };
  const launch = (label, file, args) => {
    const child = fork(file, args, {
      env, cwd: consoleDir, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: ['--import', new URL('./windows-child.mjs', import.meta.url).href],
    });
    const ended = new Promise(resolve => {
      child.once('error', () => { failure = `${label} 无法启动`; stop(); if (!child.pid) resolve(); });
      // Node on Windows may wait indefinitely for 'close' on a disconnected IPC pipe.
      child.once('exit', code => {
        if (!stopping) { failure = `${label} 意外退出（${code}）`; stop(); }
        resolve();
      });
    });
    children.push({ child, ended });
  };
  const waitFor = async (label, test) => {
    const end = Date.now() + 30000;
    while (!stopping && Date.now() < end) {
      if (await test()) return;
      await sleep(250);
    }
    throw new Error(failure || `${label} 启动已取消或超时。`);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    launch('Hub', cliPath, ['up']);
    await waitFor('Hub', async () => {
      try {
        if (Number(readFileSync(path.join(root, 'up.pid'), 'utf8')) !== children[0].child.pid) return false;
        const response = await fetch(`${config.url}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(1500) });
        await response.body?.cancel();
        return response.ok;
      } catch { return false; }
    });
    if (stopping) throw new Error(failure || '启动已取消。');
    launch('控制台', path.join(consoleDir, 'scripts/start.mjs'), []);
    await waitFor('控制台', async () => (await checkConsole(fetch, consoleUrl)).status === 'pass');
    if (stopping) throw new Error(failure || '启动已取消。');
    console.log(`NoMoTo 已就绪：${consoleUrl}/  （Hub 和 /api/state 已验证）`);
    if (openBrowser) {
      const browser = spawn(path.join(process.env.SystemRoot, 'explorer.exe'), [consoleUrl + '/'], { windowsHide: true, stdio: 'ignore' });
      browser.once('error', () => console.log('请在浏览器中手动打开上面的地址。'));
      browser.unref();
    }
    console.log('按回车停止本次启动的控制台及 Hub。请勿在有任务运行时停止。');
    process.stdin.once('data', stop);
    process.stdin.resume();
    await done;
    if (failure) throw new Error(failure);
  } finally {
    stopping = true;
    process.stdin.pause();
    for (const { child, ended } of children.reverse()) {
      if (child.connected) child.disconnect();
      const timer = setTimeout(() => child.kill(), 6500);
      await ended;
      clearTimeout(timer);
    }
    console.log('本次启动的进程已退出。');
  }
}

async function main() {
  if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 24) throw new Error('需要 Windows 和 Node.js 24+。');
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error('控制台端口无效。');
  if (!/^[a-z]:[\\/]/i.test(root) || path.resolve(root) === path.parse(root).root
    || (existsSync(root) && lstatSync(root).isSymbolicLink())) throw new Error('运行目录必须是本地独立目录。');
  const actual = existsSync(root) ? realpathSync(root) : path.resolve(realpathSync(path.dirname(root)), path.basename(root));
  const relative = path.relative(realpathSync(consoleDir), actual);
  if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) throw new Error('运行目录必须在控制台目录之外。');
  if (env.AGENT_AUTOLOOP_RULES || env.AGENT_AUTOLOOP_PUBLIC_URL) throw new Error('请先核对并移除外部规则或公网地址环境变量。');
  const [action, id] = process.argv.slice(2);
  if (action === 'install') return install(id);
  if (action === 'start') return start(false);
  if (action === 'check') {
    const report = await runDoctor({ phase: 'local', home: root, consoleUrl });
    for (const item of report.checks) {
      const detail = ['fail', 'pending'].includes(item.status) ? `：${item.detail.split('（依据：')[0]}` : '';
      console.log(`${item.status} ${item.id}${detail}`);
    }
    process.exitCode = report.exitCode;
    return;
  }
  if (action !== 'menu') throw new Error('用法：node scripts/windows.mjs menu | install codex | install claude | start | check');
  console.log(`NoMoTo Windows 本机版\n运行目录：${root}`);
  const input = createInterface({ input: process.stdin, output: process.stdout });
  let approved;
  try {
    if (!existsSync(configFile)) {
      console.log(`首次安装将从 ${UPSTREAM_URL}（MIT）下载内核，在运行目录生成密钥及本机规则。`);
      const selection = (await input.question('选择并同意安装：1 Codex / 2 Claude Code / 其他退出：')).trim();
      if (!['1', '2'].includes(selection)) return;
      await install(selection === '1' ? 'codex' : 'claude');
    }
    installed();
    approved = /^y$/i.test((await input.question(`启动本机 Hub、控制台并打开 ${consoleUrl}/ ？[y/N] `)).trim());
  } finally { input.close(); }
  if (approved) await start(true);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`NoMoTo：${error.message}`); process.exitCode = 1; });
}
