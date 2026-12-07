// 频限绕行三件套（2026-12-06 主人定）：
// 1) ACP 平台把限额拒答当正常回复返回（Hub run state=done）也要计入额度侦测；
// 2) 绕行政策实时以管理后台「平台与模型」roles 为准，detour-policy.json defaults 只是冗余快照；
// 3) 普通/设计会话可配备用平台，主平台有在途绕行时新建会话自动落到备用平台并明示。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isRefusalSummary, scanForQuotaDetours } from '../src/quota-scan.mjs';
import { loadPolicy, effectivePolicy } from '../src/detour-policy.mjs';
import { applyPlatformModels, sessionLaunch, PlatformModelsError } from '../src/platform-models.mjs';

// ---- 1) done 拒答计入侦测 ----

test('isRefusalSummary 命中平台拒答原文，不误伤结论性叙述', () => {
  assert.equal(isRefusalSummary('⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h36m30s.'), true);
  assert.equal(isRefusalSummary('Individual quota reached. Resets in 3h4m55s.'), true);
  assert.equal(isRefusalSummary('额度已用尽，请稍后再试'), true);
  assert.equal(isRefusalSummary('429 Too Many Requests'), true);
  // 调度回合按结论格式叙述额度问题：不算拒答
  assert.equal(isRefusalSummary('没事可做：额度已用尽的任务已挂起，等恢复'), false);
  assert.equal(isRefusalSummary('已修复 workbuddy 429 频限绕行登记'), false);
  assert.equal(isRefusalSummary('【收口汇报】PR #56 台账已补，quota 相关卡片已结'), false);
  assert.equal(isRefusalSummary(''), false);
  assert.equal(isRefusalSummary(null), false);
});

const antigravityRules = () => ({
  sources: { local: { name: 'local' } },
  agents: {
    antigravity: { name: 'Antigravity', use: 'acp', command: ['/bin/agy', 'acp'], access: 'full', model: 'gemini-4-neon-high' },
    'antigravity-tier-standard': { name: 'Antigravity·standard', use: 'acp', command: ['/bin/agy', 'acp', '--model', 'gemini-4-neon-high'], access: 'full' },
    claude: { name: 'Claude Code', use: 'claude', access: 'full', model: 'claude-sonnet-5-5' },
    'claude-tier-standard': { name: 'Claude Code·standard', use: 'claude', access: 'full', model: 'claude-sonnet-5-5' },
  },
  rules: [
    { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'antigravity-tier-standard', cwd: '/p', prompt: 's', resume: true },
  ],
});

const mkHubDb = (root, rows) => {
  const db = path.join(root, 'hub.db');
  const statements = [
    'create table projections(collection text, data text)',
    "insert into projections(collection,data) values " +
      rows.map((r, i) => `('runs','${JSON.stringify({ id: r.id ?? i + 1, rule: r.rule, agent: r.agent, state: r.state || 'done', attempts: r.attempts ?? 0, error: r.error ?? null, summary: r.summary ?? null, created_at: r.at ?? '2026-12-06T13:00:00.000Z' }).replace(/'/g, "''")}')`).join(','),
    "create view runs as select json_extract(data,'$.id') id, json_extract(data,'$.rule') rule, json_extract(data,'$.agent') agent, json_extract(data,'$.state') state, json_extract(data,'$.attempts') attempts, json_extract(data,'$.error') error, json_extract(data,'$.summary') summary, json_extract(data,'$.created_at') created_at from projections where collection='runs'",
  ];
  execFileSync('/usr/bin/sqlite3', [db, ...statements]);
};

const refusal = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h4m55s.';
const antigravityPolicy = { defaults: { coord: { primary: 'antigravity', fallback: 'claude' } }, projects: {} };

