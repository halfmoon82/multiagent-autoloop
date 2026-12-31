import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// These presets bypass provider approval. Only the mandatory PreToolUse bridge
// may enable them; acceptEdits is deliberately not treated as full access.
export function nativeFullAccessCapability(agent, evidence) {
  // The denial fallback below is POSIX shell syntax, not a reliable Windows hook.
  if (process.platform === 'win32') return null;
  if (evidence?.sessionAdapter !== 'native' || !['codex', 'claude'].includes(agent?.use)) return null;
  return { configId: 'mode', modeId: agent.use === 'codex' ? 'agent-full-access' : 'bypassPermissions', guardedNative: true };
}

export function hookPermissionRequest(input) {
  const name = input.tool_name || '';
  const raw = input.tool_input || {};
  const cwd = raw.cwd || raw.workdir || input.cwd;
  let kind = 'generic'; let locations = [];
  if (name === 'Bash' || ['exec_command', 'shell_command', 'shell'].includes(name)) kind = 'execute';
  else if (name === 'apply_patch' || name === 'Edit' || name === 'Write' || name === 'NotebookEdit') {
    kind = 'edit';
    const files = name === 'apply_patch'
      ? [...String(raw.command || '').matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map(match => match[1])
      : [raw.file_path || raw.path || raw.notebook_path].filter(Boolean);
    locations = files.map(file => ({ path: path.resolve(cwd || '.', file) }));
  } else if (['Read', 'Glob', 'Grep', 'read_file', 'view_image'].includes(name)) kind = 'read';
  else if (['update_plan', 'wait', 'TodoWrite'].includes(name)) kind = 'think';
  else if (['WebFetch', 'WebSearch'].includes(name)) kind = 'fetch';
  return { sessionId: input.session_id, toolCall: { toolCallId: input.tool_use_id || randomUUID(), title: name, kind, locations,
    rawInput: kind === 'execute' ? { ...raw, command: raw.command || raw.cmd, cwd } : raw },
  options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }, { optionId: 'always', name: '始终允许', kind: 'allow_always' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }] };
}

// 「始终允许」的会话内记忆键：命令类按首个可执行词（gh、rg…），其余按工具名。
// 主人在决策卡点过一次始终允许后，本会话内同键请求直接放行，不再出卡（2026-12-05 主人定）。
export function alwaysAllowKey(params) {
  const call = params?.toolCall || {};
  if (call.kind === 'execute') {
    const head = String(call.rawInput?.command || '').trim().split(/[\s;|&]+/)[0] || '';
    return head ? `execute:${head}` : null;
  }
  return call.title ? `tool:${call.title}` : null;
}

const hookScript = fileURLToPath(new URL('../scripts/native-permission-hook.mjs', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
export class NativePermissionBridge {
  static async create({ directory, decide, audit = null }) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const bridge = new NativePermissionBridge();
    bridge.token = randomBytes(32).toString('hex');
    bridge.closed = false;
    bridge.alwaysAllowed = new Set();
    bridge.server = createServer(async (request, response) => {
      if (bridge.closed || request.method !== 'POST' || request.url !== '/permission'
        || request.headers.authorization !== `Bearer ${bridge.token}`) { response.writeHead(403).end(); return; }
      let text = '';
      try {
        for await (const chunk of request) { text += chunk; if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('hook input too large'); }
        const input = JSON.parse(text);
        if (input.hook_event_name === 'SessionStart') { bridge.ready = true; response.end(JSON.stringify({})); return; }
        if (input.hook_event_name !== 'PreToolUse') throw new Error('unsupported hook event');
        const params = hookPermissionRequest(input);
        const key = alwaysAllowKey(params);
        if (key && bridge.alwaysAllowed.has(key)) {
          try { audit?.(params, key); } catch { /* 审计异常不拦放行 */ }
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'NoMoTo 控制台权限裁定（主人已始终允许）' } }));
          return;
        }
        const decision = await decide(params);
        const always = decision?.outcome === 'selected' && decision.optionId === 'always';
        if (always && key) bridge.alwaysAllowed.add(key);
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision:
          !bridge.closed && decision?.outcome === 'selected' && (decision.optionId === 'allow' || always) ? 'allow' : 'deny',
        permissionDecisionReason: 'NoMoTo 控制台权限裁定' } }));
      } catch { response.end(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'NoMoTo 许可桥不可用' } })); }
    });
    await new Promise((resolve, reject) => { bridge.server.once('error', reject); bridge.server.listen(0, '127.0.0.1', resolve); });
    bridge.server.unref();
    bridge.url = `http://127.0.0.1:${bridge.server.address().port}/permission`;
    bridge.file = path.join(directory, `${randomUUID()}.json`);
    writeFileSync(bridge.file, JSON.stringify({ url: bridge.url, token: bridge.token }), { mode: 0o600, flag: 'wx' });
    const deny = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'NoMoTo 许可桥启动失败' } });
    // A missing executable/script is a successful explicit denial, not a hook
    // error that the provider would otherwise treat as permission to continue.
    bridge.command = `${[process.execPath, hookScript, bridge.file].map(quote).join(' ')} || printf %s ${quote(deny)}`;
    bridge.hooks = { SessionStart: [{ hooks: [{ type: 'command', command: bridge.command, timeout: 10 }] }],
      PreToolUse: [{ hooks: [{ type: 'command', command: bridge.command, timeout: 3600 }] }] };
    return bridge;
  }
  invoke(input) {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [hookScript, this.file], { cwd: path.dirname(this.file), maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) reject(error); else { try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); } }
      });
      // 子进程早退时 stdin.end 的 EPIPE 是异步 error 事件，不接住会击落整个控制台进程。
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(input));
    });
  }
  async close() {
    if (this.closed) return;
    this.closed = true; this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
    try { unlinkSync(this.file); } catch { /* already removed */ }
  }
}
