import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createConsoleServer } from '../src/server.mjs';
import { loadConsoleConfig } from '../src/config.mjs';
import { discoverGitProjects, readRegisteredProjects } from '../src/projects.mjs';
import { createProject, retryProjectRemote, previewProject, ProjectCreateError, DEFAULT_PROJECTS_ROOT, isProjectName } from '../src/project-create.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const tmp = prefix => realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

test('新建项目对话框不包含违反 CSP 的内联样式并命中设计验证器静态标记', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const appJs = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
  const dialog = html.match(/<dialog id="project-create-dialog"[\s\S]*?<\/dialog>/)?.[0];
  assert.ok(dialog);
  assert.doesNotMatch(dialog, /\sstyle\s*=/i);
  const combined = `${html}\n${appJs}`;
  for (const token of ['project-create-name', 'project-create-repo-name', 'visibility', 'project-create-agents', 'js-close-project-create', 'project-create-submit']) {
    assert.ok(combined.includes(token), `缺少设计验证器标记 ${token}`);
  }
});

// 假 gh：在临时目录建一个裸仓库当"远端"，并按 gh 的 --source/--remote 语义给本地加 origin；支持 repo view 可见性核验；不联网、不碰真实账号。
function fakeGh(base, { fail = null, viewFail = null, visibility = 'PRIVATE', createVisibility = 'private', calls = [] } = {}) {
  const run = async (args, { cwd } = {}) => {
    calls.push({ args, cwd });
    if (args[0] === 'repo' && args[1] === 'view') {
      if (viewFail) { const error = new Error(viewFail.message); error.stderr = viewFail.message; throw error; }
      assert.ok(args.includes('--json') && args[args.indexOf('--json') + 1] === 'visibility', `repo view 必须查询 visibility：${args.join(' ')}`);
      if (visibility === 'RAW_INVALID') return 'not-json\n';
      return `${JSON.stringify(visibility === null ? {} : { visibility })}\n`;
    }
    if (fail) { const error = new Error(fail.message); error.stderr = fail.message; throw error; }
    assert.equal(args[0], 'repo'); assert.equal(args[1], 'create');
    const name = args[2];
    assert.ok(args.includes(`--${createVisibility}`), '创建时必须使用指定可见性');
    assert.ok(!args.includes(createVisibility === 'public' ? '--private' : '--public'));
    const bare = path.join(base, `${name}.git`);
    execFileSync('git', ['init', '--bare', '-b', 'main', bare]);
    const source = args[args.indexOf('--source') + 1];
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: source });
    return `https://github.com/tester/${name}\n`;
  };
  run.calls = calls;
  return run;
}

test('中文本地名称可指定公开远端，实际可见性匹配才推送', async () => {
  const root = tmp('pc-root-'); const base = tmp('pc-remote-');
  const gh = fakeGh(base, { visibility: 'PUBLIC', createVisibility: 'public' });
  const result = await createProject({ name: '我的Project', remoteName: 'MyProject', visibility: 'public', root, gh });
  assert.equal(result.name, '我的Project');
  assert.equal(result.remote.visibility, 'PUBLIC');
  assert.equal(gh.calls[0].args[2], 'MyProject');
  assert.equal(git(path.join(base, 'MyProject.git'), 'rev-parse', 'main'), git(path.join(root, '我的Project'), 'rev-parse', 'HEAD'));
});

test('公开仓库实际为私有时中止推送，重试沿用选择并核验', async () => {
  const root = tmp('pc-root-'); const base = tmp('pc-remote-');
  await assert.rejects(createProject({ name: 'PublicProject', visibility: 'public', root, gh: fakeGh(base, { visibility: 'PRIVATE', createVisibility: 'public' }) }), error => error.kind === 'remote' && error.code === 'remote-visibility-mismatch');
  assert.throws(() => git(path.join(base, 'PublicProject.git'), 'rev-parse', '--verify', 'refs/heads/main'));
  const retried = await retryProjectRemote({ name: 'PublicProject', visibility: 'public', root, gh: fakeGh(base, { visibility: 'PUBLIC' }) });
  assert.equal(retried.remote.visibility, 'PUBLIC');
});

