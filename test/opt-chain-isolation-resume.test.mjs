import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import {
  buildOptStagePrompt,
  optKey,
  optStageEventType,
} from '../src/opt-chain.mjs';
import {
  createOptChainSweeper,
  OPT_MAX_BASELINE_FILE_BYTES,
  runOptChainStage,
  snapshotOptWorkspace,
} from '../src/opt-chain-sweep.mjs';
import { createRuntimeOptChain } from '../scripts/opt-chain-sweep.mjs';
import { ALLOW_ONCE, fakeAcp } from './fake-acp.mjs';

const WORKSPACE_ROOT = path.resolve('.');

const TRI_PLATFORMS = [
  { id: 'agy-base', name: 'Antigravity', use: 'acp', acpCommand: ['/opt/agy', 'acp'], defaultModel: 'gemini-4-carbon', verdict: 'verified' },
  { id: 'claude-base', name: 'Claude', use: 'claude', defaultModel: 'claude-opus-4', verdict: 'verified' },
  { id: 'codex-base', name: 'Codex', use: 'codex', defaultModel: 'gpt-5.4', verdict: 'verified' },
];

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  writeFileSync(path.join(dir, 'README.md'), '# project\n');
  execFileSync('git', ['-C', dir, 'add', 'README.md']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'init']);
  return realpathSync.native(dir);
}

test('.gitignore 忽略 .review-artifacts/ 与 .release-staging/，且启动挑战或体检时自动恢复暂停的「优化编排巡检」规则', async t => {
  const ignoredReview = execFileSync('git', ['check-ignore', '.review-artifacts/probe.md'], {
    cwd: WORKSPACE_ROOT,
    encoding: 'utf8',
  }).trim();
  const ignoredStaging = execFileSync('git', ['check-ignore', '.release-staging/bundle.tar.gz'], {
    cwd: WORKSPACE_ROOT,
    encoding: 'utf8',
  }).trim();
  assert.equal(ignoredReview, '.review-artifacts/probe.md');
  assert.equal(ignoredStaging, '.release-staging/bundle.tar.gz');

  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'opt-resume-sweep-rule-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runtimeRoot = path.join(base, 'runtime');
  const project = initGitRepo(path.join(base, 'project'));
  mkdirSync(runtimeRoot, { recursive: true });

  const hubRequests = [];
  let sweepPaused = true;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    hubRequests.push({ url: String(url), method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (String(url).endsWith('/v1/events')) return new Response(JSON.stringify({ event: hubRequests.length }));
    if (String(url).endsWith('/v1/state')) {
      return new Response(JSON.stringify({
        pauses: sweepPaused ? [{ name: '优化编排巡检', since: '2026-12-11T00:00:00.000Z', until: null, reason: 'idle pause' }] : [],
      }));
    }
    if (String(url).includes(`/v1/rules/${encodeURIComponent('优化编排巡检')}/resume`)) {
      sweepPaused = false;
      return new Response(JSON.stringify({ ok: true }));
    }
    return new Response('{}');
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const runtime = createRuntimeOptChain(
    { root: runtimeRoot, hubUrl: 'http://hub.local', ownerKey: 'owner-secret', sourceKey: 'source-secret', port: 50991 },
    { readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }) },
  );

  // 1. 启动设计挑战自动恢复暂停的「优化编排巡检」
  const designChain = await runtime.register({
    session: 'sess-design-auto-resume',
    project,
    mode: 'design-challenge',
    planDigest: 'digest-auto-1',
    request: { mode: 'design-challenge', goal: '挑战当前方案', digest: 'digest-auto-1' },
  });
  assert.equal(designChain.status, 'active');
  assert.equal(sweepPaused, false, '启动设计挑战时必须自动调用 Hub resume 恢复优化编排巡检');
  assert.ok(hubRequests.some(req => req.method === 'POST' && req.url.endsWith(`/v1/rules/${encodeURIComponent('优化编排巡检')}/resume`)));

  // 1b. 在途活跃挑战期间若巡检意外被暂停，用户再次触发同一挑战（幂等复用 active）也必须自动恢复巡检
  sweepPaused = true;
  const reusedDesign = await runtime.register({
    session: 'sess-design-auto-resume',
    project,
    mode: 'design-challenge',
    planDigest: 'digest-auto-1',
    request: { mode: 'design-challenge', goal: '挑战当前方案', digest: 'digest-auto-1' },
  });
  assert.equal(reusedDesign.id, designChain.id);
  assert.equal(sweepPaused, false, '幂等复用在途挑战时若巡检处于暂停态，同样必须自动恢复');

  // 2. 启动后台源码体检同样自动恢复暂停的「优化编排巡检」（含首次 Hub 投递临时失败、链仍 active 待巡检补投的场景）
  sweepPaused = true;
  let failNextEventPost = true;
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (failNextEventPost && String(url).endsWith('/v1/events')) {
      failNextEventPost = false;
      return new Response(JSON.stringify({ error: 'temporary hub busy' }), { status: 503 });
    }
    return prevFetch(url, options);
  };
  const auditChain = await runtime.register({
    project,
    mode: 'source-audit',
    backgroundAudit: true,
    request: { mode: 'source-audit', goal: '后台源码优化体检', directions: ['speed'] },
  });
  assert.equal(auditChain.status, 'active');
  assert.equal(auditChain.eventNo ?? null, null);
  assert.equal(sweepPaused, false, '首次投递临时失败但链仍 active 时，同样必须自动恢复优化编排巡检以便下一周期补投');
});

