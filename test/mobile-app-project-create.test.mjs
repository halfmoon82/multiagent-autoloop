// app-project-create 节点（计划 2026-11-29-app-project-create-search N2）边界测试：
// 会话页头部「＋」→ bottom sheet 新建项目。纯逻辑（校验/预览/请求/结局分类）+ 源码安全口径 + 设计合同标记。
// 后端 POST 由控制台新建项目计划交付，这里用假 fetch 按其响应契约联调，不碰真实 gh/git。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROJECT_NAME_PATTERN, PROJECT_CREATE_PATH, PROJECT_REMOTE_OWNER,
  validateProjectName, previewProjectPaths, requestProjectCreate,
} from '../mobile/app/www/pages/sessions.mjs';
import { isProjectName } from '../src/project-create.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(REPO, rel), 'utf8');
const client = { origin: 'https://console.example', tokenStore: { get: async () => 'dev-token' } };
const reply = (status, payload) => async () => ({ ok: status < 400, status, json: async () => payload });

test('名称校验与后端 isProjectName 同口径（kebab-case，≤100）', () => {
  for (const name of ['a', 'my-new-tool', 'tool2', 'a-b-c', 'x'.repeat(100), 'Abc', 'a_b', '-a', 'a-', 'a--b', '中文', '', ' a', 'x'.repeat(101)]) {
    assert.equal(validateProjectName(name).ok, isProjectName(name), `口径不一致：${JSON.stringify(name)}`);
    assert.equal(PROJECT_NAME_PATTERN.test(name) && name.length <= 100, isProjectName(name));
  }
  assert.equal(validateProjectName('').reason, 'empty');
  assert.equal(validateProjectName('Bad_Name').reason, 'invalid');
  assert.match(validateProjectName('Bad_Name').message, /kebab-case/);
  assert.equal(validateProjectName('  ok-name  ').ok, false, '前后空格不静默吞掉，提交时由 trim 后再校验');
});

test('路径预览：本地 Projects/<名> 与远端 github.com/halfmoon82/<名>（私有）', () => {
  assert.equal(PROJECT_REMOTE_OWNER, 'halfmoon82');
  const preview = previewProjectPaths('my-new-tool');
  assert.equal(preview.local, 'Projects/my-new-tool');
  assert.equal(preview.remote, 'github.com/halfmoon82/my-new-tool');
  assert.match(preview.localText, /^本地：Projects\/my-new-tool/);
  assert.match(preview.remoteText, /^远端：github\.com\/halfmoon82\/my-new-tool.*私有/);
  assert.equal(previewProjectPaths('Bad'), null, '非法名称不出预览');
});

test('成功：201 返回项目与远端链接', async () => {
  const calls = [];
  const outcome = await requestProjectCreate(client, { name: ' my-tool ' }, {
    fetchImpl: async (url, init) => { calls.push({ url, init }); return reply(201, { project: { name: 'my-tool', path: '/p/my-tool' }, remote: { url: 'https://github.com/halfmoon82/my-tool' } })(); },
  });
  assert.equal(outcome.status, 'success');
  assert.deepEqual(outcome.project, { name: 'my-tool', path: '/p/my-tool' });
  assert.equal(outcome.remoteUrl, 'https://github.com/halfmoon82/my-tool');
  const [{ url, init }] = calls;
  assert.equal(url, new URL(PROJECT_CREATE_PATH, client.origin).toString());
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['x-console-request'], '1');
  assert.equal(init.headers['x-device-token'], 'dev-token');
  assert.equal(init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(init.body), { name: 'my-tool' }, '名称 trim 后提交，且不含 retryRemote');
});

test('本地失败：分类为 local，不可重试', async () => {
  const outcome = await requestProjectCreate(client, { name: 'dup' }, {
    fetchImpl: reply(409, { error: '同名文件夹已存在（/p/dup）。本地与远端均未产生任何变更。', kind: 'local', code: 'exists', retryable: false }),
  });
  assert.equal(outcome.status, 'local-error');
  assert.match(outcome.message, /同名文件夹已存在/);
  assert.equal(outcome.retryable, false);
});

