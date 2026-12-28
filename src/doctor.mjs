// 环境/配置自检（只读、可重复）：供安装 playbook 每步自验。不修复、不写任何文件、不在输出里回显凭据或响应正文。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { PLATFORM_CATALOG, defaultCatalog, defaultModelOf, defaultProbeAsync, parseTierAgent, readPlatformModels } from './platform-models.mjs';
import { discoverModelCatalog } from './model-catalog.mjs';
import { isEasyCodeCommand } from './platform-probe.mjs';
import { discoverGitProjects } from './projects.mjs';
import { dagEventType } from './dag-runtime.mjs';
import { resolveProjectsRoot } from './config.mjs';

export const UPSTREAM_URL = 'https://github.com/KKKKhazix/agent-autoloop';
export const MIN_NODE_MAJOR = 24;
const PROBE_TIMEOUT_MS = 8000;

const pass = (id, detail) => ({ id, status: 'pass', detail });
const fail = (id, detail, fix) => ({ id, status: 'fail', detail, fix });
const skip = (id, detail) => ({ id, status: 'skip', detail });
const pending = (id, detail) => ({ id, status: 'pending', detail });

// 域名：小写、无端口/路径/通配、至少两段、不是 IP / localhost（与 spec §3.3 publicHost 口径一致）。
export function isValidPublicHost(value) {
  if (typeof value !== 'string' || value.length > 253) return false;
  if (/^\d+(\.\d+){3}$/.test(value)) return false;
  return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value);
}

function readJson(file) {
  try { return { value: JSON.parse(readFileSync(file, 'utf8')) }; }
  catch (error) { return { error: error.code === 'ENOENT' ? '文件不存在' : `不是有效 JSON（${error.name}）` }; }
}

function checkNode(nodeVersion) {
  const major = Number(String(nodeVersion).replace(/^v/, '').split('.')[0]);
  return major >= MIN_NODE_MAJOR
    ? pass('node-version', `Node ${nodeVersion} ≥ ${MIN_NODE_MAJOR}`)
    : fail('node-version', `Node ${nodeVersion} 低于要求的 ${MIN_NODE_MAJOR}`, `安装 Node.js ${MIN_NODE_MAJOR} 或更高版本后重试（nvm install ${MIN_NODE_MAJOR}）`);
}

function checkLayout(home) {
  if (!home) return fail('home-layout', '未设置 AGENT_AUTOLOOP_HOME', '设置 AGENT_AUTOLOOP_HOME 为仓库外的运行目录绝对路径，参见 docs/setup.md 第 1 节');
  if (!existsSync(home) || !statSync(home).isDirectory()) return fail('home-layout', `运行目录不存在：${home}`, '创建该目录并放入 config.json、rules.json（examples/ 有样例），参见 docs/setup.md');
  const missing = ['config.json', 'rules.json', path.join('app', 'bin', 'agent-autoloop.ts')].filter(rel => !existsSync(path.join(home, rel)));
  if (!missing.length) return pass('home-layout', `运行目录布局完整：${home}`);
  const kernelMissing = missing.some(rel => rel.startsWith('app'));
  const detail = `运行目录缺少：${missing.join('、')}`;
  return fail('home-layout', kernelMissing ? `${detail}。上游内核不随本项目分发，请自行获取：${UPSTREAM_URL}` : detail,
    kernelMissing ? `git clone ${UPSTREAM_URL} "${path.join(home, 'app')}"，按上游 README 安装后确认 app/bin/agent-autoloop.ts 存在` : '按 docs/setup.md 第 1 节补齐缺失文件');
}

