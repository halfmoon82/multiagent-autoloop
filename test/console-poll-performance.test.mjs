import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import inspector from 'node:inspector/promises';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createConsoleServer } from '../src/server.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { createRunStore, buildGrantRecord, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';
import { SessionArchive } from '../src/session-archive.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createProjectionCache } from '../src/hub-state-cache.mjs';
import { resetHubStateCache } from '../src/hub.mjs';
import { buildDagRingView, selectRing, buildNodeDetailView } from '../mobile/src/features/dag-ring/index.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

function rawGet(baseUrl, pathname, headers = {}) {
  const target = new URL(pathname, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: 'GET',
      headers,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

function seedFiftyByTwentyFixture(baseDir) {
  const root = path.join(baseDir, 'home');
  const dagDir = path.join(root, 'dag-runs');
  mkdirSync(dagDir, { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    rules: [],
    agents: { 'codex-tier-heavy': { use: 'acp', command: ['codex', '--model', 'gpt-5.4'] } },
    sources: {},
  }));

  const nodes = Array.from({ length: 20 }, (_, i) => ({
    id: `node-${i + 1}`,
    title: `业务节点 ${i + 1}`,
    depends_on: i === 0 ? [] : [`node-${i}`],
    ...(i === 19 ? { integration_review: true } : {}),
    contract: {
      input: `Spec §${i + 1} 输入说明：`.padEnd(360, '甲'),
      output: `节点 ${i + 1} 输出交付物与接口约定：`.padEnd(420, '乙'),
      error_behavior: `节点 ${i + 1} 异常与回退边界：`.padEnd(320, '丙'),
      acceptance_example: `节点 ${i + 1} 验收命令与断言：`.padEnd(340, '丁'),
      files: i === 19 ? [] : [`src/mod-${i + 1}.mjs`, `src/helper-${i + 1}.mjs`, `test/mod-${i + 1}.test.mjs`],
    },
  }));

  const rootIds = [];
  const sampleNodeRuns = [];
  for (let r = 0; r < 50; r++) {
    const planIndex = r % 10;
    const project = path.join(baseDir, 'projects', `proj-${planIndex % 5}`);
    const planId = `plan-${planIndex}`;
    const planDigest = String(r).padStart(64, 'a');
    const remoteUrl = `https://github.com/example/proj-${planIndex % 5}.git`;
    const grant = buildGrantRecord({ project, remoteUrl, planDigest, confirmedActionIds: [...ALLOWED_ACTIONS] });
    const rootId = `dagrun-root-${String(r).padStart(3, '0')}`;
    rootIds.push(rootId);
    const terminal = r < 48;
    const prs = [];
    const pubNodes = {};
    for (let n = 0; n < 20; n++) {
      const nodeId = `node-${n + 1}`;
      const nrId = `dagrun-node-${String(r).padStart(3, '0')}-${String(n).padStart(2, '0')}`;
      if (r === 49 && n === 19) sampleNodeRuns.push(nrId);
      writeFileSync(path.join(dagDir, `${nrId}.json`), JSON.stringify({
        schema: 2, runId: nrId, rootRunId: rootId, project, planId, planDigest,
        nodeId, role: 'dev', generation: 1, attempt: 1, status: 'done', slot: null, failures: 0, outcome: 'done',
        createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:10:00Z',
        authorizationSnapshot: grant, hub: { hubRun: r * 20 + n + 1 },
      }));
      pubNodes[nodeId] = { state: terminal || n < 10 ? 'accepted' : 'dev', slot: (n % 5) + 1, branch: `feat/${nodeId}`, mergeCommit: 'a'.repeat(40) };
      prs.push({ nodeId, prUrl: `https://github.com/example/proj-${planIndex % 5}/pull/${n + 1}`, state: 'merged', mergeCommit: 'a'.repeat(40), mergedAt: '2026-12-12T00:10:00Z' });
    }
    writeFileSync(path.join(dagDir, `${rootId}.json`), JSON.stringify({
      schema: 2, runId: rootId, project, planId, planDigest,
      nodeId: ROOT_NODE, role: 'dev', generation: 1, attempt: 1,
      status: terminal ? 'done' : 'running', slot: null, failures: 0, outcome: terminal ? 'done' : null,
      prs, nodes, publish: { nodes: pubNodes }, remoteUrl,
      createdAt: `2026-12-12T00:${String(r).padStart(2, '0')}:00Z`,
      updatedAt: `2026-12-12T01:${String(r).padStart(2, '0')}:00Z`,
      finishedAt: terminal ? '2026-12-12T01:30:00Z' : null,
      authorizationSnapshot: grant,
    }));
  }

  return { root, dagDir, rulesFile, rootIds, nodes, targetNodeRunId: sampleNodeRuns[0] };
}

test('#909 50 run×20 nodeRun 三客户端 6 轮轮询：未变化零重复全量解析序列化、条件 304/无条件 200+jsonBuffer、默认列表减重 ≥70%、tick 延迟 ≤ 间隔两倍、源变化与损坏即刻响应', async t => {
  resetHubStateCache();
  const baseDir = mkdtempSync(path.join(tmpdir(), 'poll-perf-'));
  t.after(() => { resetHubStateCache(); rmSync(baseDir, { recursive: true, force: true }); });

  const fixture = seedFiftyByTwentyFixture(baseDir);
  const store = createRunStore({ directory: fixture.dagDir });
  const archive = new SessionArchive(fixture.root);
  for (let s = 0; s < 16; s++) {
    const id = `${String(s).padStart(8, '0')}-0000-4000-8000-000000000000`;
    await archive.save({
      id, kind: 'scheduling', project: path.join(baseDir, 'projects', `proj-${s}`),
      prompt: '推进调度任务'.padEnd(360, '戊'),
      messages: Array.from({ length: 24 }, (_, m) => ({ role: m % 2 ? 'agent' : 'user', text: `消息 ${m} `.padEnd(400, '己'), at: '2026-12-12T00:00:00Z' })),
      createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T01:00:00Z', endStatus: 'closed',
    });
  }

  const hubRuns = Array.from({ length: 60 }, (_, i) => ({
    id: 941 + i, agent: 'codex-tier-heavy', state: 'done',
    finishedAt: '2026-12-12T01:00:00Z', usage: { input: 100, output: 20, cost: 0.01 },
  }));
  const hub = await fakeHub((req, res) => json(res, { runs: hubRuns, cards: [], lines: [], nextBefore: null }));
  const deviceAuth = createDeviceStore({ file: path.join(fixture.root, 'device-auth.json') });
  const mobileDevice = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Phone', platform: 'Android' });
  const macDevice = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Mac', platform: 'macOS' });

  const clock = { now: Date.now() };
  const dagService = createDagService({ root: fixture.root, store, now: () => clock.now });
  const sessions = {
    archive,
    async list() { return []; },
    async listArchived() { const { sessions: list } = await archive.loadAllDetailed(); return list; },
    dispose() {},
  };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root: fixture.root,
    rulesFile: fixture.rulesFile, deviceAuth, dagService, dagEnrichNow: () => clock.now,
  }, sessions);
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  // 1. 验证默认列表较完整列表字节减少 >= 70%，且详情接口保持完整
  const fullRes = await rawGet(url, '/api/dag-runs?full=1');
  assert.equal(fullRes.status, 200);
  const slimInitial = await rawGet(url, '/api/dag-runs');
  assert.equal(slimInitial.status, 200);
  const reduction = 1 - slimInitial.body.byteLength / fullRes.body.byteLength;
  assert.ok(reduction >= 0.70, `默认列表字节减少应 >=70%，实测 ${(reduction * 100).toFixed(1)}% (${fullRes.body.byteLength} -> ${slimInitial.body.byteLength})`);

  // 验证手机 App 经 /api/mobile/api/dag-runs（无 full=1）读取在途环与已归档环时，节点契约四段与 files 完整无截断
  const mobileInitial = await rawGet(url, '/api/mobile/api/dag-runs', { 'x-device-token': mobileDevice.deviceToken });
  assert.equal(mobileInitial.status, 200);
  const mobileRuns = JSON.parse(mobileInitial.body.toString('utf8')).runs;
  const appRingView = buildDagRingView({ available: { 'dag-runs': true }, errors: {}, dagRuns: mobileRuns });
  assert.equal(appRingView.rings.items.length, 2);
  assert.equal(appRingView.rings.archived.length, 8);
  for (const ringEntry of [appRingView.rings.items[0], appRingView.rings.archived[0]]) {
    const selected = selectRing(appRingView, ringEntry.taskId).selected;
    const detail0 = buildNodeDetailView(selected.nodes[0]);
    assert.equal(detail0.contract.find(row => row.key === 'input')?.value, fixture.nodes[0].contract.input);
    assert.equal(detail0.contract.find(row => row.key === 'output')?.value, fixture.nodes[0].contract.output);
    assert.equal(detail0.contract.find(row => row.key === 'error_behavior')?.value, fixture.nodes[0].contract.error_behavior);
    assert.equal(detail0.contract.find(row => row.key === 'acceptance_example')?.value, fixture.nodes[0].contract.acceptance_example);
    assert.deepEqual(selected.nodes[0].contract.files, fixture.nodes[0].contract.files);
  }

  const detailRes = await rawGet(url, `/api/dag-runs/${fixture.rootIds[0]}`);
  assert.equal(detailRes.status, 200);
  const detailPayload = JSON.parse(detailRes.body.toString('utf8'));
  assert.equal(detailPayload.run.nodes.length, 20, '详情接口仍返回完整 20 节点契约');
  assert.equal(detailPayload.nodeRuns.length, 20);

  // 暖热首轮缓存（同时验证并发 miss 合并：三端同时请求只构建与序列化一次）
  const [warmArchives, warmStates] = await Promise.all([
    Promise.all([
      rawGet(url, '/api/session-archives'),
      rawGet(url, '/api/mobile/api/session-archives', { 'x-device-token': mobileDevice.deviceToken }),
      rawGet(url, '/api/mobile/api/session-archives', { 'x-device-token': macDevice.deviceToken }),
    ]),
    Promise.all([
      rawGet(url, '/api/state'),
      rawGet(url, '/api/mobile/api/state', { 'x-device-token': mobileDevice.deviceToken }),
    ]),
  ]);
  assert.ok(warmArchives.every(r => r.status === 200 && r.headers.etag === warmArchives[0].headers.etag));
  assert.ok(warmStates.every(r => r.status === 200 && r.headers.etag === warmStates[0].headers.etag));
  const dagEtag = slimInitial.headers.etag;
  const detailEtag = detailRes.headers.etag;
  const archiveEtag = warmArchives[0].headers.etag;
  const stateEtag = warmStates[0].headers.etag;
  assert.ok(dagEtag && detailEtag && archiveEtag && stateEtag, '列表、详情、归档与状态响应均带 ETag');

  // 2. 模拟三客户端每 10 秒轮询 6 轮（推进逻辑时钟 10_000ms/轮，跨越 18s enrich TTL 周期）
  const tickIntervalMs = 200;
  let maxTickElapsedMs = 0;
  let lastTickAt = performance.now();
  const ticker = setInterval(() => {
    const now = performance.now();
    const elapsed = now - lastTickAt;
    if (elapsed > maxTickElapsedMs) maxTickElapsedMs = elapsed;
    lastTickAt = now;
  }, tickIntervalMs);

  const origParse = JSON.parse;
  const origStringify = JSON.stringify;
  let diskProjectionParses = 0;
  let largeStringifies = 0;
  JSON.parse = (text, ...rest) => {
    if (typeof text === 'string' && (text.includes('"authorizationSnapshot"') || text.includes('"taskTitleLocked"'))) {
      diskProjectionParses += 1;
    }
    return origParse(text, ...rest);
  };
  JSON.stringify = (value, ...rest) => {
    const out = origStringify(value, ...rest);
    if (typeof out === 'string' && out.length > 50_000) largeStringifies += 1;
    return out;
  };

  const profiler = new inspector.Session();
  profiler.connect();
  await profiler.post('Profiler.enable');
  await profiler.post('Profiler.start');
  let profile = null;

  try {
    lastTickAt = performance.now();
    for (let round = 0; round < 6; round++) {
      clock.now += 10_000;
      const [webDag, mobileDag, condDag, webArch, condArch, webState, condState, condDetail] = await Promise.all([
        // 客户端 1（网页，无 If-None-Match）：必须 200 + 非空合法 JSONBuffer
        rawGet(url, '/api/dag-runs'),
        // 客户端 2（手机 App，无 If-None-Match）：必须 200 + 非空合法 JSONBuffer
        rawGet(url, '/api/mobile/api/dag-runs', { 'x-device-token': mobileDevice.deviceToken }),
        // 客户端 3（带匹配 If-None-Match）：必须 304 + 空体
        rawGet(url, '/api/mobile/api/dag-runs', { 'x-device-token': macDevice.deviceToken, 'if-none-match': dagEtag }),
        rawGet(url, '/api/session-archives'),
        rawGet(url, '/api/session-archives', { 'if-none-match': archiveEtag }),
        rawGet(url, '/api/state'),
        rawGet(url, '/api/state', { 'if-none-match': stateEtag }),
        rawGet(url, `/api/dag-runs/${fixture.rootIds[0]}`, { 'if-none-match': detailEtag }),
      ]);
      assert.equal(webDag.status, 200);
      assert.equal(webDag.body.byteLength, slimInitial.body.byteLength, '无 If-None-Match 客户端始终拿到完整 jsonBuffer');
      assert.equal(mobileDag.status, 200);
      assert.equal(mobileDag.body.byteLength, slimInitial.body.byteLength);
      assert.equal(condDag.status, 304);
      assert.equal(condDag.body.byteLength, 0);
      assert.equal(webArch.status, 200);
      assert.equal(webArch.body.byteLength, warmArchives[0].body.byteLength);
      assert.equal(condArch.status, 304);
      assert.equal(condArch.body.byteLength, 0);
      assert.equal(webState.status, 200);
      assert.equal(condState.status, 304);
      assert.equal(condState.body.byteLength, 0);
      assert.equal(condDetail.status, 304);
      assert.equal(condDetail.body.byteLength, 0);
      await new Promise(resolve => setTimeout(resolve, tickIntervalMs + 10));
    }
    clearInterval(ticker);
    ({ profile } = await profiler.post('Profiler.stop'));
  } finally {
    clearInterval(ticker);
    profiler.disconnect();
    JSON.parse = origParse;
    JSON.stringify = origStringify;
  }

  assert.ok(Array.isArray(profile?.nodes) && profile.nodes.length > 0, '保留 JS CPU profile 采样证据');
  assert.equal(diskProjectionParses, 0, `未变化 6 轮轮询应零重复磁盘投影 JSON.parse，实测 ${diskProjectionParses}`);
  assert.equal(largeStringifies, 0, `未变化 6 轮轮询应零重复全量列表 JSON.stringify，实测 ${largeStringifies}`);
  assert.ok(maxTickElapsedMs <= tickIntervalMs * 2, `推进心跳最大 tick 周期应 <= 配置间隔两倍 (${tickIntervalMs * 2}ms)，实测 ${maxTickElapsedMs.toFixed(2)}ms`);
  const jsonProfileHits = profile.nodes
    .filter(n => /^(parse|stringify)$/.test(n.callFrame?.functionName || ''))
    .reduce((sum, n) => sum + (n.hitCount || 0), 0);
  t.diagnostic(`#909 evidence: payload ${fullRes.body.byteLength}B -> ${slimInitial.body.byteLength}B (-${(reduction * 100).toFixed(1)}%), 6-round diskParses=${diskProjectionParses} (cold baseline=1066/scan), largeStringifies=${largeStringifies}, cpuProfileNodes=${profile.nodes.length} jsonHits=${jsonProfileHits}, maxTick=${maxTickElapsedMs.toFixed(2)}ms/${tickIntervalMs}ms`);

  // 3. 源变化立即可见：修改 1 个根 run 状态，旧 ETag 立即失效返回 200 + 新 ETag
  await new Promise(resolve => setTimeout(resolve, 5));
  store.updateRun(fixture.rootIds[49], { publish: { cancelRequested: true } });
  const afterChange = await rawGet(url, '/api/dag-runs', { 'if-none-match': dagEtag });
  assert.equal(afterChange.status, 200, '源变化后下次读取立即可见，旧 ETag 不再 304');
  assert.notEqual(afterChange.headers.etag, dagEtag);
  const changedRuns = JSON.parse(afterChange.body.toString('utf8')).runs;
  assert.equal(changedRuns.length, 50);

  // 4. 源损坏如实报错：损坏 1 个 run 文件，即便带最新 ETag 也返回 502，绝不拿旧缓存掩盖
  writeFileSync(path.join(fixture.dagDir, `${fixture.targetNodeRunId}.json`), '{corrupt-run');
  const afterCorrupt = await rawGet(url, '/api/dag-runs', { 'if-none-match': afterChange.headers.etag });
  assert.equal(afterCorrupt.status, 502, '源损坏必须如实报错，不拿旧缓存掩盖');
});

