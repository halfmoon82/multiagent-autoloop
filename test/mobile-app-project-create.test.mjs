// app-project-create 节点（计划 2026-11-29-app-project-create-search N2）边界测试：
// 会话页头部「＋」→ bottom sheet 新建项目。纯逻辑（校验/预览/请求/结局分类）+ 源码安全口径 + 设计合同标记。
// 纯逻辑部分用假 fetch；末尾一组走真实服务端 POST /api/mobile/projects（设备令牌），gh 换成本地 bare 仓库。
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
import { setLang } from '../mobile/app/www/i18n.mjs';

test('project creation translates local failure messages but preserves upstream errors', async () => {
  globalThis.localStorage = { setItem() {} };
  try {
    setLang('en');
    const client = { origin: 'https://console.example', tokenStore: { get: async () => 'fixture' } };
    const offline = await requestProjectCreate(client, { name: 'demo' }, { fetchImpl: async () => { throw new Error('offline'); } });
    assert.match(offline.message, /connect.*console/i);
    const upstream = await requestProjectCreate(client, { name: 'demo' }, { fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ kind: 'local', error: '用户自定义错误' }) }) });
    assert.equal(upstream.message, '用户自定义错误');
  } finally {
    setLang('zh');
    delete globalThis.localStorage;
  }
});

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
delete process.env.AGENT_AUTOLOOP_HOME;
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
  assert.match(validateProjectName('Bad_Name').message, /字母、数字/);
  assert.equal(validateProjectName('  ok-name  ').ok, false, '前后空格不静默吞掉，提交时由 trim 后再校验');
});

test('路径预览：本地 Projects/<名> 与远端 github.com/halfmoon82/<名>（私有）', () => {
  assert.equal(PROJECT_REMOTE_OWNER, 'halfmoon82');
  const preview = previewProjectPaths('my-new-tool');
  assert.equal(preview.local, 'Projects/my-new-tool');
  assert.equal(preview.remote, 'github.com/halfmoon82/my-new-tool');
  assert.match(preview.localText, /^本地：Projects\/my-new-tool/);
  assert.match(preview.remoteText, /^远端：github\.com\/halfmoon82\/my-new-tool.*私有/);
  assert.equal(previewProjectPaths('Bad_Name'), null, '非法名称不出预览');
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

test('手机创建与重试均传递独立远端名称和公开选择', async () => {
  const sent = [];
  const fetchImpl = async (_url, init) => { sent.push(JSON.parse(init.body)); return reply(201, { project: { name: '中文', path: '/p/中文' } })(); };
  await requestProjectCreate(client, { name: '中文', remoteName: 'MyProject', visibility: 'public' }, { fetchImpl });
  await requestProjectCreate(client, { name: '中文', remoteName: 'MyProject', visibility: 'public', retryRemote: true }, { fetchImpl });
  assert.deepEqual(sent, [
    { name: '中文', remoteName: 'MyProject', visibility: 'public' },
    { name: '中文', remoteName: 'MyProject', visibility: 'public', retryRemote: true },
  ]);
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

test('接线失败（503 kind:wiring）：分类为 wiring-error，保留项目与远端链接，retryWiring 只发补接线请求', async () => {
  const outcome = await requestProjectCreate(client, { name: 'wired-app' }, {
    fetchImpl: reply(503, {
      error: '项目已创建并保留，但后台规则接线失败：平台分档校验未通过',
      kind: 'wiring',
      code: 'wiring-failed',
      retryable: true,
      project: { name: 'wired-app', path: '/p/wired-app' },
      remote: { url: 'https://github.com/halfmoon82/wired-app' },
    }),
  });
  assert.equal(outcome.status, 'wiring-error');
  assert.equal(outcome.retryable, true);
  assert.deepEqual(outcome.project, { name: 'wired-app', path: '/p/wired-app' });
  assert.equal(outcome.remoteUrl, 'https://github.com/halfmoon82/wired-app');

  let body = null;
  const retried = await requestProjectCreate(client, { name: 'wired-app', retryWiring: true }, {
    fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body);
      return reply(200, { project: { name: 'wired-app', path: '/p/wired-app' }, remote: null })();
    },
  });
  assert.deepEqual(body, { name: 'wired-app', retryWiring: true });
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
  assert.match(src, /'aria-label': t\('新建项目'\)/);
  assert.match(src, /title: t\('新建项目'\)/);
  assert.match(src, /role: 'dialog'/);
  assert.match(src, /new-project/);
  assert.ok(src.includes('project-create-repo-name'), '缺少远端仓库名输入');
  assert.ok(src.includes('project-create-visibility'), '缺少远端可见性选择');
  assert.equal(/innerHTML|insertAdjacentHTML|outerHTML/.test(src), false, '上游文本只能 textContent');
  const css = read('mobile/app/www/pages/sessions.css');
  for (const cls of ['.sessions-project-create-btn', '.project-create-sheet', '.project-create-mask']) assert.ok(css.includes(cls), `缺样式 ${cls}`);
});

test('设计合同标记（verifier 静态口径）：open-create-entry / path-preview 命中 sessions.mjs', () => {
  const src = read('mobile/app/www/pages/sessions.mjs');
  assert.ok(['新建项目', 'new-project', 'project-create'].some(word => src.includes(word)));
  assert.ok(['Projects', 'pathPreview', '将创建', 'previewPath', '本地：'].some(word => src.includes(word)));
});

// ---------------------------------------------------------------------------
// 真实服务端联调：App 走设备令牌的 POST /api/mobile/projects（审阅 P1：假 fetch 发现不了路由缺失）。
// 真实 createConsoleServer + 真实设备绑定 + 真实 git；只把 gh 换成本地 bare 仓库，不碰 GitHub。
// ---------------------------------------------------------------------------
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { discoverGitProjects } from '../src/projects.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const tmp = prefix => realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
function fakeGh(base, state) {
  return async args => {
    state.calls.push(args);
    if (state.fail) { const error = new Error(state.fail); error.stderr = state.fail; throw error; }
    if (args[0] === 'repo' && args[1] === 'view') return '{"visibility":"PRIVATE"}\n';
    assert.ok(args.includes('--private'), '远端必须私有');
    const name = args[2];
    const bare = path.join(base, `${name}.git`);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: args[args.indexOf('--source') + 1] });
    return `https://github.com/tester/${name}\n`;
  };
}
async function realConsole(t, { bindDevice = true } = {}) {
  const hub = await fakeHub((req, res) => json(res, {}));
  const data = tmp('apc-data-'); const projectsRoot = tmp('apc-proj-'); const remotes = tmp('apc-remote-');
  writeFileSync(path.join(data, 'rules.json'), JSON.stringify({ rules: [], agents: {}, sources: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(data, 'device-auth.json') });
  const token = bindDevice ? deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: '测试手机', platform: 'Android' }).deviceToken : 'not-a-device';
  const gh = { calls: [], fail: null };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1', root: data, rulesFile: path.join(data, 'rules.json'),
    projectRoots: [projectsRoot], projectsRoot, projectCreateGh: fakeGh(remotes, gh), deviceAuth,
  }, false);
  const origin = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });
  return { app: { origin, tokenStore: { get: async () => token } }, projectsRoot, gh, deviceAuth, origin, token };
}