test('无效远端名称或可见性在任何文件创建前拒绝', async () => {
  const root = tmp('pc-root-');
  for (const options of [{ name: '中文' }, { name: 'ok', remoteName: '../escape' }, { name: 'ok', remoteName: 'repo.git' }, { name: 'ok', visibility: 'PUBLIC' }, { name: 'ok', visibility: 'internal' }]) {
    await assert.rejects(createProject({ ...options, root, gh: fakeGh(tmp('pc-r-')) }), error => error.kind === 'validation');
  }
  assert.deepEqual(readdirSync(root), []);
});

test('名称校验：接受 Unicode 字母数字并保留路径保护', () => {
  for (const ok of ['a', 'my-tool', 'My-Tool', '中文', '我的Project', 'a1-b2-c3', '2026-plan']) assert.equal(isProjectName(ok), true, ok);
  for (const bad of ['', 'a_b', 'a b', '-a', 'a-', 'a--b', '../x', 'a/b', '.hidden', 'x'.repeat(101), null, 5]) assert.equal(isProjectName(bad), false, String(bad));
});

test('默认根目录取当前用户主目录下的 Projects，不写死开发机路径，预览给出路径', () => {
  assert.equal(DEFAULT_PROJECTS_ROOT, path.join(homedir(), 'Projects'));
  assert.ok(!DEFAULT_PROJECTS_ROOT.startsWith('/Volumes/'));
  const preview = previewProject({ name: 'my-tool', root: '/tmp/x' });
  assert.equal(preview.path, '/tmp/x/my-tool');
});

test('成功：建目录 + git init + 初始提交 + 私有远端 + origin + 首次推送', async () => {
  const root = tmp('pc-root-'); const base = tmp('pc-remote-');
  const gh = fakeGh(base);
  const result = await createProject({ name: 'my-tool', root, gh });
  const dir = path.join(root, 'my-tool');
  assert.equal(result.path, dir);
  assert.equal(result.visibility, 'PRIVATE');
  assert.equal(result.remote.url, 'https://github.com/tester/my-tool');
  assert.equal(result.remote.visibility, 'PRIVATE');
  assert.match(git(dir, 'log', '--format=%s'), /初始/);
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git(dir, 'remote', 'get-url', 'origin'), path.join(base, 'my-tool.git'));
  // 首次推送已落到远端，且上游已设置
  assert.equal(git(path.join(base, 'my-tool.git'), 'rev-parse', 'main'), git(dir, 'rev-parse', 'HEAD'));
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/main');
  assert.equal(readFileSync(path.join(dir, 'README.md'), 'utf8').startsWith('# my-tool'), true);
  assert.equal(gh.calls.length, 2);
  assert.deepEqual(gh.calls[0].args, ['repo', 'create', 'my-tool', '--private', '--source', dir, '--remote', 'origin']);
  assert.deepEqual(gh.calls[1].args, ['repo', 'view', 'tester/my-tool', '--json', 'visibility']);
});

test('可见性核验：远端实际为 PUBLIC 或 INTERNAL 时按远端失败中止推送并保留本地', async () => {
  for (const actual of ['PUBLIC', 'INTERNAL']) {
    const root = tmp('pc-root-'); const base = tmp('pc-remote-');
    const gh = fakeGh(base, { visibility: actual });
    const dir = path.join(root, 'leaked-repo');
    await assert.rejects(createProject({ name: 'leaked-repo', root, gh }), error => {
      assert.ok(error instanceof ProjectCreateError);
      assert.equal(error.kind, 'remote');
      assert.equal(error.code, 'remote-not-private');
      assert.equal(error.retryable, true);
      assert.equal(error.project.path, dir);
      assert.ok(error.message.includes(actual), `错误信息必须写明实际可见性 ${actual}：${error.message}`);
      return true;
    });
    assert.equal(existsSync(path.join(dir, '.git')), true, '本地仓库应保留');
    // 裸仓库里不应有任何已推送分支
    assert.throws(() => git(path.join(base, 'leaked-repo.git'), 'rev-parse', '--verify', 'refs/heads/main'));
  }
});