test('#909 异步移动网关写请求进行中并发读取不会污染投影缓存，且终态节点缺失 Hub 轮次不永久锁死详情缓存', async t => {
  resetHubStateCache();
  const baseDir = mkdtempSync(path.join(tmpdir(), 'poll-edge-'));
  t.after(() => { resetHubStateCache(); rmSync(baseDir, { recursive: true, force: true }); });

  const root = path.join(baseDir, 'home');
  const dagDir = path.join(root, 'dag-runs');
  mkdirSync(dagDir, { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ rules: [], agents: { 'codex-tier-heavy': { use: 'codex' } }, sources: {} }));

  const store = createRunStore({ directory: dagDir });
  const rootRun = store.createRun({
    project: '/work/proj-edge', planId: 'plan-edge', planDigest: 'e'.repeat(64),
    nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS],
    nodes: [{ id: 'n1', title: '节点 1', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/n1.mjs'] } }],
  });
  let nr = store.createNodeRun(rootRun.runId, { nodeId: 'n1', role: 'dev' });
  nr = store.claim(nr.runId, { slot: 1 });
  nr = store.advance(nr.runId, { advanceId: nr.expectedAdvanceId, runId: nr.runId, nodeId: 'n1', role: 'dev', generation: 1, attempt: 1, outcome: 'done' }).run || store.getRun(nr.runId);
  store.updateRun(nr.runId, { hub: { hubRun: 777 } });
  writeFileSync(path.join(dagDir, `${rootRun.runId}.json`), JSON.stringify({
    ...store.getRun(rootRun.runId),
    status: 'done',
    outcome: 'done',
    finishedAt: '2026-12-12T02:00:00Z',
  }));

  const hubRuns = [{ id: 777, agent: 'codex-tier-heavy', state: 'running', usage: { input: 20, output: 0, cost: 0.01 } }];
  let cards = [{ id: 88, kind: 'question', state: 'open', title: '确认？', options: ['继续', '暂停'] }];
  const hub = await fakeHub((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/cards/88/answer') {
      cards = [];
      return json(res, { ok: true });
    }
    return json(res, { runs: hubRuns, cards, lines: [], nextBefore: null });
  });

  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const mobile = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Phone', platform: 'Android' });
  const dagService = createDagService({ root, store });
  const pollProjectionCache = createProjectionCache({ maxEntries: 32 });
  const prevCacheMs = process.env.HUB_STATE_CACHE_MS;
  process.env.HUB_STATE_CACHE_MS = '0';
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root, rulesFile,
    deviceAuth, dagService, pollProjectionCache, dagHubPageCacheMs: 0,
  }, false);
  const url = await listen(server);
  t.after(async () => {
    if (prevCacheMs === undefined) delete process.env.HUB_STATE_CACHE_MS;
    else process.env.HUB_STATE_CACHE_MS = prevCacheMs;
    await close(server);
    await close(hub.server);
  });

  // 1) 节点 run 已终态但关联的 Hub run=777 仍在途时，不得提前锁死详情缓存
  const beforeHubRun = await rawGet(url, `/api/dag-runs/${rootRun.runId}`);
  assert.equal(beforeHubRun.status, 200);
  assert.equal(JSON.parse(beforeHubRun.body.toString('utf8')).nodeRuns[0].usage?.cost, 0.01);

  hubRuns[0] = { id: 777, agent: 'codex-tier-heavy', state: 'done', finishedAt: '2026-12-12T02:00:00Z', usage: { input: 320, output: 80, cost: 0.12 } };
  const afterHubRun = await rawGet(url, `/api/dag-runs/${rootRun.runId}`, { 'if-none-match': beforeHubRun.headers.etag });
  assert.equal(afterHubRun.status, 200, 'Hub 轮次进入终态并更新最终用量后详情必须立即生效');
  assert.equal(JSON.parse(afterHubRun.body.toString('utf8')).nodeRuns[0].usage?.cost, 0.12);

  // 2) 慢速分块发送移动网关 POST 写请求，中途并发 GET 读缓存，写完成后旧缓存必须被失效
  const target = new URL('/api/mobile/cards/88/answer', url);
  const writeDone = new Promise((resolve, reject) => {
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'POST',
      headers: {
        origin: target.origin,
        'x-forwarded-proto': 'https',
        'x-console-request': '1',
        'x-device-token': mobile.deviceToken,
        'content-type': 'application/json',
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.write('{"cho');
    setTimeout(async () => {
      // 写请求尚未发完 body 时，并发 GET 会建立写期间缓存（cards 长度 1）
      const midRead = await rawGet(url, '/api/state');
      assert.equal(JSON.parse(midRead.body.toString('utf8')).cards.length, 1);
      assert.ok(pollProjectionCache.get('state'), '在途写期间并发 GET 曾填充缓存');
      req.end('ice":0}');
    }, 25);
  });
  const writeRes = await writeDone;
  assert.equal(writeRes.status, 200);
  assert.equal(pollProjectionCache.get('state'), undefined, '异步移动写响应 finish 时必须清空写期间残留的投影缓存');
  const postWriteState = await rawGet(url, '/api/state');
  assert.equal(JSON.parse(postWriteState.body.toString('utf8')).cards.length, 0, '移动写请求响应完成后立即读到最新状态');

  // 3) 终态节点关联的 Hub 轮次暂未出现在中台（如中台首页瞬时不可达或轮次尚未落库）时，不得锁死 term 详情缓存
  const rootMissing = store.createRun({
    project: '/work/proj-missing-hub', planId: 'plan-missing', planDigest: 'd'.repeat(64),
    nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS],
    nodes: [{ id: 'm1', title: '节点 M1', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/m1.mjs'] } }],
  });
  let nrMissing = store.createNodeRun(rootMissing.runId, { nodeId: 'm1', role: 'dev' });
  nrMissing = store.claim(nrMissing.runId, { slot: 1 });
  nrMissing = store.advance(nrMissing.runId, { advanceId: nrMissing.expectedAdvanceId, runId: nrMissing.runId, nodeId: 'm1', role: 'dev', generation: 1, attempt: 1, outcome: 'done' }).run || store.getRun(nrMissing.runId);
  store.updateRun(nrMissing.runId, { hub: { hubRun: 778 } });
  writeFileSync(path.join(dagDir, `${rootMissing.runId}.json`), JSON.stringify({
    ...store.getRun(rootMissing.runId),
    status: 'done',
    outcome: 'done',
    finishedAt: '2026-12-12T02:10:00Z',
  }));

  const detailBeforeAppear = await rawGet(url, `/api/dag-runs/${rootMissing.runId}`);
  assert.equal(detailBeforeAppear.status, 200);
  assert.equal(JSON.parse(detailBeforeAppear.body.toString('utf8')).nodeRuns[0].usage?.cost, undefined);

  hubRuns.push({ id: 778, agent: 'codex-tier-heavy', state: 'done', finishedAt: '2026-12-12T02:10:00Z', usage: { input: 500, output: 100, cost: 0.35 } });
  const detailAfterAppear = await rawGet(url, `/api/dag-runs/${rootMissing.runId}`, { 'if-none-match': detailBeforeAppear.headers.etag });
  assert.equal(detailAfterAppear.status, 200, '缺失的 Hub 轮次后续出现时详情缓存必须更新，不得永久卡在未上报');
  assert.equal(JSON.parse(detailAfterAppear.body.toString('utf8')).nodeRuns[0].usage?.cost, 0.35);

  // 4) GET /api/dag-runs?full=1 的签名必须感知完整 ring 变化（即使 slimDagRing 文本四舍五入后未变）
  const activeClock = { now: Date.now() };
  const activeDagService = createDagService({ root, store, now: () => activeClock.now });
  const serverFull = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root, rulesFile,
    deviceAuth, dagService: activeDagService, dagHubPageCacheMs: 0, dagEnrichCacheMs: 10, dagEnrichNow: () => activeClock.now,
  }, false);
  const urlFull = await listen(serverFull);
  t.after(() => close(serverFull));

  const rootActive = store.createRun({
    project: '/work/proj-full-sig', planId: 'plan-full', planDigest: 'c'.repeat(64),
    nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS],
    nodes: [{ id: 'f1', title: '节点 F1', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/f1.mjs'] } }],
  });
  const nrActive = store.createNodeRun(rootActive.runId, { nodeId: 'f1', role: 'dev' });
  store.updateRun(nrActive.runId, { hub: { hubRun: 779 } });
  hubRuns.push({ id: 779, agent: 'codex-tier-heavy', state: 'running', usage: { input: 100, output: 20, cost: 0.011 } });

  const full1 = await rawGet(urlFull, '/api/dag-runs?full=1');
  assert.equal(full1.status, 200);
  const fullRun1 = JSON.parse(full1.body.toString('utf8')).runs.find(r => r.runId === rootActive.runId);
  assert.equal(fullRun1.mobileSummary.ring.summary.usage.cost, 0.011);

  // cost 从 0.011 变为 0.014：formatUsage 四舍五入同为 "$0.01"（slimPreview 不变），但 full=1 的 summary.usage.cost 已变
  const idx779 = hubRuns.findIndex(r => r.id === 779);
  hubRuns[idx779] = { id: 779, agent: 'codex-tier-heavy', state: 'running', usage: { input: 100, output: 20, cost: 0.014 } };
  activeClock.now += 50;
  const full2 = await rawGet(urlFull, '/api/dag-runs?full=1', { 'if-none-match': full1.headers.etag });
  assert.equal(full2.status, 200, 'full=1 完整 ring 字段变化时不得被 slim 摘要签名误判为未变化');
  const fullRun2 = JSON.parse(full2.body.toString('utf8')).runs.find(r => r.runId === rootActive.runId);
  assert.equal(fullRun2.mobileSummary.ring.summary.usage.cost, 0.014);
});
