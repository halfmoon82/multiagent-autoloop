import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildRules } from '../src/platform-models.mjs';
import { buildReviewRequest, prDispatchTier, prDispatchType, resolvePrRoute, tieredPrType } from '../src/pr-review-chain.mjs';
import { completePrFiles } from '../src/pr-files.mjs';
import { routePrEvents } from '../src/pr-dispatch-router.mjs';

const pair = (primary, fallback) => ({ primary, fallback });
const raw = { sources: { local: {} }, agents: {
  old: { name: 'old', use: 'codex', worker: 'w', access: 'full', model: 'obsolete' },
  review: { name: 'review', use: 'codex', worker: 'w', access: 'full', model: 'base' },
  dev: { name: 'dev', use: 'claude', worker: 'w', access: 'full', model: 'base' },
}, rules: [
  { name: 'PR独立审阅', when: { source: 'local', types: ['chain.pr.review'] }, to: 'old', cwd: '/control', prompt: 'review' },
  { name: 'PR返工', when: { source: 'local', types: ['chain.pr.rework'] }, to: 'old', cwd: '/control', prompt: 'rework' },
] };
const cfg = { enabled: true, platforms: { review: { light: 'r1', standard: 'r2', heavy: 'r3' }, dev: { light: 'd1', standard: 'd2', heavy: 'd3' } },
  roles: { review: pair('review', 'dev'), dev: pair('dev', 'review'), coord: pair('dev', 'review') }, sessions: { coord: { tier: 'standard' } } };

test('PR 风险分档默认低档首审，敏感路径含控制面安全文件走高档且豁免台账，旧规则缺 light 回落 standard', () => {
  assert.equal(prDispatchTier(['src/a.mjs'], 'review'), 'light');
  assert.equal(prDispatchTier(['src/a.mjs', 'src/b.mjs', 'src/c.mjs', 'src/d.mjs', 'src/e.mjs', 'src/f.mjs', 'src/g.mjs', 'docs/fix-ledger.jsonl'], 'review'), 'light', '多普通文件加台账仍走低档首审');
  assert.equal(prDispatchTier(['src/auth.mjs'], 'review'), 'heavy');
  for (const secFile of ['src/session-permission.mjs', 'src/protected-push.mjs', 'src/git-safe.mjs', 'src/review-claim.mjs', 'src/service-restart.mjs']) {
    assert.equal(prDispatchTier([secFile], 'review'), 'heavy', `${secFile} 审阅必走 heavy`);
    assert.equal(prDispatchTier([secFile], 'dev'), 'standard', `${secFile} 开发至少 standard`);
  }
  assert.equal(prDispatchTier(['src/a.mjs'], 'dev'), 'light');
  assert.throws(() => prDispatchTier(null, 'dev'), /文件清单/);
  assert.equal(prDispatchType([{ when: { types: ['chain.pr.review.light'] } }, { when: { types: ['chain.pr.review.standard'] } }], 'chain.pr.review', 'light'), 'chain.pr.review.light');
  assert.equal(prDispatchType([{ when: { types: ['chain.pr.review.standard'] } }, { when: { types: ['chain.pr.review.heavy'] } }], 'chain.pr.review', 'light'), 'chain.pr.review.standard', '旧规则缺 light 审阅规则时确定性回落 standard');
  assert.throws(() => prDispatchType([{ when: { types: ['chain.pr.review.heavy'] } }], 'chain.pr.review', 'standard'), /缺少/);
  assert.throws(() => prDispatchType([{ when: { types: ['chain.pr.rework.standard'] } }], 'chain.pr.rework', 'light'), /缺少/, '返工缺 light 仍按配置缺失报错');
  assert.ok(tieredPrType(`${'x'.repeat(54)}.pr.review`, 'standard').length <= 64);
});

