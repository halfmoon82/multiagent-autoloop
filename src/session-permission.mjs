// 按会话 kind 的 ACP 权限裁定（纯函数，无副作用；审计与连接由 scheduling-session.mjs 负责）。
// 原则：提示词护栏无强制层不构成约束，权限在这里机械化强制；任何无法识别的请求一律 fail closed。
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePrCreate } from './pr-review-chain.mjs';

export const HUB_SERVER = 'autoloop-hub';
export const HUB_READ_TOOLS = ['list_rules', 'list_runs', 'list_cards', 'read_console_doc'];
// 受控写：自愈恢复/暂停/重触发。
export const HUB_WRITE_TOOLS = ['resume_rule', 'pause_rule', 'run_rule'];
// 受控取消（#1512）：调度会话取消所属项目 DAG run 的唯一受控 MCP 入口。
// 权限层只做 runId 形状核验（CANCEL_RUN_ID_RE 单一口径，杜绝任意 URL）；
// 归属校验（活动调度会话、同项目、root run、authorizationBasis 一致）在
// hub-tools/sched-action 执行层完成，本放行不扩权、不豁免审计。
export const HUB_CANCEL_TOOL = 'dag_cancel';
// 与 sched-action.CANCEL_RUN_ID_RE 同口径；不 import 以免 config→session-permission→sched-action→dag-run 循环加载。
const CANCEL_RUN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// 普通会话允许直推的分支前缀；其余（main/master/release/裸 HEAD/tag 等）一律拒绝。
// rework/ 是 PR 返工分支命名（2026-12-26 补：返工 worker 被要求 push 原分支，此前漏在预授权外）。
// feature/ 是主人全局分支规范指定的前缀（2026-12-27 补：只收 feat/ 导致 feature/* PR 返工被拒）。
const FEATURE_BRANCH = /^(feature|feat|fix|hotfix|chore|docs|refactor|test|perf|ci|build|rework)\/[A-Za-z0-9._/-]+$/;
const WRAPPERS = new Set(['env', 'sudo', 'command', 'time', 'nohup', 'exec', 'nice', 'builtin', 'xargs']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const SHELL_RESERVED = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', 'time']);
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix']);
const PUSH_OPTION_WITH_VALUE = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);
const PUSH_DENIED_FLAGS = new Set(['--force', '--force-if-includes', '--delete', '--mirror', '--all', '--prune']);
// 与 push 同等分析的推送子命令：send-pack 是 push 的底层传输命令（旧名 push-pack），
// refspec 语义一致，直推受保护分支同样弹卡/走落盘核验（main 既有缺口，2026-11-30 补上）。
const PUSH_LIKE_SUBS = new Set(['push', 'send-pack', 'push-pack']);
const REPO_VISIBILITY_REASON = '将创建或改为公开仓库';
const GH_REPO_CREATE_VALUE_FLAGS = new Set(['-d', '--description', '-g', '--gitignore', '-h', '--homepage', '-l', '--license', '-r', '--remote', '-s', '--source', '-t', '--team', '-p', '--template']);
const GH_REPO_EDIT_VALUE_FLAGS = new Set(['--add-topic', '--default-branch', '-d', '--description', '-h', '--homepage', '--remove-topic', '--squash-merge-commit-message']);
const GH_API_VALUE_FLAGS = new Set(['--cache', '-H', '--header', '--hostname', '-q', '--jq', '-p', '--preview', '-t', '--template']);

export const deny = reason => ({ allow: false, reason });
export const permit = reason => ({ allow: true, reason });
// 需要主人当场决定：不自动放行也不硬拒绝，由会话内决策卡把请求交给主人（allow_once / reject_once 二选一）。
export const ask = reason => ({ allow: false, ask: true, reason });

// ---- 路径边界 ----
function resolveReal(target) {
  let current = path.resolve(target);
  const rest = [];
  for (;;) {
    try { return path.join(realpathSync(current), ...rest.reverse()); }
    catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return null;
      const parent = path.dirname(current);
      if (parent === current) return null;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

// target 必须在 root 内（realpath 后比较）；目标本身是符号链接一律拒绝；尚不存在的新文件按最近存在的祖先解析。
export function isWithin(root, target) {
  if (!root || !target || !path.isAbsolute(target)) return false;
  let realRoot;
  try { realRoot = realpathSync(root); } catch { return false; }
  try { if (lstatSync(target).isSymbolicLink()) return false; }
  catch (error) { if (error.code !== 'ENOENT') return false; }
  const resolved = resolveReal(target);
  return Boolean(resolved) && (resolved === realRoot || resolved.startsWith(realRoot + path.sep));
}

// ---- 受信写入目录（Q1 2026-12-04：只放知识库与 Claude 记忆目录，不含 /tmp）----
// 默认值在调用时按当前 HOME 解析；`*` 只匹配一层目录名。配置项 trustedWritePaths 覆盖默认（见 config.mjs）。
export function defaultTrustedWritePaths(home = os.homedir()) {
  return [path.join(home, 'Documents', 'knowledge-base'), path.join(home, '.claude', 'projects', '*', 'memory')];
}

// 规范化配置值：缺省用默认；显式 [] 表示不信任任何目录；类型非法告警回退默认；非绝对路径条目丢弃；~/ 按 home 展开。
export function normalizeTrustedWritePaths(value, home = process.env.HOME || os.homedir()) {
  if (value === undefined || value === null) return defaultTrustedWritePaths(home);
  if (!Array.isArray(value)) {
    console.warn('[config] trustedWritePaths 需为字符串数组，已回退默认');
    return defaultTrustedWritePaths(home);
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const expanded = item === '~' || item.startsWith('~/') ? path.join(home || '', item.slice(1)) : item;
    if (path.isAbsolute(expanded)) out.push(path.normalize(expanded));
    else console.warn(`[config] trustedWritePaths 条目 ${JSON.stringify(item)} 不是绝对路径，已忽略`);
  }
  return out;
}

// 运行路径的配置接线：每次裁定现读 AGENT_AUTOLOOP_HOME/config.json 的 trustedWritePaths，改配置无需重启。
// 没有数据目录或没有 config.json 用默认；config.json 存在但读不了/不是合法 JSON 时不信任任何目录（fail closed，出卡）。
export function trustedWritePathsFromConfig(root = process.env.AGENT_AUTOLOOP_HOME, home = process.env.HOME || os.homedir()) {
  if (!root) return defaultTrustedWritePaths(home);
  let config;
  try { config = JSON.parse(readFileSync(path.join(root, 'config.json'), 'utf8')); }
  catch (error) { return error?.code === 'ENOENT' ? defaultTrustedWritePaths(home) : []; }
  if (!config || typeof config !== 'object') return [];
  return normalizeTrustedWritePaths(config.trustedWritePaths, home);
}

// 把受信目录模式展开成真实存在的目录；不存在、不是目录、本身是符号链接的一律不算（不存在不放行）。
export function expandTrustedRoots(patterns) {
  const roots = [];
  for (const pattern of Array.isArray(patterns) ? patterns : []) {
    if (typeof pattern !== 'string' || !path.isAbsolute(pattern)) continue;
    let candidates = [path.parse(pattern).root];
    for (const part of path.normalize(pattern).slice(path.parse(pattern).root.length).split(path.sep).filter(Boolean)) {
      const next = [];
      for (const base of candidates) {
        if (part === '..') continue; // 受信目录配置里的 .. 不展开，整条丢弃
        if (part.includes('*')) {
          if (part !== '*') continue; // 只支持整段 `*`
          try { for (const entry of readdirSync(base, { withFileTypes: true })) if (entry.isDirectory()) next.push(path.join(base, entry.name)); } catch { /* 目录不存在 */ }
        } else next.push(path.join(base, part));
      }
      candidates = next;
    }
    for (const dir of candidates) {
      try { const st = lstatSync(dir); if (st.isDirectory() && !st.isSymbolicLink()) roots.push(dir); } catch { /* 不存在不放行 */ }
    }
  }
  return roots;
}

function isWithinTrusted(roots, target) { return roots.some(root => isWithin(root, target)); }

// ---- shell 命令分析（普通会话）----
const NO_HEREDOC = Object.freeze({
  stripped: '', unquotedDynamicBodies: [], shellHeredocs: [], hasHeredoc: false,
  hasUnquotedCommandSub: false, unterminated: false, invalidDelimiter: false,
});

function bodyHasCommandSub(body) {
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\') { i += 1; continue; }
    if (ch === '`' || (ch === '$' && body[i + 1] === '(')) return true;
  }
  return false;
}

function isArithmeticClose(command, openIdx) {
  let depth = 0;
  for (let k = openIdx + 2; k < command.length; k += 1) {
    const c = command[k];
    if (c === '\n' || c === "'" || c === '"' || c === '`') return false;
    if (c === '\\' && k + 1 < command.length) { k += 1; continue; }
    if (c === '$' && command[k + 1] === '(') {
      let sub = 1;
      let q = null;
      k += 2;
      while (k < command.length && sub > 0) {
        const sc = command[k];
        if (q === "'") { if (sc === "'") q = null; k += 1; continue; }
        if (q === '"') { if (sc === '\\') { k += 2; continue; } if (sc === '"') q = null; k += 1; continue; }
        if (sc === '\\') { k += 2; continue; }
        if (sc === "'" || sc === '"') { q = sc; k += 1; continue; }
        if (sc === '(') sub += 1;
        else if (sc === ')') sub -= 1;
        k += 1;
      }
      if (sub !== 0) return false;
      k -= 1;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') {
      if (depth === 0) return command[k + 1] === ')';
      depth -= 1;
    }
  }
  return false;
}

function isArithmeticStart(segText) {
  const trimmed = segText.trim();
  return !trimmed || /^(?:if|elif|while|until|for|!)$/.test(trimmed);
}

// 按词法读一个 shell 词：引号/转义/$(…)/反引号都算同一词。tokenize 会在 `(`/`)` 处切段并把整词标
// quoted，段首赋值（`FOO=$(pwd)`、`FOO="bar"`）会把真实命令词挤到后续段，导致 shell heredoc 正文漏审。
function skipCommandSub(text, start) {
  let depth = 0;
  let quote = null;
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') { if (ch === '\\') { i += 1; continue; } if (ch === '"') quote = null; continue; }
    if (ch === '\\') { i += 1; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') { depth -= 1; if (depth === 0) return i + 1; }
  }
  return text.length;
}

function skipBacktick(text, start) {
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === '\\') { i += 1; continue; }
    if (text[i] === '`') return i + 1;
  }
  return text.length;
}

