import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configureScheduling } from '../src/configure-scheduling.mjs';

test('安装调度规则不改变现有执行者，并且重入无重复', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sched-install-'));
  const rulesFile = path.join(root, 'rules.json');
  const raw = { sources: { local: { name: '本机' } }, agents: { codex: { name: 'Codex', worker: 'local', use: 'codex', access: 'edit' } }, rules: [] };
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ source: { name: 'local', key: 'secret' } }));
  writeFileSync(rulesFile, JSON.stringify(raw));
  const options = { root, agent: 'codex', cwd: root, check: async () => {} };
  const first = await configureScheduling(options);
  const result = JSON.parse(readFileSync(rulesFile, 'utf8'));
  assert.equal(first.changed, true);
  assert.deepEqual(result.agents.codex, raw.agents.codex);
  assert.deepEqual(result.rules[0].when, { source: 'local', types: ['scheduling.message'] });
  assert.equal(result.rules[0].resume, true);
  assert.equal(result.rules[0].cwd, root);
  assert.deepEqual(result.rules[0].emits, { source: 'local', types: ['sched.command'] });
  assert.equal(result.rules[1].when.types[0], 'sched.command');
  assert.equal(result.agents['sched-action'].use, 'command');
  assert.equal((await configureScheduling(options)).changed, false);
  assert.equal(JSON.parse(readFileSync(rulesFile, 'utf8')).rules.length, 2);
});

test('上游校验失败不替换原始规则', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sched-install-'));
  const rulesFile = path.join(root, 'rules.json');
  const original = JSON.stringify({ sources: { local: { name: '本机' } }, agents: { codex: { use: 'codex', worker: 'local' } }, rules: [] });
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ source: { name: 'local', key: 'secret' } }));
  writeFileSync(rulesFile, original);
  await assert.rejects(configureScheduling({ root, agent: 'codex', cwd: root, check: async () => { throw new Error('invalid'); } }), /invalid/);
  assert.equal(readFileSync(rulesFile, 'utf8'), original);
});

test('自动沿用所选调度平台的档位，兼容不同宿主', async () => {
  for (const platform of ['codex', 'claude', 'workbuddy']) {
    const root = mkdtempSync(path.join(tmpdir(), 'sched-install-'));
    const id = `${platform}-tier-light`;
    writeFileSync(path.join(root, 'config.json'), JSON.stringify({ source: { name: 'local', key: 'secret' } }));
    writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ enabled: true, roles: { coord: { primary: platform } }, sessions: { coord: { tier: 'light' } } }));
    writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, agents: { [id]: { use: platform, worker: 'local' } }, rules: [] }));
    const result = await configureScheduling({ root, cwd: root, check: async () => {} });
    assert.equal(result.rule.to, id);
  }
});

test('WorkBuddy 受控执行桥接可登记为调度规则', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sched-install-'));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ source: { name: 'local', key: 'secret' } }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, agents: { buddy: { use: 'console-acp', access: 'edit', worker: 'local' } }, rules: [] }));
  const result = await configureScheduling({ root, cwd: root, agent: 'buddy', check: async () => {} });
  assert.equal(result.rule.to, 'buddy');
  assert.equal(result.rule.resume, true);
});

test('已有调度规则时补齐动作接线并保留其余字段', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sched-install-'));
  const existing = { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'codex', cwd: root, prompt: '原有提示词', resume: true };
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ source: { name: 'local', key: 'secret' } }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, agents: { codex: { use: 'codex', worker: 'local' } }, rules: [existing] }));
  await configureScheduling({ root, cwd: root, agent: 'codex', check: async () => {} });
  const rules = JSON.parse(readFileSync(path.join(root, 'rules.json'), 'utf8')).rules;
  assert.equal(rules[0].prompt, existing.prompt);
  assert.deepEqual(rules[0].emits, { source: 'local', types: ['sched.command'] });
  assert.ok(rules.some(rule => rule.when?.types?.includes('sched.command')));
});

test('普通通配接收规则不能冒充受控动作执行器', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sched-install-'));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ source: { name: 'local', key: 'secret' } }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, agents: { codex: { use: 'codex', worker: 'local' } }, rules: [
    { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'codex', cwd: root, prompt: 'x', resume: true },
    { name: '其他', when: { source: 'local', types: ['sched.*'] }, to: 'codex', cwd: root, prompt: 'x' },
  ] }));
  await assert.rejects(configureScheduling({ root, cwd: root, agent: 'codex', check: async () => {} }), /动作.*规则|sched/);
});

test('同名但命令不正确的动作执行器不能被视为已接通', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sched-install-'));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ source: { name: 'local', key: 'secret' } }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, agents: { codex: { use: 'codex', worker: 'local' }, 'sched-action': { use: 'command', command: ['true'] } }, rules: [
    { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'codex', cwd: root, prompt: 'x', resume: true },
    { name: '调度动作执行', when: { source: 'local', types: ['sched.command'] }, to: 'sched-action', cwd: root, prompt: 'x' },
  ] }));
  await assert.rejects(configureScheduling({ root, cwd: root, agent: 'codex', check: async () => {} }), /动作.*命令|sched/);
});

test('上游内核接受安装生成的真实规则', { skip: !process.env.AUTOLOOP_UPSTREAM_APP }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sched-install-upstream-'));
  symlinkSync(process.env.AUTOLOOP_UPSTREAM_APP, path.join(root, 'app'));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ source: { name: 'local', key: 'fixture' } }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, agents: { codex: { name: 'Codex', use: 'codex', worker: 'fixture' } }, rules: [], channels: {} }));
  assert.equal((await configureScheduling({ root, cwd: process.cwd(), agent: 'codex' })).changed, true);
});