test('Hub done + 拒答 summary 连续命中 → 自动登记绕行（antigravity 限额事故形态）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'quota-done-'));
  const config = { root, rulesFile: path.join(root, 'rules.json') };
  writeFileSync(config.rulesFile, JSON.stringify(antigravityRules(), null, 2));
  mkHubDb(root, [
    { id: 1, rule: '调度会话执行', agent: 'antigravity-tier-standard', state: 'done', summary: refusal },
    { id: 2, rule: '调度会话执行', agent: 'antigravity-tier-standard', state: 'done', summary: refusal },
    { id: 3, rule: '调度会话执行', agent: 'antigravity-tier-standard', state: 'done', summary: refusal },
  ]);
  const result = scanForQuotaDetours(config, { policy: antigravityPolicy, threshold: 3, now: new Date('2026-12-06T13:30:00Z') });
  assert.equal(result.detours.length, 1, JSON.stringify(result.skipped));
  assert.equal(result.detours[0].blockedAgent, 'antigravity-tier-standard');
  assert.equal(result.detours[0].fallbackAgent, 'claude-tier-standard');
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  assert.equal(raw.rules.find(r => r.name === '调度会话执行').to, 'claude-tier-standard');
  rmSync(root, { recursive: true, force: true });
});

test('Hub done + 结论叙述提到额度/429 → 不算失败，也不打断已有 streak 以外的计数', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'quota-done-narr-'));
  const config = { root, rulesFile: path.join(root, 'rules.json') };
  writeFileSync(config.rulesFile, JSON.stringify(antigravityRules(), null, 2));
  mkHubDb(root, [
    { id: 1, rule: '调度会话执行', agent: 'antigravity-tier-standard', state: 'done', summary: refusal },
    { id: 2, rule: '调度会话执行', agent: 'antigravity-tier-standard', state: 'done', summary: '没事可做：额度已用尽的绕行已登记，等冷却核实' },
    { id: 3, rule: '调度会话执行', agent: 'antigravity-tier-standard', state: 'done', summary: refusal },
  ]);
  const result = scanForQuotaDetours(config, { policy: antigravityPolicy, threshold: 3, now: new Date('2026-12-06T13:30:00Z') });
  assert.equal(result.detours.length, 0, '叙述性 done 打断连续命中，不应登记');
  rmSync(root, { recursive: true, force: true });
});

// ---- 2) 政策实时读管理后台 roles ----

const policyRoot = (files) => {
  const root = mkdtempSync(path.join(tmpdir(), 'policy-live-'));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:1', owner: 't' }));
  for (const [name, doc] of Object.entries(files)) writeFileSync(path.join(root, name), JSON.stringify(doc, null, 2));
  return { root, config: { root } };
};

test('loadPolicy 以 platform-models.json roles 为权威路线（覆盖 detour-policy defaults 与 DEFAULT_POLICY）', () => {
  const { config } = policyRoot({
    'platform-models.json': { enabled: true, roles: { dev: { primary: 'antigravity', fallback: 'workbuddy' }, review: { primary: 'claude', fallback: 'codex-full' }, coord: { primary: 'antigravity', fallback: 'claude' } } },
    'detour-policy.json': { defaults: { coord: { primary: 'coord-acp-codex-full', fallback: 'coord-acp-claude' } } },
  });
  const policy = loadPolicy(config);
  assert.deepEqual(policy.defaults.coord, { primary: 'antigravity', fallback: 'claude' });
  assert.deepEqual(policy.defaults.dev, { primary: 'antigravity', fallback: 'workbuddy' });
  rmSync(config.root, { recursive: true, force: true });
});

test('loadPolicy 后台设置未启用时退回 detour-policy defaults，再退 DEFAULT_POLICY', () => {
  const disabled = policyRoot({
    'platform-models.json': { enabled: false, roles: { coord: { primary: 'antigravity', fallback: 'claude' } } },
    'detour-policy.json': { defaults: { coord: { primary: 'coord-acp-codex-full', fallback: 'coord-acp-claude' } } },
  });
  assert.deepEqual(loadPolicy(disabled.config).defaults.coord, { primary: 'coord-acp-codex-full', fallback: 'coord-acp-claude' });
  rmSync(disabled.config.root, { recursive: true, force: true });
  const bare = policyRoot({});
  assert.deepEqual(loadPolicy(bare.config).defaults.coord, { primary: 'codex-full', fallback: 'claude' });
  rmSync(bare.config.root, { recursive: true, force: true });
});

