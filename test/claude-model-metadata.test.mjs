import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readClaudeModels } from '../scripts/probe-claude-models.mjs';
import { probeAcpMetadata } from '../src/acp-probe.mjs';
import { metadataModels } from '../src/model-catalog.mjs';

for (const fail of [false, true]) {
  test(`SDK metadata ${fail ? 'failure' : 'success'} closes the query and releases empty input`, async () => {
    const rows = [{ value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5-5' }];
    let pendingInput;
    let closed = false;
    let receivedInput = false;
    const query = ({ prompt, options }) => {
      assert.deepEqual(options, { pathToClaudeCodeExecutable: '/registered/claude', permissionMode: 'plan', allowedTools: [], persistSession: false });
      pendingInput = prompt.next().then(value => { receivedInput = true; return value; });
      return {
        async supportedModels() {
          await delay(10);
          assert.equal(receivedInput, false, 'input stays open without sending a message');
          if (fail) throw new Error('metadata unavailable');
          return rows;
        },
        close() { closed = true; assert.equal(receivedInput, false, 'close before releasing input'); },
      };
    };
    const result = readClaudeModels(query, '/registered/claude');
    if (fail) await assert.rejects(result, /metadata unavailable/);
    else assert.equal(await result, rows);
    assert.equal(closed, true);
    assert.deepEqual(await pendingInput, { done: true, value: undefined });
  });
}

test('SDK alias-only rows retain unknown exact versions even with versioned display names', () => {
  assert.deepEqual(metadataModels({ sdkModels: [{ value: 'sonnet', displayName: 'Sonnet5.5', description: 'Sonnet 5.5' }] })
    .map(row => row.id), ['sonnet']);
});

test('SDK resolved mappings preserve all reported exact IDs and prefer named ACP labels', () => {
  const aliases = [['opus', 'Opus5.5', 'claude-opus-5-5'], ['sonnet', 'Sonnet5.5', 'claude-sonnet-5-5'],
    ['haiku', 'Haiku5.5', 'claude-haiku-5-5'], ['fable', 'Fable5.2', 'claude-fable-5-2']];
  const models = metadataModels({
    configOptions: [{ category: 'model', options: aliases.map(([value, name]) => ({ value, name })) }],
    sdkModels: [{ value: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-opus-5-5' },
      ...aliases.map(([value, , resolvedModel]) => ({ value, displayName: value, resolvedModel }))],
  });
  for (const [alias, label, id] of aliases) {
    assert.equal(models.find(model => model.id === alias).label, label);
    assert.equal(models.find(model => model.id === id).label, label);
    assert.equal(models.find(model => model.id === id).support, 'reported');
  }
});

test('SDK metadata subprocess is asynchronous, cached, and deduplicated without claiming ACP or login', async () => {
  const rows = [{ value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5-5' }];
  const command = [process.execPath, '-e', `setTimeout(() => console.log(JSON.stringify({sdkModels:${JSON.stringify(rows)}})),50); setInterval(()=>{},1000);`];
  let ticked = false;
  const timer = setTimeout(() => { ticked = true; }, 10);
  try {
    const a = probeAcpMetadata(command, { format: 'claude-sdk' });
    const b = probeAcpMetadata(command, { format: 'claude-sdk' });
    assert.equal(a, b);
    const metadata = await a;
    assert.equal(ticked, true);
    assert.deepEqual(metadata, { sessionAdapter: 'unknown', session: { sdkModels: rows } });
    assert.equal(await probeAcpMetadata(command, { format: 'claude-sdk' }), metadata);
  } finally { clearTimeout(timer); }
});

const alive = pid => {
  try {
    process.kill(pid, 0);
    return !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch { return false; }
};

for (const mode of ['success', 'timeout', 'exit']) {
  test(`SDK metadata ${mode} cleans the helper and signal-resistant descendants`, { skip: process.platform === 'win32' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sdk-lifecycle-'));
    const pidFile = path.join(root, 'pids.json');
    let pids = [];
    try {
      const code = `const { spawn } = require('node:child_process');
        const descendant = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setInterval(()=>{},1000)'], { stdio: 'ignore' });
        process.on('SIGTERM', () => {});
        require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, descendant.pid]));
        ${mode === 'success' ? 'setTimeout(() => console.log(JSON.stringify({sdkModels:[{value:"sonnet",resolvedModel:"claude-sonnet-5-5"}]})),100);' : ''}
        ${mode === 'exit' ? 'setTimeout(() => process.exit(1),100);' : ''}
        setInterval(()=>{},1000);`;
      const result = await probeAcpMetadata([process.execPath, '-e', code], { format: 'claude-sdk', timeoutMs: 400 });
      assert.equal(result.sessionAdapter, 'unknown');
      assert.equal(Boolean(result.session), mode === 'success');
      pids = JSON.parse(readFileSync(pidFile, 'utf8'));
      for (let i = 0; i < 40 && pids.some(alive); i++) await delay(25);
      assert.deepEqual(pids.map(alive), [false, false]);
    } finally {
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      rmSync(root, { recursive: true, force: true });
    }
  });
}
