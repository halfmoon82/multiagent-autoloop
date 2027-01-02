import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { mkNode, setup } from './dag-fakes.mjs';
import { MAX_SLOTS } from '../src/dag-run.mjs';
import { buildRules } from '../src/platform-models.mjs';
import { createHubAdapter, dagEventType } from '../src/dag-runtime.mjs';

function boundedHub(capacity, source = 'console') {
  const claimed = [], queued = [], rejected = [], events = new Map();
  let replay;
  return { claimed, queued, rejected, replayFirst: () => replay(), attach(s) {
    const pair = { primary: 'local', fallback: 'local' };
    const raw = buildRules({ agents: { local: { use: 'codex', worker: 'local', access: 'edit' } }, sources: { [source]: {} }, rules: [] },
      { enabled: false, roles: { dev: pair, review: pair, coord: pair }, platforms: {} }, { dagProjects: ['/proj'] });
    const root = path.join(s.directory, 'hub');
    mkdirSync(root);
    const rulesFile = path.join(root, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify(raw));
    const request = async (_config, url, opts) => {
      assert.equal(url, '/v1/events');
      const body = opts.body;
      if (events.has(body.id)) return { event: events.get(body.id), duplicate: true };
      const rule = raw.rules.find(r => r.when.source === source && r.when.types.includes(body.type));
      assert.ok(rule);
      let prompt = JSON.parse(body.detail).prompt;
      if (prompt.includes(root)) prompt = readFileSync(prompt.slice(prompt.indexOf(root)), 'utf8');
      const templates = prompt.split('\n').filter(line => line.startsWith('{"events":'));
      assert.ok(templates.length >= 2);
      for (const line of templates) {
        assert.equal(rule.emits.source, source);
        for (const event of JSON.parse(line).events) if (!rule.emits.types.includes(event.type)) rejected.push(event.type);
      }
      const id = events.size + 1;
      events.set(body.id, id);
      const status = claimed.length < capacity ? 'claimed' : 'queued';
      (status === 'claimed' ? claimed : queued).push(id);
      s.hub.runs.set(id, { status, workerOnline: true });
      replay ||= () => request(null, url, opts);
      return { event: id, routed: [rule.name] };
    };
    const adapter = createHubAdapter({ config: { root, rulesFile, sourceName: source }, request });
    s.hub.dispatch = async req => {
      const result = await adapter.dispatch(req);
      s.hub.dispatched.push({ id: result.hubRunId, ...req });
      return result;
    };
  } };
}

test('真实控制器提示中的回执类型被生成规则允许', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  const dispatch = s.hub.dispatched[0];
  const templates = dispatch.prompt.split('\n').filter(line => line.startsWith('{"events":')).map(JSON.parse);
  assert.equal(templates.length, 3);
  const pair = { primary: 'local', fallback: 'local' };
  const raw = buildRules({ agents: { local: { use: 'codex', worker: 'local', access: 'edit' } }, sources: { console: {} }, rules: [] },
    { enabled: false, roles: { dev: pair, review: pair, coord: pair }, platforms: {} }, { dagProjects: ['/proj'] });
  const rule = raw.rules.find(r => r.when.types.includes(dagEventType('/proj', 'dev')));
  assert.ok(rule);
  for (const template of templates) {
    assert.equal(rule.emits.source, 'console');
    assert.ok(rule.emits.types.includes(template.events[0].type));
    assert.equal(template.events[0].id, dispatch.expectedAdvanceId);
  }
});

for (const source of ['console', 'external-intake']) test(`dev and review receipts use generated allowlists for source ${source}`, async () => {
  const s = setup([mkNode('a')]);
  const fixture = boundedHub(8, source);
  fixture.attach(s);
  await s.ctl.tick();
  s.receipt('a', 'dev', 'done');
  await s.ctl.tick();
  const review = s.hub.last('a', 'review');
  assert.ok(review, s.ctl.snapshot().nodes.a.lastError);
  const templates = review.prompt.split('\n').filter(line => line.startsWith('{"events":')).map(JSON.parse);
  assert.ok(templates.length >= 2);
  for (const template of templates) {
    assert.equal(template.events[0].id, review.expectedAdvanceId);
    assert.equal(JSON.parse(template.events[0].detail).role, 'review');
  }
  assert.deepEqual(fixture.rejected, []);
});

test('单 DAG 槽位有界，未满足依赖的节点不派发', async () => {
  const s = setup([...Array.from({ length: MAX_SLOTS + 2 }, (_, i) => mkNode(`n${i}`)), mkNode('dependent', ['n0'])]);
  await s.ctl.tick();
  await s.ctl.tick();
  assert.equal(s.hub.dispatched.length, MAX_SLOTS);
  assert.equal(new Set(s.hub.dispatched.map(d => d.slot)).size, MAX_SLOTS);
  assert.ok(!s.hub.dispatched.some(d => d.run.nodeId === 'dependent'));
});

for (const [count, capacity] of [[1, 8], [2, 2], [3, 2]]) test(`真实派发适配器连接有界假 Hub：${count} 项工作，容量 ${capacity}`, async () => {
  const fixture = boundedHub(capacity);
  const s = setup(Array.from({ length: count }, (_, i) => mkNode(`n${i}`)));
  fixture.attach(s);
  await s.ctl.tick();
  await s.ctl.tick();
  assert.ok(!s.ctl.snapshot().nodes.n0.lastError);
  assert.equal(fixture.claimed.length, Math.min(count, capacity));
  assert.equal(fixture.queued.length, Math.max(0, count - capacity));
  assert.equal(fixture.rejected.length, 0);
  await fixture.replayFirst();
  assert.equal(fixture.claimed.length, Math.min(count, capacity));
  assert.equal(fixture.queued.length, Math.max(0, count - capacity));
});
