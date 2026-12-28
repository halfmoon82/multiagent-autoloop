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

test('default OpenAI provider applies the proxy and header without changing auth policy', t => {
  const { env, home } = fixture(t);
  const result = wire(env);
  assert.equal(result.wired, true);
  applyCodexHomeConfig(result.codexConfig);
  const text = readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.match(text, /\[model_providers.openai\]/);
  assert.match(text, /base_url = "http:\/\/127\.0\.0\.1:18787\/bili\/https:\/\/api.openai.com\/v1"/);
  assert.match(text, /"x-acp-session" = "repeat-session"/);
  assert.match(text, /requires_openai_auth = true/);
  assert.match(text, /^approval_policy = "on-request"$/m);
});

test('config changed after health resolution is preserved instead of applying a stale plan', t => {
  const { env, home } = fixture(t);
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
