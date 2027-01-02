import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, chmodSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  defaultProbeAsync, discoverPlatforms, readPlatformModels, applyPlatformModels, suggestedSettings, sessionLaunch, sessionPlatforms, tierAgentId, parseTierAgent, PlatformModelsError,
} from '../src/platform-models.mjs';
import { loadEnabledTiers, TIERS } from '../src/dag-tier.mjs';
import { assertDagConsumers } from '../src/dag-wiring.mjs';
import { dagPlatformEventType } from '../src/dag-routing.mjs';
import { resolveFallback, loadPolicy } from '../src/detour-policy.mjs';
import { recordDetour, markProbeResult, readDetours } from '../src/detour.mjs';
import { loadConsoleConfig, saveMaxSessions } from '../src/config.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { initialDraft } from '../public/admin-platform-models.mjs';
import { initialAdminDraft } from '../mobile/src/core/admin.mjs';
import { listen, close } from './helpers.mjs';

const catalog = { acp: () => ['hy4flash-free', 'hy4std', 'deepseek-v4-pro'], codex: () => ['deepseek-v4.1-flash', 'kimi-for-coding', 'k3.1-pro'], claude: () => ['haiku', 'sonnet', 'opus'] };
const verifiedProbe = agent => ({ executable: true, authStatus: 'authenticated', sessionAdapter: agent.use === 'acp' ? 'verified-acp' : ['codex', 'claude'].includes(agent.use) ? 'native' : null });
const baseRules = () => ({
  sources: { local: { name: 'local' } },
  agents: {
    workbuddy: { name: 'WorkBuddy AI', worker: 'w', use: 'acp', command: ['/bin/wb.sh', '--acp'], access: 'full', sessionAdapter: 'verified-acp' },
    claude: { name: 'Claude Code', worker: 'w', use: 'claude', access: 'full', model: 'claude-sonnet-5-5' },
    'codex-full': { name: 'Codex 可写调度', worker: 'w', use: 'codex', access: 'full' },
    scan: { name: 'scan', worker: 'w', use: 'command', command: ['/bin/scan'] },
  },
  rules: [
    { name: 'DAG自动开发', when: { source: 'local', types: ['dag.auto.dev'] }, to: 'workbuddy', cwd: '/p/auto', prompt: 'dev', parallel: 5, resume: false },
    { name: 'DAG自动审阅', when: { source: 'local', types: ['dag.auto.review'] }, to: 'claude', cwd: '/p/auto', prompt: 'review', resume: false },
    { name: '旧链开发', when: { source: 'local', types: ['dag.node.dev'] }, to: 'workbuddy', cwd: '/p/auto', prompt: 'x', resume: false },
    { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'codex-full', cwd: '/p/auto', prompt: 's', resume: true },
  ],
});
const setup = (rules = baseRules()) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pm-'));
  const config = { root, rulesFile: path.join(root, 'rules.json') };
  writeFileSync(config.rulesFile, JSON.stringify(rules, null, 2));
  return config;
};
const rulesOf = config => JSON.parse(readFileSync(config.rulesFile, 'utf8'));
const settings = (over = {}) => ({
  enabled: true,
  platforms: {
    workbuddy: { light: 'hy4flash-free', standard: 'hy4std', heavy: 'deepseek-v4-pro' },
    claude: { light: 'haiku', standard: 'claude-sonnet-5-5', heavy: 'opus' },
    'codex-full': { light: 'deepseek-v4.1-flash', standard: 'kimi-for-coding', heavy: 'k3.1-pro' },
  },
  roles: { dev: { primary: 'workbuddy', fallback: 'claude' }, review: { primary: 'claude', fallback: 'codex-full' }, coord: { primary: 'codex-full', fallback: 'claude' } },
  sessions: { coord: { tier: 'light' }, design: { platform: 'codex-full', tier: 'standard' }, normal: { platform: 'codex-full', tier: 'light' } },
  ...over,
});
const opts = { check: async () => {}, catalog, dagProjects: ['/p/auto'] };

test('保存计费设置接通原生执行入口：启动前冻结，重试不重写，重存不嵌套包装', { skip: process.platform === 'win32' }, async t => {
  const raw = baseRules();
  raw.agents.claude.program = process.execPath;
  raw.agents['codex-full'].program = process.execPath;
  const config = setup(raw);
  t.after(() => rmSync(config.root, { recursive: true, force: true }));
  const input = settings({ billingByPlatform: { claude: 'subscription', 'codex-full': 'pay-as-you-go' } });
  await applyPlatformModels(config, input, { ...opts, probePlatform: async agent => verifiedProbe(agent) });
  const saved = rulesOf(config);
  for (const [id, want] of [['codex-full', 'pay-as-you-go'], ['claude', 'subscription']]) {
    const dir = path.join(config.root, 'worker', 'runs', id === 'claude' ? '43-1' : '42-1');
    mkdirSync(dir, { recursive: true });
    const contextFile = path.join(dir, 'context.json');
    writeFileSync(contextFile, '{}');
    // A real child reads the snapshot as its first action. Without the launcher this returns null.
    const code = "const fs=require('node:fs'),path=require('node:path');const f=path.join(path.dirname(process.env.AGENT_AUTOLOOP_CONTEXT),'billing-snapshot.json');console.log(fs.existsSync(f)?fs.readFileSync(f,'utf8'):'null')";
    const run = () => JSON.parse(execFileSync(saved.agents[id].program, ['-e', code], {
      encoding: 'utf8', env: { ...process.env, AGENT_AUTOLOOP_CONTEXT: contextFile },
    }));
    assert.deepEqual(run(), { platform: id, mode: want });
    const changed = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json')));
    changed.billingByPlatform[id] = 'unknown';
    writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify(changed));
    assert.deepEqual(run(), { platform: id, mode: want });
    assert.equal(saved.agents[`${id}-tier-standard`].program, saved.agents[id].program);
  }
  await applyPlatformModels(config, input, { ...opts, probePlatform: async agent => verifiedProbe(agent) });
  assert.equal(rulesOf(config).agents.claude.program, saved.agents.claude.program);
});

test('平台计费方式按本机保存，缺省未知，旧客户端保存不覆盖，非法值拒绝', async () => {
  const first = setup();
  const second = setup();
  try {
    const before = readPlatformModels(first, { catalog, probe: verifiedProbe });
    assert.equal(before.platforms.find(item => item.id === 'workbuddy').billingMode, 'unknown');
    await applyPlatformModels(first, settings({ billingByPlatform: { workbuddy: 'subscription', claude: 'pay-as-you-go' } }), opts);
    let data = readPlatformModels(first, { catalog, probe: verifiedProbe });
    assert.equal(data.platforms.find(item => item.id === 'workbuddy').billingMode, 'subscription');
    assert.equal(data.platforms.find(item => item.id === 'claude').billingMode, 'pay-as-you-go');
    assert.equal(initialDraft(data).billingByPlatform.claude, 'pay-as-you-go');
    assert.equal(initialAdminDraft(data).billingByPlatform.workbuddy, 'subscription');
    assert.equal(readPlatformModels(second, { catalog, probe: verifiedProbe }).platforms.find(item => item.id === 'claude').billingMode, 'unknown');
    await applyPlatformModels(first, settings(), opts);
    data = readPlatformModels(first, { catalog, probe: verifiedProbe });
    assert.equal(data.platforms.find(item => item.id === 'claude').billingMode, 'pay-as-you-go');
    await assert.rejects(applyPlatformModels(first, settings({ billingByPlatform: { claude: 'free' } }), opts), /计费方式/);
    assert.equal(readPlatformModels(first, { catalog, probe: verifiedProbe }).platforms.find(item => item.id === 'claude').billingMode, 'pay-as-you-go');
  } finally { rmSync(first.root, { recursive: true, force: true }); rmSync(second.root, { recursive: true, force: true }); }
});

test('native Codex and Claude expose guarded full access and retain an explicit off setting at launch', async () => {
  const config = setup();
  try {
    const rows = discoverPlatforms(baseRules(), { catalog, probe: verifiedProbe, includeAntigravity: false });
    for (const use of ['codex', 'claude']) {
      const row = rows.find(item => item.use === use);
      if (process.platform === 'win32') {
        const disabled = { supported: false, enabled: false, modeId: null, configId: null };
        assert.deepEqual(row.fullAccess, disabled);
        for (const enabled of [true, false]) {
          writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify({ fullAccessByPlatform: { [row.id]: enabled } }));
          assert.deepEqual((await sessionLaunch(config, 'normal', row.id, { probe: verifiedProbe })).fullAccess, disabled);
        }
        continue;
      }
      assert.equal(row.fullAccess.supported, true);
      assert.equal(row.fullAccess.guardedNative, true);
      const launch = await sessionLaunch(config, 'normal', row.id, { probe: verifiedProbe });
      assert.equal(launch.fullAccess.enabled, true);
      writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify({ fullAccessByPlatform: { [row.id]: false } }));
      assert.equal((await sessionLaunch(config, 'normal', row.id, { probe: verifiedProbe })).fullAccess.enabled, false);
    }
  } finally { rmSync(config.root, { recursive: true, force: true }); }
});

test('background ACP development tiers keep edit/default and model flags without private rule fields', async () => {
  const raw = baseRules();
  raw.agents.workbuddy = { name: 'WorkBuddy', worker: 'w', use: 'console-acp', access: 'edit', command: ['/bin/codebuddy', '--acp', '--permission-mode', 'default'] };
  const config = setup(raw);
  await applyPlatformModels(config, settings(), { ...opts, probe: agent => ({ ...verifiedProbe(agent), sessionAdapter: agent.use === 'console-acp' ? 'verified-acp' : verifiedProbe(agent).sessionAdapter }) });
  const saved = rulesOf(config);
  for (const [tier, model] of [['light', 'hy4flash-free'], ['standard', 'hy4std'], ['heavy', 'deepseek-v4-pro']]) {
    const agent = saved.agents[`workbuddy-tier-${tier}`];
    assert.equal(agent.use, 'hub-acp');
    assert.equal(agent.access, 'edit');
    assert.deepEqual(agent.command, ['/bin/codebuddy', '--acp', '--permission-mode', 'default', '--model', model]);
    assert.deepEqual(Object.keys(agent).sort(), ['access', 'command', 'name', 'use', 'worker']);
  }
});

