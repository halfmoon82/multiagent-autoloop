import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

const file = new URL('../src/console-recovery.mjs', import.meta.url);
const api = existsSync(file) ? await import(file) : {};
const good = { dir: '/releases/good', version: '1.0.0' };
const candidate = { dir: '/releases/next', version: '1.1.0' };

function setup(options = {}) {
  let state = { current: good, phase: 'ready', ...options };
  const calls = [], records = [], alarms = [];
  let listener = 10;
  const host = {
    save(next) { state = structuredClone(next); records.push(state.phase); },
    alert: phase => alarms.push(phase),
    validate() {},
    allowed: () => true,
    idle: () => true,
    inspect: () => ({ kind: 'running', pid: listener }),
    healthy: () => true,
    restart: () => { listener++; calls.push('restart'); },
    register: () => { listener++; calls.push('register'); },
    verify: () => true
  };
  return { host, calls, records, alarms, state: () => state, tick: (request) => api.reconcile(state, host, request) };
}

test('successful switch persists intent before kickstart, keeps previous and never unloads', async () => {
  assert.equal(typeof api.reconcile, 'function');
  const f = setup();
  f.host.verify = (release, old) => release.version === '1.1.0' && old === 10;
  await f.tick({ id:'switch', release:candidate });
  assert.deepEqual(f.calls, ['restart']);
  assert.deepEqual(f.records.slice(-2), ['switching', 'upgraded']);
  assert.deepEqual(f.state().previous, good);
  assert.deepEqual(f.state().current, candidate);
});

test('failed health or launch restores verified version, with one notification', async () => {
  for (const error of [false, true]) {
    const f = setup();
    f.host.verify = release => {
      if (error && release.version === '1.1.0') throw Error('private reason');
      return release.version === '1.0.0';
    };
    await f.tick({ id:'switch', release:candidate });
    await f.tick();
    assert.deepEqual(f.calls, ['restart', 'restart']);
    assert.deepEqual(f.state().current, good);
    assert.deepEqual(f.alarms, ['rolled-back']);
  }
});

test('interrupted switch resumes rollback even without an existing launchd job', async () => {
  const f = setup({ phase: 'switching', current: candidate, previous: good });
  f.host.inspect = () => ({ kind: 'missing' });
  await f.tick();
  assert.deepEqual(f.calls, ['register']);
  assert.deepEqual(f.state().current, good);
  assert.equal(f.state().phase, 'rolled-back');
});

test('no restart for maintenance, busy work, untrusted listeners or unknown supervision', async () => {
  for (const patch of [{ allowed: () => false }, { idle: () => false },
    { inspect: () => ({ kind: 'conflict' }) }, { inspect: () => ({ kind: 'unknown' }) }]) {
    const f = setup();
    Object.assign(f.host, patch);
    await f.tick({ id:'switch', release:candidate });
    for (let n = 0; n < 6; n++) await f.tick();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.state().current, good);
  }
});

test('repeated missing registration bootstraps once, never bounces a recovered process', async () => {
  const f = setup();
  f.host.inspect = () => f.calls.length ? { kind: 'running', pid: 11 } : { kind: 'missing' };
  await f.tick();
  assert.deepEqual(f.calls, []);
  for (let n = 0; n < 5; n++) await f.tick();
  assert.deepEqual(f.calls, ['register']);
  assert.equal(f.state().phase, 'recovered');
});

test('failed repairs stop after three attempts and emit only one alert', async () => {
  const f = setup();
  f.host.inspect = () => ({ kind: 'loaded' });
  f.host.verify = () => false;
  for (let n = 0; n < 12; n++) await f.tick();
  assert.deepEqual(f.calls, ['restart', 'restart', 'restart']);
  assert.deepEqual(f.alarms, ['failed']);
});

test('a wedged process with unreadable sessions is never force-killed', async () => {
  const f = setup();
  f.host.healthy = () => false;
  f.host.idle = () => false;
  for (let n = 0; n < 7; n++) await f.tick();
  assert.deepEqual(f.calls, []);
  assert.equal(f.alarms.length, 1);
});

test('initial migration restores the original unit after error 37', async () => {
  const f = setup({ phase: 'install' });
  f.host.replace = async mode => {
    f.calls.push(mode);
    if (mode === 'fixed') throw Error('Operation already in progress');
  };
  await f.tick();
  assert.deepEqual(f.calls, ['fixed', 'original']);
  assert.equal(f.state().phase, 'restored-original');
  assert.deepEqual(f.alarms, ['restored-original']);
});

test('installer preserves all env flags, replaces exactly one entry and excludes unexpected arguments', () => {
  const old = { ProgramArguments: ['/bin/node','--env-file-if-exists=/a','--env-file-if-exists=/b','/app/scripts/start.mjs'], WorkingDirectory: '/app' };
  const fixed = api.fixedUnit(old, '/stable');
  assert.deepEqual(fixed.ProgramArguments, ['/bin/node','--env-file-if-exists=/a','--env-file-if-exists=/b','/stable/scripts/console-recovery.mjs','start','/stable']);
  assert.throws(() => api.fixedUnit({ ...old, ProgramArguments: [...old.ProgramArguments, 'unexpected'] }, '/stable'));
});

