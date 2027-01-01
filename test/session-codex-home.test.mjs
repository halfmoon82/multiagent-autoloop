import { fixtureProject } from './session-project-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, lstatSync, existsSync, symlinkSync, readdirSync, realpathSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { prepareSessionCodexHome, defaultUserCodexHome, migrateUserCodexSessions } from '../src/session-codex-home.mjs';
import { fakeAcp } from './fake-acp.mjs';
import { buildSessionWiring } from '../src/plugins/billion-context/wiring.mjs';

for (const [backgroundWorker, use] of [[false, 'codex'], [true, 'codex'], [true, 'acp']]) {
  test(`Codex proxy uses the effective dedicated home and isolates session headers (background=${backgroundWorker}, use=${use})`, async t => {
    const user = userHome({ config: USER_CONFIG.replace('wire_api = "responses"', 'wire_api = "responses"\nenv_key = "RELAY_KEY"\nhttp_headers = { "X-Tenant" = "keep" }') });
    const target = tmp(); const spawns = [];
    const manager = new SchedulingSessionManager({ hubScheduling: false, backgroundWorker,
      codexHomeDir: target, userCodexHome: user,
      billionContextWiring: input => buildSessionWiring({ host: input.host,
        config: { installed: true, enabled: true, applyToUserSessions: true, applyToBackgroundTasks: true },
        sessionKind: input.sessionKind, proxyHealth: { status: 'healthy' },
        proxyInfo: { port: 18787, sessionId: input.sessionId }, baseEnv: input.env }),
      spawnFn: (_cmd, _args, { env }) => {
        spawns.push({ env, config: readFileSync(path.join(env.CODEX_HOME, 'config.toml'), 'utf8') });
        return fakeAcp().child;
      },
    });
    t.after(() => manager.dispose());
    await Promise.all(['proxy-a', 'proxy-b'].map(project => manager.start({ kind: 'normal', project: fixtureProject(project), prompt: 'probe',
      workerLaunch: use === 'acp' ? { platform: 'codex', use: 'acp', command: ['/fixture/acp'] } : null })));
    assert.notEqual(spawns[0].env.CODEX_HOME, spawns[1].env.CODEX_HOME);
    for (const name of ['sessions', 'archived_sessions']) {
      const shared = path.join(target, name);
      assert.equal(realpathSync(path.join(spawns[0].env.CODEX_HOME, name)), realpathSync(shared));
      assert.equal(realpathSync(path.join(spawns[1].env.CODEX_HOME, name)), realpathSync(shared));
    }
    for (const { config } of spawns) {
      assert.match(config, /base_url = "http:\/\/127\.0\.0\.1:18787\/bili\/http:\/\/127\.0\.0\.1:15723\/coding\/v1"/);
      assert.match(config, /"x-acp-session"\s*=/);
      assert.match(config, /"X-Tenant" = "keep"/);
      assert.match(config, /env_key = "RELAY_KEY"/);
      assert.match(config, /^approval_policy = "on-request"$/m);
    }
    assert.notEqual(spawns[0].config.match(/"x-acp-session"\s*=\s*"([^"]+)"/)[1], spawns[1].config.match(/"x-acp-session"\s*=\s*"([^"]+)"/)[1]);
    assert.equal(readFileSync(path.join(user, 'config.toml'), 'utf8').includes('/bili/'), false);
  });
}

test('parallel Codex model launches keep independent effective configs', async t => {
  const user = userHome(); const target = tmp(); const environments = [];
  const manager = new SchedulingSessionManager({ hubScheduling: false, codexHomeDir: target, userCodexHome: user,
    spawnFn: (_command, _args, { env }) => { environments.push(env); return fakeAcp().child; } });
  t.after(() => manager.dispose());
  await Promise.all(['model-a', 'model-b'].map(model => manager.start({ kind: 'normal', project: fixtureProject(model), prompt: 'probe',
    workerLaunch: { platform: 'codex', use: 'codex', model } })));
  assert.notEqual(environments[0].CODEX_HOME, environments[1].CODEX_HOME);
  for (const [i, model] of ['model-a', 'model-b'].entries()) {
    assert.match(readFileSync(path.join(environments[i].CODEX_HOME, 'config.toml'), 'utf8'), new RegExp(`^model = "${model}"$`, 'm'));
  }
});

