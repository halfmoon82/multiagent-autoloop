import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkHubUpdate, HUB_RELEASES_API } from '../src/hub-update-check.mjs';

function repo() {
  const root = mkdtempSync(path.join(tmpdir(), 'hub-update-'));
  const app = path.join(root, 'app'); mkdirSync(app);
  const git = (...args) => execFileSync('git', args, { cwd: app, stdio: 'ignore' });
  git('init'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test');
  writeFileSync(path.join(app, 'file'), 'a'); git('add', 'file'); git('commit', '-m', 'initial'); git('tag', 'v1.2.0');
  git('remote', 'add', 'origin', 'https://github.com/KKKKhazix/agent-autoloop.git');
  return { root, app, git };
}
const fetchRelease = async (url, opts) => { assert.equal(url, HUB_RELEASES_API); assert.equal(opts.headers.authorization, undefined); return { ok: true, json: async () => [{ tag_name: 'v1.3.0', draft: false, prerelease: false, body: 'changed' }] }; };

test('Hub 检查以已安装上游的精确 tag 比对正式 release，不修改仓库', async () => {
  const f = repo(); try {
    const result = await checkHubUpdate({ root: f.root, fetchImpl: fetchRelease });
    assert.equal(result.status, 'update-available'); assert.equal(result.current, '1.2.0'); assert.equal(result.tag, 'v1.3.0');
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: f.app, encoding: 'utf8' }), '');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('非精确 tag、修改或非官方来源都不得宣称已是最新，允许交给会话核实', async () => {
  const f = repo(); try {
    writeFileSync(path.join(f.app, 'untracked'), 'local');
    assert.equal((await checkHubUpdate({ root: f.root, fetchImpl: fetchRelease })).status, 'unknown');
    rmSync(path.join(f.app, 'untracked'));
    writeFileSync(path.join(f.app, 'file'), 'changed');
    assert.equal((await checkHubUpdate({ root: f.root, fetchImpl: fetchRelease })).status, 'unknown');
    f.git('add', 'file'); f.git('commit', '-m', 'local change');
    const patched = await checkHubUpdate({ root: f.root, fetchImpl: fetchRelease });
    assert.equal(patched.status, 'update-available');
    assert.equal(patched.current, '1.2.0');
    assert.equal(patched.localCommits, 1);
    f.git('remote', 'set-url', 'origin', 'https://example.org/untrusted.git');
    assert.equal((await checkHubUpdate({ root: f.root, fetchImpl: fetchRelease })).status, 'unknown');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('网络失败不报告最新', async () => {
  const f = repo(); try {
    const result = await checkHubUpdate({ root: f.root, fetchImpl: async () => { throw new Error('offline'); } });
    assert.equal(result.status, 'error');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('会话交接要求核对接线、备份、空闲和回退，不包含未经核实的直接更新命令', async () => {
  const { hubHandoffPrompt } = await import('../public/update-check.mjs');
  const prompt = hubHandoffPrompt({ current: '1.2.0', tag: 'v1.3.0' });
  for (const word of ['接线', '备份', '回退', '活跃', '验证', '授权']) assert.ok(prompt.includes(word), word);
  assert.ok(prompt.includes('v1.3.0'));
  assert.doesNotMatch(prompt, /git checkout|agent-autoloop update/);
});
