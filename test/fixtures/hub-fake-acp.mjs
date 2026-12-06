import readline from 'node:readline';

const send = value => process.stdout.write(JSON.stringify(value) + '\n');
for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (!request.method) continue;
  let result = {};
  if (request.method === 'initialize') result = { protocolVersion: 1, agentCapabilities: {} };
  if (request.method === 'session/new') result = { sessionId: 'fixture', configOptions: [{ id: 'model', currentValue: 'fixture-model' }] };
  if (request.method === 'session/set_config_option') result = { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] };
  if (request.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fixture', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'background receipt' } } } });
    result = { stopReason: 'end_turn' };
  }
  send({ jsonrpc: '2.0', id: request.id, result });
}