test('真实服务端：设备令牌新建项目成功，本地仓库落盘、远端私有、立即可被发现', async t => {
  const ctx = await realConsole(t);
  const result = await requestProjectCreate(ctx.app, { name: 'app-made-tool' });
  assert.equal(result.status, 'success', JSON.stringify(result));
  assert.equal(result.project.path, path.join(ctx.projectsRoot, 'app-made-tool'), '根目录只来自服务端配置');
  assert.equal(result.remoteUrl, 'https://github.com/tester/app-made-tool');
  assert.equal(existsSync(path.join(ctx.projectsRoot, 'app-made-tool', '.git')), true);
  assert.equal(ctx.gh.calls.filter(args => args[1] === 'create').length, 1);
  assert.equal(ctx.gh.calls.filter(args => args[1] === 'view').length, 1);
  assert.ok(discoverGitProjects({ roots: [ctx.projectsRoot] }).some(item => item.name === 'app-made-tool'), '发现缓存已失效，新项目可选');
});

test('真实服务端：远端失败保留本地并分类为 remote，retryRemote 重试关联成功且不重复建本地', async t => {
  const ctx = await realConsole(t);
  ctx.gh.fail = 'HTTP 401: Bad credentials';
  const failed = await requestProjectCreate(ctx.app, { name: 'later-remote' });
  assert.equal(failed.status, 'remote-error', JSON.stringify(failed));
  assert.equal(failed.retryable, true);
  assert.equal(failed.project?.path, path.join(ctx.projectsRoot, 'later-remote'));
  assert.equal(existsSync(path.join(ctx.projectsRoot, 'later-remote', '.git')), true, '远端失败不回滚本地');
  assert.ok(discoverGitProjects({ roots: [ctx.projectsRoot] }).some(item => item.name === 'later-remote'), '远端失败也让本地项目立即可选');
  ctx.gh.fail = null;
  const retried = await requestProjectCreate(ctx.app, { name: 'later-remote', retryRemote: true });
  assert.equal(retried.status, 'success', JSON.stringify(retried));
  assert.equal(retried.remoteUrl, 'https://github.com/tester/later-remote');
  // 关键操作留痕：来源设备 + 结果（失败尽力留痕，成功留痕失败要报错而不是假成功）
  const trail = ctx.deviceAuth.listAudit().filter(item => item.action.startsWith('project.')).map(item => `${item.action}:${item.result}`);
  assert.deepEqual(trail, ['project.create:failed', 'project.remote.retry:ok']);
});

