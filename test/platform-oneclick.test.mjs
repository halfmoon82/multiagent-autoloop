import { bootstrapPlatformModels } from '../scripts/bootstrap-platform-models.mjs';
// 一键配置：真实探测（分类、判定、接入方式）、第三方评分（zip 解析、缓存回退、名字匹配）、建议引擎、接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { latestPerFamily, classifyProbe, probeModel, probeAllPlatforms, runAcp, PROBE_PROMPT } from '../src/model-probe.mjs';
import { zipEntry, scoresFromCsv, matchScore, loadScores, ECI_ENTRY, ECI_CACHE_FILE } from '../src/eci-scores.mjs';
import { recommendSettings, rateLimitStats } from '../src/platform-recommend.mjs';
import { suggestionChanges } from '../public/admin-platform-models.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { listen, close } from './helpers.mjs';

// 最小 zip（单条 deflate 条目），用来验证不依赖第三方库的解包。
function makeZip(name, content) {
  const data = deflateRawSync(Buffer.from(content));
  const nameBuf = Buffer.from(name);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(data.length, 20); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(0, 42);
  const centralOffset = local.length + nameBuf.length + data.length;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + nameBuf.length, 12); end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, nameBuf, data, central, nameBuf, end]);
}
const CSV = 'Model,Display name,eci,eci_ci_low,eci_ci_high,date,Organization\n'
  + 'g,Gemini 4 Neon,171.58,1,2,2026-11-18,Google DeepMind\n'
  + 'o,Claude Opus 5.5,168.27,1,2,2026-10-01,Anthropic\n'
  + 'h,Claude Haiku 5.5,160.08,1,2,2026-10-07,Anthropic\n'
  + 'k,Kimi K3.1 Pro,160.92,1,2,2026-10-23,Moonshot\n'
  + 'd,"DeepSeek V4.1 Flash 1017",159.23,1,2,2026-10-17,DeepSeek\n';

test('每类只探最新版：去版本号与思考档位归类，Claude 别名并入带版本号的同类，default 不探', () => {
  const picks = Object.fromEntries(latestPerFamily(['default', 'opus', 'claude-opus-5-1', 'claude-opus-5-5', 'haiku', 'gemini-4-neon-high', 'gemini-4-neon', 'gemini-3-neon', 'glm-5.3', 'glm-5.4', 'glm-5.3-flash']).map(item => [item.family, item.model]));
  assert.deepEqual(picks, { opus: 'claude-opus-5-5', haiku: 'haiku', 'gemini-neon': 'gemini-4-neon', glm: 'glm-5.4', 'glm-flash': 'glm-5.3-flash' });
});

test('探测判定：回复含 OK 才算可用；额度/拒绝/地区/超时各有说明', () => {
  assert.equal(classifyProbe({ stdout: 'OK\n' }).status, 'ok');
  assert.notEqual(classifyProbe({ stdout: 'OK\n', timedOut: true }).status, 'ok');
  assert.notEqual(classifyProbe({ stdout: 'OK\n', error: new Error('early exit') }).status, 'ok');
  assert.equal(classifyProbe({ stderr: '429 额度已用尽' }).reason, '限流或额度用尽');
  assert.equal(classifyProbe({ stderr: 'stopReason=refusal' }).reason, '限流或额度用尽');
  assert.equal(classifyProbe({ stderr: 'not eligible ... not currently available in your location' }).reason, '账号或所在地区不可用');
  assert.deepEqual(classifyProbe({ timedOut: true, timeoutMs: 40000 }), { status: 'timeout', reason: '超时（40 秒）' });
  assert.match(classifyProbe({ stderr: 'boom' }).reason, /^其他：boom/);
  // ACP 通道宽判定：模型有实质回复即算可用（碳别名档不照搬固定回复，但确实在回答）；
  // 明确的错误形态（额度/地区/未登录）仍被上面的模式兜住；CLI 通道保持严格判定。
  assert.equal(classifyProbe({ stdout: 'Some lengthy model answer that ignores the fixed reply instruction.' , lenient: true }).status, 'ok');
  assert.equal(classifyProbe({ stdout: 'Some lengthy model answer', lenient: true, stderr: '429 quota exceeded' }).reason, '限流或额度用尽');
  assert.equal(classifyProbe({ stdout: 'Some lengthy model answer' }).status, 'fail', 'CLI 通道无固定回复字样仍判失败');
});

