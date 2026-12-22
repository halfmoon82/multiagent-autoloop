#!/usr/bin/env node
// 会话收口扫描 CLI（无模型）：跑一轮 src/session-closeout.mjs 的扫描后退出。
// 运行形态：Hub 规则「会话收口扫描」cron */15 调用本脚本（规则登记属运行目录，部署时按授权写入）。
// 用法：AGENT_AUTOLOOP_HOME=<运行目录> node scripts/session-closeout-scan.mjs [--console http://127.0.0.1:50761] [--json]
// 会话列表与直达唤醒走本机控制台 API；session.closeout 审计事件走中台 POST /v1/events（source 密钥）。
// 单项失败只打印、退出码仍为 0（巡检不阻塞主流程，下轮重试）；读不到运行目录配置才以 1 退出。
import { loadConsoleConfig, readSessionCloseoutSetting } from '../src/config.mjs';
import { hubRequest } from '../src/hub.mjs';
import { createSessionCloseoutScanner } from '../src/session-closeout.mjs';

function args(argv = process.argv.slice(2)) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '');
    options[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return options;
}

function localConsole(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('--console 只接受本机 http://127.0.0.1:<端口>');
  return url.origin;
}

async function consoleFetch(base, pathname, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(`${base}${pathname}`, {
      method,
      headers: method === 'GET' ? {} : { 'x-console-request': '1', 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) { throw new Error(`连不上控制台：${error.message}`); }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `控制台 ${pathname} 返回 ${response.status}`);
  return data;
}

let config;
const options = args();
try { config = loadConsoleConfig(); }
catch (error) { console.error(`没跑成：${error.message}`); process.exit(1); }

try {
  if (!readSessionCloseoutSetting(config.root)) {
    console.log(options.json === true ? JSON.stringify({ disabled: true }) : '会话收口自检已关闭。');
    process.exit(0);
  }
} catch (error) { console.error(`没跑成：${error.message}`); process.exit(1); }

const base = localConsole(options.console || process.env.AUTOLOOP_CONSOLE_URL || `http://127.0.0.1:${process.env.AUTOLOOP_CONSOLE_PORT || 50761}`);
const scanner = createSessionCloseoutScanner({
  root: config.root,
  listSessions: async () => {
    const data = await consoleFetch(base, '/api/scheduling-sessions');
    return Array.isArray(data) ? data : (Array.isArray(data?.sessions) ? data.sessions : []);
  },
  sendMessage: (id, text) => consoleFetch(base, `/api/scheduling-sessions/${encodeURIComponent(id)}/messages`, { method: 'POST', body: { text } }),
  postEvent: event => hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }),
  log: line => console.error(line),
});

const result = await scanner.scan();
if (options.json === true) console.log(JSON.stringify(result, null, 2));
else if (result.woken.length) console.log(`会话收口巡检：核查 ${result.checked.length} 个刚结束一轮的会话，唤醒 ${result.woken.length} 个有欠账的会话。`);
else console.log(`没事可做：核查 ${result.checked.length} 个刚结束一轮的会话，没有新的未收口事项。`);
for (const error of result.errors) console.error(`  ${error}`);
process.exit(0);