test('真实服务端：本地已存在分类为 local；服务端名称校验分类为 validation', async t => {
  const ctx = await realConsole(t);
  assert.equal((await requestProjectCreate(ctx.app, { name: 'dup-name' })).status, 'success');
  const dup = await requestProjectCreate(ctx.app, { name: 'dup-name' });
  assert.equal(dup.status, 'local-error', JSON.stringify(dup));
  // 绕过 App 预校验直接打服务端：非法名与 root 注入都不得落盘到配置根之外
  const raw = await fetch(`${ctx.origin}/api/mobile/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1', 'x-device-token': ctx.token },
    body: JSON.stringify({ name: '../escape', root: '/tmp' }),
  });
  assert.equal(raw.status, 400);
  const body = await raw.json();
  assert.equal(body.kind, 'validation');
  assert.equal(existsSync(path.join(ctx.projectsRoot, '..', 'escape')), false);
});

test('真实服务端：未绑定设备的令牌被拒绝，不建任何东西', async t => {
  const ctx = await realConsole(t, { bindDevice: false });
  const result = await requestProjectCreate(ctx.app, { name: 'no-auth-tool' });
  assert.notEqual(result.status, 'success');
  assert.equal(existsSync(path.join(ctx.projectsRoot, 'no-auth-tool')), false);
  assert.equal(ctx.gh.calls.length, 0);
});

import { assertDagConsumers } from '../src/dag-wiring.mjs';
import { prChainEventType, resolvePrRoute } from '../src/pr-review-chain.mjs';

test('真实服务端（#1090）：手机新建项目自动配齐 DAG/PR 规则；接线失败返回 wiring-error 保留项目，retryWiring 零远端 gh 调用补齐', async t => {
  const hub = await fakeHub((_req, res) => json(res, {}));
  const data = tmp('apc-wire-data-');
  const projectsRoot = tmp('apc-wire-proj-');
  const remotes = tmp('apc-wire-rem-');
  const rulesFile = path.join(data, 'rules.json');
  const pair = { primary: 'codex', fallback: 'claude' };
  writeFileSync(path.join(data, 'platform-models.json'), JSON.stringify({
    enabled: true,
    platforms: {
      codex: { light: 'c-light', standard: 'c-standard', heavy: 'c-heavy' },
      claude: { light: 'a-light', standard: 'a-standard', heavy: 'a-heavy' },
    },
    roles: { coord: pair, dev: pair, review: { primary: 'claude', fallback: 'codex' } },
    sessions: { coord: { tier: 'standard' } },
  }));
  writeFileSync(rulesFile, JSON.stringify({
    sources: { console: {} },
    agents: {
      codex: { use: 'codex', worker: 'local', model: 'c-exact' },
      claude: { use: 'claude', worker: 'local', model: 'a-exact' },
    },
    rules: [
      { name: '调度会话执行', when: { source: 'console', types: ['scheduling.message'] }, to: 'codex', cwd: REPO },
      { name: 'PR独立审阅', when: { source: 'console', types: ['chain.pr.review'] }, to: 'claude', cwd: REPO, resume: false },
    ],
  }));
  const deviceAuth = createDeviceStore({ file: path.join(data, 'device-auth.json') });
  const token = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: '测试手机', platform: 'Android' }).deviceToken;
  const gh = { calls: [], fail: null };
  let failWiring = true;
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'k',
    host: '127.0.0.1',
    root: data,
    rulesFile,
    projectRoots: [projectsRoot],
    projectsRoot,
    userHome: null,
    projectCreateGh: fakeGh(remotes, gh),
    platformCheck: async () => { if (failWiring) throw new Error('模拟规则草稿校验暂不可用'); },
    deviceAuth,
  }, false);
  const origin = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });
  const appClient = { origin, tokenStore: { get: async () => token } };

  // 1) 创建成功但规则接线失败 → 503 wiring-error，项目保留在已登记列表且带回远端链接
  const first = await requestProjectCreate(appClient, { name: 'app-wire-demo' });
  assert.equal(first.status, 'wiring-error', JSON.stringify(first));
  assert.equal(first.retryable, true);
  assert.equal(first.remoteUrl, 'https://github.com/tester/app-wire-demo');
  const createdPath = path.join(projectsRoot, 'app-wire-demo');
  assert.equal(first.project?.path, createdPath);
  assert.ok(discoverGitProjects({ roots: [projectsRoot], home: data, exclude: [data] }).some(p => p.name === 'app-wire-demo'));

  // 2) 点「补齐规则接线」（retryWiring: true）→ 远端 gh 调用增量严格为 0，DAG + PR 审阅规则全部就绪
  const ghCountBefore = gh.calls.length;
  failWiring = false;
  const fixed = await requestProjectCreate(appClient, { name: 'app-wire-demo', retryWiring: true });
  assert.equal(fixed.status, 'success', JSON.stringify(fixed));
  assert.equal(gh.calls.length, ghCountBefore, 'retryWiring 严禁触发任何 gh repo create / view');
  assert.doesNotThrow(() => assertDagConsumers({ rulesFile, source: 'console', project: createdPath, tiers: true }));
  assert.equal(resolvePrRoute(JSON.parse(readFileSync(rulesFile, 'utf8')).rules, createdPath).reviewType, prChainEventType(createdPath, 'review'));
});
