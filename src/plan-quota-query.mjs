// 套餐额度查询的执行层：HTTP 与官方 CLI 两种查询方式的统一接口。
// 注意：本文件中的上游返回结构为合成模拟约定，未用官方套餐账号实测；
// 测试一律使用 127.0.0.1 mock 或临时目录里的 node 桩脚本，不访问真实服务商。

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { delimiter, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveExecutable } from './platform-probe.mjs';
import { PROVIDERS, parseQuota, queryBaseUrl, QuotaError } from './plan-quota-providers.mjs';

// 7 个 HTTP 服务商的密钥环境变量名（CLI 查询时不能传给别家 CLI）。
const HTTP_ENV_KEYS = Object.freeze([
  'KIMI_API_KEY',
  'ZHIPU_API_KEY',
  'MINIMAX_API_KEY',
  'XIAOMI_API_KEY',
  'STEPFUN_API_KEY',
  'OPENCODE_API_KEY',
  'OLLAMA_API_KEY',
]);

/**
 * 命令行分词：支持单引号、双引号、反斜杠转义，不经过 shell。
 * @param {string} text 命令行文本
 * @returns {string[]} 分词后的参数数组
 */
export function splitCommand(text) {
  if (typeof text !== 'string') return [];
  const argv = [];
  let current = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  let i = 0;

  while (i < text.length) {
    const char = text[i];

    if (char === '\\' && i + 1 < text.length) {
      // 反斜杠转义：下一个字符原样保留
      current += text[i + 1];
      hasToken = true;
      i += 2;
      continue;
    }

    if (char === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      i++;
      continue;
    }

    if (char === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      i++;
      continue;
    }

    if (/\s/.test(char) && !inSingle && !inDouble) {
      if (hasToken) {
        argv.push(current);
        current = '';
        hasToken = false;
      }
      i++;
      continue;
    }

    current += char;
    hasToken = true;
    i++;
  }

  if (hasToken) {
    argv.push(current);
  }

  return argv;
}

// 登录类 stderr 匹配：CLI 未登录时各种常见文案都归到 needs-login。
const LOGIN_RE = /not\s+(?:logged|signed)\s+in|login\s+required|(?:log|sign)\s*in\b|unauthenticated|authentication\s+required|未登录|请先登录|需要登录/i;

// stdout/stderr 采集上限 1MB，超过即认为异常。
const STREAM_LIMIT = 1024 * 1024;

const needsInstall = () => new QuotaError('needs-install', '没有安装对应命令行', 'needs-install');
const needsLogin = () => new QuotaError('needs-login', '命令行还没有登录', 'needs-login');
const timeoutErr = () => new QuotaError('timeout', '查询超时');
const cliStartErr = () => new QuotaError('cli_error', '命令行无法启动');
const cliExitErr = (code) => new QuotaError('cli_error', `命令行查询失败（退出码 ${code}）`);

// 组装子进程环境：去掉 7 个 http 服务商的密钥（不给别家 CLI），
// 并把 node 自身目录追加到 PATH 末尾（桩脚本可能再调 node）。
function childEnvFrom(env) {
  const childEnv = { ...env };
  for (const key of HTTP_ENV_KEYS) delete childEnv[key];
  const nodeDir = dirname(process.execPath);
  childEnv.PATH = childEnv.PATH ? `${childEnv.PATH}${delimiter}${nodeDir}` : nodeDir;
  return childEnv;
}

