// configuring-runtime 随技能分发脚本的行为回归：进程中断恢复、双源空闲门禁、无 timeout 的有界 Claude 探查。
// 全部在临时目录/回环假服务里跑，不碰真实运行目录、登录或服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultModelOf } from '../src/platform-models.mjs';
import { probeAcpMetadata } from '../src/acp-probe.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(REPO, 'docs/install/skills/configuring-runtime');
const SET = path.join(DIR, 'set-base-model.mjs');
const IDLE = path.join(DIR, 'check-idle.mjs');
const PROBE = path.join(DIR, 'probe-claude.mjs');
const SECRET = 'fixture-owner-private-value';
const tmp = name => fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));

function fixture(name, { checkFails = false } = {}) {
  const root = tmp(name);
  const rules = { agents: { workbuddy: { use: 'console-acp', access: 'edit', command: ['/fixture/codebuddy', '--acp', '--model=old-a', '-m', 'old-b', '--permission-mode', 'default'], model: 'old-field' }, other: { use: 'codex', model: 'untouched' } }, rules: [{ name: 'keep', to: 'other', prompt: 'keep' }] };
  const config = { owner: SECRET, selectedPlatforms: [{ id: 'codebuddy', model: 'old-a', extra: 'keep' }, { id: 'claude', model: 'keep-claude' }], projectRoots: ['/fixture/project'] };
  fs.writeFileSync(path.join(root, 'rules.json'), JSON.stringify(rules), { mode: 0o640 }); fs.chmodSync(path.join(root, 'rules.json'), 0o640);
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config), { mode: 0o600 });
  fs.mkdirSync(path.join(root, 'app/bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'app/bin/agent-autoloop.ts'), `#!${process.execPath}\nprocess.exit(${checkFails ? 2 : 0});\n`, { mode: 0o700 });
  return { root, rules, config };
}
const json = (f, name) => JSON.parse(fs.readFileSync(path.join(f.root, name), 'utf8'));
const bytes = f => ['rules.json', 'config.json'].map(n => fs.readFileSync(path.join(f.root, n), 'utf8'));
const models = f => ({ rules: defaultModelOf(json(f, 'rules.json').agents.workbuddy), selected: json(f, 'config.json').selectedPlatforms[0].model });
function run(f, args = [], env = {}, model = 'allowed-exact-id') {
  return spawnSync(process.execPath, [SET, '--root', f.root, '--agent', 'workbuddy', '--model', model, ...args], { cwd: REPO, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 });
}
// 在指定 rename 之后（或之前）让进程直接退出，模拟被 kill；不执行 catch/finally。
function exitAt(f, which, when) {
  const preload = path.join(f.root, 'inject.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module'; const o=fs.renameSync; fs.renameSync=(a,b)=>{ const hit=b===process.env.FIXTURE_TARGET; if(hit&&${when === 'before'}) process.exit(77); const r=o(a,b); if(hit&&${when === 'after'}) process.exit(77); return r;}; syncBuiltinESMExports();`);
  return { NODE_OPTIONS: `--import=${preload}`, FIXTURE_TARGET: path.join(f.root, which) };
}
// 被 kill 的进程留下的状态锁要过期才会被回收；测试里把锁的 mtime 拨到过期之前，避免真等 60 秒。
const ageLock = f => { const lock = path.join(f.root, '.console-state.lock'); if (fs.existsSync(lock)) { const old = new Date(Date.now() - 120000); fs.utimesSync(lock, old, old); } };

test('预览不写任何文件；默认就是预览', () => {
  const f = fixture('preview'); const before = bytes(f); const names = fs.readdirSync(f.root).sort();
  const r = run(f); assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).dryRun, true);
  assert.deepEqual(bytes(f), before); assert.deepEqual(fs.readdirSync(f.root).sort(), names);
});

test('apply：命令 --model 压过 agent.model，保留其他字段/权限，两处一致', () => {
  const f = fixture('apply'); const r = run(f, ['--apply']); assert.equal(r.status, 0, r.stderr);
  const rules = json(f, 'rules.json');
  assert.equal(defaultModelOf(rules.agents.workbuddy), 'allowed-exact-id');
  assert.equal(rules.agents.workbuddy.model, undefined);
  assert.equal(rules.agents.workbuddy.access, 'edit'); assert.ok(rules.agents.workbuddy.command.includes('default'));
  assert.deepEqual(rules.agents.other, f.rules.agents.other); assert.deepEqual(rules.rules, f.rules.rules);
  assert.deepEqual(json(f, 'config.json'), { ...f.config, selectedPlatforms: [{ ...f.config.selectedPlatforms[0], model: 'allowed-exact-id' }, f.config.selectedPlatforms[1]] });
  assert.equal(fs.statSync(path.join(f.root, 'rules.json')).mode & 0o777, 0o640);
  assert.equal(fs.statSync(path.join(f.root, 'config.json')).mode & 0o777, 0o600);
  const left = fs.readdirSync(f.root);
  assert.ok(!left.includes('.base-model-txn.json')); assert.ok(!left.some(x => x.includes('.draft-')));
  assert.equal(left.filter(x => x.includes('.bak-')).length, 2);
});

test('进程在 rules 已写入、config 未写入时被杀：再次 --apply 前滚到同一模型', () => {
  const f = fixture('interrupt-forward');
  assert.equal(run(f, ['--apply'], exitAt(f, 'rules.json', 'after')).status, 77);
  const mixed = models(f); assert.notEqual(mixed.rules, mixed.selected, '前提：中断确实造成混合状态');
  assert.ok(fs.existsSync(path.join(f.root, '.base-model-txn.json')));
  ageLock(f); const before = bytes(f);
  const preview = run(f); assert.equal(preview.status, 0, preview.stderr); assert.equal(JSON.parse(preview.stdout).pendingTransaction, true);
  assert.deepEqual(bytes(f), before);
  const again = run(f, ['--apply']); assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).recovery.recovered, 'rolled-forward');
  assert.deepEqual(models(f), { rules: 'allowed-exact-id', selected: 'allowed-exact-id' });
  const left = fs.readdirSync(f.root);
  assert.ok(!left.includes('.base-model-txn.json')); assert.ok(!left.some(x => x.includes('.draft-')));
});

test('中断后、前滚前有人改了 config.json：拒绝覆盖，不改任何文件，日志保留', () => {
  const f = fixture('interrupt-conflict');
  assert.equal(run(f, ['--apply'], exitAt(f, 'rules.json', 'after')).status, 77);
  fs.writeFileSync(path.join(f.root, 'config.json'), JSON.stringify({ ...json(f, 'config.json'), laterChange: 'keep-me' }));
  ageLock(f); const before = bytes(f);
  const r = run(f, ['--apply']); assert.equal(r.status, 1);
  assert.match(r.stderr, /config\.json changed since it started/);
  assert.deepEqual(bytes(f), before);
  assert.ok(fs.existsSync(path.join(f.root, '.base-model-txn.json')));
  assert.ok(!(r.stdout + r.stderr).includes(SECRET));
});

test('中断发生在第一次 rename 之前：旧状态完整，再次 --apply 丢弃未提交事务并正常完成', () => {
  const f = fixture('interrupt-before');
  assert.equal(run(f, ['--apply'], exitAt(f, 'rules.json', 'before')).status, 77);
  assert.deepEqual(models(f), { rules: 'old-a', selected: 'old-a' });
  ageLock(f);
  const r = run(f, ['--apply'], {}, 'second-exact-id'); assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).recovery.recovered, 'discarded-uncommitted');
  assert.deepEqual(models(f), { rules: 'second-exact-id', selected: 'second-exact-id' });
});

test('中断发生在第二次 rename 之后（两处已写）：再次 --apply 只清理事务', () => {
  const f = fixture('interrupt-complete');
  assert.equal(run(f, ['--apply'], exitAt(f, 'config.json', 'after')).status, 77);
  assert.deepEqual(models(f), { rules: 'allowed-exact-id', selected: 'allowed-exact-id' });
  ageLock(f);
  const r = run(f, ['--apply']); assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).recovery.recovered, 'already-complete');
  assert.ok(!fs.existsSync(path.join(f.root, '.base-model-txn.json')));
});

test('上游 check 失败、第二次 rename 抛错：活文件还原且不留事务/草稿', () => {
  const bad = fixture('check-fail', { checkFails: true }); const b1 = bytes(bad);
  assert.equal(run(bad, ['--apply']).status, 1); assert.deepEqual(bytes(bad), b1);
  const f = fixture('rename-throws'); const b2 = bytes(f);
  const preload = path.join(f.root, 'throw.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module'; const o=fs.renameSync; fs.renameSync=(a,b)=>{ if(b===process.env.FIXTURE_TARGET) throw new Error('injected'); return o(a,b);}; syncBuiltinESMExports();`);
  const r = run(f, ['--apply'], { NODE_OPTIONS: `--import=${preload}`, FIXTURE_TARGET: path.join(f.root, 'config.json') });
  assert.equal(r.status, 1); assert.deepEqual(bytes(f), b2);
  for (const dir of [bad, f]) { const left = fs.readdirSync(dir.root); assert.ok(!left.includes('.base-model-txn.json')); assert.ok(!left.some(x => x.includes('.draft-'))); }
});