test('接入方式与派活一致：Codex 用 exec、Claude 用 -p（提示放最后）、ACP 平台走 ACP 会话；不可用平台不发请求', async () => {
  const calls = [];
  const run = async (command, args) => { calls.push(['cli', command, args]); return { stdout: 'OK' }; };
  const acp = async (command, model) => { calls.push(['acp', command, model]); return { stdout: 'OK' }; };
  const platforms = [
    { id: 'codex-full', use: 'codex', availability: 'available', executablePath: '/bin/codex', models: ['glm-5.3'] },
    { id: 'claude', use: 'claude', availability: 'available', executablePath: '/bin/claude', models: ['haiku'] },
    { id: 'antigravity', use: 'acp', availability: 'available', executablePath: '/bin/agy', acpCommand: ['/bin/agy', 'acp'], models: ['gemini-4-neon'] },
    { id: 'gone', use: 'claude', availability: 'unauthenticated', executablePath: '/bin/x', models: ['opus'] },
  ];
  const probes = await probeAllPlatforms(platforms, { run, acp });
  assert.deepEqual(calls.find(call => call[1] === '/bin/codex')[2], ['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-m', 'glm-5.3', PROBE_PROMPT]);
  assert.deepEqual(calls.find(call => call[1] === '/bin/claude')[2], ['--model', 'haiku', '-p', PROBE_PROMPT]);
  assert.deepEqual(calls.find(call => call[0] === 'acp').slice(1), [['/bin/agy', 'acp'], 'gemini-4-neon']);
  assert.equal(calls.length, 3, '未登录平台不应发请求');
  assert.deepEqual(probes.find(item => item.platformId === 'gone'), { platformId: 'gone', family: '—', model: '', status: 'fail', reason: '未登录', ms: 0, skipped: true });
  // 探测在临时空目录运行，跑完删除
  let cwd;
  await probeModel(platforms[1], 'haiku', { run: async (_c, _a, options) => { cwd = options.cwd; assert.ok(existsSync(cwd)); return { stdout: 'OK' }; } });
  assert.equal(existsSync(cwd), false);
});

test('ACP 真实探针拒绝非所选模型，并为 Antigravity 设置且读回模型与思考档', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'probe-acp-model-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fake = path.join(root, 'fake.mjs');
  writeFileSync(fake, `import readline from 'node:readline';
    const respond = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    for await (const line of readline.createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') respond(id, {});
      if (method === 'session/new') respond(id, { sessionId: 'fixture', models: { currentModelId: 'provider-default' }, configOptions: [
        { id: 'actual-model', category: 'model', options: [{ value: 'gemini-fixture' }] },
        { id: 'effort', category: 'thought_level', options: [{ value: 'high' }] },
      ] });
      if (method === 'session/set_config_option') {
        if (!['gemini-fixture', 'high'].includes(params.value)) process.exit(2);
        respond(id, { configOptions: [{ id: params.configId, currentValue: params.value }] });
      }
      if (method === 'session/prompt') {
        const update = process.argv.includes('thought-only') ? 'agent_thought_chunk' : 'agent_message_chunk';
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
          sessionId: params.sessionId, update: { sessionUpdate: update, content: { type: 'text', text: 'OK' } }
        } }));
        respond(id, { stopReason: 'end_turn' });
      }
    }
  `);
  const options = { cwd: root, timeoutMs: 5000, env: process.env, verifyBinding: true };
  const wrong = await runAcp([process.execPath, fake], 'requested-model', options);
  assert.equal(classifyProbe(wrong).status, 'fail');
  assert.equal(wrong.stdout, '', '不应向错误模型发送 prompt');
  if (process.platform === 'win32') return;
  const agy = path.join(root, 'agy');
  writeFileSync(agy, `#!/bin/sh\nexec "${process.execPath}" "${fake}"\n`, { mode: 0o700 });
  assert.equal(classifyProbe(await runAcp([agy, 'acp'], 'gemini-fixture-high', options)).status, 'ok');
  const thoughtOnly = await runAcp([process.execPath, fake, 'thought-only'], 'provider-default', options);
  assert.equal(thoughtOnly.stdout, '', '思考文本不能作为首装可用证据');
  assert.equal(classifyProbe(thoughtOnly).status, 'fail');
});