test('Antigravity task tiers send model markers through the Hub worker, never to agy', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pm-antigravity-tiers-'));
  const agy = path.join(root, 'agy');
  const raw = baseRules();
  raw.agents.antigravity = { name: 'Antigravity', worker: 'w', use: 'acp', command: [agy, 'acp'], access: 'edit' };
  const config = setup(raw);
  config.port = 50761;
  try {
    writeFileSync(agy, `#!${process.execPath}\nif (process.argv[2] === '--version') { console.log('fixture agy'); process.exit(0); }\nprocess.stdin.on('data', chunk => { const request = JSON.parse(chunk.toString()); const result = request.id === 1 ? { protocolVersion: 1 } : { sessionId: 'fixture', configOptions: [{ id: 'mode', options: [{ value: 'default' }, { value: 'accept-edits' }] }] }; process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n'); });\n`);
    chmodSync(agy, 0o755);
    const input = settings({
      platforms: { ...settings().platforms, antigravity: { light: 'gemini-4-neon-high', standard: 'gemini-4-neon-xhigh', heavy: 'gemini-4-hydrogen-medium' } },
      roles: { dev: { primary: 'antigravity', fallback: 'claude' }, review: { primary: 'antigravity', fallback: 'codex-full' }, coord: { primary: 'antigravity', fallback: 'claude' } },
      sessions: { coord: { tier: 'light' }, design: { platform: 'antigravity', tier: 'light' }, normal: { platform: 'antigravity', tier: 'standard' } },
    });
    await applyPlatformModels(config, input, {
      ...opts,
      env: { ...process.env, HOME: root },
    });
    const saved = rulesOf(config);
    for (const [tier, model] of [['light', 'gemini-4-neon-high'], ['standard', 'gemini-4-neon-xhigh'], ['heavy', 'gemini-4-hydrogen-medium']]) {
      const agent = saved.agents[`antigravity-tier-${tier}`];
      assert.equal(agent.use, 'hub-acp', 'task tiers must run in the Hub background');
      assert.deepEqual(agent.command, [agy, 'acp', '--model', model], 'the model marker travels with the task command and is stripped before agy starts');
      assert.equal(agent.model, model);
    }
    assert.ok(existsSync(path.join(config.root, 'plugins/console-acp/agent.ts')));
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(config.root, { recursive: true, force: true }); }
});

test('Easy Code virtual host persists console-acp agent and generates hub-acp tiers', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pm-easycode-'));
  const bin = path.join(root, 'bin'); const easycode = path.join(bin, 'easycode');
  mkdirSync(bin, { recursive: true });
  writeFileSync(easycode, '#!/bin/sh\nexit 0\n'); chmodSync(easycode, 0o755);
  const config = setup(baseRules());
  config.port = 50761;
  try {
    const input = settings({
      platforms: { ...settings().platforms, easycode: { light: 'easy-a', standard: 'easy-b', heavy: 'easy-c' } },
      roles: { dev: { primary: 'easycode', fallback: 'claude' }, review: { primary: 'claude', fallback: 'codex-full' }, coord: { primary: 'easycode', fallback: 'claude' } },
      sessions: { coord: { tier: 'light' }, design: { platform: 'easycode', tier: 'light' }, normal: { platform: 'easycode', tier: 'standard' } },
    });
    await applyPlatformModels(config, input, {
      ...opts,
      env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}` },
      probePlatform: async agent => ({ ...verifiedProbe(agent), sessionAdapter: ['acp', 'console-acp'].includes(agent.use) ? 'verified-acp' : verifiedProbe(agent).sessionAdapter }),
    });
    const saved = rulesOf(config);
    assert.equal(saved.agents.easycode.use, 'console-acp');
    assert.deepEqual(saved.agents.easycode.command, [easycode, '--acp']);
    for (const [tier, model] of [['light', 'easy-a'], ['standard', 'easy-b'], ['heavy', 'easy-c']]) {
      const agent = saved.agents[`easycode-tier-${tier}`];
      assert.equal(agent.use, 'hub-acp', 'Easy Code tiers must run through the Hub ACP worker');
      assert.equal(agent.access, 'edit');
      assert.deepEqual(agent.command, [easycode, '--acp', '--model', model]);
    }
    assert.ok(existsSync(path.join(config.root, 'plugins/console-acp/agent.ts')));
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(config.root, { recursive: true, force: true }); }
});

test('Easy Code default model reads Easy Code settings, never WorkBuddy settings', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pm-easycode-model-'));
  const home = path.join(root, 'home');
  try {
    mkdirSync(path.join(home, '.codebuddy'), { recursive: true });
    writeFileSync(path.join(home, '.codebuddy', 'settings.json'), JSON.stringify({ model: 'workbuddy-model' }));
    const raw = { agents: { easycode: { name: 'Easy Code', worker: 'w', use: 'console-acp', command: ['/bin/easycode', '--acp'], access: 'edit' } }, rules: [] };
    const previousHome = process.env.HOME;
    try {
      process.env.HOME = home;
      const env = { ...process.env, HOME: home };
      const withoutEasySettings = discoverPlatforms(raw, { env, catalog: {}, probe: () => ({}), includeAntigravity: false }).find(platform => platform.id === 'easycode');
      assert.equal(withoutEasySettings.defaultModel, null, '不得回退读取 WorkBuddy 的 ~/.codebuddy/settings.json');
      mkdirSync(path.join(home, '.easycode-user'), { recursive: true });
      writeFileSync(path.join(home, '.easycode-user', 'settings.json'), JSON.stringify({ preferredModel: 'easy-preferred' }));
      const withEasySettings = discoverPlatforms(raw, { env, catalog: {}, probe: () => ({}), includeAntigravity: false }).find(platform => platform.id === 'easycode');
      assert.equal(withEasySettings.defaultModel, 'easy-preferred');
    } finally {
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Antigravity worker plugin targets the console actual ephemeral listen port', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pm-antigravity-port-'));
  const agy = path.join(root, 'agy');
  const raw = baseRules();
  raw.agents.antigravity = { name: 'Antigravity', worker: 'w', use: 'acp', command: [agy, 'acp'], access: 'edit' };
  const config = setup(raw);
  config.platformCheck = async () => {};
  const server = createConsoleServer({ ...config, host: '127.0.0.1', port: 0, hubUrl: 'http://127.0.0.1:1', ownerKey: 'test-owner' });
  let restartedServer;
  try {
    writeFileSync(agy, `#!${process.execPath}\nif (process.argv[2] === '--version') { console.log('fixture agy'); process.exit(0); }\nprocess.stdin.on('data', chunk => { const request = JSON.parse(chunk.toString()); const result = request.id === 1 ? { protocolVersion: 1 } : { sessionId: 'fixture', configOptions: [{ id: 'mode', options: [{ value: 'default' }, { value: 'accept-edits' }] }] }; process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n'); });\n`);
    chmodSync(agy, 0o755);
    const url = await listen(server);
    const response = await fetch(`${url}/api/admin/platform-models`, {
      method: 'PUT', headers: { origin: url, 'x-console-request': '1', 'content-type': 'application/json' },
      body: JSON.stringify(settings({
        platforms: { ...settings().platforms, antigravity: { light: 'gemini-4-neon-high', standard: 'gemini-4-neon-xhigh', heavy: 'gemini-4-hydrogen-medium' } },
        roles: { dev: { primary: 'antigravity', fallback: 'claude' }, review: { primary: 'antigravity', fallback: 'codex-full' }, coord: { primary: 'antigravity', fallback: 'claude' } },
        sessions: { coord: { tier: 'light' }, design: { platform: 'antigravity', tier: 'light' }, normal: { platform: 'antigravity', tier: 'standard' } },
      })),
    });
    assert.equal(response.status, 200, await response.text());
    const pluginPath = path.join(config.root, 'plugins/console-acp/agent.ts');
    const plugin = readFileSync(pluginPath, 'utf8');
    assert.ok(plugin.includes(url), `plugin must call the actual listener ${url}`);
    restartedServer = createConsoleServer({ ...config, host: '127.0.0.1', port: 0, hubUrl: 'http://127.0.0.1:1', ownerKey: 'test-owner' });
    const restartedUrl = await listen(restartedServer);
    assert.notEqual(restartedUrl, url, 'restart should simulate a different random listening port');
    const restartedPlugin = readFileSync(pluginPath, 'utf8');
    assert.ok(restartedPlugin.includes(restartedUrl), `plugin must be refreshed to the restarted listener ${restartedUrl}`);
    assert.ok(!restartedPlugin.includes(url), `plugin must not retain stale listener ${url}`);
  } finally {
    if (restartedServer?.listening) await close(restartedServer);
    if (server.listening) await close(server);
    rmSync(root, { recursive: true, force: true });
    rmSync(config.root, { recursive: true, force: true });
  }
});

test('平台自动发现：只列 AI 执行者，排除脚本与生成的分档执行者；带默认模型与可选模型', () => {
  const raw = baseRules();
  raw.agents['workbuddy-tier-light'] = { ...raw.agents.workbuddy };
  raw.agents.gemini = { name: 'Gemini CLI', worker: 'w', use: 'gemini', access: 'full' };
  const list = discoverPlatforms(raw, { catalog, probe: verifiedProbe, includeAntigravity: false });
  assert.deepEqual(list.map(p => p.id).sort(), ['claude', 'codex-full', 'gemini', 'workbuddy']);
  assert.deepEqual(list.find(p => p.id === 'claude').models, ['haiku', 'sonnet', 'opus', 'claude-sonnet-5-5'], '平台默认模型总在可选清单里');
  assert.equal(list.find(p => p.id === 'claude').defaultModel, 'claude-sonnet-5-5');
  assert.equal(list.find(p => p.id === 'gemini').models, null, '读不到清单 → 手填');
  assert.equal(list.find(p => p.id === 'codex-full').sessionCapable, true);
  assert.equal(list.find(p => p.id === 'workbuddy').sessionCapable, true, 'WorkBuddy 经 ACP 接入会话（安全靠控制台权限矩阵 + 决策卡）');
  assert.equal(list.find(p => p.id === 'claude').sessionCapable, true, 'Claude Code 经 claude-agent-acp 接入会话');
  assert.equal(list.find(p => p.id === 'gemini').sessionCapable, false, '没有会话适配器的程序不可选');
});

test('平台状态区分可用性、认证、会话能力与精确模型清单', () => {
  const raw = baseRules();
  raw.agents.workbuddy.sessionAdapter = 'verified-acp';
  raw.agents.gemini = { name: 'Gemini CLI', worker: 'w', use: 'gemini', access: 'edit', command: ['/missing/gemini'] };
  const probes = {
    codex: () => ({ executable: true, authStatus: 'authenticated', sessionAdapter: 'native' }),
    claude: () => ({ executable: true, authStatus: 'unauthenticated', sessionAdapter: 'native' }),
    acp: () => ({ executable: true, authStatus: 'unknown', sessionAdapter: 'verified-acp' }),
    gemini: () => ({ executable: false, authStatus: 'unknown', sessionAdapter: null }),
  };
  const list = discoverPlatforms(raw, { catalog, probe: agent => probes[agent.use]?.(agent) || {} });
  const codex = list.find(platform => platform.use === 'codex');
  const claudeEntry = list.find(platform => platform.use === 'claude');
  const buddy = list.find(platform => platform.use === 'acp');
  const gemini = list.find(platform => platform.use === 'gemini');
  assert.deepEqual([codex.availability, codex.authStatus, codex.sessionCapable], ['available', 'authenticated', true]);
  assert.deepEqual([claudeEntry.availability, claudeEntry.authStatus, claudeEntry.sessionCapable], ['unauthenticated', 'unauthenticated', true]);
  assert.deepEqual([buddy.availability, buddy.authStatus, buddy.sessionCapable], ['unknown', 'unknown', true]);
  assert.equal(gemini.availability, 'unavailable');
  assert.match(gemini.unavailableReason, /可执行文件/);
  assert.deepEqual(buddy.models, ['hy4flash-free', 'hy4std', 'deepseek-v4-pro']);
});

