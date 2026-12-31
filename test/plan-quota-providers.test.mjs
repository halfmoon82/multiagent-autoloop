// 套餐额度服务商目录/识别/解析的单元测试；全部离线，不访问真实服务商。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDERS, normalizeHost, recognizeService, queryBaseUrl, period, QuotaError, parseQuota,
} from '../src/plan-quota-providers.mjs';

const T = '2026-12-25T13:40:00.000Z';
const q = (id, body, opts) => parseQuota(id, body, opts).map((x) => [x.id, x.used, x.remaining, x.resetAt]);

test('周期标识和单位不接收上游任意文本', () => {
  const result = period({ id: 'secret <unsafe>', unit: 'secret <unsafe>', used: 20 });
  assert.equal(result.id, 'personal');
  assert.equal(result.unit, null);
});

test('PROVIDERS 目录：19 家、冻结、kind 正确', () => {
  assert.equal(Object.keys(PROVIDERS).length, 19);
  assert.ok(Object.isFrozen(PROVIDERS));
  assert.equal(PROVIDERS.kimi.kind, 'http');
  assert.equal(PROVIDERS.openai.kind, 'cli');
  assert.equal(PROVIDERS['claude-plan'].kind, 'unsupported');
  assert.equal(PROVIDERS.workbuddy.official, 'https://www.codebuddy.ai');
  assert.equal(PROVIDERS['claude-plan'].official, null);
  assert.equal(PROVIDERS.kimi.defaultUrl, 'https://api.kimi.com/coding');
  assert.equal(PROVIDERS.kimi.urlEnv, 'AUTOLOOP_QUOTA_KIMI_URL');
  assert.equal(PROVIDERS.openai.cmdEnv, 'AUTOLOOP_QUOTA_OPENAI_CMD');
  assert.equal(PROVIDERS.aliyun.defaultCmd, 'bl usage {plan} --output json');
});

test('11 家 http/cli 解析：百分比、id、resetAt', () => {
  assert.deepEqual(q('kimi', { code: 0, data: { usages: [
    { period: '5h', used_percent: 65, reset_at: T },
    { period: 'weekly', used_percent: 30, reset_at: T },
  ] } }), [['5h', 65, 35, T], ['weekly', 30, 70, T]]);

  assert.deepEqual(q('zhipu', { success: true, data: { limits: [
    { type: 'TIME_LIMIT', current_percent_used: 65, next_reset_time: T },
    { type: 'WEEKLY_LIMIT', current_percent_used: 20, next_reset_time: T },
    { type: 'MONTHLY_LIMIT', current_percent_used: 5, next_reset_time: T },
  ] } }), [['5h', 65, 35, T], ['weekly', 20, 80, T], ['monthly_limit', 5, 95, T]]);

  assert.deepEqual(q('minimax', { base_resp: { status_code: 0 }, remains_percent: 40, reset_at: T }),
    [['m-plan', 60, 40, T]]);
  assert.deepEqual(q('xiaomi', { code: 0, data: { used_percent: 65, reset_at: T } }),
    [['personal', 65, 35, T]]);
  assert.deepEqual(q('stepfun', { usage: { periods: [{ id: '5h', used_percent: 10, reset_at: T }] } }),
    [['5h', 10, 90, T]]);
  assert.deepEqual(q('opencode', { used_percent: 25, reset_at: T }), [['go', 25, 75, T]]);
  assert.deepEqual(q('ollama', { balance: { used_percent: 50, reset_at: null } }), [['cloud', 50, 50, null]]);

  assert.deepEqual(q('openai', { rateLimits: {
    primary: { used_percent: 65, window: '5h', reset_at: T },
    secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: Date.parse(T) / 1000 },
  } }), [['5h', 65, 35, T], ['weekly', 30, 70, T]]);
  // 无 window/分钟数时按 primary→5h、secondary→weekly 兜底；null 槽位跳过。
  assert.deepEqual(q('openai', { rateLimits: { primary: { used_percent: 10 }, secondary: null } }),
    [['5h', 10, 90, null]]);
  // 分钟数兜底：300→5h、10080→weekly、其他→`${n}m`。
  assert.deepEqual(q('openai', { rateLimits: { primary: { used_percent: 1, window_minutes: 300 } } }),
    [['5h', 1, 99, null]]);
  assert.deepEqual(q('openai', { rateLimits: { primary: { used_percent: 1, windowDurationMins: 60 } } }),
    [['60m', 1, 99, null]]);

  assert.deepEqual(q('google', { quotas: [{ period: 'weekly', used_percent: 40, reset_at: T }] }),
    [['weekly', 40, 60, T]]);
  assert.deepEqual(q('aliyun', { plan: 'coding-plan', used_percent: 55, reset_at: T }),
    [['coding-plan', 55, 45, T]]);
  // plan 缺失时用选项里的 plan。
  assert.deepEqual(q('aliyun', { used_percent: 55 }, { plan: 'token-plan' }),
    [['token-plan', 55, 45, null]]);
  assert.deepEqual(q('volcengine', { plans: [
    { id: 'coding-plan', used_percent: 30, reset_at: T },
    { id: 'agent-plan', used_percent: 45, reset_at: T },
  ] }), [['coding-plan', 30, 70, T], ['agent-plan', 45, 55, T]]);
});