test('Codex-only 首装从原生 cache 目录获得候选，不要求显式默认或私有 models.json', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'native-codex-catalog-'));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(path.join(root, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-catalog-model' }] }));
  const { defaultCatalog } = await import('../src/platform-models.mjs');
  const calls = [];
  const probes = await probeAllPlatforms([{ id: 'agent', use: 'codex', executablePath: '/fixture/codex', availability: 'available', models: defaultCatalog.codex() }], {
    includeDefault: true, run: async (_command, args) => { calls.push(args); return { stdout: 'OK' }; },
  });
  assert.equal(calls.length, 1);
  assert.equal(probes[0]?.model, 'gpt-catalog-model');
  assert.equal(probes[0]?.status, 'ok');
});

test('评分：解 zip 读 eci 表；名字匹配忽略大小写/标点/思考档位，日期后缀可匹配，不把 K3.1 误配成 K3.1 Pro', () => {
  const scores = scoresFromCsv(zipEntry(makeZip(ECI_ENTRY, CSV), ECI_ENTRY).toString('utf8'));
  assert.equal(scores.length, 5);
  assert.equal(matchScore(scores, 'gemini-4-neon-high').eci, 171.58);
  assert.equal(matchScore(scores, 'claude-opus-5-5').name, 'Claude Opus 5.5');
  assert.equal(matchScore(scores, 'k3.1-pro').name, 'Kimi K3.1 Pro');
  assert.equal(matchScore(scores, 'deepseek-v4.1-flash').eci, 159.23);
  assert.equal(matchScore(scores, 'kimi-k3-1'), null);
  assert.equal(matchScore(scores, 'opus'), null);
  assert.throws(() => zipEntry(makeZip('other.csv', CSV), ECI_ENTRY), /没有/);
});

test('评分加载：当天缓存不重复下载；下载成功写缓存；失败退回缓存，再退回内置快照', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'eci-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root };
  const zip = makeZip(ECI_ENTRY, CSV);
  let fetches = 0;
  const ok = async () => { fetches += 1; return { ok: true, arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.length) }; };
  const fail = async () => { fetches += 1; throw new Error('offline'); };
  const snapshot = await loadScores(config, { fetchFn: fail });
  assert.equal(snapshot.source, 'snapshot');
  assert.ok(snapshot.scores.length > 100, '内置快照应可用');
  const live = await loadScores(config, { fetchFn: ok, now: () => Date.parse('2026-12-06T00:00:00Z') });
  assert.equal(live.source, 'live');
  assert.ok(existsSync(path.join(root, ECI_CACHE_FILE)));
  const before = fetches;
  assert.equal((await loadScores(config, { fetchFn: ok, now: () => Date.parse('2026-12-06T10:00:00Z') })).source, 'cache');
  assert.equal(fetches, before, '24 小时内不应再下载');
  const stale = await loadScores(config, { fetchFn: fail, now: () => Date.parse('2026-12-08T00:00:00Z') });
  assert.deepEqual([stale.source, stale.scores.length, stale.error], ['cache', 5, 'offline']);
});

