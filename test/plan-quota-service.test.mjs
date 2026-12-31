// plan-quota 服务层测试：缓存、单飞、失败保留上次成功。
// 注意：涉及的上游返回结构为合成模拟约定，未用官方套餐账号实测。
// 全部注入假的 discover/query/now，不访问真实服务商或真实 CLI。

import test from 'node:test';
import assert from 'node:assert/strict';

import { createPlanQuotaService, QUOTA_TTL_MS } from '../src/plan-quota.mjs';
import { QuotaError } from '../src/plan-quota-providers.mjs';

const CONFIG = { root: '/r', rulesFile: '/r/rules.json' };

const account = (over = {}) => ({
  id: 'kimi:1',
  providerId: 'kimi',
  providerName: 'Kimi 套餐',
  officialUrl: 'https://kimi',
  serviceHost: 'api.kimi.com',
  tools: ['codex'],
  key: 'sk-secret',
  baseUrl: 'https://api.kimi.com',
  state: 'query',
  ...over,
});

const periods = (remaining) => [{
  id: '5h', label: 'l', remaining, used: 100 - remaining, total: null, unit: null, resetAt: null,
}];

// 时钟 + 计数器的假依赖工厂。
function harness({ accounts, query } = {}) {
  const clock = { t: 1e12 };
  let calls = 0;
  let list = accounts ?? [account()];
  const svc = createPlanQuotaService(CONFIG, {
    env: {},
    now: () => clock.t,
    discover: () => list,
    query: async (...args) => {
      calls += 1;
      return query ? query(...args) : { periods: periods(42), partialError: null };
    },
  });
  return { svc, clock, calls: () => calls, setAccounts: (next) => { list = next; } };
}

test('QUOTA_TTL_MS 是 60 秒', () => {
  assert.equal(QUOTA_TTL_MS, 60000);
});

test('上游把密钥回显到周期字段时拒绝结果且不泄露', async () => {
  const h = harness({ query: async () => ({ periods: [{ ...periods(42)[0], id: 'sk-secret' }] }) });
  const result = await h.svc.snapshot();
  assert.equal(result.accounts[0].status, 'error');
  assert.equal(JSON.stringify(result).includes('sk-secret'), false);
});

test('并发快照只发一次查询，结果完全一致', async () => {
  const h = harness();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const svc = createPlanQuotaService(CONFIG, {
    env: {},
    now: () => h.clock.t,
    discover: () => [account()],
    query: async () => { await gate; return { periods: periods(11), partialError: null }; },
  });
  let calls = 0;
  const counting = createPlanQuotaService(CONFIG, {
    env: {},
    now: () => h.clock.t,
    discover: () => [account()],
    query: async () => { calls += 1; await new Promise((r) => setTimeout(r, 5)); return { periods: periods(11), partialError: null }; },
  });
  const [a, b, c] = await Promise.all([counting.snapshot(), counting.snapshot(), counting.snapshot({ refresh: true })]);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  release(undefined);
  assert.ok(svc);
});

test('TTL 内命中缓存，过期后重新查询', async () => {
  const h = harness();
  await h.svc.snapshot();
  assert.equal(h.calls(), 1);
  h.clock.t += QUOTA_TTL_MS - 1;
  await h.svc.snapshot();
  assert.equal(h.calls(), 1, 'TTL 边界内应命中缓存');
  h.clock.t += 1;
  await h.svc.snapshot();
  assert.equal(h.calls(), 2, '超过 TTL 应重新查询');
});

test('refresh 强制刷新，但共享进行中的查询', async () => {
  const h = harness();
  await h.svc.snapshot();
  assert.equal(h.calls(), 1);
  h.clock.t += QUOTA_TTL_MS * 2;
  const [x, y] = await Promise.all([h.svc.snapshot({ refresh: true }), h.svc.snapshot({ refresh: true })]);
  assert.equal(h.calls(), 2, 'refresh 也只发一次');
  assert.deepEqual(x, y);
  await h.svc.snapshot({ refresh: true });
  assert.equal(h.calls(), 3);
});

test('失败时保留上次成功的 periods 并标记 stale', async () => {
  const h = harness({
    query: async () => {
      if (h.clock.t > 1e12) throw new QuotaError('upstream_error', '服务商返回错误');
      return { periods: periods(35), partialError: null };
    },
  });
  const first = await h.svc.snapshot();
  assert.equal(first.accounts[0].status, 'ok');
  assert.equal(first.accounts[0].stale, false);

  h.clock.t += QUOTA_TTL_MS;
  const second = await h.svc.snapshot();
  const row = second.accounts[0];
  assert.equal(row.status, 'ok');
  assert.equal(row.stale, true);
  assert.deepEqual(row.periods, periods(35));
  assert.equal(row.lastSuccessAt, new Date(1e12).toISOString());
  assert.deepEqual(row.error, { code: 'upstream_error', message: '服务商返回错误' });
});

test('首次失败没有旧值：状态取错误状态、periods 为空', async () => {
  const h = harness({ query: async () => { throw new QuotaError('needs-login', 'm', 'needs-login'); } });
  const snap = await h.svc.snapshot();
  assert.equal(snap.accounts[0].status, 'needs-login');
  assert.deepEqual(snap.accounts[0].periods, []);
  assert.equal(snap.accounts[0].lastSuccessAt, null);
  assert.equal(snap.accounts[0].stale, false);
  assert.equal(snap.accounts[0].error.code, 'needs-login');
});

