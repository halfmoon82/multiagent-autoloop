import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { validateReleaseNotes } from '../scripts/lib/oss-release-mirror.mjs';
import { buildRelease } from '../scripts/release.mjs';

test('real tarball contains runtime dependencies, mobile assets and portable contracts', { timeout: 180000 }, t => {
  const root = resolve('.');
  const stagingRoot = join(root, '.release-staging');
  mkdirSync(stagingRoot, { recursive: true });
  const dir = mkdtempSync(join(stagingRoot, 'smoke-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = buildRelease({
    sourceRoot: root,
    outDir: join(dir, 'release'),
    tarball: true,
    sha256sums: true,
    releaseNotes: true,
    previousTag: 'v2.4.1',
  });
  assert.equal(result.manifest.version, '2.4.2');
  assert.equal(existsSync(result.sha256sums), true);
  assert.equal(existsSync(result.releaseNotes), true);
  const validated = validateReleaseNotes(readFileSync(result.releaseNotes, 'utf8'), { tag: 'v2.4.2', previousTag: 'v2.4.1' });
  assert.equal(validated.sha256, result.notesSha256);
  const sumsText = readFileSync(result.sha256sums, 'utf8');
  const tarSha = createHash('sha256').update(readFileSync(result.tarball)).digest('hex');
  assert.match(sumsText, new RegExp(`^${tarSha}  release\\.tar\\.gz$`, 'm'));
  assert.match(sumsText, new RegExp(`^${result.manifestSha256}  manifest\\.json$`, 'm'));
  const unpack = spawnSync('tar', ['-xzf', result.tarball, '-C', dir], { encoding: 'utf8' });
  assert.equal(unpack.status, 0, unpack.stderr);
  const pkg = join(dir, `${result.manifest.name}-${result.manifest.version}`);
  for (const file of ['mobile/src/features/notifications/index.mjs', 'mobile/app/www/index.html', 'docs/install/portable-agent-contract.md']) {
    assert.ok(existsSync(join(pkg, file)), `missing ${file}`);
  }
  const install = spawnSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: pkg, encoding: 'utf8', timeout: 150000, env: { ...process.env, npm_config_cache: process.env.npm_config_cache || join(dir, 'npm-cache') } });
  assert.equal(install.status, 0, install.stderr);
  const imports = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./src/server.mjs'); await import('./src/notifier.mjs')"], { cwd: pkg, encoding: 'utf8' });
  assert.equal(imports.status, 0, imports.stderr);
  const smoke = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import http from 'node:http';
    import { createConsoleServer } from './src/server.mjs';
    import { handleToolCall } from './src/mcp/hub-tools.mjs';
    import { buildSchedulingPrompt } from './src/scheduling-session.mjs';
    import { readConsoleVersion } from './src/update-check.mjs';
    import { OFFICIAL_VPN_RELAY_ORIGIN } from './src/app-vpn.mjs';
    import { createCardRouting } from './src/card-routing.mjs';
    import { existsSync } from 'node:fs';
    import { resolve } from 'node:path';
    if (readConsoleVersion(resolve('package.json')) !== '2.4.2') throw new Error('unpacked console version mismatch');
    if (OFFICIAL_VPN_RELAY_ORIGIN !== 'https://relay.westatement.cn') throw new Error('missing 2.4.2 official relay constant');
    if (typeof createCardRouting !== 'function') throw new Error('missing 2.4.2 card routing module');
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
});