const SCORES = scoresFromCsv(CSV);
const platformsFixture = () => [
  { id: 'claude', name: 'Claude Code', use: 'claude', access: 'edit', sessionCapable: true },
  { id: 'codex-full', name: 'Codex', use: 'codex', access: 'edit', sessionCapable: true },
  { id: 'antigravity', name: 'Antigravity', use: 'acp', access: 'edit', sessionCapable: true },
  { id: 'workbuddy', name: 'WorkBuddy', use: 'acp', access: 'edit', sessionCapable: true },
];
const ok = (platformId, model, ms = 5000) => ({ platformId, model, status: 'ok', ms });

test('建议：只用可用模型；没有可用模型的平台不派活且分档保持原值；审阅避开开发厂商；备用换厂商', () => {
  const current = {
    platforms: { workbuddy: { light: 'a', standard: 'b', heavy: 'c' } },
    roles: { dev: { primary: 'workbuddy', fallback: 'codex-full' }, review: { primary: 'codex-full', fallback: 'claude' }, coord: { primary: 'codex-full', fallback: 'claude' } },
    sessions: { coord: { tier: 'light' }, design: { platform: 'codex-full', tier: 'light' }, normal: { platform: 'codex-full', tier: 'light' } },
  };
  const probes = [ok('claude', 'claude-opus-5-5', 9000), ok('claude', 'claude-haiku-5-5', 8000), ok('codex-full', 'k3.1-pro', 6000), ok('codex-full', 'deepseek-v4.1-flash', 3000),
    ok('antigravity', 'gemini-4-neon', 7000), { platformId: 'workbuddy', model: 'hy4std', status: 'fail', reason: '限流或额度用尽', ms: 100 }];
  const { settings, reasons } = recommendSettings({ platforms: platformsFixture(), probes, scores: SCORES, current, stats: { workbuddy: { rateLimited: 9 } } });
  assert.deepEqual(settings.platforms.workbuddy, { light: 'a', standard: 'b', heavy: 'c' });
  assert.match(reasons['platforms.workbuddy'], /没有可用模型/);
  assert.deepEqual(settings.platforms.claude, { light: 'claude-haiku-5-5', standard: 'claude-opus-5-5', heavy: 'claude-opus-5-5' });
  assert.equal(settings.platforms['codex-full'].light, 'deepseek-v4.1-flash');
  const used = Object.values(settings.roles).flatMap(pair => [pair.primary, pair.fallback]).concat(settings.sessions.design.platform, settings.sessions.normal.platform);
  assert.ok(!used.includes('workbuddy'), '不可用平台不应被分配工作');
  assert.equal(settings.roles.dev.primary, 'codex-full', '开发取轻档最快的可写平台');
  assert.notEqual(settings.roles.review.primary, 'codex-full', '审阅应避开开发主平台的厂商');
  assert.equal(settings.roles.review.primary, 'antigravity', '避开开发厂商后评分最高');
  assert.notEqual(settings.roles.dev.fallback, settings.roles.dev.primary);
  assert.equal(settings.sessions.design.platform, 'antigravity');
  for (const key of ['roles.dev.primary', 'roles.review.primary', 'sessions.design.platform']) assert.ok(reasons[key], `${key} 必须带理由`);
});

test('建议：当前设置仍可用且评分差在 5% 内就保留，理由写明「保留」', () => {
  const probes = [ok('claude', 'claude-opus-5-5'), ok('antigravity', 'gemini-4-neon')];
  const current = { roles: {}, sessions: { design: { platform: 'claude', tier: 'heavy' } } };
  const { settings, reasons } = recommendSettings({ platforms: platformsFixture().slice(0, 3), probes, scores: SCORES, current });
  assert.equal(settings.sessions.design.platform, 'claude');
  assert.match(reasons['sessions.design.platform'], /^保留 Claude Code/);
});

