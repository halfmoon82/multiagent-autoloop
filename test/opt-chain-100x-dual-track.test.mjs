// Wave 3 Node hundred-x-challenge-and-leap-audit：
// 覆盖 1) 早期愿景期 early-wish（>=20 字痛点/愿景）物化快照 + wishDigest 启动不报 409，进入方案期自动切 planDigest；
// 2) 100 倍极值提示词、第 2 棒源码验真门禁、双轨 { engineeringFixes, boldProposals } 落盘 opt-chains/<key>.result.json 与 <=3900 字唤醒（兼容 v1 旧链）；
// 3) 轨 A 静默修补零出卡、轨 B 经 scheduling-session 校验生成合规 decisions[] 卡、未验真幻觉禁出卡、迟到旧 digest 回执归档不污染/不误放行；
// 4) 源码体检只报 tier:'leap' 量级跃迁项（纯 minor 静默归档零发卡）、buildSourceAuditCard 100% 通过 validateCardQuality；
// 5) 三端勾选 selectedFindingIds：空选返回 400、首次持久化锁定 chain.approvedFindingIds（防并发改选与 202 重试复用）、仅选后端项不误撞 UI 设计门。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  buildOptReport,
  buildOptStagePrompt,
  buildSourceAuditCard,
  buildSourceAuditDagPlan,
  evaluateDesignChallengeReadiness,
  extractDesignChallengeMaterial,
  OPT_CHALLENGE_PROPOSAL_PATH,
  optKey,
  parseSourceAuditOutcome,
  selectOptChainRoster,
} from '../src/opt-chain.mjs';
import { createOptChainSweeper } from '../src/opt-chain-sweep.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { PRD_GUIDE_PROMPT } from '../src/prd-guide.mjs';
import { validateCardQuality } from '../src/card-quality.mjs';
import { validateDecision } from '../src/decision-card.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { createRunStore } from '../src/dag-run.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import { fakeAcp } from './fake-acp.mjs';

const PLATFORMS = [
  { id: 'agy-base', name: 'Antigravity', use: 'acp', acpCommand: ['/opt/agy', 'acp'], defaultModel: 'gemini-large', verdict: 'verified' },
  { id: 'claude-base', name: 'Claude', use: 'claude', defaultModel: 'claude-large', verdict: 'verified' },
  { id: 'codex-base', name: 'Codex', use: 'codex', defaultModel: 'gpt-large', verdict: 'verified' },
];

const WEB_HEADERS = {
  'content-type': 'application/json',
  'x-console-request': '1',
};

