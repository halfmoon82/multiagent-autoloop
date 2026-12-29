import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { clearProbeCache, executableSearchDirs, probePlatform, probePlatformSync, resolveExecutable } from '../src/platform-probe.mjs';
import { readPlatformModels, sessionPlatforms } from '../src/platform-models.mjs';
import { antigravityAgent, easycodeAgent, isEasyCodeCommand } from '../src/platform-probe.mjs';
import { discoverPlatforms } from '../src/platform-models.mjs';
import { discoverModelCatalog } from '../src/model-catalog.mjs';

// Issue #501：平台可用性判定改实证探查。三个真机根因（Codex 自定义 provider、Claude 包装脚本、
// WorkBuddy ACP 从不探查）都在 launchd 同构的极简 PATH 下复现；断言只看判定、证据与可选性，不启动模型。

const lab = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'platform-probe-'));
  // Fixture executables use require(), even when TMPDIR is inside this ESM repository.
  writeFileSync(path.join(root, 'package.json'), '{"type":"commonjs"}');
  const env = { HOME: path.join(root, 'home'), PATH: '/usr/bin:/bin', CODEX_HOME: path.join(root, 'home', '.codex') };
  mkdirSync(env.CODEX_HOME, { recursive: true });
  clearProbeCache();
  return { root, env };
};
const nodeScript = (file, body) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!${process.execPath}\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};
const shellScript = (file, body) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};
const rulesConfig = (root, agents) => {
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents, rules: [] }));
  return { root, rulesFile };
};
// 轻量 shell 夹具：整套测试并行跑时才不会因 node 冷启动逼近 5s 探查超时。
const codexFixture = (file, { login = 'Not logged in' } = {}) => shellScript(file, `
if [ "$1 $2" = "login status" ]; then printf '%s\\n' '${login}'; exit 0; fi
if [ "$1" = "--version" ]; then printf 'codex-cli 9.9\\n'; exit 0; fi
exit 2
`);