test('只实测通过一个模型时，所有工作和三档使用它，不绕行到失败平台', () => {
  const input = {
    platforms: platformsFixture(),
    probes: [ok('claude', 'claude-sonnet-5-5')],
    current: {
      platforms: { 'codex-full': { light: 'a', standard: 'b', heavy: 'c' } },
      sessions: { normal: { platform: 'codex-full', tier: 'standard', fallback: 'workbuddy' } },
    },
  };
  const { settings } = recommendSettings({ ...input, firstInstall: true });
  assert.deepEqual(settings.platforms.claude, Object.fromEntries(['light', 'standard', 'heavy'].map(tier => [tier, 'claude-sonnet-5-5'])));
  for (const role of ['dev', 'review', 'coord']) assert.deepEqual(settings.roles[role], { primary: 'claude', fallback: '' });
  for (const kind of ['normal', 'design']) {
    assert.equal(settings.sessions[kind].platform, 'claude');
    assert.equal(settings.sessions[kind].fallback, '');
  }
  const existing = recommendSettings(input).settings;
  for (const role of ['dev', 'review', 'coord']) assert.equal(existing.roles[role].fallback, 'codex-full');
  assert.equal(Object.hasOwn(existing.sessions.normal, 'fallback'), false);
});

test('近 14 天限流统计：分档执行者归到平台，过期记录不计', () => {
  const now = () => Date.parse('2026-12-06T00:00:00Z');
  const stats = rateLimitStats([
    { blockedAgent: 'workbuddy-tier-light', blockedAt: '2026-12-05T00:00:00Z' },
    { blockedAgent: 'workbuddy', blockedAt: '2026-12-01T00:00:00Z' },
    { blockedAgent: 'claude', blockedAt: '2026-11-01T00:00:00Z' },
  ], { now });
  assert.deepEqual(stats, { workbuddy: { rateLimited: 2 } });
});

test('页面对比：只标出与草稿不同的格子，带原值与理由', () => {
  const draft = { platforms: { claude: { light: 'haiku', standard: 'sonnet', heavy: 'opus' } }, roles: { dev: { primary: 'claude', fallback: 'codex-full' } }, sessions: { design: { platform: 'claude', tier: 'heavy' } } };
  const marks = suggestionChanges(draft, { platforms: { claude: { light: 'haiku', standard: 'sonnet', heavy: 'claude-opus-5-5' } }, roles: { dev: { primary: 'antigravity', fallback: 'codex-full' } }, sessions: { design: { platform: 'claude', tier: 'heavy' } } }, { 'platforms.claude.heavy': '评分最高' });
  assert.deepEqual(marks['platforms.claude.heavy'], { changed: true, was: 'opus', why: '评分最高' });
  assert.equal(marks['platforms.claude.light'].changed, false);
  assert.equal(marks['roles.dev.primary'].changed, true);
  assert.equal(Object.values(marks).filter(mark => mark.changed).length, 2);
});

