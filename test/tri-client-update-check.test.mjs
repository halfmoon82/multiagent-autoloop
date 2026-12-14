// R7 仓库双向等价归一、遵循严格 CSP 的三端双源更新、存量 <=2.0.0 Android 协商兼容与保留网页「交给会话处理」回归测试
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CANONICAL_NOMOTO_REPO,
  LEGACY_NOMOTO_REPO,
  canonicalizeRepo,
  isNomotoRepoAlias,
  parsePrCreate,
  repoAliasesFor,
  sameRepo,
  repoFromRemote,
  reviewRequestId,
  buildReviewRequest,
} from '../src/pr-review-chain.mjs';
import {
  SWEEP_STATE_FILE,
  createPrReviewSweeper,
  findTrackedPrKey,
  prRouteFor,
  recordRegisteredPr,
  registerPrForReview,
} from '../src/pr-review-sweep.mjs';
import { createReviewClaims } from '../src/review-claim.mjs';
import {
  OSS_CATALOG_URL,
  OSS_DOWNLOAD_URL,
  OSS_ORIGIN,
  OSS_TRACE_URL,
  PROBE_TIMEOUT_MS,
  RELEASES_API,
  RELEASE_REPO,
  TAG_PREFIX,
  checkDualSourceUpdate,
  checkMobileAppUpdate,
  evaluateReleases,
  isAllowedUpdateUrl,
  normalizeCatalogReleases,
  parseTag,
} from '../src/update-check.mjs';
import { createConsoleServer, securityHeaders } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { handoffPrompt, hubHandoffPrompt, updateCommand, updateView as webUpdateView } from '../public/update-check.mjs';
import {
  installUpdate,
  requestUpdateCheck,
  selectApkSource,
  updateView as mobileUpdateView,
} from '../mobile/app/www/update.mjs';
import { loadDesignManifest } from '../src/design-baseline.mjs';
import { verify as verifyDualReleaseDesign } from '../docs/design/2026-12-11-dual-release-landing/verifiers/dual-release-landing.verify.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const makeTmp = prefix => realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
const sha256Hex = text => createHash('sha256').update(text).digest('hex');

const SAMPLE_APK_SHA = sha256Hex('apk-v2.1.0-binary');
const SAMPLE_DMG_SHA = sha256Hex('dmg-v2.1.0-binary');

function sampleCatalog() {
  return {
    schema: 1,
    generatedAt: '2026-12-12T00:00:00Z',
    releases: [
      {
        tag: 'v2.1.0',
        version: '2.1.0',
        notes: '新增：三端国内默认 OSS 更新\n修复：跨页费用结算与后台自愈',
        releaseUrl: 'https://github.com/halfmoon82/nomoto/releases/tag/v2.1.0',
        assets: [
          {
            name: 'multiagent-autoloop-2.1.0.tar.gz',
            ossUrl: 'https://nomoto.socialmore.net/releases/v2.1.0/multiagent-autoloop-2.1.0.tar.gz',
            githubUrl: 'https://github.com/halfmoon82/nomoto/releases/download/v2.1.0/multiagent-autoloop-2.1.0.tar.gz',
            sha256Url: 'https://nomoto.socialmore.net/releases/v2.1.0/SHA256SUMS-2.1.0',
            size: 412300,
          },
        ],
      },
      {
        tag: 'app-v2.1.0',
        version: '2.1.0',
        notes: '新增：Android 原生双源探活与互备下载\n修复：旧版域名校验死锁',
        releaseUrl: 'https://github.com/halfmoon82/nomoto/releases/tag/app-v2.1.0',
        assets: [
          {
            name: 'nomoto-2026-12-11-v2.1.0.apk',
            ossUrl: 'https://nomoto.socialmore.net/releases/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk',
            ossSha256Url: 'https://nomoto.socialmore.net/releases/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk.sha256',
            githubUrl: 'https://github.com/halfmoon82/nomoto/releases/download/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk',
            githubSha256Url: 'https://github.com/halfmoon82/nomoto/releases/download/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk.sha256',
            sha256: SAMPLE_APK_SHA,
            size: 16200100,
          },
        ],
      },
      {
        tag: 'desktop-v2.1.0',
        version: '2.1.0',
        notes: '新增：Mac 桌面壳 DMG 双源检查与流式校验下载\n修复：首选超时自动切备用源',
        releaseUrl: 'https://github.com/halfmoon82/nomoto/releases/tag/desktop-v2.1.0',
        assets: [
          {
            name: 'NoMoTo-2.1.0-arm64.dmg',
            ossUrl: 'https://nomoto.socialmore.net/releases/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg',
            ossSha256Url: 'https://nomoto.socialmore.net/releases/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg.sha256',
            githubUrl: 'https://github.com/halfmoon82/nomoto/releases/download/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg',
            githubSha256Url: 'https://github.com/halfmoon82/nomoto/releases/download/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg.sha256',
            sha256: SAMPLE_DMG_SHA,
            size: 98123456,
          },
        ],
      },
    ],
  };
}

function sampleGithubReleases() {
  return [
    {
      tag_name: 'v2.1.0',
      html_url: 'https://github.com/halfmoon82/nomoto/releases/tag/v2.1.0',
      body: '新增：三端国内默认 OSS 更新\n修复：跨页费用结算与后台自愈',
      draft: false,
      prerelease: false,
      assets: [],
    },
    {
      tag_name: 'app-v2.1.0',
      html_url: 'https://github.com/halfmoon82/nomoto/releases/tag/app-v2.1.0',
      body: '新增：Android 原生双源探活与互备下载\n修复：旧版域名校验死锁',
      draft: false,
      prerelease: false,
      assets: [
        {
          name: 'nomoto-2026-12-11-v2.1.0.apk',
          browser_download_url: 'https://github.com/halfmoon82/nomoto/releases/download/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk',
          size: 16200100,
        },
        {
          name: 'nomoto-2026-12-11-v2.1.0.apk.sha256',
          browser_download_url: 'https://github.com/halfmoon82/nomoto/releases/download/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk.sha256',
          size: 98,
        },
      ],
    },
    {
      tag_name: 'desktop-v2.1.0',
      html_url: 'https://github.com/halfmoon82/nomoto/releases/tag/desktop-v2.1.0',
      body: '新增：Mac 桌面壳 DMG 双源检查与流式校验下载\n修复：首选超时自动切备用源',
      draft: false,
      prerelease: false,
      assets: [
        {
          name: 'NoMoTo-2.1.0-arm64.dmg',
          browser_download_url: 'https://github.com/halfmoon82/nomoto/releases/download/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg',
          size: 98123456,
        },
        {
          name: 'NoMoTo-2.1.0-arm64.dmg.sha256',
          browser_download_url: 'https://github.com/halfmoon82/nomoto/releases/download/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg.sha256',
          size: 92,
        },
      ],
    },
  ];
}