test('worker resume reuses an old model-specific Codex home when its session record is present', async t => {
  const user = userHome();
  const target = path.join(mkdtempSync(path.join(tmpdir(), 'legacy-codex-home-')), 'codex-home');
  const oldHome = path.join(target, 'model-legacyhash');
  const oldSessions = path.join(oldHome, 'sessions', '2026', '12', '28');
  mkdirSync(oldSessions, { recursive: true });
  writeFileSync(path.join(oldSessions, 'rollout-legacy-session.jsonl'), '{"session_id":"legacy-session"}\n');
  const fake = fakeAcp({ loadSession: true });
  let seenEnv = null;
  const manager = new SchedulingSessionManager({
    cwd: fixtureProject('resume'), codexHomeDir: target, userCodexHome: user,
    billionContextWiring: input => buildSessionWiring({ host: input.host,
      config: { installed: false, enabled: false }, sessionKind: input.sessionKind, baseEnv: input.env }),
    spawnFn: (_command, _args, options) => { seenEnv = options.env; return fake.child; },
  });
  t.after(() => manager.dispose());
  await manager.start({ kind: 'normal', project: fixtureProject('resume'), prompt: 'resume',
    workerLaunch: { platform: 'codex', use: 'codex', model: 'new-model', command: ['/fixture/acp'] },
    workerResume: 'legacy-session' });
  assert.equal(seenEnv.CODEX_HOME, oldHome);
  assert.equal(realpathSync(path.join(seenEnv.CODEX_HOME, 'sessions')), realpathSync(path.join(oldHome, 'sessions')));
});

test('#1621 worker resume migrates missing rollouts from userCodexHome/sessions into the shared store', async t => {
  const user = userHome();
  const target = path.join(mkdtempSync(path.join(tmpdir(), 'migrate-codex-home-')), 'codex-home');
  // 旧线程 rollout 只在用户主 CODEX_HOME（2026/12/22 相对路径），共享库 codex-home/sessions 缺失。
  const userSessions = path.join(user, 'sessions', '2026', '12', '22');
  const rolloutName = 'rollout-2026-12-22T19-57-40-01a29d9d-thread.jsonl';
  mkdirSync(userSessions, { recursive: true });
  writeFileSync(path.join(userSessions, rolloutName), '{"session_id":"01a29d9d-thread"}\n');
  // archived_sessions 同样要迁。
  const userArchived = path.join(user, 'archived_sessions', '2026', '11', '02');
  const archivedName = 'rollout-2026-11-02T10-00-00-01a29d9d-archived.jsonl';
  mkdirSync(userArchived, { recursive: true });
  writeFileSync(path.join(userArchived, archivedName), '{"session_id":"01a29d9d-archived"}\n');
  const fake = fakeAcp({ loadSession: true });
  let seenEnv = null;
  const manager = new SchedulingSessionManager({
    cwd: fixtureProject('resume'), codexHomeDir: target, userCodexHome: user,
    billionContextWiring: input => buildSessionWiring({ host: input.host,
      config: { installed: false, enabled: false }, sessionKind: input.sessionKind, baseEnv: input.env }),
    spawnFn: (_command, _args, options) => { seenEnv = options.env; return fake.child; },
  });
  t.after(() => manager.dispose());
  await manager.start({ kind: 'normal', project: fixtureProject('resume'), prompt: 'resume',
    workerLaunch: { platform: 'codex', use: 'codex', model: 'new-model', command: ['/fixture/acp'] },
    workerResume: '01a29d9d-thread' });
  // 迁移后共享库按原相对路径持有该 rollout，且 CODEX_HOME 的 sessions 软链指向共享库。
  const migrated = path.join(target, 'sessions', '2026', '12', '22', rolloutName);
  assert.ok(existsSync(migrated), 'rollout 迁入共享库');
  assert.equal(readFileSync(migrated, 'utf8'), '{"session_id":"01a29d9d-thread"}\n');
  assert.equal(realpathSync(path.join(seenEnv.CODEX_HOME, 'sessions')), realpathSync(path.join(target, 'sessions')));
});

