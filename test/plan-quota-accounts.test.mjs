// 套餐账号发现的单元测试：全部离线，只读临时目录，显式传 env，不碰 process.env。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAccountIdentity, discoverAccounts } from '../src/plan-quota-accounts.mjs';

const KIMI = 'https://api.kimi.com/coding/v1';
let seq = 0;
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pqa-test-'));

// 造一个临时 HOME/root：目录、config.toml、auth.json、settings.json、.credentials.json、rules、billing。
function run({ toml, auth, claude, cred, agents = {}, billing = {}, env = {}, identity } = {}) {
  const home = path.join(base, `h${seq++}`);
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const write = (file, value) => fs.writeFileSync(path.join(home, file), typeof value === 'string' ? value : JSON.stringify(value));
  if (toml !== undefined) write('/.codex/config.toml', toml);
  if (auth !== undefined) write('/.codex/auth.json', auth);
  if (claude !== undefined) write('/.claude/settings.json', { env: claude });
  if (cred !== undefined) write('/.claude/.credentials.json', cred);
  write('/rules.json', { agents });
  write('/platform-models.json', { billingByPlatform: billing });
  return discoverAccounts({ root: home, rulesFile: path.join(home, 'rules.json') }, { env: { HOME: home, ...env }, identity });
}

// 只留便于断言的四列。
const view = (rows) => rows.map((r) => [r.providerId, r.tools.join('+'), r.state, r.serviceHost]);

// Codex 自定义 provider：base_url 与 env_key 都在段里，另有一个无关段做干扰。
const customToml = (url, key = 'K1') => [
  'model = "x"',
  '# model_provider = "no"',
  'model_provider = "p"',
  '[model_providers.p]',
  `base_url = "${url}"`,
  `env_key = "${key}"`,
  '[other]',
  'base_url="https://no.example"',
  '',
].join('\n');

test.after(() => fs.rmSync(base, { recursive: true, force: true }));

test('空目录：没有任何配置就没有账号', () => {
  assert.deepEqual(view(run()), []);
});

test('ChatGPT 登录：codex 无自定义 provider 走 openai CLI，可查询', () => {
  const rows = run({ toml: 'model_provider = "openai"\n' });
  assert.deepEqual(view(rows), [['openai', 'codex', 'query', null]]);
  assert.equal(rows[0].id, 'openai:cli');
  assert.equal(rows[0].key, null);
  assert.equal(rows[0].providerName, 'ChatGPT 套餐');
  assert.equal(rows[0].officialUrl, 'https://chatgpt.com');
});

test('Codex 只有 API key 且档位未知：不算套餐，跳过', () => {
  assert.deepEqual(view(run({ toml: '', auth: { OPENAI_API_KEY: 'sk' } })), []);
});

test('Codex 有 tokens：即使只有 API key 也按套餐登录，id 带 account_id 摘要', () => {
  const rows = run({ toml: '', auth: { OPENAI_API_KEY: 'sk', tokens: { account_id: 'acct-1' } } });
  assert.deepEqual(view(rows), [['openai', 'codex', 'query', null]]);
  assert.match(rows[0].id, /^openai:cli[0-9a-f-]{36}$/);
});

test('Codex 接 Kimi：自定义地址认出套餐，有 key 即可查询', () => {
  const rows = run({ toml: customToml(KIMI), env: { K1: 'kk' } });
  assert.deepEqual(view(rows), [['kimi', 'codex', 'query', 'api.kimi.com']]);
  assert.equal(rows[0].baseUrl, KIMI);
  assert.equal(rows[0].key, 'kk');
});

test('Codex 接中转地址但无 key：no-credential', () => {
  assert.deepEqual(view(run({ toml: customToml(KIMI) })), [['kimi', 'codex', 'no-credential', 'api.kimi.com']]);
});

