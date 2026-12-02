import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [ending, ignored, journal] = process.argv.slice(2);
const log = value => appendFileSync(journal, `${JSON.stringify(value)}\n`);
const descendant = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
process.on('SIGTERM', () => log({ signal: 'SIGTERM' }));
log({ child: process.pid, descendant: descendant.pid });
const send = value => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
const respond = (request, result) => send({ id: request.id, result });
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  log(request);
  switch (request.method) {
    case 'initialize': respond(request, { protocolVersion: 1, agentCapabilities: {} }); break;
    case 'session/new': respond(request, { sessionId: 'fixture-worker' }); break;
    case 'session/set_mode': respond(request, {}); break;
    case 'session/set_config_option': respond(request, { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] }); break;
    case 'session/prompt':
      send({ id: 'permission', method: 'session/request_permission', params: {
        sessionId: 'fixture-worker', toolCall: { toolCallId: 'owned-tool', kind: 'execute', rawInput: { command: ending === 'success' ? 'npm test' : 'git push origin main', cwd: process.cwd() } },
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
      } });
      if (ending === 'success') {
        send({ method: 'session/update', params: { sessionId: 'fixture-worker', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed fixture task' } } } });
        respond(request, { stopReason: 'end_turn' });
      }
      break;
    case 'session/cancel': if (ignored !== 'both') respond(request, {}); break;
    case 'session/close': if (ignored === 'none') respond(request, {}); break;
  }
});
setInterval(() => {}, 1000);