function fixture(t) {
  const root = mkdtempSync(path.resolve('.opt-100x-dual-track-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir, env: gitEnv });
  writeFileSync(path.join(repoDir, 'README.md'), '# demo\n');
  mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  writeFileSync(path.join(repoDir, 'src', 'cache.mjs'), 'export const cache = 1;\n');
  mkdirSync(path.join(repoDir, 'public'), { recursive: true });
  writeFileSync(path.join(repoDir, 'public', 'views.mjs'), 'export const view = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir, env: gitEnv });
  return gitEnv;
}

test('1) early-wish (>=20 chars) readiness, wishDigest materialization, HTTP 201 start without 409, and auto re-green on plan phase', async t => {
  const root = fixture(t);
  const repo = path.join(root, 'wish-project');
  initGitRepo(repo);

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { codex: { name: 'Codex', use: 'codex' } },
    rules: [{ name: 'demo-rule', cwd: repo, to: 'codex', when: { cron: '0 0 * * *' }, prompt: 'demo' }],
  }));

  const hub = await fakeHub((_req, res) => json(res, {
    seq: 1, totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
    spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
    cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
  }));
  t.after(() => close(hub.server));

  // < 20 chars user message without PRD -> still blocked grey
  const tooShort = evaluateDesignChallengeReadiness({
    id: 'sess-short',
    kind: 'design',
    status: 'idle',
    planApproved: false,
    project: repo,
    decisions: [],
    messages: [{ role: 'user', text: '先随便聊聊' }],
  }, { platforms: PLATFORMS, chains: [] });
  assert.equal(tooShort.ready, false);
  assert.equal(tooShort.color, 'grey');

  // >= 20 chars valid pain-point / wish without formed PRD -> ready: true, phase: 'early-wish', stable wishDigest
  const earlyWishSession = {
    id: 'sess-early-wish',
    kind: 'design',
    title: '同屋设备零扫码配对探索',
    status: 'idle',
    planApproved: false,
    project: repo,
    cwd: repo,
    decisions: [],
    messages: [
      {
        role: 'user',
        text: '每次在家里同一个 Wi-Fi 下绑定手机或另一台电脑都要掏相机扫码或者复制很长一串，希望能打开应用直接一键连上控制台。',
      },
      {
        role: 'agent',
        text: '收到您的痛点诉求，我们先梳理同局域网配对的安全与体验边界。',
      },
    ],
  };

  const readiness = evaluateDesignChallengeReadiness(earlyWishSession, { platforms: PLATFORMS, chains: [] });
  assert.equal(readiness.ready, true);
  assert.equal(readiness.color, 'green');
  assert.equal(readiness.status, 'ready');
  assert.equal(readiness.phase, 'early-wish');
  assert.match(readiness.wishDigest || '', /^[0-9a-f]{24}$/);
  assert.equal(readiness.digest, readiness.wishDigest);
  assert.equal(readiness.planDigest, null);

  const material = extractDesignChallengeMaterial(earlyWishSession);
  assert.equal(material.phase, 'early-wish');
  assert.equal(material.hasWish, true);
  assert.equal(material.hasPlan, false);
  assert.equal(material.wishDigest, readiness.wishDigest);
  assert.equal(material.digest, readiness.wishDigest);
  assert.equal(material.path, OPT_CHALLENGE_PROPOSAL_PATH);
  assert.match(material.content, /early-wish/);
  assert.ok(material.content.includes(readiness.wishDigest));

  // Server POST /api/scheduling-sessions/:id/design-challenge & mobile endpoint must return 201 (no 409)
  const sessions = {
    async list() { return [earlyWishSession]; },
    async listArchived() { return []; },
    async send() { return { ok: true }; },
    async restoreFromHub() {},
    dispose() {},
  };
  const events = [];
  const runs = new Map();
  const sweeper = createOptChainSweeper({
    root,
    readEnvironment: async () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
    postEvent: async ev => { events.push(ev); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async () => {},
  });
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const qr = deviceAuth.createBinding();
  const mobileToken = deviceAuth.bindDevice({ token: qr.token, name: 'Wish Phone', platform: 'android' }).deviceToken;

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    root,
    rulesFile,
    projectRoots: [root],
    deviceAuth,
    optChainSweeper: sweeper,
    optEnvironment: () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
  }, sessions);
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const startRes = await fetch(`${baseUrl}/api/mobile/sessions/${earlyWishSession.id}/design-challenge`, {
    method: 'POST',
    headers: { ...WEB_HEADERS, 'x-device-token': mobileToken },
    body: JSON.stringify({ digest: readiness.wishDigest }),
  });
  const startBody = await startRes.json();
  assert.equal(startRes.status, 201, `early-wish challenge must return 201 instead of 409: ${JSON.stringify(startBody)}`);
  assert.equal(startBody.chain.mode, 'design-challenge');
  assert.equal(startBody.chain.challengePhase, 'early-wish');
  assert.equal(startBody.chain.wishDigest, readiness.wishDigest);

  // Verify materialized proposal exists inside frozen snapshot and NOT in main repo
  const registered = sweeper.list().find(c => c.id === startBody.chain.id);
  assert.ok(registered?.snapshotPath);
  assert.equal(existsSync(path.join(repo, OPT_CHALLENGE_PROPOSAL_PATH)), false);
  const snapProposal = readFileSync(path.join(registered.snapshotPath, OPT_CHALLENGE_PROPOSAL_PATH), 'utf8');
  assert.ok(snapProposal.includes(readiness.wishDigest));

  // Complete the early-wish challenge -> status becomes done for wishDigest
  for (const summary of [
    '100 倍破框提出同 Wi-Fi 6 位一次性加密确认码自动发现',
    'OPT-VERDICT: CONVERGED\n回读 src/cache.mjs 核实安全可行',
    '拆解复核完成',
  ]) {
    const ev = events.at(-1);
    const det = JSON.parse(ev.detail);
    writeFileSync(
      path.join(root, 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary }),
    );
    runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
    await sweeper.sweep();
  }

  const afterWishDone = evaluateDesignChallengeReadiness(earlyWishSession, { platforms: PLATFORMS, chains: sweeper.list() });
  assert.equal(afterWishDone.status, 'done');
  assert.equal(afterWishDone.ready, false);

  // Transition into formed PRD plan phase -> planDigest computed -> button turns GREEN again!
  earlyWishSession.messages.push({
    role: 'agent',
    text: '# PRD：同屋零扫码 6 位码配对\n\n## 目标\n打开即发现并输 6 位码配对。\n\n## 成功标准\n1. 零明文令牌。\n\n```product-spec\n{"title":"同屋配对"}\n```',
  });
  const planPhase = evaluateDesignChallengeReadiness(earlyWishSession, { platforms: PLATFORMS, chains: sweeper.list() });
  assert.equal(planPhase.ready, true);
  assert.equal(planPhase.color, 'green');
  assert.equal(planPhase.phase, 'plan');
  assert.match(planPhase.planDigest || '', /^[0-9a-f]{24}$/);
  assert.notEqual(planPhase.planDigest, readiness.wishDigest);
});