test('业务错误与结构不可识别：固定文案、不带上游文本', () => {
  const cases = [
    ['kimi', { code: 7, message: 'sk-x' }],
    ['zhipu', { success: false, msg: 'sk-y' }],
    ['minimax', { base_resp: { status_code: 1004, status_msg: 'sk-x' }, remains_percent: 40 }],
    ['xiaomi', { code: 500 }],
    ['xiaomi', { code: 0, data: { used_percent: null } }],
    ['opencode', {}],
    ['ollama', null],
    ['openai', {}],
    ['stepfun', { usage: {} }],
    ['kimi', { code: 0, data: { usages: [] } }],
    ['unknown-provider', { code: 0 }],
  ];
  for (const [id, body] of cases) {
    assert.throws(() => parseQuota(id, body), (err) => {
      assert.ok(err instanceof QuotaError);
      assert.equal(err.status, 'error');
      assert.ok(['invalid_response', 'upstream_error'].includes(err.code));
      assert.ok(['返回内容无法识别', '服务商返回错误'].includes(err.message));
      assert.ok(!err.message.includes('sk-'));
      return true;
    }, `${id} 应抛 QuotaError`);
  }
});

test('null、空串、true、NaN 百分比视为缺失，不落成 0', () => {
  assert.equal(period({ id: '5h', used: null }), null);
  assert.equal(period({ id: '5h', used: '' }), null);
  assert.equal(period({ id: '5h', used: true }), null);
  assert.equal(period({ id: '5h', used: NaN }), null);
  assert.equal(period({ id: '5h' }), null);
  // 只有 remaining 也能反推。
  assert.deepEqual(period({ id: '5h', remaining: '40' }), {
    id: '5h', label: '5 小时剩余', remaining: 40, used: 60, total: null, unit: null, resetAt: null,
  });
  // 数字字符串可用；越界夹到 0..100。
  assert.equal(period({ id: 'go', used: '125' }).used, 100);
  assert.equal(period({ id: 'go', used: -3 }).used, 0);
  // total/unit/resetAt 的类型收紧。
  assert.equal(period({ id: 'go', used: 1, total: 'x' }).total, null);
  assert.equal(period({ id: 'go', used: 1, total: 900 }).total, 900);
  assert.equal(period({ id: 'go', used: 1, unit: '  ' }).unit, null);
  assert.equal(period({ id: 'go', used: 1, unit: 'tokens' }).unit, 'tokens');
  // resetAt：ISO 字符串、Unix 秒/毫秒、无效值。
  assert.equal(period({ id: 'go', used: 1, resetAt: T }).resetAt, T);
  assert.equal(period({ id: 'go', used: 1, resetAt: Date.parse(T) / 1000 }).resetAt, T);
  assert.equal(period({ id: 'go', used: 1, resetAt: Date.parse(T) }).resetAt, T);
  assert.equal(period({ id: 'go', used: 1, resetAt: 'not-a-date' }).resetAt, null);
  assert.equal(period({ id: 'go', used: 1, resetAt: null }).resetAt, null);
  // label 映射。
  assert.equal(period({ id: '5h', used: 65 }).label, '5 小时剩余');
  assert.equal(period({ id: 'weekly', used: 1 }).label, '本周剩余');
  assert.equal(period({ id: 'monthly', used: 1 }).label, '本月剩余');
  assert.equal(period({ id: 'coding-plan', used: 1 }).label, 'Coding Plan 剩余');
  assert.equal(period({ id: 'token-plan', used: 1 }).label, 'Token Plan 剩余');
  assert.equal(period({ id: 'agent-plan', used: 1 }).label, 'Agent Plan 剩余');
  assert.equal(period({ id: 'm-plan', used: 1 }).label, 'M Plan 剩余');
  assert.equal(period({ id: 'personal', used: 1 }).label, '套餐剩余');
  assert.equal(period({ id: 'go', used: 1 }).label, 'Go 套餐剩余');
  assert.equal(period({ id: 'cloud', used: 1 }).label, 'Cloud 剩余');
  assert.equal(period({ id: 'daily', used: 1 }).label, 'daily 剩余');
});

