// macOS 插件面板 / Mac 客户端 / 双端长文通知 / 设计挑战 / 源码体检 设计 verifier（主）。
// 导出：smoke（批准样例模式）、verify（实现核对模式）。只依赖 node 内置模块。
// 口径：2026-12-10 主人确认并放行 docs/2026-12-10-macos-plugin-notify-design.html（计划
// 2026-12-10-macos-plugin-rich-notify-challenge）。
// - smoke：对批准参考 HTML 做真实静态 DOM 检查——每个 surface 的 section 与导航入口、每个 state 的
//   模式按钮与对应视图模板/数据、每个 interaction 的可交互控件与文案、每个 viewport 的布局约束；
//   任一缺失即 ok=false（不恒绿）。captures 写入每个 surface×viewport×state 的检查摘录。
// - verify：参考检查 + 实现写范围内的约定标记（any 任一命中，同 fix4 口径）；未命中记为偏差。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

// ---------- 静态 DOM 工具 ----------
// 单次扫描反转义：每个实体只替换一次，避免 `&amp;lt;` 被二次反转义成 `<`。
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"' };
const decode = value => String(value ?? '').replace(/&(amp|lt|gt|quot);/g, (_, name) => ENTITIES[name]);
// 正则字面量转义：含反斜杠在内的全部元字符一次性转义。
const escapeRegExp = value => String(value).replace(/[\\^$.*+?()[\]{}|\-\/]/g, '\\$&');

function parseElements(html) {
  const elements = [];
  for (const match of html.matchAll(/<([a-zA-Z][\w-]*)\b([^<>]*)>/g)) {
    const attrs = {};
    for (const attr of match[2].matchAll(/([^\s=\/"'`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g)) {
      attrs[attr[1].toLowerCase()] = decode(attr[2] ?? attr[3] ?? '');
    }
    elements.push({ tag: match[1].toLowerCase(), attrs, index: match.index });
  }
  return elements;
}

const textOf = html => decode(html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^<>]*>/g, ' ')).replace(/\s+/g, ' ');
const classes = element => String(element.attrs.class || '').split(/\s+/).filter(Boolean);

function makeDoc(html) {
  const elements = parseElements(html);
  const styles = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join('\n');
  return { html, elements, text: textOf(html), styles };
}

// 在 `const NAME = {` 对象内取 key 对应的模板字面量（`...`）或对象体（{...}）。
function scopeOf(doc, objectName) {
  const start = doc.html.indexOf(`const ${objectName} = {`);
  if (start < 0) return null;
  const end = doc.html.indexOf('\n};', start);
  return doc.html.slice(start, end < 0 ? undefined : end + 3);
}

function templateOf(doc, objectName, key) {
  const scope = scopeOf(doc, objectName);
  if (!scope) return null;
  const head = new RegExp(`(?:^|[\\s,{])['"]?${escapeRegExp(key)}['"]?:\\s*\``).exec(scope);
  if (!head) return null;
  const from = head.index + head[0].length;
  const to = scope.indexOf('`', from);
  return to < 0 ? null : scope.slice(from, to);
}

function objectBodyOf(doc, objectName, key) {
  const scope = scopeOf(doc, objectName);
  if (!scope) return null;
  const head = new RegExp(`(?:^|[\\s,{])['"]?${escapeRegExp(key)}['"]?:\\s*\\{`).exec(scope);
  if (!head) return null;
  const from = head.index + head[0].length;
  const to = scope.indexOf('\n  }', from);
  return to < 0 ? null : scope.slice(from, to);
}

// ---------- 需求原语：(doc) => { ok, detail, excerpt } ----------
const excerpt = (value, limit = 600) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);

const el = (query, { min = 1 } = {}) => doc => {
  const hits = doc.elements.filter(element => (!query.tag || element.tag === query.tag)
    && Object.entries(query.attrs || {}).every(([name, value]) => (value === true ? name in element.attrs : element.attrs[name] === value))
    && (query.classes || []).every(name => classes(element).includes(name)));
  const label = JSON.stringify(query);
  return { ok: hits.length >= min, detail: `元素 ${label} 命中 ${hits.length}（需 ≥${min}）`, excerpt: hits.slice(0, 3).map(h => doc.html.slice(h.index, h.index + 160)).join(' | ') };
};

