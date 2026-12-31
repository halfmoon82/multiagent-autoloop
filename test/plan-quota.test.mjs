// 套餐余量服务端：发现、合并、7 家 HTTP 与 4 家命令行的识别/解析/认证失败、缓存单飞、失败保留、凭据边界与接口鉴权。
// ⚠️ 全部是合成的模拟数据（本地 mock HTTP + 命令行桩），没有用任何官方套餐账号核对过真实返回。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createPlanQuotaService, identifyService, normalizePeriod, normalizeResetAt, parseCodexToml, splitCommand } from '../src/plan-quota.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const RESET = '2026-12-25T13:40:00.000Z';
const NO_SESSIONS = { async list() { return []; }, async listArchived() { return []; }, async restoreFromHub() {}, dispose() {} };

// 7 家 HTTP 合成响应（未实测）：[查询路径, 响应, 期望周期 [id, 已用, 剩余]]。
const HTTP = {
  kimi: ['/v1/usages', { code: 0, data: { usages: [{ period: '5h', used_percent: 65, reset_at: RESET }, { period: 'weekly', used_percent: 30, reset_at: RESET }] } }, [['5h', 65, 35], ['weekly', 30, 70]]],
  zhipu: ['/api/monitor/usage/quota/limit', { success: true, data: { limits: [{ type: 'TIME_LIMIT', current_percent_used: 65, next_reset_time: RESET }, { type: 'WEEKLY_LIMIT', current_percent_used: 20, next_reset_time: RESET }] } }, [['5h', 65, 35], ['weekly', 20, 80]]],
  minimax: ['/backend/account/token_plan/remains_percent', { base_resp: { status_code: 0, status_msg: '' }, remains_percent: 40, reset_at: RESET }, [['m-plan', 60, 40]]],
  xiaomi: ['/v1/platform/token_plan', { code: 0, data: { used_percent: 65, reset_at: RESET } }, [['personal', 65, 35]]],
  stepfun: ['/v1/usage', { usage: { periods: [{ id: '5h', used_percent: 10, reset_at: RESET }] } }, [['5h', 10, 90]]],
  opencode: ['/v1/usage', { used_percent: 25, reset_at: RESET }, [['go', 25, 75]]],
  ollama: ['/api/balance', { balance: { used_percent: 50, reset_at: null } }, [['cloud', 50, 50]]],
};
// 4 家命令行合成输出（未实测）。
const CLI = {
  openai: [{ rateLimits: { primary: { used_percent: 65, window: '5h', reset_at: RESET }, secondary: { used_percent: 30, window: 'weekly', reset_at: RESET } } }, [['5h', 65, 35], ['weekly', 30, 70]]],
  google: [{ quotas: [{ period: 'weekly', used_percent: 40, reset_at: RESET }] }, [['weekly', 40, 60]]],
  aliyun: [{ used_percent: 55, reset_at: RESET }, [['coding-plan', 55, 45], ['token-plan', 55, 45]]],
  volcengine: [{ plans: [{ id: 'coding-plan', used_percent: 30, reset_at: RESET }, { id: 'agent-plan', used_percent: 45, reset_at: RESET }] }, [['coding-plan', 30, 70], ['agent-plan', 45, 55]]],
};
const CLI_AGENT = { google: ['antigravity', 'agy'], aliyun: ['aliyun-bl', 'bl'], volcengine: ['volcengine-ark', 'arkcli'] };

async function mockUpstream(t) {
  const requests = []; const replies = {};
  const server = http.createServer((req, res) => {
    const [, provider] = req.url.split('/');
    requests.push({ provider, path: req.url.slice(provider.length + 1), auth: req.headers.authorization });
    const reply = replies[provider] || {};
    if (reply.hang) return;
    setTimeout(() => {
      res.writeHead(reply.status || 200, { 'content-type': 'application/json', connection: 'close', ...reply.headers });
      res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? HTTP[provider]?.[1] ?? {}));
    }, reply.delay || 0);
  });
  const url = await listen(server);
  t.after(async () => { server.closeAllConnections(); await close(server); });
  return { url, requests, replies, count: provider => requests.filter(item => item.provider === provider).length };
}