test('仓库双向等价归一：halfmoon82/multiagent-autoloop ⇄ halfmoon82/nomoto 大小写不敏感等价且不误伤其他仓库', () => {
  assert.equal(CANONICAL_NOMOTO_REPO, 'halfmoon82/nomoto');
  assert.equal(LEGACY_NOMOTO_REPO, 'halfmoon82/multiagent-autoloop');
  assert.equal(RELEASE_REPO, 'halfmoon82/nomoto');

  for (const variant of [
    'halfmoon82/multiagent-autoloop',
    'HalfMoon82/MultiAgent-Autoloop',
    'HALFMOON82/NOMOTO',
    'halfmoon82/nomoto',
  ]) {
    assert.equal(isNomotoRepoAlias(variant), true, variant);
    assert.equal(canonicalizeRepo(variant), 'halfmoon82/nomoto', variant);
  }
  assert.equal(isNomotoRepoAlias('halfmoon82/liuxue-agent'), false);
  assert.equal(canonicalizeRepo('halfmoon82/liuxue-agent'), 'halfmoon82/liuxue-agent');
  assert.equal(canonicalizeRepo('not a repo'), null);

  assert.equal(sameRepo('HalfMoon82/MultiAgent-Autoloop', 'halfmoon82/nomoto'), true);
  assert.equal(sameRepo('halfmoon82/nomoto', 'HALFMOON82/MULTIAGENT-AUTOLOOP'), true);
  assert.equal(sameRepo('Owner/Repo', 'owner/repo'), true);
  assert.equal(sameRepo('halfmoon82/nomoto', 'halfmoon82/liuxue-agent'), false);

  assert.equal(canonicalizeRepo(repoFromRemote('git@github.com:HalfMoon82/MultiAgent-Autoloop.git')), 'halfmoon82/nomoto');
  assert.equal(sameRepo(repoFromRemote('git@github.com:HalfMoon82/MultiAgent-Autoloop.git'), 'halfmoon82/nomoto'), true);
  assert.equal(repoFromRemote('https://github.com/halfmoon82/nomoto.git'), 'halfmoon82/nomoto');
  assert.equal(repoFromRemote('git@github.com:halfmoon82/liuxue-agent.git'), 'halfmoon82/liuxue-agent');

  // 新旧仓库名生成的审阅请求事件 ID 完全一致（跨名去重），但 detail.repo 必须保留传入的实际字面值防现行只认旧名的规则拒审
  const legacyId = reviewRequestId({ repo: 'HalfMoon82/MultiAgent-Autoloop', pr: 889, head: 'abc1234' });
  const canonicalId = reviewRequestId({ repo: 'halfmoon82/nomoto', pr: 889, head: 'abc1234' });
  assert.equal(legacyId, canonicalId);
  const legacyReq = buildReviewRequest({ repo: 'halfmoon82/multiagent-autoloop', pr: 889, branch: 'feat/r7', headSha: 'abc1234' });
  assert.equal(legacyReq.id, canonicalId);
  assert.equal(JSON.parse(legacyReq.detail).repo, 'halfmoon82/multiagent-autoloop');
  assert.equal(sameRepo(JSON.parse(legacyReq.detail).repo, 'halfmoon82/nomoto'), true);
  const newReq = buildReviewRequest({ repo: 'halfmoon82/nomoto', pr: 889, branch: 'feat/r7', headSha: 'abc1234' });
  assert.equal(newReq.id, canonicalId);
  assert.equal(JSON.parse(newReq.detail).repo, 'halfmoon82/nomoto');
  assert.equal(parsePrCreate('gh pr create --head feat/r7 -R halfmoon82/multiagent-autoloop --title "r7"').repo, 'halfmoon82/multiagent-autoloop');
  assert.deepEqual(repoAliasesFor('halfmoon82/multiagent-autoloop'), ['halfmoon82/multiagent-autoloop', 'halfmoon82/nomoto']);
  assert.deepEqual(repoAliasesFor('halfmoon82/nomoto'), ['halfmoon82/nomoto', 'halfmoon82/multiagent-autoloop']);
});