test('可见性核验：gh repo view 失败或返回无法解析结果时按远端失败处理且不推送', async () => {
  for (const opts of [{ viewFail: { message: 'HTTP 500: server error' } }, { visibility: 'RAW_INVALID' }, { visibility: null }]) {
    const root = tmp('pc-root-'); const base = tmp('pc-remote-');
    const gh = fakeGh(base, opts);
    const dir = path.join(root, 'check-fail');
    await assert.rejects(createProject({ name: 'check-fail', root, gh }), error => {
      assert.ok(error instanceof ProjectCreateError);
      assert.equal(error.kind, 'remote');
      assert.equal(error.code, 'visibility-check-failed');
      assert.equal(error.retryable, true);
      assert.equal(error.project.path, dir);
      return true;
    });
    assert.equal(existsSync(path.join(dir, '.git')), true);
    assert.throws(() => git(path.join(base, 'check-fail.git'), 'rev-parse', '--verify', 'refs/heads/main'));
  }
});

test('可见性核验失败后重试：仍为 PUBLIC 时继续拦截，改为 PRIVATE 后不重复建仓并完成推送', async () => {
  const root = tmp('pc-root-'); const base = tmp('pc-remote-');
  const dir = path.join(root, 'fix-vis');
  await assert.rejects(createProject({ name: 'fix-vis', root, gh: fakeGh(base, { visibility: 'PUBLIC' }) }), error => error.code === 'remote-not-private');
  assert.throws(() => git(path.join(base, 'fix-vis.git'), 'rev-parse', '--verify', 'refs/heads/main'));

  const stillPublic = fakeGh(base, { visibility: 'PUBLIC' });
  await assert.rejects(retryProjectRemote({ name: 'fix-vis', root, gh: stillPublic }), error => error.code === 'remote-not-private');
  assert.equal(stillPublic.calls.filter(c => c.args[1] === 'create').length, 0);
  assert.equal(stillPublic.calls.filter(c => c.args[1] === 'view').length, 1);
  assert.throws(() => git(path.join(base, 'fix-vis.git'), 'rev-parse', '--verify', 'refs/heads/main'));

  const nowPrivate = fakeGh(base, { visibility: 'PRIVATE' });
  const result = await retryProjectRemote({ name: 'fix-vis', root, gh: nowPrivate });
  assert.equal(result.visibility, 'PRIVATE');
  assert.equal(result.remote.visibility, 'PRIVATE');
  assert.equal(nowPrivate.calls.filter(c => c.args[1] === 'create').length, 0);
  assert.equal(nowPrivate.calls.filter(c => c.args[1] === 'view').length, 1);
  assert.equal(git(path.join(base, 'fix-vis.git'), 'rev-parse', 'main'), git(dir, 'rev-parse', 'HEAD'));
});

test('名称非法：400 类校验错误，不产生任何目录', async () => {
  const root = tmp('pc-root-');
  for (const name of ['Bad_Name', '../escape', 'a/b', '']) {
    await assert.rejects(createProject({ name, root, gh: fakeGh(tmp('pc-r-')) }), error => error instanceof ProjectCreateError && error.kind === 'validation' && error.status === 400);
  }
  assert.deepEqual(readdirSync(root), []);
});

test('同名已存在：报错且不动已有目录', async () => {
  const root = tmp('pc-root-');
  mkdirSync(path.join(root, 'taken')); writeFileSync(path.join(root, 'taken', 'keep.txt'), 'x');
  await assert.rejects(createProject({ name: 'taken', root, gh: fakeGh(tmp('pc-r-')) }), error => error.kind === 'local' && error.code === 'exists' && error.status === 409);
  assert.equal(readFileSync(path.join(root, 'taken', 'keep.txt'), 'utf8'), 'x');
});

test('越界：符号链接同名项被拒绝，不跟随到根目录之外', async () => {
  const root = tmp('pc-root-'); const outside = tmp('pc-outside-');
  symlinkSync(outside, path.join(root, 'sneaky'));
  await assert.rejects(createProject({ name: 'sneaky', root, gh: fakeGh(tmp('pc-r-')) }), error => error.kind === 'local' && error.code === 'exists');
  assert.deepEqual(readdirSync(outside), []);
});

