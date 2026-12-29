import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import * as platforms from '../src/platform-models.mjs';
import { probeAcp, probeAcpMetadata } from '../src/acp-probe.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { listen, close } from './helpers.mjs';

const script = fileURLToPath(new URL('../scripts/probe-acp.mjs', import.meta.url));
function probe(command) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [script], { timeout: 8000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(JSON.parse(stdout).sessionAdapter);
    });
    child.stdin.end(JSON.stringify(command));
  });
}
function probeMetadata(command) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [script], { timeout: 8000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(JSON.parse(stdout));
    });
    child.stdin.end(JSON.stringify({ command, metadata: true }));
  });
}
const alive = pid => {
  try {
    process.kill(pid, 0);
    return !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch { return false; }
};

test('ACP keeps input open until an asynchronous SDK initialize response arrives', async () => {
  const code = `import { agent, methods, ndJsonStream } from '@agentclientprotocol/sdk';
    import { Readable, Writable } from 'node:stream';
    const connection = agent({ name: 'fixture' }).onRequest(methods.agent.initialize, async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
    connection.closed.then(() => process.exit(0));`;
  assert.equal(await probe([process.execPath, '--input-type=module', '-e', code]), 'verified-acp');
});

test('ACP probes accept initialization slower than five seconds', { timeout: 25000 }, async () => {
  const code = `process.stdin.on('data', chunk => { const r = JSON.parse(chunk); setTimeout(() => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:r.id === 1 ? {protocolVersion:1} : {sessionId:'test'}})+'\\n'), r.id === 1 ? 5200 : 0); }); setInterval(() => {}, 1000);`;
  const command = [process.execPath, '-e', code];
  const [simple, metadata] = await Promise.all([probeAcp(command), probeAcpMetadata(command, { fresh: true })]);
  assert.equal(simple, 'verified-acp');
  assert.equal(metadata.sessionAdapter, 'verified-acp');
  assert.equal(metadata.session.sessionId, 'test');
});

test('ACP metadata reports explicit authentication-required separately from unknown and preserves exact IDs', async () => {
  const secret = 'fixture-auth-secret-do-not-return';
  const command = body => [process.execPath, '-e', `
    let input = '';
    process.stdin.on('data', chunk => {
      input += chunk;
      for (const line of input.split('\\n').slice(0, -1)) {
        const request = JSON.parse(line);
        if (request.method === 'initialize') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result:{protocolVersion:1}})+'\\n');
        else if (request.method === 'session/new') { ${body} }
      }
    });
    setInterval(() => {}, 1000);`];
  const authenticated = await probeMetadata(command(`process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result:{models:{availableModels:[{modelId:'antigravity-exact-1',name:'Exact'}]},configOptions:[{id:'mode',category:'mode',currentValue:'safe',options:[{value:'full-access',name:'Full Access'}]}]}})+'\\n');`));
  assert.equal(authenticated.authStatus, 'authenticated');
  assert.equal(authenticated.session.models.availableModels[0].modelId, 'antigravity-exact-1');
  assert.equal(authenticated.session.configOptions[0].options[0].value, 'full-access');
  const unauthenticated = await probeMetadata(command(`process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32000,message:'Authentication required: ${secret}'}})+'\\n');`));
  assert.equal(unauthenticated.authStatus, 'unauthenticated');
  assert.equal(JSON.stringify(unauthenticated).includes(secret), false);
  const unknown = await probeMetadata(command(`process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-1,message:'rejected'}})+'\\n');`));
  assert.equal(unknown.authStatus, 'unknown');
});

test('Easy Code ACP probe does not treat session/new alone as login and checks the local token file', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'easycode-probe-'));
  const home = path.join(root, 'home'); mkdirSync(home);
  const log = path.join(root, 'replies.log');
  const bin = path.join(root, 'easycode');
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let request; try { request = JSON.parse(line); } catch { return; }
  if (request.method === 'initialize') {
    for (const id of [0, 1, 2, 3, 4]) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, method: '_dvcode/host/tokenRate', params: { tokens: 1 } }) + '\\n');
    setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, authMethods: [{ id: 'proxy-auth' }] } }) + '\\n'), 30);
  }
  else if (request.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'easy', modes: { availableModes: [{ id: 'default' }], currentModeId: 'yolo' }, models: { availableModels: [{ modelId: 'auto' }], currentModelId: 'auto' } } }) + '\\n');
  else if (!request.method && request.error) fs.appendFileSync(${JSON.stringify(log)}, String(request.error.code) + '\\n');
});
setInterval(() => {}, 1000);
`);
  chmodSync(bin, 0o755);
  const run = () => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [script], { timeout: 8000, env: { ...process.env, HOME: home } }, (error, stdout) => {
      if (error) reject(error); else resolve(JSON.parse(stdout));
    });
    child.stdin.end(JSON.stringify({ command: [bin, '--acp'], metadata: true }));
  });
  try {
    const missing = await run();
    assert.equal(missing.sessionAdapter, 'verified-acp');
    assert.equal(missing.authStatus, 'unauthenticated');
    assert.equal(missing.session.models.availableModels[0].modelId, 'auto');
    const replies = readFileSync(log, 'utf8').trim().split('\n');
    assert.ok(replies.includes('-32601'), '对方先发 0–4 号请求时必须回 -32601，不能当成 initialize 响应');
    const secret = 'fixture-easycode-token-do-not-return';
    mkdirSync(path.join(home, '.easycode-user'), { recursive: true });
    writeFileSync(path.join(home, '.easycode-user', 'jwt-token.json'), JSON.stringify({ accessToken: secret, expiresAt: Date.now() + 600_000 }));
    const authenticated = await run();
    assert.equal(authenticated.authStatus, 'authenticated');
    assert.equal(JSON.stringify(authenticated).includes(secret), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const mode of ['success', 'timeout', 'metadata-success', 'metadata-timeout']) {
  test(`ACP ${mode} cleans a signal-resistant adapter and its descendants`, { skip: process.platform === 'win32' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'acp-lifecycle-'));
    const pidFile = path.join(root, 'pids.json');
    let pids;
    try {
      const code = `const { spawn } = require('node:child_process');
        const descendant = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setInterval(()=>{},1000)'], { stdio: 'ignore' });
        process.on('SIGTERM', () => {});
        require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, descendant.pid]));
        process.stdin.on('data', chunk => {
          const req = JSON.parse(chunk);
          ${mode === 'success' || mode.startsWith('metadata-') ? `if (req.id === 1) setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }) + '\\n'), 100);` : ''}
          ${mode === 'metadata-success' ? `if (req.id === 2) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { models: { availableModels: [] } } }) + '\\n');` : ''}
        });
        setInterval(() => {}, 1000);`;
      const command = [process.execPath, '-e', code];
      assert.equal(await probe({ command, metadata: mode.startsWith('metadata-'), timeoutMs: 500 }), mode === 'timeout' ? 'unknown' : 'verified-acp');
      pids = JSON.parse(readFileSync(pidFile, 'utf8'));
      for (let i = 0; i < 40 && pids.some(alive); i++) await delay(25);
      assert.deepEqual(pids.map(alive), [false, false]);
    } finally {
      pids ||= JSON.parse(readFileSync(pidFile, 'utf8'));
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('ACP capability probing lets other console callbacks run while initialization waits', async () => {
  const code = `process.stdin.on('data', () => setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }) + '\\n'), 150)); setInterval(() => {}, 1000);`;
  let ticked = false;
  const timer = setTimeout(() => { ticked = true; }, 20);
  try {
    const result = await platforms.defaultProbeAsync({ use: 'acp', command: [process.execPath, '-e', code] });
    assert.equal(result.sessionAdapter, 'verified-acp');
    assert.equal(ticked, true, 'initialization must not block the console event loop');
  } finally { clearTimeout(timer); }
});

test('a slow ACP platform request does not delay another HTTP request', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'acp-http-'));
  const rulesFile = path.join(root, 'rules.json');
  const code = `process.stdin.on('data', () => setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }) + '\\n'), 350)); setInterval(()=>{},1000);`;
  writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { use: 'acp', command: [process.execPath, '-e', code], access: 'read' } }, rules: [] }));
  const server = createConsoleServer({ root, rulesFile, host: '127.0.0.1', hubUrl: 'http://127.0.0.1:1', ownerKey: 'test', projectRoots: [] });
  const url = await listen(server);
  let request;
  try {
    let finished = false;
    request = fetch(`${url}/api/admin/platform-models`).then(async response => { finished = true; return response.json(); });
    await delay(50);
    assert.equal((await fetch(`${url}/api/projects`)).status, 200);
    assert.equal(finished, false, 'unrelated HTTP response must arrive before initialization completes');
    assert.equal((await request).platforms[0].adapterKind, 'verified-acp');
  } finally {
    await request;
    await close(server);
    rmSync(root, { recursive: true, force: true });
  }
});