test('在途 PR 审阅路由、状态键兼容与 review-claim 更名前后双别名回退不 BLOCKED', async t => {
  const root = makeTmp('tri-pr-state-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const rules = [{ name: 'PR独立审阅', cwd: '/proj/nomoto', when: { source: 'local', types: ['chain.pr.review'] } }];

  // 本机 origin 仍是旧地址、GitHub 事件是新地址（及反向）均放行，不报仓库不符
  const r1 = await prRouteFor({
    repo: 'halfmoon82/nomoto',
    project: '/proj/nomoto',
    rules,
    repoOf: async () => 'halfmoon82/multiagent-autoloop',
    rootOf: async () => null,
  });
  assert.equal(r1.ok, true);

  const r2 = await prRouteFor({
    repo: 'HalfMoon82/MultiAgent-Autoloop',
    project: '/proj/nomoto',
    rules,
    repoOf: async () => 'halfmoon82/nomoto',
    rootOf: async () => null,
  });
  assert.equal(r2.ok, true);

  // 更名前落盘的旧状态键 halfmoon82/multiagent-autoloop#feat/in-flight 在更名后巡检不重派第二条审阅事件
  writeFileSync(
    path.join(root, SWEEP_STATE_FILE),
    JSON.stringify({
      prs: {
        'halfmoon82/multiagent-autoloop#feat/in-flight': {
          number: 901,
          repo: 'halfmoon82/multiagent-autoloop',
          session: 'sess-901',
          project: '/proj/nomoto',
          branch: 'feat/in-flight',
          round: 1,
          at: Date.parse('2026-12-12T00:10:00Z'),
          reviewHead: '1111111111111111111111111111111111111111',
        },
      },
      reported: {},
    }),
  );

  assert.equal(
    findTrackedPrKey(JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8')).prs, 'halfmoon82/nomoto', 'feat/in-flight'),
    'halfmoon82/multiagent-autoloop#feat/in-flight',
  );

  // CLI 幂等重登记新名也不会写双键
  recordRegisteredPr(root, { repo: 'halfmoon82/nomoto', pr: 901, branch: 'feat/in-flight', session: 'sess-other' });
  const afterRecord = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  assert.deepEqual(Object.keys(afterRecord.prs), ['halfmoon82/multiagent-autoloop#feat/in-flight']);

  const posted = [];
  const sweeper = createPrReviewSweeper({
    root,
    now: () => Date.parse('2026-12-12T00:15:00Z'),
    readRules: async () => rules,
    repoOf: async () => 'halfmoon82/multiagent-autoloop',
    readAudit: async () => [{
      kind: 'normal',
      decision: 'allowed',
      toolKind: 'execute',
      session: 'sess-901',
      project: '/proj/nomoto',
      at: '2026-12-12T00:12:00Z',
      command: 'gh pr create --head feat/in-flight --repo halfmoon82/nomoto --title "r7"',
    }],
    lookupPr: async () => ({
      number: 901,
      state: 'OPEN',
      title: 'r7',
      headSha: '1111111111111111111111111111111111111111',
      repo: 'halfmoon82/nomoto',
    }),
    postEvent: async ev => { posted.push(ev); return {}; },
    readRuns: async () => [],
    wake: async () => {},
    log: () => {},
  });
  const swept = await sweeper.sweep();
  assert.deepEqual(swept.requested, [], '旧键已跟踪的在途 PR 更名后不得重复派审');
  assert.equal(posted.length, 0);

  // 线上尚未改名时，registerPrForReview 与巡检 lookupPr 遇 halfmoon82/nomoto 未解析必须自动回退旧别名，且产出的事件 detail.repo 为实际可解析的旧名
  const regBeforeRename = await registerPrForReview({
    repo: 'halfmoon82/nomoto',
    pr: 902,
    session: 'sess-902',
    project: '/proj/nomoto',
    rules,
    repoOf: async () => 'halfmoon82/multiagent-autoloop',
    lookupPr: async ({ repo: targetRepo, pr: num }) => {
      if (targetRepo === 'halfmoon82/nomoto') {
        throw new Error("GraphQL: Could not resolve to a Repository with the name 'halfmoon82/nomoto'.");
      }
      return { number: num, state: 'OPEN', title: 'pre-rename', isDraft: false, headRefName: 'feat/pre-rename', headSha: '22222222' };
    },
    postEvent: async ev => { posted.push(ev); return {}; },
  });
  assert.equal(regBeforeRename.registered, true, '线上未改名时 registerPrForReview 应自动回退旧别名查 PR');
  assert.equal(JSON.parse(posted.at(-1).detail).repo, 'halfmoon82/multiagent-autoloop', '回退旧名查到的 PR 审阅事件须带实际旧名');

  // 直接传入旧名登记、巡检自动登记与 CHANGES 返工事件均保留旧名字面值，绝不强改 halfmoon82/nomoto 触发规则 BLOCKED
  const regLegacy = await registerPrForReview({
    repo: 'halfmoon82/multiagent-autoloop',
    pr: 903,
    session: 'sess-903',
    project: '/proj/nomoto',
    rules,
    repoOf: async () => 'halfmoon82/multiagent-autoloop',
    lookupPr: async ({ pr: num }) => ({ number: num, state: 'OPEN', title: 'legacy', isDraft: false, headRefName: 'feat/legacy-903', headSha: '33333333' }),
    postEvent: async ev => { posted.push(ev); return {}; },
  });
  assert.equal(regLegacy.registered, true);
  assert.equal(JSON.parse(posted.at(-1).detail).repo, 'halfmoon82/multiagent-autoloop');

  const sweepEvents = [];
  const reworkRules = [
    ...rules,
    { name: 'PR返工', cwd: '/proj/nomoto', when: { source: 'local', types: ['chain.pr.rework'] } },
  ];
  const root2 = makeTmp('tri-pr-legacy-sweep-');
  t.after(() => rmSync(root2, { recursive: true, force: true }));
  const runs2 = [];
  const sweeper2 = createPrReviewSweeper({
    root: root2,
    now: () => Date.parse('2026-12-12T00:20:00Z'),
    readRules: async () => reworkRules,
    repoOf: async () => 'halfmoon82/multiagent-autoloop',
    readAudit: async () => [{
      kind: 'normal',
      decision: 'allowed',
      toolKind: 'execute',
      session: 'sess-904',
      project: '/proj/nomoto',
      at: '2026-12-12T00:18:00Z',
      command: 'gh pr create --head feat/legacy-904 --repo halfmoon82/multiagent-autoloop --title "r7-legacy"',
    }],
    lookupPr: async ({ repo: r }) => ({
      number: 904,
      state: 'OPEN',
      title: 'r7-legacy',
      headSha: '4444444444444444444444444444444444444444',
      repo: r || 'halfmoon82/multiagent-autoloop',
    }),
    postEvent: async ev => { sweepEvents.push(ev); return {}; },
    readRuns: async () => runs2,
    wake: async () => {},
    log: () => {},
  });
  await sweeper2.sweep();
  assert.equal(sweepEvents.length, 1);
  assert.equal(JSON.parse(sweepEvents[0].detail).repo, 'halfmoon82/multiagent-autoloop', '巡检登记审阅请求须保留远端实际旧名');
  runs2.push({
    id: 950,
    rule: 'PR独立审阅',
    state: 'done',
    summary: 'VERDICT: CHANGES',
    events: [{ type: 'chain.pr.review', subject: 'pr-904' }],
  });
  await sweeper2.sweep();
  assert.equal(sweepEvents.length, 2);
  assert.equal(sweepEvents[1].type, 'chain.pr.rework');
  assert.equal(JSON.parse(sweepEvents[1].detail).repo, 'halfmoon82/multiagent-autoloop', '巡检派发返工请求须保留远端实际旧名');

  // pr-review-register.mjs CLI 实跑：传入旧名 halfmoon82/multiagent-autoloop 时投递到 Hub 的事件与跟踪表均保留旧名字面值
  const cliHome = makeTmp('tri-reg-cli-home-');
  const cliProj = makeTmp('tri-reg-cli-proj-');
  const cliBin = makeTmp('tri-reg-cli-bin-');
  const hubEvents = [];
  const cliHub = await fakeHub((req, res, body) => {
    if (req.method === 'POST' && req.url === '/v1/events') {
      hubEvents.push(JSON.parse(body));
      return json(res, { ok: true, duplicate: false });
    }
    return json(res, { ok: true });
  });
  t.after(async () => {
    await close(cliHub.server);
    rmSync(cliHome, { recursive: true, force: true });
    rmSync(cliProj, { recursive: true, force: true });
    rmSync(cliBin, { recursive: true, force: true });
  });
  spawnSync('git', ['init'], { cwd: cliProj, encoding: 'utf8' });
  spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/halfmoon82/multiagent-autoloop.git'], { cwd: cliProj, encoding: 'utf8' });
  writeFileSync(path.join(cliHome, 'config.json'), JSON.stringify({
    url: cliHub.url,
    owner: 'owner-key',
    source: { key: 'src-key', name: 'local' },
  }));
  writeFileSync(path.join(cliHome, 'rules.json'), JSON.stringify({
    rules: [{ name: 'PR独立审阅', cwd: cliProj, when: { source: 'local', types: ['chain.pr.review'] } }],
  }));
  const fakeGh = path.join(cliBin, 'gh');
  writeFileSync(
    fakeGh,
    `#!${process.execPath}\nconst args = process.argv.slice(2);\nconst r = args[args.indexOf('--repo') + 1];\nif (r !== 'halfmoon82/multiagent-autoloop') { console.error('Could not resolve to a Repository'); process.exit(1); }\nconsole.log(JSON.stringify({ number: 933, state: 'OPEN', title: 'cli-r7', isDraft: false, headRefName: 'feat/cli-933', headRefOid: '55555555' }));\n`,
    { mode: 0o755 },
  );
  await promisify(execFile)(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/pr-review-register.mjs'), '--repo', 'halfmoon82/multiagent-autoloop', '--pr', '933', '--session', 'sess-cli-933'],
    {
      cwd: cliProj,
      encoding: 'utf8',
      env: { ...process.env, AGENT_AUTOLOOP_HOME: cliHome, PATH: `${cliBin}:${process.env.PATH || ''}` },
    },
  );
  assert.equal(hubEvents.length, 1);
  assert.equal(JSON.parse(hubEvents[0].detail).repo, 'halfmoon82/multiagent-autoloop');
  const cliState = JSON.parse(readFileSync(path.join(cliHome, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(cliState.prs['halfmoon82/multiagent-autoloop#feat/cli-933'].repo, 'halfmoon82/multiagent-autoloop');

  // review-claim：线上尚未执行真实改名时，传 halfmoon82/nomoto 遇 Could not resolve 自动回退旧名成功占位
  const ghCalls = [];
  const comments = [];
  const claims = createReviewClaims({
    now: () => Date.parse('2026-12-12T01:00:00Z'),
    runner: async (_cmd, args) => {
      ghCalls.push(args);
      const repoIdx = args.indexOf('-R');
      const targetRepo = repoIdx >= 0 ? args[repoIdx + 1] : '';
      if (targetRepo === 'halfmoon82/nomoto') {
        throw new Error('GraphQL: Could not resolve to a Repository with the name \'halfmoon82/nomoto\'.');
      }
      if (args[1] === 'view') {
        return { stdout: JSON.stringify({ headRefOid: 'abcdef123456', state: 'OPEN', comments }) };
      }
      if (args[1] === 'comment') {
        comments.push({ body: args[args.indexOf('--body') + 1], createdAt: '2026-12-12T01:00:00Z' });
        return { stdout: '' };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    },
  });
  const claimed = await claims.claim({ pr: '889', repo: 'HalfMoon82/NoMoTo', holder: 'hub-pr-review-889' });
  assert.equal(claimed.ok, true);
  assert.ok(ghCalls.some(args => args.includes('halfmoon82/multiagent-autoloop')), '线上未改名时自动回退旧别名');

  // playbook 已写入新旧仓库等价说明与双源指引
  const playbook = readFileSync(path.join(REPO_ROOT, 'docs/install/playbook.md'), 'utf8');
  assert.match(playbook, /halfmoon82\/nomoto/);
  assert.match(playbook, /nomoto\.socialmore\.net/);
});

test('三产品线 tag 前缀隔离、URL 精确主机名白名单与 CSP 绝不放宽', () => {
  assert.deepEqual(TAG_PREFIX, { console: 'v', app: 'app-v', desktop: 'desktop-v' });
  assert.equal(parseTag('v2.1.0', 'console'), '2.1.0');
  assert.equal(parseTag('app-v2.1.0', 'app'), '2.1.0');
  assert.equal(parseTag('desktop-v2.1.0', 'desktop'), '2.1.0');
  assert.equal(parseTag('desktop-v2.1.0', 'console'), null);
  assert.equal(parseTag('desktop-v2.1.0', 'app'), null);
  assert.equal(parseTag('app-v2.1.0', 'desktop'), null);
  assert.equal(parseTag('v2.1.0', 'desktop'), null);

  const normalized = normalizeCatalogReleases(sampleCatalog());
  const desktopEval = evaluateReleases({ releases: normalized, kind: 'desktop', current: '2.0.0' });
  assert.equal(desktopEval.status, 'update-available');
  assert.equal(desktopEval.tag, 'desktop-v2.1.0');
  assert.equal(desktopEval.dmg.name, 'NoMoTo-2.1.0-arm64.dmg');

  // 严格域名白名单：允许自有 OSS 与 GitHub，拒绝前缀/后缀伪造域名、HTTP、路径穿越与凭据注入
  assert.equal(isAllowedUpdateUrl('https://nomoto.socialmore.net/releases/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk'), true);
  assert.equal(isAllowedUpdateUrl('https://github.com/halfmoon82/nomoto/releases/download/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk'), true);
  for (const evil of [
    'http://nomoto.socialmore.net/releases/app-v2.1.0/nomoto.apk',
    'https://nomoto.socialmore.net.evil.com/releases/app-v2.1.0/nomoto.apk',
    'https://evil-nomoto.socialmore.net/releases/app-v2.1.0/nomoto.apk',
    'https://sub.nomoto.socialmore.net/releases/app-v2.1.0/nomoto.apk',
    'https://github.com.evil.example/x.apk',
    'https://nomoto.socialmore.net@evil.com/x.apk',
    'https://nomoto.socialmore.net:8443/x.apk',
    'https://nomoto.socialmore.net/releases/../etc/passwd',
    'file:///tmp/nomoto.apk',
    '',
    null,
  ]) {
    assert.equal(isAllowedUpdateUrl(evil), false, `必须拒绝非白名单地址: ${evil}`);
  }

  // 前端 CSP 保持 connect-src 'self' / 'none' 绝不放宽
  const csp = securityHeaders()['content-security-policy'];
  assert.match(csp, /connect-src 'self'(?:;|$)/);
  assert.doesNotMatch(csp, /socialmore\.net|github\.com/);
  const shellHtml = readFileSync(path.join(REPO_ROOT, 'desktop/src/shell.html'), 'utf8');
  assert.match(shellHtml, /connect-src 'none'/);
  assert.doesNotMatch(shellHtml, /connect-src[^;"]*https?:/);
});

test('双源 <=1.5s 探活与互备：国内默认命中 OSS、超时/故障回退 GitHub、海外默认 GitHub 限流回退 OSS', async () => {
  assert.equal(PROBE_TIMEOUT_MS, 1500);

  // 1. 国内（CF-IPCountry: CN 或无第三方地区头直连）OSS 正常 -> 命中 OSS
  const ossHitCalls = [];
  const ossHit = await checkDualSourceUpdate({
    kind: 'console',
    current: '2.0.0',
    headers: { 'cf-ipcountry': 'CN' },
    fetchImpl: async url => {
      ossHitCalls.push(url);
      if (url === OSS_CATALOG_URL) return { ok: true, status: 200, json: async () => sampleCatalog() };
      throw new Error('不应请求备用源');
    },
  });
  assert.equal(ossHit.status, 'update-available');
  assert.equal(ossHit.source, 'oss');
  assert.equal(ossHit.fallbackUsed, false);
  assert.deepEqual(ossHitCalls, [OSS_CATALOG_URL]);

  // 2. OSS 超过探活阈值（模拟 >1.5s 挂起被 AbortSignal 中断）-> 自动回退 GitHub 并显式标记实际来源
  const started = Date.now();
  const fallbackHit = await checkDualSourceUpdate({
    kind: 'console',
    current: '2.0.0',
    probeTimeoutMs: 60,
    fetchImpl: async (url, init) => {
      if (url === OSS_CATALOG_URL) {
        return await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
        });
      }
      if (url === RELEASES_API) return { ok: true, status: 200, json: async () => sampleGithubReleases() };
      throw new Error(`unexpected ${url}`);
    },
  });
  assert.ok(Date.now() - started < 1200, 'OSS 探活超时必须在预算内中断回退');
  assert.equal(fallbackHit.status, 'update-available');
  assert.equal(fallbackHit.source, 'github');
  assert.equal(fallbackHit.preferredSource, 'oss');
  assert.equal(fallbackHit.fallbackUsed, true);

  // 3. 海外地区（CF-IPCountry: US）默认走 GitHub；遇 GitHub 403 限流自动回退 OSS
  const overseasFallback = await checkDualSourceUpdate({
    kind: 'console',
    current: '2.0.0',
    headers: { 'cf-ipcountry': 'US' },
    fetchImpl: async url => {
      if (url === RELEASES_API) return { ok: false, status: 403 };
      if (url === OSS_CATALOG_URL) return { ok: true, status: 200, json: async () => sampleCatalog() };
      throw new Error(`unexpected ${url}`);
    },
  });
  assert.equal(overseasFallback.status, 'update-available');
  assert.equal(overseasFallback.preferredSource, 'github');
  assert.equal(overseasFallback.source, 'oss');
  assert.equal(overseasFallback.fallbackUsed, true);

  // 4. GitHub 作为首选源挂起超时（如手动切源或海外出口抖动）也须在 probeTimeoutMs 预算内中断并回退 OSS
  const ghTimeoutStart = Date.now();
  const ghTimeoutFallback = await checkDualSourceUpdate({
    kind: 'console',
    current: '2.0.0',
    headers: { 'cf-ipcountry': 'US' },
    probeTimeoutMs: 60,
    fetchImpl: async (url, init) => {
      if (url.startsWith('https://api.github.com/')) {
        return await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
        });
      }
      if (url === OSS_CATALOG_URL) return { ok: true, status: 200, json: async () => sampleCatalog() };
      throw new Error(`unexpected ${url}`);
    },
  });
  assert.ok(Date.now() - ghTimeoutStart < 1200, 'GitHub 首选探活挂起也必须在预算内中断回退 OSS');
  assert.equal(ghTimeoutFallback.source, 'oss');
  assert.equal(ghTimeoutFallback.fallbackUsed, true);
});

test('本机网页无 cf-ipcountry：按 /cdn-cgi/trace 的 loc 选源；显式 source > header > trace > 默认 OSS', async () => {
  assert.equal(OSS_TRACE_URL, `${OSS_ORIGIN}/cdn-cgi/trace`);
  assert.equal(isAllowedUpdateUrl(OSS_TRACE_URL), true);
  assert.equal(isAllowedUpdateUrl('https://dl.nomoto.socialmore.net/cdn-cgi/trace'), false, 'dl. 不在白名单');
  const traceBody = loc => `fl=1\nip=1.2.3.4\nloc=${loc}\ntls=TLSv1.3\n`;
  const mk = ({ loc, traceImpl }) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push(url);
      if (url === OSS_TRACE_URL) return traceImpl ? traceImpl(init) : { ok: true, status: 200, text: async () => traceBody(loc) };
      if (url === OSS_CATALOG_URL) return { ok: true, status: 200, json: async () => sampleCatalog() };
      if (url === RELEASES_API) return { ok: true, status: 200, json: async () => [] };
      throw new Error(`unexpected ${url}`);
    };
    return { calls, fetchImpl };
  };
  const run = (extra, impl) => checkDualSourceUpdate({ kind: 'console', current: '2.0.0', fetchImpl: impl.fetchImpl, ...extra });

  const cn = mk({ loc: 'CN' });
  assert.equal((await run({}, cn)).preferredSource, 'oss');
  const us = mk({ loc: 'US' });
  assert.equal((await run({}, us)).preferredSource, 'github');
  assert.ok(us.calls.includes(OSS_TRACE_URL));

  // 显式 source / 有效 header 优先，且不发 trace 请求
  const explicit = mk({ loc: 'US' });
  assert.equal((await run({ source: 'oss' }, explicit)).preferredSource, 'oss');
  assert.equal(explicit.calls.includes(OSS_TRACE_URL), false);
  const header = mk({ loc: 'US' });
  assert.equal((await run({ headers: { 'cf-ipcountry': 'CN' } }, header)).preferredSource, 'oss');
  assert.equal(header.calls.includes(OSS_TRACE_URL), false);

  // trace 超时 / 非 2xx / 格式错误 / 抛错：不抛错，默认 OSS
  const hung = mk({ traceImpl: init => new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })) });
  const t0 = Date.now();
  assert.equal((await run({ probeTimeoutMs: 60 }, hung)).preferredSource, 'oss');
  assert.ok(Date.now() - t0 < 1200);
  for (const traceImpl of [
    async () => ({ ok: false, status: 500, text: async () => '' }),
    async () => ({ ok: true, status: 200, text: async () => 'loc=usa\nloc=\n<html>' }),
    async () => ({ ok: true, status: 200, text: async () => { throw new Error('boom'); } }),
    async () => { throw new Error('network'); },
  ]) {
    const bad = mk({ traceImpl });
    const r = await run({}, bad);
    assert.equal(r.preferredSource, 'oss');
    assert.equal(r.status, 'update-available');
  }
});