function readShellWord(text, start) {
  let i = start;
  let value = '';
  let quoted = false;
  let dynamic = false;
  let prefixQuoted = false;
  let sawUnquotedEq = false;
  const markQuoted = () => { quoted = true; if (!sawUnquotedEq) prefixQuoted = true; };
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch) || ';|&<>()'.includes(ch)) break;
    if (ch === "'") {
      markQuoted();
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end;
      value += text.slice(i + 1, stop);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (ch === '"') {
      markQuoted();
      i += 1;
      while (i < text.length && text[i] !== '"') {
        const c = text[i];
        if (c === '\\' && i + 1 < text.length) { value += text[i + 1]; i += 2; continue; }
        if (c === '$' && text[i + 1] === '(') { const end = skipCommandSub(text, i); value += text.slice(i, end); dynamic = true; i = end; continue; }
        if (c === '`') { const end = skipBacktick(text, i); value += text.slice(i, end); dynamic = true; i = end; continue; }
        if (c === '$') dynamic = true;
        value += c; i += 1;
      }
      if (i < text.length) i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) { markQuoted(); value += text[i + 1]; i += 2; continue; }
    if (ch === '$' && text[i + 1] === '(') {
      markQuoted();
      const end = skipCommandSub(text, i);
      value += text.slice(i, end);
      dynamic = true;
      i = end;
      continue;
    }
    if (ch === '`') { markQuoted(); const end = skipBacktick(text, i); value += text.slice(i, end); dynamic = true; i = end; continue; }
    if (ch === '$') dynamic = true;
    value += ch;
    if (ch === '=' && !sawUnquotedEq) sawUnquotedEq = true;
    i += 1;
  }
  const assignment = sawUnquotedEq && !prefixQuoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(value);
  return { word: { value, quoted, dynamic, assignment }, next: i };
}

// 重定向操作符连同目标词一起跳过（`2>err bash`、`<in bash`），目标词不能当命令词。
function skipRedirect(text, start) {
  const m = /^(?:[0-9]+)?(?:<<<|<<-|<<|<>|>>|<|>)/.exec(text.slice(start));
  if (!m) return start;
  let j = start + m[0].length;
  if (text[j] === '&' && /^[0-9-]/.test(text.slice(j + 1))) {
    j += 1;
    while (j < text.length && /[0-9-]/.test(text[j])) j += 1;
    return j;
  }
  if (text[j] === '&' || text[j] === '|') j += 1;
  while (j < text.length && /\s/.test(text[j])) j += 1;
  return j < text.length ? readShellWord(text, j).next : j;
}

function segmentIsShell(segText) {
  // 命令词按词法定位：跳过未加引号的保留字（then/do/if/! 等）、段首赋值（值可含引号或平衡的 $(…)）、
  // WRAPPERS 及其选项；命令词动态（$VAR/$(…)/反引号）无法静态判定，保守按 shell 审查 heredoc 正文。
  let i = 0;
  for (;;) {
    while (i < segText.length && /\s/.test(segText[i])) i += 1;
    if (i >= segText.length) return false;
    const redirected = skipRedirect(segText, i);
    if (redirected !== i) { i = redirected; continue; }
    const { word, next } = readShellWord(segText, i);
    if (next === i) { i += 1; continue; }
    i = next;
    const name = path.basename(word.value);
    if (!word.quoted && !word.dynamic && SHELL_RESERVED.has(word.value)) continue;
    if (word.assignment) continue;
    if (!word.dynamic && WRAPPERS.has(name)) {
      for (;;) {
        let j = i;
        while (j < segText.length && /\s/.test(segText[j])) j += 1;
        if (j < segText.length) {
          const r = skipRedirect(segText, j);
          if (r !== j) { i = r; continue; }
        }
        const peek = readShellWord(segText, j);
        if (peek.next === j) break;
        if (!peek.word.quoted && !peek.word.dynamic && peek.word.value.startsWith('-')) { i = peek.next; continue; }
        break;
      }
      continue;
    }
    if (word.dynamic) return true;
    return SHELLS.has(name) || name === 'eval';
  }
}

function segmentChangesDir(segText) {
  return tokenize(segText).some(tokens => {
    const head = segmentHead(tokens);
    return Boolean(head && (head.name === 'cd' || head.name === 'pushd' || head.name === 'popd'));
  });
}