test('Codex+Claude 同 key：合并成一行，tools 按出现顺序', () => {
  const identity = createAccountIdentity();
  const rows = run({
    toml: customToml(KIMI),
    claude: { ANTHROPIC_BASE_URL: 'https://api.kimi.com/coding/', ANTHROPIC_AUTH_TOKEN: 'kk' },
    env: { K1: 'kk', KIMI_API_KEY: 'kk' }, identity,
  });
  assert.deepEqual(view(rows), [['kimi', 'codex+claude', 'query', 'api.kimi.com']]);
  assert.ok(!rows[0].id.includes('kk'), 'id 不得包含明文 key');
  assert.match(rows[0].id, /^kimi:[0-9a-f-]{36}$/);
  assert.equal(run({ toml: customToml(KIMI), env: { K1: 'kk' }, identity })[0].id, rows[0].id);
  run({ identity });
  assert.notEqual(run({ toml: customToml(KIMI), env: { K1: 'kk' }, identity })[0].id, rows[0].id);
});

test('Codex+Claude 不同 key：两行不合并', () => {
  const rows = run({
    toml: customToml(KIMI),
    claude: { ANTHROPIC_BASE_URL: KIMI, ANTHROPIC_AUTH_TOKEN: 'k2' },
    env: { K1: 'kk' },
  });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.key), ['kk', 'k2']);
});

test('Claude 无地址但有 .credentials.json：claude-plan 不支持查询', () => {
  const rows = run({ cred: '{}' });
  assert.deepEqual(view(rows), [['claude-plan', 'claude', 'unsupported', null]]);
  assert.equal(rows[0].id, 'claude-plan:none');
});

test('中转站按量：不显示，且记下被屏蔽的账号 id', () => {
  assert.deepEqual(view(run({ toml: customToml(KIMI), billing: { codex: 'pay-as-you-go' } })), []);
});

test('subscription 遇到认不出的地址：露出 unknown 行，serviceHost 取主机名', () => {
  const rows = run({ toml: customToml('https://API.example.com:8443/v1'), billing: { codex: 'subscription' }, env: { K1: 'kk' } });
  assert.deepEqual(view(rows), [[null, 'codex', 'unsupported', 'api.example.com']]);
  assert.equal(rows[0].providerName, null);
  assert.equal(rows[0].id, 'unknown:api.example.com');
});

test('unknown 遇到认不出的地址：不显示', () => {
  assert.deepEqual(view(run({ toml: customToml('https://api.example.com/v1') })), []);
});

test('未知中转站使用的密钥不会通过环境变量回落到官方服务', () => {
  const rows = run({ toml: customToml('https://relay.example/v1', 'KIMI_API_KEY'), env: { KIMI_API_KEY: 'relay-secret' } });
  assert.deepEqual(rows, []);
});

test('未知中转站与已识别服务共用密钥时也不能向官方发送该密钥', () => {
  const rows = run({
    toml: customToml(KIMI),
    claude: { ANTHROPIC_BASE_URL: 'https://relay.example/v1', ANTHROPIC_AUTH_TOKEN: 'same-secret' },
    env: { K1: 'same-secret' },
  });
  assert.deepEqual(rows, []);
});

test('按量屏蔽同 key 的 env-only：按量算出的 id 会挡住环境变量那行', () => {
  assert.deepEqual(view(run({
    toml: customToml(KIMI), billing: { codex: 'pay-as-you-go' }, env: { K1: 'kk', KIMI_API_KEY: 'kk' },
  })), []);
});

test('env-only：只有环境变量时补一行，地址取 urlEnv 覆盖', () => {
  const rows = run({ env: { KIMI_API_KEY: 'kk', AUTOLOOP_QUOTA_KIMI_URL: 'http://127.0.0.1:9' } });
  assert.deepEqual(view(rows), [['kimi', '', 'query', '127.0.0.1']]);
  assert.deepEqual(rows[0].tools, []);
});

test('env-only 无 urlEnv：serviceHost 用默认地址的主机名', () => {
  const rows = run({ env: { ZHIPU_API_KEY: 'zg' } });
  assert.deepEqual(view(rows), [['zhipu', '', 'query', 'open.bigmodel.cn']]);
});

test('env-only 按量平台：不显示', () => {
  assert.deepEqual(view(run({ env: { KIMI_API_KEY: 'kk' }, billing: { kimi: 'pay-as-you-go' } })), []);
});

test('env-only 空白 key：视为没有', () => {
  assert.deepEqual(view(run({ env: { KIMI_API_KEY: '   ' } })), []);
});

