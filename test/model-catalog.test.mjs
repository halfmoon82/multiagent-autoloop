import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as acp from '../src/acp-probe.mjs';
import { readPlatformModels, discoverPlatforms, applyPlatformModels, sessionLaunch } from '../src/platform-models.mjs';
import { metadataModels, discoverModelCatalog } from '../src/model-catalog.mjs';
import * as admin from '../public/admin-platform-models.mjs';
import { buildAdminPlatformPage } from '../mobile/src/core/admin.mjs';

const metadata = { models: { availableModels: [
  { modelId: 'hy4-preview', name: 'Hy4 Preview', description: 'preview', _meta: { credits: 'x0.29' } },
  { modelId: 'hy3', name: 'Hy3', _meta: { credits: 'x0.00' } },
] }, configOptions: [{ category: 'model', options: [{ value: 'sonnet', name: 'Sonnet5.5' }] }] };
const fixture = (session = metadata, hang = false) => [process.execPath, '-e', `
  let input = '';
  process.stdin.on('data', chunk => {
    input += chunk;
    while (input.includes('\\n')) {
      const end = input.indexOf('\\n'); const req = JSON.parse(input.slice(0,end)); input = input.slice(end+1);
      if (!['initialize','session/new'].includes(req.method)) process.exit(3);
      if (${hang} && req.method === 'session/new') continue;
      setTimeout(() => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result:req.method === 'initialize' ? {protocolVersion:1} : ${JSON.stringify(session)}})+'\\n'),30);
    }
  });`];

test('partial catalogs retain saved IDs as configured, without claiming support', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'catalog-saved-'));
  try {
    const rulesFile = path.join(root, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify({ agents: { claude: { use: 'claude', model: 'opus' }, 'claude-tier-heavy': { use: 'claude', model: 'claude-opus-5-5' } }, rules: [] }));
    writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ platforms: { claude: { standard: 'claude-sonnet-5-5' } } }));
    const p = readPlatformModels({ root, rulesFile }, { catalog: { claude: () => [{ id: 'sonnet', label: 'Sonnet5.5' }] }, probe: () => ({}) }).platforms[0];
    assert.ok(p.models.includes('claude-sonnet-5-5'));
    assert.ok(p.models.includes('claude-opus-5-5'));
    assert.equal(p.modelOptions.find(m => m.id === 'sonnet').label, 'Sonnet5.5');
    assert.equal(p.modelOptions.find(m => m.id === 'claude-sonnet-5-5').support, 'unknown');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ACP metadata is asynchronous, cached and deduplicated and preserves names and credits', async () => {
  let ticked = false;
  const timer = setTimeout(() => { ticked = true; }, 10);
  try {
    const command = fixture();
    const a = acp.probeAcpMetadata(command);
    const b = acp.probeAcpMetadata(command);
    assert.equal(a, b);
    const result = await a;
    assert.equal(result.sessionAdapter, 'verified-acp');
    assert.equal(ticked, true);
    assert.deepEqual(result.session, metadata);
    assert.equal(await acp.probeAcpMetadata(command), result);
  } finally { clearTimeout(timer); }
});

test('ACP session metadata timeout preserves verified initialize but no model evidence', async () => {
  // 超时窗口要容得下子进程启动 + initialize 的 30ms 往返；150ms 在满负载跑全量套件时会偶发读不到 initialize
  // 而误判成 unknown（2026-12-03 controller verify 实测 1/3 复现），这里放宽到 2s，只保留「session/new 挂住」这一意图。
  const result = await acp.probeAcpMetadata(fixture(null, true), { timeoutMs: 2000 });
  assert.equal(result.sessionAdapter, 'verified-acp');
  assert.equal(result.session, null);
});

test('all assignment platforms stay visible with readonly and incomplete-tier reasons', () => {
  const p = discoverPlatforms({ agents: { workbuddy: { use: 'acp', access: 'read' } } }, { catalog: {}, probe: () => ({ sessionAdapter: 'verified-acp' }) })[0];
  const draft = { enabled: true, platforms: { workbuddy: { light: 'hy3', standard: 'hy4-preview', heavy: 'hy4-preview' } } };
  assert.equal(admin.assignmentReason(p, 'review', draft), '');
  for (const role of ['dev', 'coord', 'design', 'normal']) assert.match(admin.assignmentReason(p, role, draft), /只读/);
  draft.platforms.workbuddy = {};
  assert.match(admin.assignmentReason(p, 'review', draft), /三档/);
});