test('根目录本身是符号链接：以真实路径为准，目标仍在真实根内', async () => {
  const real = tmp('pc-real-'); const holder = tmp('pc-holder-');
  const link = path.join(holder, 'link'); symlinkSync(real, link);
  const result = await createProject({ name: 'via-link', root: link, gh: fakeGh(tmp('pc-r-')) });
  assert.equal(result.path, path.join(real, 'via-link'));
});

test('本地失败：清理新建目录，不留半截状态', async () => {
  const root = tmp('pc-root-');
  const brokenGit = async (cwd, args) => { if (args[0] === 'commit') throw new Error('disk full'); return execFileSync('git', args, { cwd, encoding: 'utf8' }); };
  await assert.rejects(createProject({ name: 'half-baked', root, gh: fakeGh(tmp('pc-r-')), git: brokenGit }), error => error.kind === 'local' && error.code === 'local-failed');
  assert.equal(existsSync(path.join(root, 'half-baked')), false);
});

test('根目录不可写：就地报本地错误，不产生目录', async () => {
  const base = tmp('pc-base-'); const file = path.join(base, 'a-file'); writeFileSync(file, 'x');
  await assert.rejects(createProject({ name: 'nope', root: path.join(file, 'sub'), gh: fakeGh(tmp('pc-r-')) }), error => error.kind === 'local');
});

test('远端失败：保留本地仓库，返回结构化错误与可重试标记', async () => {
  const root = tmp('pc-root-');
  const gh = fakeGh(tmp('pc-r-'), { fail: { message: 'To get started with GitHub CLI, please run:  gh auth login' } });
  await assert.rejects(createProject({ name: 'keep-local', root, gh }), error => {
    assert.ok(error instanceof ProjectCreateError);
    assert.equal(error.kind, 'remote'); assert.equal(error.code, 'gh-not-logged-in'); assert.equal(error.retryable, true);
    assert.equal(error.project.path, path.join(root, 'keep-local'));
    return true;
  });
  const dir = path.join(root, 'keep-local');
  assert.match(git(dir, 'log', '--format=%s'), /初始/);
  assert.equal(git(dir, 'remote').trim(), '');
});

test('远端同名已存在：分类为 remote-exists', async () => {
  const root = tmp('pc-root-');
  const gh = fakeGh(tmp('pc-r-'), { fail: { message: 'GraphQL: Name already exists on this account (createRepository)' } });
  await assert.rejects(createProject({ name: 'dup-remote', root, gh }), error => error.kind === 'remote' && error.code === 'remote-exists');
  assert.equal(existsSync(path.join(root, 'dup-remote', '.git')), true);
});

test('gh 未安装：分类为 gh-missing，本地保留', async () => {
  const root = tmp('pc-root-');
  const gh = async () => { const error = new Error('spawn gh ENOENT'); error.code = 'ENOENT'; throw error; };
  await assert.rejects(createProject({ name: 'no-gh', root, gh }), error => error.kind === 'remote' && error.code === 'gh-missing');
  assert.equal(existsSync(path.join(root, 'no-gh', '.git')), true);
});

test('重试关联：本地已有仓库且无 origin 时补建远端并推送；不重复建目录', async () => {
  const root = tmp('pc-root-'); const base = tmp('pc-remote-');
  await assert.rejects(createProject({ name: 'retry-me', root, gh: fakeGh(base, { fail: { message: 'network unreachable' } }) }), error => error.kind === 'remote' && error.code === 'remote-failed');
  const dir = path.join(root, 'retry-me');
  const head = git(dir, 'rev-parse', 'HEAD');
  const result = await retryProjectRemote({ name: 'retry-me', root, gh: fakeGh(base) });
  assert.equal(result.path, dir);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
  assert.equal(git(path.join(base, 'retry-me.git'), 'rev-parse', 'main'), head);
});

test('重试关联幂等：origin 已存在时不再建仓，但仍核验可见性后再补推送', async () => {
  const root = tmp('pc-root-'); const base = tmp('pc-remote-');
  await createProject({ name: 'already-linked', root, gh: fakeGh(base) });
  const gh = fakeGh(base);
  const result = await retryProjectRemote({ name: 'already-linked', root, gh });
  assert.equal(result.visibility, 'PRIVATE');
  assert.equal(gh.calls.filter(c => c.args[1] === 'create').length, 0);
  assert.equal(gh.calls.filter(c => c.args[1] === 'view').length, 1);
});

