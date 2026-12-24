// Copied into an empty test runtime. Implements only init, draft checking and a read-only Hub.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const root = process.env.AGENT_AUTOLOOP_HOME;
assert.equal(root, join(process.env.HOME, 'runtime'));
const [action, ...args] = process.argv.slice(2);
const address = `127.0.0.1:${process.env.NOMOTO_HUB_PORT}`;
const write = (file, value) => writeFileSync(join(root, file), JSON.stringify(value), { flag: 'wx' });
if (action === 'init') {
  const program = join(process.env.HOME, 'codex.exe');
  assert.deepEqual(args, ['--no-service', '--port', process.env.NOMOTO_HUB_PORT, '--command', `"${program}" exec {prompt}`]);
  write('config.json', {
    url: `http://${address}`, hub: { listen: address }, owner: 'fixture-owner-secret',
    worker: { name: 'local', key: 'fixture-worker-secret' }, source: { name: 'console', key: 'fixture-source-secret' },
  });
  write('rules.json', {
    sources: { console: {} }, rules: [],
    agents: { agent: { worker: 'local', use: 'command', command: [program, 'exec', '{prompt}'] } },
  });
} else if (action === 'check') {
  const draft = JSON.parse(readFileSync(args[0], 'utf8'));
  assert.ok(draft.agents['sched-action'] && draft.rules.length >= 2);
} else {
  assert.equal(action, 'up');
  write('up.pid', process.pid);
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/healthz') return res.end('{}');
    if (req.method === 'GET' && req.url === '/v1/state' && req.headers.authorization === 'Bearer fixture-owner-secret') {
      return res.end(JSON.stringify({
        now: new Date().toISOString(), seq: 1, totals: {}, lines: [], runs: [], cards: [], timers: [], channels: [],
        agents: [{ id: 'fixture-agent', name: 'Fixture', worker: 'local', online: true }],
      }));
    }
    res.writeHead(404).end('{}');
  });
  server.listen(Number(process.env.NOMOTO_HUB_PORT), '127.0.0.1');
  process.once('SIGINT', () => server.close(() => process.exit(0)));
}