test('verified full-access platforms default on, saved false remains off, unsupported stays off', () => {
  const config = setup(baseRules());
  const fullAccessCapability = agent => agent.use === 'codex' ? { configId: 'mode', modeId: 'verified-full-access-mode' } : null;
  const read = () => readPlatformModels(config, { catalog, probe: verifiedProbe, fullAccessCapability, includeAntigravity: false });
  assert.equal(read().platforms.find(platform => platform.use === 'codex').fullAccess.enabled, true);
  writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify({ fullAccessByPlatform: { 'codex-full': false } }));
  assert.equal(read().platforms.find(platform => platform.use === 'codex').fullAccess.enabled, false);
  const unsupported = discoverPlatforms(baseRules(), { catalog, probe: verifiedProbe, fullAccessCapability: () => null, includeAntigravity: false })
    .find(platform => platform.use === 'codex');
  assert.deepEqual(unsupported.fullAccess, { supported: false, enabled: false, modeId: null, configId: null });
  rmSync(config.root, { recursive: true, force: true });
});

test('easycode fullAccess capability requires ACP default mode and respects saved toggle', () => {
  const easyRules = {
    version: 1,
    agents: {
      easycode: { use: 'acp', access: 'edit', name: 'Easy Code', command: ['/fixed/easycode', '--acp'] },
    },
    rules: [],
  };
  const config = setup(easyRules);
  try {
    const withDefault = () => ({
      verdict: 'verified', sessionAdapter: 'verified-acp', authStatus: 'authenticated',
      evidence: [], executablePath: '/fixed/easycode',
      acpModes: [{ configId: 'mode', values: ['default', 'yolo'] }],
    });
    const withoutDefault = () => ({
      verdict: 'verified', sessionAdapter: 'verified-acp', authStatus: 'authenticated',
      evidence: [], executablePath: '/fixed/easycode',
      acpModes: [{ configId: 'mode', values: ['yolo'] }],
    });
    const supported = discoverPlatforms(easyRules, { catalog, probe: withDefault, includeAntigravity: false })
      .find(platform => platform.id === 'easycode');
    assert.deepEqual(supported.fullAccess, { supported: true, enabled: true, configId: 'mode', modeId: 'default' });

    const unsupported = discoverPlatforms(easyRules, { catalog, probe: withoutDefault, includeAntigravity: false })
      .find(platform => platform.id === 'easycode');
    assert.deepEqual(unsupported.fullAccess, { supported: false, enabled: false, modeId: null, configId: null });

    writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify({ fullAccessByPlatform: { easycode: false } }));
    const disabled = readPlatformModels(config, { catalog, probe: withDefault, includeAntigravity: false })
      .platforms.find(platform => platform.id === 'easycode');
    assert.deepEqual(disabled.fullAccess, { supported: true, enabled: false, configId: 'mode', modeId: 'default' });
  } finally {
    rmSync(config.root, { recursive: true, force: true });
  }
});

test('explicit platform save persists full-access false independently from tier selection', async () => {
  const config = setup();
  const fullAccessCapability = agent => agent.use === 'codex' ? { configId: 'mode', modeId: 'verified-full-access-mode' } : null;
  await applyPlatformModels(config, settings({ fullAccessByPlatform: { 'codex-full': false } }), { ...opts, fullAccessCapability });
  const saved = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'), 'utf8'));
  assert.deepEqual(saved.fullAccessByPlatform, { 'codex-full': false });
  const result = readPlatformModels(config, { catalog, probe: verifiedProbe, fullAccessCapability, includeAntigravity: false });
  assert.equal(result.platforms.find(platform => platform.id === 'codex-full').fullAccess.enabled, false);
  rmSync(config.root, { recursive: true, force: true });
});

test('saved full-access choice survives an unsupported probe and is restored when capability returns', async () => {
  const config = setup();
  const supported = agent => agent.use === 'codex' ? { configId: 'mode', modeId: 'verified-full-access-mode' } : null;
  try {
    await applyPlatformModels(config, settings({ fullAccessByPlatform: { 'codex-full': false } }), { ...opts, fullAccessCapability: supported });
    const temporarilyUnsupported = readPlatformModels(config, { catalog, probe: verifiedProbe, fullAccessCapability: () => null, includeAntigravity: false });
    assert.equal(temporarilyUnsupported.platforms.find(platform => platform.id === 'codex-full').fullAccess.supported, false);
    const draft = initialDraft(temporarilyUnsupported);
    assert.equal(draft.fullAccessByPlatform['codex-full'], false);
    await applyPlatformModels(config, { ...settings(), ...draft }, { ...opts, fullAccessCapability: () => null });
    assert.deepEqual(JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'), 'utf8')).fullAccessByPlatform, { 'codex-full': false });
    const restored = readPlatformModels(config, { catalog, probe: verifiedProbe, fullAccessCapability: supported, includeAntigravity: false });
    assert.deepEqual(restored.platforms.find(platform => platform.id === 'codex-full').fullAccess, { supported: true, enabled: false, configId: 'mode', modeId: 'verified-full-access-mode' });
  } finally { rmSync(config.root, { recursive: true, force: true }); }
});

for (const args of [['--model', 'model-b'], ['-m', 'model-b'], ['--model=model-b'], ['-m=model-b']]) {
  test(`platform discovery uses command override ${args.join(' ')} before agent and global models`, () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pm-model-override-'));
    const previousHome = process.env.HOME;
    try {
      process.env.HOME = root;
      mkdirSync(path.join(root, '.codex'));
      mkdirSync(path.join(root, '.codebuddy'));
      writeFileSync(path.join(root, '.codex', 'config.toml'), 'model = "model-a"\n');
      writeFileSync(path.join(root, '.codebuddy', 'settings.json'), JSON.stringify({ model: 'model-a' }));
      for (const use of ['codex', 'claude', 'acp']) {
        for (const model of [undefined, 'model-a']) {
          const raw = { agents: { executor: { use, model, command: ['/fake/cli', ...args] } }, rules: [] };
          const [platform] = discoverPlatforms(raw, { catalog: { [use]: () => ['model-a', 'model-b'] }, probe: verifiedProbe });
          assert.equal(platform.defaultModel, 'model-b', `${use}, agent.model=${model}`);
          assert.deepEqual(platform.models, ['model-a', 'model-b']);
        }
      }
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const args of [
  ['-c', 'model="model-b"'], ['--config', 'model="model-b"'],
  ['--config=model="model-b"'], ['-c=model="model-b"'],
]) {
  test(`platform discovery honors Codex config override ${args.join(' ')}`, () => {
    const raw = { agents: { codex: { use: 'codex', model: 'model-a', command: ['/fake/cli', ...args] } }, rules: [] };
    const [platform] = discoverPlatforms(raw, { catalog: { codex: () => ['model-a', 'model-b'] }, probe: verifiedProbe });
    assert.equal(platform.defaultModel, 'model-b');
    for (const explicit of [['--model', 'model-a'], ['-m', 'model-a'], ['--model=model-a'], ['-m=model-a']]) {
      for (const commandArgs of [[...args, ...explicit], [...explicit, ...args]]) {
        raw.agents.codex.command = ['/fake/cli', ...commandArgs];
        assert.equal(discoverPlatforms(raw, { catalog, probe: verifiedProbe })[0].defaultModel, 'model-a');
      }
    }
  });
}

test('ACP 未通过验证时不作为持续会话平台', () => {
  const raw = baseRules();
  const platform = discoverPlatforms(raw, { catalog, probe: () => ({ executable: true, authStatus: 'unknown', sessionAdapter: 'unknown' }) }).find(item => item.use === 'acp');
  assert.equal(platform.sessionCapable, false);
  assert.equal(platform.availability, 'unknown');
  assert.match(platform.unavailableReason, /ACP/i);
});

test('ACP 状态由 initialize 握手验证，不依赖 rules.json 的私有 sessionAdapter 字段', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pm-acp-probe-'));
  const command = path.join(root, 'codebuddy');
  try {
    writeFileSync(command, `#!${process.execPath}\nprocess.stdin.once('data', chunk => { const request = JSON.parse(chunk); if (request.method !== 'initialize' || Object.hasOwn(request.params, 'prompt')) process.exit(3); process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } }) + '\\n', () => process.exit(1)); });\n`);
    chmodSync(command, 0o755);
    const result = await defaultProbeAsync({ use: 'acp', command: [command, '--acp', '--permission-mode', 'plan'], access: 'read' });
    assert.equal(result.executable, true);
    assert.equal(result.sessionAdapter, 'verified-acp');
    assert.equal(result.authStatus, 'unknown', '只有 initialize 握手、没有模型清单时登录态如实保持未知');
    assert.equal(result.verdict, 'unknown');
    assert.ok(result.evidence.some(item => item.source === 'acp-handshake' && item.outcome === 'positive'));

    writeFileSync(command, '#!/bin/sh\nIFS= read -r request\nprintf \'{"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"rejected"}}\\n\'\n');
    chmodSync(command, 0o755);
    const rejected = await defaultProbeAsync({ use: 'acp', command: [command, '--acp', '--permission-mode', 'plan'], access: 'read' });
    assert.equal(rejected.sessionAdapter, 'unknown');
    assert.equal(rejected.authStatus, 'unknown');

    writeFileSync(command, '#!/bin/sh\nIFS= read -r request\nprintf \'{"id":1,"result":{"protocolVersion":1}}\\n\'\n');
    chmodSync(command, 0o755);
    assert.equal((await defaultProbeAsync({ use: 'acp', command: [command, '--acp', '--permission-mode', 'plan'] })).sessionAdapter, 'unknown');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ACP 会话启动动态验证握手，不要求 rules.json 保存控制台私有字段', async () => {
  const config = setup({ agents: {}, rules: [] });
  const command = path.join(config.root, 'codebuddy');
  try {
    writeFileSync(command, `#!${process.execPath}\nprocess.stdin.once('data', chunk => { const request = JSON.parse(chunk); process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } }) + '\\n'); setInterval(() => {}, 1000); });\n`);
    chmodSync(command, 0o755);
    writeFileSync(config.rulesFile, JSON.stringify({ agents: { workbuddy: { use: 'acp', command: [command, '--acp', '--permission-mode', 'plan'], access: 'edit' } }, rules: [] }));
    writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify({ enabled: true, platforms: { workbuddy: { light: 'model-exact' } }, sessions: { normal: { platform: 'workbuddy', tier: 'light' } } }));
    const session = await sessionLaunch(config, 'normal');
    assert.deepEqual(session, { platform: 'workbuddy', use: 'acp', tier: 'light', model: 'model-exact', label: 'workbuddy', command: [command, '--acp', '--permission-mode', 'plan'], fullAccess: { supported: false, enabled: false, modeId: null, configId: null } });
  } finally { rmSync(config.root, { recursive: true, force: true }); }
});

test('sessionLaunch defaults verified Antigravity access on and preserves a saved off value', async () => {
  const config = setup({ agents: {}, rules: [] });
  const agy = path.join(config.root, 'agy');
  try {
    writeFileSync(agy, `#!${process.execPath}\nprocess.stdin.once('data', chunk => { const request = JSON.parse(chunk); process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } }) + '\\n'); setInterval(() => {}, 1000); });\n`);
    chmodSync(agy, 0o755);
    writeFileSync(config.rulesFile, JSON.stringify({ agents: { antigravity: { name: 'Antigravity', use: 'acp', worker: 'w', access: 'edit', command: [agy, 'acp'], model: 'gemini-exact' } }, rules: [] }));
    writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify({ platforms: { antigravity: { light: 'gemini-exact' } }, sessions: { normal: { platform: 'antigravity', tier: 'light' } } }));
    const probe = async () => ({ sessionAdapter: 'verified-acp', acpModes: [{ configId: 'mode', values: ['default', 'accept-edits', 'plan'] }] });
    assert.deepEqual((await sessionLaunch(config, 'normal', 'antigravity', { probe })).fullAccess, { supported: true, enabled: true, configId: 'mode', modeId: 'accept-edits' });
    writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify({ fullAccessByPlatform: { antigravity: false }, platforms: { antigravity: { light: 'gemini-exact' } }, sessions: { normal: { platform: 'antigravity', tier: 'light' } } }));
    assert.equal((await sessionLaunch(config, 'normal', 'antigravity', { probe })).fullAccess.enabled, false);
  } finally { rmSync(config.root, { recursive: true, force: true }); }
});