test('文件分页必须完整且 head 不变，敏感文件不因截断漏判', async () => {
  const input = { repo: 'a/b', number: 5, headSha: 'sha1', changedFiles: 2, files: [{ path: 'src/a' }] };
  const execute = async (_gh, args) => args[0] === 'api'
    ? { stdout: JSON.stringify([[{ filename: 'src/a' }], [{ filename: 'src/auth.mjs' }]]) }
    : { stdout: JSON.stringify({ headRefOid: 'sha1' }) };
  const files = await completePrFiles(input, { execute });
  assert.equal(prDispatchTier(files, 'review'), 'heavy');
  await assert.rejects(completePrFiles(input, { execute: async (_gh, args) => args[0] === 'api' ? execute(_gh, args) : { stdout: '{"headRefOid":"changed"}' } }), /提交已改变/);
  await assert.rejects(completePrFiles({ ...input, changedFiles: 3001 }, { execute }), /上限/);
});


test('零文件 PR 核实清单为空后按审阅底线或开发轻档派发，缺字段仍拒绝', async () => {
  const input = { repo: 'a/b', number: 5, headSha: 'sha1', changedFiles: 0 };
  const emptyExecute = async (_gh, args) => args[0] === 'api'
    ? { stdout: JSON.stringify([[]]) }
    : { stdout: JSON.stringify({ headRefOid: 'sha1' }) };
  assert.deepEqual(await completePrFiles(input, { execute: emptyExecute }), []);
  for (const bad of [null, undefined, '', true, -1, 3001]) {
    await assert.rejects(completePrFiles({ ...input, changedFiles: bad }, { execute: emptyExecute }), /上限/);
  }
  const nonEmptyExecute = async (_gh, args) => args[0] === 'api'
    ? { stdout: JSON.stringify([[{ filename: 'src/a.mjs' }]]) }
    : { stdout: JSON.stringify({ headRefOid: 'sha1' }) };
  await assert.rejects(completePrFiles(input, { execute: nonEmptyExecute }), /不完整/);

  const config = buildRules(structuredClone(raw), cfg, {}), posted = [];
  const execute = async (_gh, args) => args[0] === 'api'
    ? { stdout: JSON.stringify([[]]) }
    : { stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'sha', changedFiles: 0 }) };
  const reviewEvent = { id: 'empty-review', type: 'chain.pr.review', subject: 'pr-5', detail: JSON.stringify({ pr: 5, repo: 'a/b', headSha: 'sha' }) };
  const reworkEvent = { id: 'empty-rework', type: 'chain.pr.rework', subject: 'pr-5', detail: JSON.stringify({ pr: 5, repo: 'a/b', headSha: 'sha' }) };
  const opts = { events: [reviewEvent, reworkEvent], project: '/control', rules: config.rules, repoOf: async () => 'a/b', execute, postEvent: async (event) => { posted.push(event); return { routed: ['x'] }; } };
  const out = await routePrEvents(opts);
  const expectedZeroReviewType = config.rules.some(r => r.when?.types?.includes('chain.pr.review.light')) ? 'chain.pr.review.light' : 'chain.pr.review.standard';
  assert.equal(out.dispatched, 2);
  assert.deepEqual(posted.map(item => item.type), [expectedZeroReviewType, 'chain.pr.rework.light']);

  const missingFieldExecute = async () => ({ stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'sha', changedFiles: null }) });
  await assert.rejects(routePrEvents({ ...opts, events: [reviewEvent], execute: missingFieldExecute }), /上限/);
  assert.equal(posted.length, 2);
});

