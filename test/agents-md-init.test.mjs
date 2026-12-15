import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProject } from '../src/project-create.mjs';
import { renderAgentsMd } from '../src/agents-md-template.mjs';

const tmp = prefix => realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
function fakeGh(base) {
  return async (args) => {
    if (args[0] === 'repo' && args[1] === 'view') return '{"visibility":"PRIVATE"}\n';
    const name = args[2];
    const bare = path.join(base, `${name}.git`);
    execFileSync('git', ['init', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: args[args.indexOf('--source') + 1] });
    return `https://github.com/tester/${name}\n`;
  };
}
const SECTIONS = ['项目目标与边界', '技术栈与命令', '目录与模块边界', 'AI 工作协议', '测试规则', '日志与可观测', 'Git 与 worktree 流程', '发布与回滚', '安全禁区'];

test('模板：覆盖 architecture-agents-md-contract 要求的全部章节，无占位符残留', () => {
  for (const directDeploy of [false, true]) {
    const text = renderAgentsMd({ name: 'my-tool', directDeploy });
    assert.ok(text.startsWith('# my-tool — AGENTS.md'));
    for (const title of SECTIONS) assert.ok(text.includes(title), `缺章节：${title}`);
    assert.doesNotMatch(text, /\{\{|\}\}/);
  }
});

test('模板：部署条款随选项切换，默认须主人批准', () => {
  const approval = renderAgentsMd({ name: 'a' });
  assert.match(approval, /部署须主人批准/);
  assert.doesNotMatch(approval, /已同意直接部署/);
  const direct = renderAgentsMd({ name: 'a', directDeploy: true });
  assert.match(direct, /主人已同意直接部署/);
  assert.match(direct, /冒烟/);
  assert.match(direct, /回滚/);
  assert.doesNotMatch(direct, /部署须主人批准/);
  assert.throws(() => renderAgentsMd({}), TypeError);
});

test('不勾选：与现状一致，初始提交只有 README.md', async () => {
  const root = tmp('ai-root-'); const base = tmp('ai-remote-');
  await createProject({ name: 'plain-app', root, gh: fakeGh(base) });
  const dir = path.join(root, 'plain-app');
  assert.equal(existsSync(path.join(dir, 'AGENTS.md')), false);
  assert.equal(git(dir, 'ls-tree', '-r', '--name-only', 'HEAD'), 'README.md');
});

test('不勾选时 directDeploy 被忽略（子选项依赖父选项）', async () => {
  const root = tmp('ai-root-'); const base = tmp('ai-remote-');
  await createProject({ name: 'plain-app', root, gh: fakeGh(base), directDeploy: true });
  assert.equal(existsSync(path.join(root, 'plain-app', 'AGENTS.md')), false);
});

test('勾选且不直接部署：AGENTS.md 随初始提交推到远端，部署须批准', async () => {
  const root = tmp('ai-root-'); const base = tmp('ai-remote-');
  await createProject({ name: 'rule-app', root, gh: fakeGh(base), agentsMd: true });
  const dir = path.join(root, 'rule-app');
  assert.deepEqual(git(dir, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n'), ['AGENTS.md', 'README.md']);
  const text = readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
  assert.match(text, /# rule-app — AGENTS.md/);
  assert.match(text, /部署须主人批准/);
  assert.equal(git(path.join(base, 'rule-app.git'), 'show', 'main:AGENTS.md'), text.trimEnd());
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('勾选且直接部署：AGENTS.md 写入直接部署条款', async () => {
  const root = tmp('ai-root-'); const base = tmp('ai-remote-');
  await createProject({ name: 'deploy-app', root, gh: fakeGh(base), agentsMd: true, directDeploy: true });
  const text = readFileSync(path.join(root, 'deploy-app', 'AGENTS.md'), 'utf8');
  assert.match(text, /主人已同意直接部署/);
  assert.doesNotMatch(text, /部署须主人批准/);
});

test('非严格布尔（字符串 "true"）不算勾选', async () => {
  const root = tmp('ai-root-'); const base = tmp('ai-remote-');
  await createProject({ name: 'str-app', root, gh: fakeGh(base), agentsMd: 'true', directDeploy: 'true' });
  assert.equal(existsSync(path.join(root, 'str-app', 'AGENTS.md')), false);
});
