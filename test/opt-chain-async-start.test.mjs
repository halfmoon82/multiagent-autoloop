import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createOptChainSweeper } from '../src/opt-chain-sweep.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { close, listen } from './helpers.mjs';

const platforms = [{ id: 'codex', name: 'Codex', use: 'codex', defaultModel: 'test-model', verdict: 'verified' }];
function fixture(t, overrides = {}) {
  mkdirSync(path.resolve('.review-artifacts'), { recursive: true });
  const base = mkdtempSync(path.resolve('.review-artifacts/source-audit-'));
  const project = path.join(base, 'project');
  const root = path.join(base, 'runtime');
  mkdirSync(project); mkdirSync(root);
  const git = args => execFileSync('git', args, { cwd: project });
  git(['init', '-q']);
  writeFileSync(path.join(project, 'tracked.txt'), 'before');
  git(['add', 'tracked.txt']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'initial']);
  const events = [];
  const sweeper = createOptChainSweeper({
    root, readEnvironment: async () => ({ platforms, settings: {}, detours: [] }),
    postEvent: async event => { events.push(event); return { event: events.length }; },
    readEvent: async () => ({ runs: [] }), wake: async () => {}, ...overrides,
  });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, project, root, events, sweeper };
}
for (const failBaseline of [false, true]) {
  test(`HTTP start returns a persisted audit while baseline is blocked; background ${failBaseline ? 'failure is recorded' : 'dispatch proceeds'}`, async t => {
    const gate = Promise.withResolvers();
    let baselineFinished = false;
    const f = fixture(t, { snapshot: async () => {
      await gate.promise;
      if (failBaseline) throw new Error('baseline unavailable');
      baselineFinished = true;
      return 'baseline';
    } });
    const rulesFile = path.join(f.root, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify({ agents: {}, rules: [] }));
    const server = createConsoleServer({ root: f.root, rulesFile, projectRoots: [f.base], optChainSweeper: f.sweeper }, {
      list: async () => [], dispose() {},
    });
    const url = await listen(server);
    try {
      const response = await fetch(`${url}/api/source-audits`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1', origin: url },
        body: JSON.stringify({ project: f.project }), signal: AbortSignal.timeout(2000),
      });
      assert.equal(response.status, 201);
      const payload = await response.json();
      assert.equal(f.sweeper.list()[0].id, payload.audit.id);
      assert.equal(f.sweeper.list()[0].status, 'active');
      assert.equal(baselineFinished, false);
      assert.equal(f.events.length, 0);
      const pendingList = await (await fetch(`${url}/api/source-audits`)).json();
      assert.equal(pendingList.active[0].id, payload.audit.id);
      gate.resolve();
      for (let attempt = 0; attempt < 100; attempt++) {
        if (failBaseline ? f.sweeper.list()[0].reported : f.events.length > 0) break;
        await delay(10);
      }
      const chain = f.sweeper.list()[0];
      assert.equal(chain.status, failBaseline ? 'failed' : 'active');
      const updatedList = await (await fetch(`${url}/api/source-audits`)).json();
      const visible = (failBaseline ? updatedList.history : updatedList.active)[0];
      assert.equal(visible.id, payload.audit.id);
      if (failBaseline) {
        assert.match(chain.error, /baseline unavailable/);
        assert.match(visible.error, /baseline unavailable/);
        assert.equal(chain.reported, true);
        assert.equal(f.events.length, 0);
      } else assert.equal(f.events.length, 1);
    } finally {
      gate.resolve();
      await close(server);
      await f.sweeper.sweep();
    }
  });
}