test('2) 100x prompts, dual-track result.json persistence, <=3900 wake cap, Track A 0-card + Track B decisions[], unverified & stale guards, and v1 compat', async t => {
  const root = fixture(t);
  const repo = path.join(root, 'dual-track-repo');
  initGitRepo(repo);

  // Prompt contract checks (100x Leg 1 + independent source reading Leg 2 + PRD_GUIDE_PROMPT dual-track clause)
  const roster = selectOptChainRoster({ platforms: PLATFORMS });
  const leg1Prompt = buildOptStagePrompt({
    id: 'opt-100x11111111111111111111',
    mode: 'design-challenge',
    challengePhase: 'early-wish',
    wishDigest: 'a'.repeat(24),
    project: repo,
    stage: 'explore',
    round: 1,
    request: { mode: 'design-challenge', goal: '100 倍破框挑战' },
    roster,
    evidence: [],
  });
  assert.match(leg1Prompt, /100\s*倍|破框/);
  const leg2Prompt = buildOptStagePrompt({
    id: 'opt-100x11111111111111111111',
    mode: 'design-challenge',
    project: repo,
    stage: 'falsify',
    round: 1,
    request: { mode: 'design-challenge', goal: '100 倍破框挑战' },
    roster,
    evidence: [{ stage: 'explore', round: 1, platform: 'agy-base', summary: '提出大胆设想' }],
  });
  assert.match(leg2Prompt, /源码|台账/);
  assert.match(leg2Prompt, /OPT-VERDICT/);
  assert.match(PRD_GUIDE_PROMPT, /轨\s*A|静默/);
  assert.match(PRD_GUIDE_PROMPT, /轨\s*B|decisions/);

  // Start real SchedulingSessionManager with fakeAcp to test Track A (0 cards), Track B (decisions[]), unverified rejection, and stale digest isolation
  const manager = new SchedulingSessionManager({
    cwd: repo,
    archiveRoot: root,
    projectRoots: [root],
    adapterPath: '/fixed/acp.js',
    spawnFn: () => fakeAcp({ permissions: [] }).child,
    hubScheduling: false,
    reviewDispatch: false,
    optChain: false,
  });
  t.after(() => manager.dispose());

  const session = await manager.start({
    kind: 'design',
    project: repo,
    prompt: '我希望把手机和电脑的远程配对步骤砍到极简一步完成，同时保证多设备断网重连不丢草稿。',
  });
  const waitIdle = async id => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const view = manager.list().find(s => s.id === id);
      if (view && view.status === 'idle' && !view.busy) return view;
      await new Promise(r => setTimeout(r, 30));
    }
    throw new Error('session did not become idle in time');
  };
  const idleView = await waitIdle(session.id);
  const initialReadiness = evaluateDesignChallengeReadiness(idleView, { platforms: PLATFORMS, chains: [] });
  assert.equal(initialReadiness.ready, true);
  assert.equal(initialReadiness.phase, 'early-wish');

  const events = [];
  const runs = new Map();
  const wakes = [];
  const sweeper = createOptChainSweeper({
    root,
    readEnvironment: async () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
    snapshot: async () => 'clean-baseline',
    postEvent: async ev => { events.push(ev); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async (id, text) => {
      wakes.push({ id, text });
      await manager.send(id, text);
    },
  });

  const material = extractDesignChallengeMaterial(idleView);
  const chain = await sweeper.register({
    session: session.id,
    project: repo,
    mode: 'design-challenge',
    challengePhase: material.phase,
    wishDigest: material.wishDigest,
    planDigest: material.digest,
    challengeMaterial: { digest: material.digest, content: material.content, truncated: material.truncated },
    request: { mode: 'design-challenge', goal: '100 倍挑战早期愿景', digest: material.digest },
  });

  const longPadding = '详尽源码核对证据摘录。'.repeat(280);
  const dualTrackPayload = {
    engineeringFixes: [
      {
        id: 'eng-fix-1',
        title: '切换控制台时清理未提交语音临时缓存',
        detail: '避免跨控制台串草稿，直接写入技术规格',
        evidenceRef: 'src/cache.mjs:1',
      },
      {
        id: 'eng-fix-2',
        title: '补齐重连握手超时回退边界单测',
        detail: '纯工程测试覆盖补漏',
        evidenceRef: 'src/cache.mjs:1',
      },
    ],
    boldProposals: [
      {
        id: 'd-100x-wifi-pair',
        verifiedBySource: true,
        evidenceRef: 'src/cache.mjs:1',
        question: '是否开启同局域网设备自动发现并核对 6 位确认码一键绑定？',
        impact: '决定家庭与办公室同屋设备首次连接体验；若不决定则维持扫码与粘贴备用码两种传统方式。',
        options: [
          {
            label: '开启同屋自动发现加 6 位码一键绑定',
            benefit: '同屋设备免扫码免复制长串，打开应用输入 6 位数字一步配齐内外网连接',
            cost: '增加约半天局域网加密广播与连错三次作废防护的开发验证时间',
          },
          {
            label: '维持现有扫码与复制粘贴备用码绑定',
            benefit: '不新增局域网发现广播窗口，开发范围最收敛',
            cost: '同屋设备首次绑定仍需打开相机扫码或跨设备传一次长绑定码',
          },
        ],
        recommendation: '开启同屋自动发现加 6 位码一键绑定',
        recommendationReason: '已回读现有设备鉴权实现确认可共享单次消费与防爆破保护，用户体验跃迁显著。',
      },
      {
        // 未经第 2 棒源码验真的幻觉设想：必须被严格拦截，绝不能生成轨 B 决策卡！
        id: 'd-100x-hallucination',
        verifiedBySource: false,
        evidenceRef: '',
        question: '是否启用未经源码核实的蓝牙内核直连？',
        impact: '若不决定则不启用蓝牙。',
        options: [
          { label: '启用蓝牙直连', benefit: '免网络直连', cost: '增加蓝牙适配成本' },
          { label: '不启用蓝牙直连', benefit: '零改动风险', cost: '依赖网络连接' },
        ],
        recommendation: '启用蓝牙直连',
        recommendationReason: '探索棒猜测可用。',
      },
    ],
  };

  const finishStage = (summary, extra = {}) => {
    const ev = events.at(-1);
    const det = JSON.parse(ev.detail);
    writeFileSync(
      path.join(root, 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary, ...extra }),
    );
    runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
  };

  finishStage(`第 1 棒 100 倍极值许愿探索\n${longPadding}`);
  await sweeper.sweep();
  finishStage(`OPT-VERDICT: CONVERGED\n第 2 棒独立回读原始源码验真完成\n${longPadding}`);
  await sweeper.sweep();
  finishStage(
    `第 3 棒双轨拆解复核完成\n${longPadding}\n\`\`\`opt-challenge-dual-track\n${JSON.stringify(dualTrackPayload)}\n\`\`\``,
  );
  await sweeper.sweep();

  // Verify <= 3900 chars wake message
  assert.equal(wakes.length, 1);
  assert.ok([...wakes[0].text].length <= 3900, `wake message must be <=3900 codepoints, got ${[...wakes[0].text].length}`);

  // Verify structured dual-track written to opt-chains/<key>.result.json
  const chainResultFile = path.join(root, 'opt-chains', `${optKey(chain.id)}.result.json`);
  assert.equal(existsSync(chainResultFile), true, 'must persist opt-chains/<key>.result.json');
  const savedDualTrack = JSON.parse(readFileSync(chainResultFile, 'utf8'));
  assert.equal(savedDualTrack.engineeringFixes.length, 2);
  assert.equal(savedDualTrack.boldProposals.length, 1, 'unverified bold proposal must be stripped before persistence/carding');
  assert.equal(savedDualTrack.boldProposals[0].id, 'd-100x-wifi-pair');

  await waitIdle(session.id);
  const afterWake = manager.list().find(s => s.id === session.id);
  assert.equal(afterWake.planApproved, false, 'dual-track challenge must never auto-approve plan');
  // Track A must generate ZERO cards; Track B generates ONLY the 1 verified bold proposal card
  assert.equal(afterWake.decisions.length, 1, `expected exactly 1 Track B decision card, got ${JSON.stringify(afterWake.decisions)}`);
  assert.equal(afterWake.decisions[0].id, 'd-100x-wifi-pair');
  assert.equal(afterWake.decisions[0].status, 'pending');
  assert.equal(validateDecision({
    ...afterWake.decisions[0],
    recommendationReason: afterWake.decisions[0].reason,
  }).ok, true);

  // Stale digest late receipt & wrong-session guard: advance second project's session to new plan digest, then replay an older digest challenge wake -> must NOT add cards or approve plan!
  const repo2 = path.join(root, 'stale-guard-repo');
  initGitRepo(repo2);
  const otherSession = await manager.start({
    kind: 'design',
    project: repo2,
    prompt: '设计全新的跨项目归档与导出流程，目前先做第一版方案确认并准备升级到第二版。',
  });
  await waitIdle(otherSession.id);
  const otherRecord = manager.sessions.get(otherSession.id);
  otherRecord.messages.push({
    role: 'agent',
    text: '# PRD v2：全新导出方案\n\n## 目标\n支持一键导出。\n\n## 成功标准\n导出完整。\n\n```product-spec\n{"title":"导出 v2"}\n```',
  });
  const staleChainId = 'opt-feedfacefeedfacefeedface';
  writeFileSync(
    path.join(root, 'opt-chains', `${optKey(staleChainId)}.result.json`),
    JSON.stringify({
      chainId: staleChainId,
      digest: '0'.repeat(24),
      engineeringFixes: [{ id: 'stale-fix', title: '旧版补漏' }],
      boldProposals: [{
        id: 'd-stale-should-not-appear',
        verifiedBySource: true,
        evidenceRef: 'src/cache.mjs:1',
        question: '旧版迟到提案是否还要执行？',
        impact: '旧版挑战迟到回执。',
        options: [
          { label: '执行旧提案', benefit: '旧收益', cost: '旧代价' },
          { label: '放弃旧提案', benefit: '稳妥', cost: '无收益' },
        ],
        recommendation: '放弃旧提案',
        recommendationReason: '旧版已过期。',
      }],
    }),
  );
  await manager.send(
    otherSession.id,
    `【跨平台优化编排结论】· 设计方案挑战\nopt-chain:${staleChainId}\nbound-digest:${'0'.repeat(24)}\n状态：完成只读核验`,
  );
  await waitIdle(otherSession.id);
  const afterStale = manager.list().find(s => s.id === otherSession.id);
  assert.equal(afterStale.decisions.length, 0, 'late challenge receipt from stale digest must NOT pollute new version with cards');
  assert.equal(afterStale.planApproved, false);

  // v1 legacy in-flight chain compatibility (no dualTrack / opt-challenge-dual-track block)
  const v1Report = buildOptReport({
    id: 'opt-1234567890abcdef12345678',
    mode: 'design-challenge',
    status: 'done',
    roster,
    evidence: [
      { stage: 'explore', round: 1, platform: 'agy-base', name: 'Antigravity', summary: 'v1 旧链探索结论' },
      { stage: 'falsify', round: 1, platform: 'claude-base', name: 'Claude', summary: 'OPT-VERDICT: CONVERGED\nv1 旧链挑刺通过' },
    ],
  });
  assert.match(v1Report, /【跨平台优化编排结论】/);
  assert.ok([...v1Report].length <= 3900);
});