const text = (...needles) => doc => {
  const missing = needles.filter(needle => !doc.text.includes(needle));
  return { ok: !missing.length, detail: missing.length ? `文本缺失：${missing.join('、')}` : `文本命中：${needles.join('、')}`, excerpt: needles.join(' / ') };
};

const src = (pattern, label = String(pattern)) => doc => {
  const match = pattern.exec(doc.html);
  return { ok: Boolean(match), detail: match ? `源码命中 ${label}` : `源码未命中 ${label}`, excerpt: match ? excerpt(match[0]) : '' };
};

const inTemplate = (objectName, key, ...needles) => doc => {
  const body = templateOf(doc, objectName, key);
  if (body == null) return { ok: false, detail: `缺少视图模板 ${objectName}.${key}`, excerpt: '' };
  const missing = needles.filter(needle => (needle instanceof RegExp ? !needle.test(body) : !body.includes(needle)));
  return { ok: !missing.length, detail: missing.length ? `${objectName}.${key} 缺少：${missing.map(String).join('、')}` : `${objectName}.${key} 含 ${needles.map(String).join('、')}`, excerpt: excerpt(textOf(body)) };
};

const inObject = (objectName, key, ...needles) => doc => {
  const body = objectBodyOf(doc, objectName, key);
  if (body == null) return { ok: false, detail: `缺少视图数据 ${objectName}.${key}`, excerpt: '' };
  const missing = needles.filter(needle => (needle instanceof RegExp ? !needle.test(body) : !body.includes(needle)));
  return { ok: !missing.length, detail: missing.length ? `${objectName}.${key} 缺少：${missing.map(String).join('、')}` : `${objectName}.${key} 含 ${needles.map(String).join('、')}`, excerpt: excerpt(body) };
};

// 长文通知：对应类型与展开/折叠文案必须存在，且长度突破现网 30 字硬上限。
const notifBody = (kind, mode) => doc => {
  const body = objectBodyOf(doc, 'NOTIF', kind);
  const match = body && new RegExp(`\\b${escapeRegExp(mode)}:\\s*'([^']*)'`).exec(body);
  const length = match ? [...match[1]].length : 0;
  return { ok: length > 30, detail: match ? `NOTIF.${kind}.${mode} 文案 ${length} 字（需 >30）` : `缺少 NOTIF.${kind}.${mode}`, excerpt: match ? excerpt(match[1]) : '' };
};

const css = (pattern, label) => doc => {
  const match = pattern.exec(doc.styles);
  return { ok: Boolean(match), detail: match ? `样式命中 ${label}` : `样式未命中 ${label}`, excerpt: match ? excerpt(match[0]) : '' };
};

// 视口：设备宽度 meta + 桌面主区宽度不超过视口 + 窄屏断点把多栏折成单栏。
const metaViewport = el({ tag: 'meta', attrs: { name: 'viewport' } });
const deviceWidth = doc => {
  const meta = doc.elements.find(element => element.tag === 'meta' && element.attrs.name === 'viewport');
  const ok = Boolean(meta && /width=device-width/.test(meta.attrs.content || ''));
  return { ok, detail: ok ? 'viewport meta 为 width=device-width' : '缺少 width=device-width viewport meta', excerpt: meta?.attrs.content || '' };
};
const desktopWidth = width => doc => {
  const match = /(?:^|\})\s*main\s*\{[^}]*max-width:\s*(\d+)px/.exec(doc.styles);
  const ok = Boolean(match && Number(match[1]) <= width);
  return { ok, detail: match ? `main max-width ${match[1]}px（需 ≤${width}）` : '缺少 main max-width', excerpt: match ? excerpt(match[0]) : '' };
};
const narrowCollapse = (width, selector) => doc => {
  const rules = [...doc.styles.matchAll(/@media\s*\(\s*max-width:\s*(\d+)px\s*\)\s*\{([\s\S]*?\})\s*\}/g)];
  const rule = rules.find(m => Number(m[1]) >= width && m[2].includes(selector) && /grid-template-columns:\s*1fr\b/.test(m[2]));
  return { ok: Boolean(rule), detail: rule ? `@media(max-width:${rule[1]}px) 把 ${selector} 折成单栏（覆盖 ${width}px）` : `缺少覆盖 ${width}px 的 ${selector} 单栏断点`, excerpt: rule ? excerpt(rule[0]) : '' };
};