test('loadPolicy 项目级覆盖仍优先于后台 roles', () => {
  const { config } = policyRoot({
    'platform-models.json': { enabled: true, roles: { dev: { primary: 'antigravity', fallback: 'workbuddy' } } },
    'detour-policy.json': { projects: { '/proj/a': { dev: { primary: 'codex', fallback: 'claude' } } } },
  });
  const policy = loadPolicy(config);
  assert.deepEqual(effectivePolicy(policy, '/proj/a').dev, { primary: 'codex', fallback: 'claude' });
  assert.deepEqual(effectivePolicy(policy, '/other').dev, { primary: 'antigravity', fallback: 'workbuddy' });
  rmSync(config.root, { recursive: true, force: true });
});

// ---- 3) 普通/设计会话备用平台 ----

const catalog = { acp: () => ['m-light', 'm-std', 'm-heavy'] };
const baseRules = () => ({
  sources: { local: { name: 'local' } },
  agents: {
    wb: { name: 'WB', worker: 'w', use: 'acp', command: ['/bin/wb', '--acp'], access: 'full' },
    cc: { name: 'CC', worker: 'w', use: 'acp', command: ['/bin/cc', '--acp'], access: 'full' },
  },
  rules: [],
});
const pmSettings = (over = {}) => ({
  enabled: true,
  platforms: { wb: { light: 'm-light', standard: 'm-std', heavy: 'm-heavy' }, cc: { light: 'm-light', standard: 'm-std', heavy: 'm-heavy' } },
  roles: { dev: { primary: 'wb', fallback: 'cc' }, review: { primary: 'cc', fallback: 'wb' }, coord: { primary: 'wb', fallback: 'cc' } },
  sessions: { coord: { tier: 'light' }, design: { platform: 'wb', tier: 'heavy' }, normal: { platform: 'wb', tier: 'standard' } },
  ...over,
});
const pmOpts = { check: async () => {}, catalog, dagProjects: [], probe: () => ({ executable: true, authStatus: 'authenticated', sessionAdapter: 'verified-acp' }) };

const pmSetup = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pm-failover-'));
  const config = { root, rulesFile: path.join(root, 'rules.json') };
  writeFileSync(config.rulesFile, JSON.stringify(baseRules(), null, 2));
  return config;
};

test('保存设置接受并持久化会话备用平台；非法备用被拒', async () => {
  const config = pmSetup();
  const probePlatform = async () => ({ executable: true, authStatus: 'authenticated', sessionAdapter: 'verified-acp' });
  const input = pmSettings();
  input.sessions.normal.fallback = 'cc';
  await applyPlatformModels(config, input, { ...pmOpts, probePlatform });
  const saved = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'), 'utf8'));
  assert.equal(saved.sessions.normal.fallback, 'cc');
  assert.equal(saved.sessions.design.fallback, undefined, '未配置则不写');

  const same = pmSettings();
  same.sessions.normal = { platform: 'wb', tier: 'standard', fallback: 'wb' };
  await assert.rejects(() => applyPlatformModels(pmSetup(), same, { ...pmOpts, probePlatform }), PlatformModelsError);
  const unknown = pmSettings();
  unknown.sessions.normal = { platform: 'wb', tier: 'standard', fallback: 'ghost' };
  await assert.rejects(() => applyPlatformModels(pmSetup(), unknown, { ...pmOpts, probePlatform }), PlatformModelsError);
  rmSync(config.root, { recursive: true, force: true });
});

// 会话启动：主平台有在途绕行 → 自动落备用平台并带 quotaDetour 标注
const acpHandshake = (file) => {
  writeFileSync(file, `#!${process.execPath}\nprocess.stdin.once('data', chunk => { const request = JSON.parse(chunk); process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } }) + '\\n'); setInterval(() => {}, 1000); });\n`);
  chmodSync(file, 0o755);
};