test('mobile admin retains the same catalog labels, credits and readonly restrictions', () => {
  const page = buildAdminPlatformPage({ platforms: [{ id: 'workbuddy', name: 'WorkBuddy', models: ['hy3'], modelOptions: [{ id: 'hy3', label: 'Hy3', credits: 'x0.00' }], access: 'read', availability: 'unknown', sessionCapable: false, unavailableReason: '只读执行者不能启动会话' }], roles: {}, sessions: {}, suggested: {} });
  assert.deepEqual(page.platforms[0].modelOptions, [{ id: 'hy3', label: 'Hy3', credits: 'x0.00' }]);
  assert.equal(page.platforms[0].availability, 'unknown');
});

test('actual metadata uses versioned alias labels and CLI credits without inventing HY4 Flash', async () => {
  const models = metadataModels(metadata);
  assert.equal(models.find(m => m.id === 'sonnet').label, 'Sonnet5.5');
  assert.equal(models.find(m => m.id === 'hy4-preview').credits, 'x0.29');
  assert.equal(models.find(m => m.id === 'hy3').credits, 'x0.00');
  assert.equal(models.some(m => m.id === 'hy4flash-free'), false);
  assert.deepEqual(await discoverModelCatalog({ use: 'acp', command: fixture() }), models);
});

test('metadata discovery failure leaves catalog unavailable and configured support unknown', async () => {
  assert.equal(await discoverModelCatalog({ use: 'acp', command: ['/missing/catalog-fixture'] }), null);
});

test('Claude SDK resolvedModel supplies exact IDs; embedded historical IDs are not support evidence', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'catalog-claude-'));
  try {
    const program = path.join(root, 'claude-fixture');
    writeFileSync(program, '#!/bin/sh\nexit 1\n# claude-opus-4-6 claude-sonnet-9-9\n');
    chmodSync(program, 0o755);
    const models = await discoverModelCatalog({ use: 'claude', program }, {
      probe: async () => ({ session: { configOptions: [{ category: 'model', options: [{ value: 'sonnet', name: 'Sonnet5.5' }] }] } }),
      probeClaude: async executable => {
        assert.equal(executable, program);
        return { session: { sdkModels: [
          { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5-5' },
          { value: 'haiku', displayName: 'Haiku5.5' },
        ] } };
      },
    });
    assert.deepEqual(models.map(m => m.id).sort(), ['claude-sonnet-5-5', 'haiku', 'sonnet']);
    assert.equal(models.find(m => m.id === 'claude-sonnet-5-5').label, 'Sonnet5.5');
    assert.equal(models.find(m => m.id === 'claude-sonnet-5-5').support, 'reported');
    assert.equal(models.some(m => m.id === 'claude-haiku-5-5'), false, 'alias labels cannot supply an exact ID');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const args of [['--model', 'old'], ['-m', 'old'], ['--model=old'], ['-m=old']]) {
  test(`generated ACP commands preserve executable, plan access and selected exact ID over ${args.join(' ')}`, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'catalog-command-'));
    try {
      const rulesFile = path.join(root, 'rules.json');
      const command = [...fixture(), '--acp', '--permission-mode', 'plan', ...args];
      writeFileSync(rulesFile, JSON.stringify({ agents: {
        buddy: { use: 'acp', access: 'read', command },
        codex: { use: 'codex', access: 'full' }, claude: { use: 'claude', access: 'full' },
      }, rules: [] }));
      const tiers = { light: 'hy3', standard: 'hy4-preview', heavy: 'hy4-preview' };
      const input = { enabled: true, platforms: { buddy: tiers, codex: tiers, claude: tiers },
        roles: { dev: { primary: 'codex', fallback: 'claude' }, review: { primary: 'buddy', fallback: 'claude' }, coord: { primary: 'codex', fallback: 'claude' } },
        sessions: { coord: { tier: 'light' }, design: { platform: 'codex', tier: 'light' }, normal: { platform: 'codex', tier: 'light' } } };
      const config = { root, rulesFile };
      await applyPlatformModels(config, input, { check: async () => {}, catalog: {} });
      const agent = JSON.parse(readFileSync(rulesFile, 'utf8')).agents['buddy-tier-standard'];
      assert.deepEqual(agent.command, [...command.slice(0, -args.length), '--model', 'hy4-preview']);
      assert.equal(agent.access, 'read');
      assert.equal(await sessionLaunch(config, 'normal', 'buddy'), null);
      for (const role of ['dev', 'coord']) await assert.rejects(() => applyPlatformModels(config, { ...input, roles: { ...input.roles, [role]: { primary: 'buddy', fallback: 'claude' } } }, { check: async () => {}, catalog: {} }), /只读/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
