import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prepareSessionCodexHome } from '../src/session-codex-home.mjs';
import { buildSessionWiring } from '../src/plugins/billion-context/wiring.mjs';
import { applyCodexHomeConfig } from '../src/plugins/billion-context/codex.mjs';

const config = { installed: true, enabled: true, applyToUserSessions: true };
function fixture(t, text = '') {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-proxy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.toml'), text);
  const home = prepareSessionCodexHome({ targetDir: path.join(root, 'session'), userCodexHome: root });
  return { home, env: { CODEX_HOME: home } };
}
const wire = env => buildSessionWiring({ host: 'codex', config, sessionKind: 'userSession',
  proxyHealth: { status: 'healthy' }, proxyInfo: { port: 18787, sessionId: 'repeat-session' }, baseEnv: env });

test('repeated sync/live Codex wiring preserves the same session and provider headers', t => {
  const { env, home } = fixture(t, 'model_provider="relay"\n[model_providers.relay]\nname="Relay"\nbase_url="https://relay.example/v1"\nenv_key="RELAY_KEY"\n[model_providers.relay.http_headers]\n"X-Tenant"="tenant"\n');
  const original = readFileSync(path.join(home, 'config.toml'), 'utf8');
  const first = wire(env);
  assert.equal(first.wired, true);
  assert.equal(readFileSync(path.join(home, 'config.toml'), 'utf8'), original, 'a health snapshot must not mutate config');
  applyCodexHomeConfig(first.codexConfig);
  const before = readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.equal(wire(env).wired, true);
  assert.equal(readFileSync(path.join(home, 'config.toml'), 'utf8'), before);
  assert.match(before, /"X-Tenant"="tenant"/);
  assert.equal((before.match(/x-acp-session/g) || []).length, 1);
});

test('default OpenAI provider degrades to direct instead of overriding the built-in provider', t => {
  const { env, home } = fixture(t);
  const before = readFileSync(path.join(home, 'config.toml'), 'utf8');
  const result = wire(env);
  assert.equal(result.wired, false);
  assert.equal(result.degraded, true);
  assert.match(result.degradedReason, /Codex.*降级直连/);
  assert.equal(result.codexConfig, undefined);
  assert.equal(readFileSync(path.join(home, 'config.toml'), 'utf8'), before);
});

test('config changed after health resolution is preserved instead of applying a stale plan', t => {
  const { env, home } = fixture(t, 'model_provider="relay"\n[model_providers.relay]\nbase_url="https://relay.example/v1"\n');
  const result = wire(env);
  const file = path.join(home, 'config.toml');
  const changed = readFileSync(file, 'utf8') + '\n# concurrent change\n';
  writeFileSync(file, changed);
  assert.throws(() => applyCodexHomeConfig(result.codexConfig), /已变化/);
  assert.equal(readFileSync(file, 'utf8'), changed);
});

test('Codex cannot claim wiring without a dedicated config or with ambiguous provider overrides', t => {
  assert.equal(wire({}).wired, false);
  for (const text of ['model_provider="missing"', 'model_provider="relay"\n[model_providers.relay]\nbase_url="invalid"']) {
    const { env, home } = fixture(t, text);
    const before = readFileSync(path.join(home, 'config.toml'), 'utf8');
    const result = wire(env);
    assert.equal(result.wired, false);
    assert.equal(result.degraded, true);
    assert.deepEqual(result.env, env);
    assert.match(result.degradedReason, /Codex/);
    assert.equal(readFileSync(path.join(home, 'config.toml'), 'utf8'), before);
  }
  const { env, home } = fixture(t);
  const before = readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.equal(wire({ ...env, CODEX_CONFIG: '{"model_provider":"elsewhere"}' }).wired, false);
  assert.equal(readFileSync(path.join(home, 'config.toml'), 'utf8'), before);
});

test('Codex wiring registers the bili MCP tools surface so the session has the compress tool', t => {
  const { env, home } = fixture(t, 'model_provider="relay"\n[model_providers.relay]\nname="Relay"\nbase_url="https://relay.example/v1"\nenv_key="RELAY_KEY"\n');
  const script = '/opt/plugins/billion-context/node_modules/billion-context/dist/mcp.js';
  const build = () => buildSessionWiring({ host: 'codex', config, sessionKind: 'userSession', proxyHealth: { status: 'healthy' },
    proxyInfo: { port: 18787, sessionId: 'mcp-session' }, baseEnv: env, mcpScriptPath: script });
  const first = build();
  assert.equal(first.wired, true);
  applyCodexHomeConfig(first.codexConfig);
  const text = readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.match(text, /\[mcp_servers\.bili\]/);
  assert.ok(text.includes(script), 'MCP 工具面脚本路径必须写入');
  assert.match(text, /\[mcp_servers\.bili\.env\]/);
  assert.match(text, /"?BILI_MCP_PROXY"? = "http:\/\/127\.0\.0\.1:18787"/);
  // 同会话再次接线不得重复堆叠 MCP 段
  applyCodexHomeConfig(build().codexConfig);
  assert.equal((readFileSync(path.join(home, 'config.toml'), 'utf8').match(/\[mcp_servers\.bili\]/g) || []).length, 1);
});
