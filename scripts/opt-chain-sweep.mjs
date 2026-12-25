#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadConsoleConfig } from '../src/config.mjs';
import { hubRequest } from '../src/hub.mjs';
import { createOptChainSweeper, runOptChainStage } from '../src/opt-chain-sweep.mjs';
import { localConsoleUrl } from '../src/console-acp-plugin.mjs';
import { redactOptText } from '../src/opt-chain.mjs';
import { readHubSnapshotState } from '../src/card-closeout.mjs';

export function createRuntimeOptChain(config, { consoleUrl = config.port > 0 ? `http://127.0.0.1:${config.port}` : process.env.AUTOLOOP_CONSOLE_URL || `http://127.0.0.1:${process.env.AUTOLOOP_CONSOLE_PORT || 50761}`, ...dependencies } = {}) {
  const base = localConsoleUrl(consoleUrl);
  const hasHub = Boolean(config?.hubUrl);
  const sweeper = createOptChainSweeper({ root: config.root,
    postEvent: event => hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }),
    readEvent: event => hubRequest(config, `/v1/events/${event}`, { auth: 'source' }),
    ...(hasHub ? {
      readHubState: () => readHubSnapshotState(config),
      resumeRule: (name, reason) => hubRequest(config, `/v1/rules/${encodeURIComponent(name)}/resume`, { method: 'POST', body: { reason } }),
    } : {}),
    wake: async (id, text, origin) => {
      const response = await fetch(`${localConsoleUrl(origin || base)}/api/scheduling-sessions/${encodeURIComponent(id)}/messages`, {
        method: 'POST', headers: { 'x-console-request': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ text }), signal: AbortSignal.timeout(5000),
      });
      if (response.ok) return;
      let detail = '';
      try { detail = (await response.json())?.error || ''; } catch {}
      const error = new Error(`原设计会话回传失败（${response.status}${detail ? `：${detail}` : ''}）`);
      if (response.status === 404 || response.status === 410 || (response.status === 409 && /已关闭|异常状态/.test(detail))) error.permanent = true;
      throw error;
    },
    postCard: async (card, chain) => {
      const response = await fetch(`${localConsoleUrl(chain?.consoleUrl || base)}/api/source-audits/${encodeURIComponent(chain.id)}/card`, {
        method: 'POST', headers: { 'x-console-request': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ card }), signal: AbortSignal.timeout(5000),
      });
      if (response.ok) return await response.json().catch(() => ({ id: card?.id || `audit-${chain.id}` }));
      let detail = '';
      try { detail = (await response.json())?.error || ''; } catch {}
      throw new Error(`源码体检确认卡投递失败（${response.status}${detail ? `：${detail}` : ''}）`);
    }, ...dependencies });
  return { ...sweeper, register: input => sweeper.register({ ...input, consoleUrl: base }) };
}

async function main(argv) {
  if (argv.includes('--help')) { console.log('opt-chain: --root <runtime> [--console <local URL>] [--stage <registered platform>] [--json]'); return; }
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') options.json = true;
    else if (['--root', '--console', '--stage'].includes(argv[i]) && argv[i + 1]) options[argv[i].slice(2)] = argv[++i];
    else throw new Error('opt-chain 参数无效；使用 --help 查看用法');
  }
  const config = loadConsoleConfig(options.root);
  process.env.AGENT_AUTOLOOP_HOME = config.root;
  if (options.stage) {
    if (!process.env.AGENT_AUTOLOOP_CONTEXT) throw new Error('缺少 Hub 优化棒次上下文');
    const context = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_CONTEXT, 'utf8'));
    const controller = new AbortController();
    const abort = () => controller.abort();
    process.once('SIGTERM', abort); process.once('SIGINT', abort);
    try { console.log(await runOptChainStage({ root: config.root, platform: options.stage, events: context.events, signal: controller.signal })); }
    finally { process.off('SIGTERM', abort); process.off('SIGINT', abort); }
  } else {
    const result = await createRuntimeOptChain(config, { consoleUrl: options.console }).sweep();
    if (options.json) console.log(JSON.stringify(result));
    else if (result.dispatched.length || result.reported.length || result.errors.length) {
      console.log(`优化编排：推进 ${result.dispatched.length}，回传 ${result.reported.length}，异常 ${result.errors.length}。`);
    } else console.log('没事可做：没有在途或待回传的优化编排。');
    for (const error of result.errors) console.error(redactOptText(error, 500));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { await main(process.argv.slice(2)); }
  catch (error) { console.error(redactOptText(error.message, 1000)); process.exitCode = 1; }
}