test('同仓物理隔离与 ≤300MB 流式基线：隔壁会话往 docs/、apk/、.review-artifacts/、.release-staging/ 写产物绝不中断挑战，篡改本会话锁定焦点文件仍拦截', async t => {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'opt-physical-isolation-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runtimeRoot = path.join(base, 'runtime');
  const project = initGitRepo(path.join(base, 'repo'));
  mkdirSync(path.join(project, 'docs'), { recursive: true });
  writeFileSync(path.join(project, 'docs', 'my-plan-prd.md'), '# My Locked PRD v1\n');
  // 20MB 焦点设计资产（旧版 >16MB 直接崩，新版 ≤300MB 流式分块 SHA-256 正常通过）
  const assetRel = 'docs/my-design-bundle.bin';
  const assetAbs = path.join(project, assetRel);
  writeFileSync(assetAbs, Buffer.alloc(20 * 1024 * 1024, 0x61));
  assert.equal(OPT_MAX_BASELINE_FILE_BYTES, 300 * 1024 * 1024);

  const events = [];
  const runs = new Map();
  const wakes = [];
  const sweeper = createOptChainSweeper({
    root: runtimeRoot,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async event => { events.push(event); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async (id, text) => wakes.push({ id, text }),
  });

  const chain = await sweeper.register({
    session: '01161297-aaaa-4bbb-8ccc-111111111111',
    project,
    mode: 'design-challenge',
    planDigest: 'digest-iso-1',
    request: {
      mode: 'design-challenge',
      goal: '核验隔离设计方案',
      digest: 'digest-iso-1',
      focus: ['docs/my-plan-prd.md', assetRel],
    },
  });
  assert.equal(chain.status, 'active');
  assert.equal(events.length, 1);

  // 同仓隔壁会话在第 1 棒运行期间写入无关 docs 报告、apk 安装包、审阅与发布暂存目录
  mkdirSync(path.join(project, 'apk'), { recursive: true });
  mkdirSync(path.join(project, '.review-artifacts'), { recursive: true });
  mkdirSync(path.join(project, '.release-staging'), { recursive: true });
  writeFileSync(path.join(project, 'docs', 'neighbor-session-report.md'), '# 隔壁会话刚生成的报告\n');
  writeFileSync(path.join(project, 'apk', 'nomoto-debug.apk'), Buffer.alloc(24 * 1024 * 1024, 0x7a));
  writeFileSync(path.join(project, '.review-artifacts', 'diff.patch'), 'patch');
  writeFileSync(path.join(project, '.release-staging', 'release.tgz'), 'tgz');

  const finishStage = summary => {
    const ev = events.at(-1);
    const detail = JSON.parse(ev.detail);
    writeFileSync(
      path.join(runtimeRoot, 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: detail.platform, model: detail.model, summary }),
    );
    runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
  };

  finishStage('第 1 棒破框质疑结论');
  await sweeper.sweep();
  assert.equal(events.length, 2, '同仓新增无关 docs/apk 产物不得误中断挑战，必须正常推进到第 2 棒');

  // 同仓主工作区（含已跟踪源码与主工作区焦点文档）在挑战期间被并行修改，冻结快照隔离下绝不中断挑战推进
  writeFileSync(path.join(project, 'README.md'), '# parallel tracked edit in main workspace\n');
  writeFileSync(path.join(project, 'docs', 'my-plan-prd.md'), '# Edited in main workspace while challenge runs\n');
  finishStage('OPT-VERDICT: CONVERGED\n第 2 棒基于冻结快照完成异构挑刺');
  await sweeper.sweep();
  assert.equal(events.length, 3, '主工作区并行改动不得打断冻结快照第 2 -> 3 棒推进');

  // 现在模拟第 3 棒违规篡改了冻结快照内的焦点文件 docs/my-plan-prd.md -> 必须被只读护栏拦截并回收快照！
  const activeChain = sweeper.list().find(c => c.id === chain.id);
  assert.ok(activeChain?.snapshotPath && existsSync(activeChain.snapshotPath));
  writeFileSync(path.join(activeChain.snapshotPath, 'docs', 'my-plan-prd.md'), '# Tampered inside frozen snapshot by rogue baton!\n');
  finishStage('篡改快照焦点文件后的伪造第 3 棒结论');
  await sweeper.sweep();
  assert.equal(events.length, 3);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].text, /只读护栏|异常/);
  assert.equal(existsSync(activeChain.snapshotPath), false, '护栏停止后快照目录必须已回收');

  // 超出 300MB 单文件上限时流式基线明确报错，不读入整文件撑爆内存
  const hugeAbs = path.join(project, 'docs', 'oversized.bin');
  const fd = openSync(hugeAbs, 'w');
  try { ftruncateSync(fd, OPT_MAX_BASELINE_FILE_BYTES + 1024); }
  finally { closeSync(fd); }
  await assert.rejects(
    snapshotOptWorkspace(project, { isolated: true, lockedFiles: ['docs/oversized.bin'] }),
    /300MB|超大/,
  );
});