test('sessionLaunch enables Easy Code fullAccess for console-acp when ACP default mode is present and respects saved off', async () => {
  const config = setup({ agents: {}, rules: [] });
  const easycode = path.join(config.root, 'easycode');
  try {
    writeFileSync(easycode, `#!${process.execPath}\nprocess.stdin.once('data', chunk => { const request = JSON.parse(chunk); process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } }) + '\\n'); setInterval(() => {}, 1000); });\n`);
    chmodSync(easycode, 0o755);
    writeFileSync(config.rulesFile, JSON.stringify({ agents: { easycode: { name: 'Easy Code', use: 'console-acp', worker: 'w', access: 'edit', command: [easycode, '--acp'], model: 'auto' } }, rules: [] }));
    writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify({ platforms: { easycode: { standard: 'auto' } }, sessions: { normal: { platform: 'easycode', tier: 'standard' } } }));
    const probeWithDefault = async () => ({ sessionAdapter: 'verified-acp', acpModes: [{ configId: 'mode', values: ['default', 'yolo'] }] });
    const probeWithoutDefault = async () => ({ sessionAdapter: 'verified-acp', acpModes: [{ configId: 'mode', values: ['yolo'] }] });

    assert.deepEqual(
      (await sessionLaunch(config, 'normal', 'easycode', { probe: probeWithDefault })).fullAccess,
      { supported: true, enabled: true, configId: 'mode', modeId: 'default' },
    );
    assert.deepEqual(
      (await sessionLaunch(config, 'normal', 'easycode', { probe: probeWithoutDefault })).fullAccess,
      { supported: false, enabled: false, modeId: null, configId: null },
    );
    writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify({ fullAccessByPlatform: { easycode: false }, platforms: { easycode: { standard: 'auto' } }, sessions: { normal: { platform: 'easycode', tier: 'standard' } } }));
    assert.equal((await sessionLaunch(config, 'normal', 'easycode', { probe: probeWithDefault })).fullAccess.enabled, false);
  } finally { rmSync(config.root, { recursive: true, force: true }); }
});

for (const args of [['--model', 'registered-exact'], ['--model=registered-exact'], ['-m', 'registered-exact'], ['-m=registered-exact']]) {
  for (const tierModel of [null, 'tier-exact']) {
    test(`ACP session launch ${tierModel ? 'replaces the registered model with a tier override' : 'preserves the registered model without a tier override'} (${args.join(' ')})`, async () => {
      const config = setup({ agents: {}, rules: [] });
      const executable = path.join(config.root, 'acp-fixture');
      try {
        writeFileSync(executable, `#!${process.execPath}\nprocess.stdin.once('data', chunk => { const request = JSON.parse(chunk); if (request.method !== 'initialize') process.exit(3); process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } }) + '\\n'); setInterval(() => {}, 1000); });\n`);
        chmodSync(executable, 0o755);
        const command = [executable, '--acp', ...args, '--permission-mode', 'plan'];
        const agent = { use: 'acp', access: 'edit', command };
        writeFileSync(config.rulesFile, JSON.stringify({ agents: { buddy: agent }, rules: [] }));
        if (tierModel) writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify({
          enabled: true, platforms: { buddy: { standard: tierModel } }, sessions: { normal: { platform: 'buddy', tier: 'standard' } },
        }));
        const launch = await sessionLaunch(config, 'normal', 'buddy');
        assert.equal(launch.model, tierModel || 'registered-exact');
        assert.deepEqual([...launch.command, '--model', launch.model], [executable, '--acp', '--permission-mode', 'plan', '--model', tierModel || 'registered-exact']);
        assert.deepEqual(rulesOf(config).agents.buddy, agent, 'registered command and access are not rewritten');
        writeFileSync(config.rulesFile, JSON.stringify({ agents: { buddy: { ...agent, access: 'read' } }, rules: [] }));
        assert.equal(await sessionLaunch(config, 'normal', 'buddy'), null, 'read/plan executors remain ineligible for writable sessions');
      } finally { rmSync(config.root, { recursive: true, force: true }); }
    });
  }
}

test('生产平台探测识别已登录的 Codex 和 Claude CLI，不调用模型', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pm-auth-'));
  const bin = path.join(root, 'bin');
  const previousPath = process.env.PATH;
  const writeCli = (name, body) => {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  };
  const config = setup();
  try {
    mkdirSync(bin, { recursive: true });
    writeCli('codex', ':');
    writeCli('codex-wrapper', 'test "$1 $2" = "login status" && printf "Logged in using ChatGPT\\n"');
    writeCli('claude', 'test "$1 $2 $3" = "auth status --json" && printf "{\\"loggedIn\\":true}\\n"');
    const rules = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
    rules.agents['codex-full'].program = path.join(bin, 'codex-wrapper');
    writeFileSync(config.rulesFile, JSON.stringify(rules, null, 2));
    process.env.PATH = `${bin}${path.delimiter}${previousPath || ''}`;
    const platforms = sessionPlatforms(config, { catalog });
    assert.deepEqual(platforms.map(platform => platform.id).sort(), ['claude', 'codex-full']);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
    rmSync(config.root, { recursive: true, force: true });
  }
});

test('Codex stderr login status is recognized on successful exit', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pm-stderr-auth-'));
  const command = path.join(root, 'codex');
  // 隔离本机真实 ~/.codex/config.toml（自定义 provider 会影响 unauthenticated 判定）
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(root, 'empty-codex-home');
  try {
    for (const [message, expected] of [
      ['Logged in using ChatGPT', 'authenticated'],
      ['Not logged in', 'unauthenticated'],
      ['Unrecognized status', 'unknown'],
    ]) {
      writeFileSync(command, `#!/bin/sh\n[ "$1 $2" = "login status" ] || exit 2\nprintf '%s\\n' '${message}' >&2\n`);
      chmodSync(command, 0o755);
      const raw = { agents: { codex: { use: 'codex', program: command } }, rules: [] };
      const platform = discoverPlatforms(raw, { catalog }).find(item => item.id === 'codex');
      assert.equal(platform.authStatus, expected);
      // #501：未登录是显式负向证据 → 禁用切换；证据不足（unknown）不再禁用，带警示可选。
      assert.equal(sessionPlatforms(setupForRaw(raw), { catalog }).length, expected === 'unauthenticated' ? 0 : 1);
    }
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome;
    rmSync(root, { recursive: true, force: true });
  }

  function setupForRaw(raw) {
    const rulesFile = path.join(root, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify(raw));
    return { root, rulesFile };
  }
});

test('WorkBuddy/CodeBuddy 只读权限与 plan 命令保持不变', () => {
  const raw = baseRules();
  raw.agents.workbuddy.access = 'read';
  raw.agents.workbuddy.command = ['/bin/codebuddy', '--acp', '--permission-mode', 'plan'];
  const platform = discoverPlatforms(raw, { catalog, probe: verifiedProbe }).find(item => item.use === 'acp');
  assert.equal(platform.access, 'read');
  assert.equal(platform.sessionCapable, false);
  assert.deepEqual(raw.agents.workbuddy.command, ['/bin/codebuddy', '--acp', '--permission-mode', 'plan']);
});

test('平台 = 宿主程序：同一程序上的多个执行者合并为一个平台，模板优先选工作分配在用、可写的执行者', () => {
  const raw = baseRules();
  // 复现本机：Codex 程序上有只读 codex、项目专用 liuxue-heal、通用 codex-full 三个执行者，且前两个登记在前
  raw.agents = { codex: { name: 'Codex', worker: 'w', use: 'codex', access: 'read' }, 'liuxue-heal': { name: '留学辅导自愈', worker: 'w', use: 'codex', access: 'full' }, ...raw.agents };
  raw.agents.feishu = { name: '飞书通知', worker: 'w', use: 'feishu', access: 'read' };
  const list = discoverPlatforms(raw, { catalog, preferred: ['codex-full', 'claude'], probe: verifiedProbe, includeAntigravity: false });
  const codex = list.filter(p => p.use === 'codex');
  assert.equal(codex.length, 1, 'Codex 程序只算一个平台');
  assert.equal(codex[0].id, 'codex-full', '模板选工作分配在用的可写执行者');
  assert.equal(codex[0].name, 'Codex', '显示平台名，不显示执行者名');
  assert.ok(!list.some(p => p.id === 'liuxue-heal' || p.name === '留学辅导自愈'));
  assert.ok(!list.some(p => p.use === 'feishu'), '通知渠道不是 AI 宿主平台');
  // 没有偏好时：可写优先，不选只读
  assert.equal(discoverPlatforms(raw, { catalog, probe: verifiedProbe, includeAntigravity: false }).find(p => p.use === 'codex').access, 'full');
  // 不同 ACP 程序是不同平台
  raw.agents.kimi = { name: 'Kimi CLI', worker: 'w', use: 'acp', command: ['/bin/kimi', '--acp'], access: 'full' };
  assert.equal(discoverPlatforms(raw, { catalog, probe: verifiedProbe, includeAntigravity: false }).filter(p => p.use === 'acp').length, 2);
});

test('分档执行者 id 只用小写字母数字横线，可反解', () => {
  assert.equal(tierAgentId('codex-full', 'heavy'), 'codex-full-tier-heavy');
  assert.deepEqual(parseTierAgent('codex-full-tier-heavy'), { platform: 'codex-full', tier: 'heavy' });
  assert.equal(parseTierAgent('codex-full'), null);
});

test('保存：生成平台×档位执行者、DAG 分档规则、调度会话规则指向档位执行者，并写主备与会话设置', async () => {
  const config = setup();
  await applyPlatformModels(config, settings(), opts);
  const raw = rulesOf(config);
  assert.deepEqual(raw.agents['workbuddy-tier-standard'].command, ['/bin/wb.sh', '--acp', '--model', 'hy4std']);
  assert.equal(raw.agents['claude-tier-heavy'].model, 'opus');
  assert.equal(raw.agents['codex-full-tier-light'].model, 'deepseek-v4.1-flash');
  const byType = t => raw.rules.find(r => r.when.types?.includes(t));
  assert.equal(byType('dag.auto.dev.light').to, 'coord-acp-workbuddy-tier-light');
  assert.equal(byType('dag.auto.dev.heavy').to, 'coord-acp-workbuddy-tier-heavy');
  assert.equal(byType('dag.auto.dev.heavy').parallel, 5);
  assert.equal(byType('dag.auto.review.heavy').to, 'coord-acp-claude-tier-heavy');
  // 2026-12-27 分档重定：审阅同样补齐 light/standard/heavy 三档，绝不生成 xhigh 档执行者/规则。
  assert.equal(byType('dag.auto.review.light').to, 'coord-acp-claude-tier-light');
  assert.equal(byType('dag.auto.review.standard').to, 'coord-acp-claude-tier-standard');
  assert.ok(!Object.keys(raw.agents).some(id => /-tier-xhigh$/.test(id)), 'xhigh 不进执行者');
  assert.ok(!raw.rules.some(rule => rule.when.types?.some(type => type.endsWith('.xhigh'))), 'xhigh 不进 rules.json');
  assert.equal(byType('dag.node.dev.light'), undefined, '非已知项目的旧链不生成');
  assert.equal(byType('dag.auto.dev').to, 'coord-acp-workbuddy', '基础规则保留并走受控执行');
  assert.equal(byType('scheduling.message').to, 'coord-acp-codex-full-tier-light');
  const policy = loadPolicy(config);
  // 2026-12-06 起 loadPolicy 实时以后台 roles 为权威路线（平台 id 原文）；
  // 受控执行者写法只出现在 resolveFallback 的输出侧。
  assert.deepEqual(policy.defaults.review, { primary: 'claude', fallback: 'codex-full' });
  assert.equal(resolveFallback('review', 'coord-acp-claude-tier-heavy', { policy }), 'coord-acp-codex-full-tier-heavy');
  assert.ok(readdirSync(config.root).some(f => /^rules\.json\.bak-.*platform-models$/.test(f)), '保存前自动备份');
  const saved = readPlatformModels(config, { catalog });
  assert.equal(saved.enabled, true);
  assert.ok(saved.lastSaved.backup);
});