// 识别 POSIX heredoc：引号/反斜杠定界符禁展开，跳过非 shell 正文；喂给 SHELLS/eval 的正文（含管道与
// 命令替换内）保留至 shellHeredocs 供递归审查。跳过算术 << 并递归跟踪双引号内的 $(...) 作用域。
function stripHeredocs(command) {
  if (!command.includes('<<')) return { ...NO_HEREDOC, stripped: command };
  let stripped = '';
  const unquotedDynamicBodies = [];
  const shellHeredocs = [];
  let hasHeredoc = false;
  let hasUnquotedCommandSub = false;
  let unterminated = false;
  let invalidDelimiter = false;
  let topSegIndex = 0;

  const scanScope = (start, { stopChar = null, arith = false, inShell = false, fixedTopSeg = 0, depth = 0 } = {}) => {
    if (depth > 16) { unterminated = true; return command.length - 1; }
    let pending = [];
    let pipelineHeredocs = [];
    let segStart = stripped.length;
    let hasCd = false;
    let quote = null;
    let parenDepth = 0;

    const currentTopSeg = () => (depth === 0 ? topSegIndex : fixedTopSeg);
    const finishSegment = (endPipeline = false) => {
      const segText = stripped.slice(segStart);
      if (segmentIsShell(segText)) {
        for (const item of pipelineHeredocs) item.feedsShell = true;
      }
      if (depth > 0 && segmentChangesDir(segText)) hasCd = true;
      if (depth === 0) topSegIndex += tokenize(segText).length; // 与 commandWriteBoundary 的 tokenize(stripped) 段号逐段对齐
      if (endPipeline) pipelineHeredocs = [];
      segStart = stripped.length;
    };
    const flushPending = (fromIdx) => {
      let pos = fromIdx;
      const queue = pending;
      pending = [];
      for (const spec of queue) {
        const bodyLines = [];
        let closed = false;
        while (pos + 1 < command.length) {
          const lineStart = pos + 1;
          const nl = command.indexOf('\n', lineStart);
          const end = nl === -1 ? command.length : nl;
          const line = command.slice(lineStart, end);
          pos = nl === -1 ? command.length - 1 : nl;
          const candidate = spec.stripTabs ? line.replace(/^\t+/, '') : line;
          if (candidate === spec.delimiter) { closed = true; break; }
          bodyLines.push(line);
        }
        if (!closed) unterminated = true;
        // 已闭合的 heredoc 正文已从 stripped 剔除，留着 `<<'EOF'` 会让 bash -c/eval 递归把参数当成未闭合；等长补空格不挪动下标。
        else stripped = stripped.slice(0, spec.opStart) + ' '.repeat(spec.opEnd - spec.opStart) + stripped.slice(spec.opEnd);
        if (bodyLines.length) {
          const rawBody = bodyLines.join('\n');
          const body = spec.stripTabs ? bodyLines.map(line => line.replace(/^\t+/, '')).join('\n') : rawBody;
          if (!spec.isQuoted && bodyHasCommandSub(rawBody)) {
            hasUnquotedCommandSub = true;
            unquotedDynamicBodies.push(body);
          }
          if (spec.feedsShell) {
            shellHeredocs.push({ body, topSegIndex: spec.topSegIndex, dynamicSub: spec.dynamicSub });
          }
        }
      }
      return pos;
    };

    let i = start;
    for (; i < command.length; i += 1) {
      const ch = command[i];
      if (arith) {
        if (ch === '$' && command[i + 1] === '(') {
          if (command[i + 2] === '(' && isArithmeticClose(command, i + 1)) {
            stripped += '$((';
            i = scanScope(i + 3, { arith: true, inShell, fixedTopSeg: currentTopSeg(), depth: depth + 1 });
          } else {
            stripped += '$(';
            i = scanScope(i + 2, { stopChar: ')', inShell, fixedTopSeg: currentTopSeg(), depth: depth + 1 });
          }
          continue;
        }
        if (ch === '(') { parenDepth += 1; stripped += ch; continue; }
        if (ch === ')') {
          if (parenDepth === 0 && command[i + 1] === ')') { stripped += '))'; return i + 1; }
          if (parenDepth > 0) parenDepth -= 1;
          stripped += ch;
          continue;
        }
        if (ch === '<' && command[i + 1] === '<') { stripped += '<<'; i += 1; continue; }
        stripped += ch;
        continue;
      }
      if (quote === "'") {
        stripped += ch;
        if (ch === "'") quote = null;
        continue;
      }
      if (quote === '"') {
        if (ch === '\\' && i + 1 < command.length) { stripped += command.slice(i, i + 2); i += 1; continue; }
        if (ch === '$' && command[i + 1] === '(') {
          const childInShell = inShell || segmentIsShell(stripped.slice(segStart));
          if (command[i + 2] === '(' && isArithmeticClose(command, i + 1)) {
            stripped += '$((';
            i = scanScope(i + 3, { arith: true, inShell: childInShell, fixedTopSeg: currentTopSeg(), depth: depth + 1 });
          } else {
            stripped += '$(';
            i = scanScope(i + 2, { stopChar: ')', inShell: childInShell, fixedTopSeg: currentTopSeg(), depth: depth + 1 });
          }
          continue;
        }
        stripped += ch;
        if (ch === '"') quote = null;
        continue;
      }
      if (ch === '\\' && i + 1 < command.length) { stripped += command.slice(i, i + 2); i += 1; continue; }
      if (ch === "'" || ch === '"') { quote = ch; stripped += ch; continue; }
      if (ch === '#' && (i === start || /[\s;&|()]/.test(command[i - 1]))) {
        while (i < command.length && command[i] !== '\n') stripped += command[i++];
        if (i < command.length) i -= 1;
        continue;
      }
      if (ch === '$' && command[i + 1] === '(') {
        const childInShell = inShell || segmentIsShell(stripped.slice(segStart));
        if (command[i + 2] === '(' && isArithmeticClose(command, i + 1)) {
          stripped += '$((';
          i = scanScope(i + 3, { arith: true, inShell: childInShell, fixedTopSeg: currentTopSeg(), depth: depth + 1 });
        } else {
          stripped += '$(';
          i = scanScope(i + 2, { stopChar: ')', inShell: childInShell, fixedTopSeg: currentTopSeg(), depth: depth + 1 });
        }
        continue;
      }
      if (ch === '(' && command[i + 1] === '(' && isArithmeticStart(stripped.slice(segStart)) && isArithmeticClose(command, i)) {
        stripped += '((';
        i = scanScope(i + 2, { arith: true, inShell, fixedTopSeg: currentTopSeg(), depth: depth + 1 });
        continue;
      }
      if (ch === stopChar) {
        finishSegment(true);
        stripped += ch;
        if (pending.length) i = flushPending(i);
        return i;
      }
      if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || ch === '(' || ch === ')') {
        const segTextBefore = stripped.slice(segStart);
        const endsWithSinglePipe = ch === '\n' && /\|$/.test(segTextBefore.trimEnd()) && !/\|\|$/.test(segTextBefore.trimEnd());
        const isAndSep = ch === '&' && command[i + 1] === '&';
        const isOrSep = ch === '|' && command[i + 1] === '|';
        const isPipeAmp = ch === '|' && command[i + 1] === '&';
        const isPipe = ch === '|' && !isOrSep;
        const isBgSep = ch === '&' && !isAndSep;
        const prevChar = stripped.length > 0 ? stripped[stripped.length - 1] : '';
        if ((isPipe || isBgSep) && (prevChar === '>' || prevChar === '<')) {
          stripped += ch;
          continue;
        }
        finishSegment(!isPipe && !endsWithSinglePipe);
        stripped += ch;
        if (isAndSep || isOrSep || isPipeAmp) { stripped += command[++i]; }
        segStart = stripped.length;
        if (ch === '\n' && pending.length) {
          i = flushPending(i);
          segStart = stripped.length;
        }
        continue;
      }
      if (ch === '{' || ch === '}') {
        const prev = stripped.length > segStart ? stripped[stripped.length - 1] : '';
        const next = command[i + 1] || '';
        if ((!prev || /[\s;&|\n(){}]/.test(prev)) && (!next || /[\s;&|\n(){}]/.test(next))) {
          finishSegment(true);
          stripped += ch;
          segStart = stripped.length;
          continue;
        }
      }
      if (ch === '<' && command[i + 1] === '<') {
        if (command[i + 2] === '<') {
          let k = i;
          while (k < command.length && command[k] === '<') stripped += command[k++];
          i = k - 1;
          continue;
        }
        hasHeredoc = true;
        let j = i + 2;
        let stripTabs = false;
        if (command[j] === '-') { stripTabs = true; j += 1; }
        while (j < command.length && (command[j] === ' ' || command[j] === '\t')) j += 1;
        let delimiter = '';
        let isQuoted = false;
        let hasWord = false;
        let dQuote = null;
        while (j < command.length) {
          const c = command[j];
          if (dQuote === "'") {
            if (c === "'") dQuote = null; else delimiter += c;
            j += 1; continue;
          }
          if (dQuote === '"') {
            if (c === '\\' && j + 1 < command.length) { delimiter += command[j + 1]; j += 2; continue; }
            if (c === '"') dQuote = null; else delimiter += c;
            j += 1; continue;
          }
          if (c === "'" || c === '"') { dQuote = c; isQuoted = true; hasWord = true; j += 1; continue; }
          if (c === '\\' && j + 1 < command.length) { delimiter += command[j + 1]; isQuoted = true; hasWord = true; j += 2; continue; }
          if (/[\s;&|()<>]/.test(c)) break;
          delimiter += c; hasWord = true; j += 1;
        }
        const opStart = stripped.length;
        stripped += command.slice(i, j);
        const opEnd = stripped.length;
        i = j - 1;
        if (!hasWord || dQuote) invalidDelimiter = true;
        else {
          const spec = {
            delimiter, stripTabs, isQuoted,
            topSegIndex: currentTopSeg(),
            feedsShell: inShell,
            dynamicSub: depth > 0 && hasCd,
            opStart, opEnd,
          };
          pending.push(spec);
          pipelineHeredocs.push(spec);
        }
        continue;
      }
      stripped += ch;
    }
    finishSegment(true);
    if (pending.length) unterminated = true;
    return i;
  };

  scanScope(0);
  return { stripped, unquotedDynamicBodies, shellHeredocs, hasHeredoc, hasUnquotedCommandSub, unterminated, invalidDelimiter };
}

function tokenize(command, onWriteRedirect = () => {}) {
  const segments = [];
  let tokens = []; let text = ''; let quoted = false; let has = false; let quote = null;
  const endToken = () => { if (has) tokens.push({ text, quoted }); text = ''; quoted = false; has = false; };
  const endSegment = () => { endToken(); if (tokens.length) segments.push(tokens); tokens = []; };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") { if (ch === "'") quote = null; else text += ch; continue; }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) { text += command[++i]; continue; }
      if (ch === '"') quote = null; else text += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; quoted = true; has = true; continue; }
    if (ch === '\\' && i + 1 < command.length) { text += command[++i]; has = true; continue; }
    if (/\s/.test(ch) && ch !== '\n') { endToken(); continue; }
    if (';&|\n()'.includes(ch)) { endSegment(); continue; }
    // POSIX 里 { } 只有独立成词时才是命令分组；词内花括号（如 gh api repos/{owner}/{repo}）属于参数本体。
    if ((ch === '{' || ch === '}') && !has && (i + 1 === command.length || /[\s;&|\n(){}]/.test(command[i + 1]))) { endSegment(); continue; }
    if (ch === '>' || ch === '<') {
      // 重定向不作为 push refspec；写目标另交工作区裁定，不能随参数一起丢弃。
      if (/^[0-9]+$/.test(text)) { text = ''; has = false; } // fd 数字前缀（`2>` 的 2）不是参数
      let j = i + 1;
      while (j < command.length && command[j] === ch) j += 1; // >> / <<
      if (command[j] === '&' && /^[0-9-]/.test(command[j + 1] || '')) { // >&1 / <&- ：fd 复制不是文件写入
        j += 1;
        while (j < command.length && /[0-9-]/.test(command[j])) j += 1;
      } else {
        if (command[j] === '&' || command[j] === '|') j += 1; // >&file / >|file
        while (j < command.length && /\s/.test(command[j]) && command[j] !== '\n') j += 1;
        const start = j;
        let fileQuote = null; // 目标文件名（可带引号/反斜杠）一并吃掉
        while (j < command.length) {
          const c = command[j];
          if (fileQuote) { if (c === '\\' && fileQuote === '"') j += 1; else if (c === fileQuote) fileQuote = null; j += 1; continue; }
          if (c === "'" || c === '"') { fileQuote = c; j += 1; continue; }
          if (c === '\\') { j += 2; continue; }
          if (/\s/.test(c) || ';&|(){}'.includes(c)) break;
          j += 1;
        }
        if (ch === '>') onWriteRedirect(command.slice(start, j), segments.length);
      }
      i = j - 1;
      continue;
    }
    text += ch; has = true;
  }
  endSegment();
  return segments;
}

