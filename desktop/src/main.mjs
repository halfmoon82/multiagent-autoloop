// NoMoTo macOS 桌面客户端主进程（Electron）：
// - 多控制台并行保活标签（每台独立 WebContentsView + session.fromPartition('persist:console-<id>')）
// - 每个分区加载随包设备界面，设备令牌只在主进程转发给绑定的控制台
import { execFile } from 'node:child_process';
// - 关窗口自动常驻 macOS 顶部菜单栏（官方透明单色图标 old-Tr.png）持续监听并发送 5 类多行原生通知
// - 彻底退出（Cmd+Q / before-quit）立即停推；解绑立即撤销本地访问、清除分区存储并停发该台通知
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBindingStore, partitionForConsole } from './binding-store.mjs';
import { createDeviceView, DEVICE_VIEW } from './device-view.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');

export const MACOS_NOTIFICATION_SETTINGS_URL = 'x-apple.systempreferences:com.apple.Notifications-Settings.extension';
const TABBAR_HEIGHT = 48;
const BANNER_HEIGHT = 44;

const SECRET_PATTERNS = Object.freeze([
  [/\b(token|password|passwd|secret|api[_-]?key|apikey|private[_-]?key|credentials?|authorization)\s*[:=]\s*\S+/gi, '$1=[已隐藏]'],
  [/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[A-Za-z0-9_\-]+/gi, '[已隐藏]'],
  [/\bBearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [已隐藏]'],
]);

const SESSION_TYPE_LABELS = Object.freeze({ normal: '普通会话', scheduling: '调度会话', design: '设计会话' });
const NODE_RECEIPT_TYPES = new Set(['', 'dag.node.advance', 'dag.auto.dev.advance']);

export function redactSecrets(value) {
  let text = String(value ?? '');
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text;
}

function toWellFormed(value) {
  const raw = String(value ?? '');
  return typeof raw.toWellFormed === 'function' ? raw.toWellFormed() : raw;
}

function cleanOneLine(value, max = 240) {
  const safe = toWellFormed(redactSecrets(value))
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const units = Array.from(safe);
  return units.length <= max ? safe : `${units.slice(0, Math.max(0, max - 1)).join('')}…`;
}

function cleanMultiLine(value, max = 1600) {
  const safe = toWellFormed(redactSecrets(value))
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const units = Array.from(safe);
  return units.length <= max ? safe : `${units.slice(0, Math.max(0, max - 1)).join('')}…`;
}

function stripTrailingSlashes(value, { backslash = false } = {}) {
  let end = value.length;
  while (end > 0) {
    const ch = value[end - 1];
    if (ch === '/' || (backslash && ch === '\\')) end -= 1;
    else break;
  }
  return end === value.length ? value : value.slice(0, end);
}

function projectLabel(cwd) {
  const raw = stripTrailingSlashes(String(cwd ?? '').trim(), { backslash: true });
  if (!raw) return '未识别';
  return cleanOneLine(raw.split(/[/\\]/).filter(Boolean).pop() || raw, 60);
}

function readPngDataUrl(filePath) {
  if (!filePath || !existsSync(filePath)) return '';
  return `data:image/png;base64,${readFileSync(filePath).toString('base64')}`;
}

// 解析官方 NoMoTo 满幅应用图标（old-o-.png）与透明单色菜单栏图标（old-Tr.png）。
export function resolveOfficialIcons({ desktopDir = DESKTOP_ROOT, repoRoot = REPO_ROOT } = {}) {
  const originalDir = path.join(repoRoot, 'docs/design/2026-12-03-app-parity-fixes-baseline/assets/original-icons');
  const appCandidates = [
    path.join(desktopDir, 'assets/icon.png'),
    path.join(originalDir, 'old-o-.png'),
  ];
  const trayCandidates = [
    path.join(desktopDir, 'assets/trayTemplate.png'),
    path.join(originalDir, 'old-Tr.png'),
  ];
  const appIconPath = appCandidates.find(p => existsSync(p)) || appCandidates[1];
  const trayIconPath = trayCandidates.find(p => existsSync(p)) || trayCandidates[1];
  return {
    appIconPath,
    trayIconPath,
    appIconDataUrl: readPngDataUrl(appIconPath),
    trayIconDataUrl: readPngDataUrl(trayIconPath),
  };
}

// 从真实控制台 /api/mobile/api/dag-runs 根 run 派生节点完成（PR merged）与整链完成事件（与 src/node-events.mjs 同口径）。
export function deriveNodeEventsFromDagRuns(dagRuns) {
  const runs = Array.isArray(dagRuns) ? dagRuns : (Array.isArray(dagRuns?.runs) ? dagRuns.runs : []);
  const events = [];
  for (const run of runs) {
    if (!run || typeof run !== 'object' || Array.isArray(run)) continue;
    if (run.nodeId && run.nodeId !== '__root__') continue;
    const runId = String(run.runId ?? '').trim();
    if (!runId) continue;
    const planId = String(run.planId ?? '').trim() || null;
    const mergedPrs = (Array.isArray(run.prs) ? run.prs : []).filter(pr => pr && typeof pr === 'object' && pr.state === 'merged');
    for (const pr of mergedPrs) {
      const nodeId = String(pr.nodeId ?? '').trim();
      const prUrl = String(pr.prUrl ?? '').trim();
      if (!nodeId || !prUrl) continue;
      const commit = String(pr.mergeCommit ?? '').trim();
      const advanceId = `${runId}:${nodeId}:accepted:${commit || prUrl}`;
      events.push({
        type: 'dag.node.advance',
        id: advanceId,
        advanceId,
        runId,
        nodeId,
        project: run.project ?? null,
        outcome: 'done',
        summary: `节点 ${nodeId} 已完成`,
        detail: { prUrl, commit },
        at: pr.mergedAt ?? null,
      });
    }
    if (String(run.status ?? '').trim() === 'done') {
      events.push({
        type: 'dag.chain.complete',
        id: `dag.chain.complete:${runId}`,
        runId,
        planId,
        project: run.project ?? null,
        summary: `整条链已完成：${planId || runId}`,
        completedAt: String(run.finishedAt ?? '').trim() || null,
        nodes: mergedPrs.map(pr => ({
          nodeId: String(pr.nodeId ?? '').trim() || '节点',
          prUrl: String(pr.prUrl ?? '').trim() || '未知',
          tests: '已合入',
        })),
      });
    }
  }
  return events;
}

// 将单台控制台的 state + sessions + dagRuns + sourceAudits 转换为 5 类多行长文通知描述符（与 Spec §2.2 / §2.5 一致）。
export function buildDesktopNotificationsFromPoll({ consoleInfo, state = {}, sessions = [], dagRuns = null, sourceAudits = null } = {}) {
  const consoleName = cleanOneLine(consoleInfo?.name || '本机控制台', 60);
  const origin = stripTrailingSlashes(String(consoleInfo?.origin || ''));
  const cards = Array.isArray(state?.cards) ? state.cards : [];
  const hubOpenCards = cards.filter(card => String(card?.state ?? '').trim() === 'open');
  const hubOpenIds = new Set(hubOpenCards.map(card => String(card?.id ?? card?.cardId ?? '').trim()).filter(Boolean));
  const rawPendingAudits = Array.isArray(sourceAudits?.pendingCards)
    ? sourceAudits.pendingCards
    : (Array.isArray(state?.sourceAudits?.pendingCards) ? state.sourceAudits.pendingCards : []);
  const auditOpenCards = rawPendingAudits
    .filter(item => item && typeof item === 'object' && (!item.approvalState || item.approvalState === 'pending'))
    .map(item => {
      const rawCard = item.card && typeof item.card === 'object' ? item.card : {};
      const chainId = String(item.id || rawCard.chainId || '').trim();
      const id = String(item.cardId || rawCard.id || (chainId ? `audit-${chainId}` : '')).trim();
      if (!id || hubOpenIds.has(id)) return null;
      const findings = Array.isArray(item.findings) ? item.findings : (Array.isArray(rawCard.findings) ? rawCard.findings : []);
      return {
        id,
        state: 'open',
        project: item.project || rawCard.project || '',
        title: rawCard.title || `源码优化体检发现 ${findings.length} 项高价值优化`,
        text: item.rawCardText || rawCard.text || '',
        options: Array.isArray(rawCard.options) && rawCard.options.length
          ? rawCard.options
          : ['批准并自动建 DAG 执行', '暂不改动（仅归档体检报告）'],
        createdAt: rawCard.createdAt ?? item.createdAt ?? item.reportedAt ?? '',
      };
    })
    .filter(Boolean);
  const openCards = [...hubOpenCards, ...auditOpenCards];
  const nodeEvents = [
    ...(Array.isArray(state?.nodeEvents) ? state.nodeEvents : []),
    ...deriveNodeEventsFromDagRuns(dagRuns),
  ];
  const sessionList = Array.isArray(sessions) ? sessions : (Array.isArray(sessions?.sessions) ? sessions.sessions : []);

  const descriptors = [];
  const seenKeys = new Set();
  const pushDescriptor = item => {
    if (!item?.key || seenKeys.has(item.key)) return;
    seenKeys.add(item.key);
    descriptors.push(item);
  };

  // 1. 待我决策（todo）
  for (const card of openCards) {
    const id = card?.id ?? card?.cardId ?? null;
    const rev = String(card?.createdAt ?? card?.updatedAt ?? '').trim();
    const project = projectLabel(card?.project ?? card?.cwd);
    const summary = cleanOneLine(card?.title ?? card?.summary ?? '待处理事项', 200) || '待处理事项';
    const detailMulti = cleanMultiLine(card?.text ?? card?.detail ?? '', 1200);
    const options = (Array.isArray(card?.options) ? card.options : []).map(o => cleanOneLine(o, 160)).filter(Boolean);
    const rec = Number.isInteger(card?.recommend) && card.recommend >= 0 && card.recommend < options.length ? card.recommend : -1;
    const optLines = options.map((opt, idx) => `选项 ${idx + 1}${idx === rec && !opt.includes('推荐') ? '（推荐）' : ''}：${opt}`);
    const bodyBlock = [detailMulti, optLines.join('\n')].filter(Boolean).join('\n');
    const longBody = bodyBlock ? cleanMultiLine(`${summary}\n\n${bodyBlock}`, 1600) : `${summary} · 项目 ${project}`;
    pushDescriptor({
      kind: 'todo',
      key: `todo:${id}:${rev}`,
      title: 'Autoloop 有待您决策的事项',
      subtitle: `${consoleName} · ${project} · 待办 #${cleanOneLine(id, 40)}`,
      longBody,
      route: { page: 'todos', view: 'cards', cardId: id },
      targetUrl: `${origin}/#cards`,
    });
  }

  // 2. 节点完成（node-done） & 3. 整链完成（chain-done）
  for (const ev of nodeEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const evType = String(ev.type ?? '').trim();
    if (evType === 'dag.chain.complete') {
      const runId = String(ev.runId ?? '').trim() || null;
      const project = projectLabel(ev.project ?? ev.cwd);
      const planName = cleanOneLine(ev.planName ?? ev.planId ?? '任务链', 120);
      const summaryMulti = cleanMultiLine(ev.summary ?? '', 600);
      const nodes = Array.isArray(ev.nodes) ? ev.nodes : [];
      const nodeLines = nodes.map(n => `- ${cleanOneLine(n?.nodeId || '节点', 60)} · PR ${cleanOneLine(n?.prUrl || '未知', 160)} · 测试 ${cleanOneLine(n?.tests || '未知', 120)}`);
      const longBody = cleanMultiLine([`整条任务链「${planName}」全部完成`, summaryMulti, nodeLines.length ? `节点与 PR：\n${nodeLines.join('\n')}` : ''].filter(Boolean).join('\n\n'), 1600);
      pushDescriptor({
        kind: 'chain-done',
        key: `chain-done:${runId}:${String(ev.completedAt ?? ev.id ?? '').trim()}`,
        title: 'Autoloop 整条链已完成',
        subtitle: `${consoleName} · ${project} · 整链完成`,
        longBody,
        route: { page: 'node-delivery', view: 'overview', runId },
        targetUrl: `${origin}/#overview`,
      });
      continue;
    }
    if (NODE_RECEIPT_TYPES.has(evType) && String(ev.outcome ?? '').trim() === 'done') {
      const runId = String(ev.runId ?? '').trim() || null;
      const nodeId = String(ev.nodeId ?? '').trim() || null;
      const advanceId = String(ev.advanceId ?? ev.id ?? '').trim();
      const project = projectLabel(ev.project ?? ev.cwd);
      const detail = ev.detail && typeof ev.detail === 'object' ? ev.detail : {};
      const titleLine = cleanOneLine(ev.title ?? ev.summary ?? (nodeId ? `节点 ${nodeId} 已完成` : '节点已完成'), 160);
      const summaryLine = cleanMultiLine(ev.summary ?? '', 600);
      const meta = [
        detail.prUrl ? `关联 PR：${cleanOneLine(detail.prUrl, 200)}` : '',
        detail.commit ? `提交：${cleanOneLine(detail.commit, 80)}` : '',
        detail.tests ? `自动化测试：${cleanOneLine(detail.tests, 300)}` : '',
      ].filter(Boolean).join(' · ');
      const parts = summaryLine && summaryLine !== titleLine ? [titleLine, `交付摘要：${summaryLine}`, meta] : [titleLine, meta];
      pushDescriptor({
        kind: 'node-done',
        key: `node-done:${runId}:${nodeId}:${advanceId}`,
        title: 'Autoloop 节点已完成',
        subtitle: `${consoleName} · ${project} · ${nodeId ? `节点 ${cleanOneLine(nodeId, 48)}` : '节点完成'}`,
        longBody: cleanMultiLine(parts.filter(Boolean).join('\n\n'), 1600),
        route: { page: 'node-delivery', view: 'overview', runId, nodeId },
        targetUrl: `${origin}/#overview`,
      });
    }
  }

  let pendingPermCount = 0;

  // 4. 会话新回复（session-reply） & 5. 待我允许（permission-request）
  for (const session of sessionList) {
    if (!session || typeof session !== 'object') continue;
    const sessionId = String(session.id ?? '').trim();
    if (!sessionId) continue;
    const sessionType = SESSION_TYPE_LABELS[session.kind] ? session.kind : 'scheduling';
    const typeLabel = SESSION_TYPE_LABELS[sessionType];
    const title = cleanOneLine(session.title ?? session.prompt ?? '会话', 120) || '会话';
    const project = projectLabel(session.project ?? session.cwd);

    const messages = Array.isArray(session.messages) ? session.messages : [];
    let agentCount = 0;
    let lastAgent = null;
    for (const msg of messages) {
      if (msg && msg.role === 'agent') { agentCount += 1; lastAgent = msg; }
    }
    if (agentCount > 0 && lastAgent) {
      const replyAt = String(lastAgent.at ?? '').trim();
      const fullText = cleanMultiLine(lastAgent.text ?? '', 1400);
      pushDescriptor({
        kind: 'session-reply',
        key: `session-reply:${sessionId}:${agentCount}@${replyAt}`,
        title: `Autoloop ${typeLabel}有新回复`,
        subtitle: `${consoleName} · ${project} · ${typeLabel}`,
        longBody: fullText ? cleanMultiLine(`${title}\n\n${fullText}`, 1600) : `${title}（${typeLabel}有新回复 · 项目 ${project}）`,
        route: { page: 'session', view: 'sessions', sessionId, sessionType },
        targetUrl: `${origin}/#sessions`,
      });
    }

    const pending = (Array.isArray(session.pendingPermissions) ? session.pendingPermissions : [])
      .filter(item => item && typeof item === 'object' && String(item.id ?? '').trim());
    if (pending.length > 0) {
      pendingPermCount += 1;
      const first = pending[0];
      const permissionId = String(first.id).trim();
      const toolKind = cleanOneLine(first.toolKind ?? '操作', 60) || '操作';
      const summary = cleanOneLine(first.title ?? `${toolKind} 待允许`, 160) || `${toolKind} 待允许`;
      const reason = cleanMultiLine(first.reason ?? '', 1000);
      const opLine = `操作类型：${toolKind}${summary !== `${toolKind} 待允许` ? `（${summary}）` : ''}`;
      const reasonLine = reason ? `触发原因：${reason}` : '触发原因：请打开会话核对后选择允许或拒绝。';
      pushDescriptor({
        kind: 'permission-request',
        key: `permission-request:${sessionId}:${permissionId}`,
        title: `Autoloop ${typeLabel}有待您允许的操作`,
        subtitle: `${consoleName} · ${project} · ${typeLabel}`,
        longBody: cleanMultiLine(`会话「${title}」有待允许操作\n\n${opLine}\n${reasonLine}`, 1600),
        route: { page: 'session', view: 'sessions', sessionId, sessionType, permissionId },
        targetUrl: `${origin}/#sessions`,
      });
    }
  }

  return {
    descriptors,
    unreadCount: openCards.length + pendingPermCount,
  };
}

// 多控制台并行保活标签管理器：每个控制台独立 WebContentsView 与 partition 隔离存储。
export function createTabManager({
  bindingStore,
  electron,
  mainWindow = null,
  getMainWindow = null,
  preloadPath = path.join(__dirname, 'preload.mjs'),
  onChange = () => {},
  onRevoked = null,
  getTopOffset = null,
  getNotificationPermission = null,
  canAccess = () => true,
} = {}) {
  const resolveWindow = () => (typeof getMainWindow === 'function' ? getMainWindow() : mainWindow);
  const tabs = new Map(); // consoleId -> tab state
  const consoleHealth = new Map(); // consoleId -> { status, lastError, unreadCount }
  const wiredPartitions = new Set();
  let activeConsoleId = null;
  let manageVisible = false;

  function ensureHealth(consoleId) {
    if (!consoleHealth.has(consoleId)) {
      consoleHealth.set(consoleId, { status: 'online', lastError: null, unreadCount: 0 });
    }
    return consoleHealth.get(consoleId);
  }

  function computeViewBounds() {
    const win = resolveWindow();
    if (!win || typeof win.getContentBounds !== 'function') {
      return { x: 0, y: TABBAR_HEIGHT, width: 1200, height: 760 };
    }
    const content = win.getContentBounds();
    const activeTab = activeConsoleId ? tabs.get(activeConsoleId) : null;
    const defaultTop = TABBAR_HEIGHT + (activeTab && activeTab.status === 'offline' ? BANNER_HEIGHT : 0);
    const y = typeof getTopOffset === 'function' ? getTopOffset({ activeTab }) : defaultTop;
    return {
      x: 0,
      y,
      width: Math.max(320, content.width),
      height: Math.max(200, content.height - y),
    };
  }

  function syncVisibilityAndBounds() {
    const showViews = bindingStore.hasAnyBinding() && !manageVisible && Boolean(activeConsoleId);
    const bounds = computeViewBounds();
    for (const [id, tab] of tabs.entries()) {
      const visible = showViews && id === activeConsoleId;
      tab.view.setVisible?.(visible);
      if (visible) tab.view.setBounds?.(bounds);
    }
  }

  function wirePartitionIsolation(consoleInfo) {
    const partition = consoleInfo.partition || partitionForConsole(consoleInfo.id);
    if (wiredPartitions.has(partition)) return electron.session.fromPartition(partition);
    const sess = electron.session.fromPartition(partition);
    wiredPartitions.add(partition);
    sess.protocol?.handle('nomoto', createDeviceView({ bindingStore, consoleId: consoleInfo.id, canAccess }));
    return sess;
  }

  function openTab(consoleId, options = {}) {
    if (!canAccess()) throw new Error('请先解锁 NoMoTo');
    if (!bindingStore.isBound(consoleId)) {
      throw new Error('该控制台未绑定或授权已失效，无法进入主界面');
    }
    const existing = tabs.get(consoleId);
    if (existing) {
      activeConsoleId = consoleId;
      manageVisible = false;
      syncVisibilityAndBounds();
      onChange();
      return existing;
    }

    const consoleInfo = bindingStore.getConsole(consoleId);
    const partition = consoleInfo.partition || partitionForConsole(consoleId);
    wirePartitionIsolation(consoleInfo);

    const view = new electron.WebContentsView({
      webPreferences: {
        partition,
        contextIsolation: true,
        nodeIntegration: false,
        // Electron 仅在 sandbox:false 下原生支持 ESM (.mjs) preload；隔离边界由 contextIsolation+nodeIntegration:false 强制守卫。
        sandbox: false,
        preload: preloadPath,
      },
    });

    view.webContents?.setWindowOpenHandler?.(({ url }) => {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          void electron.shell?.openExternal?.(url);
        }
      } catch { /* 拒绝非法 URL */ }
      return { action: 'deny' };
    });

    // 严禁控制台视图导航到其他控制台或外部站点（防跨台越权与钓鱼跳转）。
    view.webContents?.on?.('will-navigate', (event, targetUrl) => {
      try {
        const parsed = new URL(targetUrl);
        if (parsed.protocol === 'nomoto:' && parsed.host === 'console') return;
        event?.preventDefault?.();
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          void electron.shell?.openExternal?.(targetUrl);
        }
      } catch {
        event?.preventDefault?.();
      }
    });

    view.webContents?.on?.('will-redirect', event => event.preventDefault());
    const health = ensureHealth(consoleId);
    const tab = {
      consoleId,
      origin: consoleInfo.origin,
      name: consoleInfo.name,
      partition,
      view,
      pendingRoute: options?.pendingRoute || null,
      loading: false,
      loadFailed: false,
      hasLoaded: false,
      get status() { return health.status; },
      set status(val) { health.status = val; },
      get lastError() { return health.lastError; },
      set lastError(val) { health.lastError = val; },
      get unreadCount() { return health.unreadCount; },
      set unreadCount(val) { health.unreadCount = val; },
    };

    view.webContents?.on?.('did-fail-load', (_event, errorCode, desc, _validatedUrl, isMainFrame) => {
      if (tabs.get(consoleId) !== tab) return;
      if (errorCode === -3 || isMainFrame === false) return;
      tab.loading = false;
      tab.loadFailed = true;
      health.status = 'offline';
      health.lastError = desc ? `网络异常（${cleanOneLine(desc, 80)}）` : '无法连接控制台，请检查网络';
      syncVisibilityAndBounds();
      onChange();
    });

    view.webContents?.on?.('did-finish-load', () => {
      if (tabs.get(consoleId) !== tab) return;
      if (typeof tab.view.webContents?.getURL === 'function') {
        const currentUrl = String(tab.view.webContents.getURL() || '').trim();
        if (!currentUrl || currentUrl === 'about:blank' || currentUrl.startsWith('chrome-error://')) {
          return;
        }
      }
      tab.loading = false;
      tab.loadFailed = false;
      tab.hasLoaded = true;
      if (typeof getNotificationPermission === 'function' && !tab.view.webContents?.isDestroyed?.()) {
        tab.view.webContents?.send?.('desktop:notification-permission', getNotificationPermission());
      }
      if (health.status !== 'revoked') {
        health.status = 'online';
        health.lastError = null;
        if (tab.pendingRoute) {
          const nextRoute = tab.pendingRoute;
          tab.pendingRoute = null;
          void executeRouteInView(tab.view, nextRoute);
        }
        syncVisibilityAndBounds();
        onChange();
      }
    });

    resolveWindow()?.contentView?.addChildView?.(view);
    tabs.set(consoleId, tab);
    activeConsoleId = consoleId;
    manageVisible = false;
    syncVisibilityAndBounds();
    void loadTabUrl(tab);
    onChange();
    return tab;
  }

  function switchTab(consoleId) {
    if (!bindingStore.isBound(consoleId)) {
      throw new Error('该控制台未绑定或授权已失效');
    }
    if (!tabs.has(consoleId)) return openTab(consoleId);
    activeConsoleId = consoleId;
    manageVisible = false;
    syncVisibilityAndBounds();
    onChange();
    return tabs.get(consoleId);
  }

  // 关闭标签：销毁该视图释放内存，但严格保留绑定、钥匙串令牌、分区存储与后台菜单栏通知。
  function closeTab(consoleId) {
    const tab = tabs.get(consoleId);
    if (!tab) return false;
    tabs.delete(consoleId);
    try { resolveWindow()?.contentView?.removeChildView?.(tab.view); } catch { /* ignore */ }
    try { tab.view.webContents?.destroy?.(); } catch { /* ignore */ }
    if (activeConsoleId === consoleId) {
      const remaining = [...tabs.keys()];
      activeConsoleId = remaining[0] || null;
      if (!activeConsoleId) manageVisible = bindingStore.hasAnyBinding();
    }
    syncVisibilityAndBounds();
    onChange();
    return true;
  }

  // 解绑清理：立即销毁标签并清空该控制台的独立分区 Cookie/Storage/Cache。
  async function destroyTabAndClearPartition(consoleId, partitionOverride = null) {
    const tab = tabs.get(consoleId);
    const partition = partitionOverride || tab?.partition || null;
    if (tab) {
      tabs.delete(consoleId);
      try { resolveWindow()?.contentView?.removeChildView?.(tab.view); } catch { /* ignore */ }
      try { tab.view.webContents?.destroy?.(); } catch { /* ignore */ }
    }
    consoleHealth.delete(consoleId);
    if (activeConsoleId === consoleId) {
      const remaining = [...tabs.keys()];
      activeConsoleId = remaining[0] || null;
      manageVisible = bindingStore.hasAnyBinding() && !activeConsoleId;
    }
    if (partition && electron.session?.fromPartition) {
      const sess = electron.session.fromPartition(partition);
      try { await sess.clearStorageData?.(); } catch { /* ignore */ }
      try { await sess.clearCache?.(); } catch { /* ignore */ }
      try { await sess.clearAuthCache?.(); } catch { /* ignore */ }
    }
    syncVisibilityAndBounds();
    onChange();
  }

  function showManageView() {
    manageVisible = true;
    syncVisibilityAndBounds();
    onChange();
  }

  function markOffline(consoleId, message = '网络超时，正在自动重连') {
    if (!bindingStore.isBound(consoleId)) return;
    const health = ensureHealth(consoleId);
    health.status = 'offline';
    health.lastError = cleanOneLine(message, 120);
    syncVisibilityAndBounds();
    onChange();
  }

  function markOnline(consoleId) {
    if (!bindingStore.isBound(consoleId)) return;
    const health = ensureHealth(consoleId);
    if (health.status !== 'online' || health.lastError) {
      health.status = 'online';
      health.lastError = null;
      syncVisibilityAndBounds();
      onChange();
    }
  }

  async function probeTab(consoleId) {
    const previousName = bindingStore.getConsole(consoleId)?.name;
    const wasOnline = ensureHealth(consoleId).status === 'online';
    const result = await bindingStore.verifyConsoleSession(consoleId);
    if (result.ok) {
      markOnline(consoleId);
      if (wasOnline && result.consoleName !== previousName) onChange();
      return result;
    }
    if (result.revoked) {
      const health = ensureHealth(consoleId);
      health.status = 'revoked';
      health.lastError = result.error;
      if (typeof onRevoked === 'function') await onRevoked(consoleId);
      else onChange();
      return result;
    }
    markOffline(consoleId, result.error);
    return result;
  }

  function loadTabUrl(tab) {
    if (!tab?.view?.webContents?.loadURL) return Promise.resolve(false);
    tab.loadFailed = false;
    tab.loading = true;
    return Promise.resolve(tab.view.webContents.loadURL(DEVICE_VIEW)).then(
      () => {
        tab.loading = false;
        return !tab.loadFailed;
      },
      error => {
        tab.loading = false;
        if (error?.code === 'ERR_ABORTED' || tabs.get(tab.consoleId) !== tab) return false;
        tab.loadFailed = true;
        const health = ensureHealth(tab.consoleId);
        if (health.status !== 'revoked') {
          health.status = 'offline';
          health.lastError = error?.message
            ? `网络异常（${cleanOneLine(error.message, 80)}）`
            : '无法连接控制台，请检查网络';
          syncVisibilityAndBounds();
          onChange();
        }
        return false;
      },
    );
  }

  function needsReloadAfterReconnect(tab) {
    if (!tab?.view?.webContents?.loadURL) return false;
    if (tab.loadFailed) return true;
    if (typeof tab.view.webContents.getURL === 'function') {
      const currentUrl = String(tab.view.webContents.getURL() || '').trim();
      if (!currentUrl || currentUrl === 'about:blank' || currentUrl.startsWith('chrome-error://')) {
        return true;
      }
    }
    return false;
  }

  async function reconnectTab(consoleId) {
    const result = await probeTab(consoleId);
    const tab = tabs.get(consoleId);
    if (result.ok && tab && needsReloadAfterReconnect(tab)) {
      const loaded = await loadTabUrl(tab);
      if (!loaded) {
        return { ok: false, offline: true, error: tab.lastError || '重新加载控制台页面失败' };
      }
    }
    return result;
  }

  function setUnreadCount(consoleId, count) {
    if (!bindingStore.isBound(consoleId)) return;
    const health = ensureHealth(consoleId);
    const next = Math.max(0, Math.floor(Number(count) || 0));
    if (health.unreadCount !== next) {
      health.unreadCount = next;
      onChange();
    }
  }

  function supportsLoadLifecycle(view) {
    const wc = view?.webContents;
    return typeof wc?.isLoading === 'function' || typeof wc?.getURL === 'function';
  }

  async function executeRouteInView(view, payload) {
    const serialized = JSON.stringify(payload).replace(/</g, '\\u003c');
    const script = [
      `window.__nomotoPendingNotificationRoute = ${serialized};`,
      `window.dispatchEvent(new CustomEvent('nomoto:notification-click', { detail: ${serialized} }));`,
    ].join(' ');
    try {
      await view.webContents?.executeJavaScript?.(script);
      return true;
    } catch {
      return false;
    }
  }

  async function dispatchNotificationRoute(consoleId, payload = {}) {
    if (!canAccess() || !bindingStore.isBound(consoleId)) return false;
    const wasOpen = tabs.has(consoleId);
    const tab = wasOpen ? openTab(consoleId) : openTab(consoleId, { pendingRoute: payload });
    if (!wasOpen) {
      // 冷开已关闭标签：具生命周期能力的真实视图必须等 did-finish-load 后再派发，防止在导航完成前丢失事件。
      if (!tab.pendingRoute) return true;
      if (supportsLoadLifecycle(tab.view)) return true;
      tab.pendingRoute = null;
      return executeRouteInView(tab.view, payload);
    }
    if (tab.loading || tab.view.webContents?.isLoading?.()) {
      tab.pendingRoute = payload;
      return true;
    }
    if (tab.loadFailed || needsReloadAfterReconnect(tab)) {
      tab.pendingRoute = payload;
      return loadTabUrl(tab);
    }
    return executeRouteInView(tab.view, payload);
  }

  function broadcastNotificationPermission(permission) {
    for (const tab of tabs.values()) {
      if (!tab.view.webContents?.isDestroyed?.()) {
        tab.view.webContents?.send?.('desktop:notification-permission', permission);
      }
    }
  }

  function getUiMode() {
    if (!bindingStore.hasAnyBinding()) return 'bind-first';
    if (!canAccess()) return 'locked';
    if (manageVisible || !activeConsoleId) return 'manage';
    return 'tabs';
  }

  function listTabs() {
    return [...tabs.values()].map(tab => {
      const info = bindingStore.getConsole(tab.consoleId);
      return {
        consoleId: tab.consoleId,
        origin: tab.origin,
        name: info?.name || tab.name,
        partition: tab.partition,
        status: tab.status,
        lastError: tab.lastError,
        unreadCount: tab.unreadCount,
        active: tab.consoleId === activeConsoleId && !manageVisible,
      };
    });
  }

  return {
    openTab,
    openConsoleTab: openTab,
    switchTab,
    closeTab,
    destroyTabAndClearPartition,
    showManageView,
    probeTab,
    reconnectTab,
    markOffline,
    markOnline,
    setUnreadCount,
    dispatchNotificationRoute,
    broadcastNotificationPermission,
    syncVisibilityAndBounds,
    getUiMode,
    listTabs,
    getTab: id => tabs.get(id) || null,
    getActiveConsoleId: () => activeConsoleId,
    getConsoleHealth: id => ({ ...(consoleHealth.get(id) || { status: 'online', lastError: null, unreadCount: 0 }) }),
  };
}

