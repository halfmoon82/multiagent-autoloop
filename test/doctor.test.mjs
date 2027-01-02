import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { runDoctor, formatReport, UPSTREAM_URL } from '../src/doctor.mjs';
import { readPlatformModels } from '../src/platform-models.mjs';
import { clearProbeCache } from '../src/platform-probe.mjs';
import { listen, close, fixtureProbe } from './helpers.mjs';

const route = to => ({ name: 'coord', when: { source: 'local', types: ['scheduling.message'] }, to, cwd: '/tmp', prompt: 'x' });
const RULES = { agents: { a: { name: 'A' } }, rules: [{ name: 'r', when: { cron: '* * * * *' }, to: 'a', cwd: '/tmp', prompt: 'x' }, route('a')] };

function makeHome({ kernel = true, config = { url: 'http://127.0.0.1:1', owner: 'k', source: { name: 'local', key: 'k' } }, rules = RULES } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'doctor-'));
  if (config) writeFileSync(path.join(home, 'config.json'), JSON.stringify({ worker: { capacity: 4 }, ...config }));
  if (rules) writeFileSync(path.join(home, 'rules.json'), typeof rules === 'string' ? rules : JSON.stringify(rules));
  if (kernel) { mkdirSync(path.join(home, 'app', 'bin'), { recursive: true }); writeFileSync(path.join(home, 'app', 'bin', 'agent-autoloop.ts'), '// fake'); }
  return home;
}
async function consoleServer(handler) {
  const server = http.createServer((req, res) => { res.setHeader('connection', 'close'); handler(req, res); });
  return { server, url: await listen(server) };
}
const consoleHtml = '<title>NoMoTo</title><script type="module" src="/app.mjs"></script>';
const hubState = { now: '2026-12-04T00:00:00Z', totals: {}, lines: [], agents: [], runs: [], cards: [] };
const readyFetch = async url => new Response(new URL(url).pathname === '/api/state' ? JSON.stringify(hubState) : consoleHtml,
  { headers: { 'content-type': new URL(url).pathname === '/api/state' ? 'application/json' : 'text/html' } });
const okConsole = (req, res) => {
  const api = req.url === '/api/state';
  res.writeHead(200, { 'content-type': api ? 'application/json' : 'text/html' });
  res.end(api ? JSON.stringify(hubState) : consoleHtml);
};
const byId = report => Object.fromEntries(report.checks.map(c => [c.id, c]));

