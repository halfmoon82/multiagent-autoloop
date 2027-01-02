import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFile } from 'node:child_process';

const line = value => `${JSON.stringify(value)}\n`;
export const DEFAULT_ACP_WAIT_TIMEOUT_MS = 10_000;

// 最小假 ACP 适配器：首个 prompt 返回后依次下发 permissions 中的 session/request_permission，
// 并按 id 收集控制台的裁决（outcomes[id]）；提供确定性事件握手供测试摆脱短轮询窗口。
export function fakeAcp({ permissions = [], updates = [], sdkMessages = [], promptResponse = {}, initializeDelayMs = 0, failSetMode = false, modeMismatch = false, collaborationMismatch = false, modelMismatch = false, modelValue = null, newModel = null, promptError = null, stopReason = 'end_turn', promptDelayMs = 0, loadSession = false, waitForPermissions = false, manualPrompt = false, sessionStartHook = false, easycode = false, planModeMismatch = false, newError = null, codexTrustFailures = 0, sessionId = 'fake-session' } = {}) {
  const events = new EventEmitter();
  const requests = [];
  const outcomes = {};
  const pendingPrompts = [];
  let ready = false;
  const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough();
  const child = { stdin, stdout, stderr, pid: 4243, kill() { stdout.end(); } };
  let buffer = '';
  let pendingPrompt = null;
  let planMode = false;
  let codexConfig = process.env.CODEX_CONFIG || '{}';
  let codexTrustCalls = 0;
  const respond = (request, result) => {
    if (!stdout.writableEnded) stdout.write(line({ jsonrpc: '2.0', id: request.id, result }));
  };
  const deliverPrompt = (message) => {
    updates.forEach(update => stdout.write(line({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update } })));
    sdkMessages.forEach(sdkMsg => stdout.write(line({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { sessionId, message: sdkMsg } })));
    if (waitForPermissions && permissions.length) pendingPrompt = message;
    permissions.forEach((params, i) => stdout.write(line({ jsonrpc: '2.0', id: `perm-${i}`, method: 'session/request_permission', params: { sessionId: 'fake-session', ...params } })));
    if (manualPrompt) {
      let finished = false;
      const finish = (override = {}) => {
        if (finished) return false;
        finished = true;
        if (promptError) stdout.write(line({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: promptError } }));
        else respond(message, { stopReason, ...promptResponse, ...override });
        return true;
      };
      pendingPrompts.push({ message, finish });
      events.emit('prompt', { message, finish });
      return;
    }
    if (promptError) stdout.write(line({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: promptError } }));
    else if (!pendingPrompt) respond(message, { stopReason, ...promptResponse });
    events.emit('prompt', { message });
  };
  stdin.on('data', chunk => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const raw = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (!raw.trim()) continue;
      const message = JSON.parse(raw); requests.push(message);
      events.emit('request', message);
      if (!message.method) {
        if (message.result) {
          outcomes[message.id] = message.result.outcome;
          events.emit('outcome', { id: message.id, outcome: message.result.outcome });
        }
        if (pendingPrompt && Object.keys(outcomes).length === permissions.length) {
          respond(pendingPrompt, { stopReason });
          pendingPrompt = null;
        }
        continue;
      }
      if (message.method === 'initialize') {
        const initialized = () => { if (!stdout.writableEnded) respond(message, { agentInfo: { name: 'fake-codex' }, agentCapabilities: { loadSession } }); };
        if (initializeDelayMs) setTimeout(initialized, initializeDelayMs);
        else initialized();
      }
      else if (message.method === 'session/new') {
        const complete = () => {
          if (newError) return void stdout.write(line({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: newError, data: { category: 'auth' } } }));
          const easycodeMeta = easycode ? {
            modes: { availableModes: [{ id: 'default' }, { id: 'autoEdit' }, { id: 'yolo' }, { id: 'bypass' }], currentModeId: 'yolo' },
            models: { availableModels: [{ modelId: 'auto', name: 'Auto' }], currentModelId: 'auto' },
            configOptions: [{ id: 'model', category: 'model', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }] }],
          } : {};
          respond(message, { sessionId, ...easycodeMeta, ...(newModel ? { configOptions: [{ id: 'model', currentValue: newModel }] } : {}) });
          ready = true;
          events.emit('ready', { sessionId });
        };
        const command = sessionStartHook && message.params._meta?.claudeCode?.options?.settings?.hooks?.SessionStart?.[0]?.hooks?.[0]?.command;
        if (command) {
          const hook = execFile('/bin/sh', ['-c', command], complete);
          hook.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart' }));
        } else complete();
      }
      else if (message.method === 'session/load') {
        respond(message, {});
        ready = true;
        events.emit('ready', { sessionId });
      }
      else if (message.method === '_codex/hooks/list') respond(message, { hooks: [{ key: 'fixture:pre_tool_use', currentHash: 'fixture', enabled: true, command: JSON.parse(codexConfig || '{}')?.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command }] });
      else if (message.method === '_codex/hooks/trust') { codexTrustCalls++; respond(message, { trusted: codexTrustCalls > codexTrustFailures }); }
      // 对齐 @agentclientprotocol/codex-acp@2.6.0 真实行为：set_mode 成功响应是空对象，configOptions 只在 set_config_option 响应里。
      else if (message.method === 'session/set_mode') {
        if (failSetMode) {
          stdout.write(line({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'mode unavailable' } }));
          events.emit('mode', { modeId: message.params?.modeId, ok: false });
        } else {
          respond(message, {});
          events.emit('mode', { modeId: message.params?.modeId, ok: true });
        }
      // modeMismatch：模拟适配器落账值与请求值不一致（如漂移或被改写），用于锁住复读核验的 fail-closed 分支。
      } else if (message.method === 'session/set_config_option') {
        const currentValue = message.params.configId === 'model' && (modelMismatch || modelValue)
          ? modelValue || 'other-model'
          : collaborationMismatch && message.params.configId === 'collaboration_mode'
            ? 'plan'
            : (message.params.configId === 'mode' && modeMismatch ? 'workspace-write' : message.params.value);
        respond(message, { configOptions: [{ id: message.params.configId, currentValue }] });
        events.emit('config', { configId: message.params.configId, value: message.params.value, currentValue });
      } else if (message.method === '_dvcode/plan/set') {
        planMode = message.params?.active === true;
        const reported = planModeMismatch ? !planMode : planMode;
        respond(message, { planModeActive: reported });
        events.emit('plan', { active: message.params?.active, reported });
      } else if (message.method === '_dvcode/session/status') {
        respond(message, { planModeActive: planModeMismatch ? !planMode : planMode, goal: null });
      } else if (message.method === 'session/prompt') {
        if (promptDelayMs) setTimeout(() => deliverPrompt(message), promptDelayMs);
        else setTimeout(() => deliverPrompt(message), 0);
      } else if (message.method === 'session/close' || message.method === 'session/cancel') respond(message, {});
    }
  });
  const waitForEvent = (eventName, predicate = () => true, timeout = DEFAULT_ACP_WAIT_TIMEOUT_MS) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      events.off(eventName, onEvent);
      reject(new Error(`等待假 ACP 事件 ${eventName} 超时（>${timeout}ms）`));
    }, timeout);
    const onEvent = payload => {
      if (!predicate(payload)) return;
      clearTimeout(timer);
      events.off(eventName, onEvent);
      resolve(payload);
    };
    events.on(eventName, onEvent);
  });
  const waitForReady = (timeout = DEFAULT_ACP_WAIT_TIMEOUT_MS) => (ready ? Promise.resolve({ sessionId }) : waitForEvent('ready', () => true, timeout));
  const waitForRequest = (method, predicate = () => true, timeout = DEFAULT_ACP_WAIT_TIMEOUT_MS) => {
    const found = requests.find(r => r.method === method && predicate(r));
    if (found) return Promise.resolve(found);
    return waitForEvent('request', r => r.method === method && predicate(r), timeout);
  };
  const waitForOutcome = (id, predicate = () => true, timeout = DEFAULT_ACP_WAIT_TIMEOUT_MS) => {
    if (Object.prototype.hasOwnProperty.call(outcomes, id) && predicate(outcomes[id])) return Promise.resolve(outcomes[id]);
    return waitForEvent('outcome', payload => payload.id === id && predicate(payload.outcome), timeout).then(payload => payload.outcome);
  };
  const finishNextPrompt = (override = {}) => {
    const next = pendingPrompts.shift();
    if (!next) return false;
    return next.finish(override);
  };
  return {
    child,
    events,
    requests,
    outcomes,
    pendingPrompts,
    waitForReady,
    waitForEvent,
    waitForRequest,
    waitForOutcome,
    finishNextPrompt,
    reportModel: value => { modelValue = value; },
    setCodexConfig: value => { codexConfig = value || '{}'; },
    codexTrustCalls: () => codexTrustCalls,
  };
}

export const ALLOW_ONCE = [{ optionId: 'allow', name: '允许', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }];
export const ALLOW_ALWAYS_ONLY = [{ optionId: 'always', name: '总是允许', kind: 'allow_always' }];

export async function waitFor(predicate, timeout = DEFAULT_ACP_WAIT_TIMEOUT_MS) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待假 ACP 适配器超时');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