// 多控制台后台 5 类长文通知中心：前台/后台/关窗常驻三态均送达，解绑立即停发，Cmd+Q 彻底停止。
export function createDesktopNotificationCenter({
  bindingStore,
  tabManager,
  electron,
  mainWindow = null,
  getMainWindow = null,
  fetchImpl = (...args) => globalThis.fetch(...args),
  pollIntervalMs = 10000,
  checkNotificationPermission = null,
  onStateChange = () => {},
} = {}) {
  const resolveWindow = () => (typeof getMainWindow === 'function' ? getMainWindow() : mainWindow);
  const perConsole = new Map(); // consoleId -> { seeded, notified: Set }
  const inFlight = new Set(); // consoleId 并发防重入
  let isQuitting = false;
  let timer = null;
  // shortcut: Electron 无原生 UNUserNotificationCenter 权限查询 API，依赖 isSupported/failed 事件与可注入探针；若需启动即读系统开关可接入原生 N-API 探针
  let permissionState = electron.Notification?.isSupported?.() === false ? 'denied' : 'granted';

  function updatePermissionState(next) {
    const normalized = next === 'denied' ? 'denied' : 'granted';
    if (permissionState !== normalized) {
      permissionState = normalized;
      onStateChange();
    }
    return permissionState;
  }

  function refreshNotificationPermission({ recheckAfterSettings = false } = {}) {
    if (typeof electron.Notification?.isSupported === 'function' && !electron.Notification.isSupported()) {
      return updatePermissionState('denied');
    }
    if (typeof checkNotificationPermission === 'function') {
      try {
        const probed = checkNotificationPermission();
        if (probed && typeof probed.then === 'function') {
          return probed.then(
            val => (val === 'denied' || val === 'granted' ? updatePermissionState(val) : permissionState),
            () => permissionState,
          );
        }
        if (probed === 'denied' || probed === 'granted') {
          return updatePermissionState(probed);
        }
      } catch { /* 探针异常保守保持当前权限态 */ }
    }
    if (recheckAfterSettings && permissionState === 'denied') {
      return updatePermissionState('granted');
    }
    return permissionState;
  }

  async function fetchConsoleJson(origin, token, pathname) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    timeout.unref?.();
    try {
      const response = await fetchImpl(new URL(pathname, origin).toString(), {
        method: 'GET',
        headers: {
          accept: 'application/json',
          'x-console-request': '1',
          'x-device-token': token,
        },
        signal: controller.signal,
      });
      if (response.status === 401) return { ok: false, revoked: true, status: 401 };
      if (!response.ok) return { ok: false, offline: true, status: response.status };
      let data = {};
      try { data = await response.json(); } catch { /* ignore */ }
      return { ok: true, status: response.status, data };
    } catch {
      return { ok: false, offline: true, status: null };
    } finally {
      clearTimeout(timeout);
    }
  }

  function showNativeNotification(consoleInfo, descriptor) {
    if (isQuitting) return false;
    if (!bindingStore.isBound(consoleInfo.id)) return false;
    if (permissionState === 'denied') return false;
    if (typeof electron.Notification?.isSupported === 'function' && !electron.Notification.isSupported()) {
      permissionState = 'denied';
      onStateChange();
      return false;
    }

    const notif = new electron.Notification({
      title: descriptor.title,
      subtitle: descriptor.subtitle,
      body: descriptor.longBody,
      silent: false,
    });
    notif.on?.('failed', () => {
      updatePermissionState('denied');
    });
    notif.on?.('show', () => {
      updatePermissionState('granted');
    });
    notif.on?.('click', () => {
      if (isQuitting || !bindingStore.isBound(consoleInfo.id)) return;
      const win = resolveWindow();
      if (win && !win.isDestroyed?.()) {
        if (win.isMinimized?.()) win.restore?.();
        win.show?.();
        win.focus?.();
      }
      electron.app?.focus?.({ steal: true });
      void tabManager.dispatchNotificationRoute(consoleInfo.id, {
        consoleId: consoleInfo.id,
        consoleOrigin: consoleInfo.origin,
        route: descriptor.route,
        targetUrl: descriptor.targetUrl,
      });
    });
    notif.show?.();
    return true;
  }

  async function unbindAndCleanup(consoleId) {
    perConsole.delete(consoleId);
    const existing = bindingStore.getConsole(consoleId);
    const partition = existing?.partition || null;
    const result = await bindingStore.unbindConsole(consoleId);
    await tabManager.destroyTabAndClearPartition(consoleId, partition || result.partition);
    onStateChange();
    return result;
  }

  async function pollConsole(consoleId) {
    if (isQuitting || !bindingStore.isBound(consoleId) || inFlight.has(consoleId)) return;
    let consoleInfo = bindingStore.getConsole(consoleId);
    const token = bindingStore.getDeviceToken(consoleId);
    if (!consoleInfo || !token) return;

    inFlight.add(consoleId);
    try {
      const lastVerifiedAt = Date.parse(consoleInfo.lastActiveAt) || 0;
      const refreshName = !perConsole.has(consoleId) || tabManager.getConsoleHealth(consoleId).status === 'offline'
        || Date.now() - lastVerifiedAt >= 60_000;
      const [stateRes, sessionsRes, dagRunsRes, sourceAuditsRes, sessionRes] = await Promise.all([
        fetchConsoleJson(consoleInfo.origin, token, '/api/mobile/api/state'),
        fetchConsoleJson(consoleInfo.origin, token, '/api/mobile/api/sessions'),
        fetchConsoleJson(consoleInfo.origin, token, '/api/mobile/api/dag-runs'),
        fetchConsoleJson(consoleInfo.origin, token, '/api/mobile/api/source-audits'),
        refreshName ? bindingStore.verifyConsoleSession(consoleId) : null,
      ]);

      // 异步拉取期间若已解绑或已触发彻底退出，立刻中止，严禁补发滞留通知。
      if (isQuitting || !bindingStore.isBound(consoleId) || bindingStore.getDeviceToken(consoleId) !== token) return;

      if (stateRes.revoked || sessionsRes.revoked || dagRunsRes.revoked || sourceAuditsRes.revoked || sessionRes?.revoked) {
        await unbindAndCleanup(consoleId);
        return;
      }
      if (!stateRes.ok && !sessionsRes.ok) {
        tabManager.markOffline(consoleId, '无法连接控制台，正在自动重连');
        return;
      }

      tabManager.markOnline(consoleId);
      consoleInfo = bindingStore.getConsole(consoleId);
      const { descriptors, unreadCount } = buildDesktopNotificationsFromPoll({
        consoleInfo,
        state: stateRes.ok ? stateRes.data : {},
        sessions: sessionsRes.ok ? sessionsRes.data : [],
        dagRuns: dagRunsRes.ok ? dagRunsRes.data : null,
        sourceAudits: sourceAuditsRes.ok ? sourceAuditsRes.data : null,
      });
      tabManager.setUnreadCount(consoleId, unreadCount);

      let tracker = perConsole.get(consoleId);
      if (!tracker) {
        tracker = { seeded: false, notified: new Set() };
        perConsole.set(consoleId, tracker);
      }
      if (!tracker.seeded) {
        tracker.seeded = true;
        for (const d of descriptors) tracker.notified.add(d.key);
        onStateChange();
        return;
      }

      for (const descriptor of descriptors) {
        if (isQuitting || !bindingStore.isBound(consoleId)) break;
        if (tracker.notified.has(descriptor.key)) continue;
        tracker.notified.add(descriptor.key);
        showNativeNotification(consoleInfo, descriptor);
      }
      onStateChange();
    } finally {
      inFlight.delete(consoleId);
    }
  }

  async function pollAll() {
    if (isQuitting) return;
    const list = bindingStore.listConsoles();
    await Promise.all(list.map(item => pollConsole(item.id)));
  }

  function start() {
    if (timer || !pollIntervalMs || pollIntervalMs <= 0) return;
    void pollAll();
    timer = setInterval(() => { void pollAll(); }, pollIntervalMs);
    timer.unref?.();
  }

  function stopAllForQuit() {
    isQuitting = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    perConsole.clear();
  }

  return {
    pollConsole,
    pollAll,
    start,
    stopAllForQuit,
    unbindAndCleanup,
    getNotificationPermission: () => permissionState,
    refreshNotificationPermission,
    setNotificationPermission(next) {
      permissionState = next === 'denied' ? 'denied' : 'granted';
      onStateChange();
    },
    isQuitting: () => isQuitting,
  };
}

