// 套餐余量端到端：真实控制台服务 + 本地 mock 服务商 + node 桩 CLI。
// 上游返回结构均为合成模拟约定，未用官方套餐账号实测；测试不访问任何官方地址或真实 CLI。
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { close, json, listen } from './helpers.mjs';

const RESET = '2026-12-25T13:40:00.000Z';
const HTTP = {
  kimi: { path: '/v1/usages', body: used => ({ code: 0, data: { usages: [{ period: '5h', used_percent: used, reset_at: RESET }, { period: 'weekly', used_percent: 30, reset_at: RESET }] } }), ids: ['5h', 'weekly'] },
  zhipu: { path: '/api/monitor/usage/quota/limit', body: used => ({ success: true, data: { limits: [{ type: 'TIME_LIMIT', current_percent_used: used, next_reset_time: RESET }, { type: 'WEEKLY_LIMIT', current_percent_used: 20, next_reset_time: RESET }] } }), ids: ['5h', 'weekly'] },
  minimax: { path: '/backend/account/token_plan/remains_percent', body: used => ({ base_resp: { status_code: 0, status_msg: '' }, remains_percent: 100 - used, reset_at: RESET }), ids: ['m-plan'] },
  xiaomi: { path: '/v1/platform/token_plan', body: used => ({ code: 0, data: { used_percent: used, reset_at: RESET } }), ids: ['personal'] },
  stepfun: { path: '/v1/usage', body: used => ({ usage: { periods: [{ id: '5h', used_percent: used, reset_at: RESET }] } }), ids: ['5h'] },
  opencode: { path: '/v1/usage', body: used => ({ used_percent: used, reset_at: RESET }), ids: ['go'] },
  ollama: { path: '/api/balance', body: used => ({ balance: { used_percent: used, reset_at: null } }), ids: ['cloud'] },
};
const OPENAI_RPC = `
import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  const reply = result => console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  if (msg.method === 'initialize') reply({});
  if (msg.method === 'account/rateLimits/read') reply({ rateLimits: { primary: { used_percent: 65, window: '5h', reset_at: '${RESET}' }, secondary: { used_percent: 30, window: 'weekly', reset_at: '${RESET}' } } });
});`;
const CLI = {
  openai: { script: OPENAI_RPC, args: '', ids: ['5h', 'weekly'], remaining: [35, 70] },
  google: { script: `console.log(JSON.stringify({ quotas: [{ period: 'weekly', used_percent: 40, reset_at: '${RESET}' }] }));`, args: '', ids: ['weekly'], remaining: [60] },
  aliyun: { script: `console.log(JSON.stringify({ plan: process.argv[2], used_percent: 55, reset_at: '${RESET}' }));`, args: ' {plan}', ids: ['coding-plan', 'token-plan'], remaining: [45, 45] },
  volcengine: { script: `console.log(JSON.stringify({ plans: [{ id: 'coding-plan', used_percent: 30, reset_at: '${RESET}' }, { id: 'agent-plan', used_percent: 45, reset_at: '${RESET}' }] }));`, args: '', ids: ['coding-plan', 'agent-plan'], remaining: [70, 55] },
};
const agent = (use, ...command) => ({ name: use, worker: 'w', use, access: 'edit', ...(command.length ? { command } : {}) });
const CLI_AGENTS = { codex: agent('codex'), antigravity: agent('acp', '/x/agy', 'acp'), 'aliyun-bl': agent('acp', 'bl', 'acp'), 'volcengine-ark': agent('acp', 'arkcli', 'acp') };