test('3) source-audit leap-only filter (minor silent archive 0 card), validateCardQuality 100% pass, selectedFindingIds subset lock & backend-only skips UI gate', async t => {
  const root = fixture(t);
  const repoNoBaseline = path.join(root, 'audit-subset-repo');
  initGitRepo(repoNoBaseline);

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { codex: { name: 'Codex', use: 'codex' } },
    rules: [{ name: 'r1', cwd: repoNoBaseline, to: 'codex', when: { cron: '0 0 * * *' }, prompt: 'demo' }],
  }));

  const hub = await fakeHub((_req, res) => json(res, {
    seq: 1, totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
    spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
    cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
  }));
  t.after(() => close(hub.server));

  // 3a) Pure minor findings -> filteredMinorCount counted, hasHighValue: false, status: 'NONE'
  const pureMinorOutcome = parseSourceAuditOutcome({
    status: 'done',
    evidence: [{
      stage: 'verify',
      round: 1,
      summary: [
        'OPT-AUDIT-STATUS: FINDINGS',
        '```opt-audit-findings',
        JSON.stringify({
          rejectedCount: 2,
          findings: [
            { id: 'minor-1', tier: 'minor', title: '微调变量命名', benefit: '略微提升可读性', risk: '低', files: ['src/cache.mjs'] },
            { id: 'minor-2', tier: 'minor', title: '合并两行注释', benefit: '减少 2 行文本', risk: '低', files: ['src/cache.mjs'] },
            // Claims tier:'leap' but lacks metricBaseline / expectedLeap / evidenceRef -> must also be filtered!
            { id: 'fake-leap', tier: 'leap', title: '口头宣称十倍提速但无基线证据', benefit: '快', risk: '低', files: ['src/cache.mjs'] },
          ],
        }),
        '```',
      ].join('\n'),
    }],
  });
  assert.equal(pureMinorOutcome.hasHighValue, false);
  assert.equal(pureMinorOutcome.findings.length, 0);
  assert.equal(pureMinorOutcome.filteredMinorCount, 3);
  assert.equal(pureMinorOutcome.status, 'NONE');

  // 3b) Mixed leap + minor findings -> keeps ONLY complete leap items, buildSourceAuditCard passes validateCardQuality 100%
  const mixedOutcome = parseSourceAuditOutcome({
    status: 'done',
    evidence: [{
      stage: 'verify',
      round: 1,
      summary: [
        'OPT-AUDIT-STATUS: FINDINGS',
        '```opt-audit-findings',
        JSON.stringify({
          rejectedCount: 1,
          findings: [
            {
              id: 'leap-ui-virtual',
              tier: 'leap',
              title: '会话长消息流改为可视窗口按需挂载',
              metricBaseline: '千条转录重绘耗时 420ms',
              expectedLeap: '重绘耗时降至 8ms（提速 52 倍）',
              evidenceRef: 'public/views.mjs:1',
              benefit: '长会话滚动与刷新延迟下降一个数量级以上',
              risk: '低（保持消息气泡结构不变）',
              files: ['public/views.mjs'],
            },
            {
              id: 'leap-backend-index',
              tier: 'leap',
              title: '归档与缓存读取改为单次增量流式索引',
              metricBaseline: '每次冷读扫描 120 个文件耗时 900ms',
              expectedLeap: '单次增量读取 12ms（耗时 ÷75）',
              evidenceRef: 'src/cache.mjs:1',
              benefit: '后台冷启与列表查询磁盘开销下降九成以上',
              risk: '低（索引损坏自动回退扫描）',
              files: ['src/cache.mjs'],
            },
            {
              id: 'minor-style',
              tier: 'minor',
              title: '微调按钮内边距 1px',
              benefit: '细节微调',
              risk: '无',
              files: ['public/views.mjs'],
            },
          ],
        }),
        '```',
      ].join('\n'),
    }],
  });
  assert.equal(mixedOutcome.hasHighValue, true);
  assert.equal(mixedOutcome.findings.length, 2);
  assert.equal(mixedOutcome.filteredMinorCount, 1);
  assert.deepEqual(mixedOutcome.findings.map(f => f.id), ['leap-ui-virtual', 'leap-backend-index']);

  const card = buildSourceAuditCard({ id: 'opt-leapcard1111111111111111', project: repoNoBaseline }, mixedOutcome);
  const quality = validateCardQuality(card);
  assert.equal(quality.ok, true, `buildSourceAuditCard must 100% pass validateCardQuality: ${JSON.stringify(quality.errors)}`);
  assert.equal(card.options.length, 2);
  for (const opt of card.options) {
    assert.equal(typeof opt.label, 'string');
    assert.ok(opt.benefit && opt.cost, 'every option must carry structured { label, benefit, cost }');
  }

  // 3c) End-to-end sweeper + server HTTP test:
  // - Pure minor audit emits 0 cards and archives silently
  // - Leap audit with UI + backend items: empty selectedFindingIds -> 400; selecting ONLY backend item locks approvedFindingIds, skips UI design gate, creates 1-node backend DAG, and blocks concurrent selection tampering!
  const events = [];
  const runs = new Map();
  const postedCards = [];
  let slowDelayMs = 0;
  const sweeper = createOptChainSweeper({
    root,
    readEnvironment: async () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
    snapshot: async () => 'clean-hash',
    postEvent: async ev => { events.push(ev); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async () => {},
    postCard: async c => { postedCards.push(c); return { id: c.id }; },
  });
  const realDagService = createDagService({
    root,
    store: createRunStore({ directory: path.join(root, 'dag-runs') }),
    resolveDesignCommit: async project => {
      if (slowDelayMs > 0) await new Promise(r => setTimeout(r, slowDelayMs));
      return String(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: project })).trim();
    },
    log() {},
  });
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const qr = deviceAuth.createBinding();
  const mobileToken = deviceAuth.bindDevice({ token: qr.token, name: 'Audit Phone', platform: 'android' }).deviceToken;

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    root,
    rulesFile,
    projectRoots: [root],
    dagService: realDagService,
    deviceAuth,
    optChainSweeper: sweeper,
    optEnvironment: () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
  }, false);
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const runAudit = async findingsPayload => {
    const startRes = await fetch(`${baseUrl}/api/source-audits`, {
      method: 'POST',
      headers: WEB_HEADERS,
      body: JSON.stringify({ project: repoNoBaseline, directions: ['speed'] }),
    });
    assert.equal(startRes.status, 201);
    const { audit } = await startRes.json();
    await sweeper.sweep();
    for (const summary of [
      '100 倍四标尺扫描',
      'OPT-VERDICT: CONVERGED\n回读原始源码挑刺完成',
      `OPT-AUDIT-STATUS: FINDINGS\n\`\`\`opt-audit-findings\n${JSON.stringify(findingsPayload)}\n\`\`\``,
    ]) {
      const ev = events.at(-1);
      const det = JSON.parse(ev.detail);
      writeFileSync(
        path.join(root, 'opt-chains', `${optKey(ev.id)}.result.json`),
        JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary }),
      );
      runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
      await sweeper.sweep();
    }
    return audit.id;
  };

  // Pure minor audit -> 0 cards, archived-silent
  const minorAuditId = await runAudit({
    rejectedCount: 1,
    findings: [
      { id: 'm1', tier: 'minor', title: '小幅日志措辞优化', benefit: '更易读', risk: '无', files: ['src/cache.mjs'] },
    ],
  });
  assert.equal(postedCards.length, 0, 'pure minor audit must emit ZERO cards');
  const afterMinor = await (await fetch(`${baseUrl}/api/source-audits`)).json();
  assert.equal(afterMinor.pendingCards.length, 0);
  const archivedMinor = afterMinor.history.find(h => h.id === minorAuditId);
  assert.equal(archivedMinor?.archivedSilent, true);
  assert.equal(archivedMinor?.approvalState, 'archived-silent');

  // Mixed UI leap + Backend leap audit on repo WITHOUT design baseline
  const leapAuditId = await runAudit({
    rejectedCount: 2,
    findings: [
      {
        id: 'leap-ui-virtual',
        tier: 'leap',
        title: '长列表可视区按需挂载',
        metricBaseline: '420ms',
        expectedLeap: '8ms（÷52）',
        evidenceRef: 'public/views.mjs:1',
        benefit: '长列表渲染数量级提速',
        risk: '低',
        files: ['public/views.mjs'],
      },
      {
        id: 'leap-backend-index',
        tier: 'leap',
        title: '缓存单次增量索引',
        metricBaseline: '900ms',
        expectedLeap: '12ms（÷75）',
        evidenceRef: 'src/cache.mjs:1',
        benefit: '磁盘扫描数量级下降',
        risk: '低',
        files: ['src/cache.mjs'],
      },
    ],
  });
  assert.equal(postedCards.length, 1);

  // Clicking approve with empty selectedFindingIds: [] MUST return 400 (not execute all!)
  const emptySelectRes = await fetch(`${baseUrl}/api/source-audits/${encodeURIComponent(leapAuditId)}/decision`, {
    method: 'POST',
    headers: WEB_HEADERS,
    body: JSON.stringify({ action: 'approve', selectedFindingIds: [] }),
  });
  assert.equal(emptySelectRes.status, 400);
  const emptySelectBody = await emptySelectRes.json();
  assert.match(emptySelectBody.error || '', /勾选/);

  // Unknown finding ID -> 400
  const unknownIdRes = await fetch(`${baseUrl}/api/mobile/source-audits/${encodeURIComponent(leapAuditId)}/decision`, {
    method: 'POST',
    headers: { ...WEB_HEADERS, 'x-device-token': mobileToken },
    body: JSON.stringify({ action: 'approve', selectedFindingIds: ['nonexistent-id'] }),
  });
  assert.equal(unknownIdRes.status, 400);

  // Select ONLY backend leap item ('leap-backend-index') -> must NOT trigger UI design gate, must lock approvedFindingIds, and create DAG with ONLY src/cache.mjs!
  const subsetApproveRes = await fetch(`${baseUrl}/api/source-audits/${encodeURIComponent(leapAuditId)}/decision`, {
    method: 'POST',
    headers: WEB_HEADERS,
    body: JSON.stringify({ action: 'approve', selectedFindingIds: ['leap-backend-index'] }),
  });
  const subsetApproveBody = await subsetApproveRes.json();
  assert.equal(subsetApproveRes.status, 200, `backend-only subset must not hit UI design gate: ${JSON.stringify(subsetApproveBody)}`);
  assert.equal(subsetApproveBody.audit.approvalState, 'approved');
  assert.deepEqual(subsetApproveBody.audit.approvedFindingIds, ['leap-backend-index']);
  assert.ok(subsetApproveBody.dagRun?.runId);

  // Verify persisted chain & generated plan file ONLY include 'leap-backend-index' (`src/cache.mjs`), never `public/views.mjs`
  const persistedChain = sweeper.list().find(c => c.id === leapAuditId);
  assert.deepEqual(persistedChain.approvedFindingIds, ['leap-backend-index']);
  assert.equal(persistedChain.candidatePlan.nodes.length, 1);
  assert.deepEqual(persistedChain.candidatePlan.nodes[0].contract.files, ['src/cache.mjs']);

  // Concurrent / second call attempting to change selectedFindingIds to ['leap-ui-virtual'] must NOT alter approvedFindingIds!
  const tamperRes = await fetch(`${baseUrl}/api/mobile/source-audits/${encodeURIComponent(leapAuditId)}/decision`, {
    method: 'POST',
    headers: { ...WEB_HEADERS, 'x-device-token': mobileToken },
    body: JSON.stringify({ action: 'approve', selectedFindingIds: ['leap-ui-virtual'] }),
  });
  assert.equal(tamperRes.status, 409);
  assert.deepEqual(sweeper.list().find(c => c.id === leapAuditId).approvedFindingIds, ['leap-backend-index']);
});