// 每个用例一套隔离的 HOME / 运行目录 / 环境：所有服务商地址与命令都指向本地，绝不落到官方默认值。
async function fixture(t, { agents = {}, billing, env = {} } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'plan-quota-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = await mockUpstream(t);
  const f = {
    root, upstream, rulesFile: path.join(root, 'rules.json'), clock: Date.parse('2026-12-25T11:20:00.000Z'),
    env: {
      HOME: root, PATH: process.env.PATH, TMPDIR: root,
      ...Object.fromEntries(Object.keys(HTTP).map(id => [`AUTOLOOP_QUOTA_${id.toUpperCase()}_URL`, `${upstream.url}/${id}`])),
      ...Object.fromEntries(Object.keys(CLI).map(id => [`AUTOLOOP_QUOTA_${id.toUpperCase()}_CMD`, path.join(root, 'not-installed')])),
      ...env,
    },
    agents: value => writeFileSync(f.rulesFile, JSON.stringify({ agents: value, rules: [] })),
    billing: value => writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ billingByPlatform: value })),
    codex(base, envKey = 'TEST_CODEX_KEY') {
      mkdirSync(path.join(root, '.codex'), { recursive: true });
      writeFileSync(path.join(root, '.codex', 'config.toml'), base ? `model = "any-model"\nmodel_provider = "custom"\n\n[model_providers.custom]\nname = "x" # 注释\nbase_url = "${base}"\nenv_key = "${envKey}"\n` : 'model_provider = "openai"\n');
    },
    claude(base, token) {
      mkdirSync(path.join(root, '.claude'), { recursive: true });
      writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: token } }));
    },
    // 命令行桩：计数后按 behavior 输出；behavior 可随时改写。
    cli(id, behavior = {}) {
      const file = path.join(root, `stub-${id}.mjs`); const config = path.join(root, `stub-${id}.json`);
      writeFileSync(config, JSON.stringify({ log: path.join(root, `stub-${id}.log`), output: CLI[id][0], rpc: id === 'openai', perPlan: id === 'aliyun', ...behavior }));
      writeFileSync(file, `import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const c = JSON.parse(readFileSync(${JSON.stringify(config)}, 'utf8'));
appendFileSync(c.log, JSON.stringify({ args: process.argv.slice(2), leaked: Object.keys(process.env).filter(k => k.endsWith('_API_KEY')) }) + '\\n');
const plan = process.argv.find(a => a.endsWith('-plan'));
if (c.hang) setInterval(() => {}, 1000);
else if (c.stderr || c.exit || (c.failPlan && c.failPlan === plan)) { process.stderr.write(c.stderr || ''); process.exitCode = c.exit ?? 1; }
else if (c.rpc) createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  appendFileSync(c.log, JSON.stringify({ rpc: m.method }) + '\\n');
  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\n');
  if (m.method === 'account/rateLimits/read') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...(c.rpcError ? { error: { code: -1, message: c.rpcError } } : { result: c.output }) }) + '\\n');
});
else process.stdout.write(JSON.stringify(c.perPlan ? { plan, ...c.output } : c.output));
`);
      f.env[`AUTOLOOP_QUOTA_${id.toUpperCase()}_CMD`] = `"${process.execPath}" "${file}"${id === 'aliyun' ? ' usage {plan} --output json' : ''}`;
    },
    calls: id => { const file = path.join(root, `stub-${id}.log`); return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []; },
    service: options => createPlanQuotaService({ root, rulesFile: f.rulesFile, env: f.env, now: () => f.clock, ...options }),
  };
  f.agents(agents);
  if (billing) f.billing(billing);
  return f;
}
const shape = account => account.periods.map(period => [period.id, period.used, period.remaining]);
const only = snapshot => { assert.equal(snapshot.accounts.length, 1, JSON.stringify(snapshot.accounts)); return snapshot.accounts[0]; };