// Conservative inspection subset for native hooks before design approval.
// gh 只读子命令白名单：list/view/checks/diff 等不产生写操作；api/close/merge 等一律不算。
const GH_READONLY = Object.freeze({
  issue: new Set(['list', 'view']), pr: new Set(['list', 'view', 'checks', 'diff']),
  run: new Set(['list', 'view']), release: new Set(['list', 'view']), workflow: new Set(['list', 'view']), repo: new Set(['view']),
});
function isGhReadOnly(tokens) {
  const texts = tokens.map(token => token.text);
  if (texts[0] !== 'gh') return false;
  return Boolean(GH_READONLY[texts[1]]?.has(texts[2]));
}
// 只读 git 子命令 fail-closed 白名单：仅放行无副作用全局参数下的只读检查子命令，
// 拒绝 -c/-C/--exec-path/--git-dir/--work-tree/--namespace/--super-prefix/--output/--ext-diff/--textconv/ext:: 等。
const GIT_READONLY_GLOBAL_FLAGS = new Set([
  '--no-pager',
  '--no-optional-locks',
  '--literal-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-replace-objects',
  '-P',
]);
const GIT_READONLY_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree']);
const GIT_READONLY_DENIED_ARG = /^(?:--output|--ext-diff|--textconv|--exec|--exec-path|--work-tree|--namespace|--super-prefix|--no-index|--upload-pack|--receive-pack)(?:=|$)/;
function isGitReadOnly(tokens) {
  if (!Array.isArray(tokens) || tokens.length < 2 || tokens[0]?.text !== 'git') return false;
  let i = 1;
  while (i < tokens.length && tokens[i].text.startsWith('-')) {
    if (!GIT_READONLY_GLOBAL_FLAGS.has(tokens[i].text)) return false;
    i += 1;
  }
  const sub = tokens[i]?.text;
  if (!sub || !GIT_READONLY_SUBCOMMANDS.has(sub)) return false;
  for (let j = i + 1; j < tokens.length; j += 1) {
    const arg = tokens[j].text;
    if (GIT_READONLY_DENIED_ARG.test(arg) || /ext::/i.test(arg)) return false;
    if (sub !== 'ls-files' && /^-o(?:$|.)/.test(arg)) return false;
  }
  return true;
}
// 元字符检查按引号语义：单引号内完全字面（整体剔除）；双引号内 ()[]{}| 字面但 $ ` 仍会展开（保留判定）；
// 引号外一律按元字符拒绝。此前对原始串一刀切，rg 'a|(b)' 这类带正则的只读检索全被误判（2026-12-05 主人实证）。
function hasUnquotedMeta(command) {
  let rest = '';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "'") { const end = command.indexOf("'", i + 1); if (end < 0) return true; i = end; rest += ' '; continue; }
    if (ch === '"') {
      let j = i + 1; let danger = false;
      while (j < command.length && command[j] !== '"') { if (command[j] === '\\') { j += 2; continue; } if (command[j] === '$' || command[j] === '`') danger = true; j += 1; }
      if (j >= command.length || danger) return true;
      i = j; rest += ' '; continue;
    }
    rest += ch;
  }
  return /[$`<>()[\]{}]/.test(rest);
}
export function isReadOnlyInspectionCommand(command) {
  if (typeof command !== 'string' || hasUnquotedMeta(command)) return false;
  const segments = tokenize(command);
  const allowed = new Set(['cat', 'head', 'tail', 'pwd', 'ls', 'wc', 'grep', 'rg']);
  return segments.length > 0 && segments.every(tokens => (allowed.has(tokens[0]?.text) || isGhReadOnly(tokens) || isGitReadOnly(tokens))
    && !tokens.some(token => /^--(?:pre|hostname-bin)(?:=|$)/.test(token.text)));
}

// Shell output files are not represented by ACP edit locations. Resolve literal targets
// with the same realpath boundary; expansions or changed shell scopes require a card.
// 2026-12-17：`cd` 后带重定向前一律出卡，曾让后台 worker（不能问人）被整轮拒绝——
// 实测 `cd X && cmd 2>/dev/null`、`cd X && python y.py > log` 都因此死掉。现改为按段顺序跟踪
// 字面量 cd：能静态确定的目录就按 realpath 判工作区边界，判不了（变量/通配/pushd/popd/cd 无参）
// 才维持出卡。放行面不扩大：任何一次重定向仍必须落在项目工作区内（/dev/null 除外）。
const CD_LITERAL_META = /[$`~*?\[\]{}]/;
function literalCdDir(words) {
  return words.length === 2 && words[1].text !== '' && !words[1].text.startsWith('-') && !CD_LITERAL_META.test(words[1].text)
    ? words[1].text : null;
}
function commandWords(tokens) {
  let i = 0;
  while (i < tokens.length && !tokens[i].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i].text)) i += 1;
  return tokens.slice(i);
}
function isNullRedirect(raw) {
  if (/[$`~*?\[\]{}]/.test(raw)) return false;
  const parsed = tokenize(raw);
  return parsed.length === 1 && parsed[0].length === 1 && parsed[0][0].text === '/dev/null';
}
function commandWriteBoundary(command, workspace, cwd, depth = 0, directoryChanged = false) {
  if (depth > 4) return ask('命令写入范围无法确定，需要主人确认');
  const heredocs = stripHeredocs(command);
  if (heredocs.invalidDelimiter) return ask('heredoc 定界符无法确定，写入范围需要主人确认');
  if (heredocs.unterminated) return ask('heredoc 未闭合，写入范围无法确定，需要主人确认');
  if (heredocs.hasUnquotedCommandSub) return ask('heredoc 含未加引号的命令替换，写入范围无法确定，需要主人确认');
  const targets = [];
  const segments = tokenize(heredocs.stripped, (raw, index) => targets.push({ raw, segment: index }));
  const initial = path.resolve(cwd || workspace || '.');
  let current = initial;
  let dynamic = Boolean(directoryChanged);
  const checkTarget = (raw, dir) => {
    const parsed = tokenize(raw);
    const target = parsed[0]?.[0]?.text;
    if (!target || parsed.length !== 1 || parsed[0].length !== 1 || /[$`~*?\[\]{}]/.test(raw)) return ask('命令重定向写入范围无法确定，需要主人确认');
    if (target !== '/dev/null' && !isWithin(workspace, path.resolve(dir, target))) return ask('命令重定向写入越出项目工作区，需要主人确认');
    return null;
  };
  const checkedShellHeredocs = new Set();
  for (let index = 0; index < segments.length; index += 1) {
    const tokens = segments[index];
    const head = segmentHead(tokens);
    const words = commandWords(tokens);
    const cd = words.length > 0 && path.basename(words[0].text) === 'cd' ? literalCdDir(words) : null;
    const before = current;
    if (words.length > 0 && path.basename(words[0].text) === 'cd') {
      if (cd !== null) {
        current = path.resolve(before, cd);
        if (path.isAbsolute(cd)) dynamic = false; // 绝对路径 cd 之后目录重新确定
      } else dynamic = true;
    } else if (head && (head.name === 'pushd' || head.name === 'popd')) dynamic = true;
    const dir = words.length > 0 && path.basename(words[0].text) === 'cd' ? before : current;
    const written = targets.filter(item => item.segment === index);
    for (const item of written) {
      if (isNullRedirect(item.raw)) continue;
      if (dynamic) return ask('命令内切换目录后的写入范围需要主人确认');
      const verdict = checkTarget(item.raw, dir);
      if (verdict) return verdict;
    }
    if (head && SHELLS.has(head.name)) {
      const flag = head.args.findIndex(arg => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
      if (flag >= 0 && head.args[flag + 1]) {
        // 目录不确定时，内层写入以未知目录为基准，不能按外层 cwd 放行，故把状态带进递归。
        const verdict = commandWriteBoundary(head.args[flag + 1], workspace, dir, depth + 1, dynamic);
        if (verdict) return verdict;
      }
    } else if (head && head.name === 'eval') {
      const verdict = commandWriteBoundary(head.args.join(' '), workspace, dir, depth + 1, dynamic);
      if (verdict) return verdict;
    }
    for (const item of heredocs.shellHeredocs) {
      if (item.topSegIndex !== index) continue;
      checkedShellHeredocs.add(item);
      const verdict = commandWriteBoundary(item.body, workspace, dir, depth + 1, dynamic || item.dynamicSub);
      if (verdict) return verdict;
    }
  }
  for (const item of heredocs.shellHeredocs) {
    if (checkedShellHeredocs.has(item)) continue;
    for (const dir of new Set([initial, current])) {
      const verdict = commandWriteBoundary(item.body, workspace, dir, depth + 1, dynamic || item.dynamicSub);
      if (verdict) return verdict;
    }
  }
  // 重定向落在最后一个命令词之后（`cd X && > log`、`( … ) > build.log`、`echo $(pwd) > f`）时，
  // 它记下的段号等于当时已收集的段数，循环匹配不到；这些目标必须补判，否则会静默放过工作区外写入。
  for (const item of targets.filter(item => item.segment >= segments.length)) {
    if (isNullRedirect(item.raw)) continue;
    if (dynamic) return ask('命令内切换目录后的写入范围需要主人确认');
    // 子壳里的 cd 不影响外层目录，两条基准都要落在工作区内才算确定在范围内。
    for (const dir of new Set([initial, current])) {
      const verdict = checkTarget(item.raw, dir);
      if (verdict) return verdict;
    }
  }
  return null;
}