// 按命令行启动子进程；argv[0] 不含 '/' 时走 resolveExecutable 解析，找不到抛 needs-install。
function spawnQuotaCli(provider, argv, env) {
  let file = argv[0];
  if (!file) throw cliStartErr();
  if (!file.includes('/')) {
    const resolved = resolveExecutable(file, env);
    if (!resolved) throw needsInstall();
    file = resolved.path;
  }
  const child = spawn(file, argv.slice(1), {
    shell: false,
    cwd: tmpdir(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnvFrom(env),
  });
  // 监听 stdin error，避免子进程提前退出时 EPIPE 崩掉本进程。
  child.stdin.on('error', () => {});
  return child;
}

// 由命令行文本构造 argv 并替换 {plan} 占位。
function buildArgv(provider, plan, env) {
  const override = typeof env?.[provider.cmdEnv] === 'string' ? env[provider.cmdEnv].trim() : '';
  const cmd = override || provider.defaultCmd || '';
  let argv = splitCommand(cmd);
  if (plan != null) {
    argv = argv.map((arg) => (arg.includes('{plan}') ? arg.replaceAll('{plan}', plan) : arg));
  }
  return argv;
}

// 通用 CLI 查询：跑一次命令行，stdout 交给 parseQuota。
function runGenericCli(providerId, plan, env, cliTimeoutMs) {
  return new Promise((resolve, reject) => {
    const provider = PROVIDERS[providerId];
    let child;
    try {
      child = spawnQuotaCli(provider, buildArgv(provider, plan, env), env);
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    // 直接结束而不等 close：孙进程可能还占着管道，等下去会永远不返回。
    const timer = setTimeout(() => fail(timeoutErr()), cliTimeoutMs);
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      reject(err);
    };
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve(value);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > STREAM_LIMIT) fail(new QuotaError('invalid_response', '返回内容无法识别'));
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length <= STREAM_LIMIT) stderr += chunk;
    });
    child.on('error', (err) => {
      fail(err?.code === 'ENOENT' ? needsInstall() : cliStartErr());
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      if (signal) return fail(new QuotaError('cli_error', '命令行查询失败'));
      if (code === 2) return fail(needsLogin());
      if (code !== 0) {
        return fail(LOGIN_RE.test(stderr) ? needsLogin() : cliExitErr(code));
      }
      let parsed;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        if (LOGIN_RE.test(stderr)) return fail(needsLogin());
        return fail(new QuotaError('invalid_response', '返回内容无法识别'));
      }
      try {
        done(parseQuota(providerId, parsed, plan != null ? { plan } : undefined));
      } catch (err) {
        fail(err);
      }
    });
  });
}

// openai 的 JSON-RPC 查询：stdio 换行分隔，initialize → initialized → account/rateLimits/read。
function runOpenAiRpc(env, cliTimeoutMs) {
  return new Promise((resolve, reject) => {
    const provider = PROVIDERS.openai;
    let child;
    try {
      child = spawnQuotaCli(provider, buildArgv(provider, null, env), env);
    } catch (err) {
      reject(err);
      return;
    }
    let stderr = '';
    let settled = false;
    let initialized = false;
    // 直接结束而不等 close：孙进程可能还占着管道，等下去会永远不返回。
    const timer = setTimeout(() => fail(timeoutErr()), cliTimeoutMs);
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      reject(err);
    };
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve(value);
    };
    const rpcError = (msg) => {
      const text = typeof msg?.error?.message === 'string' ? msg.error.message : '';
      if (LOGIN_RE.test(text) || /auth/i.test(text)) return fail(needsLogin());
      return fail(new QuotaError('rpc_error', '命令行查询失败'));
    };
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const text = line.trim();
      if (!text) return;
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return; // 非 JSON 行忽略
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.id === 1) {
        if (msg.error !== undefined) return rpcError(msg);
        if (msg.result !== undefined && !initialized) {
          initialized = true;
          child.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n');
          child.stdin.write('{"jsonrpc":"2.0","id":2,"method":"account/rateLimits/read"}\n');
        }
        return;
      }
      if (msg.id === 2) {
        if (msg.error !== undefined) return rpcError(msg);
        if (msg.result !== undefined) {
          try {
            done(parseQuota('openai', msg.result));
          } catch (err) {
            fail(err);
          }
        }
      }
      // 其他 id / 通知 / 夹杂内容一律忽略。
    });
    child.on('error', (err) => {
      rl.close();
      fail(err?.code === 'ENOENT' ? needsInstall() : cliStartErr());
    });
    child.on('close', (code, signal) => {
      rl.close();
      if (settled) return;
      if (signal) return fail(new QuotaError('cli_error', '命令行查询失败'));
      if (code === 2) return fail(needsLogin());
      if (code !== 0) {
        return fail(LOGIN_RE.test(stderr) ? needsLogin() : cliExitErr(code));
      }
      // 退出码 0 但没等到响应：返回内容不可识别。
      fail(new QuotaError('invalid_response', '返回内容无法识别'));
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length <= STREAM_LIMIT) stderr += chunk;
    });
    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"autoloop-console","title":"Autoloop Console","version":"1"}}}\n');
  });
}