test('release verification rejects changed payload, wrong digest, missing dependencies and traversal', t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'nomoto-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir,'scripts'));
  const sha = b => createHash('sha256').update(b).digest('hex');
  const pkg = { name: 'multiagent-autoloop', version: '1.0.0', dependencies: { demo: '1.0.0' } };
  const files = Object.entries({ 'scripts/start.mjs':'ok', 'package.json':JSON.stringify(pkg), 'package-lock.json':'{}' }).map(([path, value]) => {
    writeFileSync(join(dir,path), value);
    return { path, size: value.length, sha256: sha(value) };
  });
  function manifest() {
    const data = JSON.stringify({name:pkg.name, version:pkg.version, files});
    writeFileSync(join(dir,'manifest.json'),data);
    return sha(data);
  }
  const hash = manifest();
  assert.throws(() => api.release(dir, hash));
  mkdirSync(join(dir,'node_modules/demo'), { recursive: true });
  writeFileSync(join(dir,'node_modules/demo/package.json'), JSON.stringify({ version:'1.0.0' }));
  assert.equal(api.release(dir, hash).version, '1.0.0');
  assert.throws(() => api.release(dir, '0'.repeat(64)));
  files.push({path:'../bad'});
  assert.throws(() => api.release(dir, manifest()));
  files.pop();
  manifest();
  writeFileSync(join(dir,'scripts/start.mjs'),'no');
  assert.throws(() => api.release(dir, hash));
});

test('release verification accepts both multiagent-autoloop and nomoto names and rejects unknown or mismatched names', t => {
  const sha = b => createHash('sha256').update(b).digest('hex');
  const buildFixture = ({ manifestName, pkgName }) => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'nomoto-dual-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'scripts'));
    const pkg = { name: pkgName, version: '2.7.0', dependencies: {} };
    const files = Object.entries({ 'scripts/start.mjs': 'ok', 'package.json': JSON.stringify(pkg), 'package-lock.json': '{}' }).map(([rel, value]) => {
      writeFileSync(join(dir, rel), value);
      return { path: rel, size: Buffer.byteLength(value), sha256: sha(value) };
    });
    const data = JSON.stringify({ name: manifestName, version: pkg.version, files });
    writeFileSync(join(dir, 'manifest.json'), data);
    return { dir, hash: sha(data) };
  };
  const nomotoOk = buildFixture({ manifestName: 'nomoto', pkgName: 'nomoto' });
  assert.equal(api.release(nomotoOk.dir, nomotoOk.hash).version, '2.7.0');
  const legacyOk = buildFixture({ manifestName: 'multiagent-autoloop', pkgName: 'multiagent-autoloop' });
  assert.equal(api.release(legacyOk.dir, legacyOk.hash).version, '2.7.0');
  const mismatch = buildFixture({ manifestName: 'nomoto', pkgName: 'multiagent-autoloop' });
  assert.throws(() => api.release(mismatch.dir, mismatch.hash), /release-incomplete/);
  const unknown = buildFixture({ manifestName: 'other-pkg', pkgName: 'other-pkg' });
  assert.throws(() => api.release(unknown.dir, unknown.hash), /release-name/);
});

test('a request already recorded cannot cause a second switch after a crash', async () => {
  const f = setup();
  const request = { id: 'req', release: candidate };
  await f.tick(request);
  await f.tick(request);
  assert.deepEqual(f.calls, ['restart']);
});

test('three failed rollback attempts end the incident without replaying the upgrade', async () => {
  const f = setup();
  f.host.verify = () => false;
  await f.tick({ id:'switch', release:candidate });
  for (let n = 0; n < 8; n++) await f.tick();
  assert.equal(f.calls.length, 4);
  assert.equal(f.state().phase, 'failed');
  assert.deepEqual(f.alarms, ['failed']);
});

test('launchd cannot restart an unbootable package indefinitely behind the watchdog', () => {
  const old = { KeepAlive: true, ProgramArguments: ['/bin/node','/app/scripts/start.mjs'], WorkingDirectory: '/app' };
  const fixed = api.fixedUnit(old, '/stable');
  assert.equal(fixed.KeepAlive, false);
  assert.equal(fixed.RunAtLoad, true);
});

test('an invalid queued package is rejected once without permanently disabling repairs', async () => {
  const f = setup();
  const request = {id:'invalid',release:candidate};
  f.host.validate = v => { if (v === candidate) throw new Error('tampered'); };
  await f.tick(request);
  assert.equal(f.state().phase, 'blocked');
  assert.equal(f.state().requestId, 'invalid');
  assert.deepEqual(f.calls, []);
  f.host.inspect = () => ({ kind:'missing' });
  for (let n = 0; n < 3; n++) await f.tick();
  assert.deepEqual(f.calls, ['register']);
});

test('after repeated crashes of a previously healthy upgrade, recover the last known good release', async () => {
  const f = setup({ phase:'upgraded',current:candidate,previous:good });
  f.host.inspect = () => ({kind:'loaded'});
  f.host.verify = release => release.version === '1.0.0';
  for (let n = 0; n < 5; n++) await f.tick();
  assert.equal(f.state().phase, 'rolled-back');
  assert.deepEqual(f.state().current, good);
  assert.deepEqual(f.alarms, ['rolled-back']);
});

test('interrupted migration does not unload a restored original a second time', async () => {
  const f = setup({ phase:'migrating', attempts:1 });
  f.host.inspect = () => ({kind:'running', pid:42, original:true});
  f.host.replace = () => f.calls.push('replace');
  await f.tick();
  assert.deepEqual(f.calls, []);
  assert.equal(f.state().phase, 'restored-original');
});

test('an upgrade cannot take over a healthy listener from a different version', async () => {
  const f = setup();
  f.host.inspect = () => ({kind:'running', pid:42, dir:'/other'});
  await f.tick({ id:'switch', release:candidate });
  assert.deepEqual(f.calls, []);
  assert.equal(f.alarms[0], 'conflict');
});

test('blocked migration leaves old launcher untouched and stops retries', async () => {
  const f = setup({ phase:'install' });
  f.host.idle = () => false;
  await f.tick();
  assert.equal(f.state().phase, 'install-blocked');
  assert.deepEqual(f.calls, []);
  await f.tick();
  assert.deepEqual(f.alarms, ['install-blocked']);
});