function analyzePush(args) {
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (PUSH_DENIED_FLAGS.has(arg) || arg.startsWith('--force-with-lease') || arg.startsWith('--delete=')) return deny(`禁止 git push ${arg}`);
    if (/^-[A-Za-z]+$/.test(arg) && /[fd]/.test(arg.slice(1))) return deny(`禁止 git push ${arg}（强推/删除）`);
    if (PUSH_OPTION_WITH_VALUE.has(arg)) { i += 1; continue; }
    if (arg.startsWith('-')) continue;
    positional.push(arg);
  }
  if (positional.length < 2) return ask('git push 没有显式写出远端与分支名（裸 push / HEAD 推断），需要主人确认');
  const offLimits = [];
  for (const spec of positional.slice(1)) {
    if (spec.startsWith('+')) return deny('禁止强制推送 refspec（+）');
    if (spec.startsWith(':')) return deny('禁止删除远端分支（:ref）');
    const parts = spec.split(':');
    if (parts.length > 2) return deny(`无法识别的 refspec：${spec}`);
    const dst = (parts[1] ?? parts[0]).replace(/^refs\/heads\//, '');
    const src = (parts.length === 2 ? parts[0] : parts[0]).replace(/^refs\/heads\//, '');
    if (dst.includes('..') || !FEATURE_BRANCH.test(dst)) offLimits.push({ dst, src, raw: spec });
  }
  if (!offLimits.length) return permit('feature 分支推送');
  const verdict = ask(`直推 ${offLimits[0].dst} 不在预授权范围（预授权只含 feature|feat|fix|hotfix|chore|docs|refactor|test|perf|ci|build|rework/<topic> 分支），需要主人确认`);
  // 仅当全部越界目标都是裸 HEAD 时打标，由 decideByKind 在可信工作区解析真实分支并按 FEATURE_BRANCH 复核。
  if (offLimits.every(item => item.raw === 'HEAD')) return { ...verdict, headPush: true };
  // 直推目标全部是 main/master 时带 pushTargets 标记：调度会话据此做「文档级小修」git 核验
  // （protected-push.mjs），证据齐全即按 §10 落盘口径预授权，不再每次惊动主人。
  // 两个收紧（2026-11-30 独立审阅 P1/P2，2026-12-29 支持 detached HEAD 推 HEAD:main）：
  // - src 只允许与 dst 同名或 HEAD：HEAD:main 通过 pushSources 把真实源 ref 传给 verifyDocsOnlyPush；
  //   feat/x:main、main~1:main、HEAD~1:main 等一律维持决策卡；
  // - 混有任何其他目标（tag、其他分支）则整单维持决策卡，不做部分放行。
  if (offLimits.every(item => /^(main|master)$/.test(item.dst) && (item.src === item.dst || item.src === 'HEAD'))) {
    const pushTargets = offLimits.map(item => item.dst);
    return offLimits.every(item => item.src === item.dst)
      ? { ...verdict, pushTargets }
      : { ...verdict, pushTargets, pushSources: offLimits.map(item => item.src) };
  }
  return verdict;
}

function analyzeGhApi(rest) {
  let method = null;
  let hasField = false;
  let hasInput = false;
  let parseError = false;
  let endpoint = null;
  let afterDoubleDash = false;
  const fields = [];
  const pushField = (pair) => {
    const eq = pair.indexOf('=');
    if (eq <= 0) { parseError = true; return; }
    fields.push({ key: pair.slice(0, eq), value: pair.slice(eq + 1) });
  };
  for (let i = 0; i < rest.length; i += 1) {
    let arg = rest[i];
    if (!afterDoubleDash && arg === '--') { afterDoubleDash = true; continue; }
    if (!afterDoubleDash && arg.startsWith('-')) {
      // -i 是 gh api 唯一常见单字母布尔短选项，拆掉以便识别 -iX POST / -if ...
      if (/^-i[A-Za-z]/.test(arg)) arg = `-${arg.slice(2)}`;
      if (arg === '-X' || arg === '--method') {
        if (i + 1 >= rest.length) { parseError = true; continue; }
        method = rest[++i].toUpperCase();
        continue;
      }
      if (arg.startsWith('--method=')) {
        method = arg.slice('--method='.length).toUpperCase();
        if (!method) parseError = true;
        continue;
      }
      if (arg.startsWith('-X') && arg.length > 2) { method = arg.slice(2).toUpperCase(); continue; }
      if (arg === '-f' || arg === '--raw-field' || arg === '-F' || arg === '--field') {
        hasField = true;
        if (i + 1 >= rest.length) { parseError = true; continue; }
        pushField(rest[++i]);
        continue;
      }
      if (arg.startsWith('--raw-field=')) { hasField = true; pushField(arg.slice('--raw-field='.length)); continue; }
      if (arg.startsWith('--field=')) { hasField = true; pushField(arg.slice('--field='.length)); continue; }
      if ((arg.startsWith('-f') || arg.startsWith('-F')) && arg.length > 2) { hasField = true; pushField(arg.slice(2)); continue; }
      if (arg === '--input') {
        hasInput = true;
        if (i + 1 >= rest.length) { parseError = true; continue; }
        i += 1;
        continue;
      }
      if (arg.startsWith('--input=')) { hasInput = true; continue; }
      if (GH_API_VALUE_FLAGS.has(arg)) { i += 1; continue; }
      continue;
    }
    if (!endpoint) endpoint = arg;
  }
  const normalized = endpoint
    ? endpoint.replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0].replace(/^\/+|\/+$/g, '')
    : '';
  const effectiveMethod = method || (hasField || hasInput ? 'POST' : 'GET');
  if (/^(?:user\/repos|orgs\/[^/]+\/repos)$/i.test(normalized)) {
    if (effectiveMethod === 'POST' || (parseError && method !== 'GET')) {
      if (hasInput || parseError) return ask(`${REPO_VISIBILITY_REASON}（gh api POST ${normalized} 参数无法确认 private=true），需要主人确认`);
      const privateFields = fields.filter(f => f.key === 'private');
      const visibilityFields = fields.filter(f => f.key === 'visibility');
      const isPrivate = privateFields.length > 0
        && privateFields.every(f => f.value.toLowerCase() === 'true')
        && visibilityFields.every(f => f.value.toLowerCase() === 'private');
      if (!isPrivate) return ask(`${REPO_VISIBILITY_REASON}（gh api POST ${normalized} 未设置 private=true），需要主人确认`);
    }
    return permit('gh api 仓库创建检查通过');
  }
  if (/^repos\/[^/]+\/[^/]+$/i.test(normalized)) {
    if (effectiveMethod === 'PATCH' || effectiveMethod === 'POST') {
      if (hasInput || parseError) return ask(`${REPO_VISIBILITY_REASON}（gh api ${effectiveMethod} ${normalized} 参数无法确认未改为公开），需要主人确认`);
      const makesPublic = fields.some(f =>
        (f.key === 'private' && f.value.toLowerCase() !== 'true')
        || (f.key === 'visibility' && f.value.toLowerCase() !== 'private'));
      if (makesPublic) return ask(`${REPO_VISIBILITY_REASON}（gh api ${effectiveMethod} ${normalized} 修改了仓库可见性），需要主人确认`);
    }
    return permit('gh api 仓库更新检查通过');
  }
  if (!normalized && parseError) return ask('gh api 参数无法完整解析，需要主人确认');
  return permit('非仓库可见性 gh api 命令');
}

function analyzeGh(args) {
  if (args[0] === 'repo' && (args[1] === 'create' || args[1] === 'new')) {
    let isPrivate = false;
    let nonPrivate = false;
    for (let i = 2; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '--') break;
      if (GH_REPO_CREATE_VALUE_FLAGS.has(arg)) { i += 1; continue; }
      if (arg === '--private' || /^--private=true$/i.test(arg)) { isPrivate = true; continue; }
      if (arg === '--public' || arg === '--internal' || /^--(public|internal)=true$/i.test(arg) || /^--private=(?!true$)/i.test(arg)) {
        nonPrivate = true;
      }
    }
    if (nonPrivate || !isPrivate) return ask(`${REPO_VISIBILITY_REASON}（gh repo ${args[1]} 未显式指定 --private），需要主人确认`);
    return permit('gh repo create --private');
  }
  if (args[0] === 'repo' && args[1] === 'edit') {
    for (let i = 2; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '--') break;
      if (GH_REPO_EDIT_VALUE_FLAGS.has(arg)) { i += 1; continue; }
      if (arg === '--visibility') {
        const value = args[i + 1];
        if (!value || value.toLowerCase() !== 'private') return ask(`${REPO_VISIBILITY_REASON}（gh repo edit --visibility=${value || '<missing>'}），需要主人确认`);
        i += 1;
        continue;
      }
      if (arg.startsWith('--visibility=')) {
        const value = arg.slice('--visibility='.length);
        if (value.toLowerCase() !== 'private') return ask(`${REPO_VISIBILITY_REASON}（gh repo edit --visibility=${value || '<missing>'}），需要主人确认`);
      }
    }
    return permit('gh repo edit 未改为公开');
  }
  if (args[0] === 'api') return analyzeGhApi(args.slice(1));
  return permit('非仓库可见性 gh 命令');
}

function analyzeSegment(tokens, depth) {
  let list = tokens.slice();
  const stripAssignments = () => { while (list.length && !list[0].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(list[0].text)) list.shift(); };
  stripAssignments();
  while (list.length && WRAPPERS.has(path.basename(list[0].text))) {
    list.shift();
    while (list.length && (list[0].text.startsWith('-') || (!list[0].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(list[0].text)))) list.shift();
  }
  if (!list.length) return permit('空命令');
  const command = path.basename(list[0].text);
  if (SHELLS.has(command)) {
    const flagIndex = list.findIndex((token, index) => index > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(token.text));
    if (flagIndex > 0 && list[flagIndex + 1]) return analyzeCommand(list[flagIndex + 1].text, depth + 1);
    return permit('shell 脚本文件（内容不可见）');
  }
  if (command === 'eval') return analyzeCommand(list.slice(1).map(token => token.text).join(' '), depth + 1);
  if (command === 'git') {
    let i = 1;
    let repoOverride = false;
    let inlineAlias = false;
    while (i < list.length && list[i].text.startsWith('-')) {
      if (['-C', '--git-dir', '--work-tree'].includes(list[i].text) || /^--(git-dir|work-tree)=/.test(list[i].text)) repoOverride = true;
      // -c alias.<名>=<命令> 内联定义别名：后续子命令实际是什么无法静态审查（可能就是 push），fail closed。
      // git 的 config section 名大小写不敏感（Alias./ALIAS. 同样生效），检测必须 /i。
      if (list[i].text === '-c' && /^alias\./i.test(list[i + 1]?.text || '')) inlineAlias = true;
      if (/^-calias\./i.test(list[i].text)) inlineAlias = true;
      i += GIT_GLOBAL_WITH_VALUE.has(list[i].text) ? 2 : 1;
    }
    if (inlineAlias) return ask('git -c 内联定义别名（alias.*），实际执行的命令无法静态审查，需要主人确认');
    // reset --hard 丢弃未提交改动、不可恢复：按对外影响出卡（主人 2026-12-01/12-03 口径），不自动放行。
    if (list[i]?.text === 'reset' && list.slice(i + 1).some(token => token.text === '--hard')) return ask('git reset --hard 会丢弃未提交改动且不可恢复，需要主人确认');
    if (PUSH_LIKE_SUBS.has(list[i]?.text)) {
      const verdict = analyzePush(list.slice(i + 1).map(token => token.text));
      // -C/--git-dir/--work-tree 让 push 落在另一个仓库：证据仓库会与推送仓库错绑（审阅 P2-1），剥标记维持决策卡。
      if (repoOverride && (verdict.pushTargets || verdict.headPush)) {
        const { pushTargets, pushSources, headPush, ...rest } = verdict;
        return rest;
      }
      return verdict;
    }
  }
  if (command === 'gh') return analyzeGh(list.slice(1).map(token => token.text));
  return permit('非 push 命令');
}