// 装配完整桌面客户端（主窗口 + 顶部菜单栏 Tray + 关窗常驻 + Cmd+Q 彻底退出 + IPC 路由）。
export function createDesktopApp({
  bindingStore,
  electron,
  preloadPath = path.join(__dirname, 'preload.mjs'),
  shellHtmlPath = path.join(__dirname, 'shell.html'),
  pollIntervalMs = 10000,
  fetchImpl = (...args) => globalThis.fetch(...args),
  checkNotificationPermission = null,
  icons = resolveOfficialIcons(),
  authenticate = () => new Promise(resolve => {
    execFile(path.join(DESKTOP_ROOT, 'device-unlock'), { timeout: 120000 }, error => resolve(!error));
  }),
} = {}) {
  let quitting = false;
  let unlocked = false;
  let unlockPending = null;
  let pendingPermissionRecheck = false;
  let mainWindow = null;
  let tray = null;

  const pushStateToRenderer = () => {
    const snapshot = getStateSnapshot();
    if (mainWindow && !mainWindow.isDestroyed?.()) {
      mainWindow.webContents?.send?.('desktop:state-changed', snapshot);
    }
    tabManager.broadcastNotificationPermission(snapshot.notificationPermission);
    updateTrayMenu(snapshot);
  };

  let notifier;
  const tabManager = createTabManager({
    bindingStore,
    electron,
    getMainWindow: () => mainWindow,
    preloadPath,
    canAccess: () => unlocked && !quitting,
    onChange: pushStateToRenderer,
    onRevoked: async consoleId => {
      if (notifier) await notifier.unbindAndCleanup(consoleId);
    },
    getTopOffset: ({ activeTab }) => {
      let y = TABBAR_HEIGHT;
      if (notifier?.getNotificationPermission?.() === 'denied') y += BANNER_HEIGHT;
      if (activeTab && activeTab.status === 'offline') y += BANNER_HEIGHT;
      return y;
    },
    getNotificationPermission: () => notifier?.getNotificationPermission?.() || 'granted',
  });

  notifier = createDesktopNotificationCenter({
    bindingStore,
    tabManager,
    electron,
    getMainWindow: () => mainWindow,
    fetchImpl,
    pollIntervalMs,
    checkNotificationPermission,
    onStateChange: () => {
      tabManager.syncVisibilityAndBounds();
      pushStateToRenderer();
    },
  });

  function getWindowLifecycleState() {
    if (!mainWindow || mainWindow.isDestroyed?.() || !mainWindow.isVisible?.()) return 'window-closed';
    return mainWindow.isFocused?.() ? 'foreground' : 'background';
  }

  function getStateSnapshot() {
    const openTabs = tabManager.listTabs();
    const openMap = new Map(openTabs.map(t => [t.consoleId, t]));
    const consoles = bindingStore.listConsoles().map(item => {
      const openTab = openMap.get(item.id);
      const health = tabManager.getConsoleHealth(item.id);
      return {
        ...item,
        tabOpen: Boolean(openTab),
        status: openTab ? openTab.status : health.status,
        lastError: openTab ? openTab.lastError : health.lastError,
        unreadCount: openTab ? openTab.unreadCount : health.unreadCount,
      };
    });
    const totalUnread = consoles.reduce((sum, item) => sum + (item.unreadCount || 0), 0);
    return {
      uiMode: tabManager.getUiMode(),
      activeConsoleId: tabManager.getActiveConsoleId(),
      tabs: openTabs,
      consoles,
      totalUnread,
      notificationPermission: notifier.getNotificationPermission(),
      windowState: getWindowLifecycleState(),
      settings: bindingStore.getSettings(),
      icons: {
        app: icons.appIconDataUrl,
        tray: icons.trayIconDataUrl,
      },
    };
  }

  function revealWindow() {
    if (!mainWindow || mainWindow.isDestroyed?.()) return;
    if (mainWindow.isMinimized?.()) mainWindow.restore?.();
    mainWindow.show?.();
    mainWindow.focus?.();
    tabManager.syncVisibilityAndBounds();
  }

  function updateTrayMenu(snapshot = getStateSnapshot()) {
    if (!tray || tray.destroyed) return;
    tray.setTitle?.(snapshot.totalUnread > 0 ? `● ${snapshot.totalUnread}` : '');
    tray.setToolTip?.('NoMoTo 桌面端 · 关闭窗口后仍常驻菜单栏持续收通知');
    const permDenied = snapshot.notificationPermission === 'denied';
    const consoleItems = snapshot.uiMode === 'locked'
      ? [{ label: '解锁 NoMoTo', click: () => { revealWindow(); void unlock(); } }]
      : snapshot.consoles.length
      ? snapshot.consoles.map(item => ({
          label: `${item.status === 'offline' ? '○' : '●'} ${item.name}${item.unreadCount > 0 ? `（${item.unreadCount} 项待处理）` : item.status === 'offline' ? '（断线重连中）' : ''}`,
          click: () => {
            if (!bindingStore.isBound(item.id)) return;
            revealWindow();
            tabManager.openTab(item.id);
            if (item.status === 'offline') void tabManager.reconnectTab(item.id);
          },
        }))
      : [{ label: '尚未绑定控制台（点击绑定）', click: () => { revealWindow(); } }];

    const template = [
      { label: `NoMoTo 桌面端 · ${permDenied ? '通知权限已关闭' : '通知已开启'}`, enabled: permDenied, click: () => { void openNotificationSettings(); } },
      { type: 'separator' },
      ...consoleItems,
      { type: 'separator' },
      { label: '管理与绑定控制台', click: () => { revealWindow(); if (unlocked && bindingStore.hasAnyBinding()) tabManager.showManageView(); } },
      {
        label: '开机自动启动',
        type: 'checkbox',
        checked: Boolean(snapshot.settings.launchAtLogin),
        click: menuItem => { setLaunchAtLogin(Boolean(menuItem?.checked)); },
      },
      { type: 'separator' },
      { label: '彻底退出 NoMoTo（Cmd+Q · 退出后不再弹窗）', click: () => { quit(); } },
    ];
    tray.setContextMenu?.(electron.Menu.buildFromTemplate(template));
  }

  async function openNotificationSettings() {
    pendingPermissionRecheck = true;
    await electron.shell?.openExternal?.(MACOS_NOTIFICATION_SETTINGS_URL);
    return { ok: true, url: MACOS_NOTIFICATION_SETTINGS_URL };
  }

  function setLaunchAtLogin(enabled) {
    const next = Boolean(enabled);
    bindingStore.setSettings({ launchAtLogin: next });
    electron.app?.setLoginItemSettings?.({ openAtLogin: next });
    pushStateToRenderer();
    return { launchAtLogin: next };
  }

  function handleQuitCleanup() {
    if (quitting) return;
    quitting = true;
    notifier.stopAllForQuit();
    if (tray && !tray.destroyed) {
      try { tray.destroy?.(); } catch { /* ignore */ }
    }
  }

  function quit() {
    handleQuitCleanup();
    electron.app?.quit?.();
  }

  function unlock() {
    if (unlocked) return Promise.resolve(true);
    unlockPending ??= Promise.resolve().then(authenticate).then(ok => {
      if (!ok || quitting) return false;
      unlocked = true;
      const first = bindingStore.listConsoles().find(item => bindingStore.isBound(item.id));
      if (first) tabManager.openTab(first.id);
      notifier.start();
      pushStateToRenderer();
      return true;
    }).catch(() => false).finally(() => { unlockPending = null; });
    return unlockPending;
  }

  function registerIpcHandlers() {
    const ipc = electron.ipcMain;
    if (!ipc || typeof ipc.handle !== 'function') return;
    const assertShellSender = ev => {
      if (!mainWindow?.webContents || !ev?.sender || ev.sender !== mainWindow.webContents) {
        throw new Error('仅桌面壳主窗口允许调用该管理接口');
      }
    };
    const handleShell = (channel, handler) => {
      ipc.handle(channel, (ev, ...args) => {
        assertShellSender(ev);
        if (!unlocked && bindingStore.hasAnyBinding()
            && !['desktop:get-state', 'desktop:unlock', 'desktop:quit'].includes(channel)) {
          throw new Error('请先解锁 NoMoTo');
        }
        return handler(ev, ...args);
      });
    };
    handleShell('desktop:get-state', () => getStateSnapshot());
    handleShell('desktop:unlock', async () => ({ ok: await unlock() }));
    handleShell('desktop:bind-console', async (_ev, payload) => {
      const res = await bindingStore.bindConsole(payload);
      if (unlocked) {
        tabManager.openTab(res.console.id);
        void notifier.pollConsole(res.console.id);
      }
      pushStateToRenderer();
      return { ok: true, console: res.console, state: getStateSnapshot() };
    });
    handleShell('desktop:unbind-console', async (_ev, consoleId) => {
      const res = await notifier.unbindAndCleanup(consoleId);
      return { ok: true, ...res, state: getStateSnapshot() };
    });
    handleShell('desktop:rename-console', (_ev, payload = {}) => {
      const { consoleId, name } = payload || {};
      const updated = bindingStore.renameConsole(consoleId, name);
      pushStateToRenderer();
      return { ok: true, console: updated, state: getStateSnapshot() };
    });
    handleShell('desktop:open-tab', (_ev, consoleId) => {
      tabManager.openTab(consoleId);
      return { ok: true, state: getStateSnapshot() };
    });
    handleShell('desktop:switch-tab', (_ev, consoleId) => {
      tabManager.switchTab(consoleId);
      return { ok: true, state: getStateSnapshot() };
    });
    handleShell('desktop:close-tab', (_ev, consoleId) => {
      tabManager.closeTab(consoleId);
      return { ok: true, state: getStateSnapshot() };
    });
    handleShell('desktop:reconnect-tab', async (_ev, consoleId) => {
      const res = await tabManager.reconnectTab(consoleId);
      return { ok: Boolean(res.ok), result: res, state: getStateSnapshot() };
    });
    handleShell('desktop:show-manage-view', () => {
      if (bindingStore.hasAnyBinding()) tabManager.showManageView();
      return { ok: true, state: getStateSnapshot() };
    });
    handleShell('desktop:pick-qr-image', async () => {
      if (!electron.dialog?.showOpenDialog) return { cancelled: true };
      const picked = await electron.dialog.showOpenDialog(mainWindow, {
        title: '选择包含绑定二维码的图片或截图',
        properties: ['openFile'],
        filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
      });
      if (picked.canceled || !picked.filePaths?.length) return { cancelled: true };
      const filePath = picked.filePaths[0];
      try {
        if (statSync(filePath).size > 24 * 1024 * 1024) return { error: 'IMAGE_TOO_LARGE' };
        const bytes = readFileSync(filePath);
        if (bytes.length > 24 * 1024 * 1024) return { error: 'IMAGE_TOO_LARGE' };
        const ext = path.extname(filePath).toLowerCase().replace('.', '') || 'png';
        const mimeType = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
        return { cancelled: false, name: path.basename(filePath), mimeType, base64: bytes.toString('base64') };
      } catch {
        return { error: 'READ_FAILED' };
      }
    });
    ipc.handle('desktop:open-notification-settings', () => openNotificationSettings());
    handleShell('desktop:set-launch-at-login', (_ev, enabled) => setLaunchAtLogin(enabled));
    handleShell('desktop:quit', () => { quit(); return { ok: true }; });
  }

  async function start() {
    await bindingStore.load();

    const appIcon = electron.nativeImage?.createFromPath?.(icons.appIconPath);
    if (appIcon && !appIcon.isEmpty?.()) {
      electron.app?.dock?.setIcon?.(appIcon);
    }
    mainWindow = new electron.BrowserWindow({
      width: 1360,
      height: 860,
      minWidth: 960,
      minHeight: 640,
      title: 'NoMoTo',
      icon: appIcon,
      titleBarStyle: 'hiddenInset',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        preload: preloadPath,
      },
    });
    mainWindow.webContents?.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    mainWindow.webContents?.on?.('will-navigate', event => {
      event?.preventDefault?.();
    });

    // 关闭窗口自动隐藏并常驻顶部菜单栏（d-mac-notify-lifecycle），仅 Cmd+Q 彻底退出。
    mainWindow.on('close', event => {
      if (!quitting) {
        event.preventDefault();
        mainWindow.hide();
        pushStateToRenderer();
      }
    });
    mainWindow.on('resize', () => tabManager.syncVisibilityAndBounds());
    mainWindow.on('focus', () => {
      if (pendingPermissionRecheck) {
        pendingPermissionRecheck = false;
        void notifier.refreshNotificationPermission({ recheckAfterSettings: true });
      }
      pushStateToRenderer();
    });
    mainWindow.on('blur', () => pushStateToRenderer());

    const rawTrayIcon = electron.nativeImage?.createFromPath?.(icons.trayIconPath);
    const trayIcon = typeof rawTrayIcon?.resize === 'function'
      ? rawTrayIcon.resize({ width: 18, height: 18 })
      : rawTrayIcon;
    trayIcon?.setTemplateImage?.(true);
    tray = new electron.Tray(trayIcon);
    tray.on?.('click', () => revealWindow());

    electron.app?.on?.('before-quit', () => handleQuitCleanup());
    electron.app?.on?.('will-quit', () => handleQuitCleanup());
    electron.app?.on?.('activate', () => revealWindow());

    registerIpcHandlers();
    mainWindow.loadFile?.(shellHtmlPath);

    await notifier.refreshNotificationPermission();
    pushStateToRenderer();
    return { mainWindow, tray };
  }

  return {
    start,
    unlock,
    quit,
    revealWindow,
    openNotificationSettings,
    setLaunchAtLogin,
    getStateSnapshot,
    getWindowLifecycleState,
    isQuitting: () => quitting,
    tabManager,
    notifier,
    get mainWindow() { return mainWindow; },
    get tray() { return tray; },
  };
}

