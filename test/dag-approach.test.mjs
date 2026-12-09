import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createCrossPlatformApproachChooser } from '../src/dag-approach.mjs';

test('chooses an eligible different platform and falls back on detour or broken state', async () => {
  const root = mkdtempSync(path.resolve('test/approach-'));
  const put = (name, data) => writeFileSync(path.join(root, name), JSON.stringify(data));
  try {
    put('rules.json', { agents: { a:{use:'codex', access:'edit'}, b:{use:'claude', access:'edit'} } });
    put('platform-models.json', { enabled:true, platforms:{ a:{light:'a1',standard:'a2',heavy:'a3'}, b:{light:'b1',standard:'b2',heavy:'b3'} }, roles:{dev:{primary:'a',fallback:'b'}} });
    const choose = createCrossPlatformApproachChooser({ config:{root, rulesFile:path.join(root,'rules.json')}, probe: () => ({}) });
    const run = {role:'dev', agent:'a', tier:'standard'};
    assert.equal((await choose({run})).platform, 'b');
    put('detours.json', {detours:[{status:'detoured', blockedAgent:'b-tier-heavy'}]});
    assert.deepEqual(await choose({run}), {reason:'auto-escalate-after-3-attempts', tierBump:1});
    put('detours.json', {detours:[]});
    const broken = createCrossPlatformApproachChooser({config:{root, rulesFile:path.join(root,'rules.json')}, probe: () => ({executable:false})});
    assert.equal((await broken({run})).platform, undefined);
    put('rules.json', { agents: { a:{use:'codex', access:'edit'}, alias:{use:'codex', access:'edit'} } });
    put('platform-models.json', { enabled:true, platforms:{ a:{light:'a1',standard:'a2',heavy:'a3'}, alias:{light:'b1',standard:'b2',heavy:'b3'} }, roles:{dev:{primary:'a',fallback:'alias'}} });
    assert.equal((await choose({run:{...run, agent:'alias'}})).platform, undefined);
    writeFileSync(path.join(root, 'platform-models.json'), '{');
    assert.deepEqual(await choose({run}), {reason:'auto-escalate-after-3-attempts', tierBump:1});
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('a detour on a platform alias excludes the same host', async () => {
  const root = mkdtempSync(path.resolve('test/approach-alias-'));
  const put = (name, data) => writeFileSync(path.join(root, name), JSON.stringify(data));
  try {
    put('rules.json', { agents: { a: { use: 'codex' }, b: { use: 'claude' }, alias: { use: 'claude' } } });
    put('platform-models.json', { enabled: true, platforms: { a: { light: 'a', standard: 'a', heavy: 'a' }, b: { light: 'b', standard: 'b', heavy: 'b' } }, roles: { dev: { primary: 'a', fallback: 'b' } } });
    put('detours.json', { detours: [{ status: 'detoured', blockedAgent: 'alias-tier-heavy' }] });
    const choose = createCrossPlatformApproachChooser({ config: { root }, probe: () => ({}) });
    assert.equal((await choose({ run: { role: 'dev', tier: 'standard' } })).platform, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('controlled executor identities retain tier and obey active detours', async () => {
  const root = mkdtempSync(path.resolve('test/approach-controlled-'));
  const put = (name, data) => writeFileSync(path.join(root, name), JSON.stringify(data));
  try {
    put('rules.json', { agents: { a: { use: 'codex', access: 'edit' }, b: { use: 'claude', access: 'edit' } } });
    put('platform-models.json', { enabled: true, platforms: { a: { light: 'a1', standard: 'a2', heavy: 'a3' }, b: { light: 'b1', standard: 'b2', heavy: 'b3' } }, roles: { dev: { primary: 'a', fallback: 'b' } } });
    const choose = createCrossPlatformApproachChooser({ config: { root }, probe: () => ({}) });
    const run = { role: 'dev', agent: 'coord-acp-a-tier-light' };
    const selected = await choose({ run });
    assert.equal(selected.platform, 'b');
    assert.equal(selected.model, 'b2');
    put('detours.json', { detours: [{ status: 'detoured', blockedAgent: 'coord-acp-b-tier-standard' }] });
    assert.equal((await choose({ run })).platform, undefined);
    put('detours.json', { detours: [{ status: 'reverted', blockedAgent: 'coord-acp-b-tier-standard' }] });
    assert.equal((await choose({ run })).platform, 'b');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('saved platform remains selectable when discovery favors a more privileged alias', async () => {
  const root = mkdtempSync(path.resolve('test/approach-permissions-'));
  const put = (name, data) => writeFileSync(path.join(root, name), JSON.stringify(data));
  try {
    const agents = { a: { use: 'codex', access: 'edit' }, b: { use: 'claude', access: 'edit' }, alias: { use: 'claude', access: 'full' } };
    put('rules.json', { agents });
    put('platform-models.json', { enabled: true, platforms: { a: { light: 'a', standard: 'a', heavy: 'a' }, b: { light: 'b', standard: 'b', heavy: 'b' } }, roles: { dev: { primary: 'a', fallback: 'b' } } });
    const choose = createCrossPlatformApproachChooser({ config: { root }, probe: () => ({}) });
    assert.equal((await choose({ run: { role: 'dev', agent: 'a' } })).platform, 'b');
    delete agents.alias;
    agents.b.access = 'read';
    put('rules.json', { agents });
    assert.equal((await choose({ run: { role: 'dev', agent: 'a' } })).platform, undefined);
    assert.equal((await choose({ run: { role: 'review', agent: 'a' } })).platform, 'b');
    agents.b.access = 'invalid';
    put('rules.json', { agents });
    assert.equal((await choose({ run: { role: 'dev', agent: 'a' } })).platform, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('availability is checked on the selected executor rather than a same-host alias', async () => {
  const root = mkdtempSync(path.resolve('test/approach-probe-alias-'));
  const put = (name, data) => writeFileSync(path.join(root, name), JSON.stringify(data));
  try {
    put('rules.json', { agents: {
      a: { use: 'codex', access: 'edit' },
      b: { use: 'claude', access: 'edit', program: 'candidate-cli' },
      alias: { use: 'claude', access: 'full', program: 'alias-cli' },
    } });
    put('platform-models.json', { enabled: true, platforms: {
      a: { light: 'a', standard: 'a', heavy: 'a' },
      b: { light: 'b', standard: 'b', heavy: 'b' },
    }, roles: { dev: { primary: 'a', fallback: 'b' } } });
    const run = { role: 'dev', agent: 'a' };
    const brokenCandidate = createCrossPlatformApproachChooser({ config: { root },
      probe: agent => ({ executable: agent.program !== 'candidate-cli' }) });
    assert.equal((await brokenCandidate({ run })).platform, undefined, 'a healthy alias cannot mask a broken candidate');
    const healthyCandidate = createCrossPlatformApproachChooser({ config: { root },
      probe: agent => ({ executable: agent.program !== 'alias-cli' }) });
    assert.equal((await healthyCandidate({ run })).platform, 'b', 'a broken alias cannot hide a healthy candidate');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an unrelated executor probe failure does not prevent choosing a healthy fallback', async () => {
  const root = mkdtempSync(path.resolve('test/approach-probe-unrelated-'));
  const put = (name, data) => writeFileSync(path.join(root, name), JSON.stringify(data));
  try {
    put('rules.json', { agents: { a: { use: 'codex' }, b: { use: 'claude' }, unrelated: { use: 'acp', command: ['other-cli'] } } });
    put('platform-models.json', { enabled: true, platforms: {
      a: { light: 'a', standard: 'a', heavy: 'a' },
      b: { light: 'b', standard: 'b', heavy: 'b' },
    }, roles: { dev: { primary: 'a', fallback: 'b' } } });
    const choose = createCrossPlatformApproachChooser({ config: { root }, probe: agent => {
      if (agent.use === 'acp') throw new Error('unrelated probe failed');
      return {};
    } });
    assert.equal((await choose({ run: { role: 'dev', agent: 'a' } })).platform, 'b');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('single-platform and missing or corrupt runtime state return tier escalation', async () => {
  const root = mkdtempSync(path.resolve('test/approach-fallback-'));
  const put = (name, data) => writeFileSync(path.join(root, name), JSON.stringify(data));
  const fallback = { reason: 'auto-escalate-after-3-attempts', tierBump: 1 };
  try {
    const choose = createCrossPlatformApproachChooser({ config: { root }, probe: () => ({}) });
    assert.deepEqual(await choose(), fallback);
    put('rules.json', { agents: { a: { use: 'codex' } } });
    put('platform-models.json', { enabled: true, platforms: { a: { light: 'a', standard: 'a', heavy: 'a' } }, roles: { dev: { primary: 'a' } } });
    assert.deepEqual(await choose({ run: { role: 'dev', agent: 'a' } }), fallback);
    writeFileSync(path.join(root, 'rules.json'), '{');
    assert.deepEqual(await choose(), fallback);
    assert.deepEqual(await createCrossPlatformApproachChooser()(), fallback);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ACP hosts are distinguished by executable and re-read runtime availability', async () => {
  const root = mkdtempSync(path.resolve('test/approach-acp-'));
  const put = (name, data) => writeFileSync(path.join(root, name), JSON.stringify(data));
  try {
    put('rules.json', { agents: { a: { use: 'acp', command: ['host-a', '--acp'] }, alias: { use: 'console-acp', command: ['host-a', '--acp'] }, b: { use: 'console-acp', command: ['host-b', 'acp'] } } });
    const settings = { enabled: true, platforms: { a: { light: 'a1', standard: 'a2', heavy: 'a3' }, alias: { light: 'a1', standard: 'a2', heavy: 'a3' }, b: { light: 'b1', standard: 'b2', heavy: 'b3' } }, roles: { dev: { primary: 'a', fallback: 'alias' } } };
    put('platform-models.json', settings);
    let broken = false;
    const choose = createCrossPlatformApproachChooser({ config: { root }, probe: () => ({ verdict: broken ? 'broken' : 'unknown' }) });
    const run = { role: 'dev', tier: 'heavy', agent: 'a-tier-heavy' };
    const selected = await choose({ run });
    assert.equal(selected.platform, 'b');
    assert.equal(selected.model, 'b3', 'heavy escalation stays at the highest tier');
    broken = true;
    assert.equal((await choose({ run })).platform, undefined);
    broken = false;
    settings.enabled = false;
    put('platform-models.json', settings);
    assert.equal((await choose({ run })).platform, undefined);
    settings.enabled = true;
    put('platform-models.json', settings);
    writeFileSync(path.join(root, 'detours.json'), '{');
    assert.equal((await choose({ run })).platform, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