test('网页管理后台：完整保留「交给会话处理」，预填无 && 串链、保持主工作区常驻 main，支持手动切源', () => {
  const cmd = updateCommand('v2.1.0');
  assert.equal(cmd.includes('&&'), false, '更新命令不得含 && 串链');
  assert.match(cmd, /git checkout main/);
  assert.match(cmd, /git merge --ff-only v2\.1\.0/);
  assert.doesNotMatch(cmd, /git checkout v2\.1\.0/, '不得切 detached HEAD');

  const prompt = handoffPrompt({
    tag: 'v2.1.0',
    source: 'oss',
    releaseUrl: 'https://github.com/halfmoon82/nomoto/releases/tag/v2.1.0',
    notes: '新增双源更新',
  });
  assert.equal(prompt.includes('&&'), false, '交给会话处理提示词不得含 && 串链');
  assert.match(prompt, /v2\.1\.0/);
  assert.match(prompt, /nomoto\.socialmore\.net/);
  assert.match(prompt, /git checkout main/);
  assert.match(prompt, /git merge --ff-only v2\.1\.0/);
  assert.doesNotMatch(prompt, /git checkout v2\.1\.0/);
  assert.match(prompt, /重启前先向我确认/);

  const hubPrompt = hubHandoffPrompt({ current: '1.8.1', tag: 'v1.9.0' });
  assert.equal(hubPrompt.includes('&&'), false);
  assert.match(hubPrompt, /独立授权/);

  const ossView = webUpdateView({
    status: 'update-available',
    current: '2.0.0',
    latest: '2.1.0',
    tag: 'v2.1.0',
    source: 'oss',
    fallbackUsed: false,
    releaseUrl: 'https://github.com/halfmoon82/nomoto/releases/tag/v2.1.0',
    notes: 'n',
    repoPath: '/repo/nomoto',
  });
  assert.equal(ossView.source, 'oss');
  assert.match(ossView.sourceLabel, /nomoto\.socialmore\.net/);
  assert.equal(ossView.switchSource, 'github');
  assert.equal(ossView.switchLabel, '切至 GitHub 源');

  const ghFallbackView = webUpdateView({
    status: 'update-available',
    current: '2.0.0',
    latest: '2.1.0',
    tag: 'v2.1.0',
    source: 'github',
    fallbackUsed: true,
    releaseUrl: 'https://github.com/halfmoon82/nomoto/releases/tag/v2.1.0',
    notes: 'n',
  });
  assert.equal(ghFallbackView.switchSource, 'oss');
  assert.equal(ghFallbackView.switchLabel, '重试 OSS 源');

  // 恶意 releaseUrl（如 javascript:）在前端视图模型层即被拦截回退为受信任且当前可解析的兼容 GitHub tag 地址
  const xssView = webUpdateView({
    status: 'update-available',
    current: '2.0.0',
    latest: '2.1.0',
    tag: 'v2.1.0',
    source: 'oss',
    releaseUrl: 'javascript:alert(1)',
    tarballUrl: 'https://nomoto.socialmore.net.evil.com/a.tar.gz',
    sha256Url: 'https://nomoto.socialmore.net/releases/%2e%2e/SHA256SUMS',
    notes: 'n',
  });
  assert.equal(xssView.releaseUrl, 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/v2.1.0');
  assert.equal(xssView.tarballUrl, '');
  assert.equal(xssView.sha256Url, '');

  // 线上更名前复制命令与缺省回退链接必须使用可解析的旧名 halfmoon82/multiagent-autoloop（更名后 GitHub 自动 301 重定向），且未提供归档包地址时不编造路径
  assert.match(cmd, /https:\/\/github\.com\/halfmoon82\/multiagent-autoloop\.git/);
  assert.doesNotMatch(cmd, /halfmoon82\/nomoto\.git/);
  const barePrompt = handoffPrompt({ tag: 'v2.1.0' });
  assert.match(barePrompt, /https:\/\/github\.com\/halfmoon82\/multiagent-autoloop\/releases\/tag\/v2\.1\.0/);
  assert.doesNotMatch(barePrompt, /releases\/v2\.1\.0\/multiagent-autoloop-2\.1\.0\.tar\.gz/);
});

test('线上更名前兼容合成地址与精确主机判定：清单缺省 GitHub 链接用旧名防 404，移动端源识别与切源不误标', async () => {
  const minimalCatalog = {
    schema: 1,
    releases: [
      {
        tag: 'app-v2.1.0',
        version: '2.1.0',
        notes: '仅给 OSS 相对路径',
        assets: [
          {
            name: 'nomoto-2026-12-11-v2.1.0.apk',
            path: 'releases/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk',
            sha256: SAMPLE_APK_SHA,
          },
        ],
      },
    ],
  };
  const norm = normalizeCatalogReleases(minimalCatalog);
  assert.equal(norm[0].html_url, 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/app-v2.1.0');
  assert.equal(norm[0].assets[0].githubUrl, 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk');
  assert.equal(norm[0].assets[0].githubSha256Url, 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk.sha256');

  const noHtmlEval = evaluateReleases({
    releases: [{ tag_name: 'v2.1.0', html_url: '', body: 'ok', draft: false, prerelease: false, assets: [] }],
    kind: 'console',
    current: '2.0.0',
  });
  assert.equal(noHtmlEval.releaseUrl, 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/v2.1.0');

  const ghChecked = await checkDualSourceUpdate({
    kind: 'console',
    current: '2.0.0',
    source: 'github',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => sampleGithubReleases() }),
  });
  assert.equal(ghChecked.sourceUrl, 'https://github.com/halfmoon82/multiagent-autoloop');

  // 路径中含 nomoto.socialmore.net 子串的 GitHub URL 不得被误判为 OSS 源；仅单源存在时切源不虚标
  const trickyGhApk = {
    name: 'nomoto-v2.1.0.apk',
    url: 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/app-v2.1.0/nomoto.socialmore.net.apk',
    sha256Url: 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/app-v2.1.0/nomoto.socialmore.net.apk.sha256',
    githubUrl: 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/app-v2.1.0/nomoto.socialmore.net.apk',
    githubSha256Url: 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/app-v2.1.0/nomoto.socialmore.net.apk.sha256',
  };
  const trickyView = mobileUpdateView({ status: 'update-available', tag: 'app-v2.1.0', apk: trickyGhApk }, '2.0.0');
  assert.equal(trickyView.source, 'github');
  const switchedMissingOss = selectApkSource({ ...trickyGhApk, source: 'github' }, 'oss');
  assert.equal(switchedMissingOss.source, 'github');
});

test('Android 存量 <=2.0.0 协商兼容（0 UPDATE_BAD_URL + OSS 浏览器逃生门）与新版 >=2.1.0 双源互备（含 HTTP 路由实测）', async t => {
  const root = makeTmp('tri-srv-');
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [], spending: {}, totals: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const sessions = { async list() { return []; }, async listArchived() { return []; }, dispose() {} };

  let ossDown = false;
  const updateFetch = async url => {
    if (url === OSS_CATALOG_URL) {
      if (ossDown) throw new Error('OSS timeout');
      return { ok: true, status: 200, json: async () => sampleCatalog() };
    }
    if (url === RELEASES_API) return { ok: true, status: 200, json: async () => sampleGithubReleases() };
    throw new Error(`unexpected ${url}`);
  };

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'secret',
    host: '127.0.0.1',
    root,
    rulesFile,
    deviceAuth,
    updateFetch,
  }, sessions);
  const baseUrl = await listen(server);
  t.after(async () => {
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });

  const binding = deviceAuth.createBinding();
  const bound = deviceAuth.bindDevice({ token: binding.token, name: 'Pixel', platform: 'Android' });
  const mobileHeaders = {
    accept: 'application/json',
    'x-console-request': '1',
    'x-device-token': bound.deviceToken,
    'cf-ipcountry': 'CN',
  };

  // 1) 存量 <=2.0.0 旧版 APK 请求（不带 ?sources=oss,github）：
  //    强制返回 https://github.com/... 地址（确保旧壳 url.startsWith("https://github.com/") 为 true，0 UPDATE_BAD_URL），
  //    同时国内态将 releaseUrl 指向 https://nomoto.socialmore.net/#download 并在 notes 首行提供高速下载逃生门
  const legacyRes = await fetch(`${baseUrl}/api/mobile/update-check?current=2.0.0`, { headers: mobileHeaders });
  assert.equal(legacyRes.status, 200);
  const legacy = await legacyRes.json();
  assert.equal(legacy.status, 'update-available');
  assert.equal(legacy.legacyCompat, true);
  assert.equal(legacy.apk.url.startsWith('https://github.com/'), true, '旧版 APK 必须收到 GitHub 地址防 UPDATE_BAD_URL');
  assert.equal(legacy.apk.sha256Url.startsWith('https://github.com/'), true, '旧版 sha256 必须收到 GitHub 地址防 UPDATE_BAD_URL');
  assert.equal(legacy.releaseUrl, OSS_DOWNLOAD_URL, '国内旧版逃生门应指向 OSS 下载区');
  assert.match(legacy.notes.split('\n')[0], /nomoto\.socialmore\.net/);

  // 2) 新版 App（>=2.1.0，前端 requestUpdateCheck 自动带 ?sources=oss,github）：国内命中 OSS 并下发双源列表供原生互备
  const client = { origin: baseUrl, tokenStore: { get: async () => bound.deviceToken } };
  const modern = await requestUpdateCheck(client, '2.0.0', {
    fetchImpl: (url, init) => fetch(url, { ...init, headers: { ...init.headers, 'cf-ipcountry': 'CN' } }),
  });
  assert.equal(modern.status, 'update-available');
  assert.equal(modern.legacyCompat, false);
  assert.equal(modern.source, 'oss');
  assert.equal(modern.apk.url.startsWith(`${OSS_ORIGIN}/releases/app-v2.1.0/`), true);
  assert.equal(modern.apk.sha256Url.startsWith(`${OSS_ORIGIN}/releases/app-v2.1.0/`), true);
  assert.equal(Array.isArray(modern.apk.sources), true);
  assert.deepEqual(modern.apk.sources.map(s => s.source), ['oss', 'github']);

  const mView = mobileUpdateView(modern, '2.0.0');
  assert.equal(mView.installable, true);
  assert.equal(mView.source, 'oss');
  assert.match(mView.title, /nomoto\.socialmore\.net/, '移动端实际渲染标题须显式包含命中源');
  assert.equal(mView.primaryActionLabel, '从 OSS 下载并校验安装');
  assert.equal(mView.switchActionLabel, '改用 GitHub 源');

  // 手动切换 APK 下载源到 GitHub：视图状态与动作文案须同步反映实际选中的 GitHub 下载源
  const switchedApk = selectApkSource(modern.apk, 'github');
  assert.equal(switchedApk.url.startsWith('https://github.com/'), true);
  const switchedView = mobileUpdateView({ ...modern, apk: switchedApk }, '2.0.0');
  assert.equal(switchedView.source, 'github');
  assert.equal(switchedView.primaryActionLabel, '从 GitHub 下载并校验安装');
  assert.equal(switchedView.switchActionLabel, '重试 OSS 源');
  assert.match(switchedView.title, /github\.com/);

  // 移动端前端视图与安装入口同样拒绝非白名单伪造后缀域名与编码路径穿越
  const spoofMobileView = mobileUpdateView({
    status: 'update-available',
    tag: 'app-v2.1.0',
    releaseUrl: 'https://nomoto.socialmore.net.evil.com/release',
    apk: {
      name: 'nomoto-v2.1.0.apk',
      url: 'https://nomoto.socialmore.net.evil.com/nomoto-v2.1.0.apk',
      sha256Url: 'https://nomoto.socialmore.net.evil.com/nomoto-v2.1.0.apk.sha256',
    },
  }, '2.0.0');
  assert.equal(spoofMobileView.installable, false);
  assert.equal(spoofMobileView.releaseUrl, '');
  const spoofInstall = await installUpdate({
    async downloadAndInstall() { throw new Error('不应调用原生桥'); },
  }, {
    name: 'nomoto-v2.1.0.apk',
    url: 'https://nomoto.socialmore.net.evil.com/nomoto-v2.1.0.apk',
    sha256Url: 'https://nomoto.socialmore.net.evil.com/nomoto-v2.1.0.apk.sha256',
  });
  assert.equal(spoofInstall.status, 'failed');
  assert.match(spoofInstall.message, /白名单/);

  // installUpdate 把双源候选一并传给原生 AutoloopUpdate 插件做 <=1.5s 探活与互备下载
  let nativeArg = null;
  const installOut = await installUpdate({
    async downloadAndInstall(arg) { nativeArg = arg; return { started: true, source: 'oss' }; },
  }, modern.apk);
  assert.equal(installOut.status, 'started');
  assert.equal(Array.isArray(nativeArg.sources), true);
  assert.equal(nativeArg.sources.length, 2);

  // 3) OSS 故障时，新版 App 与网页 /api/update-check 均自动回退 GitHub
  ossDown = true;
  const fallbackMobile = await checkMobileAppUpdate({ current: '2.0.0', sources: 'oss,github', fetchImpl: updateFetch });
  assert.equal(fallbackMobile.source, 'github');
  assert.equal(fallbackMobile.fallbackUsed, true);
  assert.equal(fallbackMobile.apk.url.startsWith('https://github.com/'), true);

  const webRes = await fetch(`${baseUrl}/api/update-check?source=oss`);
  const webJson = await webRes.json();
  assert.equal(webJson.source, 'github');
  assert.equal(webJson.fallbackUsed, true);
});

test('Android 原生 UpdateVerifier.java：URI.getHost() 精确主机名白名单与 SHA-256 校验实测', t => {
  const verifierSrc = path.join(REPO_ROOT, 'mobile/app/native/java/cool/autoloop/console/update/UpdateVerifier.java');
  const verifierJava = readFileSync(verifierSrc, 'utf8');
  assert.match(verifierJava, /uri\.getHost\(\)/);
  assert.match(verifierJava, /"nomoto\.socialmore\.net"/);
  assert.match(verifierJava, /"github\.com"/);
  assert.doesNotMatch(verifierJava, /url\.startsWith\("https:\/\/github\.com\/"\)/);
  const pluginJava = readFileSync(
    path.join(REPO_ROOT, 'mobile/app/native/java/cool/autoloop/console/update/AutoloopUpdate.java'),
    'utf8',
  );
  assert.match(pluginJava, /1500/);
  assert.match(pluginJava, /isAllowedRedirectUrl/);
  assert.match(pluginJava, /UPDATE_SHA_MISMATCH/);
  assert.doesNotMatch(pluginJava, /\.contains\("nomoto\.socialmore\.net"\)/, '原生层源归属须用 URI.getHost 精确匹配而非子串 contains');
  assert.match(pluginJava, /BadUrlException/, '重定向命中非白名单主机须立即以 UPDATE_BAD_URL 拒绝');

  const javac = spawnSync('javac', ['-version'], { encoding: 'utf8' });
  if (javac.status !== 0) {
    return;
  }
  const dir = makeTmp('tri-java-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const harnessSrc = path.join(dir, 'VerifierHarness.java');
  writeFileSync(
    harnessSrc,
    `import cool.autoloop.console.update.UpdateVerifier;
import java.io.File;
import java.io.FileOutputStream;
import java.net.URL;

public class VerifierHarness {
  private static void check(boolean cond, String msg) {
    if (!cond) throw new RuntimeException("ASSERT_FAIL: " + msg);
  }
  public static void main(String[] args) throws Exception {
    check(UpdateVerifier.isAllowedUrl("https://nomoto.socialmore.net/releases/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk"), "oss apk");
    check(UpdateVerifier.isAllowedUrl("https://github.com/halfmoon82/nomoto/releases/download/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk"), "github apk");
    String[] bad = new String[] {
      null, "",
      "http://nomoto.socialmore.net/releases/app-v2.1.0/nomoto.apk",
      "https://nomoto.socialmore.net.evil.com/releases/app-v2.1.0/nomoto.apk",
      "https://evil-nomoto.socialmore.net/releases/app-v2.1.0/nomoto.apk",
      "https://sub.nomoto.socialmore.net/x.apk",
      "https://github.com.evil.example/x.apk",
      "https://nomoto.socialmore.net@evil.com/x.apk",
      "https://nomoto.socialmore.net:8443/x.apk",
      "https://nomoto.socialmore.net/releases/../x.apk",
      "https://nomoto.socialmore.net/releases/%2e%2e/x.apk",
      "file:///sdcard/nomoto.apk"
    };
    for (String u : bad) {
      check(!UpdateVerifier.isAllowedUrl(u), "must reject: " + u);
    }
    check(UpdateVerifier.isAllowedRedirectUrl(new URL("https://objects.githubusercontent.com/github-production-release-asset/x.apk?jwt=" + "a".repeat(900))), "long gh jwt redirect");
    check(!UpdateVerifier.isAllowedRedirectUrl(new URL("https://objects.githubusercontent.com.evil.com/x.apk")), "evil redirect");
    check(!UpdateVerifier.isAllowedRedirectUrl(new URL("https://objects.githubusercontent.com/a\\b/x.apk")), "backslash redirect");
    check(!UpdateVerifier.isAllowedRedirectUrl(new URL("https://objects.githubusercontent.com/a/%2e%2e/x.apk")), "encoded traversal redirect");

    File f = new File(${JSON.stringify(path.join(dir, 'sample.apk'))});
    try (FileOutputStream out = new FileOutputStream(f)) { out.write("apk-v2.1.0-binary".getBytes("UTF-8")); }
    check(UpdateVerifier.matches(f, ${JSON.stringify(SAMPLE_APK_SHA)}), "sha match");
    check(!UpdateVerifier.matches(f, "0000000000000000000000000000000000000000000000000000000000000000"), "sha mismatch must block");
    System.out.println("JAVA_VERIFIER_OK");
  }
}
`,
  );

  const compiled = spawnSync('javac', ['-d', dir, verifierSrc, harnessSrc], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, `UpdateVerifier.java 编译失败: ${compiled.stderr}`);
  const ran = spawnSync('java', ['-cp', dir, 'VerifierHarness'], { encoding: 'utf8' });
  assert.equal(ran.status, 0, `VerifierHarness 运行失败: ${ran.stderr || ran.stdout}`);
  assert.match(ran.stdout, /JAVA_VERIFIER_OK/);
});

test('跨模块对齐 oss-release-mirror catalog.json、超长 GitHub 签名重定向 URL 与海外旧版 Android 回退边界', async () => {
  // 1) 对齐 scripts/lib/oss-release-mirror.mjs 真实产出的 catalog.json 结构：
  //    releaseUrl 为 OSS 目录前缀 releases/<tag>/（无 HTML 索引），html_url 为 GitHub Release 页；
  //    控制台校验文件为 SHA256SUMS-2.1.0（不得误造 404 的 .tar.gz.sha256 抢占）
  const mirrorCatalog = {
    schema: 1,
    baseUrl: 'https://nomoto.socialmore.net',
    repo: 'halfmoon82/multiagent-autoloop',
    releases: [
      {
        tag: 'v2.1.0',
        tag_name: 'v2.1.0',
        kind: 'console',
        version: '2.1.0',
        notes: '新增：双端流式发布\n修复：校验文件链接对齐',
        body: '新增：双端流式发布\n修复：校验文件链接对齐',
        releaseUrl: 'https://nomoto.socialmore.net/releases/v2.1.0/',
        githubReleaseUrl: 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/v2.1.0',
        html_url: 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/v2.1.0',
        assets: [
          {
            name: 'multiagent-autoloop-2.1.0.tar.gz',
            size: 412300,
            sha256: SAMPLE_APK_SHA,
            ossUrl: 'https://nomoto.socialmore.net/releases/v2.1.0/multiagent-autoloop-2.1.0.tar.gz',
            githubUrl: 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/v2.1.0/multiagent-autoloop-2.1.0.tar.gz',
            browser_download_url: 'https://nomoto.socialmore.net/releases/v2.1.0/multiagent-autoloop-2.1.0.tar.gz',
          },
          {
            name: 'SHA256SUMS-2.1.0',
            size: 128,
            sha256: SAMPLE_DMG_SHA,
            ossUrl: 'https://nomoto.socialmore.net/releases/v2.1.0/SHA256SUMS-2.1.0',
            githubUrl: 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/v2.1.0/SHA256SUMS-2.1.0',
            browser_download_url: 'https://nomoto.socialmore.net/releases/v2.1.0/SHA256SUMS-2.1.0',
          },
        ],
      },
      {
        tag: 'app-v2.1.0',
        tag_name: 'app-v2.1.0',
        kind: 'app',
        version: '2.1.0',
        notes: '新增：原生双源探活\n修复：旧版兼容',
        releaseUrl: 'https://nomoto.socialmore.net/releases/app-v2.1.0/',
        githubReleaseUrl: 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/app-v2.1.0',
        html_url: 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/app-v2.1.0',
        assets: [
          {
            name: 'nomoto-2026-12-11-v2.1.0.apk',
            size: 16200100,
            sha256: SAMPLE_APK_SHA,
            ossUrl: 'https://nomoto.socialmore.net/releases/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk',
            githubUrl: 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk',
            browser_download_url: 'https://nomoto.socialmore.net/releases/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk',
          },
          {
            name: 'nomoto-2026-12-11-v2.1.0.apk.sha256',
            size: 96,
            sha256: SAMPLE_DMG_SHA,
            ossUrl: 'https://nomoto.socialmore.net/releases/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk.sha256',
            githubUrl: 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk.sha256',
            browser_download_url: 'https://nomoto.socialmore.net/releases/app-v2.1.0/nomoto-2026-12-11-v2.1.0.apk.sha256',
          },
        ],
      },
    ],
  };

  const consoleChecked = await checkDualSourceUpdate({
    kind: 'console',
    current: '2.0.0',
    headers: { 'cf-ipcountry': 'CN' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => mirrorCatalog }),
  });
  assert.equal(consoleChecked.releaseUrl, 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/v2.1.0');
  assert.equal(consoleChecked.sha256Url, 'https://nomoto.socialmore.net/releases/v2.1.0/SHA256SUMS-2.1.0');

  // 2) 海外旧版 Android（CF-IPCountry: US）在 GitHub 403 回退到 OSS 时，不误注入国内网络提示或覆盖 GitHub releaseUrl
  const overseasLegacy = await checkMobileAppUpdate({
    current: '2.0.0',
    headers: { 'cf-ipcountry': 'US' },
    fetchImpl: async url => {
      if (url === RELEASES_API) return { ok: false, status: 403 };
      if (url === OSS_CATALOG_URL) return { ok: true, status: 200, json: async () => mirrorCatalog };
      throw new Error(`unexpected ${url}`);
    },
  });
  assert.equal(overseasLegacy.legacyCompat, true);
  assert.equal(overseasLegacy.releaseUrl, 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/app-v2.1.0');
  assert.doesNotMatch(overseasLegacy.notes, /国内网络/);

  // 3) GitHub Release 资产重定向常见的 >700 字节 JWT 预签名 URL 在 allowRedirectHosts=true 时放行，路径穿越仍拦截
  const longJwtRedirect = `https://objects.githubusercontent.com/github-production-release-asset-2e65be/12345/asset.apk?jwt=${'eyJhbGciOiJFUzI1NiJ9.'.repeat(40)}sig..ok`;
  assert.equal(isAllowedUpdateUrl(longJwtRedirect, { allowRedirectHosts: true }), true);
  assert.equal(isAllowedUpdateUrl('https://objects.githubusercontent.com/github-production/../secret.apk', { allowRedirectHosts: true }), false);
  assert.equal(isAllowedUpdateUrl('https://nomoto.socialmore.net/releases/%2e%2e/secret.apk'), false);
});

test('设计基线 verifier（surfaceId: tri-client-update-panel）核验全绿', async t => {
  const evidenceDir = makeTmp('tri-design-ev-');
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));
  const { manifest } = loadDesignManifest({
    projectRoot: REPO_ROOT,
    manifestPath: 'docs/design/2026-12-11-dual-release-landing/design-manifest.json',
  });
  const outcome = await verifyDualReleaseDesign({
    mode: 'verify',
    worktree: REPO_ROOT,
    evidenceDir,
    designBaseline: { manifest },
    contract: { surfaceIds: ['tri-client-update-panel'] },
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome.checks.filter(c => !c.ok)));
});
