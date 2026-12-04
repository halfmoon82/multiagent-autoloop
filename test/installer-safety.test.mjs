import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { listen, close } from './helpers.mjs';
import { runDoctor } from '../src/doctor.mjs';

const playbook = () => readFileSync(new URL('../docs/install/playbook.md', import.meta.url), 'utf8');
const snippet = name => {
  const section = playbook().split(`<!-- installer:${name} -->`)[1];
  assert.ok(section, `missing executable playbook step: ${name}`);
  return section.match(/```js\n([\s\S]*?)\n```/)[1];
};
const state = { now: '2026-12-04T00:00:00Z', totals: {}, lines: [], agents: [], runs: [], cards: [] };
const html = '<title>NoMoTo</title><script type="module" src="/app.mjs"></script>';
const ready = url => new Response(new URL(url).pathname === '/api/state' ? JSON.stringify(state) : html,
  { headers: { 'content-type': new URL(url).pathname === '/api/state' ? 'application/json' : 'text/html' } });

test('doctor 不把任意 HTTP 响应当作控制台和 Hub 就绪', async () => {
  for (const status of [200, 302, 401, 404]) {
    const report = await runDoctor({ phase: 'local', home: null, nodeVersion: '24.0.0',
      fetch: async () => new Response(status === 200 ? 'unrelated page' : null, { status }) });
    assert.notEqual(report.checks.find(c => c.id === 'console-reachable').status, 'pass', `HTTP ${status}`);
  }
});

test('doctor 要同时识别产品页面与上游状态结构，失败正文和凭据不进入报告', async () => {
  for (const [page, api, expected] of [
    [html, state, 'pass'], ['other product', state, 'fail'], [html, {}, 'fail'],
    [html, { error: 'sentinel-secret' }, 'fail'],
  ]) {
    const calls = [];
    const report = await runDoctor({ phase: 'local', home: null, nodeVersion: '24.0.0', fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(new URL(url).pathname === '/api/state' ? JSON.stringify(api) : page,
        { headers: { 'content-type': new URL(url).pathname === '/api/state' ? 'application/json' : 'text/html' } });
    } });
    assert.equal(report.checks.find(c => c.id === 'console-reachable').status, expected);
    assert.ok(calls.every(c => c.init.redirect === 'manual' && !c.init.headers?.authorization));
    assert.ok(!JSON.stringify(report).includes('sentinel-secret'));
  }
});

test('doctor 不把正常页面背后的 Hub 302/401/404/502 当作就绪', async () => {
  for (const status of [302, 401, 404, 502]) {
    const report = await runDoctor({ phase: 'local', home: null, nodeVersion: '24.0.0',
      fetch: async url => new URL(url).pathname === '/api/state' ? new Response(null, { status }) : ready(url) });
    assert.equal(report.checks.find(c => c.id === 'console-reachable').status, 'fail', String(status));
  }
});

test('doctor 公网检查不把任意状态页和普通登录重定向当作 Access 就绪', async t => {
  const root = lab(t);
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ publicHost: 'console.example.com' }));
  const tunnel = path.join(root, 'cloudflared.yml');
  writeFileSync(tunnel, 'ingress:\n  - hostname: console.example.com\n    service: http_status:403\n');
  for (const status of [200, 302, 401, 404]) {
    const report = await runDoctor({ phase: 'public', home: root, nodeVersion: '24.0.0', tunnelConfigPaths: [tunnel], deviceToken: null,
      fetch: async url => new URL(url).hostname === 'console.example.com'
        ? new Response(null, { status, headers: { location: 'https://other.example/login' } }) : ready(url) });
    assert.notEqual(report.checks.find(c => c.id === 'access-blocks-anonymous').status, 'pass', String(status));
  }
});

test('所选 Gemini/OpenCode/Qwen 的正式 command 执行者可识别，认证仍为 unknown', async t => {
  for (const id of ['gemini', 'opencode', 'qwen']) {
    const root = lab(t);
    writeFileSync(path.join(root, 'config.json'), JSON.stringify({ selectedPlatforms: [{ id, model: 'keep-model' }] }));
    writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: { agent: { use: 'command', command: [`/fixture/${id}`, id === 'opencode' ? 'run' : '--prompt', '{prompt}'] } }, rules: [] }));
    let calls = 0;
    const report = await runDoctor({ phase: 'local', home: root, nodeVersion: '24.0.0', fetch: ready,
      platformProbe: () => { calls++; return { executable: true, authStatus: 'unknown' }; } });
    assert.equal(calls, 1);
    assert.equal(report.checks.find(c => c.id === `selected-platform-${id}`).status, 'pending');
  }
});