test('远端失败：分类为 remote，本地保留，可重试关联并带 retryRemote', async () => {
  const outcome = await requestProjectCreate(client, { name: 'half' }, {
    fetchImpl: reply(502, { error: '远端创建失败：gh 未登录。本地仓库已建好并保留，修复后可重试关联，不会重复建本地目录。', kind: 'remote', code: 'gh-not-logged-in', retryable: true, project: { name: 'half', path: '/p/half' } }),
  });
  assert.equal(outcome.status, 'remote-error');
  assert.equal(outcome.retryable, true);
  assert.deepEqual(outcome.project, { name: 'half', path: '/p/half' }, '本地已建好，项目选择需就地更新');
  let body = null;
  const retried = await requestProjectCreate(client, { name: 'half', retryRemote: true }, {
    fetchImpl: async (url, init) => { body = JSON.parse(init.body); return reply(200, { project: { name: 'half', path: '/p/half' }, remote: { url: 'https://github.com/halfmoon82/half' } })(); },
  });
  assert.deepEqual(body, { name: 'half', retryRemote: true });
  assert.equal(retried.status, 'success');
});

test('名称非法（服务端 400 validation）就地提示；本地预校验不发请求', async () => {
  let called = 0;
  const bad = await requestProjectCreate(client, { name: 'Bad_Name' }, { fetchImpl: async () => { called += 1; return reply(201, {})(); } });
  assert.equal(bad.status, 'invalid');
  assert.equal(called, 0);
  const server = await requestProjectCreate(client, { name: 'ok' }, { fetchImpl: reply(400, { error: '名称需为 kebab-case', kind: 'validation', code: 'invalid-name', retryable: false }) });
  assert.equal(server.status, 'invalid');
});

test('网络失败与未绑定设备走既有错误口径，不当成成功', async () => {
  const offline = await requestProjectCreate(client, { name: 'ok' }, { fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.equal(offline.status, 'network-error');
  assert.match(offline.message, /无法连接控制台/);
  const unbound = await requestProjectCreate({ ...client, tokenStore: { get: async () => null } }, { name: 'ok' }, { fetchImpl: reply(201, {}) });
  assert.equal(unbound.status, 'network-error');
  assert.match(unbound.message, /绑定/);
  const html = await requestProjectCreate(client, { name: 'ok' }, { fetchImpl: async () => ({ ok: false, status: 503, json: async () => { throw new Error('x'); } }) });
  assert.equal(html.status, 'network-error');
  assert.match(html.message, /503/);
});

test('源码口径：入口纯图标与 aria-label/title、sheet 对话框、仅安全渲染、无 innerHTML', () => {
  const src = read('mobile/app/www/pages/sessions.mjs');
  assert.match(src, /'aria-label': '新建项目'/);
  assert.match(src, /title: '新建项目'/);
  assert.match(src, /role: 'dialog'/);
  assert.match(src, /new-project/);
  assert.equal(/innerHTML|insertAdjacentHTML|outerHTML/.test(src), false, '上游文本只能 textContent');
  const css = read('mobile/app/www/pages/sessions.css');
  for (const cls of ['.sessions-project-create-btn', '.project-create-sheet', '.project-create-mask']) assert.ok(css.includes(cls), `缺样式 ${cls}`);
});

test('设计合同标记（verifier 静态口径）：open-create-entry / path-preview 命中 sessions.mjs', () => {
  const src = read('mobile/app/www/pages/sessions.mjs');
  assert.ok(['新建项目', 'new-project', 'project-create'].some(word => src.includes(word)));
  assert.ok(['Projects', 'pathPreview', '将创建', 'previewPath', '本地：'].some(word => src.includes(word)));
});
