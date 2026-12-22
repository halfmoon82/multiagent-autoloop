// 设计会话 publish：product-spec 确认后在目标项目独立分支提交 PRD 并开 PR。
// git 走真实临时仓 + 本地裸 origin；gh 与 vibe 走注入/假 CLI，CI 不联网、不调真实模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishProductSpec, buildPublishSnapshot, PUBLISH_ACTIONS } from '../src/design-publish.mjs';
import { extractProductSpec } from '../src/vibe-adapter.mjs';
import { loadDesignManifest } from '../src/design-baseline.mjs';
import { defaultGit } from '../src/git-safe.mjs';
import { createHash } from 'node:crypto';

const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'vibe-5.2.7');
const fakeVibe = path.join(fixtureDir, 'bin', 'vibe');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const SPEC = { title: '账单导出', goals: ['导出 CSV'], decisions: [] };
const TRANSCRIPT = `设计完成。\n\n\`\`\`product-spec\n${JSON.stringify(SPEC)}\n\`\`\`\n`;
const DIGEST = extractProductSpec(TRANSCRIPT).specDigest;

function makeProject({ attested = true } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), 'design-publish-'));
  const origin = path.join(base, 'origin.git');
  const root = path.join(base, 'project');
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  mkdirSync(root);
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 't@example.com');
  git(root, 'config', 'user.name', 't');
  writeFileSync(path.join(root, 'README.md'), 'hello\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'init');
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-u', 'origin', 'main');
  mkdirSync(path.join(root, '.vibe', 'plans', 'demo-plan'), { recursive: true });
  writeFileSync(path.join(root, '.vibe', '.keep'), '');
  writeFileSync(path.join(root, '.vibe', 'state.json'), JSON.stringify({ workflow_version: 4, execution_mode: 'sdd_first', session_gate: 's0_required', capability_contract_required: true }));
  if (attested) {
    mkdirSync(path.join(root, '.vibe', 'provider-actions'), { recursive: true });
    writeFileSync(path.join(root, '.vibe', 'provider-actions', 'capabilities-codex.json'), JSON.stringify({
      adapter_id: 'codex',
      facts: {
        'codex.agent': true, 'codex.shell': true, 'codex.subprocess': true, 'codex.worktree': true,
        'codex.visible_task.create': true, 'codex.visible_task.enter': true,
        'codex.visible_task.resume': true, 'codex.visible_task.wait': true,
        'codex.in_session_sdd': false,
      },
      observed_at: new Date().toISOString(),
      provenance: 'design-publish fixture',
      schema_version: 1,
      session_id: 'design-publish',
    }));
  }
  // .vibe 属于规划产物，不进入提交
  writeFileSync(path.join(root, '.git', 'info', 'exclude'), '.vibe/\n');
  // 模拟 vibe plan 产物（假 CLI 只回 JSON，不落盘）
  cpSync(path.join(fixtureDir, 'plan.json'), path.join(root, '.vibe', 'plans', 'demo-plan', 'plan.json'));
  cpSync(path.join(fixtureDir, 'nodes.json'), path.join(root, '.vibe', 'plans', 'demo-plan', 'nodes.json'));
  return { root, origin };
}

function makeRunner({ existingPr = null, failGh = false } = {}) {
  const calls = [];
  const runner = async (command, args, options = {}) => {
    calls.push({ command, args, cwd: options.cwd, env: options.env });
    if (command === fakeVibe) return { stdout: execFileSync(command, args, { cwd: options.cwd, encoding: 'utf8', env: options.env }) };
    if (command === 'git') return { stdout: await defaultGit(options.cwd, args, { env: options.env }) };
    if (command === 'gh') {
      if (failGh) throw new Error('gh boom');
      if (args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify(existingPr ? [existingPr] : []) };
      if (args[0] === 'pr' && args[1] === 'create') return { stdout: 'https://github.com/owner/repo/pull/7\n' };
    }
    throw new Error(`unexpected command ${command} ${args.join(' ')}`);
  };
  return { runner, calls };
}

