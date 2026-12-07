import { runBackgroundWorker } from '../src/hub-acp-worker.mjs';
import { loadConsoleConfig } from '../src/config.mjs';
import path from 'node:path';

const controller = new AbortController();
process.once('SIGTERM', () => controller.abort());
process.once('SIGINT', () => controller.abort());
try {
  if (!path.isAbsolute(process.argv[2] || '')) throw new Error('absolute runtime root required');
  process.env.AGENT_AUTOLOOP_HOME = process.argv[2];
  await runBackgroundWorker(JSON.parse(process.argv[3]), { config: loadConsoleConfig(process.argv[2]), signal: controller.signal });
} catch (error) {
  console.log(JSON.stringify({ finished: true, error: error.message }));
  process.exitCode = 1;
}