for (const [id, [query, , expected]] of Object.entries(HTTP)) {
  test(`${id}：按地址识别、按约定解析，认证失败按查询失败处理（模拟数据未核实）`, async t => {
    const f = await fixture(t, { billing: { codex: 'subscription' }, env: { TEST_CODEX_KEY: `secret-${id}-key` } });
    f.codex(`${f.upstream.url}/${id}/v1`);
    const service = f.service();
    const account = only(await service.snapshot());
    assert.deepEqual([account.providerId, account.status, account.tools, account.stale, account.error], [id, 'ok', ['codex'], false, null]);
    assert.ok(account.providerName);
    assert.deepEqual(shape(account), expected);
    assert.equal(account.periods[0].resetAt, id === 'ollama' ? null : RESET);
    assert.deepEqual(f.upstream.requests, [{ provider: id, path: query, auth: `Bearer secret-${id}-key` }], '密钥只发给这一家');

    for (const status of [401, 403, 500]) {
      f.upstream.replies[id] = { status, body: { error: `bad secret-${id}-key` } };
      const failed = only(await f.service().snapshot());
      assert.equal(failed.status, 'error');
      assert.deepEqual(failed.periods, []);
      assert.ok(failed.error.code && failed.error.message);
      assert.equal(JSON.stringify(failed).includes(`secret-${id}-key`), false, '上游回显的密钥不得进入结果');
    }
  });
}

for (const [id, [, expected]] of Object.entries(CLI)) {
  test(`${id}：命令行识别、解析、未安装、未登录、失败（模拟数据未核实）`, async t => {
    const tool = CLI_AGENT[id]?.[0] || 'codex';
    const f = await fixture(t, {
      billing: { [tool]: 'subscription' }, env: { KIMI_API_KEY: '' },
      agents: id === 'openai' ? { codex: { use: 'codex', worker: 'w' } } : { [tool]: { use: 'acp', worker: 'w', command: [CLI_AGENT[id][1], 'acp'] } },
    });
    if (id === 'openai') f.codex(null);
    const missing = only(await f.service().snapshot());
    assert.deepEqual([missing.providerId, missing.status, missing.periods], [id, 'needs-install', []]);

    f.cli(id);
    const ok = only(await f.service().snapshot());
    assert.deepEqual([ok.status, ok.tools], ['ok', [tool]]);
    assert.deepEqual(shape(ok), expected);
    if (id === 'aliyun') assert.deepEqual(f.calls(id).map(call => call.args[1]).sort(), ['coding-plan', 'token-plan']);
    if (id === 'openai') assert.deepEqual(f.calls(id).filter(call => call.rpc).map(call => call.rpc), ['initialize', 'initialized', 'account/rateLimits/read'], '只读额度，不发模型请求');

    f.cli(id, { exit: 2 });
    assert.equal(only(await f.service().snapshot()).status, 'needs-login');
    f.cli(id, { exit: 1, stderr: 'Error: not logged in, token sk-abcdefghijklmnop' });
    const login = only(await f.service().snapshot());
    assert.equal(login.status, 'needs-login');
    assert.equal(JSON.stringify(login).includes('sk-abc'), false);
    f.cli(id, { exit: 3, stderr: 'boom' });
    assert.equal(only(await f.service().snapshot()).status, 'error');
  });
}

test('codex app-server 报「需要登录」与官方驼峰字段都能识别', async t => {
  const f = await fixture(t, { billing: { codex: 'subscription' } });
  f.codex(null);
  f.cli('openai', { rpcError: 'codex account authentication required to read rate limits' });
  assert.equal(only(await f.service().snapshot()).status, 'needs-login');
  f.cli('openai', { output: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: Date.parse(RESET) / 1000 }, secondary: null } } });
  const account = only(await f.service().snapshot());
  assert.deepEqual([shape(account), account.periods[0].resetAt], [[['5h', 12, 88]], RESET]);
});

test('例子：Codex 用 ChatGPT 登录显示官方余量；接 Kimi 显示 Kimi 余量；换回后不残留旧数值', async t => {
  const f = await fixture(t, { billing: { codex: 'subscription' }, env: { TEST_CODEX_KEY: 'kimi-key-1' } });
  f.cli('openai', { output: { rateLimits: { primary: { used_percent: 1, window: '5h', reset_at: RESET } } } });
  const service = f.service();
  f.codex(`${f.upstream.url}/kimi`);
  const kimi = only(await service.snapshot());
  assert.deepEqual([kimi.providerId, kimi.providerName, kimi.tools], ['kimi', 'Kimi 套餐', ['codex']]);
  f.codex(null);
  const official = only(await service.snapshot());
  assert.deepEqual([official.providerId, shape(official)], ['openai', [['5h', 1, 99]]]);
  // 换回 Kimi 时重新查询，不带回切换前的缓存。
  f.upstream.replies.kimi = { body: { code: 0, data: { usages: [{ period: '5h', used_percent: 80, reset_at: RESET }] } } };
  f.codex(`${f.upstream.url}/kimi`);
  assert.deepEqual(shape(only(await service.snapshot())), [['5h', 80, 20]]);
});