// HTTP 查询：GET queryBaseUrl + path，redirect manual，超时覆盖 header 与 body 读取。
async function queryHttp(account, provider, { env, httpTimeoutMs, fetchImpl }) {
  const base = queryBaseUrl(provider.id, account?.baseUrl, env);
  const url = `${base}${provider.path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), httpTimeoutMs);
  let res;
  let text;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${account?.key ?? ''}`,
        accept: 'application/json',
      },
      redirect: 'manual',
      signal: controller.signal,
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      size += chunk.byteLength;
      if (size > STREAM_LIMIT) {
        controller.abort();
        throw new QuotaError('invalid_response', '返回内容过大');
      }
      chunks.push(chunk);
    }
    text = Buffer.concat(chunks).toString('utf8');
  } catch (err) {
    if (err instanceof QuotaError) throw err;
    if (controller.signal.aborted) throw timeoutErr();
    throw new QuotaError('network_error', '无法连接服务商');
  } finally {
    clearTimeout(timer);
  }
  const status = res.status;
  if (status === 401 || status === 403) {
    throw new QuotaError('auth_failed', `密钥无效或没有权限（HTTP ${status}）`);
  }
  if (status < 200 || status >= 300) {
    // 3xx 也在失败之列（redirect manual 不会跟跳转，密钥不外发）。
    throw new QuotaError('http_error', `服务商返回 HTTP ${status}`);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new QuotaError('invalid_response', '返回内容无法识别');
  }
  return { periods: parseQuota(provider.id, body), partialError: null };
}

// aliyun：coding-plan 与 token-plan 各查一次；首个遇到安装/登录问题直接抛，
// 其余失败记 partialError，全失败抛第一个错误。
async function queryAliyun(env, cliTimeoutMs) {
  const plans = ['coding-plan', 'token-plan'];
  const periods = [];
  let firstError = null;
  let partialError = null;
  for (const [index, plan] of plans.entries()) {
    try {
      periods.push(...(await runGenericCli('aliyun', plan, env, cliTimeoutMs)));
    } catch (err) {
      if (!firstError) firstError = err;
      if (index === 0 && err instanceof QuotaError
        && (err.code === 'needs-install' || err.code === 'needs-login')) {
        throw err;
      }
      if (!partialError) {
        partialError = {
          code: err?.code ?? 'cli_error',
          message: `${plan} 未查到：${err?.message ?? ''}`,
        };
      }
    }
  }
  if (!periods.length) throw firstError;
  return { periods, partialError };
}

/**
 * 查询某账号的套餐额度。
 * @param {{providerId: string, key?: string, baseUrl?: string|null}} account 账号信息
 * @param {{env?: object, httpTimeoutMs?: number, cliTimeoutMs?: number, fetchImpl?: Function}} [options]
 * @returns {Promise<{periods: object[], partialError: object|null}>}
 */
export async function queryQuota(account, {
  env = process.env,
  httpTimeoutMs = 8000,
  cliTimeoutMs = 10000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const provider = account?.providerId ? PROVIDERS[account.providerId] : null;
  if (!provider) throw new QuotaError('invalid_response', '返回内容无法识别');
  if (provider.kind === 'http') {
    return await queryHttp(account, provider, { env, httpTimeoutMs, fetchImpl });
  }
  if (provider.id === 'openai') {
    return { periods: await runOpenAiRpc(env, cliTimeoutMs), partialError: null };
  }
  if (provider.id === 'aliyun') {
    return await queryAliyun(env, cliTimeoutMs);
  }
  if (provider.kind === 'cli') {
    return { periods: await runGenericCli(provider.id, null, env, cliTimeoutMs), partialError: null };
  }
  throw new QuotaError('invalid_response', '返回内容无法识别');
}