test('未知 agent / 未选平台 / 坏 JSON 都失败且不改文件；解析错误不回显配置内容', () => {
  const f = fixture('failures'); const before = bytes(f);
  assert.equal(run(f, ['--agent', 'missing', '--apply']).status, 1);
  assert.equal(run(f, ['--platform', 'not-selected', '--apply']).status, 1);
  assert.deepEqual(bytes(f), before);
  for (const content of [`${SECRET}\n`, `{"owner":"${SECRET}" "x":1}`]) {
    fs.writeFileSync(path.join(f.root, 'config.json'), content); const raw = bytes(f);
    const r = run(f, ['--apply']); assert.equal(r.status, 1);
    assert.ok(!(r.stdout + r.stderr).includes(SECRET), r.stderr); assert.match(r.stderr, /config\.json is not valid JSON/);
    assert.deepEqual(bytes(f), raw);
  }
});

// —— 双源空闲门禁 ——
const RUNS_IDLE = { runs: [{ id: 1, state: 'done' }] };
async function withConsole({ state, sessions, stateStatus = 200, sessionsStatus = 200 }, fn) {
  const server = http.createServer((req, res) => {
    const [body, status] = req.url === '/api/state' ? [state, stateStatus] : req.url === '/api/scheduling-sessions' ? [sessions, sessionsStatus] : [null, 404];
    res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise(resolve => server.close(resolve)); }
}
const idleCheck = url => new Promise(resolve => {
  const child = spawn(process.execPath, [IDLE, '--console-url', url, '--timeout-ms', '1500'], { cwd: REPO });
  let out = ''; child.stdout.on('data', d => { out += d; }); child.on('close', code => resolve({ code, report: out ? JSON.parse(out) : null }));
});

test('空闲门禁：Hub 空闲但本机会话 running → 不空闲（退出 3）', () => withConsole({ state: RUNS_IDLE, sessions: [{ id: 's1', status: 'running', pendingPermissions: [], queuedCount: 0 }] }, async url => {
  const { code, report } = await idleCheck(url);
  assert.equal(code, 3); assert.equal(report.idle, false);
  assert.equal(report.hub.verdict, 'idle'); assert.equal(report['console-sessions'].verdict, 'busy');
}));
test('空闲门禁：Hub 有 claimed run、会话全空闲 → 不空闲（退出 3）', () => withConsole({ state: { runs: [{ id: 2, state: 'claimed' }] }, sessions: [] }, async url => {
  const { code, report } = await idleCheck(url); assert.equal(code, 3); assert.equal(report.hub.verdict, 'busy');
}));
test('空闲门禁：两源都明确空闲才退出 0', () => withConsole({ state: RUNS_IDLE, sessions: [{ id: 's', status: 'idle', pendingPermissions: [], queuedCount: 0 }, { id: 't', status: 'closed' }] }, async url => {
  const { code, report } = await idleCheck(url); assert.equal(code, 0); assert.equal(report.idle, true);
}));
test('空闲门禁：会话排队消息也算在途', () => withConsole({ state: RUNS_IDLE, sessions: [{ id: 's', status: 'idle', queuedCount: 1 }] }, async url => {
  assert.equal((await idleCheck(url)).code, 3);
}));
test('空闲门禁：读不到/非 JSON/未知状态一律 fail-closed（退出 4，等待）', async () => {
  await withConsole({ state: RUNS_IDLE, sessions: 'not json' }, async url => assert.equal((await idleCheck(url)).code, 4));
  await withConsole({ state: RUNS_IDLE, sessions: {} }, async url => assert.equal((await idleCheck(url)).code, 4));
  await withConsole({ state: RUNS_IDLE, sessions: [{ id: 's', status: 'brand-new-status' }] }, async url => assert.equal((await idleCheck(url)).code, 4));
  await withConsole({ state: { nothing: true }, sessions: [] }, async url => assert.equal((await idleCheck(url)).code, 4));
  await withConsole({ state: RUNS_IDLE, sessions: [], stateStatus: 500 }, async url => assert.equal((await idleCheck(url)).code, 4));
});
test('空闲门禁：Hub run 状态 unknown（丢心跳的正常状态）或未识别字符串 → 不空闲（退出 4，等待）', async () => {
  const idleSessions = [{ id: 's', status: 'idle', pendingPermissions: [], queuedCount: 0 }];
  for (const state of ['unknown', 'brand-new-state', '', 'DONE', 'running']) {
    await withConsole({ state: { runs: [{ id: 1, state }] }, sessions: idleSessions }, async url => {
      const { code, report } = await idleCheck(url);
      assert.equal(code, 4, `state=${JSON.stringify(state)}`); assert.equal(report.idle, false); assert.equal(report.hub.verdict, 'unknown');
    });
  }
  // 一个终态 run 不能掩盖另一个 unknown run
  await withConsole({ state: { runs: [{ id: 1, state: 'done' }, { id: 2, state: 'unknown' }] }, sessions: idleSessions }, async url => assert.equal((await idleCheck(url)).code, 4));
  // queued/claimed 仍是 busy（退出 3），优先于 unknown
  await withConsole({ state: { runs: [{ id: 1, state: 'unknown' }, { id: 2, state: 'queued' }] }, sessions: idleSessions }, async url => assert.equal((await idleCheck(url)).code, 3));
});
test('空闲门禁：Hub 全部为上游明确终态才算空闲（退出 0）', async () => {
  const idleSessions = [{ id: 's', status: 'idle', pendingPermissions: [], queuedCount: 0 }];
  const runs = ['done', 'completed', 'succeeded', 'nothing', 'failed', 'error', 'cancelled', 'canceled', 'refusal', 'refused'].map((state, id) => ({ id, state }));
  await withConsole({ state: { runs }, sessions: idleSessions }, async url => assert.equal((await idleCheck(url)).code, 0));
  await withConsole({ state: { runs: [] }, sessions: idleSessions }, async url => assert.equal((await idleCheck(url)).code, 0));
});
test('空闲门禁：控制台不可达 → 退出 4；非本机 URL 被拒绝', async () => {
  assert.equal((await idleCheck('http://127.0.0.1:1')).code, 4);
  assert.equal(spawnSync(process.execPath, [IDLE, '--console-url', 'http://example.com'], { cwd: REPO, encoding: 'utf8' }).status, 2);
});

// —— 无 timeout 的有界 Claude 探查 ——
test('probe-claude：PATH 里没有 timeout/pgrep 也能在有界时间内返回「未知」并退出', () => {
  const bin = tmp('empty-path'); const fakeClaude = path.join(bin, 'claude'); fs.writeFileSync(fakeClaude, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const started = Date.now();
  const r = spawnSync(process.execPath, [PROBE, fakeClaude, '--timeout-ms', '1500'], { cwd: REPO, env: { ...process.env, PATH: bin }, encoding: 'utf8', timeout: 15000 });
  assert.ok(Date.now() - started < 10000);
  assert.equal(r.status, 1, r.stderr); assert.deepEqual(JSON.parse(r.stdout), { sdkModels: null });
  assert.equal(spawnSync(process.execPath, [PROBE, 'relative/claude'], { cwd: REPO, encoding: 'utf8' }).status, 2);
});
test('有界探查包装：超时后进程组（含忽略 SIGTERM 的后代）被清理', async () => {
  const dir = tmp('group-cleanup'); const pidFile = path.join(dir, 'grandchild.pid');
  const stubborn = path.join(dir, 'stubborn.mjs');
  fs.writeFileSync(stubborn, `import { spawn } from 'node:child_process'; import fs from 'node:fs';
const g = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid)); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);`);
  const result = await probeAcpMetadata([process.execPath, stubborn], { timeoutMs: 800, format: 'claude-sdk' });
  assert.equal(result.sessionAdapter, 'unknown');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, '后代进程仍存活');
});
test('有界探查包装：能解析 claude-sdk 格式输出', async () => {
  const dir = tmp('sdk-format'); const emit = path.join(dir, 'emit.mjs');
  fs.writeFileSync(emit, `console.log(JSON.stringify({ sdkModels: [{ value: 'sonnet', resolvedModel: 'fixture-exact' }] })); setInterval(()=>{},1000);`);
  const result = await probeAcpMetadata([process.execPath, emit], { timeoutMs: 2000, format: 'claude-sdk' });
  assert.deepEqual(result.session.sdkModels, [{ value: 'sonnet', resolvedModel: 'fixture-exact' }]);
});
