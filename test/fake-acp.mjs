import { PassThrough } from 'node:stream';
import { execFile } from 'node:child_process';

const line = value => `${JSON.stringify(value)}\n`;

// 最小假 ACP 适配器：首个 prompt 返回后依次下发 permissions 中的 session/request_permission，
// 并按 id 收集控制台的裁决（outcomes[id]）。
export function fakeAcp({ permissions = [], updates = [], sdkMessages = [], promptResponse = {}, initializeDelayMs = 0, failSetMode = false, modeMismatch = false, collaborationMismatch = false, modelMismatch = false, modelValue = null, newModel = null, promptError = null, stopReason = 'end_turn', promptDelayMs = 0, loadSession = false, waitForPermissions = false, sessionStartHook = false, sessionId = 'fake-session' } = {}) {
  const requests = [];
  const outcomes = {};
  const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough();
  const child = { stdin, stdout, stderr, pid: 4243, kill() { stdout.end(); } };
  let buffer = '';
  let pendingPrompt = null;
  const respond = (request, result) => stdout.write(line({ jsonrpc: '2.0', id: request.id, result }));
  stdin.on('data', chunk => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const raw = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (!raw.trim()) continue;
      const message = JSON.parse(raw); requests.push(message);
      if (!message.method) { if (message.result) outcomes[message.id] = message.result.outcome; if (pendingPrompt && Object.keys(outcomes).length === permissions.length) { respond(pendingPrompt, { stopReason }); pendingPrompt = null; } continue; }
      if (message.method === 'initialize') {
        const initialized = () => { if (!stdout.writableEnded) respond(message, { agentInfo: { name: 'fake-codex' }, agentCapabilities: { loadSession } }); };
        if (initializeDelayMs) setTimeout(initialized, initializeDelayMs);
        else initialized();
      }
      else if (message.method === 'session/new') {
        const complete = () => respond(message, { sessionId, ...(newModel ? { configOptions: [{ id: 'model', currentValue: newModel }] } : {}) });
        const command = sessionStartHook && message.params._meta?.claudeCode?.options?.settings?.hooks?.SessionStart?.[0]?.hooks?.[0]?.command;
        if (command) {
          const hook = execFile('/bin/sh', ['-c', command], complete);
          hook.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart' }));
        } else complete();
      }
      else if (message.method === 'session/load') respond(message, {});
      else if (message.method === '_codex/hooks/list') respond(message, { hooks: [{ key: 'fixture:pre_tool_use', currentHash: 'fixture', enabled: true, command: JSON.parse(process.env.CODEX_CONFIG || '{}')?.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command }] });
      else if (message.method === '_codex/hooks/trust') respond(message, { trusted: true });
      // 对齐 @agentclientprotocol/codex-acp@2.6.0 真实行为：set_mode 成功响应是空对象，configOptions 只在 set_config_option 响应里。
      else if (message.method === 'session/set_mode') {
        if (failSetMode) stdout.write(line({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'mode unavailable' } }));
        else respond(message, {});
      // modeMismatch：模拟适配器落账值与请求值不一致（如漂移或被改写），用于锁住复读核验的 fail-closed 分支。
      } else if (message.method === 'session/set_config_option') respond(message, { configOptions: [{ id: message.params.configId, currentValue: message.params.configId === 'model' && (modelMismatch || modelValue) ? modelValue || 'other-model' : collaborationMismatch && message.params.configId === 'collaboration_mode' ? 'plan' : (message.params.configId === 'mode' && modeMismatch ? 'workspace-write' : message.params.value) }] });
      else if (message.method === 'session/prompt') {
        setTimeout(() => {
          updates.forEach(update => stdout.write(line({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update } })));
          sdkMessages.forEach(message => stdout.write(line({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { sessionId, message } })));
          if (waitForPermissions && permissions.length) pendingPrompt = message;
          permissions.forEach((params, i) => stdout.write(line({ jsonrpc: '2.0', id: `perm-${i}`, method: 'session/request_permission', params: { sessionId: 'fake-session', ...params } })));
          if (promptError) stdout.write(line({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: promptError } }));
          else if (!pendingPrompt) respond(message, { stopReason, ...promptResponse });
        }, promptDelayMs);
      } else if (message.method === 'session/close' || message.method === 'session/cancel') respond(message, {});
    }
  });
  return { child, requests, outcomes, reportModel: value => { modelValue = value; } };
}

export const ALLOW_ONCE = [{ optionId: 'allow', name: '允许', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }];
export const ALLOW_ALWAYS_ONLY = [{ optionId: 'always', name: '总是允许', kind: 'allow_always' }];

export async function waitFor(predicate, timeout = 1500) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待假 ACP 适配器超时');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
