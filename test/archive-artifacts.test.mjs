// 已归档任务产物：列表（终态报告 + 计划声明且存在的文件）与端点级读取/预览/下载。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { listArchiveArtifacts } from '../src/archive-artifacts.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

function seed({ withReport = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'archive-artifacts-'));
  const project = path.join(root, 'demo');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(path.join(project, 'docs', 'dag-plans'), { recursive: true });
  mkdirSync(path.join(project, 'docs'), { recursive: true });
  writeFileSync(path.join(project, 'docs', 'report.md'), '# 交付报告\n\n内容。\n');
  writeFileSync(path.join(project, 'docs', 'design.md'), '# 设计\n\n内容。\n');
  writeFileSync(path.join(project, 'docs', 'dag-plans', 'plan-a.json'), JSON.stringify({
    plan_id: 'plan-a', title: '演示计划', nodes: [
      { id: 'n1', contract: { files: ['docs/report.md', 'docs/missing.md'] } },
      { id: 'integration-review', contract: { files: [] } },
    ],
  }));
  if (withReport) {
    mkdirSync(path.join(root, 'session-artifacts'), { recursive: true });
    writeFileSync(path.join(root, 'session-artifacts', 's1.json'), JSON.stringify([
      { path: 'docs/report.md', runId: 'dagrun-fin', size: 20, label: 'DAG 终态交付报告', source: 'dag-final-report' },
      { path: 'docs/other-run.md', runId: 'dagrun-other', size: 20, label: 'DAG 终态交付报告', source: 'dag-final-report' },
    ]));
  }
  mkdirSync(path.join(root, 'dag-runs'), { recursive: true });
  writeFileSync(path.join(root, 'dag-runs', 'dagrun-fin.json'), JSON.stringify({
    runId: 'dagrun-fin', planId: 'plan-a', nodeId: '__root__', project, status: 'done',
    createdAt: '2026-12-14T01:00:00Z', updatedAt: '2026-12-14T02:00:00Z',
    nodes: [{ id: 'n1', contract: { files: ['docs/report.md'] } }, { id: 'integration-review', integration_review: true }],
    publish: { nodes: { n1: { state: 'accepted' }, 'integration-review': { state: 'accepted' } } },
  }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));
  return { root, project };
}

test('产物列表：登记报告优先、计划文件只收真实存在的、跨运行不串', () => {
  const { root, project } = seed();
  try {
    const item = { kind: 'dag', project, source: 'plan-a', runId: 'dagrun-fin' };
    const files = listArchiveArtifacts({ root, item });
    assert.deepEqual(files.map(file => file.path), ['docs/report.md', 'docs/missing.md'].filter((_, i) => i === 0), '只保留真实存在的文件');
    assert.equal(files[0].label, 'DAG 终态交付报告');
    const serial = listArchiveArtifacts({ root, item: { kind: 'serial', project, source: 'plan-a' } });
    assert.deepEqual(serial, [], '串行链暂不提供产物');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('端点：列表/预览/下载按归档任务解析，越界与非归档任务被拒绝', async () => {
  const { root, project } = seed();
  const hub = await fakeHub((req, res) => json(res, { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [root] }, { async list() { return []; }, async listArchived() { return []; }, dispose() {} });
  const url = await listen(server);
  const taskId = `dag:${project}:plan-a`;
  try {
    const list = await fetch(`${url}/api/archive/artifacts?taskId=${encodeURIComponent(taskId)}`);
    assert.equal(list.status, 200);
    const { files } = await list.json();
    assert.equal(files.length, 1);
    assert.equal(files[0].path, 'docs/report.md');

    const file = await fetch(`${url}/api/archive/file?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('docs/report.md')}`);
    assert.equal(file.status, 200);
    assert.match((await file.json()).content, /交付报告/);

    const preview = await fetch(`${url}/api/archive/preview?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('docs/report.md')}`);
    assert.equal(preview.status, 200);
    assert.match(await preview.text(), /交付报告/);

    const head = await fetch(`${url}/api/archive/download?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('docs/report.md')}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-disposition')?.startsWith('attachment'), true);

    const escape = await fetch(`${url}/api/archive/file?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent('../rules.json')}`);
    assert.equal(escape.status, 400, '越界路径必须拒绝');

    const missing = await fetch(`${url}/api/archive/artifacts?taskId=${encodeURIComponent('dag:/nope:plan')}`);
    assert.equal(missing.status, 404);
  } finally { await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); }
});