test('接口：POST 开工回 202，GET 轮询取探测结果、评分来源与建议，不写配置', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'oneclick-api-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const rulesFile = path.join(root, 'rules.json');
  const rules = { sources: { local: { name: 'local' } }, agents: { claude: { name: 'Claude Code', worker: 'w', use: 'claude', access: 'full' }, 'codex-full': { name: 'Codex', worker: 'w', use: 'codex', access: 'full' } }, rules: [] };
  writeFileSync(rulesFile, JSON.stringify(rules));
  const calls = [];
  const fake = async (command, args) => { calls.push(args); return { stdout: 'OK' }; };
  const config = {
    root, rulesFile, host: '127.0.0.1', hubUrl: 'http://127.0.0.1:1', ownerKey: 'k',
    platformCatalog: { claude: () => ['claude-opus-5-5', 'claude-haiku-5-5'], codex: () => ['k3.1-pro'], acp: () => [] },
    modelProbeOptions: { run: fake, acp: fake },
    scoreOptions: { fetchFn: async () => { throw new Error('offline'); } },
  };
  const server = createConsoleServer(config);
  const url = await listen(server); t.after(() => close(server));
  const post = await fetch(`${url}/api/admin/platform-models/probe`, { method: 'POST', headers: { origin: url, 'x-console-request': '1', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(post.status, 202, 'POST 只开工，应立即返回');
  assert.equal((await post.json()).status, 'running');
  // 进行中重复开工复用同一轮，不另起探测。
  const again = await fetch(`${url}/api/admin/platform-models/probe`, { method: 'POST', headers: { origin: url, 'x-console-request': '1', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(again.status, 202);
  let body = null;
  for (let i = 0; i < 100; i += 1) {
    const poll = await fetch(`${url}/api/admin/platform-models/probe`, { headers: { origin: url, 'x-console-request': '1' } });
    assert.equal(poll.status, 200);
    const doc = await poll.json();
    if (doc.status === 'done') { body = doc.result; break; }
    assert.equal(doc.status, 'running');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(body, '轮询应拿到探测结果');
  assert.equal(body.scores.source, 'snapshot');
  assert.match(body.scores.attribution.text, /Epoch AI/);
  assert.ok(Array.isArray(body.probes));
  assert.ok(body.suggestion?.settings?.roles && body.suggestion.reasons);
  assert.equal(readFileSync(rulesFile, 'utf8'), JSON.stringify(rules), '探测不应改动 rules.json');
  assert.equal(existsSync(path.join(root, 'platform-models.json')), false, '探测不应保存设置');
  // 完成后 GET 直接返回最近一轮结果；从未探测过的控制台给 409。
  const cached = await fetch(`${url}/api/admin/platform-models/probe`, { headers: { origin: url, 'x-console-request': '1' } });
  assert.equal(cached.status, 200);
  assert.equal((await cached.json()).status, 'done');
});

test('安装引导：只探测选定平台，零可用不写配置，单模型自动保存并回读', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'platform-bootstrap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rulesFile = path.join(root, 'rules.json');
  const wrapper = path.join(root, 'claude');
  const fakeToken = 'fixture-credential-print-check';
  const settingsArgument = JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: fakeToken } });
  writeFileSync(wrapper, `#!/bin/sh\ncase "$1" in auth) echo '{"loggedIn":false}';; *) echo fake-claude;; esac\n`, { mode: 0o700 });
  const codex = path.join(root, 'codex');
  writeFileSync(codex, '#!/bin/sh\necho "Logged in"\n', { mode: 0o700 });
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: {} }, rules: [],
    agents: {
      claude: { name: 'Claude Code', worker: 'w', use: 'claude', access: 'edit', program: wrapper, command: [wrapper, '--settings', settingsArgument, '--model', 'claude-sonnet-5-5'] },
      codex: { name: 'Codex', worker: 'w', use: 'codex', access: 'edit', program: codex },
    },
  }));
  const calls = [];
  let available = false;
  const server = createConsoleServer({
    root, rulesFile, host: '127.0.0.1', hubUrl: 'http://127.0.0.1:1', ownerKey: 'k',
    platformCatalog: { claude: () => ['claude-sonnet-5-5'], codex: () => ['gpt-example'] },
    platformCheck: async () => {},
    modelProbeOptions: { run: async (command, args) => { calls.push({ command, args }); return available ? { stdout: 'OK' } : { error: new Error(args.join(' ')), stderr: settingsArgument }; } },
    scoreOptions: { fetchFn: async () => { throw new Error('offline'); } },
  });
  const url = await listen(server);
  t.after(() => close(server));
  const run = () => bootstrapPlatformModels(url, ['claude'], { wait: () => new Promise(resolve => setTimeout(resolve, 20)) });
  assert.equal((await run()).status, 'needs-platform');
  const publicSettings = await fetch(`${url}/api/admin/platform-models`).then(response => response.text());
  assert.equal(publicSettings.includes(fakeToken), false);
  const cached = await fetch(`${url}/api/admin/platform-models/probe`).then(response => response.text());
  assert.equal(cached.includes(fakeToken), false);
  assert.match(cached, /探测进程失败或未返回有效回复/);
  assert.equal(calls.length, 1, '带登记 provider 的平台不被默认登录检查跳过');
  assert.equal(existsSync(path.join(root, 'platform-models.json')), false);
  available = true;
  const result = await run();
  assert.equal(result.status, 'configured');
  assert.deepEqual(result.platforms, { claude: { light: 'claude-sonnet-5-5', standard: 'claude-sonnet-5-5', heavy: 'claude-sonnet-5-5' } });
  assert.deepEqual(result.roles.coord, { primary: 'claude', fallback: 'claude' });
  assert.deepEqual(calls.map(call => call.command), [wrapper, wrapper]);
  assert.deepEqual(calls[1].args, ['--settings', settingsArgument, '--model', 'claude-sonnet-5-5', '-p', PROBE_PROMPT]);
  assert.equal((await run()).status, 'existing');
  assert.equal(calls.length, 2);
});