test('#1621 migrateUserCodexSessions 只按 sessionId 命中、跳过已存在文件、无目录时安全返回 0', () => {
  const user = mkdtempSync(path.join(tmpdir(), 'migrate-unit-user-'));
  const store = mkdtempSync(path.join(tmpdir(), 'migrate-unit-store-'));
  mkdirSync(path.join(user, 'sessions', 'x'), { recursive: true });
  mkdirSync(path.join(user, 'sessions', 'y'), { recursive: true });
  writeFileSync(path.join(user, 'sessions', 'x', 'rollout-a-thread1.jsonl'), 'a');
  writeFileSync(path.join(user, 'sessions', 'y', 'rollout-b-other.jsonl'), 'b');
  mkdirSync(path.join(store, 'sessions', 'd1'), { recursive: true });
  writeFileSync(path.join(store, 'sessions', 'd1', 'rollout-c-thread1.jsonl'), 'keep');
  const moved = migrateUserCodexSessions({ userCodexHome: user, sessionStoreDir: store, sessionId: 'thread1' });
  assert.equal(moved, 1, '只迁移命中 sessionId 且库中缺失的文件');
  assert.equal(readFileSync(path.join(store, 'sessions', 'x', 'rollout-a-thread1.jsonl'), 'utf8'), 'a');
  assert.ok(!existsSync(path.join(store, 'sessions', 'y')), '不迁移不匹配的文件');
  assert.equal(readFileSync(path.join(store, 'sessions', 'd1', 'rollout-c-thread1.jsonl'), 'utf8'), 'keep', '已存在不覆盖');
  assert.equal(migrateUserCodexSessions({ userCodexHome: user, sessionStoreDir: store, sessionId: '' }), 0);
  assert.equal(migrateUserCodexSessions({ userCodexHome: path.join(user, 'nope'), sessionStoreDir: store, sessionId: 'thread1' }), 0);
});

test('#1621 复审 P2：迁移落位原子化（临时文件+rename）且权限 0600、不覆盖已存在文件', () => {
  const user = mkdtempSync(path.join(tmpdir(), 'migrate-atomic-user-'));
  const store = mkdtempSync(path.join(tmpdir(), 'migrate-atomic-store-'));
  mkdirSync(path.join(user, 'sessions'), { recursive: true });
  writeFileSync(path.join(user, 'sessions', 'rollout-1-thread9.jsonl'), 'payload-1');
  writeFileSync(path.join(user, 'sessions', 'rollout-2-thread9.jsonl'), 'payload-2');
  // 库中已有同sessionId的既有文件：不覆盖
  mkdirSync(path.join(store, 'sessions'), { recursive: true });
  writeFileSync(path.join(store, 'sessions', 'rollout-1-thread9.jsonl'), 'existing');
  chmodSync(path.join(store, 'sessions', 'rollout-1-thread9.jsonl'), 0o644);

  const moved = migrateUserCodexSessions({ userCodexHome: user, sessionStoreDir: store, sessionId: 'thread9' });
  assert.equal(moved, 1, '只迁移库中缺失的那份');
  const migrated = path.join(store, 'sessions', 'rollout-2-thread9.jsonl');
  assert.equal(readFileSync(migrated, 'utf8'), 'payload-2');
  assert.equal(readFileSync(path.join(store, 'sessions', 'rollout-1-thread9.jsonl'), 'utf8'), 'existing', '已存在文件不被覆盖');
  assert.equal(lstatSync(migrated).mode & 0o777, 0o600, '迁移文件权限为 0600');
  assert.equal(lstatSync(path.join(store, 'sessions', 'rollout-1-thread9.jsonl')).mode & 0o777, 0o644, '既有文件权限不动');
  const leftovers = readdirSync(path.join(store, 'sessions')).filter(name => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], '不留临时文件');
});