test('ACP：workbuddy 走 codebuddy 程序名，不支持查询', () => {
  const rows = run({ agents: { workbuddy: { use: 'acp', command: ['codebuddy', '--acp'] } } });
  assert.deepEqual(view(rows), [['workbuddy', 'workbuddy', 'unsupported', null]]);
  assert.equal(rows[0].providerName, 'WorkBuddy / CodeBuddy');
});

test('ACP：分档执行者与 coord- 前缀不重复出账号', () => {
  const rows = run({ agents: {
    antigravity: { use: 'acp', command: ['/x/agy', 'acp'] },
    'antigravity-tier-light': { use: 'acp', command: ['/x/agy', 'acp'] },
    'coord-antigravity-tier-heavy': { use: 'acp', command: ['/x/agy', 'acp'] },
    antigravity: { use: 'acp', command: ['/x/agy', 'acp'] },
  } });
  assert.deepEqual(view(rows), [['google', 'antigravity', 'query', null]]);
});

test('ACP：查不到表的 agent 只在 subscription 时露出', () => {
  const agents = { antigravity: { use: 'acp', command: ['/x/agy'] }, workbuddy: { use: 'acp', command: ['codebuddy'] }, foo: { use: 'acp', command: ['foo'] } };
  assert.deepEqual(view(run({ agents })), [
    ['google', 'antigravity', 'query', null],
    ['workbuddy', 'workbuddy', 'unsupported', null],
  ]);
  assert.deepEqual(view(run({ agents, billing: { antigravity: 'pay-as-you-go', workbuddy: 'pay-as-you-go', foo: 'subscription' } })), [
    [null, 'foo', 'unsupported', null],
  ]);
});

test('ACP：billing 里 subscription 的平台没有 agent 也补一行', () => {
  assert.deepEqual(view(run({ billing: { arkcli: 'subscription' } })), [['volcengine', 'arkcli', 'query', null]]);
});

test('ACP：按量的 CLI 平台不显示', () => {
  assert.deepEqual(view(run({ agents: { gemini: { use: 'acp', command: ['gemini'] } }, billing: { gemini: 'pay-as-you-go' } })), []);
});

test('Codex 段名支持带引号，且不被后续无关段覆盖', () => {
  const toml = 'model_provider = "p"\n[model_providers."p"]\nbase_url = "https://api.kimi.com/coding/v1"\nenv_key = "K1"\n';
  assert.deepEqual(view(run({ toml, env: { K1: 'kk' } })), [['kimi', 'codex', 'query', 'api.kimi.com']]);
});

test('Codex agent 存在但无配置文件：仍按 openai 套餐登录', () => {
  const rows = run({ agents: { coder: { use: 'codex', command: ['/usr/local/bin/codex', 'app-server'] } } });
  assert.deepEqual(view(rows), [['openai', 'codex', 'query', null]]);
});

test('文件损坏或缺失：一律当空，不抛错', () => {
  const home = path.join(base, `bad${seq++}`);
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '[model_providers.p\nbase_url = ');
  fs.writeFileSync(path.join(home, 'rules.json'), '{ not json');
  fs.writeFileSync(path.join(home, 'platform-models.json'), '[]');
  const rows = discoverAccounts({ root: home, rulesFile: path.join(home, 'rules.json') }, { env: { HOME: home } });
  // 损坏的 config.toml 当空：读不出 model_provider，按官方 openai 处理，不抛错。
  assert.deepEqual(view(rows), [['openai', 'codex', 'query', null]]);
  // root 与 rules 文件都不存在：当空，不抛错。
  const empty = path.join(base, `bare${seq++}`);
  fs.mkdirSync(empty, { recursive: true });
  assert.deepEqual(view(discoverAccounts({ root: path.join(empty, 'nope'), rulesFile: path.join(empty, 'nope.json') }, { env: { HOME: empty } })), []);
});

test('CODEX_HOME 覆盖默认 .codex 目录', () => {
  const home = path.join(base, `ch${seq++}`);
  const codexHome = path.join(base, `chx${seq++}`);
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model_provider = "openai"\n');
  fs.writeFileSync(path.join(home, 'rules.json'), JSON.stringify({ agents: {} }));
  const rows = discoverAccounts({ root: home, rulesFile: path.join(home, 'rules.json') }, { env: { HOME: home, CODEX_HOME: codexHome } });
  assert.deepEqual(view(rows), [['openai', 'codex', 'query', null]]);
});