test('重试关联：目录不存在或不是本流程创建的仓库时拒绝', async () => {
  const root = tmp('pc-root-');
  await assert.rejects(retryProjectRemote({ name: 'ghost', root, gh: fakeGh(tmp('pc-r-')) }), error => error.kind === 'local' && error.code === 'not-found' && error.status === 404);
  mkdirSync(path.join(root, 'plain'));
  await assert.rejects(retryProjectRemote({ name: 'plain', root, gh: fakeGh(tmp('pc-r-')) }), error => error.kind === 'local' && error.code === 'not-a-repo');
  await assert.rejects(retryProjectRemote({ name: '../Bad', root, gh: fakeGh(tmp('pc-r-')) }), error => error.kind === 'validation');
});

test('并发同名：只有一个成功，其余拒绝，目录只创建一次', async () => {
  const root = tmp('pc-root-'); const base = tmp('pc-remote-');
  const gh = fakeGh(base);
  const results = await Promise.allSettled([1, 2, 3].map(() => createProject({ name: 'racing', root, gh })));
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  const failed = results.filter(item => item.status === 'rejected');
  assert.equal(failed.length, 2);
  for (const item of failed) assert.ok(['exists', 'busy'].includes(item.reason.code), item.reason.code);
  assert.equal(gh.calls.filter(c => c.args[1] === 'create').length, 1);
  assert.equal(gh.calls.filter(c => c.args[1] === 'view').length, 1);
});

test('localOnly 严格布尔：仅本地模式不碰 gh、无 origin，返回 remote null', async () => {
  const root = tmp('pc-root-');
  const gh = fakeGh(tmp('pc-remote-'));
  const result = await createProject({ name: '我的本地项目', root, gh, localOnly: true, agentsMd: true });
  assert.equal(result.name, '我的本地项目');
  assert.equal(result.path, path.join(root, '我的本地项目'));
  assert.equal(result.remote, null);
  assert.equal(gh.calls.length, 0, '仅本地模式绝不调用 gh');
  const dir = path.join(root, '我的本地项目');
  assert.equal(existsSync(path.join(dir, '.git')), true);
  assert.match(git(dir, 'log', '--format=%s'), /初始/);
  assert.equal(existsSync(path.join(dir, 'AGENTS.md')), true);
  const guidance = readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
  assert.match(guidance, /本地分支/);
  assert.doesNotMatch(guidance, /通过 PR 合并|pr-review-register/);
  assert.equal(git(dir, 'remote').trim(), '', '仅本地模式不配置 origin');

  // 严格布尔：非 true 的值不启用仅本地模式，中文名称仍按远端校验拒绝
  const strict = fakeGh(tmp('pc-remote-'));
  await assert.rejects(createProject({ name: '本地测试', root, gh: strict, localOnly: 'true' }), error => error.kind === 'validation');
  assert.equal(strict.calls.length, 0, '校验拒绝发生在调用 gh 之前');
});

test('初始提交不依赖本机 git 身份配置', async () => {
  const root = tmp('pc-root-');
  const result = await createProject({ name: 'no-identity', root, gh: fakeGh(tmp('pc-r-')) });
  assert.ok(git(result.path, 'log', '-1', '--format=%an').length > 0);
});