const all = (...requirements) => doc => {
  const results = requirements.map(requirement => requirement(doc));
  return { ok: results.every(r => r.ok), detail: results.map(r => `${r.ok ? '✓' : '✗'} ${r.detail}`).join('；'), excerpt: results.map(r => r.excerpt).filter(Boolean).join('\n') };
};

// ---------- 设计面规格（对应 design-manifest.json 六个 surfaces） ----------
const SPEC = {
  'mac-binding-and-dmg': {
    section: all(el({ tag: 'section', attrs: { id: 'sec-bind' } }), el({ attrs: { 'data-tab': 'bind' } }), el({ attrs: { id: 'bind-stage' } })),
    viewports: {
      '1440x900': all(deviceWidth, desktopWidth(1440), css(/\.bind-shell\s*\{[^}]*max-width:\s*\d+px/, '.bind-shell 居中定宽')),
    },
    states: {
      'first-bind': all(el({ attrs: { 'data-bmode': 'first' } }), inTemplate('BIND_VIEWS', 'first', 'bind-shell', '绑定控制台', '设备名称')),
      'multi-console-manage': all(el({ attrs: { 'data-bmode': 'multi' } }), inTemplate('BIND_VIEWS', 'multi', '已绑定控制台', '绑定新控制台')),
      'dmg-first-open-guide': all(el({ attrs: { 'data-bmode': 'dmg' } }), inTemplate('BIND_VIEWS', 'dmg', 'NoMoTo-macOS-arm64.dmg', '仍要打开', '应用程序')),
    },
    interactions: {
      'paste-bind-code': inTemplate('BIND_VIEWS', 'first', /<input[^>]*placeholder="[^"]*粘贴[^"]*绑定码/),
      'pick-qr-screenshot': all(inTemplate('BIND_VIEWS', 'first', '识别二维码'), inTemplate('BIND_VIEWS', 'multi', '选截图识别')),
      'open-new-console-tab': all(el({ tag: 'button', attrs: { id: 'btn-go-bind' } }), inTemplate('BIND_VIEWS', 'multi', '新标签打开'), src(/renderBind\('multi'\)/, "renderBind('multi')")),
      'unbind-console': inTemplate('BIND_VIEWS', 'multi', /解绑[\s\S]*解绑[\s\S]*解绑/),
    },
  },
  'mac-console-tabs': {
    section: all(el({ tag: 'section', attrs: { id: 'sec-tabs' } }), el({ attrs: { 'data-tab': 'tabs' } }), el({ attrs: { id: 'mac-body' } })),
    viewports: {
      '1440x900': all(deviceWidth, desktopWidth(1440), el({ classes: ['mac-frame'] }), el({ classes: ['mac-tabbar'] })),
    },
    states: {
      'multi-tabs-active': all(el({ classes: ['ctab'], attrs: { 'data-console': true } }, { min: 3 }), el({ classes: ['ctab', 'active'] }), src(/function renderConsole\(/, 'renderConsole')),
      'single-tab-offline': all(el({ classes: ['ctab'], attrs: { 'data-console': 'lab' } }), inObject('CONSOLES', 'lab', "status: 'err'", '连接已断开'), src(/其他标签页不受影响/, '断线隔离提示')),
      'menubar-resident': all(el({ classes: ['menubar-strip'] }), el({ attrs: { 'data-nomoto-tray': true } }), text('关闭窗口后仍常驻收通知')),
    },
    interactions: {
      'switch-console-tab': all(src(/querySelectorAll\('\.ctab'\)\.forEach\(el => el\.addEventListener\('click'/, '.ctab 点击切换'), src(/activeConsole = el\.dataset\.console/, 'activeConsole 切换')),
      'close-tab-keep-binding': all(el({ tag: 'button', classes: ['x'], attrs: { title: '关闭标签（保留绑定）' } }, { min: 3 }), src(/仅关闭标签，控制台仍留在已绑定列表/, '关闭标签保留绑定说明')),
      'open-from-menubar': all(el({ classes: ['popover'] }), el({ classes: ['pop-item'] }, { min: 3 }), text('打开标签')),
      'quit-stops-notifications': text('彻底退出 NoMoTo（Cmd+Q）', '退出后不再弹窗'),
    },
  },
  'session-plugin-panel': {
    section: all(el({ tag: 'section', attrs: { id: 'sec-plugins' } }), el({ attrs: { 'data-tab': 'plugins' } }), el({ attrs: { id: 'plugin-pane' } })),
    viewports: {
      '1440x900': all(deviceWidth, desktopWidth(1440), el({ classes: ['split-shell'] }), el({ classes: ['chat-pane'] })),
      '390x844': all(deviceWidth, narrowCollapse(390, '.split-shell')),
    },
    states: {
      'panel-open': all(el({ attrs: { 'data-pmode': 'panel' } }), inTemplate('PLUGIN_VIEWS', 'panel', 'sandbox-bar', '隔离沙箱面板')),
      'plugin-list': all(el({ attrs: { 'data-pmode': 'list' } }), inTemplate('PLUGIN_VIEWS', 'list', '带面板', '无面板')),
      'local-import': all(el({ attrs: { 'data-pmode': 'import' } }), inTemplate('PLUGIN_VIEWS', 'import', '只读扫描', 'type="checkbox"')),
      'plugin-error': all(el({ attrs: { 'data-pmode': 'error' } }), inTemplate('PLUGIN_VIEWS', 'error', '连接中断', '草稿均完整保留')),
    },
    interactions: {
      'toggle-plugin': inTemplate('PLUGIN_VIEWS', 'list', '已启用', '已停用'),
      'open-sandbox-panel': all(inTemplate('PLUGIN_VIEWS', 'list', '打开面板'), inTemplate('PLUGIN_VIEWS', 'panel', '无法读取控制台密钥')),
      'import-local-mcp': inTemplate('PLUGIN_VIEWS', 'import', /导入选中的 \d+ 个插件/, '不改原配置'),
      'retry-after-error': inTemplate('PLUGIN_VIEWS', 'error', '重新连接插件'),
    },
  },
  'rich-notifications': {
    section: all(el({ tag: 'section', attrs: { id: 'sec-notify' } }), el({ attrs: { 'data-tab': 'notify' } }), el({ attrs: { id: 'phone-new' } }), el({ attrs: { id: 'mac-new' } })),
    viewports: {
      '1440x900': all(deviceWidth, desktopWidth(1440), el({ classes: ['mac-shell'] })),
      '390x844': all(deviceWidth, el({ classes: ['phone-shell'] }), narrowCollapse(390, '.grid-eq')),
    },
    states: {
      'reply-expanded': all(el({ attrs: { 'data-nkind': 'reply' } }), el({ attrs: { 'data-nexp': 'expanded' } }), notifBody('reply', 'expanded')),
      'reply-collapsed': all(el({ attrs: { 'data-nkind': 'reply' } }), el({ attrs: { 'data-nexp': 'collapsed' } }), notifBody('reply', 'collapsed')),
      'todo-expanded': all(el({ attrs: { 'data-nkind': 'todo' } }), el({ attrs: { 'data-nexp': 'expanded' } }), notifBody('todo', 'expanded')),
      'permission-expanded': all(el({ attrs: { 'data-nkind': 'perm' } }), el({ attrs: { 'data-nexp': 'expanded' } }), notifBody('perm', 'expanded')),
      'node-done-expanded': all(el({ attrs: { 'data-nkind': 'node' } }), el({ attrs: { 'data-nexp': 'expanded' } }), notifBody('node', 'expanded')),
      'chain-done-expanded': all(el({ attrs: { 'data-nkind': 'chain' } }), el({ attrs: { 'data-nexp': 'expanded' } }), notifBody('chain', 'expanded')),
      'permission-denied-hint': all(el({ classes: ['banner', 'warn'] }), text('权限关闭时的可恢复提示', '前往系统设置开启')),
    },
    interactions: {
      'expand-long-notification': all(src(/nexp === 'expanded' \? d\.expanded : d\.collapsed/, '展开/折叠切换'), text('BigText')),
      'click-route-to-target': all(src(/route:\s*'点击直达：/, 'NOTIF.route 点击直达'), text('点击直达对应控制台标签')),
    },
  },
  'design-challenge-button': {
    section: all(el({ tag: 'section', attrs: { id: 'sec-challenge' } }), el({ attrs: { 'data-tab': 'challenge' } }), el({ attrs: { id: 'challenge-stage' } })),
    viewports: {
      '1440x900': all(deviceWidth, desktopWidth(1440), css(/\.session-action-bar\s*\{/, '.session-action-bar'), src(/class="session-action-bar"/, '网页/Mac 顶栏')),
      '390x844': all(deviceWidth, src(/class="mobile-mock"/, '手机 App 示意'), src(/class="mobile-actions"/, '手机并列按钮'), narrowCollapse(390, '.grid2')),
    },
    states: {
      'ready-green': all(el({ attrs: { 'data-cmode': 'ready' } }), inObject('CHALLENGE_VIEWS', 'ready', "btnClass: 'green'", 'btnDisabled: false')),
      'blocked-grey': all(el({ attrs: { 'data-cmode': 'grey-draft' } }), inObject('CHALLENGE_VIEWS', 'grey-draft', "btnClass: 'disabled'", 'btnDisabled: true', '灰色')),
      running: all(el({ attrs: { 'data-cmode': 'running' } }), inObject('CHALLENGE_VIEWS', 'running', 'btnDisabled: true', 'pstep now')),
      completed: all(el({ attrs: { 'data-cmode': 'done' } }), inObject('CHALLENGE_VIEWS', 'done', 'btnDisabled: true', '已回传')),
    },
    interactions: {
      'trigger-design-challenge': all(inObject('CHALLENGE_VIEWS', 'ready', /btnText: '[^']*启动设计挑战/), src(/\$\{v\.btnText\}<\/button>\s*<button class="btn-sm primary" type="button">确认计划 · 放行落盘/, '与确认计划并列')),
      'view-readiness-reason': all(src(/\$\{v\.reason\}/, '原因文案渲染'), text('变绿条件', '变灰原因')),
    },
  },
  'project-source-audit': {
    section: all(el({ tag: 'section', attrs: { id: 'sec-audit' } }), el({ attrs: { 'data-tab': 'audit' } }), el({ attrs: { id: 'audit-stage' } })),
    viewports: {
      '1440x900': all(deviceWidth, desktopWidth(1440), src(/const AUDIT_NAV = `[\s\S]*?class="web-top"/, '总览顶栏')),
      '390x844': all(deviceWidth, narrowCollapse(390, '.grid2'), text('手机 App 的统一总入口')),
    },
    states: {
      'overview-entry': all(el({ attrs: { 'data-amode': 'entry' } }), inTemplate('AUDIT_VIEWS', 'entry', '项目任务进度', '🔍 源码优化体检', '新建 DAG（执行授权）')),
      'audit-running': all(el({ attrs: { 'data-amode': 'running' } }), inTemplate('AUDIT_VIEWS', 'running', '后台只读体检中', 'progress-strip')),
      'approval-card': all(el({ attrs: { 'data-amode': 'card' } }), inTemplate('AUDIT_VIEWS', 'card', '「待我处理」', '存活')),
      'silent-archive': all(el({ attrs: { 'data-amode': 'silent' } }), inTemplate('AUDIT_VIEWS', 'silent', '静默归档', '不进「待我处理」')),
    },
    interactions: {
      'open-audit-modal': inTemplate('AUDIT_VIEWS', 'entry', '发起弹窗', '目标项目'),
      'start-background-audit': inTemplate('AUDIT_VIEWS', 'entry', '启动后台体检'),
      'approve-and-create-dag': inTemplate('AUDIT_VIEWS', 'card', '批准并自动建 DAG 执行'),
    },
  },
};

// 实现核对（verify 模式）：interaction 在节点写范围内出现约定标记（any 任一命中）。
const DESKTOP = ['desktop/src/main.mjs', 'desktop/src/preload.mjs', 'desktop/src/binding-store.mjs', 'desktop/src/shell.html', 'desktop/src/shell.mjs'];
// 插件交互只认本节点新增的插件模块，避免既有 app.mjs/server.mjs 的通用词（enabled/retry）误命中。
const PLUGINS = ['public/session-plugins.mjs', 'src/session-plugins.mjs'];
const NOTIFY = ['mobile/src/features/notifications/contract.mjs', 'src/push-dispatch.mjs', 'src/notifier.mjs', 'public/notify-banner.mjs',
  'mobile/app/native/java/cool/autoloop/console/notify/NotifyChannels.java', 'mobile/app/native/java/cool/autoloop/console/push/AutoLoopPushService.java'];
const CHALLENGE = ['public/views.mjs', 'public/app.mjs', 'public/index.html', 'src/opt-chain.mjs', 'src/opt-chain-sweep.mjs', 'src/server.mjs',
  'mobile/src/features/sessions/views.mjs', 'mobile/app/www/pages/sessions.mjs', 'mobile/app/www/pages/core.mjs', 'mobile/src/core/pages.mjs'];
const MARKERS = {
  'paste-bind-code': { files: DESKTOP, any: ['绑定码', 'bindCode', 'bind-code', 'pairingCode'] },
  'pick-qr-screenshot': { files: DESKTOP, any: ['二维码', 'qrCode', 'decodeQr', 'jsQR', 'QR'] },
  'open-new-console-tab': { files: DESKTOP, any: ['openConsoleTab', 'openTab', 'addTab', 'newTab', '新标签'] },
  'unbind-console': { files: DESKTOP, any: ['unbind', '解绑', 'revokeBinding'] },
  'switch-console-tab': { files: DESKTOP, any: ['switchTab', 'activateTab', 'setActiveTab', 'selectTab', 'activeConsole'] },
  'close-tab-keep-binding': { files: DESKTOP, any: ['closeTab', '关闭标签'] },
  'open-from-menubar': { files: DESKTOP, any: ['Tray', '菜单栏'] },
  'quit-stops-notifications': { files: DESKTOP, any: ['before-quit', 'will-quit', 'isQuitting', 'quitting'] },
  'toggle-plugin': { files: PLUGINS, any: ['togglePlugin', 'setPluginEnabled', 'enabled'] },
  'open-sandbox-panel': { files: PLUGINS, any: ['allow-scripts', 'sandbox'] },
  'import-local-mcp': { files: PLUGINS, any: ['importLocal', 'importPlugins', 'mcpServers', '一键导入'] },
  'retry-after-error': { files: PLUGINS, any: ['reconnect', 'retry', '重新连接', '重试'] },
  'expand-long-notification': { files: NOTIFY, any: ['BigTextStyle', 'big_body', 'longBody', 'bigText'] },
  'click-route-to-target': { files: NOTIFY, any: ['route', 'deepLink', 'targetUrl'] },
  'trigger-design-challenge': { files: CHALLENGE, any: ['启动设计挑战', 'design-challenge', 'designChallenge'] },
  'view-readiness-reason': { files: CHALLENGE, any: ['evaluateDesignChallengeReadiness', 'readiness'] },
  'open-audit-modal': { files: CHALLENGE, any: ['源码优化体检', 'source-audit', 'sourceAudit'] },
  'start-background-audit': { files: CHALLENGE, any: ['启动后台体检', 'startSourceAudit', 'source-audit'] },
  'approve-and-create-dag': { files: CHALLENGE, any: ['批准并自动建 DAG', 'approveSourceAudit', 'sourceAuditApprove', 'source-audit'] },
};

// ---------- 合同解析与采集 ----------
function selectedSurfaces(payload) {
  const contract = payload.contract || {};
  const pick = (requested, available) => (Array.isArray(requested) ? requested.filter(item => available.includes(item)) : [...available]);
  return (contract.surfaceIds || []).map(id => payload.designBaseline.manifest.surfaces.find(s => s.id === id)).filter(Boolean)
    .map(surface => ({ ...surface, viewports: pick(contract.viewports, surface.viewports),
      states: pick(contract.states, surface.states), interactions: pick(contract.interactions, surface.interactions) }));
}

function referenceDoc(payload, surface, cache) {
  const sample = (payload.approvedSamples || []).find(item => item.surfaceId === surface.id);
  const file = sample ? sample.path : path.join(payload.worktree, surface.referencePaths[0]);
  if (!cache.has(file)) {
    let html = null;
    try { html = readFileSync(file, 'utf8'); } catch { html = null; }
    cache.set(file, html == null ? null : makeDoc(html));
  }
  return cache.get(file);
}

function referenceChecks(payload) {
  const cache = new Map();
  const checks = [];
  const detailFor = new Map();
  for (const surface of selectedSurfaces(payload)) {
    const spec = SPEC[surface.id];
    const doc = referenceDoc(payload, surface, cache);
    const run = (kind, id, requirement) => {
      let result;
      if (!doc) result = { ok: false, detail: `参考 HTML 不可读：${surface.referencePaths[0]}`, excerpt: '' };
      else if (!requirement) result = { ok: false, detail: `verifier 未定义 ${kind} ${id} 的检查（清单与 verifier 不一致）`, excerpt: '' };
      else result = requirement(doc);
      checks.push({ ok: result.ok, surfaceId: surface.id, kind: kind === 'interaction' ? 'reference-interaction' : kind, id, detail: result.detail });
      detailFor.set(`${surface.id}\0${kind}\0${id}`, result);
      return result;
    };
    run('surface', 'section-present', spec?.section);
    for (const viewport of surface.viewports) run('viewport', viewport, spec?.viewports?.[viewport]);
    for (const state of surface.states) run('state', state, spec?.states?.[state]);
    for (const interaction of surface.interactions) run('interaction', interaction, spec?.interactions?.[interaction]);
  }
  return { checks, detailFor };
}

function writeMatrix(payload, detailFor, extraLines = () => []) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  for (const surface of selectedSurfaces(payload)) {
    for (const viewport of surface.viewports) for (const state of surface.states) {
      const name = `${surface.id}__${viewport}__${state}`;
      const target = path.join(payload.evidenceDir, `${name}.capture`);
      const v = detailFor.get(`${surface.id}\0viewport\0${viewport}`);
      const s = detailFor.get(`${surface.id}\0state\0${state}`);
      const lines = [name, `mode=${payload.mode || 'unknown'} commit=${payload.commit || ''}`,
        `[viewport ${viewport}] ${v?.ok ? 'pass' : 'FAIL'} ${v?.detail || ''}`,
        `[state ${state}] ${s?.ok ? 'pass' : 'FAIL'} ${s?.detail || ''}`,
        '--- 参考摘录 ---', s?.excerpt || '', ...extraLines(surface)];
      writeFileSync(target, `${lines.join('\n')}\n`);
      captures.push({ path: target, surfaceId: surface.id, viewport, state });
    }
  }
  return captures;
}

export async function smoke(payload) {
  const { checks: reference, detailFor } = referenceChecks(payload);
  // 批准样例模式：interaction 判定即参考稿上的可交互控件检查（kind=interaction 供完整性校验）。
  const checks = reference.map(check => (check.kind === 'reference-interaction' ? { ...check, kind: 'interaction' } : check));
  const captures = writeMatrix(payload, detailFor);
  return { ok: checks.every(check => check.ok), checks, captures };
}

export async function verify(payload) {
  const { checks: reference, detailFor } = referenceChecks(payload);
  const fileCache = new Map();
  const read = rel => {
    if (!fileCache.has(rel)) { try { fileCache.set(rel, readFileSync(path.join(payload.worktree, rel), 'utf8')); } catch { fileCache.set(rel, null); } }
    return fileCache.get(rel);
  };
  const implementation = new Map();
  const checks = [...reference];
  for (const surface of selectedSurfaces(payload)) {
    for (const interaction of surface.interactions) {
      const marker = MARKERS[interaction];
      const hit = marker && marker.files.find(file => { const content = read(file); return content != null && marker.any.some(token => content.includes(token)); });
      implementation.set(interaction, hit || null);
      checks.push({ ok: Boolean(hit), surfaceId: surface.id, kind: 'interaction', id: interaction,
        detail: hit ? `实现标记命中：${hit}` : '未在写范围内找到约定标记（见设计稿验收口径）' });
    }
  }
  const captures = writeMatrix(payload, detailFor, surface => ['--- 实现核对 ---',
    ...surface.interactions.map(interaction => `- ${interaction}: ${implementation.get(interaction) ? `pass (${implementation.get(interaction)})` : 'DEVIATION'}`)]);
  return { ok: checks.every(check => check.ok), checks, captures };
}