const base = (root, runner, extra = {}) => ({
  projectRoot: root, planId: 'demo-plan', transcript: TRANSCRIPT, specDigest: DIGEST, confirm: true,
  runner, vibeCommand: fakeVibe, ...extra,
});

test('publish snapshot is server-built, whitelisted, and refuses deploy/release/credential/external actions', () => {
  const snap = buildPublishSnapshot({ planId: 'demo-plan', baseBranch: 'main' });
  assert.deepEqual(snap.actions, PUBLISH_ACTIONS);
  assert.deepEqual([...PUBLISH_ACTIONS], ['push-branch', 'create-pr']);
  assert.equal(snap.branch, 'docs/demo-plan');
  assert.throws(() => buildPublishSnapshot({ planId: 'demo-plan', baseBranch: 'HEAD' }), /游离 HEAD/);
  assert.throws(() => buildPublishSnapshot({ planId: 'demo-plan', baseBranch: 'main', actions: ['push-branch', 'deploy'] }), /禁止/);
  assert.throws(() => buildPublishSnapshot({ planId: 'demo-plan', baseBranch: 'main', actions: ['merge'] }), /授权/);
  assert.throws(() => buildPublishSnapshot({ planId: '../x', baseBranch: 'main' }), /planId/);
  assert.throws(() => buildPublishSnapshot({ planId: 'demo-plan', baseBranch: 'docs/demo-plan' }), /基线/);
});

test('publish requires confirm=true and a matching specDigest before touching anything', async () => {
  const { root } = makeProject();
  const { runner, calls } = makeRunner();
  let r = await publishProductSpec(base(root, runner, { confirm: false }));
  assert.equal(r.ok, false); assert.equal(r.error.code, 'confirmation_required');
  r = await publishProductSpec(base(root, runner, { specDigest: 'deadbeef' }));
  assert.equal(r.error.code, 'spec_digest_mismatch');
  r = await publishProductSpec(base(root, runner, { transcript: '没有 spec' }));
  assert.equal(r.error.code, 'spec_not_found');
  assert.equal(calls.length, 0);
  assert.equal(existsSync(path.join(root, '.vibe', 'plans', 'demo-plan', 'product-spec.input.json')), false);
});



test('publish pushes docs/<planId> from a temp worktree, opens a PR, and leaves main and the checkout untouched', async () => {
  const { root, origin } = makeProject();
  const mainBefore = git(origin, 'rev-parse', 'main');
  const { runner, calls } = makeRunner();
  const r = await publishProductSpec(base(root, runner));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.prUrl, 'https://github.com/owner/repo/pull/7');
  assert.equal(r.branch, 'docs/demo-plan');
  assert.equal(r.reused, false);
  // 原文写到 .vibe/plans/<planId>/product-spec.input.json
  const input = JSON.parse(readFileSync(path.join(root, '.vibe', 'plans', 'demo-plan', 'product-spec.input.json'), 'utf8'));
  assert.deepEqual(input, SPEC);
  // 远端有独立分支，main 不动
  assert.equal(git(origin, 'rev-parse', 'main'), mainBefore);
  assert.notEqual(git(origin, 'rev-parse', 'docs/demo-plan'), mainBefore);
  const files = git(origin, 'ls-tree', '-r', '--name-only', 'docs/demo-plan').split('\n');
  assert.ok(files.includes('docs/prd/demo-plan/product-spec.json'));
  assert.ok(files.includes('docs/prd/demo-plan/plan.json'));
  assert.ok(files.includes('docs/prd/demo-plan/nodes.json'));
  assert.ok(!files.some(f => f.startsWith('.vibe/')));
  // 主 checkout 仍在 main，工作区干净，临时 worktree 已清理
  assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(git(root, 'worktree', 'list').split('\n').length, 1);
  // 只执行快照内动作：没有 merge/release/deploy，push 目标只有 docs 分支
  const pushes = calls.filter(c => c.command === 'git' && c.args.includes('push'));
  assert.equal(pushes.length, 1);
  assert.match(pushes[0].args.find(arg => /:refs\/heads\/docs\/demo-plan$/.test(arg)), /^[0-9a-f]{40}:refs\/heads\/docs\/demo-plan$/);
  assert.ok(!pushes.some(p => p.args.some(a => /(^|[:/])main$/.test(a) || a.includes('--force'))));
  const gh = calls.filter(c => c.command === 'gh').map(c => c.args.slice(0, 2).join(' '));
  assert.deepEqual(gh, ['pr list', 'pr create']);
  const vibePlan = calls.find(c => c.command === fakeVibe && c.args[0] === 'plan');
  assert.ok(vibePlan, 'vibe plan 应经注入 runner 执行');
  const create = calls.find(c => c.command === 'gh' && c.args[1] === 'create');
  assert.deepEqual([create.args[create.args.indexOf('--base') + 1], create.args[create.args.indexOf('--head') + 1]], ['main', 'docs/demo-plan']);
  assert.equal(r.authorizationSnapshot.targetRepository, undefined);
  assert.deepEqual(r.authorizationSnapshot.actions, ['push-branch', 'create-pr']);
});