test('接口：探测中途失败返回 failed 而非击落进程或回吐旧结果，恢复后重试可成功', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'oneclick-fail-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const rulesFile = path.join(root, 'rules.json');
  const rules = { sources: { local: { name: 'local' } }, agents: { claude: { name: 'Claude Code', worker: 'w', use: 'claude', access: 'full' } }, rules: [] };
  const goodRules = JSON.stringify(rules);
  writeFileSync(rulesFile, goodRules);
  const fake = async () => ({ stdout: 'OK' });
  const config = {
    root, rulesFile, host: '127.0.0.1', hubUrl: 'http://127.0.0.1:1', ownerKey: 'k',
    platformCatalog: { claude: () => ['claude-opus-5-5'], codex: () => [], acp: () => [] },
    modelProbeOptions: { run: fake, acp: fake },
    scoreOptions: { fetchFn: async () => { throw new Error('offline'); } },
  };
  const server = createConsoleServer(config);
  const url = await listen(server); t.after(() => close(server));
  const headers = { origin: url, 'x-console-request': '1', 'content-type': 'application/json' };
  const post = () => fetch(`${url}/api/admin/platform-models/probe`, { method: 'POST', headers, body: '{}' });
  const pollUntilSettled = async () => {
    for (let i = 0; i < 100; i += 1) {
      const poll = await fetch(`${url}/api/admin/platform-models/probe`, { headers });
      assert.equal(poll.status, 200);
      const doc = await poll.json();
      if (doc.status !== 'running') return doc;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('探测应在限定轮询内结束');
  };

  writeFileSync(rulesFile, '{ broken json');
  assert.equal((await post()).status, 202, '探测配置损坏也应先接受后台任务');
  const failed = await pollUntilSettled();
  assert.equal(failed.status, 'failed');
  assert.ok(failed.error, '失败状态必须带错误原因');
  // 控制台进程仍存活：修好 rules.json 后重新探测能成功。
  writeFileSync(rulesFile, goodRules);
  assert.equal((await post()).status, 202);
  const recovered = await pollUntilSettled();
  assert.equal(recovered.status, 'done');
  assert.ok(recovered.result?.suggestion?.settings);

  // 已有成功结果后再失败：不能回吐上一轮 done 冒充新结果。
  writeFileSync(rulesFile, '{ broken again');
  assert.equal((await post()).status, 202);
  const failedAfterSuccess = await pollUntilSettled();
  assert.equal(failedAfterSuccess.status, 'failed');
  assert.equal(failedAfterSuccess.result, undefined);
  assert.ok(failedAfterSuccess.error);
  writeFileSync(rulesFile, goodRules);
  assert.equal((await fetch(`${url}/api/rules`, { headers })).status, 200, '失败后控制台其他接口照常服务');
});
