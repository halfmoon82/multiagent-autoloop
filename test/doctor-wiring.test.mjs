import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { runDoctor } from '../src/doctor.mjs';
import { dagEventType } from '../src/dag-runtime.mjs';

const fetchReady = async url => new Response(new URL(url).pathname === '/api/state'
  ? JSON.stringify({ now: '2026-12-04', totals: {}, lines: [], agents: [], runs: [], cards: [] })
  : '<title>NoMoTo</title><script src="/app.mjs"></script>',
{ headers: { 'content-type': new URL(url).pathname === '/api/state' ? 'application/json' : 'text/html' } });

async function fixture(t, { capacity = 4, omitCapacity = false, types, duplicate = false, tiers = false, missingAgent = false, missingEmits = false } = {}) {
  const dir = mkdtempSync(path.join(process.cwd(), '.doctor-wiring-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'historic-project');
  const home = path.join(dir, 'runtime');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(path.join(home, 'app', 'bin'), { recursive: true });
  writeFileSync(path.join(home, 'app', 'bin', 'agent-autoloop.ts'), '// fixture');
  const route = type => ({ name: type, when: { source: 'local', types: [type] }, to: 'worker', cwd: project,
    ...(!missingEmits && type.startsWith('dag.') ? { emits: { source: 'local', types: ['dag.node.advance'] } } : {}) });
  const rules = [route('scheduling.message'), ...(types || ['dev', 'review'].flatMap(role =>
    tiers ? [dagEventType(project, role), ...['light', 'standard', 'heavy'].map(tier => dagEventType(project, `${role}.${tier}`))] : [dagEventType(project, role)])).map(route)];
  if (duplicate) rules.push(route('dag.*'));
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ owner: 'secret', source: { name: 'local', key: 'secret' },
    worker: { name: 'local-worker', ...(omitCapacity ? {} : { capacity }) }, projectRoots: [project], projectsRoot: path.join(dir, 'new-projects') }));
  writeFileSync(path.join(home, 'rules.json'), JSON.stringify({ agents: missingAgent ? {} : { worker: { use: 'console-acp', access: 'edit' } }, rules }));
  writeFileSync(path.join(home, 'platform-models.json'), JSON.stringify({ enabled: tiers }));
  return { dir, project, report: await runDoctor({ phase: 'local', home, fetch: fetchReady, projectRootProbe: () => ({ exists: true, gitRoot: true }) }) };
}
const item = (report, id) => report.checks.find(check => check.id === id);

test('doctor checks persisted worker capacity without changing explicit values', async t => {
  for (const capacity of [1, 4, 12]) {
    const { report } = await fixture(t, { capacity });
    assert.equal(item(report, 'worker-capacity').status, 'pass');
    assert.match(item(report, 'worker-capacity').detail, new RegExp(String(capacity)));
  }
  for (const capacity of [null, 0, -1, 1.5, '4']) {
    const { report } = await fixture(t, { capacity });
    assert.equal(item(report, 'worker-capacity').status, 'fail');
  }
  const missing = await fixture(t, { omitCapacity: true });
  assert.equal(item(missing.report, 'worker-capacity').status, 'fail');
});

test('doctor requires real dev/review consumers, not only a scheduling reply', async t => {
  const good = await fixture(t);
  assert.equal(item(good.report, 'dag-routes').status, 'pass');
  const missing = await fixture(t, { types: [] });
  assert.equal(item(missing.report, 'dag-routes').status, 'fail');
  assert.match(item(missing.report, 'dag-routes').detail, /dev|review/);
  const duplicate = await fixture(t, { duplicate: true });
  assert.equal(item(duplicate.report, 'dag-routes').status, 'fail');
  assert.match(item(duplicate.report, 'dag-routes').detail, /2/);
  const invalid = await fixture(t, { missingAgent: true });
  assert.equal(item(invalid.report, 'dag-routes').status, 'fail');
  const noReceipts = await fixture(t, { missingEmits: true });
  assert.equal(item(noReceipts.report, 'dag-routes').status, 'fail');
  assert.match(item(noReceipts.report, 'dag-routes').detail, /回执/);
});

test('doctor checks enabled tier routes and scheduling receiver uniqueness', async t => {
  const complete = await fixture(t, { tiers: true });
  assert.equal(item(complete.report, 'dag-routes').status, 'pass');
  const baseOnly = await fixture(t, { tiers: true, types: ['dag.historic-project.dev', 'dag.historic-project.review'] });
  assert.equal(item(baseOnly.report, 'dag-routes').status, 'fail');
  const duplicate = await fixture(t, { types: ['*'] });
  assert.equal(item(duplicate.report, 'scheduling-route').status, 'fail');
});