test('publish is idempotent: reruns reuse the branch and the existing PR instead of duplicating', async () => {
  const { root, origin } = makeProject();
  await publishProductSpec(base(root, makeRunner().runner));
  const head = git(origin, 'rev-parse', 'docs/demo-plan');
  const { runner, calls } = makeRunner({ existingPr: { url: 'https://github.com/owner/repo/pull/7', number: 7 } });
  const r = await publishProductSpec(base(root, runner));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.reused, true);
  assert.equal(r.prUrl, 'https://github.com/owner/repo/pull/7');
  assert.equal(git(origin, 'rev-parse', 'docs/demo-plan'), head);
  assert.ok(!calls.some(c => c.command === 'gh' && c.args[1] === 'create'));
  assert.equal(git(root, 'worktree', 'list').split('\n').length, 1);
});

test('publish refuses when the current branch is detached or equals the publish branch, and cleans up after gh failure', async () => {
  const { root } = makeProject();
  git(root, 'checkout', '-b', 'docs/demo-plan');
  let r = await publishProductSpec(base(root, makeRunner().runner));
  assert.equal(r.error.code, 'invalid_base_branch');
  git(root, 'checkout', 'main');
  git(root, 'checkout', '--detach');
  const detached = makeRunner();
  r = await publishProductSpec(base(root, detached.runner));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'invalid_base_branch');
  assert.ok(!detached.calls.some(c => c.command === 'git' && c.args[0] === 'push'));
  assert.ok(!detached.calls.some(c => c.command === 'gh'));
  git(root, 'checkout', 'main');
  r = await publishProductSpec(base(root, makeRunner({ failGh: true }).runner));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'publish_failed');
  assert.equal(git(root, 'worktree', 'list').split('\n').length, 1);
  assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
});

function addDesign(root, schema = 2) {
  mkdirSync(path.join(root, 'docs', 'design', 'demo'), { recursive: true });
  writeFileSync(path.join(root, 'docs', 'design', 'demo', 'reference.png'), 'reference');
  const manifest = {
    schema, designId: 'demo',
    artifacts: [{ path: 'docs/design/demo/reference.png', sha256: createHash('sha256').update('reference').digest('hex') }],
    surfaces: [{ id: 'overview', ...(schema === 2 ? { change: 'new' } : {}), route: '/', viewports: ['1440x900'], states: ['normal'], interactions: [], referencePaths: ['docs/design/demo/reference.png'] }],
  };
  const manifestPath = 'docs/design/demo/design-manifest.json';
  writeFileSync(path.join(root, manifestPath), JSON.stringify(manifest));
  return { manifestPath };
}

