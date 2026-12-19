#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { loadConsoleConfig } from '../src/config.mjs';
import { hubRequest } from '../src/hub.mjs';
import { routePrEvents } from '../src/pr-dispatch-router.mjs';

try {
  const config = loadConsoleConfig();
  const context = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_CONTEXT, 'utf8'));
  const result = await routePrEvents({ events: context.events, project: process.cwd(), readRules: () => JSON.parse(readFileSync(config.rulesFile, 'utf8')).rules || [],
    postEvent: event => hubRequest(config, '/v1/events', { method: 'POST', auth: 'source', body: event }) });
  const skipped = result.stale.length ? `；跳过 ${result.stale.length} 条已被新提交取代的事件（PR #${result.stale.join('、#')}），等巡检按新提交重投` : '';
  const closed = result.closed.length ? `；跳过 ${result.closed.length} 条 PR 已关闭或合并的事件（PR #${result.closed.join('、#')}），无需审阅` : '';
  console.log(`PR 分档路由已投递 ${result.dispatched} 条事件${skipped}${closed}`);
} catch (error) {
  console.error(`PR 分档路由失败：${error.message}`);
  process.exitCode = 1;
}
