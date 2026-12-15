#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { loadConsoleConfig } from '../src/config.mjs';
import { hubRequest } from '../src/hub.mjs';
import { routePrEvents } from '../src/pr-dispatch-router.mjs';

try {
  const config = loadConsoleConfig();
  const context = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_CONTEXT, 'utf8'));
  const count = await routePrEvents({ events: context.events, project: process.cwd(), readRules: () => JSON.parse(readFileSync(config.rulesFile, 'utf8')).rules || [],
    postEvent: event => hubRequest(config, '/v1/events', { method: 'POST', auth: 'source', body: event }) });
  console.log(`PR 分档路由已投递 ${count} 条事件`);
} catch (error) {
  console.error(`PR 分档路由失败：${error.message}`);
  process.exitCode = 1;
}