// 一次启动一套隔离环境；process.env 在用例结束后整体还原。
async function boot(t, { agents = {}, billing = {}, env = {} } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'plan-quota-'));
  const write = (file, value) => { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value)); };
  const setBilling = value => write('platform-models.json', { billingByPlatform: value });
  write('rules.json', { sources: { local: { name: '本机' } }, agents, rules: [] });
  setBilling(billing);
  const upstream = { hits: [], status: {}, used: {}, delay: 0 };
  const mock = http.createServer((req, res) => {
    const [, id, ...rest] = req.url.split('/');
    upstream.hits.push({ id, path: `/${rest.join('/')}`, authorization: req.headers.authorization });
    const status = upstream.status[id] || 200;
    setTimeout(() => json(res, status === 200 ? HTTP[id].body(upstream.used[id] ?? 65) : { error: req.headers.authorization }, status), upstream.delay);
  });
  const mockUrl = await listen(mock);
  const stub = (id, script) => { write(`${id}.mjs`, script); return `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(root, `${id}.mjs`))}`; };
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^AUTOLOOP_QUOTA_|_API_KEY$/.test(key)) delete process.env[key];
  Object.assign(process.env, { HOME: root, CODEX_HOME: path.join(root, '.codex') });
  for (const id of Object.keys(HTTP)) process.env[`AUTOLOOP_QUOTA_${id.toUpperCase()}_URL`] = `${mockUrl}/${id}`;
  for (const [id, item] of Object.entries(CLI)) process.env[`AUTOLOOP_QUOTA_${id.toUpperCase()}_CMD`] = stub(id, item.script) + item.args;
  Object.assign(process.env, env);
  const deviceAuth = createDeviceStore();
  const { deviceToken } = deviceAuth.bindDevice({ token: deviceAuth.createBinding('admin', { origin: 'http://127.0.0.1' }).token, name: 'phone', platform: 'android' });
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'test-owner', host: '127.0.0.1', port: 0, root, rulesFile: path.join(root, 'rules.json'), projectRoots: [root], deviceAuth, sessionPlugins: false });
  const url = await listen(server);
  t.after(async () => {
    server.closeAllConnections(); mock.closeAllConnections();
    await close(server); await close(mock);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  const get = async (query = '', headers = { 'x-console-request': '1' }, route = '/api/plan-quota') => {
    const response = await fetch(`${url}${route}${query}`, { headers });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  };
  const codexTo = (baseUrl, envKey = 'TOOL_KEY') => write('.codex/config.toml', `model_provider = "custom" # 中转\n[model_providers.custom]\nbase_url = "${baseUrl}"\nenv_key = "${envKey}"\n`);
  const claudeTo = (baseUrl, token) => write('.claude/settings.json', { env: { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: token } });
  return { get, upstream, mockUrl, write, stub, setBilling, codexTo, claudeTo, deviceToken };
}
const ids = result => result.body.accounts.map(account => account.providerId);

for (const [id, item] of Object.entries(HTTP)) {
  test(`${id}：识别、解析、认证失败与密钥去向（模拟数据，未实测）`, async t => {
    const key = `sk-${id}-secret`;
    const ctx = await boot(t, { env: { [`${id.toUpperCase()}_API_KEY`]: key } });
    const ok = await ctx.get();
    assert.equal(ok.status, 200);
    assert.deepEqual(ids(ok), [id]);
    const [account] = ok.body.accounts;
    assert.equal(account.status, 'ok');
    assert.deepEqual([account.tools, account.sharedAccount, account.mergedTools], [[], false, []]);
    assert.deepEqual(account.periods.map(p => p.id), item.ids);
    assert.deepEqual([account.periods[0].remaining, account.periods[0].used], [35, 65]);
    assert.equal(account.periods[0].resetAt, id === 'ollama' ? null : RESET);
    assert.deepEqual(ctx.upstream.hits, [{ id, path: item.path, authorization: `Bearer ${key}` }]);
    ctx.setBilling({ [id]: 'pay-as-you-go' });
    assert.deepEqual(ids(await ctx.get()), []);
    ctx.setBilling({});
    ctx.upstream.status[id] = 401;
    const denied = await ctx.get('?refresh=1');
    assert.equal(denied.body.accounts[0].status, 'error');
    assert.deepEqual(denied.body.accounts[0].periods, []);
    assert.equal(denied.body.accounts[0].error.code, 'auth_failed');
    assert.ok(!denied.text.includes(key), '上游回显的密钥不得出现在响应里');
  });
}

for (const [index, [id, item]] of Object.entries(CLI).entries()) {
  test(`${id}：官方命令行解析、未登录、未安装（模拟数据，未实测）`, async t => {
    const [toolId, tool] = Object.entries(CLI_AGENTS)[index];
    const ctx = await boot(t, { agents: { [toolId]: tool } });
    const ok = await ctx.get();
    assert.deepEqual(ids(ok), [id]);
    assert.deepEqual(ok.body.accounts[0].tools, [toolId]);
    assert.deepEqual(ok.body.accounts[0].periods.map(p => [p.id, p.remaining]), item.ids.map((period, i) => [period, item.remaining[i]]));
    ctx.setBilling({ [toolId]: 'pay-as-you-go' });
    assert.deepEqual(ids(await ctx.get()), []);
    ctx.setBilling({ [toolId]: 'subscription' });
    ctx.stub(id, "console.error('Not logged in sk-leak'); process.exit(2);");
    const login = await ctx.get();
    assert.equal(login.body.accounts[0].status, 'needs-login');
    assert.deepEqual(login.body.accounts[0].periods, [], '改回套餐后不残留旧数值');
    assert.ok(!login.text.includes('sk-leak'));
    process.env[`AUTOLOOP_QUOTA_${id.toUpperCase()}_CMD`] = '/nonexistent/cli usage';
    assert.equal((await ctx.get('?refresh=1')).body.accounts[0].status, 'needs-install');
  });
}

test('例子：Codex 接 Kimi 查 Kimi；换回 ChatGPT 后显示官方余量且不残留旧数值', async t => {
  const ctx = await boot(t, { agents: { codex: agent('codex') }, env: { TOOL_KEY: 'sk-tool' } });
  ctx.codexTo('https://api.kimi.com/coding/v1');
  const kimi = await ctx.get();
  assert.deepEqual(ids(kimi), ['kimi']);
  assert.deepEqual([kimi.body.accounts[0].providerName, kimi.body.accounts[0].serviceHost], ['Kimi 套餐', 'api.kimi.com']);
  ctx.write('.codex/config.toml', 'model_provider = "openai"\n');
  const openai = await ctx.get();
  assert.deepEqual(ids(openai), ['openai']);
  assert.deepEqual(openai.body.accounts[0].periods.map(p => p.remaining), [35, 70]);
});

test('例子：Codex 与 Claude Code 共用同一 Kimi 套餐只查一次、合并一行，换模型不拆行', async t => {
  const ctx = await boot(t, { agents: { codex: agent('codex'), claude: agent('claude') }, env: { TOOL_KEY: 'sk-tool', KIMI_API_KEY: 'sk-tool' } });
  ctx.codexTo(`${ctx.mockUrl}/kimi/v1`);
  ctx.claudeTo(`${ctx.mockUrl}/kimi`, 'sk-tool');
  const { body } = await ctx.get();
  assert.equal(body.accounts.length, 1);
  assert.deepEqual([body.accounts[0].tools, body.accounts[0].sharedAccount, body.accounts[0].mergedTools], [['codex', 'claude'], true, ['codex', 'claude']]);
  assert.equal(ctx.upstream.hits.length, 1);
});

test('例子：中转站按量计费不显示；设为套餐但不认识显示暂不支持和域名；尚未设置且不认识不显示', async t => {
  const ctx = await boot(t, { agents: { codex: agent('codex') }, billing: { codex: 'pay-as-you-go' }, env: { TOOL_KEY: 'sk-tool' } });
  ctx.codexTo('https://API.Example.com:8443/v1');
  assert.deepEqual(ids(await ctx.get()), []);
  ctx.setBilling({ codex: 'unknown' });
  assert.deepEqual(ids(await ctx.get()), []);
  ctx.setBilling({ codex: 'subscription' });
  const [account] = (await ctx.get()).body.accounts;
  assert.deepEqual([account.providerId, account.providerName, account.status, account.serviceHost, account.periods], [null, null, 'unsupported', 'api.example.com', []]);
  assert.equal(ctx.upstream.hits.length, 0, '不认识的服务不发任何请求');
});

test('例子：WorkBuddy 套餐没有查询命令，提供官网入口；找不到密钥单独标明', async t => {
  const ctx = await boot(t, { agents: { workbuddy: agent('acp', 'codebuddy', '--acp') }, billing: { workbuddy: 'subscription' } });
  ctx.codexTo('https://api.kimi.com/coding/v1', 'MISSING_KEY');
  const { body } = await ctx.get();
  const workbuddy = body.accounts.find(account => account.providerId === 'workbuddy');
  assert.deepEqual([workbuddy.status, workbuddy.officialUrl], ['unsupported', 'https://www.codebuddy.ai']);
  assert.equal(body.accounts.find(account => account.providerId === 'kimi').status, 'no-credential');
});

test('失败隔离与保留上次成功；并发 refresh=1 只查一次；响应与日志不含密钥', async t => {
  const ctx = await boot(t, { env: { KIMI_API_KEY: 'sk-kimi-secret', ZHIPU_API_KEY: 'sk-zhipu-secret' } });
  const logs = [];
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, (...args) => { logs.push(args.join(' ')); });
  const first = await ctx.get();
  ctx.upstream.status.kimi = 500; ctx.upstream.used.zhipu = 10; ctx.upstream.delay = 40;
  const before = ctx.upstream.hits.length;
  const results = await Promise.all(Array.from({ length: 4 }, () => ctx.get('?refresh=1')));
  assert.equal(ctx.upstream.hits.length - before, 2, '两家各一次');
  const [kimi, zhipu] = results[0].body.accounts;
  assert.deepEqual([kimi.status, kimi.stale, kimi.periods[0].remaining, kimi.lastSuccessAt], ['ok', true, 35, first.body.accounts[0].lastSuccessAt]);
  assert.equal(kimi.error.code, 'http_error');
  assert.deepEqual([zhipu.stale, zhipu.error, zhipu.periods[0].remaining], [false, null, 90]);
  assert.ok(!/sk-(kimi|zhipu)-secret/.test(results.map(r => r.text).join('') + logs.join('\n')));
});

