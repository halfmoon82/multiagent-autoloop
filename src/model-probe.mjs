import { antigravityModelConfig } from './model-catalog.mjs';
// 一键配置的真实模型探测：每个平台的每类模型只探最新版，发一条最短提示，按输出判定能不能用。
// 与 platform-probe.mjs（只查装没装、登没登录、不调用模型）互补：这里会消耗少量额度，只在主人点按钮时跑。
// 走与真实派活相同的接入方式：Codex / Claude Code 用 CLI 非交互模式；ACP 平台（WorkBuddy、Antigravity…）走 ACP 会话
// ——实测 Antigravity 的 CLI 打印模式会报「地区不可用」，而控制台实际使用的 ACP 通道正常，不能拿 CLI 结论代替。
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 实测 Claude Code 单次最短调用 14–16 秒，15 秒会把正常平台误判为超时。
export const MODEL_PROBE_TIMEOUT_MS = 40_000;
export const PROBE_PROMPT = 'Reply with exactly: OK';
const EFFORT = /-(minimal|low|medium|high|xhigh|max)$/;
// 版本段：纯数字、v4.1、k3.1、5.5 这类；去掉后剩下的就是「类」。
const VERSION_TOKEN = /^(v|k)?\d+([._]\d+)*[a-z]?$/;
// Claude Code 的别名（opus/sonnet…）与带版本号的 claude-opus-5-5 是同一类；default 是「当前默认」的别名，不单独探。
const ALIAS_SKIP = new Set(['default']);
const isAcp = use => use === 'acp' || use === 'console-acp';
const isAntigravity = command => Array.isArray(command) && path.basename(command[0] || '') === 'agy';

const versionOf = id => (String(id).replace(EFFORT, '').match(/\d+/g) || []).map(Number);
const compareVersion = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? -1) - (b[i] ?? -1);
    if (diff) return diff;
  }
  return 0;
};

export function modelFamily(id) {
  const base = String(id).toLowerCase().replace(EFFORT, '').replace(/^claude-/, '');
  const tokens = base.split('-').map(token => token.replace(/^([a-z]+)\d+([._]\d+)*([a-z]*)$/, '$1$3')).filter(token => token && !VERSION_TOKEN.test(token));
  return tokens.join('-') || base;
}

// 每类取最新版（带版本号的优先于别名）；同版本的思考档位变体（-low/-high…）优先取不带档位的那个。
export function latestPerFamily(models = []) {
  const best = new Map();
  for (const id of models) {
    if (typeof id !== 'string' || !id || ALIAS_SKIP.has(id)) continue;
    const family = modelFamily(id);
    const current = best.get(family);
    const order = compareVersion(versionOf(id), current ? versionOf(current) : []);
    if (!current || order > 0 || (order === 0 && EFFORT.test(current) && !EFFORT.test(id))) best.set(family, id);
  }
  return [...best].map(([family, model]) => ({ family, model }));
}

// CLI 非交互模式：Codex 用 exec 子命令；Claude Code 为 --model <m> -p <提示>（提示必须放最后）。
export function probeArgs(platform, model) {
  const nativeArgs = platform.nativeArgs || [];
  if (platform.use === 'codex') return [...nativeArgs, 'exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-m', model, PROBE_PROMPT];
  return [...nativeArgs, '--model', model, '-p', PROBE_PROMPT];
}

const REASONS = [
  [/not (currently )?(available|eligible)|location|region|地区/i, '账号或所在地区不可用'],
  [/not logged in|login|log in|authenticat|unauthori[sz]ed|401|未登录|请先登录/i, '未登录'],
  [/429|rate.?limit|quota|exceeded|额度|限流|too many requests|stopReason=refusal/i, '限流或额度用尽'],
  [/model.*(not found|not exist|unknown|invalid|not supported|unavailable)|(unknown|invalid|unsupported) model|403|forbidden|permission|无权限|不支持/i, '无权限或模型未开通'],
];

export function classifyProbe({ stdout = '', stderr = '', error = null, timedOut = false, timeoutMs = MODEL_PROBE_TIMEOUT_MS, lenient = false, fixedReasons = false }) {
  if (!error && !timedOut && /\bOK\b/i.test(stdout)) return { status: 'ok', reason: '' };
  const text = `${stderr}\n${stdout}\n${error?.message || ''}`;
  const hit = REASONS.find(([pattern]) => pattern.test(text));
  if (hit) return { status: 'fail', reason: hit[1] };
  // ACP 通道的 stdout 只含模型回复：有的模型（如 gemini-4-carbon 别名档）不照搬「Reply with exactly: OK」
  // 但确实生成了回答——有实质文本即算可用；CLI 通道 stdout 混有工具日志，保持严格判定不变。
  if (!error && !timedOut && lenient && stdout.replace(/\s+/g, ' ').trim().length >= 8) return { status: 'ok', reason: '' };
  if (timedOut) return { status: 'timeout', reason: `超时（${Math.round(timeoutMs / 1000)} 秒）` };
  if (fixedReasons) return { status: 'fail', reason: '探测进程失败或未返回有效回复' };
  const detail = text.replace(/\s+/g, ' ').trim().slice(-120);
  return { status: 'fail', reason: `其他：${detail || '无输出'}` };
}