const USER_CONFIG = `model = "kimi-for-coding"
model_provider = "kimi"
web_search = "live"
notify = ["/usr/local/bin/some-hook", "turn-ended"]
approval_policy = "never"
sandbox_mode = "danger-full-access"

[model_providers.kimi]
name = "Kimi"
base_url = "http://127.0.0.1:15723/coding/v1"
wire_api = "responses"

[mcp_servers.node_repl]
command = "/Applications/x/node_repl"

[projects."/Volumes/Storage/auto调度"]
trust_level = "trusted"

[model_providers.custom]
name = "Kimi"
base_url = "http://127.0.0.1:15723/coding/v1"
`;

function userHome({ config = USER_CONFIG, auth = true } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'user-codex-'));
  if (config !== null) writeFileSync(path.join(dir, 'config.toml'), config);
  if (auth) writeFileSync(path.join(dir, 'auth.json'), '{"fake":true}');
  return dir;
}
const tmp = () => path.join(mkdtempSync(path.join(tmpdir(), 'console-home-')), 'codex-home');

test('dedicated CODEX_HOME forces approval_policy=on-request even when the user config says never', () => {
  const user = userHome();
  const target = tmp();
  const before = readFileSync(path.join(user, 'config.toml'), 'utf8');
  prepareSessionCodexHome({ targetDir: target, userCodexHome: user });
  const out = readFileSync(path.join(target, 'config.toml'), 'utf8');
  assert.deepEqual(out.match(/^\s*approval_policy\s*=.*$/gm), ['approval_policy = "on-request"']);
  assert.doesNotMatch(out, /never/);
  assert.match(out, /^sandbox_mode = "workspace-write"$/m);
  assert.doesNotMatch(out, /danger-full-access/);
  assert.equal(readFileSync(path.join(user, 'config.toml'), 'utf8'), before, 'user global config must stay untouched');
});

test('dedicated CODEX_HOME inherits model provider config but drops hooks, MCP servers and trust entries', () => {
  const target = tmp();
  prepareSessionCodexHome({ targetDir: target, userCodexHome: userHome() });
  const out = readFileSync(path.join(target, 'config.toml'), 'utf8');
  assert.match(out, /^model = "kimi-for-coding"$/m);
  assert.match(out, /^model_provider = "kimi"$/m);
  assert.match(out, /^web_search = "live"$/m);
  assert.match(out, /\[model_providers\.kimi\]/);
  assert.match(out, /base_url = "http:\/\/127\.0\.0\.1:15723\/coding\/v1"/);
  assert.match(out, /\[model_providers\.custom\]/);
  assert.doesNotMatch(out, /notify/);
  assert.doesNotMatch(out, /mcp_servers/);
  assert.doesNotMatch(out, /trust_level|projects\./);
});

test('dedicated CODEX_HOME links the user auth.json and tolerates a missing user config', () => {
  const user = userHome({ config: null });
  const target = tmp();
  prepareSessionCodexHome({ targetDir: target, userCodexHome: user });
  assert.equal(lstatSync(path.join(target, 'auth.json')).isSymbolicLink(), true);
  assert.equal(readFileSync(path.join(target, 'auth.json'), 'utf8'), '{"fake":true}');
  assert.match(readFileSync(path.join(target, 'config.toml'), 'utf8'), /^approval_policy = "on-request"$/m);
  // 幂等：重复准备不报错、内容稳定
  const first = readFileSync(path.join(target, 'config.toml'), 'utf8');
  prepareSessionCodexHome({ targetDir: target, userCodexHome: user });
  assert.equal(readFileSync(path.join(target, 'config.toml'), 'utf8'), first);
});

test('a tampered dedicated config is rewritten on every preparation (never trusts leftover state)', () => {
  const target = tmp();
  const user = userHome();
  prepareSessionCodexHome({ targetDir: target, userCodexHome: user });
  writeFileSync(path.join(target, 'config.toml'), 'approval_policy = "never"\n');
  prepareSessionCodexHome({ targetDir: target, userCodexHome: user });
  assert.doesNotMatch(readFileSync(path.join(target, 'config.toml'), 'utf8'), /never/);
});