test('已有 PR 路由迁移按角色、档位与项目覆盖，保存改变即重建且幂等', () => {
  const first = buildRules(raw, cfg, { dagProjects: ['/new'] });
  const route = resolvePrRoute(first.rules, '/control');
  assert.equal(first.agents[first.rules.find(r => r.name === route.reviewRule).to].use, 'command');
  assert.equal(first.rules.find(r => r.name === `${route.reviewRule}·pr-tier-standard`).to, 'coord-acp-review-tier-standard');
  assert.equal(first.rules.find(r => r.name === `${route.reworkRule}·pr-tier-light`).to, 'coord-acp-dev-tier-light');
  const next = structuredClone(cfg); next.platforms.review.standard = 'r-new'; next.roles.review = pair('dev', 'review');
  const second = buildRules(first, next, { dagProjects: ['/new'], roleOverrides: { '/control': { review: pair('review', 'dev') } } });
  assert.equal(second.rules.find(r => r.name === `${route.reviewRule}·pr-tier-standard`).to, 'coord-acp-review-tier-standard');
  assert.equal(second.agents['coord-acp-review-tier-standard'].model, 'r-new');
  assert.deepEqual(buildRules(second, next, { dagProjects: ['/new'], roleOverrides: { '/control': { review: pair('review', 'dev') } } }), second);
});

test('旧闭环事件先读取最新 PR 文件和路由再派发，仓库不符时拒绝', async () => {
  const source = structuredClone(raw); source.rules[0].emits = { source: 'local', types: ['chain.pr.rework'] };
  const config = buildRules(source, cfg, {}), posted = [];
  const event = { id: 'old-1', type: 'chain.pr.rework', subject: 'pr-4', detail: JSON.stringify({ pr: 4, repo: 'a/b' }) };
  const execute = async (_gh, args) => args[0] === 'api'
    ? { stdout: JSON.stringify([[{ filename: 'src/a.mjs' }]]) }
    : { stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'sha', changedFiles: 1 }) };
  const opts = { events: [event], project: '/control', rules: config.rules, repoOf: async () => 'a/b', execute, postEvent: async e => { posted.push(e); return { routed: ['PR返工·pr-tier-light'] }; } };
  await routePrEvents(opts);
  assert.equal(posted[0].type, 'chain.pr.rework.light');
  assert.equal(posted[0].subject, 'pr-4');
  await routePrEvents(opts);
  assert.equal(posted[1].id, posted[0].id, '重试复用同一事件标识');
  await assert.rejects(routePrEvents({ ...opts, repoOf: async () => 'other/repo' }), /不匹配/);
  assert.equal(posted.length, 2);
});

test('头提交已变化的旧事件跳过而不拖垮整轮，同轮里的新提交事件照常分档', async () => {
  const config = buildRules(structuredClone(raw), cfg, {}), posted = [];
  const execute = async (_gh, args) => args[0] === 'api'
    ? { stdout: JSON.stringify([[{ filename: 'src/a.mjs' }]]) }
    : { stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'new', changedFiles: 1 }) };
  const opts = { project: '/control', rules: config.rules, repoOf: async () => 'a/b', execute, postEvent: async (event) => { posted.push(event); return { routed: ['PR独立审阅·pr-tier-standard'] }; } };
  const stale = { id: 'old-2', type: 'chain.pr.review', subject: 'pr-6', detail: JSON.stringify({ pr: 6, repo: 'a/b', headSha: 'old' }) };
  const fresh = { id: 'new-2', type: 'chain.pr.review', subject: 'pr-6', detail: JSON.stringify({ pr: 6, repo: 'a/b', headSha: 'new' }) };
  const only = await routePrEvents({ ...opts, events: [stale] });
  assert.deepEqual(only, { dispatched: 0, stale: [6], closed: [] }, '全是旧提交时不判失败，交给巡检按新提交重投');
  assert.equal(posted.length, 0);
  const both = await routePrEvents({ ...opts, events: [stale, fresh] });
  assert.deepEqual(both, { dispatched: 1, stale: [6], closed: [] });
  assert.equal(posted.length, 1);
  const expectedFreshReviewType = config.rules.some(r => r.when?.types?.includes('chain.pr.review.light')) ? 'chain.pr.review.light' : 'chain.pr.review.standard';
  assert.equal(posted[0].type, expectedFreshReviewType);
  await assert.rejects(routePrEvents({ ...opts, events: [{ id: 'x', type: 'other.type', subject: 'pr-6' }] }), /没有可分档/, '没有旧提交原因的纯空轮仍算失败');
});