// ---- API ----
async function api(base, method, url, body, headers = {}) {
  const response = await fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', 'x-console-request': '1', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const dataDir = () => { const dir = tmp('pc-data-'); writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ rules: [], agents: {}, sources: {} })); return dir; };
async function withServer(extra, fn) {
  const hub = await fakeHub((req, res) => json(res, {}));
  const data = dataDir(); const projectsRoot = tmp('pc-proj-'); const remotes = tmp('pc-remote-');
  const calls = [];
  writeFileSync(path.join(data, 'config.json'), JSON.stringify({ url: hub.url, owner: 'k', projectsRoot, other: 'keep' }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1', root: data, rulesFile: path.join(data, 'rules.json'), projectRoots: [projectsRoot], projectsRoot, projectCreateGh: fakeGh(remotes, { calls, ...extra }) }, false);
  const url = await listen(server);
  try { return await fn({ base: url, projectsRoot, remotes, calls, data }); }
  finally { await close(server); await close(hub.server); }
}

test('POST /api/projects：创建成功后立即出现在 GET /api/projects（绕过发现缓存）', async () => {
  await withServer({}, async ({ base, projectsRoot }) => {
    const before = await api(base, 'GET', '/api/projects');
    assert.equal(before.body.projects.some(item => item.name === 'fresh-one'), false);
    assert.equal(before.body.projectsRoot, projectsRoot, '前端用它拼路径预览');
    const created = await api(base, 'POST', '/api/projects', { name: 'fresh-one' });
    assert.equal(created.status, 201);
    assert.equal(created.body.project.name, 'fresh-one');
    assert.equal(created.body.project.path, path.join(projectsRoot, 'fresh-one'));
    assert.equal(created.body.remote.url, 'https://github.com/tester/fresh-one');
    assert.equal(created.body.remote.visibility, 'PRIVATE');
    const after = await api(base, 'GET', '/api/projects');
    assert.ok(after.body.projects.some(item => item.path === path.join(projectsRoot, 'fresh-one')));
  });
});

test('管理后台关闭远端创建后，项目只使用本地 Git，设置原子持久化', async () => {
  await withServer({}, async ({ base, data, calls, projectsRoot }) => {
    const url = '/api/admin/project-creation';
    assert.deepEqual((await api(base, 'GET', url)).body, { localOnly: false });
    assert.equal((await api(base, 'PUT', url, { localOnly: 'true' })).status, 400);
    assert.equal((await api(base, 'PUT', url, { localOnly: true }, { origin: 'https://evil.example' })).status, 403);
    assert.deepEqual((await api(base, 'PUT', url, { localOnly: true })).body, { localOnly: true });
    assert.equal(loadConsoleConfig(data).projectLocalOnly, true);
    assert.equal(JSON.parse(readFileSync(path.join(data, 'config.json'))).other, 'keep');
    assert.equal((await api(base, 'GET', '/api/projects')).body.localOnly, true);
    assert.equal((await api(base, 'POST', '/api/projects', { name: 'stale-remote-form', localOnly: false })).status, 409);
    assert.equal((await api(base, 'POST', '/api/projects', { name: 'legacy-form', remoteName: 'legacy-form', visibility: 'private' })).status, 409);
    assert.equal(existsSync(path.join(projectsRoot, 'legacy-form')), false);
    const created = await api(base, 'POST', '/api/projects', { name: '本地运行', localOnly: true });
    assert.equal(created.status, 201);
    assert.equal(created.body.remote, null);
    assert.equal(git(created.body.project.path, 'remote'), '');
    assert.equal((await api(base, 'POST', '/api/projects', { name: 'mode-neutral' })).status, 201);
    assert.equal(calls.length, 0);
    assert.equal((await api(base, 'POST', '/api/projects', { name: '本地运行', retryRemote: true })).status, 409);
    assert.equal((await api(base, 'PUT', url, { localOnly: false })).status, 200);
    assert.equal((await api(base, 'POST', '/api/projects', { name: 'local-form-stale', localOnly: true })).status, 409);
    assert.equal(calls.length, 0);
    assert.equal((await api(base, 'POST', '/api/projects', { name: 'remote-mode-restored' })).status, 201);
  });
});

test('POST /api/projects：透传 remoteName 与 visibility，缺省仍为私有', async () => {
  await withServer({ visibility: 'PUBLIC', createVisibility: 'public' }, async ({ base, projectsRoot }) => {
    const missingRemote = await api(base, 'POST', '/api/projects', { name: '我的工具', visibility: 'public' });
    assert.equal(missingRemote.status, 400);
    const created = await api(base, 'POST', '/api/projects', { name: '我的工具', remoteName: 'my-cn-tool', visibility: 'public' });
    assert.equal(created.status, 201);
    assert.equal(created.body.project.name, '我的工具');
    assert.equal(created.body.project.path, path.join(projectsRoot, '我的工具'));
    assert.equal(created.body.remote.url, 'https://github.com/tester/my-cn-tool');
    assert.equal(created.body.remote.visibility, 'PUBLIC');
  });
});

test('POST /api/projects：写安全校验（缺请求标记/非 JSON/跨站 Origin）与参数校验', async () => {
  await withServer({}, async ({ base, projectsRoot }) => {
    assert.equal((await api(base, 'POST', '/api/projects', { name: 'x-ok' }, { 'x-console-request': '0' })).status, 403);
    assert.equal((await api(base, 'POST', '/api/projects', { name: 'x-ok' }, { origin: 'https://evil.example' })).status, 403);
    const textPlain = await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'text/plain', 'x-console-request': '1' }, body: '{"name":"x-ok"}' });
    assert.equal(textPlain.status, 415);
    for (const body of [{}, { name: 'Bad_Name' }, { name: '../out' }, { name: ['a'] }, { name: 'ok-name', root: '/etc' }]) {
      const { status } = await api(base, 'POST', '/api/projects', body);
      // root 之类多余字段被忽略：服务端只信配置里的根目录，不接受请求指定
      if (body.root) assert.equal(status, 201); else assert.equal(status, 400, JSON.stringify(body));
    }
    assert.equal(existsSync('/etc/ok-name'), false);
    assert.equal(existsSync(path.join(projectsRoot, 'ok-name')), true);
    assert.equal(existsSync(path.join(projectsRoot, 'out')), false);
  });
});