const launchSetup = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'launch-failover-'));
  const config = { root, rulesFile: path.join(root, 'rules.json') };
  const wb = path.join(root, 'wb'); const cc = path.join(root, 'cc');
  acpHandshake(wb); acpHandshake(cc);
  writeFileSync(config.rulesFile, JSON.stringify({
    agents: {
      wb: { name: 'WB', use: 'acp', worker: 'w', access: 'edit', command: [wb, '--acp'], model: 'm-std' },
      cc: { name: 'CC', use: 'acp', worker: 'w', access: 'edit', command: [cc, '--acp'], model: 'm-std' },
    },
    rules: [],
  }, null, 2));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({
    enabled: true,
    platforms: { wb: { light: 'm-light', standard: 'm-std', heavy: 'm-heavy' }, cc: { light: 'm-light', standard: 'm-std', heavy: 'm-heavy' } },
    sessions: { normal: { platform: 'wb', tier: 'standard', fallback: 'cc' }, design: { platform: 'wb', tier: 'heavy' } },
  }, null, 2));
  return config;
};

const blockWb = (root, blockedAgent = 'wb-tier-standard') => writeFileSync(path.join(root, 'detours.json'), JSON.stringify({
  detours: [{ id: 'auto-wb-1', status: 'detoured', blockedAt: '2026-12-06T13:00:00.000Z', blockedAgent, fallbackAgent: 'cc-tier-standard', rules: [], probe: { cooldownMinutes: 30 }, lastProbeAt: null, lastProbeOk: null, history: [] }],
}, null, 2));

test('sessionLaunch：主平台有在途绕行 → 新建会话落备用平台并标注 quotaDetour', async () => {
  const config = launchSetup();
  blockWb(config.root);
  const launch = await sessionLaunch(config, 'normal');
  assert.equal(launch.platform, 'cc');
  assert.deepEqual(launch.quotaDetour, { from: 'wb', to: 'cc' });
  assert.match(launch.label, /备用/);
  rmSync(config.root, { recursive: true, force: true });
});

test('sessionLaunch：显式选平台不故障转移；无绕行登记不转移；被拦执行者写法（coord-acp/-tier）也能识别平台', async () => {
  const config = launchSetup();
  // 无绕行：正常走主平台
  const plain = await sessionLaunch(config, 'normal');
  assert.equal(plain.platform, 'wb');
  assert.equal(plain.quotaDetour, undefined);
  // coord-acp 前缀 + 档位后缀的被拦执行者同样算 wb 平台被拦
  blockWb(config.root, 'coord-acp-wb-tier-heavy');
  const detoured = await sessionLaunch(config, 'normal');
  assert.equal(detoured.platform, 'cc');
  // 显式传入平台 = 用户手动选择，不做故障转移
  const explicit = await sessionLaunch(config, 'normal', 'wb');
  assert.equal(explicit.platform, 'wb');
  assert.equal(explicit.quotaDetour, undefined);
  rmSync(config.root, { recursive: true, force: true });
});

test('sessionLaunch：备用平台也被拦或未配备用 → 维持主平台（不臆造第三次跳转）', async () => {
  const config = launchSetup();
  writeFileSync(path.join(config.root, 'detours.json'), JSON.stringify({
    detours: [
      { id: 'd1', status: 'detoured', blockedAt: '2026-12-06T13:00:00.000Z', blockedAgent: 'wb-tier-standard', fallbackAgent: 'cc-tier-standard', rules: [], probe: { cooldownMinutes: 30 }, lastProbeAt: null, lastProbeOk: null, history: [] },
      { id: 'd2', status: 'detoured', blockedAt: '2026-12-06T13:00:00.000Z', blockedAgent: 'cc-tier-standard', fallbackAgent: 'wb-tier-standard', rules: [], probe: { cooldownMinutes: 30 }, lastProbeAt: null, lastProbeOk: null, history: [] },
    ],
  }, null, 2));
  const both = await sessionLaunch(config, 'normal');
  assert.equal(both.platform, 'wb');
  assert.equal(both.quotaDetour, undefined);
  rmSync(config.root, { recursive: true, force: true });
});