test('未配对 401 且无数据；设备令牌与手机中继可用并透传 refresh=1', async t => {
  const ctx = await boot(t, { env: { KIMI_API_KEY: 'sk-kimi-secret' } });
  const denied = [{}, { 'x-device-token': 'bad' }, { 'x-device-token': 'bad', 'x-console-request': '1' }, { 'x-console-request': '1', origin: 'https://evil.example' }, { 'x-console-request': '1', 'sec-fetch-site': 'cross-site' }];
  for (const headers of denied) {
    const result = await ctx.get('', headers);
    assert.equal(result.status, 401, JSON.stringify(headers));
    assert.deepEqual(Object.keys(result.body), ['error']);
    assert.equal(result.body.error.code, 'unauthorized');
  }
  assert.equal((await ctx.get('', {}, '/api/mobile/api/plan-quota')).status, 401);
  assert.equal(ctx.upstream.hits.length, 0, '未授权请求不得触发查询');
  const headers = { 'x-device-token': ctx.deviceToken };
  assert.deepEqual(ids(await ctx.get('', headers)), ['kimi']);
  const relay = '/api/mobile/api/plan-quota';
  assert.deepEqual(ids(await ctx.get('', headers, relay)), ['kimi']);
  assert.equal(ctx.upstream.hits.length, 1, '60 秒内走缓存');
  assert.equal((await ctx.get('?refresh=1', headers, relay)).status, 200);
  assert.equal(ctx.upstream.hits.length, 2);
});