for (const options of [{}, { requireSchema2: false }]) {
  test(`publish rejects schema 1 before planning or runner calls (${Object.keys(options).length ? 'explicit bypass' : 'default'})`, async () => {
    const { root, origin } = makeProject();
    const design = addDesign(root, 1);
    const transcript = `\`\`\`product-spec\n${JSON.stringify({ ...SPEC, design })}\n\`\`\`\n`;
    const designDigest = loadDesignManifest({ projectRoot: root, manifestPath: design.manifestPath }).designDigest;
    const planDir = path.join(root, '.vibe', 'plans', 'demo-plan');
    const planningFiles = ['plan.json', 'nodes.json'];
    const before = planningFiles.map(file => readFileSync(path.join(planDir, file), 'utf8'));
    const mainBefore = git(origin, 'rev-parse', 'main');
    const { runner, calls } = makeRunner();
    const result = await publishProductSpec(base(root, runner, {
      transcript, specDigest: extractProductSpec(transcript).specDigest, designDigest,
      now: () => '2026-12-23T00:00:00.000Z', ...options,
    }));
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'INVALID_DESIGN_MANIFEST');
    assert.equal(calls.length, 0);
    assert.equal(existsSync(path.join(planDir, 'product-spec.input.json')), false);
    assert.deepEqual(planningFiles.map(file => readFileSync(path.join(planDir, file), 'utf8')), before);
    assert.equal(git(origin, 'rev-parse', 'main'), mainBefore);
    assert.equal(git(origin, 'branch', '--format=%(refname:short)'), 'main');
  });
}

test('publish requires the confirmed designDigest before writes and publishes one immutable approved design package', async () => {
  const { root, origin } = makeProject();
  const design = addDesign(root);
  const spec = { ...SPEC, design };
  const transcript = `设计完成。\n\n\`\`\`product-spec\n${JSON.stringify(spec)}\n\`\`\`\n`;
  const specDigest = extractProductSpec(transcript).specDigest;
  const missingRunner = makeRunner();
  let result = await publishProductSpec(base(root, missingRunner.runner, { transcript, specDigest, now: () => '2026-11-17T12:00:00.000Z' }));
  assert.equal(result.error.code, 'design_confirmation_required');
  assert.equal(missingRunner.calls.length, 0);
  assert.equal(existsSync(path.join(root, '.vibe', 'plans', 'demo-plan', 'product-spec.input.json')), false);
  const designDigest = loadDesignManifest({ projectRoot: root, manifestPath: design.manifestPath }).designDigest;
  const wrong = await publishProductSpec(base(root, makeRunner().runner, { transcript, specDigest, designDigest: '0'.repeat(64) }));
  assert.equal(wrong.error.code, 'design_digest_mismatch');
  result = await publishProductSpec(base(root, makeRunner().runner, { transcript, specDigest, designDigest, now: () => '2026-12-23T00:00:00.000Z' }));
  assert.equal(result.ok, true, JSON.stringify(result));
  const files = git(origin, 'ls-tree', '-r', '--name-only', 'docs/demo-plan').split('\n');
  assert.ok(files.includes('docs/design/demo/design-manifest.json'));
  assert.ok(files.includes('docs/design/demo/reference.png'));
  assert.ok(files.includes('docs/prd/demo-plan/design-approval.json'));
  const approval = JSON.parse(git(origin, 'show', 'docs/demo-plan:docs/prd/demo-plan/design-approval.json'));
  assert.deepEqual(approval, { schema: 1, designDigest, confirmedAt: '2026-12-23T00:00:00.000Z' });
  const publishedManifest = JSON.parse(git(origin, 'show', `docs/demo-plan:${design.manifestPath}`));
  assert.equal(publishedManifest.schema, 2);
  assert.equal(publishedManifest.surfaces[0].change, 'new');
  const head = git(origin, 'rev-parse', 'docs/demo-plan');
  const repeated = await publishProductSpec(base(root, makeRunner({ existingPr: { url: 'https://github.com/owner/repo/pull/7', number: 7 } }).runner, { transcript, specDigest, designDigest, now: () => '2026-12-24T00:00:00.000Z' }));
  assert.equal(repeated.ok, true, JSON.stringify(repeated));
  assert.equal(git(origin, 'rev-parse', 'docs/demo-plan'), head, '同设计重复确认不得制造新提交');
});

