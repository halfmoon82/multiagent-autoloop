import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConsoleServer } from '../src/server.mjs';
import { listen, close } from './helpers.mjs';

const config = { hubUrl: 'http://127.0.0.1:1', ownerKey: 'server-secret', host: '127.0.0.1' };
const writeHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };

test('新建会话缺省恒为普通会话；classify 接口保留但恒返回 normal；手动 kind 优先', async () => {
  const calls = [];
  const manager = {
    async list() { return []; },
    async listArchived() { return []; },
    async start({ prompt, project, kind } = {}) { calls.push(['start', prompt, project, kind]); return { id: 'k1', kind, project, status: 'idle' }; },
  };
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'classify-projects-'));
  const repo = path.join(projectRoot, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(projectRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const server = createConsoleServer({ ...config, projectRoots: [projectRoot], rulesFile }, manager);
  const url = await listen(server);
  try {
    const classify = async text => (await fetch(`${url}/api/session-classify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) })).json();
    // 只读接口保留给旧调用方：不带写请求头也可用，但关键词与长句规则已删除，恒为普通会话。
    assert.equal((await classify('分析一下账单 API 的依赖关系')).kind, 'normal');
    assert.equal((await classify('排查失败任务并恢复调度规则')).kind, 'normal');
    const design = await classify('设计一个多租户计费方案，并拆解为可并行执行的 DAG');
    assert.equal(design.kind, 'normal');
    assert.match(design.reason, /设计会话/);
    assert.equal((await classify('')).kind, 'normal');

    const started = await fetch(`${url}/api/scheduling-sessions`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ prompt: '设计计费方案', project: repo, kind: 'design' }) });
    assert.equal(started.status, 201);
    assert.equal(calls.at(-1)[3], 'design', 'kind must be passed through to the session manager');

    const post = body => fetch(`${url}/api/scheduling-sessions`, { method: 'POST', headers: writeHeaders, body: JSON.stringify(body) });
    // 创建流：未指定 kind 时恒为普通会话，不按首句分类（PRD 场景 B 两个首句回放）。
    for (const prompt of ['检查调度', '帮我把登录页的报错提示改成中文，顺便检查下其他页面', '做一个多租户的计费系统，从 PRD 开始']) {
      assert.equal((await post({ prompt, project: repo })).status, 201);
      assert.deepEqual(calls.at(-1).slice(1), [prompt, repo, 'normal'], `「${prompt}」缺省 kind 应为普通会话`);
    }
    // 手动选择优先。
    assert.equal((await post({ prompt: '分析一下账单 API 的依赖关系', project: repo, kind: 'scheduling' })).status, 201);
    assert.equal(calls.at(-1)[3], 'scheduling');
    // 空首轮提示词：不开会话，只返回提示（含显式 kind 也不例外）。
    const callsBeforeEmpty = calls.length;
    for (const body of [{ project: repo }, { project: repo, prompt: '   ' }, { project: repo, prompt: '', kind: 'scheduling' }]) {
      const empty = await post(body);
      assert.equal(empty.status, 400);
      assert.match((await empty.json()).error, /首轮提示词/);
    }
    assert.equal(calls.length, callsBeforeEmpty, 'empty first prompt must never reach the session manager');

    const invalid = await fetch(`${url}/api/scheduling-sessions`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ prompt: 'x', project: repo, kind: 'superuser' }) });
    assert.equal(invalid.status, 400, 'unknown session kinds must be rejected');
  } finally { await close(server); }
});

test('新建会话可随首轮带附件：大请求体放行并原样交给会话管理器，不带附件时不传该字段', async () => {
  const calls = [];
  const manager = { async list() { return []; }, async listArchived() { return []; }, async start(input) { calls.push(input); return { id: 'a1', kind: input.kind, project: input.project, status: 'idle' }; } };
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'attach-projects-'));
  const repo = path.join(projectRoot, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(projectRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const server = createConsoleServer({ ...config, projectRoots: [projectRoot], rulesFile }, manager);
  const url = await listen(server);
  try {
    const post = body => fetch(`${url}/api/scheduling-sessions`, { method: 'POST', headers: writeHeaders, body: JSON.stringify(body) });
    const attachments = [{ name: '截图.png', type: 'image/png', dataBase64: Buffer.alloc(200 * 1024, 7).toString('base64') }];
    assert.equal((await post({ prompt: '按这个做', project: repo, attachments })).status, 201, '超过 64KB 的附件请求体不应被拒');
    assert.deepEqual(calls.at(-1).attachments, attachments);
    assert.equal((await post({ prompt: '无附件', project: repo })).status, 201);
    assert.equal('attachments' in calls.at(-1), false);
  } finally { await close(server); }
});
