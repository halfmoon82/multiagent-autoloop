// 仅使用独立 launchd 标签、临时端口、临时假 Hub 与两份合成发布包。
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { digest } from '../src/console-recovery.mjs';

if (process.platform !== 'darwin') throw Error('requires macOS');
const base = mkdtempSync(join(process.cwd(), '.recovery-drill-'));
const id = 'net.nomoto.drill.' + randomUUID();
const domain = 'gui/' + process.getuid();
const home = join(base, 'stable');
const plist = join(base, id + '.plist');
const cli = fileURLToPath(new URL('./console-recovery.mjs', import.meta.url));
const node = (...args) => execFileSync(process.execPath, [cli, ...args], { timeout: 15000 });
const launch = (...args) => execFileSync('/bin/launchctl', args, { timeout: 30000, stdio: 'pipe' });
const state = () => JSON.parse(readFileSync(join(home, 'state.json')));
const hub = createServer((req, res) => res.end(JSON.stringify({ ok: true, runs: [] })));
async function wait(check, ms) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await check()) return Date.now() - start;
    await sleep(250);
  }
  throw Error('drill timeout');
}
function fixture(version, bad = false, name = 'nomoto') {
  const dir = join(base, version);
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  const files = Object.entries({
    'package.json': JSON.stringify({ name, version }), 'package-lock.json':'{}',
    'scripts/start.mjs': bad ? 'process.exit(1)' : `
      import { createServer } from 'node:http';
      createServer((req, res) => res.end(JSON.stringify(req.url.endsWith('sessions') ? [] :
        { version: '${version}', maxSessions: 6, runs: [] }))).listen(+process.env.AUTOLOOP_CONSOLE_PORT,'127.0.0.1');`
  }).map(([path, data]) => {
    writeFileSync(join(dir, path), data);
    return { path, size: Buffer.byteLength(data), sha256: digest(data) };
  });
  const data = JSON.stringify({ name, version, files });
  writeFileSync(join(dir, 'manifest.json'), data);
  return [dir, digest(data)];
}
try {
  hub.listen(0, '127.0.0.1');
  await once(hub, 'listening');
  const temp = createServer().listen(0, '127.0.0.1');
  await once(temp, 'listening');
  const port = temp.address().port;
  temp.close();
  const [dir, hash] = fixture('1.0.0', false, 'multiagent-autoloop');
  writeFileSync(join(base,'config.json'), JSON.stringify({url: 'http://127.0.0.1:' + hub.address().port, owner:'fixture'}));
  const unit = { Label:id, ProgramArguments:[process.execPath, join(dir,'scripts/start.mjs')],
    EnvironmentVariables:{AGENT_AUTOLOOP_HOME:base,AUTOLOOP_CONSOLE_PORT:String(port)},
    RunAtLoad:true, KeepAlive:true, WorkingDirectory:dir };
  writeFileSync(plist, execFileSync('/usr/bin/plutil',['-convert','xml1','-o','-','-'],{ input:JSON.stringify(unit) }));
  const live = async version => {
    try { return (await (await fetch('http://127.0.0.1:' + port, { signal:AbortSignal.timeout(1000) })).json()).version === version; }
    catch { return false; }
  };
  launch('bootstrap', domain, plist);
  await wait(() => live('1.0.0'), 15000);
  node('install',home,plist,hash);
  console.log('migrate ms', await wait(() => state().phase === 'ready', 50000));
  const start = Date.now();
  launch('kickstart','-k',domain+'/'+id);
  await wait(() => live('1.0.0'), 30000);
  console.log('restart ms',Date.now() - start);
  node('upgrade',home,...fixture('1.1.0'));
  console.log('upgrade ms',await wait(async () => state().phase === 'upgraded' && await live('1.1.0'), 50000));
  node('upgrade',home,...fixture('1.2.0',true));
  console.log('rollback ms',await wait(async () => state().phase === 'rolled-back' && await live('1.1.0'), 90000));
  node('pause',home);
  launch('bootout',domain+'/'+id);
  await sleep(12000);
  if (await live('1.1.0') || state().failures) throw Error('pause ignored');
  console.log('intentional stop respected');
  node('resume',home);
  console.log('registration ms',await wait(async () => state().phase === 'recovered' && await live('1.1.0'), 120000));
} catch (error) {
  if (existsSync(join(home,'events.jsonl'))) console.error(readFileSync(join(home,'events.jsonl'),'utf8').slice(-900));
  throw error;
} finally {
  hub.close();
  for (const name of [id+'.recovery', id]) {
    const unit = domain+'/'+name;
    try { launch('bootout',unit); } catch {}
    await wait(() => {
      try { launch('print',unit); return false; }
      catch (e) { return e.stderr?.toString().includes('Could not find service'); }
    },15000);
  }
  rmSync(base,{recursive:true,force:true});
}
