// 已归档任务产物：列表（终态报告 + 计划声明且存在的文件）与端点级读取/预览/下载。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { listArchiveArtifacts } from '../src/archive-artifacts.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';
import { fixtureProject } from './session-project-fixture.mjs';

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

test('R7 会话归档产物：轮次快照产物关闭后写入存档，重启后仍可列出/预览/下载；删原文件后保留条目且下载返回 404', async t => {
  const archiveRoot = mkdtempSync(path.join(tmpdir(), 'session-archive-artifacts-'));
  const project = fixtureProject('session-archive-artifacts-demo');
  mkdirSync(path.join(project, 'docs'), { recursive: true });
  mkdirSync(path.join(project, 'data'), { recursive: true });
  writeFileSync(path.join(project, 'docs', 'unrelated-old.md'), '# 历史无关文件\n');
  writeFileSync(path.join(archiveRoot, 'rules.json'), JSON.stringify({ rules: [] }));
  const adapter = fakeAcp({ manualPrompt: true });
  const manager = new SchedulingSessionManager({ hubScheduling: false, archiveRoot, adapterPath: '/fixed/codex-acp.js', spawnFn: () => adapter.child });
  t.after(() => { manager.dispose(); rmSync(archiveRoot, { recursive: true, force: true }); });

  const started = await manager.start({ kind: 'normal', project, prompt: '第一轮生成产物' });
  await waitFor(() => adapter.pendingPrompts.length === 1);
  const parquetBytes = Buffer.from([0x50, 0x41, 0x52, 0x31, 0x00, 0x02, 0x03]);
  writeFileSync(path.join(project, 'docs', 'turn-1-note.md'), '# 第一轮快照产物\n\n仅由轮次快照发现。\n');
  writeFileSync(path.join(project, 'data', 'export.parquet'), parquetBytes);
  adapter.finishNextPrompt();
  await waitFor(() => manager.list().find(s => s.id === started.id)?.status === 'idle');
  writeFileSync(path.join(project, 'docs', 'idle-stranger.md'), '# 别人写的文件\n');

  await manager.send(started.id, '第二轮生成计划');
  await waitFor(() => adapter.pendingPrompts.length === 1);
  writeFileSync(path.join(project, 'docs', 'turn-2-plan.md'), '# 第二轮计划\n');
  adapter.finishNextPrompt();
  await waitFor(() => manager.list().find(s => s.id === started.id)?.status === 'idle');
  await manager.close(started.id);

  const saved = await manager.archive.read(started.id);
  const savedByPath = Object.fromEntries((saved.artifacts || []).map(item => [item.path, item]));
  assert.deepEqual(Object.keys(savedByPath).sort(), ['data/export.parquet', 'docs/turn-1-note.md', 'docs/turn-2-plan.md']);
  assert.equal(savedByPath['docs/turn-1-note.md'].turn, 1);
  assert.equal(savedByPath['docs/turn-2-plan.md'].turn, 2);
  assert.equal(savedByPath['data/export.parquet'].size, parquetBytes.length);

  const restarted = new SchedulingSessionManager({ hubScheduling: false, archiveRoot, adapterPath: '/fixed/codex-acp.js', spawnFn: () => { throw new Error('no spawn'); } });
  const hub = await fakeHub((req, res) => json(res, { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(archiveRoot, 'rules.json'), root: archiveRoot, projectRoots: [path.dirname(project)] }, restarted);
  const url = await listen(server);
  t.after(async () => { restarted.dispose(); await close(server); await close(hub.server); });

  const listRes = await fetch(`${url}/api/scheduling-sessions/${started.id}/artifacts`);
  assert.equal(listRes.status, 200);
  const byPath = Object.fromEntries((await listRes.json()).files.map(item => [item.path, item]));
  assert.deepEqual(Object.keys(byPath).sort(), ['data/export.parquet', 'docs/turn-1-note.md', 'docs/turn-2-plan.md']);
  assert.equal(byPath['docs/turn-1-note.md'].turn, 1);
  assert.ok(!byPath['docs/turn-1-note.md'].missing);
  const previewRes = await fetch(`${url}/api/scheduling-sessions/${started.id}/file?path=${encodeURIComponent('docs/turn-1-note.md')}`);
  assert.equal(previewRes.status, 200);
  assert.match((await previewRes.json()).content, /仅由轮次快照发现/);
  const dlRes = await fetch(`${url}/api/scheduling-sessions/${started.id}/download?path=${encodeURIComponent('data/export.parquet')}`);
  assert.equal(dlRes.status, 200);
  assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), parquetBytes);

  rmSync(path.join(project, 'docs', 'turn-1-note.md'));
  const afterRes = await fetch(`${url}/api/scheduling-sessions/${started.id}/artifacts`);
  assert.equal(afterRes.status, 200);
  const afterByPath = Object.fromEntries((await afterRes.json()).files.map(item => [item.path, item]));
  assert.deepEqual(Object.keys(afterByPath).sort(), ['data/export.parquet', 'docs/turn-1-note.md', 'docs/turn-2-plan.md']);
  assert.equal(afterByPath['docs/turn-1-note.md'].missing, true);
  assert.equal(afterByPath['docs/turn-1-note.md'].turn, 1);
  assert.ok(!afterByPath['data/export.parquet'].missing);
  assert.equal((await fetch(`${url}/api/scheduling-sessions/${started.id}/download?path=${encodeURIComponent('docs/turn-1-note.md')}`)).status, 404);
  assert.equal((await fetch(`${url}/api/scheduling-sessions/${started.id}/file?path=${encodeURIComponent('docs/turn-1-note.md')}`)).status, 404);
});