function resolveEntryPath(filePath, cwd) {
  const abs = path.resolve(cwd, filePath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

// 判定当前模块是否作为 Electron 主进程入口启动（兼容打包 .app、`electron .`、`electron src/main.mjs`，Node 单测 import 返回 false）。
export function shouldAutoStartElectronMain({
  proc = process,
  metaUrl = import.meta.url,
  cwd = typeof process?.cwd === 'function' ? process.cwd() : '',
} = {}) {
  if (!proc || !proc.versions?.electron || proc.type !== 'browser') return false;
  if (proc.env?.NOMOTO_DESKTOP_NO_AUTOSTART === '1') return false;
  if (!proc.defaultApp) return true;
  const argv = Array.isArray(proc.argv) ? proc.argv : [];
  const entryArg = argv.slice(1).find(arg => typeof arg === 'string' && arg && !arg.startsWith('-'));
  if (!entryArg) return false;
  const mainFile = resolveEntryPath(fileURLToPath(metaUrl), cwd);
  const resolvedArg = resolveEntryPath(entryArg, cwd);
  if (resolvedArg === mainFile) return true;
  const pkgPath = path.join(resolvedArg, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (typeof pkg?.main === 'string' && pkg.main.trim()) {
        return resolveEntryPath(pkg.main, resolvedArg) === mainFile;
      }
    } catch { /* ignore invalid package.json */ }
  }
  return false;
}

if (shouldAutoStartElectronMain()) {
  const electronMod = await import('electron');
  const electron = electronMod?.app ? electronMod : (electronMod?.default || electronMod);
  electron.protocol?.registerSchemesAsPrivileged([{
    scheme: 'nomoto',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  }]);
  // Electron emits ready only after evaluating the main module.
  void electron.app.whenReady().then(() => {
    const dataDir = path.join(electron.app.getPath('userData'), 'nomoto-desktop');
    const bindingStore = createBindingStore({ dir: dataDir, safeStorage: electron.safeStorage });
    const desktopApp = createDesktopApp({ bindingStore, electron });
    return desktopApp.start();
  }).catch(error => {
    console.error('NoMoTo desktop startup failed:', error);
    electron.app.exit(1);
  });
}