test('可执行文件解析：PATH 命中、fnm/官方安装目录回退、登记绝对路径、缺失', () => {
  const { root, env } = lab();
  try {
    const bin = path.join(root, 'bin');
    nodeScript(path.join(bin, 'fixture-cli'), 'process.exit(0)');
    assert.deepEqual(resolveExecutable('fixture-cli', { ...env, PATH: bin }), { path: path.join(bin, 'fixture-cli'), source: 'PATH' });
    assert.equal(resolveExecutable('fixture-cli', env), null, '极简 PATH 下同目录以外找不到');

    const fnmBin = path.join(env.HOME, '.local', 'share', 'fnm', 'node-versions', 'v24.1.0', 'installation', 'bin');
    nodeScript(path.join(fnmBin, 'fnm-cli'), 'process.exit(0)');
    assert.deepEqual(resolveExecutable('fnm-cli', env), { path: path.join(fnmBin, 'fnm-cli'), source: 'fallback' });

    const official = path.join(env.HOME, '.claude', 'local');
    nodeScript(path.join(official, 'official-cli'), 'process.exit(0)');
    assert.deepEqual(resolveExecutable('official-cli', env), { path: path.join(official, 'official-cli'), source: 'fallback' });

    const absolute = nodeScript(path.join(root, 'abs-cli'), 'process.exit(0)');
    assert.deepEqual(resolveExecutable(absolute, env), { path: absolute, source: 'command' });
    assert.equal(resolveExecutable('/definitely/missing-cli-501', env), null);
    assert.equal(executableSearchDirs(env).includes('/opt/homebrew/bin'), process.platform !== 'win32');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Antigravity candidate uses the resolved agy executable and ACP args', () => {
  const { root, env } = lab();
  try {
    const bin = path.join(root, 'bin');
    const agy = nodeScript(path.join(bin, 'agy'), 'process.exit(0)');
    const configuredEnv = { ...env, PATH: bin };
    const agent = antigravityAgent({ env: configuredEnv, worker: 'w' });
    assert.deepEqual(agent.command, [agy, 'acp']);
    assert.equal(agent.use, 'acp');
    assert.equal(agent.worker, 'w');
    assert.equal(antigravityAgent({ env: { ...env, PATH: '' }, worker: 'w', resolve: () => null }), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Antigravity is virtual until registered and duplicate agy ACP hosts group together', () => {
  const { root, env } = lab();
  try {
    const agy = nodeScript(path.join(root, 'bin', 'agy'), 'process.exit(0)');
    const base = { agents: { codex: { use: 'codex', worker: 'worker-1', access: 'full' } }, rules: [] };
    const virtual = discoverPlatforms(base, { env: { ...env, PATH: path.dirname(agy) }, catalog: {}, probe: () => ({}) });
    assert.ok(virtual.some(platform => platform.id === 'antigravity' && platform.name === 'Antigravity'));
    assert.equal(Object.hasOwn(base.agents, 'antigravity'), false, 'read-only discovery must not register the executor');
    base.agents.registered = { name: 'Antigravity custom', use: 'acp', worker: 'worker-1', access: 'edit', command: [agy, 'acp', '--agent', 'default'] };
    const grouped = discoverPlatforms(base, { env: { ...env, PATH: path.dirname(agy) }, catalog: {}, probe: () => ({}) });
    assert.equal(grouped.filter(platform => platform.use === 'acp').length, 1);
    assert.equal(grouped.find(platform => platform.use === 'acp').id, 'registered');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Codex 自定义 model_provider（API key 鉴权）：极简 PATH 下回退解析 + provider 证据 → verified', async () => {
  const { root, env } = lab();
  try {
    const codex = codexFixture(path.join(env.HOME, '.local', 'bin', 'codex'));
    writeFileSync(path.join(env.CODEX_HOME, 'config.toml'),
      'model = "k3.1-pro"\nmodel_provider = "kimi"\n\n[model_providers.kimi]\nname = "Kimi"\nbase_url = "http://127.0.0.1:15723/coding/v1"\n');
    const result = await probePlatform({ use: 'codex' }, { env });
    assert.equal(result.executablePath, codex, '回退目录解析到真实可执行文件');
    assert.equal(result.authStatus, 'authenticated', '自定义 provider 不得因 login status 误报未登录');
    assert.equal(result.verdict, 'verified');
    const provider = result.evidence.find(item => item.source === 'config-provider');
    assert.equal(provider?.outcome, 'positive');
    assert.match(provider.detail, /kimi/);
    assert.match(result.evidence.find(item => item.source === 'executable').detail, /回退/);
    assert.equal(result.evidence.find(item => item.source === 'cli-status').outcome, 'negative', 'login status 的 Not logged in 如实记录但不作最终结论');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Claude 包装脚本 + fnm 回退：launchd 极简 PATH 下同 wrapper 同 env 探查 → verified', async () => {
  const { root, env } = lab();
  try {
    const fnmBin = path.join(env.HOME, '.local', 'share', 'fnm', 'node-versions', 'v24.2.0', 'installation', 'bin');
    const claude = shellScript(path.join(fnmBin, 'claude'), `
[ "$PROBE_MARKER" = "probe-env" ] || exit 9
if [ "$1 $2 $3" = "auth status --json" ]; then printf '{"loggedIn":true}\\n'; exit 0; fi
if [ "$1" = "--version" ]; then printf '2.0.0 (Claude Code)\\n'; exit 0; fi
exit 2
`);
    const marked = { ...env, PROBE_MARKER: 'probe-env' };

    // 裸命令：极简 PATH 不含 fnm，靠常见安装位置回退解析
    const bare = await probePlatform({ use: 'claude' }, { env: marked });
    assert.equal(bare.executablePath, claude);
    assert.equal(bare.verdict, 'verified');
    assert.match(bare.evidence.find(item => item.source === 'executable').detail, /回退/);

    // 包装脚本：与真实启动同一 wrapper、同一 env（缺 env 时包装脚本失败 → 不冒充已登录）
    const wrapper = shellScript(path.join(root, 'bin', 'claude-wrapper'), `exec "${claude}" "$@"`);
    const viaWrapper = await probePlatform({ use: 'claude', program: wrapper }, { env: marked });
    assert.equal(viaWrapper.executablePath, wrapper);
    assert.equal(viaWrapper.authStatus, 'authenticated');
    assert.equal(viaWrapper.verdict, 'verified');
    const withoutEnv = await probePlatform({ use: 'claude', program: wrapper }, { env: { ...env, PROBE_MARKER: 'other' } });
    assert.notEqual(withoutEnv.verdict, 'verified', '探测不额外注入 env，必须与启动环境一致');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Claude 包装脚本进程起不来（command not found）判 broken，并给出负向证据', async () => {
  const { root, env } = lab();
  try {
    const wrapper = shellScript(path.join(root, 'bin', 'broken-wrapper'), 'exec /nonexistent/claude-501-dir/claude "$@"');
    const result = await probePlatform({ use: 'claude', program: wrapper }, { env });
    assert.equal(result.verdict, 'broken');
    const liveness = result.evidence.find(item => item.source === 'liveness');
    assert.equal(liveness?.outcome, 'negative');
    assert.match(liveness.detail, /无法启动|未找到/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Claude 显式未登录且无其他凭据 → unauthenticated/broken；输出不可识别 → unknown', async () => {
  const { root, env } = lab();
  try {
    const claude = shellScript(path.join(env.HOME, '.local', 'bin', 'claude'), `
if [ "$1 $2 $3" = "auth status --json" ]; then printf '{"loggedIn":false}\\n'; exit 1; fi
exit 2
`);
    const out = await probePlatform({ use: 'claude' }, { env });
    assert.equal(out.authStatus, 'unauthenticated');
    assert.equal(out.verdict, 'broken');
    assert.match(out.evidence.find(item => item.source === 'cli-status').detail, /未登录|loggedIn=false/);

    writeFileSync(claude, '#!/bin/sh\nif [ "$1 $2 $3" = "auth status --json" ]; then printf \'mystery status\\n\'; exit 0; fi\nexit 2\n');
    const unknown = await probePlatform({ use: 'claude' }, { env });
    assert.equal(unknown.verdict, 'unknown');
    assert.equal(unknown.authStatus, 'unknown');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('unknown 可选（带原因），broken 禁用（带修复提示）', () => {
  const { root, env } = lab();
  const prev = { HOME: process.env.HOME, PATH: process.env.PATH };
  try {
    const claude = shellScript(path.join(env.HOME, '.local', 'bin', 'claude'), `
if [ "$1 $2 $3" = "auth status --json" ]; then printf 'mystery status\\n'; exit 0; fi
exit 2
`);
    process.env.HOME = env.HOME;
    process.env.PATH = env.PATH;
    const config = rulesConfig(root, { claude: { use: 'claude', program: claude, access: 'edit' } });
    const options = { catalog: { claude: () => ['haiku'] }, probe: agent => probePlatformSync(agent, { env }) };
    const platform = readPlatformModels(config, options).platforms.find(item => item.id === 'claude');
    assert.equal(platform.availability, 'unknown');
    assert.equal(platform.sessionSelectable, true, 'unknown 不再禁用切换');
    assert.ok(platform.unavailableReason, 'unknown 必须带原因文案');
    assert.ok(platform.evidence.some(item => item.source === 'cli-status'), '证据透出到平台数据');
    assert.deepEqual(sessionPlatforms(config, options).map(item => item.id), ['claude']);

    const broken = shellScript(path.join(root, 'bin', 'broken-wrapper'), 'exec /nonexistent/claude-501-dir/claude "$@"');
    const brokenConfig = rulesConfig(root, { claude: { use: 'claude', program: broken, access: 'edit' } });
    const disabled = readPlatformModels(brokenConfig, options).platforms.find(item => item.id === 'claude');
    assert.equal(disabled.availability, 'unavailable');
    assert.equal(disabled.sessionSelectable, false, 'broken 必须禁用切换');
    assert.match(disabled.unavailableReason, /无法启动|未找到|安装/);
    assert.deepEqual(sessionPlatforms(brokenConfig, options), []);
  } finally {
    if (prev.HOME === undefined) delete process.env.HOME; else process.env.HOME = prev.HOME;
    if (prev.PATH === undefined) delete process.env.PATH; else process.env.PATH = prev.PATH;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Easy Code candidate is virtual, groups with a registered host, and uses console-acp', () => {
  const { root, env } = lab();
  try {
    const bin = path.join(root, 'bin');
    const easycode = nodeScript(path.join(bin, 'easycode'), 'process.exit(0)');
    const configuredEnv = { ...env, PATH: bin };
    const candidate = easycodeAgent({ env: configuredEnv, worker: 'w' });
    assert.deepEqual(candidate.command, [easycode, '--acp']);
    assert.equal(candidate.use, 'console-acp');
    assert.equal(candidate.name, 'Easy Code');
    assert.equal(isEasyCodeCommand(candidate.command), true);
    assert.equal(easycodeAgent({ env: configuredEnv, worker: '' }), null);
    const base = { agents: { codex: { use: 'codex', worker: 'w', access: 'edit' } }, rules: [] };
    const discovered = discoverPlatforms(base, { env: configuredEnv, catalog: {}, probe: () => ({}) });
    assert.equal(discovered.filter(platform => platform.id === 'easycode').length, 1);
    assert.equal(discovered.find(platform => platform.id === 'easycode').name, 'Easy Code');
    const registered = { agents: { myeasy: { name: 'Easy Code', worker: 'w', use: 'acp', command: [easycode, '--acp'], access: 'edit' } }, rules: [] };
    const grouped = discoverPlatforms(registered, { env: configuredEnv, catalog: {}, probe: () => ({}) });
    assert.equal(grouped.filter(platform => /^(?:easycode|myeasy)$/.test(platform.id)).length, 1, '已登记 Easy Code 时不得再生成虚拟同名平台');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Easy Code probe distinguishes missing/expired credentials from a logged-in host', async () => {
  const { root, env } = lab();
  try {
    const bin = path.join(root, 'bin');
    const easycode = nodeScript(path.join(bin, 'easycode'), `
if (process.argv.includes('--version')) { console.log('1.1.110'); process.exit(0); }
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let request; try { request = JSON.parse(line); } catch { return; }
  if (request.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, authMethods: [{ id: 'proxy-auth' }] } }) + '\\n');
  else if (request.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'easy', modes: { availableModes: [{ id: 'default' }, { id: 'yolo' }], currentModeId: 'yolo' }, models: { availableModels: [{ modelId: 'auto', name: 'Auto' }], currentModelId: 'auto' } } }) + '\\n');
});
setInterval(() => {}, 1000);
`);
    const configuredEnv = { ...env, PATH: bin };
    const agent = { name: 'Easy Code', worker: 'w', use: 'console-acp', access: 'edit', command: [easycode, '--acp'] };
    const missing = await probePlatform(agent, { env: configuredEnv, ttlMs: 0 });
    assert.equal(missing.sessionAdapter, 'verified-acp');
    assert.equal(missing.authStatus, 'unauthenticated');
    assert.equal(missing.verdict, 'broken');
    assert.ok(missing.evidence.some(item => item.source === 'config-credentials' && item.outcome === 'negative'));
    const authDir = path.join(env.HOME, '.easycode-user');
    mkdirSync(authDir, { recursive: true });
    const secret = 'fixture-easycode-access-do-not-return';
    writeFileSync(path.join(authDir, 'jwt-token.json'), JSON.stringify({ accessToken: secret, expiresAt: Date.now() + 600_000 }));
    clearProbeCache();
    const authenticated = await probePlatform(agent, { env: configuredEnv, ttlMs: 0 });
    assert.equal(authenticated.authStatus, 'authenticated');
    assert.equal(authenticated.verdict, 'verified');
    assert.equal(JSON.stringify(authenticated).includes(secret), false, '凭据值不得进入探查结果');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('WorkBuddy/ACP：完成 initialize 握手 + 模型清单即正向证据 → verified（不再恒为未知）', async () => {
  const { root, env } = lab();
  const prev = { HOME: process.env.HOME, PATH: process.env.PATH };
  try {
    const acp = nodeScript(path.join(env.HOME, '.local', 'bin', 'codebuddy'), `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let request; try { request = JSON.parse(line); } catch { return; }
  if (request.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } }) + '\\n');
  else if (request.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { models: { currentModelId: 'hy4std', availableModels: [{ modelId: 'hy4std', name: 'Hy4 Std' }] } } }) + '\\n');
});
setInterval(() => {}, 1000);
`);
    const agent = { use: 'acp', command: [acp, '--acp'], access: 'edit' };
    process.env.HOME = env.HOME;
    process.env.PATH = env.PATH;
    await discoverModelCatalog(agent);
    const result = await probePlatform(agent, { env });
    assert.equal(result.sessionAdapter, 'verified-acp');
    assert.equal(result.authStatus, 'authenticated');
    assert.equal(result.verdict, 'verified');
    const sources = result.evidence.map(item => item.source);
    assert.ok(sources.includes('acp-handshake'), '握手是证据');
    assert.ok(sources.includes('acp-models'), '模型清单是证据');
  } finally {
    if (prev.HOME === undefined) delete process.env.HOME; else process.env.HOME = prev.HOME;
    if (prev.PATH === undefined) delete process.env.PATH; else process.env.PATH = prev.PATH;
    rmSync(root, { recursive: true, force: true });
  }
});

test('探查结果带 TTL 缓存：窗口内复用，过期后重探', async () => {
  const { root, env } = lab();
  try {
    const counter = path.join(root, 'calls.txt');
    shellScript(path.join(env.HOME, '.local', 'bin', 'codex'), `
printf x >> '${counter}'
if [ "$1 $2" = "login status" ]; then printf 'Logged in using ChatGPT\\n'; exit 0; fi
exit 2
`);
    const first = await probePlatform({ use: 'codex' }, { env, ttlMs: 60_000 });
    const second = await probePlatform({ use: 'codex' }, { env, ttlMs: 60_000 });
    assert.equal(second, first, 'TTL 内直接复用缓存对象');
    assert.equal(readFileSync(counter, 'utf8'), 'x', '缓存窗口内不重复启动 CLI');
    await probePlatform({ use: 'codex' }, { env, ttlMs: 0 });
    assert.equal(readFileSync(counter, 'utf8'), 'xx', 'TTL 过期后重探');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('证据只记录 key 存在性，不读取、不落任何凭据值', async () => {
  const { root, env } = lab();
  try {
    shellScript(path.join(env.HOME, '.local', 'bin', 'claude'), `
if [ "$1 $2 $3" = "auth status --json" ]; then printf 'mystery status\\n'; exit 0; fi
exit 2
`);
    const secret = 'sk-very-secret-501-value';
    const result = await probePlatform({ use: 'claude' }, { env: { ...env, ANTHROPIC_API_KEY: secret } });
    const envKey = result.evidence.find(item => item.source === 'env-key');
    assert.equal(envKey?.outcome, 'positive');
    assert.match(envKey.detail, /ANTHROPIC_API_KEY/);
    assert.equal(result.authStatus, 'authenticated', '任一正向证据即 authenticated');
    assert.equal(JSON.stringify(result).includes(secret), false, '凭据值不得进入探查结果');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('WorkBuddy/CodeBuddy ACP 返回 Authentication required 时判为 unauthenticated/broken 并提示排查登录与沙盒', async () => {
  const { root, env } = lab();
  const prev = { HOME: process.env.HOME, PATH: process.env.PATH };
  try {
    const acp = nodeScript(path.join(env.HOME, '.local', 'bin', 'codebuddy'), `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let request; try { request = JSON.parse(line); } catch { return; }
  if (request.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, authMethods: [{ id: 'internal', name: 'Login with WeChat' }] } }) + '\\n');
  } else if (request.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Authentication required', data: { category: 'auth' } } }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`);
    process.env.HOME = env.HOME;
    process.env.PATH = env.PATH;
    const result = await probePlatform({ use: 'acp', command: [acp, '--acp', '--permission-mode', 'default'], access: 'edit' }, { env });
    assert.equal(result.sessionAdapter, 'verified-acp');
    assert.equal(result.authStatus, 'unauthenticated');
    assert.equal(result.verdict, 'broken');
    const authEvidence = result.evidence.find(item => item.source === 'cli-status' && item.outcome === 'negative');
    assert.ok(authEvidence, '必须记录 cli-status 负向证据');
    assert.match(authEvidence.detail, /登录.*沙盒|Authentication required/);
  } finally {
    if (prev.HOME === undefined) delete process.env.HOME; else process.env.HOME = prev.HOME;
    if (prev.PATH === undefined) delete process.env.PATH; else process.env.PATH = prev.PATH;
    rmSync(root, { recursive: true, force: true });
  }
});