for (const kind of ['normal', 'scheduling', 'design']) {
  test(`${kind} session spawns the adapter with the console-managed CODEX_HOME, overriding any inherited one`, async () => {
    const user = userHome();
    const target = tmp();
    const fake = fakeAcp();
    let seenEnv = null; let configAtSpawn = null;
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = user; // 事故复现：控制台进程环境里带着用户全局 CODEX_HOME
    try {
      const manager = new SchedulingSessionManager({
        cwd: fixtureProject('demo'), adapterPath: '/fixed/acp.js', codexHomeDir: target, userCodexHome: user,
        spawnFn: (command, args, options) => {
          seenEnv = options.env;
          configAtSpawn = existsSync(path.join(target, 'config.toml')) ? readFileSync(path.join(target, 'config.toml'), 'utf8') : null;
          return fake.child;
        },
      });
      await manager.start({ kind, project: fixtureProject('demo'), prompt: '开始' });
      assert.equal(seenEnv.CODEX_HOME, target);
      assert.notEqual(seenEnv.CODEX_HOME, user);
      assert.match(configAtSpawn || '', /^approval_policy = "on-request"$/m, 'config must be in place before the adapter process starts');
      manager.dispose();
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    }
  });
}

test('管理后台选定的会话模型：只替换顶层 model，表内同名键与供应商段不动；非法模型名拒绝', () => {
  const user = userHome({ config: `${USER_CONFIG}\n[model_providers.other]\nmodel = "keep-me"\n` });
  const target = tmp();
  prepareSessionCodexHome({ targetDir: target, userCodexHome: user, model: 'k3.1-pro' });
  const out = readFileSync(path.join(target, 'config.toml'), 'utf8');
  const top = out.split(/^\[/m)[0];
  assert.match(top, /^model = "k3\.1-pro"$/m);
  assert.doesNotMatch(top, /kimi-for-coding/);
  assert.match(out, /\[model_providers\.other\]\nmodel = "keep-me"/);
  assert.match(out, /model_provider = "kimi"/);
  assert.throws(() => prepareSessionCodexHome({ targetDir: target, userCodexHome: user, model: 'x" \nnotify = 1' }), /不合法/);
});

for (const kind of ['normal', 'design']) {
  test(`${kind} 会话按管理后台设置的档位模型启动，并在会话记录里标明平台与模型`, async () => {
    const user = userHome(); const target = tmp(); const fake = fakeAcp();
    let configAtSpawn = null;
    const manager = new SchedulingSessionManager({
      cwd: fixtureProject('demo'), adapterPath: '/fixed/acp.js', codexHomeDir: target, userCodexHome: user,
      sessionLaunch: k => (k === kind ? { platform: 'codex-full', use: 'codex', tier: 'heavy', model: 'k3.1-pro', label: 'Codex 可写调度' } : null),
      spawnFn: (_command, _args, { env }) => { configAtSpawn = readFileSync(path.join(env.CODEX_HOME, 'config.toml'), 'utf8'); return fake.child; },
    });
    const started = await manager.start({ kind, project: fixtureProject('demo'), prompt: '开始' });
    assert.match(configAtSpawn, /^model = "k3\.1-pro"$/m);
    assert.equal(started.model, 'k3.1-pro');
    assert.equal(started.tier, 'heavy');
    manager.dispose();
  });
}

test('未开启分档（sessionLaunch 返回空）时会话沿用用户默认模型', async () => {
  const user = userHome(); const target = tmp(); const fake = fakeAcp();
  let configAtSpawn = null;
  const manager = new SchedulingSessionManager({ cwd: fixtureProject('demo'), adapterPath: '/fixed/acp.js', codexHomeDir: target, userCodexHome: user, sessionLaunch: () => null, spawnFn: () => { configAtSpawn = readFileSync(path.join(target, 'config.toml'), 'utf8'); return fake.child; } });
  await manager.start({ kind: 'normal', project: fixtureProject('demo'), prompt: '开始' });
  assert.match(configAtSpawn, /^model = "kimi-for-coding"$/m);
  manager.dispose();
});

test('default CODEX_HOME lives under the runtime home (<archiveRoot>/codex-home)', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'autoloop-home-'));
  const fake = fakeAcp();
  let seenEnv = null;
  const manager = new SchedulingSessionManager({ cwd: fixtureProject('demo'), adapterPath: '/fixed/acp.js', archiveRoot: root, userCodexHome: userHome(), spawnFn: (c, a, o) => { seenEnv = o.env; return fake.child; } });
  await manager.start({ kind: 'normal', project: fixtureProject('demo'), prompt: '开始' });
  assert.equal(seenEnv.CODEX_HOME, path.join(root, 'codex-home'));
  manager.dispose();
});