test('publish refuses design paths that collide with generated PRD outputs before any write', async () => {
  for (const reserved of ['product-spec.json', 'plan.json', 'nodes.json', 'design-approval.json']) {
    const { root } = makeProject(); const design = addDesign(root);
    const manifestPath = ['product-spec.json', 'plan.json', 'nodes.json'].includes(reserved) ? `docs/prd/demo-plan/${reserved}` : design.manifestPath;
    const manifest = JSON.parse(readFileSync(path.join(root, design.manifestPath), 'utf8'));
    if (reserved === 'design-approval.json') {
      const target = `docs/prd/demo-plan/${reserved}`;
      mkdirSync(path.dirname(path.join(root, target)), { recursive: true });
      writeFileSync(path.join(root, target), 'approval-collision');
      manifest.artifacts[0].path = target;
      manifest.artifacts[0].sha256 = createHash('sha256').update('approval-collision').digest('hex');
      manifest.surfaces[0].referencePaths = [target];
    }
    mkdirSync(path.dirname(path.join(root, manifestPath)), { recursive: true });
    writeFileSync(path.join(root, manifestPath), JSON.stringify(manifest));
    const spec = { ...SPEC, design: { manifestPath } };
    const transcript = `\`\`\`product-spec\n${JSON.stringify(spec)}\n\`\`\`\n`;
    const specDigest = extractProductSpec(transcript).specDigest;
    const designDigest = loadDesignManifest({ projectRoot: root, manifestPath }).designDigest;
    const runner = makeRunner();
    const result = await publishProductSpec(base(root, runner.runner, { transcript, specDigest, designDigest }));
    assert.equal(result.error?.code, 'design_output_conflict', reserved);
    assert.equal(runner.calls.length, 0, reserved);
    assert.equal(existsSync(path.join(root, '.vibe', 'plans', 'demo-plan', 'product-spec.input.json')), false, reserved);
  }
});

test('publish does not execute worker-configured clean or smudge filters', async () => {
  const { root } = makeProject();
  const design = addDesign(root);
  const spec = { ...SPEC, design };
  const transcript = `\`\`\`product-spec\n${JSON.stringify(spec)}\n\`\`\`\n`;
  const designDigest = loadDesignManifest({ projectRoot: root, manifestPath: design.manifestPath }).designDigest;
  const stamp = `${process.pid}-${Date.now()}`;
  const marker = path.join(tmpdir(), `design-publish-filter-${stamp}.txt`);
  const script = path.join(tmpdir(), `design-publish-filter-${stamp}.sh`);
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
  mkdirSync(path.join(root, '.git', 'info'), { recursive: true });
  writeFileSync(path.join(root, '.git', 'info', 'attributes'), '* filter=bad\n');
  execFileSync('git', ['config', 'filter.bad.clean', script], { cwd: root });
  execFileSync('git', ['config', 'filter.bad.smudge', script], { cwd: root });
  try {
    const { runner } = makeRunner();
    const result = await publishProductSpec(base(root, runner, { transcript, specDigest: extractProductSpec(transcript).specDigest, designDigest }));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(existsSync(marker), false, 'design publish 不得执行 Git filter');
  } finally { rmSync(marker, { force: true }); rmSync(script, { force: true }); }
});