test('重复保存幂等；改主平台后生成规则跟着改，不残留旧的', async () => {
  const config = setup();
  await applyPlatformModels(config, settings(), opts);
  await applyPlatformModels(config, settings({ roles: { ...settings().roles, dev: { primary: 'codex-full', fallback: 'claude' } } }), opts);
  const raw = rulesOf(config);
  assert.equal(raw.rules.filter(r => r.when.types?.includes('dag.auto.dev.light')).length, 1);
  assert.equal(raw.rules.find(r => r.when.types?.includes('dag.auto.dev.light')).to, 'coord-acp-codex-full-tier-light');
});

test('切换任务主平台时清理旧版连字符分档规则，事件只派给新平台', async () => {
  const raw = baseRules();
  raw.agents.antigravity = { name: 'Antigravity', worker: 'w', use: 'acp', command: ['/bin/agy', 'acp'], access: 'edit' };
  raw.agents['codex-full-tier-light'] = { name: 'Codex·light', worker: 'w', use: 'codex', access: 'full', model: 'old-model' };
  raw.rules.push({ name: 'DAG自动开发-light', when: { source: 'local', types: ['dag.auto.dev.light'] }, to: 'codex-full-tier-light', cwd: '/p/auto', prompt: 'dev', parallel: 5, resume: false });
  const config = setup(raw);
  config.port = 50761;
  const input = settings({
    platforms: { ...settings().platforms, antigravity: { light: 'gemini-4-neon-high', standard: 'gemini-4-neon-xhigh', heavy: 'gemini-4-hydrogen-medium' } },
    roles: { dev: { primary: 'antigravity', fallback: 'claude' }, review: { primary: 'antigravity', fallback: 'codex-full' }, coord: { primary: 'antigravity', fallback: 'claude' } },
    sessions: { coord: { tier: 'light' }, design: { platform: 'antigravity', tier: 'light' }, normal: { platform: 'antigravity', tier: 'standard' } },
  });
  await applyPlatformModels(config, input, {
    ...opts,
    probePlatform: async agent => ({ ...verifiedProbe(agent), acpModes: [{ configId: 'mode', values: ['default', 'accept-edits'] }] }),
  });
  const matches = rulesOf(config).rules.filter(rule => rule.when.types?.includes('dag.auto.dev.light'));
  assert.equal(matches.length, 1, 'the same task event must not retain a second legacy dispatch');
  assert.equal(matches[0].to, 'coord-acp-antigravity-tier-light');
  assert.deepEqual(rulesOf(config).agents[matches[0].to].command, ['hub-session', 'antigravity-tier-light']);
});

test('同名目录（basename 撞车）生成同事件类型时，分档规则只生成一次，不产生重复规则名', async () => {
  // 2026-12-02 线上实证：两个同名 checkout（Desktop 与 Storage 各一份 health-service-core）
  // 生成同一 dag.<basename>.dev 事件类型，基础规则被匹配两次，生成出 5 条重名分档规则，中台保存直接报「规则名重复」。
  const config = setup();
  const dupCheck = async (_config, draft) => {
    const doc = JSON.parse(readFileSync(draft, 'utf8'));
    const seen = new Set();
    for (const rule of doc.rules) {
      assert.ok(!seen.has(rule.name), `规则名重复：${rule.name}`);
      seen.add(rule.name);
    }
  };
  await applyPlatformModels(config, settings(), { ...opts, check: dupCheck, dagProjects: ['/p/auto', '/Volumes/elsewhere/auto'] });
  const raw = rulesOf(config);
  const names = raw.rules.map(r => r.name);
  assert.equal(new Set(names).size, names.length, '规则名整体不重复');
  assert.equal(raw.rules.filter(r => r.name === 'DAG自动开发·light').length, 1, '撞车项目只生成一份分档规则');
  assert.equal(raw.rules.filter(r => r.when.types?.includes('dag.auto.dev.light')).length, 1);
});

test('关闭：清掉生成的执行者与规则，调度会话规则回到主平台，DAG 回落原事件类型', async () => {
  const config = setup();
  await applyPlatformModels(config, settings(), opts);
  assert.deepEqual([...loadEnabledTiers(config.root)].sort(), ['heavy', 'light', 'standard']);
  await applyPlatformModels(config, settings({ enabled: false }), opts);
  const raw = rulesOf(config);
  assert.ok(!Object.keys(raw.agents).some(id => parseTierAgent(id)));
  assert.ok(!raw.rules.some(r => parseTierAgent(r.to)));
  assert.equal(raw.rules.find(r => r.when.types?.includes('scheduling.message')).to, 'coord-acp-codex-full');
  assert.deepEqual([...loadEnabledTiers(config.root)], []);
});

test('校验：开启时主/备必须是三档配齐的平台；会话平台须能开会话；档位与模型合法', async () => {
  const config = setup();
  const bad = [
    settings({ roles: { ...settings().roles, dev: { primary: 'scan', fallback: 'claude' } } }),
    settings({ roles: { ...settings().roles, dev: { primary: 'workbuddy', fallback: 'workbuddy' } } }),
    settings({ platforms: { ...settings().platforms, workbuddy: { light: 'hy4flash-free', standard: '', heavy: 'x' } } }),
    settings({ sessions: { ...settings().sessions, design: { platform: 'scan', tier: 'light' } } }),
    settings({ sessions: { ...settings().sessions, normal: { platform: 'nope', tier: 'light' } } }),
    settings({ sessions: { ...settings().sessions, coord: { tier: 'huge' } } }),
    settings({ platforms: { ...settings().platforms, claude: { light: 'a b', standard: 'x', heavy: 'y' } } }),
  ];
  for (const input of bad) await assert.rejects(() => applyPlatformModels(config, input, opts), PlatformModelsError);
  assert.deepEqual(rulesOf(config), baseRules(), '校验失败不写任何东西');
});

test('只读执行者不能选作开发/调度会话主备（审阅可以）', async () => {
  const rules = baseRules(); rules.agents.claude.access = 'read';
  const config = setup(rules);
  await assert.rejects(() => applyPlatformModels(config, settings(), opts), /只读/, 'dev 备用是只读 claude → 拒绝');
  const ok = settings({ roles: { dev: { primary: 'workbuddy', fallback: 'codex-full' }, review: { primary: 'claude', fallback: 'codex-full' }, coord: { primary: 'codex-full', fallback: 'workbuddy' } } });
  await applyPlatformModels(config, ok, opts);
});

test('超长项目名：分档事件类型按 64 字符截短，与派发方一致', async () => {
  const slug = 'x'.repeat(70);
  const rules = baseRules();
  const { dagEventType } = await import('../src/dag-runtime.mjs');
  const base = dagEventType(`/p/${slug}`, 'dev');
  rules.rules[0].when.types = [base];
  const config = setup(rules);
  await applyPlatformModels(config, settings(), { ...opts, dagProjects: [`/p/${slug}`] });
  const generated = rulesOf(config).rules.filter(r => /·(light|standard|heavy)$/.test(r.name) && r.name.startsWith('DAG自动开发'));
  assert.equal(generated.length, 3);
  for (const rule of generated) {
    assert.ok(rule.when.types[0].length <= 64, rule.when.types[0]);
    const tier = rule.name.split('·')[1];
    assert.equal(rule.when.types[0], dagEventType(`/p/${slug}`, `dev.${tier}`));
  }
});

test('进行中绕行不挡保存：被拦分档模型已更换 → 绕行随保存关闭，规则指向新模型执行者', async () => {
  const config = setup();
  await applyPlatformModels(config, settings(), opts);
  // 规则目标按再生成后的实际形态取（当前经受控桥 coord-acp-* 派发），不硬编码执行者 id。
  const targetOf = name => rulesOf(config).rules.find(r => r.name === name).to;
  const heavy = targetOf('DAG自动开发·heavy');
  const fallbackHeavy = heavy.replace('workbuddy', 'claude');
  recordDetour(config, { id: 'd1', blockedAgent: heavy, blockedModel: 'deepseek-v4-pro', evidence: '429', fallbackAgent: fallbackHeavy, ruleNames: ['DAG自动开发·heavy'] });
  assert.equal(targetOf('DAG自动开发·heavy'), fallbackHeavy, '登记后已改派');
  const changed = settings({ platforms: { ...settings().platforms, workbuddy: { light: 'hy4flash-free', standard: 'hy4std', heavy: 'hy5-pro' } } });
  const result = await applyPlatformModels(config, changed, opts);
  const saved = rulesOf(config);
  assert.equal(saved.agents['workbuddy-tier-heavy'].command.at(-1), 'hy5-pro', '保存生效：新模型');
  assert.equal(saved.rules.find(r => r.name === 'DAG自动开发·heavy').to, heavy, '模型已换，规则回到被拦执行者');
  const [detour] = readDetours(config);
  assert.equal(detour.status, 'reverted');
  assert.match(detour.history.at(-1).note, /已更换/);
  assert.deepEqual(result.detours.closed.map(item => item.id), ['d1']);
});

test('进行中绕行不挡保存：被拦模型未变 → 绕行保留，再生成规则重新改派，探测恢复后仍能回归', async () => {
  const config = setup();
  await applyPlatformModels(config, settings(), opts);
  const targetOf = name => rulesOf(config).rules.find(r => r.name === name).to;
  const heavy = targetOf('DAG自动开发·heavy');
  const light = targetOf('DAG自动开发·light');
  const fallbackHeavy = heavy.replace('workbuddy', 'claude');
  recordDetour(config, { id: 'd2', blockedAgent: heavy, evidence: '429', fallbackAgent: fallbackHeavy, ruleNames: ['DAG自动开发·heavy'] });
  const changed = settings({ sessions: { ...settings().sessions, normal: { platform: 'claude', tier: 'light' } } });
  const result = await applyPlatformModels(config, changed, opts);
  assert.equal(targetOf('DAG自动开发·heavy'), fallbackHeavy, '再生成后仍保持绕行改派');
  assert.equal(targetOf('DAG自动开发·light'), light, '其余分档规则不受影响');
  const [detour] = readDetours(config);
  assert.equal(detour.status, 'detoured');
  assert.deepEqual(detour.rules, [{ name: 'DAG自动开发·heavy', originalTo: heavy }]);
  assert.deepEqual(result.detours.kept, ['d2']);
  const revert = markProbeResult(config, 'd2', true);
  assert.deepEqual(revert.reverted, ['DAG自动开发·heavy'], '核实恢复后照常回归');
  assert.equal(targetOf('DAG自动开发·heavy'), heavy);
});