test('POST /api/projects：同名 409；远端失败 502 带结构化字段并保留本地，重试成功', async () => {
  let failing = true;
  const remotes = tmp('pc-remote-');
  const hub = await fakeHub((req, res) => json(res, {}));
  const projectsRoot = tmp('pc-proj-'); const data = dataDir();
  const okGh = fakeGh(remotes);
  const gh = async (args, options) => { if (failing) { const error = new Error('gh auth login required'); error.stderr = 'gh auth login required'; throw error; } return okGh(args, options); };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1', root: data, rulesFile: path.join(data, 'rules.json'), projectRoots: [projectsRoot], projectsRoot, projectCreateGh: gh }, false);
  const url = await listen(server);
  try {
    const failed = await api(url, 'POST', '/api/projects', { name: 'later-remote' });
    assert.equal(failed.status, 502);
    assert.equal(failed.body.kind, 'remote'); assert.equal(failed.body.code, 'gh-not-logged-in'); assert.equal(failed.body.retryable, true);
    assert.equal(failed.body.project.name, 'later-remote');
    assert.ok(failed.body.error.includes('本地'));
    assert.equal((await api(url, 'POST', '/api/projects', { name: 'later-remote' })).status, 409);
    failing = false;
    const retried = await api(url, 'POST', '/api/projects', { name: 'later-remote', retryRemote: true });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.remote.url, 'https://github.com/tester/later-remote');
    assert.ok(readRegisteredProjects({ root: data }).some(item => item.name === 'later-remote'), '远端重试后保留已登记项目');
  } finally { await close(server); await close(hub.server); }
});

test('配置：projectsRoot 默认值、config.json 覆盖，并自动纳入项目发现根', () => {
  const home = tmp('pc-home-');
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'k' }));
  const base = loadConsoleConfig(home);
  assert.equal(base.projectsRoot, DEFAULT_PROJECTS_ROOT);
  assert.ok(base.projectRoots.includes(DEFAULT_PROJECTS_ROOT));
  const custom = tmp('pc-custom-');
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'k', projectsRoot: custom }));
  const overridden = loadConsoleConfig(home);
  assert.equal(overridden.projectsRoot, custom);
  assert.ok(overridden.projectRoots.includes(custom));
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'k', projectsRoot: 'relative/path' }));
  assert.equal(loadConsoleConfig(home).projectsRoot, DEFAULT_PROJECTS_ROOT, '相对路径非法，回退默认');
});