test('recognizeService 边界：覆盖优先、段前缀、不误命中', () => {
  const r = (u, e) => recognizeService(u, e)?.providerId ?? null;
  assert.equal(r('https://api.kimi.com/coding/v1'), 'kimi');
  assert.equal(r('https://api.kimi.com/codingx'), null);
  assert.equal(r('https://api.kimi.com.evil.com/coding'), null);
  assert.equal(r('https://api.moonshot.cn/v1'), null);
  assert.equal(r('https://api.stepfun.com/v1'), null);
  assert.equal(r('https://api.stepfun.com/step_plan/v1/usage'), 'stepfun');
  assert.equal(r('https://opencode.ai/zen/go/v1'), 'opencode');
  assert.equal(r('https://opencode.ai/inference/go/v1/usage'), 'opencode');
  assert.equal(r('https://opencode.ai/docs'), null);
  assert.equal(r('https://api.z.ai/api/anthropic'), 'zhipu');
  assert.equal(r('https://ark.cn-beijing.volces.com/api/coding/v3'), 'volcengine');
  assert.equal(r('https://ark.cn-beijing.volces.com/api/plan'), 'volcengine');
  assert.equal(r('https://coding.dashscope.aliyuncs.com/v1'), 'aliyun');
  assert.equal(r('https://api.anthropic.com/v1'), 'claude-plan');
  assert.equal(r('https://api.x.ai/v1'), 'xai-grok-build');

  // 纯 API 地址：认得出服务商但 planAddress=false。
  assert.deepEqual(recognizeService('https://api.anthropic.com/v1'), { providerId: 'claude-plan', planAddress: false });
  // 官方套餐地址 planAddress=true。
  assert.equal(recognizeService('https://api.kimi.com/coding/v1').planAddress, true);

  // env 覆盖：同 origin + 路径段前缀，多个命中取最长；不同 origin 不命中。
  assert.equal(r('http://127.0.0.1:9/kimi/v1', {
    AUTOLOOP_QUOTA_KIMI_URL: 'http://127.0.0.1:9/kimi',
    AUTOLOOP_QUOTA_ZHIPU_URL: 'http://127.0.0.1:9',
  }), 'kimi');
  assert.equal(r('http://127.0.0.1:9/kimix', { AUTOLOOP_QUOTA_KIMI_URL: 'http://127.0.0.1:9/kimi' }), null);
  assert.equal(r('http://evil.com:9/kimi', { AUTOLOOP_QUOTA_KIMI_URL: 'http://127.0.0.1:9/kimi' }), null);
  assert.equal(recognizeService('http://127.0.0.1:9/kimi/v1', { AUTOLOOP_QUOTA_KIMI_URL: 'http://127.0.0.1:9/kimi' })
    .planAddress, true);
  assert.equal(r(null), null);
  assert.equal(r(''), null);
  assert.equal(r('not a url at all ///'), null);
});

test('normalizeHost：小写、去端口/路径、补 https、非法为 null', () => {
  assert.equal(normalizeHost('HTTPS://API.Example.com:8443/v1'), 'api.example.com');
  assert.equal(normalizeHost('a.com/x'), 'a.com');
  assert.equal(normalizeHost(''), null);
  assert.equal(normalizeHost(null), null);
  assert.equal(normalizeHost('http://[bad'), null);
});

test('queryBaseUrl：env 覆盖去尾斜杠、区域别名、默认地址', () => {
  assert.equal(queryBaseUrl('kimi', 'https://api.kimi.ai/coding/v1', {}), 'https://api.kimi.ai/coding');
  assert.equal(queryBaseUrl('kimi', null, { AUTOLOOP_QUOTA_KIMI_URL: 'http://127.0.0.1:9/' }), 'http://127.0.0.1:9');
  assert.equal(queryBaseUrl('kimi', null, {}), 'https://api.kimi.com/coding');
  assert.equal(queryBaseUrl('zhipu', 'https://api.z.ai/api/anthropic', {}), 'https://api.z.ai');
  assert.equal(queryBaseUrl('minimax', 'https://api.minimax.io/v1', {}), 'https://api.minimax.io');
  // 非别名主机与未知服务商回默认。
  assert.equal(queryBaseUrl('kimi', 'https://api.kimi.com/coding', {}), 'https://api.kimi.com/coding');
  assert.equal(queryBaseUrl('openai', null, {}), '');
});