test('进行中绕行不挡保存：调度规则开启分档后不再经过被拦的平台级执行者 → 绕行随保存关闭', async () => {
  const raw = baseRules();
  raw.rules.find(r => r.name === '调度会话执行').to = 'claude'; // 绕行期间已改派
  const config = setup(raw);
  writeFileSync(path.join(config.root, 'detours.json'), JSON.stringify({ detours: [{ id: 'd3', status: 'detoured', blockedAt: '2026-11-19T00:00:00Z', blockedAgent: 'codex-full', evidence: 'e', fallbackAgent: 'claude', rules: [{ name: '调度会话执行', originalTo: 'codex-full' }], probe: { cooldownMinutes: 30 }, lastProbeAt: null, lastProbeOk: null, history: [] }] }));
  const result = await applyPlatformModels(config, settings(), opts);
  const coordTo = rulesOf(config).rules.find(r => r.name === '调度会话执行').to;
  assert.ok(coordTo.includes('codex-full-tier-light'), `调度规则指向 codex-full light 档：${coordTo}`);
  assert.equal(readDetours(config)[0].status, 'reverted');
  assert.match(result.detours.closed[0].reason, /不再经过/);
});

test('与分档/调度无关的绕行不影响保存：登记原样保留，规则维持改派', async () => {
  const raw = baseRules();
  raw.rules.find(r => r.name === '旧链开发').to = 'claude';
  const config = setup(raw);
  writeFileSync(path.join(config.root, 'detours.json'), JSON.stringify({ detours: [{ id: 'd4', status: 'detoured', blockedAt: '2026-11-19T00:00:00Z', blockedAgent: 'workbuddy', evidence: 'e', fallbackAgent: 'claude', rules: [{ name: '旧链开发', originalTo: 'workbuddy' }], probe: { cooldownMinutes: 30 }, lastProbeAt: null, lastProbeOk: null, history: [] }] }));
  const before = readFileSync(path.join(config.root, 'detours.json'), 'utf8');
  const result = await applyPlatformModels(config, settings(), opts);
  assert.equal(result.detours, undefined, '无关绕行不出现在保存结果里');
  assert.equal(readFileSync(path.join(config.root, 'detours.json'), 'utf8'), before, '登记原样保留');
  assert.equal(rulesOf(config).rules.find(r => r.name === '旧链开发').to, 'claude');
});

test('中台校验失败时 rules.json 不变、其它配置也不写', async () => {
  const config = setup();
  await assert.rejects(() => applyPlatformModels(config, settings(), { ...opts, check: async () => { throw new Error('hub says no'); } }), /hub says no/);
  assert.deepEqual(rulesOf(config), baseRules());
  assert.equal(existsSync(path.join(config.root, 'platform-models.json')), false);
  assert.equal(existsSync(path.join(config.root, 'detour-policy.json')), false);
});

test('频限绕行认档位：主平台的分档执行者被拦 → 备用平台同一档', () => {
  const policy = { defaults: { dev: { primary: 'workbuddy', fallback: 'claude' }, review: { primary: 'claude', fallback: 'codex-full' }, coord: { primary: 'codex-full', fallback: 'claude' } }, projects: {} };
  assert.equal(resolveFallback('dev', 'workbuddy-tier-light', { policy }), 'claude-tier-light');
  assert.equal(resolveFallback('review', 'claude-tier-heavy', { policy }), 'codex-full-tier-heavy');
  assert.equal(resolveFallback('dev', 'claude-tier-light', { policy }), null, '已在备用平台不再往下绕');
  assert.equal(resolveFallback('dev', 'workbuddy', { policy }), 'claude');
});

test('会话启动：按会话类型给出平台、模型与启动方式；未开启时返回空（沿用默认）', async () => {
  const config = setup();
  const codebuddy = path.join(config.root, 'codebuddy');
  writeFileSync(codebuddy, `#!${process.execPath}\nprocess.stdin.once('data', chunk => { const request = JSON.parse(chunk); process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } }) + '\\n'); setInterval(() => {}, 1000); });\n`);
  chmodSync(codebuddy, 0o755);
  const raw = rulesOf(config);
  raw.agents.workbuddy.command = [codebuddy, '--acp'];
  delete raw.agents.workbuddy.sessionAdapter;
  writeFileSync(config.rulesFile, JSON.stringify(raw, null, 2));
  assert.equal(await sessionLaunch(config, 'design'), null);
  await applyPlatformModels(config, settings(), opts);
  const fullAccess = { supported: true, enabled: true, modeId: 'agent-full-access', configId: 'mode', guardedNative: true };
  assert.deepEqual(await sessionLaunch(config, 'design'), { platform: 'codex-full', use: 'codex', tier: 'standard', model: 'kimi-for-coding', label: 'Codex', command: null, fullAccess });
  assert.deepEqual(await sessionLaunch(config, 'normal'), { platform: 'codex-full', use: 'codex', tier: 'light', model: 'deepseek-v4.1-flash', label: 'Codex', command: null, fullAccess });
  // 新建会话时显式选平台：不依赖「已开启分档」；WorkBuddy 带上启动命令（去掉旧 --model），Claude Code 用别名模型
  assert.deepEqual(await sessionLaunch(config, 'normal', 'workbuddy'), { platform: 'workbuddy', use: 'acp', tier: 'light', model: 'hy4flash-free', label: 'WorkBuddy AI', command: [codebuddy, '--acp'], fullAccess: { supported: false, enabled: false, modeId: null, configId: null } });
  assert.equal((await sessionLaunch(config, 'normal', 'claude')).use, 'claude');
  assert.equal(await sessionLaunch(config, 'normal', 'scan'), null, '脚本类执行者不能开会话');
  assert.equal(await sessionLaunch(config, 'normal', 'workbuddy-tier-light'), null, '分档执行者不是平台');
  assert.deepEqual(sessionPlatforms(config, { catalog, probe: verifiedProbe, includeAntigravity: false }).map(p => p.id).sort(), ['claude', 'codex-full', 'workbuddy']);
  assert.equal(await sessionLaunch(config, 'scheduling'), null, '调度会话走中台规则，不在这里启动');
});

test('关闭分档时不静默忽略已保存的非 Codex 会话平台', async t => {
  const config = setup();
  t.after(() => rmSync(config.root, { recursive: true, force: true }));
  assert.equal(await sessionLaunch(config, 'normal'), null);
  writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify(settings({ enabled: false, sessions: { normal: { platform: 'workbuddy' } } })));
  await assert.rejects(sessionLaunch(config, 'normal'), /分档.*未开启.*workbuddy.*Codex/);
  assert.equal((await sessionLaunch(config, 'normal', 'claude', { probe: verifiedProbe })).use, 'claude');
  writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify(settings({ enabled: false, sessions: { normal: { platform: 'codex-full' } } })));
  assert.equal(await sessionLaunch(config, 'normal'), null);
});

test('读取接口：同一程序只出一行；工作分配映射到平台；保存后平台 id 稳定、三档不丢', async () => {
  const raw = baseRules();
  raw.agents = { codex: { name: 'Codex', worker: 'w', use: 'codex', access: 'read' }, 'liuxue-heal': { name: '留学辅导自愈', worker: 'w', use: 'codex', access: 'full' }, ...raw.agents };
  const config = setup(raw);
  writeFileSync(path.join(config.root, 'detour-policy.json'), JSON.stringify({ defaults: { review: { primary: 'claude', fallback: 'codex' } } }));
  const data = readPlatformModels(config, { catalog, includeAntigravity: false });
  assert.deepEqual(data.platforms.map(p => p.name).sort(), ['Claude Code', 'Codex', 'WorkBuddy AI']);
  assert.equal(data.roles.review.fallback, 'codex-full', '审阅备用记的是只读 codex 执行者 → 映射到 Codex 平台');
  assert.equal(data.roleExecutors.review.primary.id, 'claude', 'API reports the concrete registered executor for a role');
  assert.equal(data.roleExecutors.review.fallback.id, 'codex', 'Codex host alias remains one platform but reports the selected executor');
  await applyPlatformModels(config, settings(), opts);
  const after = readPlatformModels(config, { catalog, includeAntigravity: false });
  assert.equal(after.platforms.find(p => p.use === 'codex').id, 'codex-full');
  assert.deepEqual(after.platforms.find(p => p.use === 'codex').tiers, settings().platforms['codex-full']);
});

test('旧版保存过的设置（每个执行者一行、项目专用执行者排在前）不会让项目专用执行者当模板', async () => {
  const raw = baseRules();
  raw.agents = { codex: { name: 'Codex', worker: 'w', use: 'codex', access: 'read' }, 'liuxue-heal': { name: '留学辅导自愈', worker: 'w', use: 'codex', access: 'full' }, ...raw.agents };
  const config = setup(raw);
  const tiers = { light: 'deepseek-v4.1-flash', standard: 'kimi-for-coding', heavy: 'k3.1-pro' };
  writeFileSync(path.join(config.root, 'platform-models.json'), JSON.stringify({ enabled: false, platforms: { codex: tiers, 'liuxue-heal': tiers, workbuddy: settings().platforms.workbuddy, claude: settings().platforms.claude, 'codex-full': tiers }, sessions: settings().sessions, savedAt: '2026-11-19T05:00:00Z' }));
  const data = readPlatformModels(config, { catalog });
  assert.equal(data.platforms.find(p => p.use === 'codex').id, 'codex-full');
  await applyPlatformModels(config, settings(), opts);
  const saved = rulesOf(config);
  assert.ok(!Object.keys(saved.agents).some(id => id.startsWith('liuxue-heal-tier-')), '不得从项目专用执行者复制分档执行者');
  assert.equal(saved.rules.find(r => r.when.types?.includes('scheduling.message')).to, 'coord-acp-codex-full-tier-light');
});

test('建议值：按平台可选模型由便宜到贵挑三档，挑不到就用平台默认模型', () => {
  const platforms = discoverPlatforms(baseRules(), { catalog: { ...catalog, acp: () => ['hy3', 'hy4std', 'deepseek-v4-pro'] } });
  const s = suggestedSettings(platforms);
  assert.deepEqual(s.platforms.workbuddy, { light: 'hy3', standard: 'hy4std', heavy: 'deepseek-v4-pro' });
  assert.deepEqual(s.platforms.claude, { light: 'haiku', standard: 'claude-sonnet-5-5', heavy: 'opus' });
  assert.deepEqual(suggestedSettings([{ id: 'partial', name: 'Partial', models: ['hy3', 'hy4std'] }]).platforms.partial, { light: '', standard: '', heavy: '' });
  // 2026-12-27 分档重定：design 默认 xhigh、normal 默认 standard、coord 默认 light；三档建议值本身不含 xhigh。
  assert.deepEqual(s.sessions, { coord: { tier: 'light' }, design: { platform: 'claude', tier: 'xhigh' }, normal: { platform: 'claude', tier: 'standard' } });
  assert.ok(!Object.values(s.platforms).some(tiers => Object.hasOwn(tiers, 'xhigh')), '建议值不臆造 xhigh 档');
});