test('断点续棒：第 2 棒中断后重跑同一方案挑战，自动采信已落盘 .result.json 复用第 1 棒证据直接从第 2 棒续跑', async t => {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'opt-checkpoint-resume-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runtimeRoot = path.join(base, 'runtime');
  const project = initGitRepo(path.join(base, 'repo'));
  mkdirSync(path.join(project, 'docs'), { recursive: true });
  writeFileSync(path.join(project, 'docs', 'spec.md'), '# Spec stable\n');

  const events = [];
  const runs = new Map();
  const wakes = [];
  let clock = 1_000_000;
  const sweeper = createOptChainSweeper({
    root: runtimeRoot,
    now: () => clock,
    stageTimeoutMs: 1000,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async event => { events.push(event); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async (id, text) => wakes.push({ id, text }),
  });

  const regInput = {
    session: 'sess-resume-1',
    project,
    mode: 'design-challenge',
    planDigest: 'digest-resume-v1',
    request: {
      mode: 'design-challenge',
      goal: '挑战架构拆解',
      digest: 'digest-resume-v1',
      focus: ['docs/spec.md'],
    },
  };

  // 第 1 次启动：完成第 1 棒（explore），在第 2 棒（falsify）因超时/异常中断
  const first = await sweeper.register(regInput);
  assert.equal(JSON.parse(events[0].detail).stage, 'explore');
  const ev1 = events[0];
  const d1 = JSON.parse(ev1.detail);
  writeFileSync(
    path.join(runtimeRoot, 'opt-chains', `${optKey(ev1.id)}.result.json`),
    JSON.stringify({ eventId: ev1.id, platform: d1.platform, model: d1.model, summary: '第 1 棒已落盘质疑证据：补充幂等锁' }),
  );
  runs.set(1, [{ run: 1, state: 'done', summary: '第 1 棒已落盘质疑证据：补充幂等锁' }]);
  await sweeper.sweep();
  assert.equal(events.length, 2);
  assert.equal(JSON.parse(events[1].detail).stage, 'falsify');

  // 第 2 棒中途异常超时中断
  clock += 5000;
  await sweeper.sweep();
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].text, /异常，核验未完成/);

  // 再次启动同一方案摘要挑战：必须直接复用第 1 棒证据，首条派发即为第 2 棒 falsify（绝不重跑 explore）！
  clock += 100;
  const resumed = await sweeper.register(regInput);
  assert.notEqual(resumed.id, first.id);
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.stage, 'falsify', '必须直接从第 2 棒 falsify 断点续跑');
  assert.equal(resumed.evidence.length, 1);
  assert.match(resumed.evidence[0].summary, /第 1 棒已落盘质疑证据/);
  assert.equal(events.length, 3);
  assert.equal(JSON.parse(events[2].detail).stage, 'falsify');

  // 跑完第 2 棒（falsify）与第 3 棒（verify），整链回传包含第 1、2、3 棒完整证据
  const finishLatest = summary => {
    const ev = events.at(-1);
    const detail = JSON.parse(ev.detail);
    writeFileSync(
      path.join(runtimeRoot, 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: detail.platform, model: detail.model, summary }),
    );
    runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
  };
  finishLatest('OPT-VERDICT: CONVERGED\n第 2 棒挑刺核实通过');
  await sweeper.sweep();
  assert.equal(JSON.parse(events[3].detail).stage, 'verify');
  finishLatest('第 3 棒拆解复核通过：写范围零重叠');
  await sweeper.sweep();

  assert.equal(wakes.length, 2);
  assert.match(wakes[1].text, /完成只读核验/);
  assert.match(wakes[1].text, /第 1 棒已落盘质疑证据/);
  assert.match(wakes[1].text, /第 2 棒挑刺核实通过/);
  assert.match(wakes[1].text, /第 3 棒拆解复核通过/);
});