test('例子：Codex 与 Claude Code 同一个 Kimi 套餐只查一次、合并一行；换模型不拆行；密钥不同则分开', async t => {
  const f = await fixture(t, { billing: { codex: 'subscription', claude: 'subscription' }, env: { TEST_CODEX_KEY: 'same-key', KIMI_API_KEY: 'same-key' } });
  f.codex(`${f.upstream.url}/kimi/v1`); f.claude(`${f.upstream.url}/kimi/`, 'same-key');
  const service = f.service();
  const account = only(await service.snapshot());
  assert.deepEqual([account.tools, account.sharedAccount, account.mergedTools], [['codex', 'claude'], true, ['codex', 'claude']]);
  assert.equal(f.upstream.count('kimi'), 1);
  const config = path.join(f.root, '.codex', 'config.toml');
  writeFileSync(config, readFileSync(config, 'utf8').replace('any-model', 'other-model'));
  only(await service.snapshot());
  assert.equal(f.upstream.count('kimi'), 1, '换模型不影响余量行');
  f.claude(`${f.upstream.url}/kimi/`, 'other-key');
  assert.deepEqual((await service.snapshot()).accounts.map(item => [item.tools, item.sharedAccount, item.mergedTools]), [[['codex'], false, []], [['claude'], false, []]]);
});

test('例子：中转站按量计费不显示；设为套餐但不认识显示暂不支持与域名；尚未设置不留空壳行', async t => {
  const f = await fixture(t, { billing: { codex: 'pay-as-you-go' }, env: { TEST_CODEX_KEY: 'relay-key', KIMI_API_KEY: 'relay-key' } });
  f.codex('https://Relay.Example.com:8443/v1');
  const service = f.service();
  assert.deepEqual((await service.snapshot()).accounts, []);
  f.billing({ codex: 'subscription' });
  const account = only(await service.snapshot());
  assert.deepEqual([account.providerId, account.providerName, account.status, account.serviceHost, account.periods, account.officialUrl], [null, null, 'unsupported', 'relay.example.com', [], null]);
  for (const billing of [{}, { codex: 'unknown' }]) { f.billing(billing); assert.deepEqual((await service.snapshot()).accounts, []); }
  assert.equal(f.upstream.requests.length, 0, '中转站的密钥不能因为同名环境变量被发给 Kimi');
});

test('例子：WorkBuddy 套餐给官网入口；第三、四类统一暂不支持', async t => {
  const f = await fixture(t, {
    billing: { workbuddy: 'subscription', gemini: 'subscription' },
    agents: { workbuddy: { use: 'acp', worker: 'w', command: ['/bin/wb.sh', '--acp'] }, gemini: { use: 'gemini', worker: 'w' }, scan: { use: 'command', command: ['/bin/scan'] } },
  });
  const { accounts } = await f.service().snapshot();
  assert.deepEqual(accounts.map(item => [item.providerId, item.status, item.tools, item.officialUrl]), [
    ['workbuddy', 'unsupported', ['workbuddy'], 'https://www.codebuddy.ai'], ['gemini-cli', 'unsupported', ['gemini'], null],
  ]);
  f.billing({});
  assert.deepEqual((await f.service().snapshot()).accounts, [], '没有查询命令的工具不能凭名字认定是套餐');

  const urls = {
    'https://api.anthropic.com': ['claude-plan', null], 'https://api.x.ai/v1': ['xai-grok-build', null], 'https://api.lkeap.cloud.tencent.com/plan/v3': ['tencent-token-plan', null],
    'https://qianfan.baidubce.com/v2/coding': ['baidu-qianfan', 'https://cloud.baidu.com/product/qianfan.html'], 'https://api.githubcopilot.com': ['github-copilot', 'https://github.com/features/copilot'], 'https://api.mistral.ai/v1': ['mistral', null],
  };
  f.billing({ codex: 'subscription' }); f.agents({});
  for (const [url, [providerId, officialUrl]] of Object.entries(urls)) {
    f.codex(url);
    const account = only(await f.service().snapshot());
    assert.deepEqual([account.providerId, account.status, account.officialUrl, account.serviceHost], [providerId, 'unsupported', officialUrl, new URL(url).hostname]);
  }
});