test('安装自检发现缺少调度消息接收规则', async () => {
  const home = makeHome({ rules: { agents: { a: { name: 'A' } }, rules: [] } });
  try {
    const report = await runDoctor({ phase: 'local', home, fetch: readyFetch });
    assert.equal(byId(report)['scheduling-route'].status, 'fail');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('安装自检识别上游支持的调度事件通配规则', async () => {
  for (const pattern of ['scheduling.message', 'scheduling.*', '*']) {
    const home = makeHome({ rules: { agents: { a: { name: 'A' } }, rules: [{ ...route('a'), when: { source: 'local', types: [pattern] } }] } });
    try {
      const report = await runDoctor({ phase: 'local', home, fetch: readyFetch });
      assert.equal(byId(report)['scheduling-route'].status, 'pass');
      assert.match(byId(report)['scheduling-route'].detail, /另行核验/);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
});

test('调度路由检查使用实际配置的事件来源', async () => {
  const config = { url: 'http://127.0.0.1:1', owner: 'k', source: { name: 'custom', key: 'k' } };
  for (const [source, expected] of [['custom', 'pass'], ['local', 'fail']]) {
    const home = makeHome({ config, rules: { agents: { a: { name: 'A' } }, rules: [{ ...route('a'), when: { source, types: ['scheduling.message'] } }] } });
    try {
      const report = await runDoctor({ phase: 'local', home, fetch: readyFetch });
      assert.equal(byId(report)['scheduling-route'].status, expected);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
});

test('local：未选择可选平台时不阻断，退出码 0', async () => {
  const home = makeHome(); const c = await consoleServer(okConsole);
  try {
    const report = await runDoctor({ phase: 'local', home, consoleUrl: c.url });
    assert.equal(report.ok, true); assert.equal(report.exitCode, 0);
    assert.deepEqual(report.checks.map(x => x.id), ['node-version', 'home-layout', 'console-reachable', 'rules-draft', 'scheduling-route', 'worker-capacity', 'dag-routes', 'selected-platforms', 'project-roots']);
    assert.equal(byId(report)['selected-platforms'].status, 'skip');
    assert.ok(report.checks.every(x => !['fail', 'pending'].includes(x.status)));
  } finally { await close(c.server); rmSync(home, { recursive: true, force: true }); }
});

test('doctor recognizes Antigravity as a selected ACP platform', async () => {
  const tierAgent = model => ({ name: `Antigravity · ${model}`, worker: 'w', use: 'acp', command: ['/usr/bin/agy', 'acp', '--model', model], access: 'edit' });
  const home = makeHome({
    config: { url: 'http://127.0.0.1:1', owner: 'k', source: { name: 'local', key: 'k' }, selectedPlatforms: [{ id: 'antigravity', model: 'gemini-exact' }] },
    rules: { agents: { antigravity: { name: 'Antigravity', worker: 'w', use: 'acp', command: ['/usr/bin/agy', 'acp'], access: 'edit', model: 'gemini-exact' }, 'antigravity-tier-light': tierAgent('light'), 'antigravity-tier-standard': tierAgent('standard'), 'antigravity-tier-heavy': tierAgent('heavy') }, rules: [route('antigravity')] },
  });
  try {
    const report = await runDoctor({ phase: 'local', home, fetch: async () => new Response('ok'),
      platformProbe: (id, { executorId }) => { assert.equal(executorId, 'antigravity'); return { executable: true, authStatus: 'authenticated', adapter: 'verified-acp', models: ['gemini-exact'], configuredModel: 'gemini-exact' }; } });
    assert.equal(byId(report)['selected-platform-antigravity'].status, 'pass');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('local：所选平台逐项核验安装、认证、ACP、模型，项目根目录单独核验且不调用模型', async () => {
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'doctor-project-root-'));
  const home = makeHome({
    config: { url: 'http://127.0.0.1:1', owner: 'k', projectRoots: [projectRoot], selectedPlatforms: [
      { id: 'codex', model: 'codex-exact' }, { id: 'claude', model: 'claude-exact' }, { id: 'gemini', model: 'gemini-exact' },
      { id: 'codebuddy', model: 'buddy-exact' }, { id: 'opencode', model: 'open-exact' }, { id: 'qwen', model: 'qwen-exact' },
    ] },
    rules: { agents: {
      codex: { use: 'codex', model: 'codex-exact' }, claude: { use: 'claude', model: 'claude-exact' }, gemini: { use: 'gemini', model: 'gemini-exact' },
      codebuddy: { use: 'acp', command: ['/bin/codebuddy', '--acp', '--permission-mode', 'plan'] }, opencode: { use: 'opencode' }, qwen: { use: 'qwen', model: 'different-model' },
    }, rules: [] },
  });
  const probeCalls = [];
  const states = {
    codex: { executable: false, authStatus: 'unknown', adapter: 'native', models: ['codex-exact'] },
    claude: { executable: true, authStatus: 'unauthenticated', adapter: 'native', models: ['claude-exact'] },
    gemini: { executable: true, authStatus: 'unknown', adapter: 'unsupported', models: ['gemini-exact'] },
    codebuddy: { executable: true, authStatus: 'unknown', adapter: 'unknown', models: ['buddy-exact'] },
    opencode: { executable: true, authStatus: 'authenticated', adapter: 'unsupported', models: null },
    qwen: { executable: true, authStatus: 'authenticated', adapter: 'unsupported', models: ['qwen-exact'], configuredModel: 'different-model' },
  };
  try {
    const report = await runDoctor({ phase: 'local', home, consoleUrl: 'http://127.0.0.1:1', fetch: async () => { throw new Error('offline'); },
      platformProbe: id => { probeCalls.push(id); return states[id]; },
      projectRootProbe: value => ({ exists: value === projectRoot, gitRoot: value === projectRoot }),
    });
    const checks = byId(report);
    assert.equal(checks['selected-platform-codex'].status, 'fail');
    assert.equal(checks['selected-platform-claude'].status, 'fail');
    assert.equal(checks['selected-platform-gemini'].status, 'pending');
    assert.equal(checks['selected-platform-codebuddy'].status, 'fail');
    assert.equal(checks['selected-platform-opencode'].status, 'pending');
    assert.equal(checks['selected-platform-qwen'].status, 'fail');
    assert.equal(checks['project-roots'].status, 'pass');
    assert.deepEqual(probeCalls.sort(), ['claude', 'codebuddy', 'codex', 'gemini', 'opencode', 'qwen']);
    assert.ok(!JSON.stringify(report).includes('model invocation'));
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(projectRoot, { recursive: true, force: true }); }
});

test('doctor default probe verifies native auth and preserves unknown platforms', async () => {
  const home = makeHome();
  const previousPath = process.env.PATH;
  const previousHome = process.env.HOME;
  const previousAuth = Object.fromEntries(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].map(key => [key, process.env[key]]));
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  const writeCli = (name, body) => {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const codex = writeCli('codex-wrapper', '[ "$1 $2" = "login status" ] || exit 2\nprintf "Logged in using ChatGPT\\n" >&2');
  const claude = writeCli('claude-wrapper', '[ "$1 $2 $3" = "auth status --json" ] || exit 2\nprintf \'{"loggedIn":true}\\n\'');
  for (const id of ['codex', 'claude', 'gemini', 'opencode', 'qwen', 'codebuddy']) writeCli(id, 'exit 2');
  const codebuddy = writeCli('codebuddy', 'IFS= read -r request\ncase "$request" in *"initialize"*) printf \'{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\\n\' ;; *) exit 2 ;; esac');
  const agents = {
    codex: { use: 'codex', program: codex, model: 'codex-exact' },
    claude: { use: 'claude', command: [claude], model: 'sonnet' },
    gemini: { use: 'gemini', model: 'gemini-exact' },
    opencode: { use: 'opencode', model: 'open-exact' },
    qwen: { use: 'qwen', model: 'qwen-exact' },
    codebuddy: { use: 'acp', command: [codebuddy], model: 'buddy-exact' },
  };
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ selectedPlatforms: Object.entries(agents).map(([id, agent]) => ({ id, model: agent.model })) }));
  writeFileSync(path.join(home, 'rules.json'), JSON.stringify({ agents, rules: [route('codex')] }));
  const check = () => {
    clearProbeCache(); // Each assertion changes the fake CLI's authentication state.
    return runDoctor({ phase: 'local', home, nodeVersion: '24.0.0', fetch: readyFetch });
  };
  try {
    for (const key of Object.keys(previousAuth)) delete process.env[key];
    process.env.PATH = bin;
    process.env.HOME = home;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    mkdirSync(path.join(home, '.codex'));
    writeFileSync(path.join(home, '.codex', 'models.json'), JSON.stringify({ models: [{ slug: 'codex-exact' }] }));
    let report = await check();
    let checks = byId(report);
    assert.equal(checks['selected-platform-codex'].status, 'pass');
    assert.equal(checks['selected-platform-claude'].status, 'pending', 'authentication alone cannot confirm the missing independent model catalog');
    for (const id of ['gemini', 'opencode', 'qwen', 'codebuddy']) assert.equal(checks[`selected-platform-${id}`].status, 'pending', id);
    assert.equal(report.exitCode, 1, 'unknown authentication prevents a complete installation report');
    writeFileSync(path.join(home, 'config.json'), JSON.stringify({ selectedPlatforms: [{ id: 'codex', model: 'codex-exact' }, { id: 'claude', model: 'sonnet' }] }));
    assert.equal((await check()).exitCode, 1, 'Claude metadata is unavailable even when native authentication succeeds');
    writeCli('codex-wrapper', 'printf "Not logged in\\n" >&2\nexit 1');
    writeCli('claude-wrapper', 'printf \'{"loggedIn":false}\\n\'\nexit 1');
    clearProbeCache();
    checks = byId(await check());
    assert.equal(checks['selected-platform-codex'].status, 'fail');
    assert.equal(checks['selected-platform-claude'].status, 'fail');
    writeCli('codex-wrapper', 'printf "unrecognized\\n"');
    writeCli('claude-wrapper', 'printf "not-json\\n"');
    clearProbeCache();
    checks = byId(await check());
    assert.equal(checks['selected-platform-codex'].status, 'pending');
    assert.equal(checks['selected-platform-claude'].status, 'pending');
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    for (const [key, value] of Object.entries(previousAuth)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
});

for (const scenario of [
  { name: 'global config matches the independent catalog', agent: {}, want: 'pass' },
  { name: 'global config differs from the selected catalog model', agent: {}, configured: 'other-model', want: 'fail' },
  { name: 'independent catalog without a configured model stays pending', agent: {}, noConfiguredModel: true, want: 'pending' },
  ...[
    ['--model value', model => ['--model', model]],
    ['-m value', model => ['-m', model]],
    ['--model=value', model => [`--model=${model}`]],
    ['-m=value', model => [`-m=${model}`]],
    ['-c model=value', model => ['-c', `model="${model}"`]],
    ['--config model=value', model => ['--config', `model="${model}"`]],
    ['--config=model=value', model => [`--config=model="${model}"`]],
    ['-c=model=value', model => [`-c=model="${model}"`]],
  ].flatMap(([label, args]) => [
    { name: `${label} overrides global config and matches`, agent: { commandArgs: args('catalog-model') }, configured: 'other-model', want: 'pass' },
    { name: `${label} overrides matching global config and differs from selection`, agent: { commandArgs: args('other-model') }, want: 'fail' },
    { name: `${label} overrides agent.model and global config and matches`, agent: { model: 'other-model', commandArgs: args('catalog-model') }, configured: 'other-model', want: 'pass' },
    { name: `${label} overrides matching agent.model and global config and differs from selection`, agent: { model: 'catalog-model', commandArgs: args('other-model') }, want: 'fail' },
  ]),
  ...['--model', '-m'].flatMap(flag => [
    { name: `${flag} wins over earlier config override`, agent: { commandArgs: ['-c', 'model="other-model"', flag, 'catalog-model'] }, want: 'pass' },
    { name: `${flag} wins over later config override`, agent: { commandArgs: [flag, 'other-model', '--config=model="catalog-model"'] }, want: 'fail' },
  ]),
  { name: 'last repeated config model wins', agent: { commandArgs: ['-c', 'model="catalog-model"', '--config', 'model="other-model"'] }, want: 'fail' },
  { name: 'literal config string wins', agent: { commandArgs: ['-c', "model = 'other-model'"] }, want: 'fail' },
  { name: 'raw config string wins', agent: { commandArgs: ['--config=model=other-model'] }, want: 'fail' },
  { name: 'other config keys do not override model', agent: { commandArgs: ['-c', 'model_provider="other-model"', '-c', 'model_reasoning_effort="high"'] }, want: 'pass' },
  { name: 'copied unknown agent.model is not catalog evidence', agent: { model: 'unknown-model' }, selected: 'unknown-model', want: 'fail' },
  { name: 'copied unknown agent.models is not catalog evidence', agent: { models: ['unknown-model'] }, selected: 'unknown-model', want: 'fail' },
  { name: 'agent.model without an independent catalog stays pending', agent: { model: 'catalog-model' }, noCatalog: true, want: 'pending' },
  { name: 'agent.models without an independent catalog stays pending', agent: { models: ['catalog-model'] }, noCatalog: true, want: 'pending' },
  { name: 'global config without an independent catalog stays pending', agent: {}, noCatalog: true, want: 'pending' },
]) {
  test(`doctor model catalog: ${scenario.name}`, async () => {
    const home = makeHome();
    const previousHome = process.env.HOME;
    const cli = path.join(home, 'codex');
    const { commandArgs, ...agent } = scenario.agent;
    try {
      process.env.HOME = home;
      mkdirSync(path.join(home, '.codex'));
      if (!scenario.noConfiguredModel) writeFileSync(path.join(home, '.codex', 'config.toml'), `model = "${scenario.configured || 'catalog-model'}"\n`);
      if (!scenario.noCatalog) writeFileSync(path.join(home, '.codex', 'models.json'), JSON.stringify({ models: [{ slug: 'catalog-model' }, { slug: 'other-model' }] }));
      // 不落任何可执行假 CLI：模型/argv 解析走生产函数，探测用假探测，单测不依赖机器探测（见 helpers.fixtureProbe）。
      writeFileSync(path.join(home, 'config.json'), JSON.stringify({ worker: { capacity: 4 }, source: { name: 'local', key: 'k' }, selectedPlatforms: [{ id: 'codex', model: scenario.selected || 'catalog-model' }] }));
      writeFileSync(path.join(home, 'rules.json'), JSON.stringify({ agents: { codex: {
        use: 'codex', ...agent, ...(commandArgs ? { command: [cli, ...commandArgs] } : { program: cli }),
      } }, rules: [route('codex')] }));
      const report = await runDoctor({ phase: 'local', home, nodeVersion: '24.0.0', fetch: readyFetch, platformProbe: fixtureProbe() });
      assert.equal(byId(report)['selected-platform-codex'].status, scenario.want, formatReport(report));
      if (scenario.noConfiguredModel) assert.doesNotMatch(byId(report)['selected-platform-codex'].detail, /精确模型 ID 已核实/);
      assert.equal(report.ok, scenario.want === 'pass');
      assert.equal(report.exitCode, scenario.want === 'pass' ? 0 : 1);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
}

for (const scenario of [
  { name: 'alias-only catalog cannot reject an exact version', want: 'pending' },
  { name: 'unknown exact version is not invented as available', model: 'claude-sonnet-unknown', want: 'pending' },
  { name: 'independent exact catalog confirms the configured version', exactCatalog: true, want: 'pass' },
  { name: 'exact catalog cannot hide a configuration mismatch', exactCatalog: true, configured: 'sonnet', want: 'fail' },
]) {
  test(`doctor Claude model: ${scenario.name}`, async () => {
    const model = scenario.model || 'claude-sonnet-4-5-20250929';
    const home = makeHome();
    const cli = path.join(home, 'claude');
    try {
      writeFileSync(path.join(home, 'config.json'), JSON.stringify({ worker: { capacity: 4 }, source: { name: 'local', key: 'k' }, selectedPlatforms: [{ id: 'claude', model }] }));
      writeFileSync(path.join(home, 'rules.json'), JSON.stringify({ agents: { claude: { use: 'claude', program: cli, model: scenario.configured || model } }, rules: [route('claude')] }));
      // 假探测只提供独立清单（别名或精确版本）；不启动 CLI，避免测试随机器探测抖动。
      const catalog = scenario.exactCatalog ? [model] : ['sonnet'];
      const report = await runDoctor({ phase: 'local', home, nodeVersion: '24.0.0', fetch: readyFetch,
        platformProbe: fixtureProbe({ models: catalog, modelCatalogComplete: Boolean(scenario.exactCatalog) }),
      });
      assert.equal(byId(report)['selected-platform-claude'].status, scenario.want, formatReport(report));
      assert.equal(report.exitCode, scenario.want === 'pass' ? 0 : 1);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
}

for (const scenario of [
  { name: 'writable template matches selection', selected: 'model-b', want: 'pass' },
  { name: 'read-only executor matches but writable template differs', selected: 'model-a', want: 'fail' },
  { name: 'policy preference selects equal-access template', access: 'full', preferred: 'project-codex', executor: 'project-codex', selected: 'model-c', want: 'pass' },
  { name: 'saved platform selects equal-access template', access: 'full', saved: 'project-codex', executor: 'project-codex', selected: 'model-c', want: 'pass' },
]) {
  test(`doctor Codex template: ${scenario.name}`, async () => {
    const home = makeHome();
    const previousHome = process.env.HOME;
    const cli = path.join(home, 'codex');
    try {
      process.env.HOME = home;
      mkdirSync(path.join(home, '.codex'));
      writeFileSync(path.join(home, '.codex', 'models.json'), JSON.stringify(['model-a', 'model-b', 'model-c']));
      const agent = (model, access) => ({ use: 'codex', program: cli, access, model });
      writeFileSync(path.join(home, 'rules.json'), JSON.stringify({ agents: {
        codex: agent('model-a', 'read'),
        'codex-full': agent('model-b', scenario.access || 'full'),
        'project-codex': agent('model-c', 'full'),
        'codex-tier-heavy': agent('model-a', 'full'),
      }, rules: [route('codex')] }));
      if (scenario.preferred || scenario.saved) {
        const preferred = scenario.preferred || 'unregistered';
        writeFileSync(path.join(home, 'detour-policy.json'), JSON.stringify({ defaults: Object.fromEntries(['dev', 'review', 'coord'].map(role => [role, { primary: preferred, fallback: preferred }])) }));
      }
      if (scenario.saved) writeFileSync(path.join(home, 'platform-models.json'), JSON.stringify({ platforms: { [scenario.saved]: {} } }));
      writeFileSync(path.join(home, 'config.json'), JSON.stringify({ worker: { capacity: 4 }, source: { name: 'local', key: 'k' }, selectedPlatforms: [{ id: 'codex', model: scenario.selected }] }));
      const config = { root: home, rulesFile: path.join(home, 'rules.json') };
      const ui = readPlatformModels(config, { catalog: {}, probe: () => ({}) }).platforms.find(p => p.use === 'codex');
      assert.equal(ui.id, scenario.executor || 'codex-full');
      const report = await runDoctor({ phase: 'local', home, nodeVersion: '24.0.0', fetch: readyFetch,
        platformProbe: fixtureProbe({ models: ['model-a', 'model-b', 'model-c'] }),
      });
      assert.equal(byId(report)['selected-platform-codex'].status, scenario.want, formatReport(report));
      assert.equal(report.exitCode, scenario.want === 'pass' ? 0 : 1);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test('doctor 真实探测只调用原生登录状态（模型清单读取不得发起模型调用）', async () => {
  const home = makeHome();
  const previousPath = process.env.PATH;
  const previousHome = process.env.HOME;
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  const writeCli = (name, body) => {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/probe-calls"\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  try {
    process.env.PATH = bin;
    process.env.HOME = home;
    writeCli('codex', '[ "$1 $2" = "login status" ] || exit 2\nprintf "Logged in using ChatGPT\\n" >&2');
    writeCli('claude', '[ "$1 $2 $3" = "auth status --json" ] || exit 2\nprintf \'{"loggedIn":true}\\n\'');
    mkdirSync(path.join(home, '.codex'));
    writeFileSync(path.join(home, '.codex', 'models.json'), JSON.stringify({ models: [{ slug: 'codex-exact' }] }));
    writeFileSync(path.join(home, 'config.json'), JSON.stringify({ selectedPlatforms: [{ id: 'codex', model: 'codex-exact' }, { id: 'claude', model: 'sonnet' }] }));
    writeFileSync(path.join(home, 'rules.json'), JSON.stringify({ agents: { codex: { use: 'codex', model: 'codex-exact' }, claude: { use: 'claude', model: 'sonnet' } }, rules: [] }));
    const report = await runDoctor({ phase: 'local', home, nodeVersion: '24.0.0', fetch: readyFetch });
    assert.equal(byId(report)['selected-platform-codex'].status, 'pass', formatReport(report));
    assert.equal(byId(report)['selected-platform-claude'].status, 'pending', formatReport(report));
    const calls = readFileSync(path.join(home, 'probe-calls'), 'utf8').trim().split('\n');
    assert.ok(calls.includes('login status'));
    assert.ok(calls.includes('auth status --json'));
    assert.ok(calls.every(call => call === 'login status' || call === 'auth status --json' || call.includes('--input-format stream-json')),
      `只允许登录状态与有界元数据会话，实际：${calls.join(' | ')}`);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('push acceptance preserves completed P1-P4 prerequisites', () => {
  const text = readFileSync(new URL('../docs/2026-11-29-app-system-push-device-acceptance.md', import.meta.url), 'utf8');
  const rows = text.split('\n').filter(line => /^\| P[1-4] \|/.test(line));
  assert.equal(rows.length, 4);
  for (const row of rows) assert.match(row.split('|').at(-2), /已完成|已通过生效/);
  assert.match(rows[1], /APP ID 120051629/);
  assert.match(rows[2], /2026-12-01 主人核实/);
  assert.match(rows[3], /已注入 APK 并验证 manifest/);
});

test('push acceptance preserves the approved Huawei decision ledger row', () => {
  const ledger = readFileSync(new URL('../docs/fix-ledger.jsonl', import.meta.url), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const rows = ledger.filter(row => row.id === 'decision-huawei-review-passed-20261201');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'decision');
  assert.equal(rows[0].status, 'active');
  assert.match(rows[0].summary, /P3 前置解除/);
  assert.equal(rows[0].decisionRef, '主人 2026-12-01 会话 6b2cb330 核实与确认');
});

test('guided runtime records owner acceptance of scheduler closeout', () => {
  const ledger = readFileSync(new URL('../docs/fix-ledger.jsonl', import.meta.url), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const rows = ledger.filter(row => row.id === 'decision-guided-runtime-scheduler-closeout-20261201');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'decision');
  assert.equal(rows[0].date, '2026-12-01');
  assert.equal(rows[0].status, 'active');
  assert.match(rows[0].summary, /调度会话.*审阅.*本机验收/);
  assert.match(rows[0].summary, /不.*DAG/);
  assert.match(rows[0].decisionRef, /主人 2026-12-01/);
});

test('local：doctor 也核验兼容环境变量中的项目根目录', async () => {
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'doctor-env-project-'));
  const home = makeHome({ config: { url: 'http://127.0.0.1:1', owner: 'k', projectRoots: [] } });
  const originalRoots = process.env.AUTOLOOP_PROJECT_ROOTS;
  try {
    process.env.AUTOLOOP_PROJECT_ROOTS = projectRoot;
    const checked = [];
    const report = await runDoctor({ phase: 'local', home, consoleUrl: 'http://127.0.0.1:1', fetch: async () => { throw new Error('offline'); },
      projectRootProbe: value => { checked.push(value); return { exists: true, gitRoot: true }; },
    });
    assert.deepEqual(checked, [projectRoot]);
    assert.equal(byId(report)['project-roots'].status, 'pass');
  } finally {
    if (originalRoots === undefined) delete process.env.AUTOLOOP_PROJECT_ROOTS;
    else process.env.AUTOLOOP_PROJECT_ROOTS = originalRoots;
    rmSync(home, { recursive: true, force: true }); rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('local：缺内核输出上游 GitHub 地址与获取指引，退出码 1', async () => {
  const home = makeHome({ kernel: false }); const c = await consoleServer(okConsole);
  try {
    const report = await runDoctor({ phase: 'local', home, consoleUrl: c.url });
    const layout = byId(report)['home-layout'];
    assert.equal(report.exitCode, 1); assert.equal(layout.status, 'fail');
    assert.match(layout.detail, /app\/bin\/agent-autoloop\.ts/);
    assert.ok(layout.detail.includes(UPSTREAM_URL));
    assert.match(layout.fix, /git clone|获取/);
    assert.match(formatReport(report), new RegExp(UPSTREAM_URL.replace(/[.]/g, '\\.')));
  } finally { await close(c.server); rmSync(home, { recursive: true, force: true }); }
});

test('local：Node 版本过低、未设运行目录、缺配置文件各自失败', async t => {
  const oldHome = makeHome();
  t.after(() => rmSync(oldHome, { recursive: true, force: true }));
  const old = await runDoctor({ phase: 'local', home: oldHome, nodeVersion: '22.1.0', consoleUrl: 'http://127.0.0.1:1', fetch: async () => { throw new Error('x'); } });
  assert.equal(byId(old)['node-version'].status, 'fail');
  const none = await runDoctor({ phase: 'local', home: undefined, nodeVersion: '24.0.0', fetch: async () => { throw new Error('x'); } });
  assert.equal(byId(none)['home-layout'].status, 'fail'); assert.match(byId(none)['home-layout'].detail, /AGENT_AUTOLOOP_HOME/);
  const home = makeHome({ config: null, rules: null });
  const report = await runDoctor({ phase: 'local', home, nodeVersion: '24.0.0', fetch: async () => { throw new Error('x'); } });
  assert.match(byId(report)['home-layout'].detail, /config\.json/); assert.match(byId(report)['home-layout'].detail, /rules\.json/);
  assert.equal(byId(report)['rules-draft'].status, 'fail');
  rmSync(home, { recursive: true, force: true });
});

test('local：控制台不可达按失败项报告而不崩溃', async () => {
  const home = makeHome();
  const report = await runDoctor({ phase: 'local', home, consoleUrl: 'http://127.0.0.1:1' });
  assert.equal(byId(report)['console-reachable'].status, 'fail');
  assert.equal(report.exitCode, 1);
  rmSync(home, { recursive: true, force: true });
});

test('local：rules 草稿非法（坏 JSON / Agent 不存在）失败', async () => {
  const c = await consoleServer(okConsole);
  try {
    for (const rules of ['{bad', { agents: {}, rules: [{ name: 'r', when: { cron: '* * * * *' }, to: 'zz', cwd: '/x' }] }, { agents: { a: {} }, rules: [{ name: 'r', to: 'a', cwd: '/x' }] }]) {
      const home = makeHome({ rules });
      const report = await runDoctor({ phase: 'local', home, consoleUrl: c.url });
      assert.equal(byId(report)['rules-draft'].status, 'fail', JSON.stringify(rules));
      rmSync(home, { recursive: true, force: true });
    }
  } finally { await close(c.server); }
});

// ---- public ----
function publicFixture({ publicHost = 'console.example.com', tunnel = true, ingressHost = publicHost } = {}) {
  const home = makeHome({ config: { url: 'http://127.0.0.1:1', owner: 'k', ...(publicHost === null ? {} : { publicHost }) } });
  const cf = path.join(home, 'cloudflared.yml');
  if (tunnel) writeFileSync(cf, `tunnel: abc\ningress:\n  - hostname: ${ingressHost}\n    service: http://127.0.0.1:50761\n  - service: http_status:404\n`);
  return { home, cf };
}
function fakeFetch({ publicRoot = 302, publicApi = 302, mobile = 200 } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers || {} });
    const u = new URL(url);
    if (u.hostname === 'console.example.com') {
      if (u.pathname === '/api/mobile/session' && init.headers?.['x-device-token']) return new Response('{}', { status: init.headers['x-device-token'] === 'good' ? mobile : 401 });
      const status = u.pathname === '/' ? publicRoot : publicApi;
      return new Response(status === 200 ? '{"secret":"leak"}' : 'login', { status, headers: status >= 300 && status < 400 ? { location: 'https://team.cloudflareaccess.com/login' } : {} });
    }
    if (u.pathname === '/api/mobile/session') return new Response('{}', { status: init.headers?.['x-device-token'] === 'good' ? mobile : 401 });
    return readyFetch(url);
  };
  fn.calls = calls; return fn;
}

test('public：全部通过', async () => {
  const { home, cf } = publicFixture();
  try {
    const report = await runDoctor({ phase: 'public', home, nodeVersion: '24.0.0', consoleUrl: 'http://127.0.0.1:50761', fetch: fakeFetch(), tunnelConfigPaths: [cf], deviceToken: 'good' });
    assert.equal(report.exitCode, 0, formatReport(report));
    assert.deepEqual(report.checks.slice(4).map(x => x.id), ['public-host', 'tunnel-config', 'public-reachable', 'access-blocks-anonymous', 'mobile-api']);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('public：publicHost 缺失或非法', async () => {
  for (const publicHost of [null, 'Bad.COM', 'a.com:8443', 'https://a.com', '*.a.com', 'a.com/x', 'localhost']) {
    const { home, cf } = publicFixture({ publicHost, tunnel: false });
    const report = await runDoctor({ phase: 'public', home, nodeVersion: '24.0.0', consoleUrl: 'http://127.0.0.1:1', fetch: fakeFetch(), tunnelConfigPaths: [cf] });
    assert.equal(byId(report)['public-host'].status, 'fail', String(publicHost));
    assert.equal(report.exitCode, 1);
    rmSync(home, { recursive: true, force: true });
  }
});

test('public：隧道配置缺失或不含该域名', async () => {
  for (const opts of [{ tunnel: false }, { ingressHost: 'other.example.com' }]) {
    const { home, cf } = publicFixture(opts);
    const report = await runDoctor({ phase: 'public', home, nodeVersion: '24.0.0', consoleUrl: 'http://127.0.0.1:1', fetch: fakeFetch(), tunnelConfigPaths: [cf] });
    assert.equal(byId(report)['tunnel-config'].status, 'fail');
    rmSync(home, { recursive: true, force: true });
  }
});

test('public：匿名请求未被拦截（200 返回数据）失败，且不回显响应内容', async () => {
  const { home, cf } = publicFixture();
  try {
    const report = await runDoctor({ phase: 'public', home, nodeVersion: '24.0.0', consoleUrl: 'http://127.0.0.1:1', fetch: fakeFetch({ publicApi: 200 }), tunnelConfigPaths: [cf], deviceToken: 'good' });
    const item = byId(report)['access-blocks-anonymous'];
    assert.equal(item.status, 'fail'); assert.equal(report.exitCode, 1);
    assert.ok(!JSON.stringify(report).includes('leak'));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('public：公网不可达按失败报告；匿名探测不带凭证头', async () => {
  const { home, cf } = publicFixture();
  try {
    const fetch = fakeFetch();
    const down = async (url, init) => { if (new URL(url).hostname === 'console.example.com') throw new Error('ENOTFOUND'); return fetch(url, init); };
    const report = await runDoctor({ phase: 'public', home, nodeVersion: '24.0.0', consoleUrl: 'http://127.0.0.1:1', fetch: down, tunnelConfigPaths: [cf], deviceToken: 'good' });
    assert.equal(byId(report)['public-reachable'].status, 'fail');
    assert.equal(byId(report)['access-blocks-anonymous'].status, 'fail');
    const ok = fakeFetch();
    await runDoctor({ phase: 'public', home, nodeVersion: '24.0.0', consoleUrl: 'http://127.0.0.1:1', fetch: ok, tunnelConfigPaths: [cf], deviceToken: 'good' });
    const anon = ok.calls.filter(c => c.url.startsWith('https://console.example.com') && !c.url.includes('/api/mobile/'));
    assert.ok(anon.length >= 2); assert.ok(anon.every(c => !c.headers['x-device-token'] && !c.headers.authorization));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('public：移动端 API 令牌无效失败，未提供令牌为 skip 且不判失败', async () => {
  const { home, cf } = publicFixture();
  try {
    const bad = await runDoctor({ phase: 'public', home, nodeVersion: '24.0.0', consoleUrl: 'http://127.0.0.1:1', fetch: fakeFetch(), tunnelConfigPaths: [cf], deviceToken: 'bad' });
    assert.equal(byId(bad)['mobile-api'].status, 'fail');
    const none = await runDoctor({ phase: 'public', home, nodeVersion: '24.0.0', consoleUrl: 'http://127.0.0.1:1', fetch: fakeFetch(), tunnelConfigPaths: [cf] });
    assert.equal(byId(none)['mobile-api'].status, 'skip');
    assert.equal(none.exitCode, 0, formatReport(none));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// 纯 Node 可移植目录快照：相对路径 + size + mtimeMs，排序后返回；不依赖 BSD/GNU stat 差异。
function snapshotDir(root) {
  const entries = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) entries.push([path.relative(root, p), st.size, st.mtimeMs]);
    }
  };
  walk(root);
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return entries;
}

test('只读且可重复：连跑两次结果一致，运行目录不被修改', async () => {
  const { home, cf } = publicFixture();
  const snap = () => snapshotDir(home);
  try {
    const opts = { phase: 'public', home, nodeVersion: '24.0.0', consoleUrl: 'http://127.0.0.1:1', tunnelConfigPaths: [cf], deviceToken: 'good' };
    const s0 = snap();
    const a = await runDoctor({ ...opts, fetch: fakeFetch() }); const b = await runDoctor({ ...opts, fetch: fakeFetch() });
    assert.deepEqual(a, b); assert.deepEqual(snap(), s0)
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('CLI：--json 结构稳定，缺内核退出码 1；参数非法退出码 2', async () => {
  const home = makeHome({ kernel: false }); const c = await consoleServer(okConsole);
  try {
    const env = { ...process.env, AGENT_AUTOLOOP_HOME: home, AUTOLOOP_CONSOLE_URL: c.url };
    const r = await new Promise(resolve => execFile(process.execPath, ['scripts/doctor.mjs', '--phase', 'local', '--json'], { env }, (err, stdout) => resolve({ status: err?.code ?? 0, stdout })));
    assert.equal(r.status, 1);
    const parsed = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(parsed), ['phase', 'ok', 'exitCode', 'checks']);
    for (const item of parsed.checks) assert.ok(['id', 'status', 'detail'].every(k => k in item));
    assert.ok(r.stdout.includes(UPSTREAM_URL));
    const bad = await new Promise(resolve => execFile(process.execPath, ['scripts/doctor.mjs', '--phase', 'nope'], { env }, (err, stdout, stderr) => resolve({ status: err?.code, stderr })));
    assert.equal(bad.status, 2); assert.match(bad.stderr, /--phase/);
  } finally { await close(c.server); rmSync(home, { recursive: true, force: true }); }
});

test('doctor 真实探测识别 CodeBuddy ACP session/new 返回 Authentication required 并给出原生终端与沙盒修复提示', async () => {
  const home = makeHome();
  const previousPath = process.env.PATH;
  const previousHome = process.env.HOME;
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  const codebuddy = path.join(bin, 'codebuddy');
  writeFileSync(codebuddy, `#!${process.execPath}
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  let req; try { req = JSON.parse(line); } catch { return; }
  if (req.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, authMethods: [{ id: 'internal', name: 'Login with WeChat' }] } }) + '\\n');
  else if (req.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Authentication required', data: { category: 'auth' } } }) + '\\n');
});
setInterval(() => {}, 1000);
`);
  chmodSync(codebuddy, 0o755);
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ worker: { capacity: 4 }, selectedPlatforms: [{ id: 'codebuddy', model: 'hy4flash-free' }] }));
  writeFileSync(path.join(home, 'rules.json'), JSON.stringify({ agents: { workbuddy: { use: 'console-acp', command: [codebuddy, '--acp', '--permission-mode', 'default', '--model', 'hy4flash-free'], access: 'edit' } }, rules: [route('workbuddy')] }));
  try {
    process.env.PATH = bin;
    process.env.HOME = home;
    clearProbeCache();
    const report = await runDoctor({ phase: 'local', home, nodeVersion: '24.0.0', fetch: readyFetch });
    const item = byId(report)['selected-platform-codebuddy'];
    assert.equal(item.status, 'fail');
    assert.match(item.detail, /尚未登录/);
    assert.match(item.fix, /原生终端.*\/login.*沙盒/);
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('doctor 识别 Easy Code 未登录并提示使用 CLI 登录命令', async () => {
  const home = makeHome();
  const previousPath = process.env.PATH;
  const previousHome = process.env.HOME;
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  const easycode = path.join(bin, 'easycode');
  writeFileSync(easycode, `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('1.1.110'); process.exit(0); }
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  let req; try { req = JSON.parse(line); } catch { return; }
  if (req.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, authMethods: [{ id: 'proxy-auth' }] } }) + '\\n');
  else if (req.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'easy', modes: { availableModes: [{ id: 'default' }], currentModeId: 'yolo' }, models: { availableModels: [{ modelId: 'auto' }], currentModelId: 'auto' } } }) + '\\n');
});
setInterval(() => {}, 1000);
`);
  chmodSync(easycode, 0o755);
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ worker: { capacity: 4 }, selectedPlatforms: [{ id: 'easycode', model: 'auto' }] }));
  writeFileSync(path.join(home, 'rules.json'), JSON.stringify({ agents: { easycode: { name: 'Easy Code', worker: 'w', use: 'console-acp', command: [easycode, '--acp'], access: 'edit' } }, rules: [route('easycode')] }));
  try {
    process.env.PATH = bin;
    process.env.HOME = home;
    clearProbeCache();
    const report = await runDoctor({ phase: 'local', home, nodeVersion: '24.0.0', fetch: readyFetch });
    const item = byId(report)['selected-platform-easycode'];
    assert.equal(item.status, 'fail');
    assert.match(item.detail, /尚未登录/);
    assert.match(item.fix, /easycode --login-browser/);
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});