test('fails closed: when the dedicated home cannot be prepared the adapter is never spawned with the global home', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'blocked-'));
  const blocker = path.join(base, 'file');
  writeFileSync(blocker, 'x');
  let spawned = false;
  const manager = new SchedulingSessionManager({ cwd: fixtureProject('demo'), adapterPath: '/fixed/acp.js', codexHomeDir: path.join(blocker, 'codex-home'), userCodexHome: userHome(), spawnFn: () => { spawned = true; return fakeAcp().child; } });
  await assert.rejects(() => manager.start({ kind: 'normal', project: fixtureProject('demo'), prompt: '开始' }), /CODEX_HOME/);
  assert.equal(spawned, false);
  assert.equal(manager.list().length, 0);
  mkdirSync(path.join(base, 'ok'));
});

test('prepareSessionCodexHome refuses a symlinked target and leaves the link destination untouched', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'codexhome-link-'));
  const global = path.join(root, 'global-codex'); mkdirSync(global);
  writeFileSync(path.join(global, 'config.toml'), 'keep = 1\n'); writeFileSync(path.join(global, 'auth.json'), '{}');
  const link = path.join(root, 'session-home'); symlinkSync(global, link);
  assert.throws(() => prepareSessionCodexHome({ targetDir: link, userCodexHome: global }), /符号链接/);
  assert.equal(readFileSync(path.join(global, 'config.toml'), 'utf8'), 'keep = 1\n');
  assert.ok(existsSync(path.join(global, 'auth.json')));
});

test('defaultUserCodexHome prefers CODEX_HOME_USER, then CODEX_HOME, then ~/.codex', () => {
  assert.equal(defaultUserCodexHome({ CODEX_HOME_USER: '/a', CODEX_HOME: '/b' }), '/a');
  assert.equal(defaultUserCodexHome({ CODEX_HOME: '/b' }), '/b');
  assert.match(defaultUserCodexHome({}), /\.codex$/);
});

test('服务环境 CODEX_HOME 误指控制台专用目录时自动回退真实 ~/.codex 且不破坏 auth.json 软链', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'service-codex-home-'));
  const realHome = path.join(root, 'user-home');
  const realCodex = path.join(realHome, '.codex');
  mkdirSync(realCodex, { recursive: true });
  writeFileSync(path.join(realCodex, 'config.toml'), 'model = "gpt-5"\ncli_auth_credentials_store = "keychain"\n');
  writeFileSync(path.join(realCodex, 'auth.json'), '{"token":"real-user-auth"}');

  const dedicated = path.join(root, 'console-codex-home');
  prepareSessionCodexHome({ targetDir: dedicated, userCodexHome: realCodex });
  assert.equal(readFileSync(path.join(dedicated, 'auth.json'), 'utf8'), '{"token":"real-user-auth"}');
  assert.match(readFileSync(path.join(dedicated, 'config.toml'), 'utf8'), /^cli_auth_credentials_store = "keychain"$/m);

  // 服务进程若继承了 dedicated 作为 CODEX_HOME，不得把它当成用户源目录
  assert.equal(defaultUserCodexHome({ CODEX_HOME: dedicated, HOME: realHome }, { excludeDir: dedicated }), realCodex);
  assert.equal(defaultUserCodexHome({ CODEX_HOME: dedicated, HOME: realHome }), realCodex);

  // 即使直接误传 userCodexHome === targetDir，也不得生成自指 ELOOP 软链覆盖已有 auth.json
  prepareSessionCodexHome({ targetDir: dedicated, userCodexHome: dedicated });
  assert.equal(readFileSync(path.join(dedicated, 'auth.json'), 'utf8'), '{"token":"real-user-auth"}');
});