test('尚未设置：官方登录与已知套餐地址显示；API key 登录与没有任何 Codex 配置不显示', async t => {
  const f = await fixture(t, { agents: { codex: { use: 'codex', worker: 'w' } }, env: { TEST_CODEX_KEY: 'k-unknown' } });
  f.cli('openai');
  assert.deepEqual((await f.service().snapshot()).accounts, []);
  f.codex(null);
  writeFileSync(path.join(f.root, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-platform' }));
  assert.deepEqual((await f.service().snapshot()).accounts, []);
  writeFileSync(path.join(f.root, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: null, tokens: { account_id: 'a1' } }));
  assert.equal(only(await f.service().snapshot()).providerId, 'openai');
  f.codex(`${f.upstream.url}/kimi`);
  assert.equal(only(await f.service().snapshot()).providerId, 'kimi');
  // Claude 官方登录能认出是套餐，但首版不支持查询。
  rmSync(path.join(f.root, '.codex'), { recursive: true });
  mkdirSync(path.join(f.root, '.claude')); writeFileSync(path.join(f.root, '.claude', '.credentials.json'), '{}');
  assert.deepEqual((await f.service().snapshot()).accounts.map(item => [item.providerId, item.status]), [['claude-plan', 'unsupported']]);
});

test('ChatGPT 换账号后不沿用上一个账号的数值', async t => {
  const f = await fixture(t, { billing: { codex: 'subscription' } });
  f.codex(null); f.cli('openai');
  const login = id => writeFileSync(path.join(f.root, '.codex', 'auth.json'), JSON.stringify({ tokens: { account_id: id } }));
  const service = f.service();
  login('a'); assert.equal(only(await service.snapshot()).status, 'ok');
  login('b'); f.cli('openai', { exit: 2 });
  const next = only(await service.snapshot());
  assert.deepEqual([next.status, next.periods, next.lastSuccessAt], ['needs-login', [], null]);
});

test('只由环境变量发现的账号 tools 固定为空；计费方式按量时不显示；找不到密钥如实标明', async t => {
  const f = await fixture(t, { env: { MINIMAX_API_KEY: 'mm-key' } });
  const account = only(await f.service().snapshot());
  assert.deepEqual([account.providerId, account.tools, account.sharedAccount, account.mergedTools, account.serviceHost], ['minimax', [], false, [], '127.0.0.1']);
  f.billing({ minimax: 'pay-as-you-go', codex: 'subscription' });
  f.codex(`${f.upstream.url}/zhipu`);
  const missing = only(await f.service().snapshot());
  assert.deepEqual([missing.providerId, missing.status, missing.periods, missing.stale], ['zhipu', 'no-credential', [], false]);
  assert.equal(f.upstream.count('zhipu'), 0);
});

test('缓存 60 秒；并发 refresh=1 只发一次上游；到期后重新查询', async t => {
  const f = await fixture(t, { env: { KIMI_API_KEY: 'k1' } });
  const service = f.service();
  await Promise.all(Array.from({ length: 6 }, () => service.snapshot()));
  await service.snapshot();
  assert.equal(f.upstream.count('kimi'), 1);
  await Promise.all(Array.from({ length: 8 }, () => service.snapshot({ refresh: true })));
  assert.equal(f.upstream.count('kimi'), 2);
  f.clock += 59_000; await service.snapshot(); assert.equal(f.upstream.count('kimi'), 2);
  f.clock += 1_000; await service.snapshot(); assert.equal(f.upstream.count('kimi'), 3);
});

test('失败隔离：保留上次成功数值并标 stale，其他服务商不受影响；从未成功过不显示 0', async t => {
  const f = await fixture(t, { env: { KIMI_API_KEY: 'k1', ZHIPU_API_KEY: 'k2', STEPFUN_API_KEY: 'k3', XIAOMI_API_KEY: 'k4' } });
  f.upstream.replies.xiaomi = { body: { code: 0, data: { used_percent: null } } };
  f.upstream.replies.stepfun = { hang: true };
  const service = f.service({ httpTimeoutMs: 200 });
  const first = Object.fromEntries((await service.snapshot()).accounts.map(item => [item.providerId, item]));
  assert.deepEqual([first.stepfun.status, first.stepfun.error.code, first.stepfun.periods], ['error', 'timeout', []]);
  assert.deepEqual([first.xiaomi.status, first.xiaomi.error.code, first.xiaomi.periods], ['error', 'invalid_response', []], '缺百分比不能当成 0');
  const successAt = new Date(f.clock).toISOString();
  f.clock += 5_000;
  f.upstream.replies.kimi = { status: 502 };
  const second = Object.fromEntries((await service.snapshot({ refresh: true })).accounts.map(item => [item.providerId, item]));
  assert.deepEqual([second.kimi.status, second.kimi.stale, second.kimi.lastSuccessAt, second.kimi.error.code], ['ok', true, successAt, 'upstream_error']);
  assert.deepEqual(shape(second.kimi), HTTP.kimi[2]);
  assert.deepEqual([second.zhipu.stale, second.zhipu.lastSuccessAt], [false, new Date(f.clock).toISOString()]);
  delete f.upstream.replies.kimi;
  assert.equal((await service.snapshot({ refresh: true })).accounts.find(item => item.providerId === 'kimi').stale, false);
});

test('百炼：只订一个套餐照常显示；之前查到的另一个这次失败则保留并标旧', async t => {
  const f = await fixture(t, { billing: { 'aliyun-bl': 'subscription' }, agents: { 'aliyun-bl': { use: 'acp', worker: 'w', command: ['bl'] } } });
  f.cli('aliyun', { failPlan: 'token-plan' });
  const partial = only(await f.service().snapshot());
  assert.deepEqual([shape(partial), partial.stale, partial.error], [[['coding-plan', 55, 45]], false, null]);
  f.cli('aliyun');
  const service = f.service(); await service.snapshot();
  f.cli('aliyun', { failPlan: 'token-plan' });
  const kept = only(await service.snapshot({ refresh: true }));
  assert.deepEqual([kept.periods.map(period => period.id), kept.stale, Boolean(kept.error)], [['coding-plan', 'token-plan'], true, true]);
});

test('改为按量后消失，改回套餐重新查询、不残留旧数值', async t => {
  const f = await fixture(t, { billing: { codex: 'subscription' }, env: { KIMI_API_KEY: 'k1' } });
  f.codex(`${f.upstream.url}/kimi`, 'KIMI_API_KEY');
  const service = f.service();
  assert.equal(only(await service.snapshot()).periods[0].remaining, 35);
  f.billing({ codex: 'pay-as-you-go' });
  assert.deepEqual((await service.snapshot()).accounts, [], '同一把密钥也在环境变量里时不能换个来源又冒出来');
  f.billing({ codex: 'subscription' });
  f.upstream.replies.kimi = { status: 500 };
  const back = only(await service.snapshot());
  assert.deepEqual([back.status, back.periods, back.lastSuccessAt], ['error', [], null]);
});

test('计费方式按「平台与模型」页的平台 id 读取：Codex 登记为 codex-full 时同样生效，分档执行者不另起一行', async t => {
  const agents = { 'codex-full': { use: 'codex', worker: 'w', access: 'full' }, 'codex-full-tier-light': { use: 'codex', worker: 'w' }, antigravity: { use: 'acp', worker: 'w', command: ['agy', 'acp'] }, 'antigravity-tier-heavy': { use: 'acp', worker: 'w', command: ['agy', 'acp', '--model', 'x'] } };
  const f = await fixture(t, { agents, billing: { 'codex-full': 'pay-as-you-go', antigravity: 'pay-as-you-go' }, env: { TEST_CODEX_KEY: 'k' } });
  f.codex(`${f.upstream.url}/kimi`); f.cli('google');
  assert.deepEqual((await f.service().snapshot()).accounts, []);
  f.billing({ 'codex-full': 'subscription', antigravity: 'subscription' });
  assert.deepEqual((await f.service().snapshot()).accounts.map(item => [item.providerId, item.tools]), [['kimi', ['codex']], ['google', ['antigravity']]]);
});

test('命令行超时会结束子进程，且不把第一类服务商的密钥交给它', async t => {
  const f = await fixture(t, { billing: { antigravity: 'subscription', kimi: 'pay-as-you-go' }, env: { KIMI_API_KEY: 'k1' }, agents: { antigravity: { use: 'acp', worker: 'w', command: ['agy', 'acp'] } } });
  f.cli('google', { hang: true });
  const account = only(await f.service({ cliTimeoutMs: 700 }).snapshot());
  assert.deepEqual([account.status, account.error.code], ['error', 'timeout']);
  assert.deepEqual(f.calls('google')[0].leaked, []);
});

test('密钥不外泄：不跟随跳转；上游把密钥塞进周期名时整份作废；覆盖地址写错不退回官方', async t => {
  const f = await fixture(t, { env: { KIMI_API_KEY: 'leak-me-123456', STEPFUN_API_KEY: 'leak-me-654321' } });
  f.upstream.replies.kimi = { status: 302, headers: { location: `${f.upstream.url}/zhipu/steal` } };
  f.upstream.replies.stepfun = { body: { usage: { periods: [{ id: 'leak-me-654321', used_percent: 1 }] } } };
  const snapshot = await f.service().snapshot();
  assert.deepEqual(snapshot.accounts.map(item => item.status), ['error', 'error']);
  assert.equal(f.upstream.count('zhipu'), 0);
  assert.equal(JSON.stringify(snapshot).includes('leak-me'), false);
  f.env.AUTOLOOP_QUOTA_KIMI_URL = 'not a url'; f.env.STEPFUN_API_KEY = '';
  assert.equal(only(await f.service().snapshot()).error.code, 'invalid_config');
});

test('地址识别：只认精确主机与路径前缀，区域地址各查各的', () => {
  const id = url => { const { providerId, base } = identifyService(url, {}); return [providerId, base]; };
  assert.deepEqual(id('https://api.kimi.com/coding/v1'), ['kimi', 'https://api.kimi.com/coding']);
  assert.deepEqual(id('https://api.kimi.ai/coding/'), ['kimi', 'https://api.kimi.ai/coding']);
  assert.deepEqual(id('https://api.z.ai/api/anthropic'), ['zhipu', 'https://api.z.ai']);
  assert.deepEqual(id('https://opencode.ai/zen/go/v1'), ['opencode', 'https://opencode.ai/inference/go']);
  assert.equal(id('https://coding.dashscope.aliyuncs.com/v1')[0], 'aliyun');
  assert.equal(id('https://ark.cn-beijing.volces.com/api/coding/v3')[0], 'volcengine');
  for (const url of ['https://api.kimi.com/v1', 'https://api.kimi.com/codingx', 'https://api.kimi.com.evil.example/coding', 'https://api.kimi.com@evil.example/coding', 'https://api.moonshot.cn/v1', 'https://api.stepfun.com/v1', 'https://ark.cn-beijing.volces.com/api/v3', 'http://localhost:11434']) assert.equal(id(url)[0], null, url);
});

test('换算、时间与配置解析', () => {
  const pick = raw => { const p = normalizePeriod({ period: '5h', ...raw }); return p && [p.used, p.remaining]; };
  assert.deepEqual([pick({ used_percent: 64.6 }), pick({ used_percent: 130 }), pick({ used_percent: -4 }), pick({ remains_percent: 40 }), pick({ used: 25, limit: 200 })], [[65, 35], [100, 0], [0, 100], [60, 40], [13, 87]]);
  assert.deepEqual([pick({}), pick({ used_percent: null }), pick({ used_percent: '' }), pick({ used_percent: 'n/a' })], [null, null, null, null]);
  assert.deepEqual([normalizeResetAt('2026-12-25T21:40:00+08:00'), normalizeResetAt('2026-12-25 13:40:00'), normalizeResetAt(Date.parse(RESET)), normalizeResetAt(Date.parse(RESET) / 1000)], [RESET, RESET, RESET, RESET]);
  assert.deepEqual([null, '', 0, 'soon', {}].map(normalizeResetAt), [null, null, null, null, null]);
  assert.deepEqual(splitCommand(`"/a b/node" 'x y' {plan} --o=json ""`), ['/a b/node', 'x y', '{plan}', '--o=json', '']);
  const toml = parseCodexToml("model_provider = 'k' # c\n[model_providers.\"k\"]\nbase_url = \"https://h/#x\"\n[model_providers.k.http_headers]\nbase_url = \"no\"\n[other]\nmodel_provider = \"z\"");
  assert.deepEqual([toml.root.model_provider, toml.providers.k.base_url], ['k', 'https://h/#x']);
});

test('接口：字段齐全、鉴权 401 不带数据、手机中继透传 refresh、日志与响应无密钥', async t => {
  const f = await fixture(t, { billing: { codex: 'subscription' }, env: { TEST_CODEX_KEY: 'api-secret-key-1' } });
  f.codex(`${f.upstream.url}/kimi`);
  writeFileSync(path.join(f.root, 'config.json'), '{}');
  const hub = await fakeHub((req, res) => json(res, {}));
  const deviceAuth = createDeviceStore({ file: path.join(f.root, 'device-auth.json') });
  // 冷启动读进程环境：不注入服务实例，走与正式启动相同的装配。
  const previous = Object.fromEntries(Object.keys(f.env).map(key => [key, process.env[key]]));
  Object.assign(process.env, f.env);
  const logs = []; const original = { error: console.error, log: console.log, warn: console.warn };
  for (const key of Object.keys(original)) console[key] = (...args) => { logs.push(args.join(' ')); };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'owner', root: f.root, rulesFile: f.rulesFile, deviceAuth, hubSnapshot: false }, NO_SESSIONS);
  const url = await listen(server);
  t.after(async () => {
    Object.assign(console, original);
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await close(server); await close(hub.server);
  });
  const bindToken = new URL(deviceAuth.createBinding().qrPayload).searchParams.get('token');
  const { deviceToken } = deviceAuth.bindDevice({ token: bindToken, name: '测试机', platform: 'Android' });
  const get = (pathname, headers = {}) => fetch(`${url}${pathname}`, { headers });

  for (const headers of [{}, { 'x-device-token': 'bad' }, { 'x-device-token': 'bad', 'x-console-request': '1' }, { 'x-console-request': '1', origin: 'https://evil.example' }, { 'x-console-request': '1', 'sec-fetch-site': 'cross-site' }]) {
    const response = await get('/api/plan-quota?refresh=1', headers);
    assert.equal(response.status, 401, JSON.stringify(headers));
    const body = await response.json();
    assert.deepEqual(Object.keys(body), ['error']); assert.equal(body.error.code, 'unauthorized');
  }
  assert.equal((await get('/api/mobile/api/plan-quota')).status, 401);
  assert.equal(f.upstream.requests.length, 0, '未授权请求不触发上游查询');

  const web = await get('/api/plan-quota', { 'x-console-request': '1' });
  assert.equal(web.status, 200);
  const raw = await web.text(); const body = JSON.parse(raw);
  assert.deepEqual(Object.keys(body), ['generatedAt', 'accounts']);
  assert.deepEqual(Object.keys(body.accounts[0]), ['providerId', 'providerName', 'status', 'tools', 'sharedAccount', 'mergedTools', 'serviceHost', 'officialUrl', 'periods', 'stale', 'lastSuccessAt', 'error']);
  assert.deepEqual(body.accounts[0].periods[0], { id: '5h', label: '5 小时剩余', remaining: 35, used: 65, total: null, unit: null, resetAt: RESET });
  assert.equal((await get('/api/plan-quota', { 'x-device-token': deviceToken })).status, 200);
  assert.deepEqual(await (await get('/api/mobile/api/plan-quota', { 'x-device-token': deviceToken })).json(), body);
  assert.equal(f.upstream.count('kimi'), 1);
  await get('/api/mobile/api/plan-quota?refresh=1', { 'x-device-token': deviceToken });
  assert.equal(f.upstream.count('kimi'), 2);
  const session = await (await get('/api/mobile/session', { 'x-device-token': deviceToken })).json();
  assert.ok(session.apis.includes('plan-quota'));
  assert.equal([raw, ...logs].join('\n').includes('api-secret-key-1'), false);
});
