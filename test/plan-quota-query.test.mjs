// 套餐额度查询执行层的单元测试；全部离线，使用 127.0.0.1 mock 与临时目录桩脚本。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { splitCommand, queryQuota } from '../src/plan-quota-query.mjs';
import { QuotaError } from '../src/plan-quota-providers.mjs';

// ---------- splitCommand ----------

test('splitCommand: 基础分词、单双引号、反斜杠转义', () => {
  assert.deepEqual(splitCommand('a b c'), ['a', 'b', 'c']);
  assert.deepEqual(splitCommand('  a   b  '), ['a', 'b']);
  assert.deepEqual(splitCommand('a "b c" d'), ['a', 'b c', 'd']);
  assert.deepEqual(splitCommand("a 'b c' d"), ['a', 'b c', 'd']);
  assert.deepEqual(splitCommand('a\\ b c'), ['a b', 'c']);
  assert.deepEqual(splitCommand('a "b\\"c" d'), ['a', 'b"c', 'd']);
  assert.deepEqual(splitCommand(''), []);
  assert.deepEqual(splitCommand('   '), []);
});

// ---------- HTTP 查询 ----------

test('HTTP: 拒绝过大的响应体', async () => {
  const body = JSON.stringify({ code: 0, data: { usages: [{ period: '5h', used_percent: 10 }] }, padding: 'x'.repeat(1024 * 1024) });
  const server = http.createServer((_req, res) => res.end(body));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await assert.rejects(queryQuota({ providerId: 'kimi', key: 'secret' }, {
      env: { AUTOLOOP_QUOTA_KIMI_URL: `http://127.0.0.1:${server.address().port}` },
    }), { code: 'invalid_response' });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('HTTP: 成功路径、超时、401、3xx 不外发密钥', async () => {
  let seen = [];
  const s = http.createServer((r, w) => {
    seen.push([r.url, r.headers.authorization]);
    if (r.url.startsWith('/slow')) return; // 不响应，等超时
    if (r.url.startsWith('/bad')) {
      w.writeHead(401);
      return w.end('forbidden');
    }
    if (r.url.startsWith('/redir')) {
      w.writeHead(302, { location: '/leak' });
      return w.end();
    }
    w.end(JSON.stringify({ code: 0, data: { usages: [{ period: '5h', used_percent: 65, reset_at: null }] } }));
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const u = `http://127.0.0.1:${s.address().port}`;
  const k = { providerId: 'kimi', key: 'sk-secret', baseUrl: null };
  const e = (x) => ({ PATH: '/usr/bin:/bin', AUTOLOOP_QUOTA_KIMI_URL: u + x });

  // 成功
  const ok = await queryQuota(k, { env: e('/p/') });
  assert.equal(ok.periods[0].remaining, 35);
  assert.equal(seen[0][0], '/p/v1/usages');
  assert.equal(seen[0][1], 'Bearer sk-secret');

  // 401
  try {
    await queryQuota(k, { env: e('/bad') });
    assert.fail('should throw');
  } catch (err) {
    assert.ok(err instanceof QuotaError);
    assert.equal(err.code, 'auth_failed');
    assert.equal(err.status, 'error');
    assert.ok(!err.message.includes('sk-secret'));
  }

  // 超时
  try {
    await queryQuota(k, { env: e('/slow'), httpTimeoutMs: 200 });
    assert.fail('should throw');
  } catch (err) {
    assert.equal(err.code, 'timeout');
    assert.equal(err.status, 'error');
  }

  // 3xx 不跟随
  try {
    await queryQuota(k, { env: e('/redir') });
    assert.fail('should throw');
  } catch (err) {
    assert.equal(err.status, 'error');
  }
  assert.ok(!seen.some((x) => x[0] === '/leak'), 'redirect not followed');

  s.closeAllConnections();
  s.close();
});

// ---------- CLI 通用路径 ----------

test('CLI google: 成功、未安装、退出码 2、stderr 未登录、退出码 1、超时', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-'));
  const stub = (n, s) => {
    const f = path.join(d, n);
    fs.writeFileSync(f, s);
    return `${JSON.stringify(process.execPath)} ${JSON.stringify(f)}`;
  };
  const g = (c, o) => queryQuota({ providerId: 'google' }, {
    env: { PATH: '/usr/bin:/bin', KIMI_API_KEY: 'sk-secret', AUTOLOOP_QUOTA_GOOGLE_CMD: c },
    ...o,
  });

  // 成功（环境变量中不应有 KIMI_API_KEY）
  const ok = await g(stub('g.mjs', 'if(process.env.KIMI_API_KEY)process.exit(1);console.log(JSON.stringify({quotas:[{period:"weekly",used_percent:40}]}))'));
  assert.equal(ok.periods[0].remaining, 60);

  // 未安装
  try {
    await g('/nonexistent/agy usage');
    assert.fail('should throw');
  } catch (err) {
    assert.equal(err.code, 'needs-install');
    assert.equal(err.status, 'needs-install');
  }

  // 退出码 2 → needs-login
  try {
    await g(stub('2.mjs', 'process.exit(2)'));
    assert.fail('should throw');
  } catch (err) {
    assert.equal(err.code, 'needs-login');
    assert.equal(err.status, 'needs-login');
  }

  // stderr 未登录
  try {
    await g(stub('l.mjs', 'console.error("Not logged in");process.exit(1)'));
    assert.fail('should throw');
  } catch (err) {
    assert.equal(err.code, 'needs-login');
  }

  // 退出码 1，无登录关键字
  try {
    await g(stub('1.mjs', 'console.error("other error");process.exit(1)'));
    assert.fail('should throw');
  } catch (err) {
    assert.equal(err.code, 'cli_error');
    assert.equal(err.status, 'error');
    assert.ok(!err.message.includes('other error'));
  }

  // 超时
  try {
    await g(stub('h.mjs', 'setInterval(()=>{},1000)'), { cliTimeoutMs: 600 });
    assert.fail('should throw');
  } catch (err) {
    assert.equal(err.code, 'timeout');
    assert.equal(err.status, 'error');
  }

  fs.rmSync(d, { recursive: true });
});

// ---------- aliyun 两套餐 ----------

test('CLI aliyun: 两套餐都成功、部分失败', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-'));
  const stub = (n, s) => {
    const f = path.join(d, n);
    fs.writeFileSync(f, s);
    return `${JSON.stringify(process.execPath)} ${JSON.stringify(f)}`;
  };

  // 都成功
  const al = await queryQuota({ providerId: 'aliyun' }, {
    env: {
      PATH: '/bin',
      AUTOLOOP_QUOTA_ALIYUN_CMD: `${stub('a.mjs', 'console.log(JSON.stringify({plan:process.argv[2],used_percent:55}))')} {plan}`,
    },
  });
  assert.deepEqual(al.periods.map((p) => p.id), ['coding-plan', 'token-plan']);
  assert.equal(al.partialError, null);

  // 一个失败（stub 检测 plan 名）
  const al2 = await queryQuota({ providerId: 'aliyun' }, {
    env: {
      PATH: '/bin',
      AUTOLOOP_QUOTA_ALIYUN_CMD: `${stub('b.mjs', 'if(process.argv[2]==="token-plan")process.exit(1);console.log(JSON.stringify({plan:process.argv[2],used_percent:50}))')} {plan}`,
    },
  });
  assert.equal(al2.periods.length, 1);
  assert.equal(al2.periods[0].id, 'coding-plan');
  assert.ok(al2.partialError);
  assert.ok(al2.partialError.code);
  assert.ok(al2.partialError.message.includes('token-plan'));

  fs.rmSync(d, { recursive: true });
});

// ---------- openai RPC ----------

test('CLI openai: JSON-RPC 成功、错误', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-'));
  const stub = (n, s) => {
    const f = path.join(d, n);
    fs.writeFileSync(f, s);
    return `${JSON.stringify(process.execPath)} ${JSON.stringify(f)}`;
  };

  const rpcScript = 'import rl from "node:readline";rl.createInterface({input:process.stdin}).on("line",l=>{const m=JSON.parse(l);if(m.method==="initialize")console.log(JSON.stringify({id:m.id,result:{}}));if(m.method==="account/rateLimits/read")console.log(JSON.stringify(process.argv[2]?{id:m.id,error:{message:"authentication required"}}:{id:m.id,result:{rateLimits:{primary:{used_percent:65,window:"5h"},secondary:null}}}))})';
  const rpc = stub('r.mjs', rpcScript);
  const o = (c) => queryQuota({ providerId: 'openai' }, {
    env: { PATH: '/bin', AUTOLOOP_QUOTA_OPENAI_CMD: c },
  });

  // 成功
  const ok = await o(rpc);
  assert.equal(ok.periods[0].remaining, 35);

  // RPC error（authentication required → needs-login）
  try {
    await o(rpc + ' x');
    assert.fail('should throw');
  } catch (err) {
    assert.equal(err.code, 'needs-login');
    assert.equal(err.status, 'needs-login');
  }

  // 未安装
  try {
    await o('/nonexistent/codex app-server');
    assert.fail('should throw');
  } catch (err) {
    assert.equal(err.code, 'needs-install');
  }

  fs.rmSync(d, { recursive: true });
});