test('PR 在派发前已被关闭或合并时跳过而不判失败', async () => {
  const config = buildRules(structuredClone(raw), cfg, {}), posted = [];
  const execute = async () => ({ stdout: JSON.stringify({ state: 'MERGED', headRefOid: 'sha', changedFiles: 1 }) });
  const event = { id: 'closed-1', type: 'chain.pr.review', subject: 'pr-17', detail: JSON.stringify({ pr: 17, repo: 'a/b', headSha: 'sha' }) };
  const opts = { project: '/control', rules: config.rules, repoOf: async () => 'a/b', execute, postEvent: async (e) => { posted.push(e); return { routed: ['PR独立审阅·pr-tier-standard'] }; } };
  const out = await routePrEvents({ ...opts, events: [event] });
  assert.deepEqual(out, { dispatched: 0, stale: [], closed: [17] }, '已合并的 PR 没有可审的东西，不算失败');
  assert.equal(posted.length, 0, '已合并的 PR 不再派发审阅');
  await assert.rejects(routePrEvents({ ...opts, events: [{ id: 'x', type: 'other.type', subject: 'pr-17' }] }), /没有可分档/, '纯空轮仍算失败');
});

test('项目经符号链接登记、worker 以真实路径运行时仍能匹配路由', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pr-router-symlink-'));
  const real = path.join(dir, 'real');
  const link = path.join(dir, 'link');
  mkdirSync(real);
  symlinkSync(real, link);
  const source = structuredClone(raw);
  source.rules.forEach(r => { r.cwd = real; });
  const config = buildRules(source, cfg, {});
  const route = resolvePrRoute(config.rules, real);
  config.rules.find(r => r.name === route.reviewRule).cwd = link;
  for (const r of config.rules) if (r.name.startsWith(`${route.reviewRule}·pr-tier-`)) r.cwd = link;
  const posted = [];
  const event = { id: 'sym-1', type: route.reviewType, subject: 'pr-9', detail: JSON.stringify({ pr: 9, repo: 'a/b', headSha: 'sha' }) };
  const execute = async (_gh, args) => args[0] === 'api'
    ? { stdout: JSON.stringify([[{ filename: 'src/a.mjs' }]]) }
    : { stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'sha', changedFiles: 1 }) };
  const out = await routePrEvents({ events: [event], project: realpathSync(link), rules: config.rules, repoOf: async () => 'a/b', execute, postEvent: async e => { posted.push(e); return { routed: ['ok'] }; } });
  const expectedSymReviewType = config.rules.some(r => r.when?.types?.includes('chain.pr.review.light')) ? 'chain.pr.review.light' : 'chain.pr.review.standard';
  assert.deepEqual(out, { dispatched: 1, stale: [], closed: [] });
  assert.equal(posted[0].type, expectedSymReviewType);
});