test('4) rework regressions: plan phase with designConfirm generates Track B cards (P1) & console challenge report keeps early-wish done digest stable (P2)', async t => {
  const root = fixture(t);
  const planRepo = path.join(root, 'plan-confirm-repo');
  initGitRepo(planRepo);
  mkdirSync(path.join(planRepo, 'docs', 'dag-plans'), { recursive: true });
  mkdirSync(path.join(planRepo, 'docs', 'design'), { recursive: true });
  const previewFile = path.join(planRepo, 'docs', 'design', 'preview.html');
  writeFileSync(previewFile, '<!doctype html><title>Demo</title><h1>Surface v1</h1>\n');
  writeFileSync(
    path.join(planRepo, 'docs', 'design', 'manifest.json'),
    JSON.stringify({
      designId: 'demo',
      title: '演示设计稿',
      surfaces: [{ id: 's1', referencePaths: ['docs/design/preview.html'] }],
      artifacts: [{ path: 'docs/design/preview.html' }],
    }),
  );
  writeFileSync(
    path.join(planRepo, 'docs', 'dag-plans', 'demo-plan.json'),
    JSON.stringify({
      title: '演示方案',
      design: { manifestPath: 'docs/design/manifest.json' },
    }),
  );

  const wishRepo = path.join(root, 'wish-stable-repo');
  initGitRepo(wishRepo);

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { codex: { name: 'Codex', use: 'codex' } },
    rules: [
      { name: 'r-plan', cwd: planRepo, to: 'codex', when: { cron: '0 0 * * *' }, prompt: 'demo' },
      { name: 'r-wish', cwd: wishRepo, to: 'codex', when: { cron: '0 0 * * *' }, prompt: 'demo' },
    ],
  }));

  const hub = await fakeHub((_req, res) => json(res, {
    seq: 1, totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
    spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
    cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
  }));
  t.after(() => close(hub.server));

  let writePreviewInNextTurn = false;
  const manager = new SchedulingSessionManager({
    cwd: planRepo,
    archiveRoot: root,
    projectRoots: [root],
    adapterPath: '/fixed/acp.js',
    spawnFn: () => {
      const acp = fakeAcp({
        permissions: [],
        updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到补充说明，继续梳理痛点细节。' } }],
      });
      acp.events.on('request', msg => {
        if (msg.method === 'session/prompt' && writePreviewInNextTurn) {
          writePreviewInNextTurn = false;
          writeFileSync(previewFile, '<!doctype html><title>Demo</title><h1>Surface v1 written in design turn</h1>\n');
        }
      });
      return acp.child;
    },
    hubScheduling: false,
    reviewDispatch: false,
    optChain: false,
  });
  t.after(() => manager.dispose());

  const waitIdle = async id => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const view = manager.list().find(s => s.id === id);
      if (view && view.status === 'idle' && !view.busy) return view;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error(`session ${id} did not become idle in time`);
  };

  const events = [];
  const runs = new Map();
  const sweeper = createOptChainSweeper({
    root,
    readEnvironment: async () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
    snapshot: async () => 'clean-baseline',
    postEvent: async ev => { events.push(ev); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async (id, text) => { await manager.send(id, text); },
  });

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    root,
    rulesFile,
    projectRoots: [root],
    optChainSweeper: sweeper,
    optEnvironment: () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
  }, manager);
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const finishThreeLegs = async dualTrack => {
    const summaries = [
      '第 1 棒 100 倍极值许愿探索',
      'OPT-VERDICT: CONVERGED\n第 2 棒独立回读原始源码验真完成',
      `第 3 棒双轨拆解复核完成\n\`\`\`opt-challenge-dual-track\n${JSON.stringify(dualTrack)}\n\`\`\``,
    ];
    for (const summary of summaries) {
      const ev = events.at(-1);
      const det = JSON.parse(ev.detail);
      writeFileSync(
        path.join(root, 'opt-chains', `${optKey(ev.id)}.result.json`),
        JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary }),
      );
      runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
      await sweeper.sweep();
    }
  };

  // --- P1: Plan phase session with designConfirm + #finishArtifactTurn record.artifacts (preview.html) + PRD message ---
  writePreviewInNextTurn = true;
  const planSess = await manager.start({
    kind: 'design',
    project: planRepo,
    prompt: '我们要把跨端审批体验升级到一键看懂收益代价并支持多设备状态同步。',
  });
  await waitIdle(planSess.id);
  const planRecord = manager.sessions.get(planSess.id);
  assert.ok(
    Array.isArray(planRecord.artifacts) && planRecord.artifacts.some(item => item.path === 'docs/design/preview.html'),
    'design turn writing preview.html must populate record.artifacts via #finishArtifactTurn',
  );
  planRecord.messages.push({
    role: 'agent',
    text: '# PRD：跨端审批升级\n\n## 目标\n三端同口径展示收益与代价。\n\n## 成功标准\n1. 卡片完整展示。\n\n```product-spec\n{"title":"跨端审批升级"}\n```',
  });

  const beforePlanList = await (await fetch(`${baseUrl}/api/scheduling-sessions?id=${encodeURIComponent(planSess.id)}`)).json();
  const annotatedPlanSess = beforePlanList[0];
  assert.ok(annotatedPlanSess?.designConfirm?.digest, 'server must annotate designConfirm for planRepo');
  assert.equal(annotatedPlanSess.designChallenge.ready, true);
  assert.equal(annotatedPlanSess.designChallenge.phase, 'plan');
  const planBoundDigest = annotatedPlanSess.designChallenge.digest;

  const triggerPlanRes = await fetch(`${baseUrl}/api/scheduling-sessions/${encodeURIComponent(planSess.id)}/design-challenge`, {
    method: 'POST',
    headers: WEB_HEADERS,
    body: JSON.stringify({ digest: planBoundDigest }),
  });
  assert.equal(triggerPlanRes.status, 201);
  const triggerPlanBody = await triggerPlanRes.json();
  const registeredPlanChain = sweeper.list().find(c => c.id === triggerPlanBody.chain?.id);
  assert.ok(Array.isArray(annotatedPlanSess.artifacts) && annotatedPlanSess.artifacts.some(item => item.path === 'docs/design/preview.html'));
  assert.ok(registeredPlanChain?.lockedFiles?.includes('docs/design/preview.html'));

  await finishThreeLegs({
    engineeringFixes: [{ id: 'eng-p1', title: '补齐离线重试幂等锁', detail: '静默吸收', evidenceRef: 'src/cache.mjs:1' }],
    boldProposals: [{
      id: 'd-100x-plan-confirm-card',
      verifiedBySource: true,
      evidenceRef: 'src/cache.mjs:1',
      question: '是否支持跨设备审批结果零刷新实时同步收起卡片？',
      impact: '决定多设备同时打开待办页时的收卡体验；若不决定则维持轮询刷新后收起。',
      options: [
        {
          label: '开启跨设备审批实时同步收卡',
          benefit: '手机点完批准后电脑端卡片秒级自动收起，避免双端重复点击',
          cost: '增加约半天状态版本号对比与回归测试时间',
        },
        {
          label: '维持现有定时轮询刷新收卡',
          benefit: '改动最小，不增加多端联动状态逻辑',
          cost: '另一台设备在轮询间隔内仍可能看到旧卡片',
        },
      ],
      recommendation: '开启跨设备审批实时同步收卡',
      recommendationReason: '已回读现有轮询缓存失效机制确认可直接复用写后广播失效，性价比极高。',
    }],
  });
  await waitIdle(planSess.id);

  const afterPlanList = await (await fetch(`${baseUrl}/api/scheduling-sessions?id=${encodeURIComponent(planSess.id)}`)).json();
  const afterPlanSess = afterPlanList[0];
  assert.equal(
    afterPlanSess.decisions.length,
    1,
    'P1 regression: plan-phase challenge with designConfirm must NOT be misclassified as stale and must generate Track B card',
  );
  assert.equal(afterPlanSess.decisions[0].id, 'd-100x-plan-confirm-card');
  assert.equal(manager.sessions.get(planSess.id).staleChallengeReceipts?.length || 0, 0);

  // Verify real designConfirm change AFTER challenge launch STILL marks an old-digest receipt as stale
  writeFileSync(previewFile, '<!doctype html><title>Demo</title><h1>Surface v2 changed</h1>\n');
  await fetch(`${baseUrl}/api/scheduling-sessions?id=${encodeURIComponent(planSess.id)}`);
  const oldDesignChainId = 'opt-aaaa1111bbbb2222cccc3333';
  writeFileSync(
    path.join(root, 'opt-chains', `${optKey(oldDesignChainId)}.result.json`),
    JSON.stringify({
      chainId: oldDesignChainId,
      digest: planBoundDigest,
      boldProposals: [{
        id: 'd-100x-old-design-stale',
        verifiedBySource: true,
        evidenceRef: 'src/cache.mjs:1',
        question: '旧版设计稿的迟到建议是否还要展示？',
        impact: '旧版设计稿已修改。',
        options: [
          { label: '采纳旧版建议', benefit: '保留旧设计思路', cost: '与新版设计稿冲突' },
          { label: '归档旧版建议', benefit: '保持新版设计稿一致', cost: '需在新版重跑挑战' },
        ],
        recommendation: '归档旧版建议',
        recommendationReason: '设计稿已更新。',
      }],
    }),
  );
  await manager.send(
    planSess.id,
    `【跨平台优化编排结论】· 设计方案挑战\nopt-chain:${oldDesignChainId}\nbound-digest:${planBoundDigest}\n状态：完成只读核验`,
  );
  await waitIdle(planSess.id);
  assert.equal(
    manager.list().find(s => s.id === planSess.id).decisions.some(d => d.id === 'd-100x-old-design-stale'),
    false,
    'when designConfirm digest genuinely changed, late receipt for old digest must still be archived as stale',
  );

  // --- P2: Early-wish challenge wake report & console messages must NOT mutate wishDigest or flip done -> ready:true ---
  const wishSess = await manager.start({
    kind: 'design',
    project: wishRepo,
    prompt: '每次在家里换设备看进度都要重新翻找半天，希望能一打开就看到正在跑的关键任务和卡住原因。',
  });
  await waitIdle(wishSess.id);

  const beforeWishList = await (await fetch(`${baseUrl}/api/scheduling-sessions?id=${encodeURIComponent(wishSess.id)}`)).json();
  const wishInitial = beforeWishList[0].designChallenge;
  assert.equal(wishInitial.ready, true);
  assert.equal(wishInitial.phase, 'early-wish');
  const wishBoundDigest = wishInitial.wishDigest;

  const triggerWishRes = await fetch(`${baseUrl}/api/scheduling-sessions/${encodeURIComponent(wishSess.id)}/design-challenge`, {
    method: 'POST',
    headers: WEB_HEADERS,
    body: JSON.stringify({ digest: wishBoundDigest }),
  });
  assert.equal(triggerWishRes.status, 201);

  await finishThreeLegs({
    engineeringFixes: [{ id: 'eng-p2', title: '轮询重连时保留当前选中过滤条件', detail: '轨 A 静默吸收', evidenceRef: 'src/cache.mjs:1' }],
    boldProposals: [],
  });
  await waitIdle(wishSess.id);

  // Inject console closeout / archive-notice messages as role='user' to ensure all console messages are excluded from wishDigest
  await manager.send(wishSess.id, '【会话收口自检】本会话刚结束一轮，请核查是否有未收口事项。');
  await waitIdle(wishSess.id);

  const afterWishList = await (await fetch(`${baseUrl}/api/scheduling-sessions?id=${encodeURIComponent(wishSess.id)}`)).json();
  const afterWishChallenge = afterWishList[0].designChallenge;
  assert.equal(afterWishChallenge.wishDigest, wishBoundDigest, 'P2 regression: wishDigest must ignore challenge report and console messages');
  assert.equal(afterWishChallenge.status, 'done', 'P2 regression: readiness must stay done after challenge report enters transcript');
  assert.equal(afterWishChallenge.ready, false);

  const duplicateTriggerRes = await fetch(`${baseUrl}/api/scheduling-sessions/${encodeURIComponent(wishSess.id)}/design-challenge`, {
    method: 'POST',
    headers: WEB_HEADERS,
    body: JSON.stringify({ digest: afterWishChallenge.digest }),
  });
  assert.equal(duplicateTriggerRes.status, 409, 'completed early-wish challenge must reject immediate repeat trigger');

  // Once user genuinely adds a new requirement message, wishDigest updates and readiness turns green again
  await manager.send(wishSess.id, '另外如果某个任务卡住超过十分钟，希望在顶部用醒目一句话直接告诉我卡在哪一步。');
  await waitIdle(wishSess.id);
  const afterNewWish = (await (await fetch(`${baseUrl}/api/scheduling-sessions?id=${encodeURIComponent(wishSess.id)}`)).json())[0].designChallenge;
  assert.notEqual(afterNewWish.wishDigest, wishBoundDigest);
  assert.equal(afterNewWish.ready, true);
  assert.equal(afterNewWish.status, 'ready');
});