test('重放 opt-f0208fef「第 1 棒首个工具被拒、无文字结论」：提示词护栏 + 同会话追问一次补出结论，或 2 分钟单周期内换平台重跑并跑完三棒回传', async t => {
  // 1. 提示词必须明确只可用原生读取/搜索与只读检查命令，且必须以文字结论收尾
  const promptSample = buildOptStagePrompt({
    id: 'opt-f0208fef0000000000000000',
    mode: 'design-challenge',
    project: '/tmp/proj',
    stage: 'explore',
    round: 1,
    request: { mode: 'design-challenge', goal: '挑战设计方案' },
    evidence: [],
  });
  assert.match(promptSample, /原生.*读取|只读检查命令/);
  assert.match(promptSample, /文字结论/);

  // 2. 路径 A：第 1 棒首个动作调用平台自带 MCP 大纲工具被只读权限层拒绝，首轮无文字结论退出 -> 同会话追问一次后补出结论
  const baseA = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'opt-followup-recover-')));
  t.after(() => rmSync(baseA, { recursive: true, force: true }));
  const rootA = path.join(baseA, 'runtime');
  const projectA = initGitRepo(path.join(baseA, 'repo'));
  const eventsA = [];
  const runsA = new Map();
  const wakesA = [];
  const sweeperA = createOptChainSweeper({
    root: rootA,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async event => { eventsA.push(event); return { event: eventsA.length }; },
    readEvent: async id => ({ runs: runsA.get(id) || [] }),
    wake: async (id, text) => wakesA.push({ id, text }),
  });
  await sweeperA.register({
    session: '01161297-followup',
    project: projectA,
    mode: 'design-challenge',
    planDigest: 'digest-f0208fef-a',
    request: { mode: 'design-challenge', goal: '挑战方案 A', digest: 'digest-f0208fef-a' },
  });

  // 自定义多轮 fake ACP：第 1 轮发起 mcp.quick_outline 工具请求被拒后返回空文本；第 2 轮（同会话追问）返回有效结论
  let promptTurnCountA = 0;
  const fakeFollowup = fakeAcp({
    newModel: 'gemini-4-carbon',
    waitForPermissions: true,
    permissions: [{
      toolCall: { toolCallId: 'mcp-1', kind: 'other', title: 'mcp.agy-fast.quick_outline' },
      options: ALLOW_ONCE,
    }],
    updates: [],
  });
  const origOnData = fakeFollowup.child.stdin.listeners('data')[0];
  fakeFollowup.child.stdin.removeAllListeners('data');
  let stdinBuf = '';
  fakeFollowup.child.stdin.on('data', chunk => {
    const str = chunk.toString();
    stdinBuf += str;
    let idx;
    while ((idx = stdinBuf.indexOf('\n')) >= 0) {
      const line = stdinBuf.slice(0, idx);
      stdinBuf = stdinBuf.slice(idx + 1);
      const msg = JSON.parse(line);
      if (msg.method === 'session/new') {
        fakeFollowup.child.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'fake-session',
            configOptions: [{ id: 'model', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon' }] }],
          },
        })}\n`);
      } else if (msg.method === 'session/prompt') {
        promptTurnCountA += 1;
        if (promptTurnCountA === 1) {
          origOnData(Buffer.from(`${line}\n`));
        } else {
          fakeFollowup.child.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'fake-session',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '同会话追问后基于原生只读核验补出的第 1 棒结论' } },
            },
          })}\n`);
          fakeFollowup.child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
        }
      } else {
        origOnData(Buffer.from(`${line}\n`));
      }
    }
  });
  const managerA = new SchedulingSessionManager({
    cwd: projectA,
    archiveRoot: rootA,
    projectRoots: [baseA],
    adapterPath: '/fixed/acp.js',
    userCodexHome: path.join(baseA, 'codex-home'),
    optChain: false,
    backgroundWorker: true,
    spawnFn: () => fakeFollowup.child,
  });
  t.after(() => managerA.dispose());
  const stageOutA = await runOptChainStage({
    root: rootA,
    platform: 'agy-base',
    events: [eventsA[0]],
    manager: managerA,
    resolveLaunch: async () => ({ use: 'acp', command: ['/opt/agy', 'acp'], model: 'gemini-4-carbon' }),
  });
  assert.equal(promptTurnCountA, 2, '首轮工具被拒空结论时必须在同一会话追问一次');
  assert.equal(fakeFollowup.outcomes['perm-0']?.optionId, 'deny', '只读权限层必须明确拒绝平台扩展 MCP 工具');
  assert.match(stageOutA, /同会话追问后.*补出的第 1 棒结论/);

  // 3. 路径 B：第 1 棒同会话追问后仍无结论 -> 当棒立即写失败结果正常退出（不抛错给 Hub 退避），
  //    单个 2 分钟巡检周期内换下一个平台（claude-base）重跑第 1 棒，假平台下三棒全部跑完并回传！
  const baseB = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'opt-failover-three-batons-')));
  t.after(() => rmSync(baseB, { recursive: true, force: true }));
  const rootB = path.join(baseB, 'runtime');
  const projectB = initGitRepo(path.join(baseB, 'repo'));
  const eventsB = [];
  const runsB = new Map();
  const wakesB = [];
  const sweeperB = createOptChainSweeper({
    root: rootB,
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS, settings: {}, detours: [] }),
    postEvent: async event => { eventsB.push(event); return { event: eventsB.length }; },
    readEvent: async id => ({ runs: runsB.get(id) || [] }),
    wake: async (id, text) => wakesB.push({ id, text }),
  });
  await sweeperB.register({
    session: '01161297-failover',
    project: projectB,
    mode: 'design-challenge',
    planDigest: 'digest-f0208fef-b',
    request: { mode: 'design-challenge', goal: '重放 opt-f0208fef 换平台三棒跑通', digest: 'digest-f0208fef-b' },
  });
  assert.equal(eventsB.length, 1);
  assert.equal(eventsB[0].type, optStageEventType('agy-base'));

  // 假平台執行器：agy-base 始终调用被拒 MCP 工具且追问后仍空结论；claude-base 与 codex-base 正常返回各棒只读结论
  const runFakePlatformTurn = async event => {
    const detail = JSON.parse(event.detail);
    let followups = 0;
    const manager = {
      sessions: new Map(),
      async start() {
        const text = detail.platform === 'agy-base'
          ? ''
          : detail.stage === 'explore'
            ? `由 ${detail.platform} 接棒完成的第 1 棒破框质疑结论`
            : detail.stage === 'falsify'
              ? `OPT-VERDICT: CONVERGED\n由 ${detail.platform} 完成的第 2 棒异构挑刺结论`
              : `由 ${detail.platform} 完成的第 3 棒拆解复核结论`;
        this.sessions.set('s1', {
          id: 's1',
          status: 'idle',
          stopReason: 'end_turn',
          messages: text ? [{ role: 'user', text: 'p1' }, { role: 'agent', text }] : [{ role: 'user', text: 'p1' }],
        });
        return { id: 's1' };
      },
      async send(id, promptText) {
        followups += 1;
        const s = this.sessions.get(id);
        s.messages.push({ role: 'user', text: promptText });
        // agy-base 追问后依然无文字结论
      },
      list() { return [...this.sessions.values()]; },
      async close() {},
      dispose() {},
    };
    const out = await runOptChainStage({
      root: rootB,
      platform: detail.platform,
      events: [event],
      manager,
      resolveLaunch: async () => ({ use: 'acp', command: ['/opt/fake', 'acp'], model: detail.model }),
    });
    if (detail.platform === 'agy-base') {
      assert.equal(followups, 1, 'agy-base 空结论退出前已做同会话一次追问');
      const saved = JSON.parse(readFileSync(path.join(rootB, 'opt-chains', `${optKey(event.id)}.result.json`), 'utf8'));
      assert.equal(saved.failed, true, '确定性失败必须落盘 failed:true 并正常返回，不交给 Hub 原样退避重试');
    }
    runsB.set(eventsB.length, [{ run: eventsB.length, state: 'done', summary: String(out).split('\n')[0] }]);
  };

  // 第 1 棒在 agy-base 空结论失败 -> 单次巡检（2 分钟周期内）立即换 claude-base 重跑第 1 棒
  await runFakePlatformTurn(eventsB[0]);
  await sweeperB.sweep();
  assert.equal(eventsB.length, 2, '一个巡检周期内必须立即换下一个平台重跑第 1 棒');
  assert.equal(JSON.parse(eventsB[1].detail).stage, 'explore');
  assert.equal(JSON.parse(eventsB[1].detail).platform, 'claude-base');

  // 接力跑完换平台后的第 1 棒、第 2 棒、第 3 棒
  await runFakePlatformTurn(eventsB[1]);
  await sweeperB.sweep();
  assert.equal(JSON.parse(eventsB[2].detail).stage, 'falsify');
  assert.notEqual(JSON.parse(eventsB[2].detail).platform, 'agy-base', '后续棒次不得切回已故障的 agy-base');

  await runFakePlatformTurn(eventsB[2]);
  await sweeperB.sweep();
  assert.equal(JSON.parse(eventsB[3].detail).stage, 'verify');

  await runFakePlatformTurn(eventsB[3]);
  await sweeperB.sweep();

  assert.equal(wakesB.length, 1, '三棒全部完成后回传原设计会话');
  assert.match(wakesB[0].text, /完成只读核验/);
  assert.match(wakesB[0].text, /由 claude-base 接棒完成的第 1 棒/);
  assert.match(wakesB[0].text, /第 2 棒异构挑刺结论/);
  assert.match(wakesB[0].text, /第 3 棒拆解复核结论/);

  // 4. 补充核验：Hub 轮次处于重试中报错（attempts>=1 且带 error，尚未终态）时巡检立即判失败换平台；换后仍失败则写明各棒平台与真实报错
  const eventsC = [];
  const runsC = new Map();
  const wakesC = [];
  const sweeperC = createOptChainSweeper({
    root: path.join(baseB, 'runtime-c'),
    readEnvironment: async () => ({ platforms: TRI_PLATFORMS.slice(0, 2), settings: {}, detours: [] }),
    postEvent: async event => { eventsC.push(event); return { event: eventsC.length }; },
    readEvent: async id => ({ runs: runsC.get(id) || [] }),
    wake: async (id, text) => wakesC.push({ id, text }),
  });
  await sweeperC.register({
    session: '01161297-retry-fail',
    project: projectB,
    mode: 'design-challenge',
    planDigest: 'digest-f0208fef-c',
    request: { mode: 'design-challenge', goal: '核验重试报错即换平台与双败诊断', digest: 'digest-f0208fef-c' },
  });
  // 第 1 个平台处于 Hub 退避等待态（state='queued', attempts=1, error='MCP tool denied: empty reply'）
  runsC.set(1, [{ run: 1, state: 'queued', attempts: 1, error: 'MCP tool denied: empty reply' }]);
  await sweeperC.sweep();
  assert.equal(eventsC.length, 2, '巡检读到重试中报错必须立即换平台，不等终态或 30 分钟超时');
  assert.equal(JSON.parse(eventsC[1].detail).platform, 'claude-base');

  // 换到第 2 个平台后依然失败 -> 每棒最多换一次，立即判整链失败并写明两个平台与各自真实报错
  runsC.set(2, [{ run: 2, state: 'failed', attempts: 1, error: 'claude auth token expired' }]);
  await sweeperC.sweep();
  assert.equal(eventsC.length, 2, '每棒最多换一次平台，换后仍失败立即终止不无限重试');
  assert.equal(wakesC.length, 1);
  assert.match(wakesC[0].text, /Antigravity|agy-base/);
  assert.match(wakesC[0].text, /MCP tool denied: empty reply/);
  assert.match(wakesC[0].text, /Claude|claude-base/);
  assert.match(wakesC[0].text, /claude auth token expired/);
});
