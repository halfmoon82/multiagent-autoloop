// #446/#447/#448 回归：整链完成事件由根 run 终态派生；链与规则的三种关联；验证命令按项目类型探测。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nodeDoneEventsFromRoot } from '../src/node-events.mjs';
import { chainRuleNames, parseChainFile } from '../src/serial-progress.mjs';
import { detectVerifyCommand } from '../src/dag-runtime.mjs';

const rootRun = (over = {}) => ({
  nodeId: '__root__', runId: 'dagrun-test-1', planId: 'demo-plan', project: '/work/demo', status: 'done',
  nodes: [{ id: 'a', state: 'accepted' }, { id: 'b', state: 'accepted' }],
  prs: [{ nodeId: 'a', prUrl: 'https://github.com/o/r/pull/1', state: 'merged', mergeCommit: 'c1', mergedAt: '2026-12-09T00:00:00Z' }],
  finishedAt: '2026-12-09T01:00:00Z',
  ...over,
});

test('根 run 进入 done 即产出 dag.chain.complete 事件（#446 生产者）', () => {
  const events = nodeDoneEventsFromRoot(rootRun());
  const chain = events.filter(event => event.type === 'dag.chain.complete');
  assert.equal(chain.length, 1);
  assert.equal(chain[0].runId, 'dagrun-test-1');
  assert.equal(chain[0].planId, 'demo-plan');
  assert.equal(chain[0].completedAt, '2026-12-09T01:00:00Z');
  assert.equal(chain[0].detail.nodes, 2);
  // 节点完成事件不受影响
  assert.equal(events.filter(event => event.type === 'dag.node.advance').length, 1);
});

test('未终结的根 run 不产出整链完成事件', () => {
  const events = nodeDoneEventsFromRoot(rootRun({ status: 'running' }));
  assert.equal(events.filter(event => event.type === 'dag.chain.complete').length, 0);
});

const rules = [
  { name: '执行波串行推进', serial: 'mtexec', when: { cron: '*/15 * * * *' }, cwd: '/work/tjfund' },
  { name: 'Phase1串行推进', when: { cron: '*/10 * * * *' }, cwd: '/work/health' },
  { name: 'V6串行推进', when: { cron: '*/10 * * * *' }, cwd: '/work/vibe' },
];

test('链与规则关联：serial 标记命中与词干无关的规则名（#447 mtexec 场景）', () => {
  assert.deepEqual(chainRuleNames('mtexec-serial.json', rules), ['执行波串行推进']);
});

test('链与规则关联：词干前缀仍在词边界命中，不误伤 V6x', () => {
  assert.deepEqual(chainRuleNames('phase1-serial.json', rules), ['Phase1串行推进']);
  assert.deepEqual(chainRuleNames('v6-serial.json', rules), ['V6串行推进']);
  assert.deepEqual(chainRuleNames('v6x-serial.json', rules), []);
});

test('链与规则关联：规则声明的任务类型前缀即可认领链，无需手写 serial（生产零改动）', () => {
  const byTypes = [
    { name: '执行波串行推进', when: { cron: '*/15 * * * *' }, emits: { source: 'local', types: ['mtexec.dev', 'mtexec.review', 'mtexec.gate'] }, cwd: '/work/tjfund' },
    ...rules.slice(1),
  ];
  assert.deepEqual(chainRuleNames('mtexec-serial.json', byTypes), ['执行波串行推进']);
  assert.deepEqual(chainRuleNames('otherx-serial.json', byTypes), []);
});

test('链与规则关联：链文件显式声明规则名（精确匹配，忽略未知名）', () => {
  assert.deepEqual(chainRuleNames('mtexec-serial.json', rules, ['执行波串行推进', '不存在的规则']), ['执行波串行推进']);
  assert.deepEqual(chainRuleNames('unknown-serial.json', rules, ['Phase1串行推进']), ['Phase1串行推进']);
});

test('链文件声明 rules 数组可解析为 declaredRules，并据此映射项目', () => {
  const raw = JSON.stringify({ rules: ['执行波串行推进'], nodes: { n1: { status: 'done' } } });
  const chain = parseChainFile(raw, 'mtexec-serial.json', rules);
  assert.deepEqual(chain.declaredRules, ['执行波串行推进']);
  assert.equal(chain.project, '/work/tjfund');
});

test('验证命令按项目类型探测（#448）', () => {
  const mk = files => {
    const dir = mkdtempSync(path.join(tmpdir(), 'verify-probe-'));
    for (const name of files) writeFileSync(path.join(dir, name), '{}');
    return dir;
  };
  assert.equal(detectVerifyCommand(mk(['package.json'])).label, 'npm test');
  assert.equal(detectVerifyCommand(mk(['pyproject.toml'])).label, 'python3 -m pytest -q');
  assert.equal(detectVerifyCommand(mk(['pytest.ini'])).label, 'python3 -m pytest -q');
  assert.equal(detectVerifyCommand(mk(['go.mod'])).label, 'go test ./...');
  assert.equal(detectVerifyCommand(mk(['Cargo.toml'])).label, 'cargo test -q');
  assert.equal(detectVerifyCommand(mk([])).label, 'npm test');
  const py = detectVerifyCommand(mk(['pyproject.toml']));
  assert.deepEqual([py.command, ...py.args], ['python3', '-m', 'pytest', '-q']);
});
