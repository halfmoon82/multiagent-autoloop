// 夹具：独立执行者。用真实 runRestart，假监管 = 杀掉目标进程组后重新拉起假服务。
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runRestart } from '../../../src/service-restart.mjs';

const [root, operationId, port] = process.argv.slice(2);
const service = fileURLToPath(new URL('./fake-service.mjs', import.meta.url));
const pgid = pid => Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim());
const currentPid = () => Number(readFileSync(`${root}/service.pid`, 'utf8'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

await runRestart({
  root,
  operationId,
  deps: {
    escapeEvidence: async record => pgid(process.pid) !== pgid(record.identity.pid) ? { ok: true, detail: 'separate process group' } : { ok: false, reason: 'same process group' },
    preflight: async () => ({ ok: true, identity: { target: 'console', kind: 'fixture', pid: currentPid(), unit: 'fixture-group' } }),
    restart: async identity => {
      try { process.kill(-identity.pid, 'SIGKILL'); } catch { /* already gone */ }
      await sleep(200);
      spawn(process.execPath, [service, port, root, 'safe'], { detached: true, stdio: 'ignore' }).unref();
    },
    verify: async (target, old) => {
      for (let i = 0; i < 100; i++) {
        const pid = currentPid();
        const ok = pid !== old.pid && await fetch(`http://127.0.0.1:${port}/`).then(r => r.ok, () => false);
        if (ok) return { ok: true, pid, detail: 'fixture healthy' };
        await sleep(50);
      }
      return { ok: false, reason: 'timeout' };
    },
  },
});
