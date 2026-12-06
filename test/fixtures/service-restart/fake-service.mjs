// 夹具：假「控制台」服务，自身所在进程组模拟监管任务（停止时整组被杀，正如 launchd 清理 job）。
// 用法：node fake-service.mjs <port> <root> naive|safe
// naive：在宿主内顺序「停止 → 拉起」，停止一步就杀掉自己，永远到不了拉起（复现事故）。
// safe：经共用内核交接给脱离进程组的独立执行者。
import http from 'node:http';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRestartManager, readRecord } from '../../../src/service-restart.mjs';

const [port, root, mode] = process.argv.slice(2);
const here = fileURLToPath(new URL('.', import.meta.url));
writeFileSync(`${root}/service.pid`, String(process.pid));

const manager = createRestartManager({
  root,
  preflight: async () => ({ ok: true, identity: { target: 'console', kind: 'fixture', pid: process.pid, unit: 'fixture-group' } }),
  handoff: async record => {
    spawn(process.execPath, [`${here}/executor.mjs`, root, record.operationId, port], { detached: true, stdio: 'ignore' }).unref();
    for (let i = 0; i < 100; i++) {
      if ((await readRecord(root, record.operationId))?.phase !== 'handoff') return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('handoff not confirmed');
  },
});

http.createServer(async (req, res) => {
  if (req.url !== '/restart') return res.end('ok');
  if (mode === 'naive') {
    res.end('{}');
    process.kill(-process.pid, 'SIGKILL');
    spawn(process.execPath, [fileURLToPath(import.meta.url), port, root, mode], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  const record = await manager.start({ target: 'console', requestId: 'fixture-1' });
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(record));
}).listen(Number(port), '127.0.0.1');