test('R7 会话归档产物：运行中关闭捕获当前轮次产物，整个工作区删除后仍列出并标 missing=true', async t => {
  const archiveRoot = mkdtempSync(path.join(tmpdir(), 'session-archive-midturn-'));
  const project = fixtureProject('session-archive-midturn-demo');
  mkdirSync(path.join(project, 'docs'), { recursive: true });
  const adapter = fakeAcp({ manualPrompt: true });
  const manager = new SchedulingSessionManager({ hubScheduling: false, archiveRoot, adapterPath: '/fixed/codex-acp.js', spawnFn: () => adapter.child });
  t.after(() => { manager.dispose(); rmSync(archiveRoot, { recursive: true, force: true }); });

  const started = await manager.start({ kind: 'normal', project, prompt: '进行中写入产物' });
  await waitFor(() => adapter.pendingPrompts.length === 1);
  writeFileSync(path.join(project, 'docs', 'in-progress.md'), '# 进行中落盘\n');
  await manager.close(started.id);

  rmSync(project, { recursive: true, force: true });
  const restarted = new SchedulingSessionManager({ hubScheduling: false, archiveRoot, adapterPath: '/fixed/codex-acp.js', spawnFn: () => { throw new Error('no spawn'); } });
  t.after(() => restarted.dispose());
  const files = await restarted.listSessionArtifacts(started.id);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'docs/in-progress.md');
  assert.equal(files[0].turn, 1);
  assert.equal(files[0].missing, true);
  await assert.rejects(restarted.resolveSessionDownload(started.id, 'docs/in-progress.md'), { status: 404 });
  await assert.rejects(restarted.readSessionArtifact(started.id, 'docs/in-progress.md'), { status: 404 });
});

test('R7 网页 renderArtifactPanel：原文件已不在工作区时保留条目、标「原文件已不在工作区」并禁用下载，不显示预览', async () => {
  const { renderArtifactPanel } = await import('../public/views.mjs');
  const makeNode = (tag) => {
    const node = {
      tagName: String(tag).toUpperCase(), className: '', _text: '', title: '', type: '', disabled: false,
      dataset: {}, attrs: {}, children: [],
      classList: { add(...cls) { node.className = `${node.className} ${cls.join(' ')}`.trim(); } },
      get textContent() { return this._text; }, set textContent(v) { this._text = String(v ?? ''); },
      setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; },
      append(...kids) { this.children.push(...kids); },
    };
    return node;
  };
  const collect = (node, out = []) => { out.push(node); for (const c of node.children || []) if (c && typeof c === 'object') collect(c, out); return out; };
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: makeNode, createTextNode: text => ({ textContent: String(text ?? '') }) };
  try {
    const panel = renderArtifactPanel('sess-archived', {
      sessionId: 'sess-archived',
      files: [
        { path: 'docs/alive.md', name: 'alive.md', size: 512, at: '2026-12-22T01:00:00.000Z', turn: 1, kind: 'doc' },
        { path: 'docs/deleted.md', name: 'deleted.md', size: 256, at: '2026-12-22T01:01:00.000Z', turn: 2, kind: 'doc', missing: true },
        { path: 'dump/huge.bin', name: 'huge.bin', size: 310 * 1024 * 1024, at: '2026-12-22T01:02:00.000Z', turn: 2, kind: 'file', overDownloadLimit: true },
      ],
    });
    const rows = panel.children.filter(n => n.className.includes('artifact-row'));
    assert.equal(rows.length, 3);
    const aliveBtns = collect(rows[0]).filter(n => n.tagName === 'BUTTON');
    assert.deepEqual(aliveBtns.map(b => b.dataset.action), ['artifact-view', 'artifact-download']);
    assert.ok(aliveBtns.every(b => b.disabled === false));

    const missingRow = rows[1];
    assert.ok(missingRow.className.includes('artifact-row-missing'));
    assert.equal(missingRow.dataset.missing, '1');
    assert.match(collect(missingRow).map(n => n.textContent || '').join(' '), /原文件已不在工作区/);
    const missingBtns = collect(missingRow).filter(n => n.tagName === 'BUTTON');
    assert.deepEqual(missingBtns.map(b => b.dataset.action), ['artifact-download']);
    assert.equal(missingBtns[0].disabled, true);
    assert.equal(missingBtns[0].getAttribute('aria-disabled'), 'true');
    // 下载不限大小：残留 overDownloadLimit 标记的大文件仍可下载。
    assert.doesNotMatch(collect(rows[2]).map(n => n.textContent || '').join(' '), /超过上限/);
    assert.ok(collect(rows[2]).filter(n => n.tagName === 'BUTTON').every(b => b.disabled === false));
  } finally { globalThis.document = prevDoc; }
});