// 只读或只引入远端内容的 git 子命令：不改变「将被推送的本地提交集合」。
// 其余一切 git 子命令（add/commit/merge/rebase/stash/cherry-pick/checkout/…）都可能在决策之后、
// push 之前把新内容送进受保护分支——链条里出现即剥掉 pushTargets 标记，维持主人决策卡（审阅 P1-1）。
const SAFE_GIT = new Set(['push', 'fetch', 'status', 'diff', 'log', 'show', 'rev-parse', 'describe', 'ls-files', 'ls-remote', 'blame', 'shortlog', 'reflog', 'cat-file', 'for-each-ref', 'grep', 'var', 'whatchanged', 'name-rev', 'merge-base', 'cherry', 'range-diff', 'help', 'version']);
// pull 只在「只从 origin 拉受保护分支本身」时安全（§10 落盘链 `git pull --rebase origin main && git push origin main`）；
// `git pull origin feat/x` 会把别的分支并进 main 再推上去，按 mutating 处理。
const PULL_SAFE_FLAGS = new Set(['--rebase', '--no-rebase', '--ff', '--ff-only', '--no-ff', '--quiet', '-q', '--autostash', '--no-autostash', '--prune', '--no-prune', '--no-tags']);
// 与 git 安全子命令同现也不会改变「将被推送的本地提交集合」的无害命令（只读/纯输出）。
// 不在此列的任何命令（sh -c、eval、make、node、python、xargs……）出现即剥落盘标记（审阅 R2-P1）。
const SAFE_COMMANDS = new Set(['echo', 'printf', 'tail', 'cat', 'head', 'grep', 'wc', 'ls', 'pwd', 'true', ':', 'date', 'test', '[']);
// 能把 git 指到另一个仓库的环境变量赋值（与 git -C 同效，审阅 R2-P2）。
const GIT_REPO_ENV = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_OBJECT_DIRECTORY', 'GIT_INDEX_FILE', 'GIT_NAMESPACE']);

// 段首命令识别（剥赋值与 wrapper），供命令级安全扫描用；返回 null 表示空段。
// 赋值名一并带出：GIT_DIR=… git push 与 git -C 同效（审阅 R2-P2），必须能被扫描看到。
function segmentHead(tokens) {
  let list = tokens.slice();
  const assignments = [];
  const stripAssignments = () => { while (list.length && !list[0].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(list[0].text)) { assignments.push(list[0].text.slice(0, list[0].text.indexOf('='))); list.shift(); } };
  stripAssignments();
  while (list.length && WRAPPERS.has(path.basename(list[0].text))) {
    list.shift();
    while (list.length && list[0].text.startsWith('-')) list.shift();
    stripAssignments();
  }
  if (!list.length) return null;
  const name = path.basename(list[0].text);
  if (name !== 'git') return { name, args: list.slice(1).map(token => token.text), assignments };
  let i = 1;
  let repoOverride = false;
  while (i < list.length && list[i].text.startsWith('-')) {
    if (['-C', '--git-dir', '--work-tree'].includes(list[i].text) || /^--(git-dir|work-tree)=/.test(list[i].text)) repoOverride = true;
    i += GIT_GLOBAL_WITH_VALUE.has(list[i].text) ? 2 : 1;
  }
  const sub = list[i]?.text || '';
  const args = list.slice(i + 1).map(token => token.text);
  return { name, sub, args, repoOverride, assignments };
}

function pullIsSafe(args) {
  const positional = [];
  for (const arg of args) {
    if (PULL_SAFE_FLAGS.has(arg) || /^--rebase=/.test(arg)) continue;
    if (arg.startsWith('-')) return false; // 带值或未知 flag：不猜，按 mutating
    positional.push(arg);
  }
  // 只放行显式「origin + 受保护分支本身」（§10 落盘链形态）：裸 pull 依赖 upstream 配置、
  // 跨分支 refspec（main:master）都可能拉进别的内容，一律按 mutating（审阅 R2-P3）。
  if (positional.length !== 2 || positional[0] !== 'origin') return false;
  return /^(main|master)(:\1)?$/.test(positional[1]);
}

function hasCommandSubstitution(command) {
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') { quote = null; continue; }
      if (ch === '`' || (ch === '$' && command[i + 1] === '(')) return true;
      continue;
    }
    if (ch === '\\') { i += 1; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '`' || (ch === '$' && command[i + 1] === '(')) return true;
  }
  return false;
}