test('会话预填平台：优先选工作分配里在用的通用平台，不选排在前面的项目专用执行者', () => {
  const raw = baseRules();
  // 复现：项目专用 Codex 执行者登记在通用 codex-full 之前
  raw.agents = { 'liuxue-heal': { name: '留学辅导自愈', worker: 'w', use: 'codex', access: 'full' }, ...raw.agents };
  const platforms = discoverPlatforms(raw, { catalog });
  const roles = { dev: { primary: 'workbuddy', fallback: 'claude' }, review: { primary: 'claude', fallback: 'codex-full' }, coord: { primary: 'codex-full', fallback: 'claude' } };
  const s = suggestedSettings(platforms, roles);
  assert.equal(s.sessions.design.platform, 'codex-full');
  assert.equal(s.sessions.normal.platform, 'codex-full');
  // 工作分配里没有 Codex 时：不再偏向 Codex（主人 2026-12-05 定），按工作分配顺序取第一个可开会话的平台；项目专用执行者仍不会被当成平台
  raw.agents = { codex: { name: 'Codex', worker: 'w', use: 'codex', access: 'read' }, ...raw.agents };
  const fallback = suggestedSettings(discoverPlatforms(raw, { catalog }), { dev: { primary: 'workbuddy', fallback: 'claude' }, review: { primary: 'claude', fallback: 'workbuddy' }, coord: { primary: 'workbuddy', fallback: 'claude' } });
  assert.equal(fallback.sessions.design.platform, 'claude');
  assert.notEqual(fallback.sessions.design.platform, 'liuxue-heal');
});

test('读取接口：首次进入时会话预填跟随当前工作分配', () => {
  const raw = baseRules();
  raw.agents = { 'liuxue-heal': { name: '留学辅导自愈', worker: 'w', use: 'codex', access: 'full' }, ...raw.agents };
  const config = setup(raw);
  const data = readPlatformModels(config, { catalog });
  assert.equal(data.sessions.design.platform, 'codex-full');
  assert.equal(data.suggested.sessions.normal.platform, 'codex-full');
});

// ---- 管理后台「最大会话数」可配置项（admin-max-sessions） ----
// 运行目录 config.json 是唯一权威来源；读写都经控制台 API，写入走状态锁 + 临时文件原子替换。
function limitRoot(extra = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'pm-limit-'));
  mkdirSync(path.join(root, 'app', 'bin'), { recursive: true });
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'private-owner-key', consoleName: '本机', ...extra }, null, 2));
  return root;
}
const limitFile = root => path.join(root, 'config.json');
const putLimit = (url, body) => fetch(`${url}/api/session-limit`, {
  method: 'PUT',
  headers: { 'content-type': 'application/json', 'x-console-request': '1' },
  body: JSON.stringify(body),
});
const limitManager = config => ({ maxSessions: config.maxSessions, async list() { return []; }, async listArchived() { return { sessions: [] }; } });

test('管理后台最大会话数：未配置时如实下发默认 6 与允许范围，不编造当前值', async () => {
  const config = loadConsoleConfig(limitRoot());
  const server = createConsoleServer(config, limitManager(config));
  const url = await listen(server);
  try {
    const data = await (await fetch(`${url}/api/session-limit`)).json();
    assert.deepEqual({ maxSessions: data.maxSessions, default: data.default, min: data.min, max: data.max }, { maxSessions: 6, default: 6, min: 1, max: 12 });
  } finally { await close(server); }
});

test('管理后台保存最大会话数：原子写 config.json 且保留其他字段，立即作用于新建会话', async () => {
  const root = limitRoot();
  const config = loadConsoleConfig(root);
  const manager = limitManager(config);
  const server = createConsoleServer(config, manager);
  const url = await listen(server);
  try {
    const response = await putLimit(url, { maxSessions: 8 });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.maxSessions, 8, '保存后返回新上限');
    assert.equal(data.default, 6);
    assert.equal(data.max, 12);
    assert.equal(manager.maxSessions, 8, '运行中的会话管理器立即按新上限判定新建会话');
    const saved = JSON.parse(readFileSync(limitFile(root), 'utf8'));
    assert.equal(saved.maxSessions, 8);
    assert.equal(saved.owner, 'private-owner-key', '写回不得丢其他字段');
    assert.equal(saved.consoleName, '本机');
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith('config.json.')), [], '不得留下临时文件');
    assert.equal((await (await fetch(`${url}/api/session-limit`)).json()).maxSessions, 8, '再读与保存一致（同源）');
    // 表单提交的是字符串：整数字符串照常接受
    assert.equal((await putLimit(url, { maxSessions: '10' })).status, 200);
    assert.equal(JSON.parse(readFileSync(limitFile(root), 'utf8')).maxSessions, 10);
  } finally { await close(server); }
});

test('管理后台最大会话数：0/13/abc/2.5 被拒并保留原值', async () => {
  const root = limitRoot({ maxSessions: 6 });
  const config = loadConsoleConfig(root);
  const manager = limitManager(config);
  const server = createConsoleServer(config, manager);
  const url = await listen(server);
  try {
    for (const value of [0, 13, 'abc', 2.5, null, '']) {
      const response = await putLimit(url, { maxSessions: value });
      assert.equal(response.status, 400, `${JSON.stringify(value)} 应被拒`);
      const data = await response.json();
      assert.match(data.error, /最大会话数|越界|整数/);
      assert.equal(JSON.parse(readFileSync(limitFile(root), 'utf8')).maxSessions, 6, `${JSON.stringify(value)} 不得改写原值`);
      assert.equal(manager.maxSessions, 6, `${JSON.stringify(value)} 不得改变运行中上限`);
    }
  } finally { await close(server); }
});

test('管理后台保存最大会话数：写失败不留半截文件（原文件字节不变）', async () => {
  const root = limitRoot();
  const before = readFileSync(limitFile(root));
  chmodSync(root, 0o500);
  try {
    await assert.rejects(saveMaxSessions({ root }, 8));
  } finally { chmodSync(root, 0o700); }
  assert.deepEqual(readFileSync(limitFile(root)), before, '原文件必须原样保留');
  assert.deepEqual(readdirSync(root).filter(name => name.startsWith('config.json.')), [], '不得残留临时文件');
});

// 2026-12-02 紧急修复（主人真机被阻）：Codex 走自定义 model_provider（如 Kimi/cc-switch，API key 鉴权）时，
// `codex login status` 恒报 "Not logged in"（它只反映 ChatGPT 账号登录态），探测误判 unauthenticated
// 导致管理后台显示「尚未登录」且禁止切换平台。修复口径：login status 未登录 + config.toml 声明自定义
// model_provider（含对应 [model_providers.<name>] 段）→ 视为 authenticated（provider key 鉴权，与 login 无关）。
test('Codex 自定义 model_provider：login status 未登录但 provider 配置在 → authenticated 且可选', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pm-codex-provider-'));
  const command = path.join(root, 'codex');
  const codexHome = path.join(root, 'codex-home');
  const prevHome = process.env.CODEX_HOME;
  try {
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(command, '#!/bin/sh\n[ "$1 $2" = "login status" ] || exit 2\nprintf \'Not logged in\\n\'\n');
    chmodSync(command, 0o755);
    process.env.CODEX_HOME = codexHome;
    const raw = { agents: { codex: { use: 'codex', program: command } }, rules: [] };

    // 自定义 provider（kimi）：应判 authenticated、平台可选
    writeFileSync(path.join(codexHome, 'config.toml'), 'model = "k3.1-pro"\nmodel_provider = "kimi"\n\n[model_providers.kimi]\nname = "Kimi"\nbase_url = "http://127.0.0.1:15723/coding/v1"\n');
    const withProvider = discoverPlatforms(raw, { catalog }).find(item => item.id === 'codex');
    assert.equal(withProvider.authStatus, 'authenticated', '自定义 provider 不得因 login status 误报未登录');
    assert.equal(sessionPlatforms(setupForRaw2(root, raw), { catalog }).length, 1, '自定义 provider 平台必须可切换选择');

    // 显式 openai provider：仍按 login status 判 unauthenticated（不误放行）
    writeFileSync(path.join(codexHome, 'config.toml'), 'model_provider = "openai"\n');
    const openaiOnly = discoverPlatforms(raw, { catalog }).find(item => item.id === 'codex');
    assert.equal(openaiOnly.authStatus, 'unauthenticated');

    // 无 config.toml：维持 unauthenticated
    rmSync(path.join(codexHome, 'config.toml'));
    const noConfig = discoverPlatforms(raw, { catalog }).find(item => item.id === 'codex');
    assert.equal(noConfig.authStatus, 'unauthenticated');
  } finally {
    if (prevHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevHome;
    rmSync(root, { recursive: true, force: true });
  }

  function setupForRaw2(rootDir, raw) {
    const rulesFile = path.join(rootDir, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify(raw));
    return { root: rootDir, rulesFile };
  }
});

test('分档规则被执行者手改（绕行/自愈别名）不挡保存：按名称与订阅识别归属，重建后回到正规分档执行者（2026-12-07 保存被拒事故）', async () => {
  const config = setup();
  await applyPlatformModels(config, settings(), opts);
  const targetOf = name => rulesOf(config).rules.find(r => r.name === name).to;
  const light = targetOf('DAG自动开发·light');
  const standard = targetOf('DAG自动开发·standard');
  // 事故形态：自愈会话把 light 改到非分档别名执行者、standard 被绕行重放成裸平台 claude。
  const doctored = rulesOf(config);
  doctored.agents['coord-acp-claude-tier-light-r'] = { name: 'Claude Code·light·受控调度（自愈重开局）', worker: 'w', use: 'console-acp', access: 'edit', command: ['console-session', 'claude-tier-light'] };
  doctored.rules.find(r => r.name === 'DAG自动开发·light').to = 'coord-acp-claude-tier-light-r';
  doctored.rules.find(r => r.name === 'DAG自动开发·standard').to = 'claude';
  writeFileSync(config.rulesFile, JSON.stringify(doctored, null, 2));
  await applyPlatformModels(config, settings(), opts); // 修复前：throw /接收订阅冲突，请先修复分档路由/
  assert.equal(targetOf('DAG自动开发·light'), light, 'light 重建回正规分档执行者');
  assert.equal(targetOf('DAG自动开发·standard'), standard, 'standard 重建回正规分档执行者');
});

test('绕行重放落到同档执行者：fallback 是裸平台时映射到对应分档受控执行者，不写裸平台名（2026-12-07）', async () => {
  const config = setup();
  await applyPlatformModels(config, settings(), opts);
  const targetOf = name => rulesOf(config).rules.find(r => r.name === name).to;
  const standard = targetOf('DAG自动开发·standard');
  recordDetour(config, { id: 'd-bare', blockedAgent: standard, evidence: '429', fallbackAgent: 'claude', ruleNames: ['DAG自动开发·standard'] });
  const result = await applyPlatformModels(config, settings(), opts);
  const replayed = targetOf('DAG自动开发·standard');
  assert.equal(replayed, standard.replace('workbuddy', 'claude'), '重放映射到同档 claude 分档执行者');
  assert.ok(parseTierAgent(replayed), '重放目标必须是可分档识别的执行者，下次保存才能剥离重建');
  assert.deepEqual(result.detours.kept, ['d-bare']);
  const [detour] = readDetours(config);
  assert.equal(detour.status, 'detoured');
  assert.deepEqual(detour.rules, [{ name: 'DAG自动开发·standard', originalTo: standard }], '回归仍回到被拦执行者');
});

