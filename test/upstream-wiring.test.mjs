import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { planSessionWiring } from '../src/session-wiring-migration.mjs';

// Optional host integration: never import or modify the user's running Hub home.
test('installed upstream worker runs four subjects, queues fifth and serializes one subject', {
  skip: !process.env.AUTOLOOP_TEST_UPSTREAM_APP, timeout: 30000,
}, t => {
  const dir = mkdtempSync(path.resolve('.upstream-wiring-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project'); mkdirSync(path.join(project, '.git'), { recursive: true });
  const raw = { sources: { console: { name: 'fixture' } }, agents: {
    codex: { name: 'fixture-codex', use: 'codex', worker: 'local' },
    claude: { name: 'fixture-claude', use: 'claude', worker: 'local' },
  }, rules: [] };
  const pair = { primary: 'codex', fallback: 'claude' };
  const settings = { enabled: false, roles: { coord: pair, dev: pair, review: pair }, sessions: { coord: { tier: 'standard' } } };
  const planned = planSessionWiring({ root: dir, consoleDir: path.resolve('.'), raw, config: { url: 'http://127.0.0.1:1', source: { name: 'console', key: 'fixture' }, worker: { name: 'local' } }, settings, projects: [project] });
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify(planned.config));
  writeFileSync(path.join(dir, 'rules.json'), JSON.stringify(planned.rules));
  const gate = path.join(project, 'open');
  const runner = path.join(project, 'sentinel.mjs');
  writeFileSync(runner, `import { existsSync } from 'node:fs'; const end = Date.now() + 15000; while (!existsSync(${JSON.stringify(gate)}) && Date.now() < end) await new Promise(r => setTimeout(r, 20)); console.log('completed');`);
  const upstream = path.resolve(process.env.AUTOLOOP_TEST_UPSTREAM_APP);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { writeFileSync } from 'node:fs';
    const hub = await import(${JSON.stringify(pathToFileURL(path.join(upstream, 'host/runtime.ts')).href)});
    const { createWorker } = await import(${JSON.stringify(pathToFileURL(path.join(upstream, 'worker/worker.ts')).href)});
    const { readConfig } = await import(${JSON.stringify(pathToFileURL(path.join(upstream, 'host/config.ts')).href)});
    const rules = structuredClone(hub.rules);
    // Real kernel + worker + child processes; sentinel agent isolates scheduling from paid model access.
    rules.agents.sentinel = { name: 'sentinel', worker: 'local', use: 'command', command: [process.execPath, ${JSON.stringify(runner)}] };
    rules.rules = [{ ...rules.rules.find(r => r.when.types.includes('scheduling.message')), to: 'sentinel', cwd: ${JSON.stringify(project)}, emits: undefined }];
    hub.execute('rules', [rules]);
    const ingest = (id, subject) => hub.execute('ingest', ['console', { id, type: 'scheduling.message', subject, summary: 'capacity probe' }]);
    for (let n = 1; n <= 5; n++) ingest('event-' + n, 'session-' + n);
    ingest('second-turn', 'session-1');
    const starts = [], results = [], queries = [];
    const worker = createWorker({ name: 'local', capacity: readConfig().worker.capacity, wait: 0, hub: {
      async work(query) { queries.push(query); hub.execute('heartbeat', ['local', query.running]); return { job: query.capacity ? hub.execute('claimNext', ['local', query.claim]) : null, cancel: [] }; },
      async started(run, token, body) { starts.push(run); return hub.execute('started', [run, token, body]); },
      async result(run, token, body) { results.push(run); return hub.execute('finish', [run, token, body]); },
    } });
    for (let n = 0; n < 5; n++) await worker.tick();
    assert.equal((await worker.entries()).length, 4);
    assert.equal(queries.at(-1).capacity, false);
    const live = await worker.entries();
    assert.equal(new Set(live.map(entry => entry.job.context.events[0].subject)).size, 4);
    ingest('during-running', 'session-1');
    assert.equal(hub.execute('claimNext', ['local', 'fifth-while-four']), null);
    writeFileSync(${JSON.stringify(gate)}, '');
    const deadline = Date.now() + 15000;
    while (results.length < 6 && Date.now() < deadline) { await worker.tick(); await new Promise(r => setTimeout(r, 20)); }
    assert.equal(results.length, 6);
    assert.equal(new Set(results).size, 6);
    hub.db.close();
    console.log(JSON.stringify({ capacity: 4, independentSubjects: 4, fifthWaited: true, sameSubjectSerialized: true, completed: 6 }));
  `], { cwd: dir, env: { ...process.env, AGENT_AUTOLOOP_HOME: dir, AGENT_AUTOLOOP_RULES: path.join(dir, 'rules.json') }, encoding: 'utf8', timeout: 25000 });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /"fifthWaited":true/);
});