test('非 QuotaError 异常用固定文案，不带原始 message', async () => {
  const h = harness({ query: async () => { throw new Error('boom sk-secret'); } });
  const snap = await h.svc.snapshot();
  const row = snap.accounts[0];
  assert.equal(row.status, 'error');
  assert.deepEqual(row.error, { code: 'query_failed', message: '查询失败' });
  assert.ok(!JSON.stringify(snap).includes('sk-secret'));
});

test('错误文案夹带 key 时整体替换为固定文案', async () => {
  const h = harness({ query: async () => { throw new QuotaError('upstream_error', '连接失败 sk-secret'); } });
  const snap = await h.svc.snapshot();
  assert.deepEqual(snap.accounts[0].error, { code: 'upstream_error', message: '查询失败' });
});

test('账号消失后条目被清掉，再出现时不残留旧值', async () => {
  let value = 30;
  const h = harness({ query: async () => ({ periods: periods(value), partialError: null }) });
  assert.equal((await h.svc.snapshot()).accounts[0].periods[0].remaining, 30);

  h.setAccounts([]);
  assert.deepEqual((await h.svc.snapshot()).accounts, []);

  h.setAccounts([account()]);
  value = 77;
  const snap = await h.svc.snapshot({ refresh: true });
  assert.equal(snap.accounts[0].periods[0].remaining, 77, '重新发现后不应残留旧缓存');
  assert.equal(snap.accounts[0].stale, false);
});

test('单个账号失败不影响其他账号', async () => {
  const rows = [
    account({ id: 'a:1', providerId: 'a', providerName: 'A', tools: ['codex'], key: 'ka' }),
    account({ id: 'b:1', providerId: 'b', providerName: 'B', tools: ['claude'], key: 'kb' }),
  ];
  const h = harness({
    accounts: rows,
    query: async (acct) => {
      if (acct.providerId === 'b') throw new QuotaError('needs-install', '没有安装对应命令行', 'needs-install');
      return { periods: periods(9), partialError: null };
    },
  });
  const snap = await h.svc.snapshot();
  assert.deepEqual(snap.accounts.map((r) => r.status), ['ok', 'needs-install']);
  assert.deepEqual(snap.accounts[0].periods, periods(9));
  assert.deepEqual(snap.accounts[1].periods, []);
});

test('unsupported 与 no-credential 状态不查询', async () => {
  const rows = [
    account({ id: 'u:1', providerId: null, providerName: null, officialUrl: null, serviceHost: 'x', tools: ['foo'], state: 'unsupported' }),
    account({ id: 'n:1', providerId: 'kimi', providerName: 'Kimi', key: null, state: 'no-credential' }),
  ];
  const h = harness({ accounts: rows });
  const snap = await h.svc.snapshot();
  assert.equal(h.calls(), 0);
  assert.deepEqual(snap.accounts.map((r) => r.status), ['unsupported', 'no-credential']);
  assert.equal(snap.accounts[0].error, null);
  assert.deepEqual(snap.accounts[1].error, { code: 'no-credential', message: '没有找到这个工具的密钥' });
});

test('输出只含约定键，且不含 key/id/baseUrl', async () => {
  const h = harness({ query: async () => ({ periods: periods(5), partialError: { code: 'partial', message: 'p' } }) });
  const snap = await h.svc.snapshot();
  const row = snap.accounts[0];
  assert.deepEqual(Object.keys(row).sort(), [
    'error', 'lastSuccessAt', 'mergedTools', 'officialUrl', 'periods',
    'providerId', 'providerName', 'serviceHost', 'sharedAccount', 'stale', 'status', 'tools',
  ]);
  assert.equal(row.error.code, 'partial');
  assert.ok(!JSON.stringify(snap).includes('sk-secret'));
  assert.ok(!JSON.stringify(snap).includes('api.kimi.com/x'));
});

test('多工具共用时 sharedAccount 与 mergedTools 生效', async () => {
  const h = harness({ accounts: [account({ tools: ['codex', 'claude'] })] });
  const row = (await h.svc.snapshot()).accounts[0];
  assert.equal(row.sharedAccount, true);
  assert.deepEqual(row.mergedTools, ['codex', 'claude']);
});

test('generatedAt 取查询账号 fetchedAt 的最大值', async () => {
  const h = harness();
  const snap = await h.svc.snapshot();
  assert.equal(snap.generatedAt, new Date(1e12).toISOString());

  const noQuery = harness({ accounts: [account({ state: 'unsupported' })] });
  noQuery.clock.t += 5000;
  const empty = await noQuery.svc.snapshot();
  assert.equal(empty.generatedAt, new Date(1e12 + 5000).toISOString());
});

test('reconcile 返回发现结果并同步清理条目', async () => {
  const h = harness();
  assert.equal(h.svc.reconcile().length, 1);
  await h.svc.snapshot();
  h.setAccounts([]);
  assert.deepEqual(h.svc.reconcile(), []);
  h.setAccounts([account()]);
  assert.equal(h.svc.reconcile().length, 1);
  // 条目已被清掉，所以这次会重新查询。
  assert.equal(h.calls(), 1);
  await h.svc.snapshot();
  assert.equal(h.calls(), 2);
});