test('PR 路由器默认首审派 light，取 max(fileRiskTier, minTier) 封顶 heavy，同提交升档 ID 去重隔离，旧规则缺 light 回落 standard', async () => {
  const baseConfig = buildRules(structuredClone(raw), cfg, {});
  const rulesWithLight = structuredClone(baseConfig.rules);
  if (!rulesWithLight.some(r => r.when?.types?.includes('chain.pr.review.light'))) {
    const std = rulesWithLight.find(r => r.when?.types?.includes('chain.pr.review.standard'));
    rulesWithLight.push({ ...structuredClone(std), name: 'PR独立审阅·pr-tier-light', when: { ...std.when, types: ['chain.pr.review.light'] }, to: 'coord-acp-review-tier-light' });
  }
  const legacyRulesWithoutLight = rulesWithLight.filter(r => !r.when?.types?.includes('chain.pr.review.light'));

  const makeExec = filenames => async (_gh, args) => args[0] === 'api'
    ? { stdout: JSON.stringify([filenames.map(filename => ({ filename }))]) }
    : { stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'sha1', changedFiles: filenames.length }) };

  // 1. 普通 PR（含 7 文件 + fix-ledger.jsonl）首审派 light
  const posted = [];
  const e0 = buildReviewRequest({ repo: 'a/b', pr: 11, branch: 'feat/x', headSha: 'sha1', session: 's1', project: '/control', round: 1 });
  const ordinaryFiles = ['src/a.mjs', 'src/b.mjs', 'src/c.mjs', 'src/d.mjs', 'src/e.mjs', 'src/f.mjs', 'src/g.mjs', 'docs/fix-ledger.jsonl'];
  await routePrEvents({ events: [e0], project: '/control', rules: rulesWithLight, repoOf: async () => 'a/b', execute: makeExec(ordinaryFiles), postEvent: async e => { posted.push(e); return { routed: ['ok'] }; } });
  assert.equal(posted.at(-1).type, 'chain.pr.review.light');

  // 2. 同提交升档（minTier=standard, escalationRound=1）→ 改派 standard 且路由器事件 ID 不同
  const e1 = buildReviewRequest({ repo: 'a/b', pr: 11, branch: 'feat/x', headSha: 'sha1', session: 's1', project: '/control', round: 1, minTier: 'standard', escalationRound: 1 });
  await routePrEvents({ events: [e1], project: '/control', rules: rulesWithLight, repoOf: async () => 'a/b', execute: makeExec(ordinaryFiles), postEvent: async e => { posted.push(e); return { routed: ['ok'] }; } });
  assert.equal(posted.at(-1).type, 'chain.pr.review.standard');
  assert.notEqual(posted[1].id, posted[0].id, '升档轮次不同，路由器派发的分档事件 ID 必须不同防去重');

  // 3. minTier=xhigh 封顶 heavy
  const e2 = buildReviewRequest({ repo: 'a/b', pr: 11, branch: 'feat/x', headSha: 'sha1', session: 's1', project: '/control', round: 1, minTier: 'xhigh', escalationRound: 2 });
  await routePrEvents({ events: [e2], project: '/control', rules: rulesWithLight, repoOf: async () => 'a/b', execute: makeExec(ordinaryFiles), postEvent: async e => { posted.push(e); return { routed: ['ok'] }; } });
  assert.equal(posted.at(-1).type, 'chain.pr.review.heavy');
  assert.notEqual(posted[2].id, posted[1].id);

  // 4. 敏感安全文件即使 minTier=light 仍取 max(heavy, light)=heavy
  const eSec = buildReviewRequest({ repo: 'a/b', pr: 12, branch: 'feat/sec', headSha: 'sha1', session: 's1', project: '/control', round: 1, minTier: 'light' });
  await routePrEvents({ events: [eSec], project: '/control', rules: rulesWithLight, repoOf: async () => 'a/b', execute: makeExec(['src/session-permission.mjs']), postEvent: async e => { posted.push(e); return { routed: ['ok'] }; } });
  assert.equal(posted.at(-1).type, 'chain.pr.review.heavy');

  // 5. 旧规则缺 light 审阅规则时确定性回落 standard 且不抛错
  const eLegacy = buildReviewRequest({ repo: 'a/b', pr: 13, branch: 'feat/legacy', headSha: 'sha1', session: 's1', project: '/control', round: 1 });
  await routePrEvents({ events: [eLegacy], project: '/control', rules: legacyRulesWithoutLight, repoOf: async () => 'a/b', execute: makeExec(['src/a.mjs']), postEvent: async e => { posted.push(e); return { routed: ['ok'] }; } });
  assert.equal(posted.at(-1).type, 'chain.pr.review.standard');
});