test('安装步骤先完成初始化再保存所选平台，公网路由先受 Access 保护', () => {
  const text = readFileSync(new URL('../docs/install/playbook.md', import.meta.url), 'utf8');
  const selection = text.slice(text.indexOf('### 1.1a'), text.indexOf('### 1.2'));
  assert.doesNotMatch(selection, /在 `config\.json` 以 `selectedPlatforms/);
  assert.match(text, /先完成.*Access.*再.*(?:启动|启用).*隧道/s);
});

test('安装手册不将配置文件存在等同于初始化完成', () => {
  const text = readFileSync(new URL('../docs/install/playbook.md', import.meta.url), 'utf8');
  const init = text.slice(text.indexOf('### 1.4'), text.indexOf('### 1.5'));
  assert.doesNotMatch(init, /config\.json` 也已存在时说明上游已初始化/);
  assert.match(init, /半初始化/);
});

function lab(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'installer-safety-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function runStep(name, args) {
  return spawnSync(process.execPath, ['--input-type=module', '-', ...args], {
    input: snippet(name), encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
  });
}
function fakeUpstream(root) {
  const file = path.join(root, 'app/bin/agent-autoloop.ts');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!${process.execPath}\nimport fs from 'node:fs';
import path from 'node:path';
const root = process.env.AGENT_AUTOLOOP_HOME;
const args = process.argv.slice(2);
if (args[0] === 'init') {
  if (fs.existsSync(path.join(root, 'config.json'))) process.exit(9);
  // Like upstream, --agent discovers a bare CLI; only --command retains a custom path.
  if (args.includes('--agent')) process.exit(8);
  const words = args[args.indexOf('--command') + 1].match(/"[^"]*"|[^\\s]+/g).map(word => word.replace(/^"|"$/g, ''));
  fs.writeFileSync(path.join(root, 'init-args.json'), JSON.stringify(args));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({url:'http://127.0.0.1:3350',owner:'keep-owner',worker:{name:'fixture',key:'keep-worker'},source:{name:'local',key:'keep-source'}}),{mode:0o600});
  fs.writeFileSync(path.join(root, 'rules.json'), JSON.stringify({agents:{agent:{name:'Agent',worker:'fixture',use:'command',command:words}},rules:[{name:'fixture',to:'agent'}]}));
} else if (args[0] === 'check') {
  const rules = JSON.parse(fs.readFileSync(args[1]));
  if (!rules.agents || !Array.isArray(rules.rules)) process.exit(3);
  if (fs.existsSync(path.join(root, 'reject-check'))) process.exit(4);
} else if (args[0] !== 'status') process.exit(2);
`);
  chmodSync(file, 0o755);
}

test('教程脚本在空目录按七类选择完成 init，再合并配置；重入保留主备、模型与凭据', t => {
  for (const id of ['codex', 'claude', 'codebuddy', 'antigravity', 'gemini', 'opencode', 'qwen']) {
    const root = lab(t);
    fakeUpstream(root);
    const cli = path.join(root, id);
    writeFileSync(cli, '#!/bin/sh\n[ "$1" = "--help" ] || exit 2\nprintf "exec --print --prompt run --model\\n"\n');
    chmodSync(cli, 0o755);
    const init = runStep('init-selected', [root, id, cli]);
    assert.equal(init.status, 0, init.stderr);
    assert.ok(!JSON.parse(readFileSync(path.join(root, 'config.json'))).selectedPlatforms);
    const args = JSON.parse(readFileSync(path.join(root, 'init-args.json')));
    assert.equal(args[1], '--command');
    const registered = JSON.parse(readFileSync(path.join(root, 'rules.json'))).agents.agent;
    if (['codex', 'claude'].includes(id)) {
      assert.equal(registered.use, id);
      assert.equal(registered.program, cli);
      assert.equal(registered.command, undefined);
    } else {
      assert.equal(registered.command[0], cli);
      if (id === 'antigravity') assert.deepEqual(registered.command.slice(1), ['--print', '{prompt}']);
    }
    assert.ok(!args.join(' ').includes('bypass'));
    const configFile = path.join(root, 'config.json');
    const config = JSON.parse(readFileSync(configFile));
    config.custom = { primary: id, fallback: 'keep-fallback', model: 'keep-model' };
    writeFileSync(configFile, JSON.stringify(config));
    const selected = JSON.stringify([{ id, model: 'exact-model' }]);
    assert.equal(runStep('save-selection', [root, selected]).status, 0);
    const before = readFileSync(configFile, 'utf8');
    const mtime = statSync(configFile).mtimeMs;
    assert.equal(runStep('init-selected', [root, id, cli]).status, 0);
    assert.equal(runStep('save-selection', [root, JSON.stringify([{ id, model: '' }])]).status, 0);
    assert.equal(readFileSync(configFile, 'utf8'), before);
    assert.equal(statSync(configFile).mtimeMs, mtime);
    assert.equal(statSync(configFile).mode & 0o777, 0o600);
    const after = JSON.parse(before);
    assert.deepEqual(after.custom, config.custom);
    assert.equal(after.owner, 'keep-owner');
    assert.equal(after.selectedPlatforms[0].model, 'exact-model');
  }
});

test('自定义原生 CLI 路径含空格时保留到正式执行者，重入不改主备、模型或 provider', t => {
  for (const id of ['codex', 'claude']) {
    const root = lab(t);
    fakeUpstream(root);
    const cli = path.join(root, 'custom cli wrapper');
    writeFileSync(cli, '#!/bin/sh\n[ "$1" = "--help" ] || exit 2\nprintf "exec --print\\n"\n', { mode: 0o755 });
    const result = runStep('init-selected', [root, id, cli]);
    assert.equal(result.status, 0, result.stderr);
    const file = path.join(root, 'rules.json');
    const rules = JSON.parse(readFileSync(file));
    assert.equal(rules.agents.agent.use, id);
    assert.equal(rules.agents.agent.program, cli);
    assert.equal(rules.agents.agent.worker, 'fixture');
    assert.equal(rules.rules[0].to, 'agent');
    Object.assign(rules.agents.agent, { model: 'keep-model', provider: 'keep-provider', access: 'read' });
    rules.agents.fallback = { use: 'command', command: ['/keep/fallback'] };
    rules.defaults = { primary: 'agent', fallback: 'fallback' };
    writeFileSync(file, JSON.stringify(rules));
    const before = readFileSync(file, 'utf8');
    assert.equal(runStep('init-selected', [root, id, cli]).status, 0);
    assert.equal(readFileSync(file, 'utf8'), before);
  }
});

test('原生登记校验失败保留 bootstrap 与凭据，恢复后可重入完成', t => {
  const root = lab(t);
  fakeUpstream(root);
  const cli = path.join(root, 'claude-wrapper');
  writeFileSync(cli, '#!/bin/sh\nprintf -- "--print\\n"\n', { mode: 0o755 });
  const seed = spawnSync(path.join(root, 'app/bin/agent-autoloop.ts'), ['init', '--command', `"${cli}" --print {prompt}`], {
    env: { ...process.env, AGENT_AUTOLOOP_HOME: root }, encoding: 'utf8',
  });
  assert.equal(seed.status, 0, seed.stderr);
  const file = path.join(root, 'rules.json');
  const rules = JSON.parse(readFileSync(file));
  Object.assign(rules.agents.agent, { model: 'keep-model', provider: 'keep-provider', access: 'read' });
  writeFileSync(file, JSON.stringify(rules));
  chmodSync(file, 0o600);
  const original = readFileSync(file, 'utf8');
  const rejection = path.join(root, 'reject-check');
  writeFileSync(rejection, 'fixture');
  assert.notEqual(runStep('init-selected', [root, 'claude', cli]).status, 0);
  const config = readFileSync(path.join(root, 'config.json'), 'utf8');
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(readdirSync(root).some(name => name.startsWith('rules.json.native-')), false);
  rmSync(rejection);
  assert.equal(runStep('init-selected', [root, 'claude', cli]).status, 0);
  assert.equal(JSON.parse(readFileSync(file)).agents.agent.use, 'claude');
  assert.equal(JSON.parse(readFileSync(file)).agents.agent.program, cli);
  for (const key of ['model', 'provider', 'access']) assert.equal(JSON.parse(readFileSync(file)).agents.agent[key], rules.agents.agent[key]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(`${file}.before-native-registration`, 'utf8'), original);
  assert.equal(readdirSync(root).some(name => name.startsWith('rules.json.native-')), false);
  assert.equal(readFileSync(path.join(root, 'config.json'), 'utf8'), config);
});

test('半初始化、未知选择、未取得内核时拒绝，修复后从原配置恢复', t => {
  const root = lab(t);
  const configFile = path.join(root, 'config.json');
  assert.notEqual(runStep('init-selected', [root, 'codex', '/missing']).status, 0);
  assert.equal(existsSync(configFile), false);
  fakeUpstream(root);
  const original = JSON.stringify({ owner: 'keep-owner', worker: { name: 'fixture', key: 'keep-worker' }, source: { name: 'local', key: 'keep-source' }, url: 'http://127.0.0.1:3350' });
  writeFileSync(configFile, original, { mode: 0o600 });
  assert.notEqual(runStep('save-selection', [root, '[{"id":"codex"}]']).status, 0);
  assert.notEqual(runStep('init-selected', [root, 'codex', '/missing']).status, 0);
  assert.equal(readFileSync(configFile, 'utf8'), original);
  writeFileSync(path.join(root, 'rules.json'), '{"agents":{},"rules":[]}');
  assert.equal(runStep('save-selection', [root, '[{"id":"codex","model":"exact"}]']).status, 0);
  const restored = readFileSync(configFile, 'utf8');
  assert.notEqual(runStep('save-selection', [root, '[{"id":"unknown"}]']).status, 0);
  assert.equal(readFileSync(configFile, 'utf8'), restored);
});

test('loopback 假 Cloudflare：保护未确认、网络失败、假 200/302/401/404 都不能启用真实路由', async t => {
  const code = snippet('access-gate');
  const root = lab(t);
  const active = path.join(root, 'cloudflared.yml');
  const candidate = path.join(root, 'cloudflared.ready.yml');
  const denied = 'ingress:\n  - service: http_status:403\n';
  const real = 'ingress:\n  - service: http://127.0.0.1:50761\n';
  writeFileSync(active, denied, { mode: 0o600 });
  writeFileSync(candidate, real, { mode: 0o600 });
  let mode = 200;
  let originRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/real-console') originRequests++;
    res.writeHead(mode, { connection: 'close', ...(mode === 302 ? { location: 'https://wrong.example/login' } : mode === 307 ? { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/app' } : {}) });
    res.end();
  });
  const url = await listen(server);
  const gate = () => new Promise(resolve => {
    // Async child keeps this loopback server responsive.
    import('node:child_process').then(({ execFile }) => {
      const child = execFile(process.execPath, ['--input-type=module', '-', url, active, candidate], { env: { PATH: process.env.PATH } }, error => resolve(error ? error.code : 0));
      child.stdin.end(code);
    });
  });
  try {
    for (mode of [200, 302, 401, 404]) {
      assert.notEqual(await gate(), 0, String(mode));
      assert.equal(readFileSync(active, 'utf8'), denied);
    }
    mode = 307;
    assert.equal(await gate(), 0);
    assert.equal(readFileSync(active, 'utf8'), real);
    assert.equal(statSync(active).mode & 0o777, 0o600);
    writeFileSync(active, denied);
    writeFileSync(candidate, real);
    assert.equal(originRequests, 0, 'gate must not visit a real console route');
  } finally { await close(server); }
  assert.notEqual(await gate(), 0, 'network failure must keep route disabled');
  assert.equal(readFileSync(active, 'utf8'), denied);
});

test('APK 与控制台发布分开定位，不声称控制台包含 APK 校验和', () => {
  assert.match(playbook(), /app-v\*/);
  assert.match(playbook(), /v\*/);
  assert.doesNotMatch(playbook(), /manifest\.json` 列出了 APK/);
});
