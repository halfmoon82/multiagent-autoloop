import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createOptChainSweeper } from '../src/opt-chain-sweep.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { close, listen } from './helpers.mjs';

const platforms = [{ id: 'codex', name: 'Codex', use: 'codex', defaultModel: 'test-model', verdict: 'verified' }];
function fixture(t, overrides = {}) {
  const prevHome = process.env.AGENT_AUTOLOOP_HOME;
  delete process.env.AGENT_AUTOLOOP_HOME;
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
  t.after(() => {
    if (prevHome === undefined) delete process.env.AGENT_AUTOLOOP_HOME;
    else process.env.AGENT_AUTOLOOP_HOME = prevHome;
    rmSync(base, { recursive: true, force: true });
  });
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
        body: JSON.stringify({ project: f.project }), signal: AbortSignal.timeout(10000),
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

test('HTTP async start builds real frozen snapshot worktree in background without regressing #932 201 contract', async t => {
  const f = fixture(t);
  writeFileSync(path.join(f.project, 'tracked.txt'), 'uncommitted-for-async-snapshot');
  const rulesFile = path.join(f.root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: {}, rules: [] }));
  const server = createConsoleServer({ root: f.root, rulesFile, projectRoots: [f.base], optChainSweeper: f.sweeper }, {
    list: async () => [], dispose() {},
  });
  const url = await listen(server);
  try {
    const response = await fetch(`${url}/api/source-audits`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1', origin: url },
      body: JSON.stringify({ project: f.project }), signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 201);
    const { audit } = await response.json();
    for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
      const current = f.sweeper.list()[0];
      if (!current?.baselinePending && (f.events.length > 0 || current?.status === 'failed')) break;
      await delay(25);
    }
    const chain = f.sweeper.list()[0];
    assert.equal(chain.id, audit.id);
    assert.equal(chain.status, 'active');
    assert.ok(chain.snapshotPath && existsSync(chain.snapshotPath));
    assert.ok(chain.snapshotPath.startsWith(path.join(realpathSync.native(f.project), '.worktrees', 'opt-')));
    assert.equal(readFileSync(path.join(chain.snapshotPath, 'tracked.txt'), 'utf8'), 'uncommitted-for-async-snapshot');
    const expectedTree = execFileSync('git', ['-C', chain.snapshotPath, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    assert.equal(chain.baseline, expectedTree);
  } finally {
    await close(server);
    await f.sweeper.sweep();
  }
});