export function analyzeCommand(command, depth = 0) {
  if (depth > 4) return deny('命令嵌套过深，无法审查');
  const text = String(command || '');
  const heredocs = stripHeredocs(text);
  const heredocUnsafe = heredocs.hasUnquotedCommandSub || heredocs.unterminated || heredocs.invalidDelimiter || heredocs.shellHeredocs.length > 0;
  let pending = null; // ask 先记下：同一命令里只要有一处硬拒绝，整条按拒绝处理
  const asks = [];
  const take = result => { if (!result.allow && !result.ask) return result; if (result.ask) { asks.push(result); if (!pending) pending = result; } return null; };
  for (const source of [heredocs.stripped, ...heredocs.unquotedDynamicBodies]) {
    for (const match of source.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) {
      const hit = take(analyzeCommand(match[1] ?? match[2], depth + 1));
      if (hit) return hit;
    }
  }
  for (const item of heredocs.shellHeredocs) {
    const hit = take(analyzeCommand(item.body, depth + 1));
    if (hit) return hit;
  }
  // 命令级安全扫描（审阅 P1-1/P2-1，R2 返工）：段**白名单**——只有 git 安全子命令、受控 cd 与
  // 无害只读命令同现时才保留落盘标记。黑名单不可靠：sh -c/eval/make/node 等任何命令都能在内部
  // 执行 git 改动（R2-P1），出现即剥标记维持决策卡，宁可多问一次不做猜谜。
  let mutating = false;
  let curDir = null;      // cd 链推出的当前目录（绝对路径）；null = 调用方 cwd
  let dirTainted = false; // 目录静态不可判定（相对 cd 无前置、cd -、pushd/popd）
  const pushDirs = [];    // per-push 绑定：每个 push 段记录**当时**的目录（审阅 R2-P2，尾部 cd 不再重绑）
  const segments = tokenize(heredocs.stripped);
  for (const segment of segments) {
    const head = segmentHead(segment);
    if (!head) continue;
    if ((head.assignments || []).some(name => GIT_REPO_ENV.has(name))) { mutating = true; continue; } // GIT_DIR=… 与 -C 同效
    if (head.name === 'cd') {
      const target = head.args?.[0];
      if (!target || target.startsWith('-') || head.args.length !== 1 || CD_LITERAL_META.test(target)) dirTainted = true;
      else if (path.isAbsolute(target)) curDir = path.normalize(target);
      else if (curDir && !dirTainted) curDir = path.normalize(path.join(curDir, target));
      else dirTainted = true;
      continue;
    }
    if (head.name === 'pushd' || head.name === 'popd') { dirTainted = true; continue; }
    if (head.name === 'git') {
      if (head.repoOverride) { mutating = true; continue; }
      if (PUSH_LIKE_SUBS.has(head.sub)) { pushDirs.push(dirTainted ? '?' : curDir); continue; }
      if (head.sub === 'pull') { if (!pullIsSafe(head.args || [])) mutating = true; continue; }
      if (head.sub === 'fetch') { if ((head.args || []).some(arg => arg.includes(':'))) mutating = true; continue; } // fetch refspec 可移动本地分支
      if (!SAFE_GIT.has(head.sub)) mutating = true;
      continue;
    }
    if (!SAFE_COMMANDS.has(head.name)) mutating = true;
  }
  // 分组/子壳括号会改变 cd 的作用域（(cd x) 不外泄、(...) 内 cd 影响内部），静态跟踪不可靠，剥标记。
  const grouping = /[()]/.test(heredocs.stripped.replace(/\$\([^()]*\)|`[^`]*`|'[^']*'|"[^"]*"/g, ''));
  for (const segment of segments) {
    const hit = take(analyzeSegment(segment, depth));
    if (hit) return hit;
  }
  if (!pending) return permit('命令检查通过');
  // pushTargets 只在「所有 ask 都是受保护分支直推」时保留并取并集：
  // `git push origin main && git push origin v1.4.0` 这类混合命令若只核验 main，
  // 未核验的 tag/分支会搭车放行——宁可多弹一次卡，不做部分放行。
  const innerDirs = asks.map(item => item.pushCwd).filter(Boolean);
  const dirs = [...new Set([...pushDirs.filter(dir => dir !== null), ...innerDirs])];
  const dirBroken = dirs.includes('?') || dirs.length > 1 || (pushDirs.includes(null) && dirs.length > 0);
  if (!mutating && !grouping && !dirBroken && !heredocUnsafe && asks.every(item => item.headPush === true) && !hasCommandSubstitution(heredocs.stripped)) {
    return { ...pending, headPush: true, pushCwd: dirs[0] ?? null };
  }
  if (!mutating && !grouping && !dirBroken && !heredocUnsafe && asks.every(item => Array.isArray(item.pushTargets))) {
    const seen = new Set();
    const pushTargets = [];
    const pushSources = [];
    for (const item of asks) {
      for (let i = 0; i < item.pushTargets.length; i += 1) {
        const dst = item.pushTargets[i];
        const src = Array.isArray(item.pushSources) ? item.pushSources[i] : dst;
        const key = `${dst}\0${src}`;
        if (seen.has(key)) continue;
        seen.add(key);
        pushTargets.push(dst);
        pushSources.push(src);
      }
    }
    const merged = { ...pending, pushTargets, pushCwd: dirs[0] ?? null };
    if (pushSources.some((src, i) => src !== pushTargets[i])) merged.pushSources = pushSources;
    return merged;
  }
  const { pushTargets, pushSources, pushCwd, headPush, ...rest } = pending;
  return rest;
}

// ---- 权限矩阵 ----
const VIEW_IMAGE_PATH_KEYS = ['file_path', 'image_path', 'path'];
const DEFERRED_MCP_RE = /^mcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*)__([A-Za-z0-9_-]+)$/;

function viewImagePaths(listedPaths, rawInput) {
  const collected = [...listedPaths];
  if (rawInput && typeof rawInput === 'object') {
    for (const key of VIEW_IMAGE_PATH_KEYS) {
      if (!(key in rawInput) || rawInput[key] === undefined || rawInput[key] === null) continue;
      const value = rawInput[key];
      if (typeof value !== 'string' || !value.trim()) return null;
      collected.push(value.trim());
    }
  }
  return collected.length ? collected : null;
}

function isSymrefFile(gitDir, filePath) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !isWithin(gitDir, filePath)) return true;
    if (!st.isFile()) return false;
    return readFileSync(filePath, 'utf8').trimStart().startsWith('ref:');
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

// 只读解析可信工作区内 .git/HEAD 指向的本地分支；越界、symlink、detached 或 symref 篡改一律 fail closed。
function resolveCurrentBranch(pushDir, workspace) {
  if (!workspace || !pushDir || !isWithin(workspace, pushDir)) return null;
  let realRoot; let current;
  try {
    realRoot = realpathSync(workspace);
    const st = lstatSync(pushDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    current = realpathSync(pushDir);
  } catch { return null; }
  while (current === realRoot || current.startsWith(realRoot + path.sep)) {
    const dotGit = path.join(current, '.git');
    let st;
    try { st = lstatSync(dotGit); } catch (error) {
      if (error?.code !== 'ENOENT' || current === realRoot) return null;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
      continue;
    }
    if (st.isSymbolicLink()) return null;
    let gitDir = null;
    if (st.isDirectory()) gitDir = dotGit;
    else if (st.isFile()) {
      try {
        const match = /^gitdir:\s*(.+?)\r?\n?$/.exec(readFileSync(dotGit, 'utf8'));
        if (!match) return null;
        gitDir = path.resolve(current, match[1].trim());
      } catch { return null; }
    } else return null;
    try {
      const gitDirStat = lstatSync(gitDir);
      if (gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) return null;
      const headFile = path.join(gitDir, 'HEAD');
      const headStat = lstatSync(headFile);
      if (headStat.isSymbolicLink() || !headStat.isFile()) return null;
      const match = /^ref:\s*refs\/heads\/([^\r\n]+)\r?\n?$/.exec(readFileSync(headFile, 'utf8'));
      if (!match) return null;
      const branch = match[1];
      if (!branch || branch.includes('..') || !FEATURE_BRANCH.test(branch)) return null;
      if (isSymrefFile(gitDir, path.join(gitDir, 'refs', 'heads', branch))) return null;
      const commonFile = path.join(gitDir, 'commondir');
      try {
        const commonStat = lstatSync(commonFile);
        if (commonStat.isSymbolicLink() || !commonStat.isFile()) return null;
        const commonDir = path.resolve(gitDir, readFileSync(commonFile, 'utf8').trim());
        const commonDirStat = lstatSync(commonDir);
        if (commonDirStat.isSymbolicLink() || !commonDirStat.isDirectory()) return null;
        if (isSymrefFile(commonDir, path.join(commonDir, 'refs', 'heads', branch))) return null;
      } catch (error) {
        if (error?.code !== 'ENOENT') return null;
      }
      return branch;
    } catch { return null; }
  }
  return null;
}
const text = value => (typeof value === 'string' ? value : '');
function commandOf(call) {
  const raw = call.rawInput ?? call.input;
  const command = raw && typeof raw === 'object' ? raw.command : null;
  if (Array.isArray(command)) return command.map(String).join(' ');
  return text(command) || text(call.title);
}
function cwdOf(call) {
  const raw = call.rawInput ?? call.input;
  return raw && typeof raw === 'object' ? text(raw.cwd) : '';
}

// 合并适配器此前通过 tool_call 通知上报的信息（权限请求常只带 toolCallId）。
export function mergeCall(known, toolCall) {
  const merged = { ...(known || {}) };
  for (const [key, value] of Object.entries(toolCall || {})) if (value !== undefined && value !== null) merged[key] = value;
  return merged;
}

// kind: normal | scheduling | design。返回 { allow, reason, toolKind, command, paths, optionId }。
export function decideByKind({ kind, params, known, workspace, writableDir, trustedWritePaths }) {
  const call = mergeCall(known, params?.toolCall);
  const toolKind = text(call.kind) || null;
  const rawInput = call.rawInput ?? call.input;
  const listedPaths = (Array.isArray(call.locations) ? call.locations : []).map(location => text(location?.path)).filter(Boolean);
  // 部分 ACP 适配器（Easy Code write_file）上报 kind=edit、locations=[]，路径只在 rawInput.file_path。
  const fallbackPath = rawInput && typeof rawInput === 'object' && typeof rawInput.file_path === 'string' ? rawInput.file_path.trim() : '';
  const paths = listedPaths.length ? listedPaths : (fallbackPath ? [fallbackPath] : []);
  const command = toolKind === 'execute' ? commandOf(call) : '';
  // command 供权限卡展示（400 截断）；auditCommand 供审计落盘（4000 截断）——PR 审阅链巡检靠审计里的
  // 完整命令解析 gh pr create 的分支，400 截断曾让长命令开 PR 静默漏登记（2026-12-07 #714/#715/#719 事故）。
  const base = { toolKind, title: text(call.title).slice(0, 200), command: command.slice(0, 400), auditCommand: command.slice(0, 4000), paths };
  const allowOnce = (params?.options || []).find(option => option?.kind === 'allow_once');
  // 拒绝路径优先选 reject_once（没有再选 reject_always）：ACP 协议没有「拒绝」outcome，
  // 若不选 reject 就只能回 cancelled——而 cancelled 的协议语义是「用户打断了本轮」，
  // 上游 agent 会把它误报成主人取消（2026-11-26 设计会话假「取消」事故）。
  const rejectOnce = (params?.options || []).find(option => option?.kind === 'reject_once')
    || (params?.options || []).find(option => option?.kind === 'reject_always');
  const result = verdict => {
    // 批准路径必须有 allow_once 才回 selected；缺失即 fail closed（走拒绝路径，绝不回裸 selected）。
    if ((verdict.allow || verdict.ask) && !allowOnce) verdict = deny('批准路径没有 allow_once 选项（不选 allow_always）');
    const allowAlways = (params?.options || []).find(option => option?.kind === 'allow_always');
    return { ...base, ...verdict, optionId: verdict.allow ? allowOnce.optionId : (rejectOnce?.optionId ?? null), allowOptionId: allowOnce?.optionId ?? null, rejectOptionId: rejectOnce?.optionId ?? null, allowAlwaysOptionId: allowAlways?.optionId ?? null };
  };
  if (!allowOnce && !rejectOnce) return result(deny('请求没有 allow_once/reject_once 选项（不选 allow_always）'));

  // 标题可被工具自报：带 command 的请求是 shell 执行，不论标题怎么写都必须落入 execute 分析，不能按 MCP 放行。
  const hasCommand = rawInput && typeof rawInput === 'object' && rawInput.command != null && rawInput.command !== '';
  const deferredArgs = rawInput && typeof rawInput === 'object' && rawInput.arguments && typeof rawInput.arguments === 'object'
    ? rawInput.arguments : null;
  const deferredHasCommand = Boolean(deferredArgs && deferredArgs.command != null && deferredArgs.command !== '');
  const deferredMcp = !hasCommand && !deferredHasCommand && toolKind === 'other' && text(call.title).trim() === 'DeferExecuteTool'
    && rawInput && typeof rawInput === 'object' && typeof rawInput.toolName === 'string'
    ? DEFERRED_MCP_RE.exec(rawInput.toolName.trim())
    : null;
  const mcp = hasCommand ? null : (/^mcp\.([^.\s]+)\.(\S+)$/.exec(text(call.title)) || deferredMcp);
  const mcpInput = deferredMcp ? deferredArgs : (rawInput && typeof rawInput === 'object' ? rawInput : null);
  if (mcp) {
    if (kind === 'scheduling' && mcp[1] === HUB_SERVER && [...HUB_READ_TOOLS, ...HUB_WRITE_TOOLS].includes(mcp[2])) return result(permit(`Hub 工具 ${mcp[2]}`));
    // #1512 受控取消：仅 autoloop-hub 的 dag_cancel 且 runId 落在受控 ID 白名单才放行（单次取消不需重新询问主人）。
    // 缺失/畸形 runId 一律 deny（fail closed，不询问）；归属与幂等由执行层（hub-tools→sched-action）复核，此处不扩权。
    if (kind === 'scheduling' && mcp[1] === HUB_SERVER && mcp[2] === HUB_CANCEL_TOOL) {
      const runId = mcpInput ? mcpInput.runId : undefined;
      if (typeof runId !== 'string' || !CANCEL_RUN_ID_RE.test(runId.trim())) return result(deny(`受控取消 ${HUB_CANCEL_TOOL} 缺少合法 runId（${CANCEL_RUN_ID_RE.source}）`));
      return result(permit(`Hub 受控取消 ${HUB_CANCEL_TOOL}（runId=${runId.trim()}）`));
    }
    // 2026-12-04 主人定：MCP 服务由主人自己在平台侧配置，普通/设计会话调用直接放行
    // （与已自动放行的本地命令同一信任级——shell 本就能做到 MCP 能做的任何事），不再逐次出确认卡。
    return result(kind === 'scheduling' ? deny(`${kind} 会话不允许 MCP 工具 ${mcp[1]}.${mcp[2]}`) : permit(`MCP 工具 ${mcp[1]}.${mcp[2]}`));
  }
  if (!toolKind) return result(kind === 'scheduling' ? deny('无法识别的权限请求（fail closed）') : ask('无法识别的权限请求，需要主人确认'));

  if (toolKind === 'read' || toolKind === 'search' || toolKind === 'think') return result(permit('只读操作'));
  // design:auth-no-design-readonly-gate（2026-12-03 主人定）：设计会话放行前后权限一致，不再有「只读以外一律询问」。
  // 放行只表示计划确认、可落盘建 DAG；设计会话与普通会话走同一矩阵（工作区内写、本地命令、feature 推送自动放行）。
  // design:auth-six-categories-only：只有 docs/scheduling-contract.md 的 6 类（产品功能/个人隐私/财务/对外影响/
  // 只有主人掌握的凭据或授权/穷举失败）与既有硬拒绝产生决策卡；拿不准分类按对外影响出卡（下方 ask 兜底），
  // 强推、删远端分支仍硬拒绝，reset --hard 等破坏性本地操作按对外影响出卡（analyzeSegment）。
  if (toolKind === 'edit' || toolKind === 'delete') {
    const root = kind === 'scheduling' ? writableDir : workspace;
    if (!root) return result(deny('没有可写范围'));
    if (!paths.length) return result(deny(toolKind === 'delete' ? '删除请求缺少文件路径' : '编辑请求缺少文件路径'));
    if (kind === 'scheduling' && toolKind === 'delete') return result(deny('调度会话不允许删除'));
    // 部分 ACP 适配器上报相对路径（相对会话工作目录）；先按 workspace 解析成绝对路径再判边界，避免工作区内合法操作被误拒。
    const resolvedPaths = paths.map(file => (path.isAbsolute(file) ? file : path.resolve(workspace || root, file)));
    if (toolKind === 'delete' && kind !== 'scheduling' && resolvedPaths.length !== 1) return result(ask('批量删除或删除范围无法确定，需要主人确认'));
    if (resolvedPaths.every(file => isWithin(root, file))) return result(permit(toolKind === 'delete' ? '项目工作区内删除' : kind === 'scheduling' ? '调度脚本目录内编辑' : '项目工作区内编辑'));
    // 受信目录只放行 edit，只对普通与设计会话生效；调度会话不变。单文件删除越出工作区仍询问，避免删除受信内容。
    if (kind !== 'scheduling' && toolKind === 'edit') {
      // 调用方显式传入优先；否则按 AGENT_AUTOLOOP_HOME/config.json 现读（scheduling-session 的真实裁定链走这里）。
      const trusted = expandTrustedRoots(trustedWritePaths ?? trustedWritePathsFromConfig());
      if (trusted.length && resolvedPaths.every(file => isWithin(root, file) || isWithinTrusted(trusted, file))) return result(permit('受信目录内编辑'));
    }
    return result(kind === 'scheduling' ? deny(toolKind === 'delete' ? '调度会话不允许删除' : '调度会话只能编辑 AGENT_AUTOLOOP_HOME/scripts') : ask(toolKind === 'delete' ? '删除越出项目工作区，需要主人确认' : '写入越出项目工作区，需要主人确认'));
  }
  if (kind === 'scheduling') {
    if (toolKind === 'execute' && command) {
      const analysis = analyzeCommand(command);
      if (analysis.reason?.includes(REPO_VISIBILITY_REASON)) {
        return result(deny(analysis.reason.replace(/，需要主人确认$/, '，调度会话禁止执行')));
      }
    }
    return result(deny(`调度会话不允许 ${toolKind}（shell/网络/合并等远端动作由派发的 worker 执行）`));
  }
  // 以下普通会话与设计会话（放行前后同口径）：GitHub 推送 feature 分支 / 开 PR / 合并 PR 已由主人预授权给所有会话。
  if (toolKind === 'fetch') return result(permit('网络访问'));
  if (toolKind === 'execute') {
    if (!command) return result(deny('无法取得待执行命令（fail closed）'));
    const cwd = cwdOf(call);
    if (cwd && !isWithin(workspace, cwd)) return result(ask('命令工作目录越出项目工作区，需要主人确认'));
    const analysis = analyzeCommand(command);
    if (!analysis.allow && !analysis.ask) return result(analysis);
    const boundary = commandWriteBoundary(command, workspace, cwd);
    if (boundary) return result({ ...boundary, cwd: cwd || workspace || '' });
    if (analysis.headPush) {
      const { headPush, pushCwd, ...rest } = analysis;
      const pushDir = pushCwd || cwd || workspace || '';
      const branch = resolveCurrentBranch(pushDir, workspace);
      if (branch) return result({ ...permit(`feature 分支推送（HEAD -> ${branch}）`), cwd: pushDir });
      return result({ ...rest, cwd: cwd || workspace || '' });
    }
    // push 实际目录（命令内 cd 链）必须落在项目工作区内，且核验就用这个目录——证据仓库=推送仓库（审阅 P2-1）。
    if (analysis.pushTargets && analysis.pushCwd && !isWithin(workspace, analysis.pushCwd)) {
      const { pushTargets, pushSources, pushCwd, ...rest } = analysis;
      return result({ ...rest, cwd: cwd || workspace || '' });
    }
    return result({ ...analysis, cwd: analysis.pushCwd || cwd || workspace || '' });
  }
  if (toolKind === 'other' && !hasCommand && text(call.title).trim() === 'ViewImage') {
    const viewPaths = viewImagePaths(listedPaths, rawInput);
    if (!workspace) return result(ask('ViewImage 缺少项目工作区，需要主人确认'));
    if (!viewPaths) return result(ask('ViewImage 缺少有效图片路径，需要主人确认'));
    const resolvedPaths = viewPaths.map(file => (path.isAbsolute(file) ? file : path.resolve(workspace, file)));
    if (resolvedPaths.every(file => isWithin(workspace, file))) return { ...result(permit('只读查看工作区内图片（ViewImage）')), paths: viewPaths };
    return { ...result(ask('ViewImage 图片路径越出项目工作区，需要主人确认')), paths: viewPaths };
  }
  return result(ask(`${kind === 'normal' ? '普通' : kind === 'design' ? '设计' : kind}会话请求 ${toolKind} 类操作，需要主人确认`));
}

// ---- 权限层看到的「成功开 PR」（review-via-chain）----
// 普通会话放行的 shell 调用结束后，适配器会推 tool_call_update(status=completed)。这里把合并后的调用判成
// 「成功执行了 gh pr create」，并尽量从命令输出里读出 PR 链接（gh 成功时把链接打到 stdout）。
// 只认 completed 且退出码不是非 0；读不到输出时 pr/url 为 null，由调用方按分支查 PR。
const PR_URL = /https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)/;

function outputText(call) {
  const parts = [];
  const raw = call.rawOutput;
  if (typeof raw === 'string') parts.push(raw);
  else if (raw && typeof raw === 'object') for (const key of ['stdout', 'output', 'formatted_output', 'aggregated_output']) if (typeof raw[key] === 'string') parts.push(raw[key]);
  for (const item of Array.isArray(call.content) ? call.content : []) {
    const inner = item?.content ?? item;
    if (inner?.type === 'text' && typeof inner.text === 'string') parts.push(inner.text);
  }
  return parts.join('\n');
}

function exitCodeOf(call) {
  const raw = call.rawOutput;
  if (!raw || typeof raw !== 'object') return null;
  for (const key of ['exit_code', 'exitCode', 'code']) if (Number.isInteger(raw[key])) return raw[key];
  return null;
}

export function detectPrCreated(call) {
  if (!call || call.kind !== 'execute' || call.status !== 'completed') return null;
  const exitCode = exitCodeOf(call);
  if (exitCode !== null && exitCode !== 0) return null;
  const parsed = parsePrCreate(commandOf(call));
  if (!parsed) return null;
  const match = PR_URL.exec(outputText(call));
  // 输出里的链接是 gh 实际建 PR 的仓库，优先于命令里的 --repo。
  return { ...parsed, repo: match ? match[1] : parsed.repo, pr: match ? Number(match[2]) : null, url: match ? match[0] : null };
}
