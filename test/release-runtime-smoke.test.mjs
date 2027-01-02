import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildRelease, streamFileSha256Sync } from '../scripts/release.mjs';

test('real tarball contains runtime dependencies, mobile assets and portable contracts', { timeout: 180000 }, t => {
  const root = resolve('.');
  const dir = mkdtempSync(join(root, '.release-smoke-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = buildRelease({ sourceRoot: root, outDir: join(dir, 'release'), tarball: true, sha256sums: true });
  const unpack = spawnSync('tar', ['-xzf', result.tarball, '-C', dir], { encoding: 'utf8' });
  assert.equal(unpack.status, 0, unpack.stderr);
  const pkg = join(dir, `${result.manifest.name}-${result.manifest.version}`);
  const manifest = JSON.parse(readFileSync(join(pkg, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest, result.manifest);
  for (const file of manifest.files) {
    const expected = { sha256: file.sha256, size: file.size };
    assert.deepEqual(streamFileSha256Sync(join(pkg, file.path)), expected, file.path);
    assert.deepEqual(streamFileSha256Sync(join(root, file.path)), expected, file.path);
  }
  const sums = readFileSync(result.sha256sums, 'utf8');
  assert.ok(sums.includes(`${streamFileSha256Sync(result.tarball).sha256}  release.tar.gz\n`));
  assert.ok(sums.includes(`${streamFileSha256Sync(join(pkg, 'manifest.json')).sha256}  manifest.json\n`));
  for (const file of [
    'mobile/src/features/notifications/index.mjs', 'mobile/app/www/index.html', 'docs/install/portable-agent-contract.md',
    'src/plugins/notebooklm/server.mjs', 'src/plugins/notebooklm/panel.html', 'src/plugins/notebooklm/cdp-client.mjs',
    'src/plugins/notebooklm/browser-manager.mjs', 'src/plugins/notebooklm/jobs.mjs', 'src/plugins/notebooklm/policy.mjs', 'src/plugins/notebooklm/notebook-page.mjs',
  ]) {
    assert.ok(existsSync(join(pkg, file)), `missing ${file}`);
  }
  // 剥离外层 npm run 注入的 npm_config_allow_scripts，避免子进程 npm ci 误判项目级 --allow-scripts（EALLOWSCRIPTS）。
  const installEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'npm_config_allow_scripts'));
  const install = spawnSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: pkg, encoding: 'utf8', timeout: 150000, env: { ...installEnv, npm_config_cache: process.env.npm_config_cache || join(dir, 'npm-cache') } });
  assert.equal(install.status, 0, install.stderr);
  const imports = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./src/server.mjs'); await import('./src/notifier.mjs')"], { cwd: pkg, encoding: 'utf8' });
  assert.equal(imports.status, 0, imports.stderr);
  const smoke = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import http from 'node:http';
    import { createConsoleServer } from './src/server.mjs';
    import { handleToolCall } from './src/mcp/hub-tools.mjs';
    import { buildSchedulingPrompt } from './src/scheduling-session.mjs';
    import { existsSync } from 'node:fs';
    const hub = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ seq: 1, lines: [], runs: [], cards: [] })); });
    await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
    const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:' + hub.address().port, ownerKey: 'test' }, false);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/state');
    if (!response.ok || (await response.json()).seq !== 1) throw new Error('API smoke failed');
    const doc = await handleToolCall('read_console_doc', { path: 'docs/install/portable-agent-contract.md' });
    if (!doc.content.includes('Portable agent contract')) throw new Error('portable contract missing');
    const prompt = buildSchedulingPrompt({ project: process.cwd() });
    for (const match of prompt.matchAll(/^- ([A-Za-z0-9_./-]+\\.md) /gm)) {
      if (!existsSync(match[1])) throw new Error('prompt requires absent document: ' + match[1]);
    }
    server.close(); hub.close();
  `], { cwd: pkg, encoding: 'utf8', timeout: 15000 });
  assert.equal(smoke.status, 0, smoke.stderr);
  // 安全重启救援 CLI 在解包后的发布物里可独立运行（依赖闭包完整；只跑只读 status，不碰任何服务）。
  const home = join(dir, 'home');
  spawnSync('mkdir', ['-p', home]);
  spawnSync(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(join(home, 'config.json'))}, JSON.stringify({ url: 'http://127.0.0.1:9', owner: 'x' }))`]);
  const rescue = spawnSync(process.execPath, ['scripts/service-restart.mjs', 'status', '--operation', '00000000-0000-0000-0000-000000000000'], { cwd: pkg, encoding: 'utf8', env: { ...process.env, AGENT_AUTOLOOP_HOME: home } });
  assert.equal(rescue.status, 1, rescue.stderr);
  assert.match(rescue.stderr, /没有这个重启操作/);
  assert.ok(existsSync(join(pkg, 'public/service-restart.mjs')));
  // 内置 NotebookLM 插件在发布物里不依赖 @playwright/test 等 devDependencies 即可完成 stdio 握手。
  const nbHandshake = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process';
    const child = spawn(process.execPath, ['src/plugins/notebooklm/server.mjs'], { cwd: process.cwd(), env: { PATH: process.env.PATH || '', NOTEBOOKLM_DATA_DIR: ${JSON.stringify(join(dir, 'nb-smoke-data'))} }, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = ''; const pending = new Map(); let seq = 1;
    child.stdout.on('data', c => { buf += c; let i; while ((i = buf.indexOf('\\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); pending.get(m.id)?.(m); } catch {} } });
    const rpc = (method, params) => new Promise(r => { const id = seq++; pending.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n'); });
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
    if (!init.result?.capabilities?.tools) throw new Error('notebooklm initialize failed');
    const list = await rpc('tools/list', {});
    if (list.result.tools.length < 12) throw new Error('notebooklm tools missing');
    const state = await rpc('tools/call', { name: 'notebooklm_panel_state', arguments: {} });
    if (state.result?.structuredContent?.consentGiven !== false) throw new Error('notebooklm default consent should be false');
    child.stdin.end();
  `], { cwd: pkg, encoding: 'utf8', timeout: 15000 });
  assert.equal(nbHandshake.status, 0, nbHandshake.stderr);
});