// ---- AGENTS.md 初始化（可选）----
test('POST /api/projects：agentsMd / directDeploy 透传到初始提交；缺省与现状一致', async () => {
  await withServer({}, async ({ base, projectsRoot }) => {
    const plain = await api(base, 'POST', '/api/projects', { name: 'api-plain' });
    assert.equal(plain.status, 201);
    assert.equal(existsSync(path.join(projectsRoot, 'api-plain', 'AGENTS.md')), false);

    const rules = await api(base, 'POST', '/api/projects', { name: 'api-rules', agentsMd: true });
    assert.equal(rules.status, 201);
    const rulesText = readFileSync(path.join(projectsRoot, 'api-rules', 'AGENTS.md'), 'utf8');
    assert.match(rulesText, /部署须主人批准/);

    const deploy = await api(base, 'POST', '/api/projects', { name: 'api-deploy', agentsMd: true, directDeploy: true });
    assert.equal(deploy.status, 201);
    assert.match(readFileSync(path.join(projectsRoot, 'api-deploy', 'AGENTS.md'), 'utf8'), /主人已同意直接部署/);

    // 只勾「直接部署」而没勾 agentsMd：子选项依赖父选项，不生成文件。
    const orphan = await api(base, 'POST', '/api/projects', { name: 'api-orphan', directDeploy: true });
    assert.equal(orphan.status, 201);
    assert.equal(existsSync(path.join(projectsRoot, 'api-orphan', 'AGENTS.md')), false);
  });
});

test('GET /api/update-check：控制台 kind，落后时提示，网络失败如实返回 error 而非 5xx', async () => {
  const hub = await fakeHub((req, res) => json(res, {}));
  const data = dataDir();
  const mk = updateFetch => createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1', root: data, rulesFile: path.join(data, 'rules.json'), updateFetch }, false);
  const rel = tag => ({ tag_name: tag, html_url: `https://github.com/halfmoon82/multiagent-autoloop/releases/tag/${tag}`, body: 'n', draft: false, prerelease: false, assets: [] });
  const ahead = mk(async () => ({ ok: true, json: async () => [rel('v999.0.0'), rel('app-v999.0.0')] }));
  const down = mk(async () => { throw new Error('offline'); });
  const aheadUrl = await listen(ahead); const downUrl = await listen(down);
  try {
    const update = await api(aheadUrl, 'GET', '/api/update-check');
    assert.equal(update.status, 200);
    assert.equal(update.body.status, 'update-available');
    assert.equal(update.body.kind, 'console');
    assert.equal(update.body.latest, '999.0.0');
    assert.match(update.body.current, /^\d+\.\d+\.\d+$/);
    const failed = await api(downUrl, 'GET', '/api/update-check');
    assert.equal(failed.status, 200);
    assert.deepEqual([failed.body.status, failed.body.error], ['error', 'network']);
  } finally { await close(ahead); await close(down); await close(hub.server); }
});

test('事件类型撞名：纯中文/大小写名与已有项目路由撞型时在建目录前拒绝，不会落到他人规则', async () => {
  const root = tmp('pc-root-'); const base = tmp('pc-remote-');
  await createProject({ name: '我的工具', remoteName: 'my-tool', root, gh: fakeGh(base) });
  const existing = [path.join(root, '我的工具')];
  await assert.rejects(createProject({ name: '客户系统', remoteName: 'client-sys', root, gh: fakeGh(base), existingProjects: existing }), error => error.kind === 'validation' && error.code === 'route-conflict' && error.status === 409);
  await assert.rejects(createProject({ name: 'Project', remoteName: 'p2', root, gh: fakeGh(base), existingProjects: [path.join(tmp('pc-o-'), 'project')] }), error => error.code === 'route-conflict');
  assert.deepEqual(readdirSync(root).sort(), ['我的工具']);
  const ok = await createProject({ name: 'other-tool', root, gh: fakeGh(base), existingProjects: existing });
  assert.equal(ok.name, 'other-tool');
});

test('POST /api/projects：第二个路由撞型的中文项目返回 409，目录未创建', async () => {
  await withServer({}, async ({ base, projectsRoot }) => {
    assert.equal((await api(base, 'POST', '/api/projects', { name: '我的工具', remoteName: 'my-tool' })).status, 201);
    const second = await api(base, 'POST', '/api/projects', { name: '客户系统', remoteName: 'client-sys' });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'route-conflict');
    assert.equal(existsSync(path.join(projectsRoot, '客户系统')), false);
  });
});
