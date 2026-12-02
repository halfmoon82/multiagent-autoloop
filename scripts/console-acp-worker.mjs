import { runConsoleWorker } from '../src/console-acp-worker.mjs';

const controller = new AbortController();
process.once('SIGTERM', () => controller.abort());
process.once('SIGINT', () => controller.abort());
try {
  await runConsoleWorker(JSON.parse(process.argv[3]), { consoleUrl: process.argv[2], signal: controller.signal });
} catch (error) {
  console.log(JSON.stringify({ finished: true, error: error.message }));
  process.exitCode = 1;
}