const runCli = (command, args, { cwd, timeoutMs, env }) => new Promise(resolve => {
  const started = Date.now();
  const child = execFile(command, args, { cwd, env, timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true }, (error, stdout, stderr) => {
    resolve({ stdout: String(stdout || ''), stderr: String(stderr || ''), error, timedOut: Boolean(error?.killed || error?.signal) || Date.now() - started >= timeoutMs - 100 });
  });
  child.stdin?.end();
});

// 最小 ACP 客户端：initialize → session/new →（Antigravity 选基础模型）→ session/prompt，收集回复文本。
// 不给任何工具权限：代理发来的权限请求一律回 cancelled。整个进程组在结束或超时时清理。
export const runAcp = (command, model, { cwd, timeoutMs, env, verifyBinding = false }) => new Promise(resolve => {
  const antigravity = isAntigravity(command);
  const { model: expectedModel, thoughtLevel } = antigravity ? antigravityModelConfig(model) : { model };
  let modelOptionId = 'model';
  let thoughtOptionId = null;
  const configOption = (metadata, id) =>
    metadata?.configOptions?.find(option => option.id === id || option.category === id);
  const modelReports = metadata => [
    metadata?.models?.currentModelId,
    ...((metadata?.configOptions || []).filter(option => option.id === modelOptionId || option.category === 'model').map(option => option.currentValue)),
  ].filter(value => value !== undefined);
  const argv = antigravity ? command : [...command, '--model', model];
  const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
  let buffer = ''; let stdout = ''; let stderr = ''; let settled = false; let sessionId = null;
  const finish = extra => {
    if (settled) return;
    settled = true; clearTimeout(timer);
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }
    resolve({ stdout, stderr, ...extra });
  };
  const timer = setTimeout(() => finish({ timedOut: true }), timeoutMs);
  const send = message => { try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); } catch { /* 进程已退出 */ } };
  const prompt = () => send({ id: 4, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: PROBE_PROMPT }] } });
  child.once('error', error => finish({ error }));
  child.once('close', () => finish({ error: new Error('ACP 进程在请求完成前退出') }));
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/); buffer = lines.pop() || '';
    for (const line of lines) {
      let message; try { message = JSON.parse(line); } catch { continue; }
      if (message.error && message.id != null) return void finish({ error: new Error(message.error.message || JSON.stringify(message.error)) });
      if (message.id === 1) send({ id: 2, method: 'session/new', params: { cwd, mcpServers: [] } });
      else if (message.id === 2) {
        sessionId = message.result?.sessionId;
        if (!verifyBinding) {
          if (antigravity) send({ id: 3, method: 'session/set_config_option', params: { sessionId, configId: 'model', value: model } });
          else prompt();
          continue;
        }
        const modelOption = configOption(message.result, 'model');
        modelOptionId = modelOption?.id || 'model';
        if (antigravity) {
          const thoughtOption = configOption(message.result, 'thought_level');
          thoughtOptionId = thoughtOption?.id;
          if (!modelOption?.options?.some(item => item.value === expectedModel)
            || (thoughtLevel && !thoughtOption?.options?.some(item => item.value === thoughtLevel))) {
            return void finish({ error: new Error('ACP model or thought level not offered') });
          }
          send({ id: 3, method: 'session/set_config_option', params: { sessionId, configId: modelOptionId, value: expectedModel } });
        } else {
          const reports = modelReports(message.result);
          if (reports.some(value => value !== expectedModel)) return void finish({ error: new Error('ACP model unavailable or mismatched') });
          if (reports.length) prompt();
          else send({ id: 3, method: 'session/set_config_option', params: { sessionId, configId: modelOptionId, value: expectedModel } });
        }
      } else if (message.id === 3 || message.id === 5) {
        if (!verifyBinding) { prompt(); continue; }
        const reports = modelReports(message.result);
        if (reports.some(value => value !== expectedModel)
          || (message.id === 3 && (antigravity
            ? configOption(message.result, modelOptionId)?.currentValue !== expectedModel : !reports.length))
          || (message.id === 5 && configOption(message.result, thoughtOptionId)?.currentValue !== thoughtLevel)) {
          return void finish({ error: new Error('ACP model or thought level unavailable or mismatched') });
        }
        if (message.id === 3 && thoughtLevel) {
          send({ id: 5, method: 'session/set_config_option', params: { sessionId, configId: thoughtOptionId, value: thoughtLevel } });
        } else prompt();
      }
      else if (message.id === 4) {
        // WorkBuddy 额度用尽时不报错，只回 stopReason=refusal 且没有正文：转成可归类的说明。
        const stop = message.result?.stopReason;
        return void finish(stop === 'end_turn' ? {} : { error: new Error(`stopReason=${stop || 'unknown'}`) });
      }
      else if (message.method === 'session/update') {
        const update = message.params?.update;
        if (verifyBinding && (message.params?.sessionId !== sessionId || update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text')) continue;
        const text = update?.content?.text;
        if (typeof text === 'string') stdout = (stdout + text).slice(-4000);
      } else if (message.method && message.id != null) send({ id: message.id, result: { outcome: { outcome: 'cancelled' } } });
    }
  });
  send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agent-autoloop-model-probe', version: '1.0.0' } } });
});