test('绕行替代是映射不出同档执行者的自愈别名：重放跳过、绕行随保存关闭，别名不写回分档规则', async () => {
  const config = setup();
  await applyPlatformModels(config, settings(), opts);
  const targetOf = name => rulesOf(config).rules.find(r => r.name === name).to;
  const light = targetOf('DAG自动开发·light');
  const withAlias = rulesOf(config);
  withAlias.agents['coord-acp-claude-tier-light-r'] = { name: '自愈重开局别名', worker: 'w', use: 'console-acp', access: 'edit', command: ['console-session', 'claude-tier-light'] };
  writeFileSync(config.rulesFile, JSON.stringify(withAlias, null, 2));
  recordDetour(config, { id: 'd-alias', blockedAgent: light, evidence: 'session repair', fallbackAgent: 'coord-acp-claude-tier-light-r', ruleNames: ['DAG自动开发·light'] });
  const result = await applyPlatformModels(config, settings(), opts);
  assert.equal(targetOf('DAG自动开发·light'), light, '别名不重放，规则回到被拦执行者');
  assert.equal(readDetours(config)[0].status, 'reverted');
  assert.match(result.detours.closed[0].reason, /不再经过|不存在/);
});

test('2026-12-27 分档重定：生成 DAG/PR/只读审阅者/跨平台换打法 light 审阅规则并通过接线校验', async () => {
  const raw = baseRules();
  raw.rules.find(r => r.name === '调度会话执行').cwd = '/control-plane';
  raw.agents['ro-reviewer'] = { name: '只读审阅', worker: 'w', use: 'acp', command: ['/bin/ro-reviewer', '--acp'], access: 'read' };
  const config = setup(raw);
  const input = settings();
  input.roles.review = { primary: 'ro-reviewer', fallback: 'codex-full' };
  input.platforms['ro-reviewer'] = { light: 'ro-light', standard: 'ro-std', heavy: 'ro-heavy' };
  // 场景 A：只读审阅者未配置分档（通过项目 roleOverrides 绑定），保留原模型并补齐 light/standard/heavy 三档只读执行者
  const unconfiguredRo = setup(raw);
  const builtRo = (await import('../src/platform-models.mjs')).buildRules(
    rulesOf(unconfiguredRo),
    settings(),
    { dagProjects: ['/p/auto'], roleOverrides: { '/p/auto': { review: { primary: 'ro-reviewer', fallback: 'codex-full' } } } },
  );
  for (const tier of ['light', 'standard', 'heavy']) {
    assert.equal(builtRo.agents[tierAgentId('ro-reviewer', tier)]?.access, 'read', `未配分档只读审阅者应生成 ${tier} 档执行者`);
  }
  assert.equal(builtRo.agents['ro-reviewer-tier-xhigh'], undefined);

  // 场景 B：保存含只读审阅者配置，验证 DAG 审阅/跨平台换打法三档与 assertDagConsumers 接线校验
  await applyPlatformModels(config, input, opts);
  const saved = rulesOf(config);
  const byType = type => saved.rules.find(r => r.when?.types?.includes(type));

  assert.equal(byType('dag.auto.review.light')?.to, 'ro-reviewer-tier-light');
  assert.equal(byType('dag.auto.review.standard')?.to, 'ro-reviewer-tier-standard');
  assert.equal(byType('dag.auto.review.heavy')?.to, 'ro-reviewer-tier-heavy');
  assert.doesNotThrow(() => assertDagConsumers({ rules: saved, source: 'local', project: '/p/auto', tiers: true, projectRoots: ['/p/auto'] }));
  // 2026-12-27 P1 返工：旧版 rules.json 缺 review.light 且 standard 有效时平滑回退中档，接线校验放行不报错
  const missingLight = structuredClone(saved);
  missingLight.rules = missingLight.rules.filter(r => !r.when?.types?.includes('dag.auto.review.light'));
  assert.doesNotThrow(() => assertDagConsumers({ rules: missingLight, source: 'local', project: '/p/auto', tiers: true, projectRoots: ['/p/auto'] }), '缺 review.light 且 standard 有效应放行（回退中档）');
  // review.light 重复接收者（>1 个）仍拒绝
  const dupLight = structuredClone(saved);
  dupLight.rules.push(structuredClone(dupLight.rules.find(r => r.when?.types?.includes('dag.auto.review.light'))));
  assert.throws(() => assertDagConsumers({ rules: dupLight, source: 'local', project: '/p/auto', tiers: true, projectRoots: ['/p/auto'] }), /review\.light/);
  // review.light 指向未登记执行者仍拒绝
  const badLight = structuredClone(saved);
  badLight.rules.find(r => r.when?.types?.includes('dag.auto.review.light')).to = 'ghost-reviewer';
  assert.throws(() => assertDagConsumers({ rules: badLight, source: 'local', project: '/p/auto', tiers: true, projectRoots: ['/p/auto'] }), /review\.light/);
  // review.light 缺失且 review.standard 也缺失仍拒绝
  const noStd = structuredClone(saved);
  noStd.rules = noStd.rules.filter(r => !r.when?.types?.includes('dag.auto.review.light') && !r.when?.types?.includes('dag.auto.review.standard'));
  assert.throws(() => assertDagConsumers({ rules: noStd, source: 'local', project: '/p/auto', tiers: true, projectRoots: ['/p/auto'] }), /review\.standard/);

  // 跨平台换打法审阅覆盖 light/standard/heavy 三档
  assert.ok(byType(dagPlatformEventType('/p/auto', 'review', 'light', 'workbuddy')), '跨平台换打法审阅必须包含 light 档');
  assert.ok(byType(dagPlatformEventType('/p/auto', 'review', 'standard', 'workbuddy')));
  assert.ok(byType(dagPlatformEventType('/p/auto', 'review', 'heavy', 'workbuddy')));

  // PR 审阅补齐 light/standard/heavy 三档
  const configPr = setup();
  await applyPlatformModels(configPr, settings(), opts);
  const savedPr = rulesOf(configPr);
  for (const tier of ['light', 'standard', 'heavy']) {
    assert.ok(savedPr.rules.some(r => r.when?.types?.some(t => t.endsWith(`.pr.review.${tier}`))), `PR 审阅必须生成 ${tier} 档规则`);
  }
  assert.ok(!savedPr.rules.some(r => r.when?.types?.some(t => t.endsWith('.xhigh'))), 'PR 审阅绝不生成 xhigh 规则');
});

test('2026-12-27 分档重定：逐平台在 TIERS 外独立选填 xhigh（留空可保存、不进自动规则）、默认档位与显式 tier 400 边界', async () => {
  assert.deepEqual(TIERS, ['light', 'standard', 'heavy']);
  const config = setup();
  const input = settings();
  // codex-full 配置选填 xhigh；claude 与 workbuddy 留空/省略
  input.platforms['codex-full'] = { ...input.platforms['codex-full'], xhigh: 'gpt-5.4-xhigh' };
  input.platforms.claude = { ...input.platforms.claude, xhigh: '' };
  input.sessions = { coord: { tier: 'light' }, design: { platform: 'codex-full', tier: 'xhigh' }, normal: { platform: 'codex-full', tier: 'standard' } };

  // 调度会话不允许配 xhigh
  await assert.rejects(
    () => applyPlatformModels(config, { ...input, sessions: { ...input.sessions, coord: { tier: 'xhigh' } } }, opts),
    err => err instanceof PlatformModelsError && err.status === 400,
  );
  // 非法 xhigh 模型名拒绝
  await assert.rejects(
    () => applyPlatformModels(config, { ...input, platforms: { ...input.platforms, claude: { ...input.platforms.claude, xhigh: 'bad model!' } } }, opts),
    err => err instanceof PlatformModelsError && err.status === 400,
  );

  // 未配 xhigh 的平台可正常保存；已配 xhigh 的平台绝不写入自动开发/审阅执行者或规则
  await applyPlatformModels(config, input, opts);
  const raw = rulesOf(config);
  assert.ok(!Object.keys(raw.agents).some(id => id.includes('xhigh')), 'rules.json 执行者绝不含 xhigh');
  assert.ok(!raw.rules.some(rule => rule.when?.types?.some(t => t.includes('xhigh'))), 'rules.json 规则绝不含 xhigh');
  const data = readPlatformModels(config, { catalog, includeAntigravity: false });
  assert.equal(data.platforms.find(p => p.id === 'codex-full')?.tiers?.xhigh, 'gpt-5.4-xhigh');
  assert.equal(data.platforms.find(p => p.id === 'claude')?.tiers?.xhigh, undefined);
  assert.equal(data.sessions.design.tier, 'xhigh', 'design 平台已配 xhigh 时保持 xhigh');

  // 默认路径：design 选到已配 xhigh 平台走 xhigh；选到未配 xhigh 平台（claude）回退 heavy；normal 走 standard
  const designDefault = await sessionLaunch(config, 'design');
  assert.equal(designDefault.tier, 'xhigh');
  assert.equal(designDefault.model, 'gpt-5.4-xhigh');
  const designFallback = await sessionLaunch(config, 'design', 'claude');
  assert.equal(designFallback.tier, 'heavy');
  assert.equal(designFallback.model, 'opus');
  const normalDefault = await sessionLaunch(config, 'normal');
  assert.equal(normalDefault.tier, 'standard');
  assert.equal(normalDefault.model, 'kimi-for-coding');

  // 单次显式 tier：命中已配 xhigh 成功；未配 xhigh 明确 400（严禁静默降档为 heavy 或平台默认）
  const explicitOk = await sessionLaunch(config, 'normal', 'codex-full', { tier: 'xhigh' });
  assert.equal(explicitOk.tier, 'xhigh');
  assert.equal(explicitOk.model, 'gpt-5.4-xhigh');
  await assert.rejects(
    () => sessionLaunch(config, 'normal', 'claude', { tier: 'xhigh' }),
    err => err instanceof PlatformModelsError && err.status === 400 && /xhigh/.test(err.message),
  );
  await assert.rejects(
    () => sessionLaunch(config, 'design', 'claude', { tier: 'xhigh' }),
    err => err instanceof PlatformModelsError && err.status === 400 && /xhigh/.test(err.message),
  );
  // scheduling 传 tier、未知档位均明确 400
  await assert.rejects(
    () => sessionLaunch(config, 'scheduling', null, { tier: 'standard' }),
    err => err instanceof PlatformModelsError && err.status === 400,
  );
  await assert.rejects(
    () => sessionLaunch(config, 'normal', 'codex-full', { tier: 'ultra' }),
    err => err instanceof PlatformModelsError && err.status === 400,
  );
  await assert.rejects(
    () => sessionLaunch(config, 'normal', 'codex-full', { tier: '   ' }),
    err => err instanceof PlatformModelsError && err.status === 400,
  );

  // 未开启分档时显式传 tier 也必须明确 400（绝不返回 null 回落平台默认模型）
  const offConfig = setup();
  await assert.rejects(
    () => sessionLaunch(offConfig, 'normal', null, { tier: 'xhigh' }),
    err => err instanceof PlatformModelsError && err.status === 400,
  );
  await assert.rejects(
    () => sessionLaunch(offConfig, 'normal', 'codex-full', { tier: 'xhigh' }),
    err => err instanceof PlatformModelsError && err.status === 400,
  );
});
