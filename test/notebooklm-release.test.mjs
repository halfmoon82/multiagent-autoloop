import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildRelease } from '../scripts/release.mjs';

test('release tarball under npm ci --omit=dev runs NotebookLM stdio MCP without devDependencies', { timeout: 180000 }, t => {
  const root = process.cwd();
  const dir = mkdtempSync(path.join(root, '.release-nb-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const built = buildRelease({ sourceRoot: root, outDir: path.join(dir, 'release'), tarball: true });
  const unpack = spawnSync('tar', ['-xzf', built.tarball, '-C', dir], { encoding: 'utf8' });
  assert.equal(unpack.status, 0, unpack.stderr);
  const pkg = path.join(dir, `${built.manifest.name}-${built.manifest.version}`);

  // 隔离开发者全局 ~/.npmrc（如 allow-scripts 配置在部分 npm 11 版本会与 --ignore-scripts 冲突），同时保留 registry 以复用缓存。
  const registryProbe = spawnSync('npm', ['config', 'get', 'registry'], { encoding: 'utf8' });
  const registry = registryProbe.status === 0 && registryProbe.stdout.trim().startsWith('http') ? registryProbe.stdout.trim() : 'https://registry.npmjs.org/';
  const cleanNpmrc = path.join(dir, 'clean-user.npmrc');
  writeFileSync(cleanNpmrc, `registry=${registry}\n`);
  // 外层 npm run test 会把用户级 allow-scripts 注入 npm_config_allow_scripts；子进程 npm ci 在部分 npm 版本会因此报 EALLOWSCRIPTS，剥离该继承键。
  const npmEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'npm_config_allow_scripts'));
  const install = spawnSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--userconfig', cleanNpmrc], { cwd: pkg, encoding: 'utf8', timeout: 150000, env: npmEnv });
  assert.equal(install.status, 0, install.stderr);
  assert.equal(existsSync(path.join(pkg, 'node_modules', '@playwright', 'test')), false, '@playwright/test must not be installed under --omit=dev');

  for (const rel of ['server.mjs', 'panel.html', 'cdp-client.mjs', 'browser-manager.mjs', 'jobs.mjs', 'notebook-page.mjs', 'policy.mjs']) {
    assert.ok(existsSync(path.join(pkg, 'src/plugins/notebooklm', rel)), `missing ${rel}`);
  }

  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process';
    const child = spawn(process.execPath, ['src/plugins/notebooklm/server.mjs'], { cwd: process.cwd(), env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '', NOTEBOOKLM_DATA_DIR: ${JSON.stringify(path.join(dir, 'prod-data'))} }, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = ''; const pending = new Map(); let seq = 1;
    child.stdout.on('data', c => { buf += c; let i; while ((i = buf.indexOf('\\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); pending.get(m.id)?.(m); pending.delete(m.id); } catch {} } });
    const rpc = (method, params) => new Promise(r => { const id = seq++; pending.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n'); });
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'omit-dev-test', version: '1' } });
    const list = await rpc('tools/list', {});
    if (list.result.tools.some(t => t._meta?.ui?.visibility?.includes('app') && t._meta?.ui?.visibility?.includes('model') && t.name.startsWith('notebooklm_source'))) throw new Error('source_qa leaked to app');
    const t0 = Date.now();
    const read = await rpc('resources/read', { uri: 'ui://notebooklm/panel' });
    if (!read.result.contents[0].text.includes('NotebookLM 研究助手')) throw new Error('panel html missing');
    const st = await rpc('tools/call', { name: 'notebooklm_panel_state', arguments: {} });
    if (Date.now() - t0 > 3000) throw new Error('fast tools exceeded 3s');
    if (st.result.structuredContent.consentGiven !== false) throw new Error('consent default wrong');
    child.stdin.end();
  `], { cwd: pkg, encoding: 'utf8', timeout: 15000, env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '' } });
  assert.equal(probe.status, 0, probe.stderr);
});