export async function probeModel(platform, model, { run = runCli, acp = runAcp, timeoutMs = MODEL_PROBE_TIMEOUT_MS, env = process.env, now = Date.now, verifyBinding = false } = {}) {
  const started = now();
  // 在临时空目录里跑：不让 CLI 读到任何项目文件，跑完即删。
  const cwd = mkdtempSync(path.join(tmpdir(), 'autoloop-model-probe-'));
  try {
    const acpProbe = isAcp(platform.use) && Array.isArray(platform.acpCommand) && platform.acpCommand.length;
    const result = acpProbe
      ? await acp(platform.acpCommand, model, { cwd, timeoutMs, env, verifyBinding })
      : await run(platform.executablePath, probeArgs(platform, model), { cwd, timeoutMs, env });
    return { ...classifyProbe({ ...result, timeoutMs, lenient: acpProbe, fixedReasons: verifyBinding }), ms: now() - started };
  } catch (error) {
    return { ...classifyProbe({ error, timeoutMs, fixedReasons: verifyBinding }), ms: now() - started };
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

// 全部平台并发探测；平台本身装不上/未登录的不再发请求，直接沿用已有检查结论。
export async function probeAllPlatforms(platforms, options = {}) {
  const jobs = [];
  for (const platform of platforms) {
    const runnable = isAcp(platform.use) ? platform.acpCommand?.length : platform.executablePath;
    // 登录状态命令检查的是默认 CLI 账户。显式运行参数可能选用另一个 provider。
    const explicitNativeConfig = options.verifyBinding && !isAcp(platform.use) && platform.nativeArgs?.length;
    if (platform.availability === 'unavailable' || (platform.availability === 'unauthenticated' && !explicitNativeConfig) || !runnable) {
      jobs.push(Promise.resolve([{ platformId: platform.id, family: '—', model: '', status: 'fail', reason: platform.unavailableReason || (platform.availability === 'unauthenticated' ? '未登录' : '平台不可用'), ms: 0, skipped: true }]));
      continue;
    }
    let models = platform.models || [];
    if (options.includeDefault && platform.use === 'codex' && !models.length && !platform.defaultModel) {
      const { stdout, error } = await runCli(platform.executablePath, [...(platform.nativeArgs || []), 'debug', 'models'], {
        cwd: tmpdir(), timeoutMs: 5000, env: options.env || process.env,
      });
      if (!error) {
        try {
          const catalog = JSON.parse(stdout);
          const entries = Array.isArray(catalog) ? catalog : catalog?.models;
          if (Array.isArray(entries)) models = entries.map(item => item?.slug || item?.id).filter(Boolean);
        } catch { /* This installed CLI did not report a JSON model catalog. */ }
      }
    }
    const families = latestPerFamily(models);
    // Fresh installs also try the account's registered default, which may predate the newest model in that family.
    if (options.includeDefault && platform.defaultModel && !ALIAS_SKIP.has(platform.defaultModel)
      && !families.some(item => item.model === platform.defaultModel)) {
      families.push({ family: modelFamily(platform.defaultModel), model: platform.defaultModel });
    }
    jobs.push(Promise.all(families.map(async ({ family, model }) => ({ platformId: platform.id, family, model, ...(await probeModel(platform, model, options)) }))));
  }
  return (await Promise.all(jobs)).flat();
}