async function probe(fetchImpl, url, init = {}, readBody = false) {
  try {
    const res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), ...init });
    let text = '';
    if (readBody && res.status === 200 && res.body) {
      const reader = res.body.getReader();
      const chunks = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 4 * 1024 * 1024) throw new Error('RESPONSE_TOO_LARGE');
          chunks.push(Buffer.from(value));
        }
        text = Buffer.concat(chunks).toString('utf8');
      } finally { await reader.cancel().catch(() => {}); }
    } else { try { await res.body?.cancel(); } catch { /* Status-only probes discard the body. */ } }
    return { status: res.status, location: res.headers?.get?.('location') || '', contentType: res.headers?.get?.('content-type') || '', text };
  } catch (error) { return { error: error?.cause?.code || error?.name || 'ERROR' }; }
}

async function checkConsole(fetchImpl, consoleUrl) {
  const res = await probe(fetchImpl, consoleUrl, {}, true);
  if (res.error) return fail('console-reachable', `控制台不可达 ${consoleUrl}（${res.error}）`, '启动控制台：AGENT_AUTOLOOP_HOME=<运行目录> npm start；或用 AUTOLOOP_CONSOLE_URL 指向实际地址');
  if (res.status !== 200 || !/text\/html/i.test(res.contentType)
    || !/<title>\s*NoMoTo\s*<\/title>/i.test(res.text) || !/src=["']\/app\.mjs["']/.test(res.text)) {
    return fail('console-reachable', `控制台产品页面未核实（HTTP ${res.status}）`, '确认该地址运行的是 NoMoTo 控制台；检查端口、重定向和访问控制');
  }
  const api = await probe(fetchImpl, new URL('/api/state', consoleUrl).href, {}, true);
  let state;
  try { state = JSON.parse(api.text); } catch { /* Never include response bodies in reports. */ }
  if (api.error || api.status !== 200 || !/application\/json/i.test(api.contentType)
    || typeof state?.now !== 'string' || !state?.totals || typeof state.totals !== 'object'
    || !['lines', 'agents', 'runs', 'cards'].every(key => Array.isArray(state?.[key]))) {
    return fail('console-reachable', `控制台 /api/state 与 Hub 就绪未核实（${api.error || `HTTP ${api.status}`}）`, '核对上游中台状态、控制台日志与宿主认证；网络失败不代表凭据过期');
  }
  return pass('console-reachable', `NoMoTo 产品页面及 /api/state 上游状态已核实 ${consoleUrl}`);
}

function checkRules(home) {
  const id = 'rules-draft';
  if (!home) return fail(id, '未设置运行目录，无法校验 rules.json', '先设置 AGENT_AUTOLOOP_HOME');
  const { value, error } = readJson(path.join(home, 'rules.json'));
  if (error) return fail(id, `rules.json ${error}`, '用控制台表单或 examples/rules.example.json 生成合法规则文件');
  if (!value || typeof value !== 'object' || !Array.isArray(value.rules)) return fail(id, 'rules.json 缺少 rules 数组', '参照 examples/rules.example.json 修正结构');
  const agents = value.agents && typeof value.agents === 'object' ? value.agents : {};
  const problems = [];
  value.rules.forEach((rule, index) => {
    const label = `规则 ${rule?.name || `#${index + 1}`}`;
    if (!rule || typeof rule.name !== 'string' || !rule.name.trim()) problems.push(`规则 #${index + 1} 缺少 name`);
    else if (!rule.when || !(typeof rule.when.cron === 'string' || (rule.when.source && Array.isArray(rule.when.types)))) problems.push(`${label} 缺少有效触发方式 when`);
    if (rule && !agents[rule.to]) problems.push(`${label} 的 Agent「${rule.to}」不在 agents 中`);
    if (rule && !(typeof rule.cwd === 'string' && path.isAbsolute(rule.cwd))) problems.push(`${label} 的 cwd 不是绝对路径`);
  });
  return problems.length ? fail(id, problems.join('；'), '在控制台规则页修正后重新保存，或按 docs/setup.md 第 3 节编辑')
    : pass(id, `rules.json 通过校验（${value.rules.length} 条规则）`);
}

function checkSchedulingRoute(home) {
  const id = 'scheduling-route';
  const rules = home ? readJson(path.join(home, 'rules.json')).value : null;
  if (!Array.isArray(rules?.rules)) return skip(id, '规则文件不可用，无法检查调度消息接收规则');
  const source = readJson(path.join(home, 'config.json')).value?.source;
  if (typeof source?.name !== 'string' || !source.name || typeof source.key !== 'string' || !source.key) {
    return fail(id, '事件来源名称或凭据未配置，无法发送调度消息', '按上游安装说明配置本机事件来源');
  }
  const matches = rules.rules.filter(rule => rule?.when?.source === source.name && Array.isArray(rule.when.types)
    && rule.when.types.some(type => typeof type === 'string' && (type === '*' || type === 'scheduling.message'
      || (type.endsWith('.*') && 'scheduling.message'.startsWith(type.slice(0, -1))))));
  return matches.length === 1 && rules.agents?.[matches[0].to] ? pass(id, '存在唯一有效调度消息接收规则；实际派发及项目目录需另行核验')
    : matches.length ? fail(id, `调度消息匹配 ${matches.length} 条规则或执行者未登记`, '按接线迁移教程消除交叉订阅并登记执行者，不自动删除用户规则')
    : fail(id, '没有接收调度会话消息的规则，消息不会派发', '配置调度消息接收规则并核实执行者及项目工作目录');
}

function checkWorkerCapacity(home) {
  const capacity = home && readJson(path.join(home, 'config.json')).value?.worker?.capacity;
  return Number.isSafeInteger(capacity) && capacity > 0
    ? pass('worker-capacity', `已持久化 worker.capacity = ${capacity}；这是 worker 总容量，不是单会话并发轮次；在线采用值仍须验证`)
    : fail('worker-capacity', 'worker.capacity 未显式配置或不是正安全整数', '运行接线迁移预览与应用：缺省写入 4，保留已有显式有效值；不要用规则 parallel 代替 worker 容量');
}

function checkDagRoutes(home) {
  const id = 'dag-routes';
  const config = home && readJson(path.join(home, 'config.json')).value;
  const raw = home && readJson(path.join(home, 'rules.json')).value;
  if (!config || !Array.isArray(raw?.rules)) return skip(id, '运行配置或规则不可用，无法核验 DAG 接收者');
  const roots = [...(Array.isArray(config.projectRoots) ? config.projectRoots : []),
    ...(process.env.AUTOLOOP_PROJECT_ROOTS || '').split(/[,:]/), resolveProjectsRoot(config.projectsRoot)].filter(value => typeof value === 'string' && value.trim());
  const all = discoverGitProjects({ roots, rules: raw.rules, exclude: [home] });
  if (!all.length) return pass(id, '尚无已发现项目；项目接入后必须补齐开发和独立审阅接收规则再创建 DAG');
  const enabled = readJson(path.join(home, 'platform-models.json')).value?.enabled === true;
  const source = config.source?.name;
  const problems = [];
  const seen = new Map();
  for (const project of all) for (const role of ['dev', 'review']) {
    for (const suffix of ['', ...(enabled ? (role === 'review' ? ['.standard', '.heavy'] : ['.light', '.standard', '.heavy']) : [])]) {
      const type = dagEventType(project.path, role + suffix);
      if (seen.has(type) && seen.get(type) !== project.path) problems.push(`${type} 被不同项目共用`);
      seen.set(type, project.path);
      const matches = raw.rules.filter(rule => rule.when?.source === source && Array.isArray(rule.when.types)
        && rule.when.types.some(pattern => typeof pattern === 'string' && (pattern === type || pattern === '*'
          || (pattern.endsWith('.*') && type.startsWith(pattern.slice(0, -1))))));
      if (matches.length !== 1) problems.push(`${type} 匹配 ${matches.length} 个接收者`);
      else if (!raw.agents?.[matches[0].to]) problems.push(`${type} 执行者未登记`);
      else if (role === 'dev' && raw.agents[matches[0].to].access === 'read') problems.push(`${type} 开发执行者只读`);
      else if (matches[0].emits?.source !== source || !matches[0].emits?.types?.includes('dag.node.advance')) problems.push(`${type} 缺少 dag.node.advance 回执出口`);
    }
  }
  return problems.length ? fail(id, problems.slice(0, 12).join('；'), '按会话接线教程预览迁移；补齐项目 dev/review 与已启用档位，解决通配交叉订阅后重跑，不重复创建 DAG')
    : pass(id, `${all.length} 个项目的开发、独立审阅${enabled ? '及三档' : ''}事件均有唯一已登记接收者；在线暂停/worker 与真实权限续接仍须另验`);
}

// 与管理后台共用 platform-probe 的实证探查（#501）：先取模型清单再探查，ACP 的「握手 + 模型清单」证据才算完整。
async function defaultPlatformProbe(id, { entry, agent, selected }) {
  const target = { ...agent, command: agent.command || [entry.executable] };
  let models = null;
  try { models = agent.use === 'codex' ? defaultCatalog.codex(agent) : (await discoverModelCatalog(target))?.map(item => item.id) || null; } catch { /* Missing catalog remains unverified. */ }
  const { executable, executablePath, authStatus, sessionAdapter, verdict, evidence } = await defaultProbeAsync(target);
  const configuredModel = defaultModelOf(agent);
  const adapter = entry.adapter === 'none' ? 'unsupported' : sessionAdapter;
  return { executable, executablePath, authStatus, adapter, verdict, evidence, models, modelCatalogComplete: agent.use === 'codex', configuredModel, selected };
}

// 证据文案：doctor 与后台同源，直接把「依据哪条证据」写进结论。
function evidenceBasis(result, sources = null) {
  const items = (result.evidence || []).filter(item => !sources || sources.includes(item.source)).slice(0, 4);
  return items.length ? `依据：${items.map(item => item.detail).join('；')}` : '';
}

async function checkSelectedPlatforms(home, options) {
  if (!home) return [skip('selected-platforms', '没有运行目录，无法读取所选平台')];
  const { value, error } = readJson(path.join(home, 'config.json'));
  if (error) return [skip('selected-platforms', `无法读取已选平台：${error}`)];
  const selected = Array.isArray(value?.selectedPlatforms) ? value.selectedPlatforms : [];
  if (!selected.length) return [skip('selected-platforms', '尚未在运行配置中登记所选平台')];
  const rulesResult = readJson(path.join(home, 'rules.json'));
  const agents = rulesResult.value?.agents || {};
  let templates;
  try {
    templates = readPlatformModels({ root: home, rulesFile: path.join(home, 'rules.json') }, { catalog: {}, probe: () => ({}) }).platforms;
  } catch {
    return [fail('selected-platforms', '无法解析平台模板配置', '修复 rules.json、platform-models.json 和 detour-policy.json 后重新检查')];
  }
  const checks = [];
  for (const [index, item] of selected.entries()) {
    const id = typeof item === 'string' ? item : String(item?.id || '');
    const model = typeof item === 'object' ? String(item.model || '') : '';
    const entry = PLATFORM_CATALOG.find(platform => platform.id === id);
    const checkId = `selected-platform-${id || index + 1}`;
    if (!entry) { checks.push(fail(checkId, '所选平台不在支持目录中', '从安装手册列出的平台中重新选择')); continue; }
    let template = templates.find(platform => platform.use === id || (id === 'codebuddy' && ['acp', 'console-acp'].includes(platform.use)));
    if (!template && ['gemini', 'opencode', 'qwen'].includes(id)) {
      const commands = Object.entries(agents).filter(([, agent]) => agent?.use === 'command'
        && Array.isArray(agent.command) && path.basename(agent.command[0] || '') === entry.executable);
      if (commands.length === 1) template = { id: commands[0][0] };
    }
    if (!template && id === 'antigravity') {
      const candidates = Object.entries(agents).filter(([agentId, agent]) => !parseTierAgent(agentId)
        && agent?.use === 'acp'
        && Array.isArray(agent.command) && path.basename(agent.command[0] || '') === 'agy');
      if (candidates.length === 1) template = { id: candidates[0][0] };
    }
    if (!template && id === 'easycode') {
      const candidates = Object.entries(agents).filter(([agentId, agent]) => !parseTierAgent(agentId)
        && ['acp', 'console-acp'].includes(agent?.use)
        && isEasyCodeCommand(agent.command));
      if (candidates.length === 1) template = { id: candidates[0][0] };
    }
    if (!template) { checks.push(fail(checkId, `${entry.name} 尚未登记为执行端`, '先在运行规则中登记所选平台')); continue; }
    const executorId = template.id;
    const agent = agents[executorId];
    const result = await (options.platformProbe || defaultPlatformProbe)(id, { entry, agent, executorId, selected: item }) || {};
    const basis = evidenceBasis(result);
    if (result.executable === false) { checks.push(fail(checkId, `${entry.name} 未安装或找不到命令${basis ? `（${basis}）` : ''}`, `安装 ${entry.name} 或修复包装脚本后重新运行本机检查`)); continue; }
    if (entry.adapter === 'acp' && result.adapter !== 'verified-acp') { checks.push(fail(checkId, `${entry.name} 的持续会话握手未验证${basis ? `（${basis}）` : ''}`, '完成 ACP 连接验证后再将其作为会话平台')); continue; }
    if (result.authStatus === 'unauthenticated') {
      checks.push(fail(
        checkId,
        `${entry.name} 尚未登录${basis ? `（${basis}）` : ''}`,
        id === 'codebuddy'
          ? '请在未进沙盒的系统原生终端运行 codebuddy 并执行 /login 扫码登录；若已登录仍失败，请检查控制台或探查是否运行在沙盒/受限权限环境导致无法读取凭据'
          : id === 'easycode'
            ? '请在系统原生终端运行 easycode --login-browser 完成浏览器登录，或运行 easycode --login <API Key> 后重试；不要把密钥发到会话里'
            : '在该 CLI 自带的登录流程中完成登录或配置 API key 后重试',
      ));
      continue;
    }
    if (!result.authStatus || result.authStatus === 'unknown') { checks.push(pending(checkId, `${entry.name} 证据不足，需本人在 CLI 中核实登录，暂不标为可用${basis ? `（${basis}）` : ''}`)); continue; }
    if (!Array.isArray(result.models) || !result.models.length) { checks.push(pending(checkId, `${entry.name} 的独立模型清单暂不可用，精确模型 ID 尚未核实`)); continue; }
    if (!model || (result.configuredModel && result.configuredModel !== model)) { checks.push(fail(checkId, `${entry.name} 的精确模型 ID 未配置或不匹配`, '保存与平台模型清单一致的精确模型 ID')); continue; }
    if (!result.models.includes(model)) {
      checks.push(result.modelCatalogComplete === false
        ? pending(checkId, `${entry.name} 的模型清单未覆盖所选精确版本，支持情况尚未核实`)
        : fail(checkId, `${entry.name} 的精确模型 ID 未配置或不匹配`, '保存与平台模型清单一致的精确模型 ID'));
      continue;
    }
    if (!result.configuredModel) { checks.push(pending(checkId, `${entry.name} 的实际模型配置暂不可用，精确模型 ID 尚未核实`)); continue; }
    checks.push(pass(checkId, `${entry.name}、认证状态与精确模型 ID 已核实`));
  }
  return checks;
}

function checkProjectRoots(home, options) {
  if (!home) return [skip('project-roots', '没有运行目录，无法读取 Git 项目根目录')];
  const { value, error } = readJson(path.join(home, 'config.json'));
  if (error) return [skip('project-roots', `无法读取项目根目录：${error}`)];
  const configured = Array.isArray(value?.projectRoots) ? value.projectRoots.filter(root => typeof root === 'string' && root.trim()) : [];
  const environment = (process.env.AUTOLOOP_PROJECT_ROOTS || '').split(/[,:]/).map(root => root.trim()).filter(Boolean);
  const roots = [...new Set([...configured, ...environment].map(root => path.resolve(root)))];
  if (!roots.length) return [pass('project-roots', '尚未选择 Git 项目根目录')];
  const probe = options.projectRootProbe || (root => {
    try {
      const actual = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return { exists: existsSync(root), gitRoot: path.resolve(actual) === path.resolve(root) };
    } catch { return { exists: existsSync(root), gitRoot: false }; }
  });
  const results = roots.map(root => ({ root, ...probe(root) }));
  const failures = results.filter(result => !result.exists || !result.gitRoot);
  const itemChecks = results.map((result, index) => result.exists && result.gitRoot
    ? pass(`project-root-${index + 1}`, `Git 项目根目录有效：${result.root}`)
    : fail(`project-root-${index + 1}`, `${result.root} ${!result.exists ? '不存在' : '不是 Git 仓库根目录'}`, '选择一个存在且本身为 Git 仓库根目录的路径'));
  return [...itemChecks, failures.length ? fail('project-roots', `${failures.length} 个项目根目录未通过核验`, '按各项目根目录的检查项修复') : pass('project-roots', `${results.length} 个 Git 项目根目录分别通过核验`)];
}

function defaultTunnelPaths(home) {
  return [home && path.join(home, 'cloudflared.yml'), path.join(os.homedir(), '.cloudflared', 'config.yml'), '/etc/cloudflared/config.yml'].filter(Boolean);
}

function isAccessLogin(response, base) {
  if (![302, 303, 307, 308].includes(response.status)) return false;
  try {
    const location = new URL(response.location, base);
    return location.protocol === 'https:' && location.hostname.endsWith('.cloudflareaccess.com')
      && /^\/(?:cdn-cgi\/access\/login|login)(?:\/|$)/.test(location.pathname);
  } catch { return false; }
}

async function publicChecks({ home, fetchImpl, tunnelConfigPaths, deviceToken }) {
  const config = home ? readJson(path.join(home, 'config.json')).value : null;
  const host = config?.publicHost;
  const hostOk = isValidPublicHost(host);
  const out = [hostOk ? pass('public-host', `publicHost = ${host}`)
    : fail('public-host', host === undefined ? 'config.json 未配置 publicHost' : 'config.json 的 publicHost 不合法（需小写域名，无端口、路径、通配）', '在 config.json 设置 "publicHost": "console.example.com"（你自己的域名）')];
  if (!hostOk) {
    for (const id of ['tunnel-config', 'public-reachable', 'access-blocks-anonymous', 'mobile-api']) out.push(skip(id, '需先修复 publicHost'));
    return out;
  }
  const tunnelFile = tunnelConfigPaths.find(file => existsSync(file));
  if (!tunnelFile) out.push(fail('tunnel-config', `未找到 cloudflared 隧道配置（已查：${tunnelConfigPaths.join('、')}）`, '按 playbook 阶段二创建隧道并写入配置'));
  else if (!new RegExp(`hostname:\\s*["']?${host.replace(/\./g, '\\.')}["']?\\s*$`, 'm').test(readFileSync(tunnelFile, 'utf8'))) out.push(fail('tunnel-config', `隧道配置 ${tunnelFile} 的 ingress 不含 ${host}`, `在 ingress 中加入 hostname: ${host} 并指向控制台本机地址`));
  else out.push(pass('tunnel-config', `隧道配置存在且含 ${host}：${tunnelFile}`));

  const base = `https://${host}`;
  const root = await probe(fetchImpl, `${base}/`);
  out.push(root.error ? fail('public-reachable', `${base} 不可达（${root.error}）`, '检查 DNS 记录、cloudflared 进程与隧道状态')
    : isAccessLogin(root, base) ? pass('public-reachable', `${base} 返回 Cloudflare Access 登录入口`)
      : fail('public-reachable', `${base} 尚未核实为受保护的控制台入口（HTTP ${root.status}）`, '核对域名、Access 应用及策略；普通状态页不能证明公网就绪'));

  // 匿名探测：不带任何凭证头；只看状态码，不读取也不输出响应内容。
  const anon = [root, await probe(fetchImpl, `${base}/api/state`)];
  const failedProbe = anon.find(r => r.error);
  const leaked = anon.find(r => !r.error && r.status >= 200 && r.status < 300);
  if (failedProbe) out.push(fail('access-blocks-anonymous', `无法确认匿名请求是否被拦截（${failedProbe.error}）`, '先解决公网可达性，再重新自检'));
  else if (leaked || !anon.every(r => isAccessLogin(r, base))) out.push(fail('access-blocks-anonymous', `匿名请求未被拦截或 Access 身份未核实（HTTP ${anon.map(r => r.status).join('/')}）`, '核实 Access 应用和邮箱策略；任意重定向或源站拒绝状态不能证明保护已生效，保持拒绝源站'));
  else out.push(pass('access-blocks-anonymous', '匿名页面与状态 API 均跳转 Cloudflare Access 登录；策略及邮箱仍须分别验证'));

  if (!deviceToken) out.push(skip('mobile-api', '未提供设备令牌（环境变量 AUTOLOOP_DEVICE_TOKEN），跳过；绑定 APK 后重跑以验证'));
  else {
    const res = await probe(fetchImpl, `${base}/api/mobile/session`, { headers: { 'x-device-token': deviceToken } });
    out.push(res.error ? fail('mobile-api', `移动端 API 不可达（${res.error}）`, '检查隧道与 Access 对 /api/mobile/ 路径的放行策略')
      : res.status === 200 ? pass('mobile-api', '移动端 API 在设备令牌下可用')
        : fail('mobile-api', `移动端 API 返回 HTTP ${res.status}`, '确认设备已绑定且未被解除授权；检查 Access 是否放行 /api/mobile/'));
  }
  return out;
}

export async function runDoctor(options = {}) {
  const phase = options.phase;
  if (!['local', 'public'].includes(phase)) throw new Error('--phase 只能是 local 或 public');
  const home = 'home' in options ? options.home : process.env.AGENT_AUTOLOOP_HOME;
  const fetchImpl = options.fetch || globalThis.fetch;
  const consoleUrl = options.consoleUrl || process.env.AUTOLOOP_CONSOLE_URL || `http://127.0.0.1:${process.env.AUTOLOOP_CONSOLE_PORT || 50761}`;
  const checks = [
    checkNode(options.nodeVersion || process.versions.node),
    checkLayout(home),
    await checkConsole(fetchImpl, consoleUrl),
    checkRules(home),
  ];
  if (phase === 'local') {
    checks.push(checkSchedulingRoute(home), checkWorkerCapacity(home), checkDagRoutes(home), ...await checkSelectedPlatforms(home, options), ...checkProjectRoots(home, options));
  } else {
    checks.push(...await publicChecks({
      home, fetchImpl,
      tunnelConfigPaths: options.tunnelConfigPaths || defaultTunnelPaths(home),
      deviceToken: 'deviceToken' in options ? options.deviceToken : process.env.AUTOLOOP_DEVICE_TOKEN,
    }));
  }
  const ok = checks.every(item => !['fail', 'pending'].includes(item.status));
  return { phase, ok, exitCode: ok ? 0 : 1, checks };
}

const MARK = { pass: '✓', fail: '✗', skip: '-', pending: '?' };
export function formatReport(report) {
  const lines = [`doctor --phase ${report.phase}`];
  for (const item of report.checks) {
    lines.push(`${MARK[item.status]} ${item.id}：${item.detail}`);
    if (item.status === 'fail' && item.fix) lines.push(`    修复：${item.fix}`);
  }
  lines.push(report.ok ? '结果：全部通过' : report.checks.some(item => item.status === 'pending') ? '结果：有待核实项，不能视为通过' : '结果：有失败项，按上方修复路径处理后重跑');
  return lines.join('\n');
}
