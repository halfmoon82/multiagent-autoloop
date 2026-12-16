// NoMoTo macOS 桌面客户端主进程（Electron）：
// - 多控制台并行保活标签（每台独立 WebContentsView + session.fromPartition('persist:console-<id>')）
// - 每个分区加载随包设备界面，设备令牌只在主进程转发给绑定的控制台
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
// - 关窗口自动常驻 macOS 顶部菜单栏（官方透明单色图标 old-Tr.png）持续监听并发送 5 类多行原生通知
// - 彻底退出（Cmd+Q / before-quit）立即停推；解绑立即撤销本地访问、清除分区存储并停发该台通知
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBindingStore, partitionForConsole } from './binding-store.mjs';
import { createDeviceView, DEVICE_VIEW } from './device-view.mjs';
import {
  buildDownloadCompletedNotification,
  createDownloadManager,
  isRetryableConsoleDownloadUrl,
} from './downloads.mjs';
import {
  DEFAULT_NOTIFICATION_SOUND,
  MAX_ACTIVE_NOTIFICATIONS,
  MAX_DELIVERY_LOG_ENTRIES,
  buildNotificationRouteScript,
  buildStartupPendingSummaryDescriptor,
  buildTestNotificationDescriptor,
  collectPendingTodoCards,
  countPendingDesignConfirms,
  createDeliveryLog,
  describeNotificationPermission,
  normalizeDesktopNotificationRoute,
  normalizeNotificationAlertStyle,
  normalizeNotificationPermission,
  probeMacNotificationPermission,
} from './notifications.mjs';
import {
  createUnreadStore,
  mergeKeyForNotificationRoute,
} from './unread-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');

export const MACOS_NOTIFICATION_SETTINGS_URL = 'x-apple.systempreferences:com.apple.Notifications-Settings.extension';
export const DESKTOP_RELEASE_REPO = 'halfmoon82/nomoto';
export const DESKTOP_LEGACY_RELEASE_REPO = 'halfmoon82/multiagent-autoloop';
export const DESKTOP_RELEASES_API = `https://api.github.com/repos/${DESKTOP_RELEASE_REPO}/releases?per_page=50`;
export const DESKTOP_LEGACY_RELEASES_API = `https://api.github.com/repos/${DESKTOP_LEGACY_RELEASE_REPO}/releases?per_page=50`;
export const DESKTOP_OSS_ORIGIN = 'https://nomoto.socialmore.net';
export const DESKTOP_OSS_CATALOG_URL = `${DESKTOP_OSS_ORIGIN}/catalog.json`;
export const DESKTOP_PROBE_TIMEOUT_MS = 1500;
export const DESKTOP_MAX_DMG_BYTES = 300 * 1024 * 1024;
const DESKTOP_TAG_PREFIX = 'desktop-v';
const DESKTOP_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const DESKTOP_DMG_NAME_RE = /^(?:NoMoTo|nomoto)-[A-Za-z0-9._-]{1,80}\.dmg$/;
const DESKTOP_HEX64_RE = /^[0-9a-fA-F]{64}/;
const DESKTOP_REDIRECT_HOSTS = new Set(['objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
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
  const openCards = collectPendingTodoCards({ state, sourceAudits });
  const nodeEvents = [
    ...(Array.isArray(state?.nodeEvents) ? state.nodeEvents : []),
    ...deriveNodeEventsFromDagRuns(dagRuns),
  ];
  const sessionList = Array.isArray(sessions) ? sessions : (Array.isArray(sessions?.sessions) ? sessions.sessions : []);
  const pendingDesignConfirms = countPendingDesignConfirms(sessionList);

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
      consoleId: consoleInfo?.id || null,
      projectLabel: project,
      targetLabel: '待我决定',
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
        consoleId: consoleInfo?.id || null,
        projectLabel: project,
        targetLabel: '整链完成',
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
        consoleId: consoleInfo?.id || null,
        projectLabel: project,
        targetLabel: nodeId ? `节点 ${cleanOneLine(nodeId, 48)}` : '节点完成',
        title: 'Autoloop 节点已完成',
        subtitle: `${consoleName} · ${project} · ${nodeId ? `节点 ${cleanOneLine(nodeId, 48)}` : '节点完成'}`,
        longBody: cleanMultiLine(parts.filter(Boolean).join('\n\n'), 1600),
        route: { page: 'node-delivery', view: 'overview', runId, nodeId },
        targetUrl: `${origin}/#overview`,
      });
    }
  }

  let pendingPermCount = 0;
  let pendingPermTarget = null;
  let pendingDesignSessionId = null;

  // 4. 会话新回复（session-reply） & 5. 待我允许（permission-request）
  for (const session of sessionList) {
    if (!session || typeof session !== 'object') continue;
    const sessionId = String(session.id ?? '').trim();
    if (!sessionId) continue;
    const sessionType = SESSION_TYPE_LABELS[session.kind] ? session.kind : 'scheduling';
    if (!pendingDesignSessionId && session.kind === 'design' && session.designConfirm && typeof session.designConfirm === 'object') {
      const ds = String(session.designConfirm.status ?? '').trim().toLowerCase();
      if (ds !== 'confirmed' && ds !== 'approved' && ds !== 'dismissed') pendingDesignSessionId = sessionId;
    }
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
        consoleId: consoleInfo?.id || null,
        projectLabel: project,
        targetLabel: typeLabel,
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
      if (!pendingPermTarget) pendingPermTarget = { sessionId, sessionType, permissionId };
      const toolKind = cleanOneLine(first.toolKind ?? '操作', 60) || '操作';
      const summary = cleanOneLine(first.title ?? `${toolKind} 待允许`, 160) || `${toolKind} 待允许`;
      const reason = cleanMultiLine(first.reason ?? '', 1000);
      const opLine = `操作类型：${toolKind}${summary !== `${toolKind} 待允许` ? `（${summary}）` : ''}`;
      const reasonLine = reason ? `触发原因：${reason}` : '触发原因：请打开会话核对后选择允许或拒绝。';
      pushDescriptor({
        kind: 'permission-request',
        key: `permission-request:${sessionId}:${permissionId}`,
        consoleId: consoleInfo?.id || null,
        projectLabel: project,
        targetLabel: typeLabel,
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
    unreadCount: openCards.length + pendingDesignConfirms + pendingPermCount,
    pendingCards: openCards,
    pendingDesignConfirms,
    pendingPermCount,
    pendingDesignSessionId,
    pendingPermTarget,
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
  isOverlayOpen = null,
  onWillDownload = null,
  getNotificationPermission = null,
  onRouteNotice = null,
  canAccess = () => true,
  routeTimeoutMs = 8000,
} = {}) {
  const resolveWindow = () => (typeof getMainWindow === 'function' ? getMainWindow() : mainWindow);
  const tabs = new Map(); // consoleId -> tab state
  const consoleHealth = new Map(); // consoleId -> { status, lastError, unreadCount }
  const wiredPartitions = new Set();
  let activeConsoleId = null;
  let manageVisible = false;
  let lastRouteNotice = null;

  function emitRouteNotice(code, message, consoleId = null) {
    lastRouteNotice = {
      at: new Date().toISOString(),
      code,
      message,
      consoleId: consoleId || null,
    };
    onRouteNotice?.({ ...lastRouteNotice });
    onChange();
  }

  function clearRouteNotice() {
    if (!lastRouteNotice) return;
    lastRouteNotice = null;
    onRouteNotice?.(null);
  }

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
    const overlayOpen = typeof isOverlayOpen === 'function' && Boolean(isOverlayOpen());
    const showViews = bindingStore.hasAnyBinding() && !manageVisible && !overlayOpen && Boolean(activeConsoleId);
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
    if (typeof onWillDownload === 'function') {
      sess.on?.('will-download', (_event, item, webContents) => {
        const latest = bindingStore.getConsole(consoleInfo.id);
        onWillDownload({
          item,
          webContents,
          consoleId: consoleInfo.id,
          consoleName: latest?.name || consoleInfo.name || '本机控制台',
        });
      });
    }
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
      pendingRouteJob: null,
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
      if (tab.pendingRouteJob) {
        const failedJob = tab.pendingRouteJob;
        tab.pendingRouteJob = null;
        tab.pendingRoute = null;
        clearTimeout(failedJob.timer);
        emitRouteNotice('CONSOLE_OFFLINE', '来源控制台暂时无法连接，未读通知已保留；恢复连接后可再次点按直达。', consoleId);
        failedJob.resolve({ ok: false, code: 'CONSOLE_OFFLINE', offline: true, retainUnread: true });
      }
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
        if (tab.pendingRouteJob) {
          const job = tab.pendingRouteJob;
          tab.pendingRouteJob = null;
          tab.pendingRoute = null;
          clearTimeout(job.timer);
          void executeRouteOutcome(tab, job.routePayload).then(job.resolve);
        } else if (tab.pendingRoute) {
          const nextRoute = tab.pendingRoute;
          tab.pendingRoute = null;
          void executeRouteOutcome(tab, nextRoute);
        }
        syncVisibilityAndBounds();
        onChange();
      }
    });

    if (typeof options?.onAttachPendingRoute === 'function') {
      options.onAttachPendingRoute(tab);
    }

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
    if (tab.pendingRouteJob) {
      const cancelledJob = tab.pendingRouteJob;
      tab.pendingRouteJob = null;
      tab.pendingRoute = null;
      clearTimeout(cancelledJob.timer);
      cancelledJob.resolve({ ok: false, code: 'CONSOLE_OFFLINE', offline: true, retainUnread: true });
    }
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
      if (tab.pendingRouteJob) {
        const cancelledJob = tab.pendingRouteJob;
        tab.pendingRouteJob = null;
        tab.pendingRoute = null;
        clearTimeout(cancelledJob.timer);
        cancelledJob.resolve({ ok: false, code: 'CONSOLE_UNBOUND', retainUnread: false });
      }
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
    if (result.ok && !await reloadFailedTab(consoleId)) {
      return { ok: false, offline: true, error: tabs.get(consoleId)?.lastError || '重新加载控制台页面失败' };
    }
    return result;
  }

  async function reloadFailedTab(consoleId) {
    const tab = tabs.get(consoleId);
    return !tab || !needsReloadAfterReconnect(tab) || loadTabUrl(tab);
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

  function interpretPageRouteOutcome(raw) {
    if (raw === true) return { ok: true, code: 'LOCATED', found: true, located: true };
    if (!raw || raw === false) return { ok: false, code: 'CONSOLE_OFFLINE', offline: true, retainUnread: true };
    if (typeof raw === 'object') {
      if (raw.superseded) return { ok: false, code: 'ROUTE_SUPERSEDED', superseded: true, retainUnread: true };
      if (raw.offline) return { ok: false, code: 'CONSOLE_OFFLINE', offline: true, retainUnread: true };
      if (raw.found === true || raw.located === true) {
        return {
          ok: true,
          code: 'LOCATED',
          found: true,
          located: true,
          ...(typeof raw.view === 'string' ? { view: raw.view } : {}),
        };
      }
      if (raw.found === false || raw.located === false) {
        const reason = cleanOneLine(raw.reason || '该通知对应的目标已归档或已处理，已返回总览。', 160);
        return { ok: false, code: 'TARGET_NOT_FOUND', found: false, located: false, clearDeadUnread: true, reason };
      }
      return { ok: true, code: 'LOCATED', found: true, located: true };
    }
    return { ok: false, code: 'CONSOLE_OFFLINE', offline: true, retainUnread: true };
  }

  async function executeRouteInView(view, payload) {
    if (!view?.webContents || view.webContents.isDestroyed?.()) {
      return { ok: false, code: 'CONSOLE_OFFLINE', offline: true, retainUnread: true };
    }
    if (typeof view.webContents.executeJavaScript !== 'function') {
      return { ok: true, code: 'LOCATED', found: true, located: true };
    }
    const script = buildNotificationRouteScript(payload);
    let timer = null;
    try {
      const execPromise = Promise.resolve(view.webContents.executeJavaScript(script, true));
      const timeoutMs = Math.max(200, Number(routeTimeoutMs) || 8000);
      const raw = await Promise.race([
        execPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('ROUTE_TIMEOUT')), timeoutMs);
          timer?.unref?.();
        }),
      ]);
      return interpretPageRouteOutcome(raw);
    } catch {
      return { ok: false, code: 'CONSOLE_OFFLINE', offline: true, retainUnread: true };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function executeRouteOutcome(tab, routePayload) {
    let outcome = await executeRouteInView(tab.view, routePayload);
    if (outcome.clearDeadUnread && typeof bindingStore.verifyConsoleSession === 'function') {
      const probe = await bindingStore.verifyConsoleSession(tab.consoleId, { probe: true });
      if (!probe.ok) {
        if (probe.revoked) {
          if (typeof onRevoked === 'function') await onRevoked(tab.consoleId);
          emitRouteNotice('CONSOLE_UNBOUND', '该通知来源的控制台未绑定或授权已失效，无法打开对应页面。', tab.consoleId);
          return { ok: false, code: 'CONSOLE_UNBOUND', retainUnread: false };
        }
        markOffline(tab.consoleId, probe.error || '无法连接控制台，正在自动重连');
        outcome = { ok: false, code: 'CONSOLE_OFFLINE', offline: true, retainUnread: true };
      }
    }
    if (outcome.offline) {
      emitRouteNotice('CONSOLE_OFFLINE', '来源控制台暂时无法连接，未读通知已保留；恢复连接后可再次点按直达。', tab.consoleId);
    } else if (outcome.clearDeadUnread) {
      emitRouteNotice('TARGET_NOT_FOUND', outcome.reason, tab.consoleId);
    }
    return outcome;
  }

  function enqueuePendingRoute(tab, routePayload) {
    if (tab.pendingRouteJob) {
      const prev = tab.pendingRouteJob;
      tab.pendingRouteJob = null;
      clearTimeout(prev.timer);
      prev.resolve({ ok: false, code: 'ROUTE_SUPERSEDED', superseded: true, retainUnread: true });
    }
    tab.pendingRoute = routePayload;
    const timeoutMs = Math.max(200, Number(routeTimeoutMs) || 8000);
    return new Promise(resolve => {
      const job = {
        routePayload,
        resolve,
        timer: null,
      };
      job.timer = setTimeout(() => {
        if (tab.pendingRouteJob !== job) return;
        tab.pendingRouteJob = null;
        tab.pendingRoute = null;
        emitRouteNotice('CONSOLE_OFFLINE', '来源控制台加载超时，未读通知已保留；恢复连接后可再次点按直达。', tab.consoleId);
        resolve({ ok: false, code: 'CONSOLE_OFFLINE', offline: true, timeout: true, retainUnread: true });
      }, timeoutMs);
      job.timer?.unref?.();
      tab.pendingRouteJob = job;
    });
  }

  async function dispatchNotificationRoute(consoleId, payload = {}) {
    const targetConsoleId = String(consoleId ?? '').trim();
    const payloadConsoleId = String(payload?.consoleId ?? '').trim();
    if (payloadConsoleId && payloadConsoleId !== targetConsoleId) {
      emitRouteNotice('CONSOLE_MISMATCH', '来源控制台标识不匹配，已取消跳转。', targetConsoleId || payloadConsoleId);
      return { ok: false, code: 'CONSOLE_MISMATCH', retainUnread: true };
    }
    if (!canAccess()) {
      emitRouteNotice('APP_LOCKED', '请先解锁 NoMoTo 后查看通知对应页面。', targetConsoleId || null);
      return { ok: false, code: 'APP_LOCKED', retainUnread: true };
    }
    if (!targetConsoleId || !bindingStore.isBound(targetConsoleId)) {
      emitRouteNotice('CONSOLE_UNBOUND', '该通知来源的控制台未绑定或授权已失效，无法打开对应页面。', targetConsoleId || null);
      return { ok: false, code: 'CONSOLE_UNBOUND', retainUnread: true };
    }
    const consoleInfo = bindingStore.getConsole(targetConsoleId);
    const normalized = normalizeDesktopNotificationRoute(payload, { consoleOrigin: consoleInfo?.origin || '' });
    if (!normalized.ok) {
      emitRouteNotice(normalized.code, normalized.message, targetConsoleId);
      return { ok: false, code: normalized.code, retainUnread: false };
    }
    clearRouteNotice();
    const routePayload = {
      consoleId: targetConsoleId,
      consoleOrigin: consoleInfo?.origin || '',
      route: normalized.route,
      targetUrl: normalized.targetUrl,
      ...(payload?.notificationKey ? { notificationKey: String(payload.notificationKey) } : {}),
      ...(Number.isFinite(payload?.upToSeq) ? { upToSeq: Number(payload.upToSeq) } : {}),
    };
    const wasOpen = tabs.has(targetConsoleId);
    if (!wasOpen) {
      let coldPromise = null;
      const tab = openTab(targetConsoleId, {
        pendingRoute: routePayload,
        onAttachPendingRoute: createdTab => {
          if (supportsLoadLifecycle(createdTab.view)) {
            coldPromise = enqueuePendingRoute(createdTab, routePayload);
          }
        },
      });
      tab.view.webContents?.focus?.();
      if (coldPromise) return coldPromise;
      tab.pendingRoute = null;
      return executeRouteOutcome(tab, routePayload);
    }

    const tab = openTab(targetConsoleId);
    tab.view.webContents?.focus?.();
    if (tab.loading || tab.view.webContents?.isLoading?.() || tab.view.webContents?.isLoadingMainFrame?.()) {
      return enqueuePendingRoute(tab, routePayload);
    }
    if (tab.loadFailed || needsReloadAfterReconnect(tab)) {
      const pending = supportsLoadLifecycle(tab.view) ? enqueuePendingRoute(tab, routePayload) : null;
      const loaded = await loadTabUrl(tab);
      if (!loaded) {
        if (pending && tab.pendingRouteJob) {
          const failedJob = tab.pendingRouteJob;
          tab.pendingRouteJob = null;
          tab.pendingRoute = null;
          clearTimeout(failedJob.timer);
          emitRouteNotice('CONSOLE_OFFLINE', '来源控制台暂时无法连接，请检查网络后重试。', targetConsoleId);
          failedJob.resolve({ ok: false, code: 'CONSOLE_OFFLINE', offline: true, retainUnread: true });
          return pending;
        }
        if (pending) return pending;
        emitRouteNotice('CONSOLE_OFFLINE', '来源控制台暂时无法连接，请检查网络后重试。', targetConsoleId);
        return { ok: false, code: 'CONSOLE_OFFLINE', offline: true, retainUnread: true };
      }
      if (pending) {
        if (tab.pendingRouteJob) {
          const job = tab.pendingRouteJob;
          tab.pendingRouteJob = null;
          tab.pendingRoute = null;
          clearTimeout(job.timer);
          job.resolve(await executeRouteOutcome(tab, routePayload));
        }
        return pending;
      }
      return executeRouteOutcome(tab, routePayload);
    }
    if (ensureHealth(targetConsoleId).status === 'offline') {
      emitRouteNotice('CONSOLE_OFFLINE', '来源控制台暂时无法连接，未读通知已保留；恢复连接后可再次点按直达。', targetConsoleId);
      return { ok: false, code: 'CONSOLE_OFFLINE', offline: true, retainUnread: true };
    }
    if (supportsLoadLifecycle(tab.view) && !tab.hasLoaded) {
      return enqueuePendingRoute(tab, routePayload);
    }
    return executeRouteOutcome(tab, routePayload);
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
    reloadFailedTab,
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
    getLastRouteNotice: () => (lastRouteNotice ? { ...lastRouteNotice } : null),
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
  probePath = null,
  logDir = null,
  maxDeliveryLog = MAX_DELIVERY_LOG_ENTRIES,
  onStateChange = () => {},
  onUnbind = null,
  onRevealWindow = null,
  onRouteNotice = null,
} = {}) {
  const resolveWindow = () => (typeof getMainWindow === 'function' ? getMainWindow() : mainWindow);
  const perConsole = new Map(); // consoleId -> { seeded, notified: Set }
  const inFlight = new Set(); // consoleId 并发防重入
  // 强持有活跃 Notification 实例，防止 macOS 下 V8 GC 回收导致点击通知中心历史条目时 click 回调丢失。
  const activeNotifications = new Map(); // logEntry.id -> { notif, consoleId, key }
  const unreadClicksInFlight = new Set(); // mergeKey 菜单点击防并发重入
  const probes = new Map();
  const notificationResponses = new Map();
  const deliveryLog = createDeliveryLog({
    filePath: logDir ? path.join(logDir, 'notification-delivery-log.json') : null,
    maxEntries: maxDeliveryLog,
  });
  const unreadStore = createUnreadStore({
    filePath: logDir ? path.join(logDir, 'unread-notifications.json') : null,
    maxEntries: maxDeliveryLog,
  });

  function retainNotification(entryId, record) {
    activeNotifications.set(entryId, record);
    while (activeNotifications.size > MAX_ACTIVE_NOTIFICATIONS) {
      const oldest = activeNotifications.keys().next().value;
      if (oldest === undefined) break;
      activeNotifications.delete(oldest);
    }
  }

  function releaseNotificationsForConsole(consoleId) {
    for (const [entryId, record] of activeNotifications.entries()) {
      if (record.consoleId === consoleId) activeNotifications.delete(entryId);
    }
  }

  function revealWindowForClick({ closeOverlays = false } = {}) {
    if (typeof onRevealWindow === 'function') {
      onRevealWindow({ closeOverlays });
      return;
    }
    electron.app?.show?.();
    const win = resolveWindow();
    if (win && !win.isDestroyed?.()) {
      if (win.isMinimized?.()) win.restore?.();
      win.show?.();
      win.moveTop?.();
      win.focus?.();
    }
    electron.app?.focus?.({ steal: true });
    tabManager?.syncVisibilityAndBounds?.();
  }

  function reportBlockedClick(code, message, consoleId = null) {
    const notice = { at: new Date().toISOString(), code, message, consoleId: consoleId || null };
    if (typeof onRouteNotice === 'function') {
      onRouteNotice(notice);
      return;
    }
    const win = resolveWindow();
    Promise.resolve(electron.dialog?.showMessageBox?.(
      win && !win.isDestroyed?.() ? win : undefined,
      { type: 'info', title: 'NoMoTo', message, buttons: ['知道了'] },
    )).catch(() => {});
  }
  let isQuitting = false;
  let timer = null;
  let healthTimer = null;
  let permissionState = electron.Notification?.isSupported?.() === false ? 'denied' : 'unknown';
  let permissionDetail = {
    permission: permissionState,
    authorizationStatus: permissionState === 'denied' ? 'notSupported' : 'notChecked',
    alertSetting: 'unknown',
    soundSetting: 'unknown',
    alertStyle: 'unknown',
    source: 'initial',
  };

  function updatePermissionState(next, detail = null) {
    const prevAlertStyle = permissionDetail.alertStyle;
    const normalized = normalizeNotificationPermission(next);
    const nextAuthStatus = (detail && typeof detail === 'object' && detail.authorizationStatus)
      ? detail.authorizationStatus
      : (typeof next === 'string' && next.trim() ? next.trim() : normalized);
    if (detail && typeof detail === 'object') {
      const nextAlertStyle = 'alertStyle' in detail ? normalizeNotificationAlertStyle(detail.alertStyle) : 'unknown';
      permissionDetail = { ...permissionDetail, ...detail, permission: normalized, authorizationStatus: nextAuthStatus, alertStyle: nextAlertStyle };
    } else {
      permissionDetail = { ...permissionDetail, permission: normalized, authorizationStatus: nextAuthStatus };
    }
    if (permissionState !== normalized || prevAlertStyle !== permissionDetail.alertStyle) {
      permissionState = normalized;
      onStateChange();
    }
    return permissionState;
  }

  function applyProbeResult(raw, { recheckAfterSettings = false } = {}) {
    if (raw && typeof raw === 'object' && 'permission' in raw) {
      if (raw.source === 'native-probe') {
        const fromAuthStatus = raw.authorizationStatus ? normalizeNotificationPermission(raw.authorizationStatus) : 'unknown';
        const resolved = fromAuthStatus !== 'unknown' ? fromAuthStatus : raw.permission;
        return updatePermissionState(resolved, raw);
      }
      // 探针不可用时绝不盲目把 denied/unknown 改成 granted
      if (permissionState === 'denied' && !recheckAfterSettings) return permissionState;
      return updatePermissionState('unknown', raw);
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      const lower = trimmed.toLowerCase();
      if (
        lower === 'granted' || lower === 'authorized' || lower === 'provisional' || lower === 'ephemeral'
        || lower === 'denied' || lower === 'notdetermined' || lower === 'not_determined' || lower === 'not-determined'
        || lower === 'unknown'
      ) {
        return updatePermissionState(trimmed, { source: 'injected-probe', authorizationStatus: trimmed });
      }
    }
    return permissionState;
  }

  function refreshNotificationPermission({ recheckAfterSettings = false } = {}) {
    if (typeof electron.Notification?.isSupported === 'function' && !electron.Notification.isSupported()) {
      return updatePermissionState('denied', { authorizationStatus: 'notSupported', source: 'electron' });
    }
    if (typeof checkNotificationPermission === 'function') {
      try {
        const probed = checkNotificationPermission();
        if (probed && typeof probed.then === 'function') {
          return probed.then(
            val => applyProbeResult(val, { recheckAfterSettings }),
            () => (recheckAfterSettings ? updatePermissionState('unknown', { source: 'probe-error' }) : permissionState),
          );
        }
        return applyProbeResult(probed, { recheckAfterSettings });
      } catch {
        return recheckAfterSettings ? updatePermissionState('unknown', { source: 'probe-error' }) : permissionState;
      }
    }
    return probeMacNotificationPermission({
      probePath,
      desktopRoot: DESKTOP_ROOT,
    }).then(
      probed => applyProbeResult(probed, { recheckAfterSettings }),
      () => (recheckAfterSettings ? updatePermissionState('unknown', { source: 'probe-error' }) : permissionState),
    );
  }

  async function fetchConsoleJson(origin, token, pathname, snapshots) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    timeout.unref?.();
    try {
      const previous = snapshots.get(pathname);
      const response = await fetchImpl(new URL(pathname, origin).toString(), {
        method: 'GET',
        headers: {
          accept: 'application/json',
          'x-console-request': '1',
          'x-device-token': token,
          ...(previous ? { 'if-none-match': previous.etag } : {}),
        },
        signal: controller.signal,
      });
      if (response.status === 401) return { ok: false, revoked: true, status: 401 };
      if (response.headers.get('x-nomoto-state-stale') === '1') {
        await response.body?.cancel();
        return { ok: false, status: response.status };
      }
      if (response.status === 304 && previous) return { ok: true, status: 304, data: previous.data };
      if (!response.ok) return { ok: false, offline: true, status: response.status };
      const data = await response.json();
      const etag = response.headers.get('etag');
      if (etag) snapshots.set(pathname, { etag, data });
      else snapshots.delete(pathname);
      return { ok: true, status: response.status, data };
    } catch {
      return { ok: false, offline: true, status: null };
    } finally {
      clearTimeout(timeout);
    }
  }

  function showNativeNotification(consoleInfo, descriptor, { allowWhenDenied = false, onClick = null } = {}) {
    if (isQuitting) return false;
    if (consoleInfo && !bindingStore.isBound(consoleInfo.id)) return false;
    const sound = descriptor.sound || DEFAULT_NOTIFICATION_SOUND;
    if (typeof electron.Notification?.isSupported === 'function' && !electron.Notification.isSupported()) {
      updatePermissionState('denied', { authorizationStatus: 'notSupported', source: 'electron' });
      deliveryLog.record({
        kind: descriptor.kind,
        key: descriptor.key,
        consoleId: consoleInfo?.id || null,
        consoleName: consoleInfo?.name || '',
        permission: 'denied',
        sound,
        status: 'unsupported',
        reason: 'notification-unsupported',
      });
      return false;
    }
    // notDetermined 仅引导首次开启，不提前拦截普通通知以免阻断系统首次通知注册
    if (!allowWhenDenied && permissionState === 'denied' && permissionDetail.authorizationStatus !== 'notDetermined') {
      deliveryLog.record({
        kind: descriptor.kind,
        key: descriptor.key,
        consoleId: consoleInfo?.id || null,
        consoleName: consoleInfo?.name || '',
        permission: 'denied',
        sound,
        status: 'suppressed',
        reason: 'permission-denied',
      });
      return false;
    }

    const notif = new electron.Notification({
      title: descriptor.title,
      subtitle: descriptor.subtitle,
      body: descriptor.longBody,
      silent: false,
      sound,
    });
    const logEntry = deliveryLog.record({
      kind: descriptor.kind,
      key: descriptor.key,
      consoleId: consoleInfo?.id || null,
      consoleName: consoleInfo?.name || '',
      permission: permissionState,
      sound,
      status: 'triggered',
    });
    retainNotification(logEntry.id, { notif, consoleId: consoleInfo?.id || null, key: descriptor.key });
    notif.on?.('failed', (_ev, errMsg) => {
      activeNotifications.delete(logEntry.id);
      const tracker = consoleInfo && perConsole.get(consoleInfo.id);
      if (tracker && descriptor.kind === 'todo-summary') tracker.pendingStartup = true;
      else tracker?.notified.delete(descriptor.key);
      deliveryLog.update(logEntry.id, {
        status: 'failed',
        deliveredAt: new Date().toISOString(),
        permission: permissionState,
        error: errMsg ? String(errMsg) : 'notification-failed',
      });
      void refreshNotificationPermission({ recheckAfterSettings: true });
    });
    notif.on?.('show', () => {
      // macOS 静音/未授权时 Electron 仍可能触发 show 回调；仅记录投递事件，不覆盖权威权限探针结论。
      deliveryLog.update(logEntry.id, {
        status: 'shown',
        deliveredAt: new Date().toISOString(),
        permission: permissionState,
      });
    });
    if (typeof onClick === 'function') {
      notif.on?.('click', () => {
        if (isQuitting) return;
        revealWindowForClick({ closeOverlays: false });
        onClick();
      });
    } else if (consoleInfo && descriptor.route) {
      const targetConsoleId = String(consoleInfo.id || '').trim();
      const targetOrigin = String(consoleInfo.origin || '').trim();
      let clickDispatched = false;
      let clickInFlight = false;
      notif.on?.('click', () => {
        if (isQuitting) return;
        if (!targetConsoleId || !bindingStore.isBound(targetConsoleId)) {
          revealWindowForClick({ closeOverlays: false });
          deliveryLog.update(logEntry.id, { status: 'click-blocked', reason: 'CONSOLE_UNBOUND' });
          reportBlockedClick('CONSOLE_UNBOUND', '该通知来源的控制台未绑定或授权已失效，无法打开对应页面。', targetConsoleId || null);
          return;
        }
        revealWindowForClick({ closeOverlays: tabManager.getUiMode?.() !== 'locked' });
        if (clickDispatched || clickInFlight) {
          if (tabManager.getTab?.(targetConsoleId)) {
            try { tabManager.switchTab?.(targetConsoleId); } catch { /* ignore */ }
          }
          return;
        }
        const normalized = normalizeDesktopNotificationRoute(
          { route: descriptor.route, targetUrl: descriptor.targetUrl, consoleOrigin: targetOrigin },
          { consoleOrigin: targetOrigin },
        );
        if (!normalized.ok) {
          deliveryLog.update(logEntry.id, { status: 'click-blocked', reason: normalized.code });
          reportBlockedClick(normalized.code, normalized.message, targetConsoleId);
          return;
        }
        const targetMergeKey = mergeKeyForNotificationRoute(targetConsoleId, normalized.route);
        const clickedUpToSeq = targetMergeKey
          ? (unreadStore.get(targetMergeKey)?.seq ?? unreadStore.currentSeq())
          : unreadStore.currentSeq();
        clickInFlight = true;
        const dispatchPromise = routeAndResolveUnread({
          consoleId: targetConsoleId,
          consoleOrigin: targetOrigin,
          mergeKey: targetMergeKey,
          upToSeq: clickedUpToSeq,
          notificationKey: descriptor.key,
          route: normalized.route,
          targetUrl: normalized.targetUrl,
          revealBeforeDispatch: false,
        });
        dispatchPromise.then(outcome => {
          clickInFlight = false;
          if (outcome.ok) {
            clickDispatched = true;
            deliveryLog.update(logEntry.id, { status: 'clicked' });
          } else {
            deliveryLog.update(logEntry.id, { status: 'click-blocked', ...(outcome.code ? { reason: outcome.code } : {}) });
          }
        }, () => {
          clickInFlight = false;
          deliveryLog.update(logEntry.id, { status: 'click-failed' });
        });
      });
    }
    notif.show?.();
    return true;
  }

  function sendTestNotification() {
    const descriptor = buildTestNotificationDescriptor({ permission: permissionState });
    const ok = showNativeNotification(null, descriptor, { allowWhenDenied: true });
    return {
      ok,
      permission: permissionState,
      sound: descriptor.sound,
      key: descriptor.key,
    };
  }

  function notifyDownloadCompleted(downloadRecord, { onClick = null } = {}) {
    if (!downloadRecord) return false;
    if (downloadRecord.consoleId && !bindingStore.isBound(downloadRecord.consoleId)) return false;
    const consoleInfo = downloadRecord.consoleId ? bindingStore.getConsole(downloadRecord.consoleId) : null;
    const descriptor = buildDownloadCompletedNotification(downloadRecord);
    return showNativeNotification(consoleInfo, descriptor, { onClick });
  }

  async function routeAndResolveUnread({
    consoleId,
    consoleOrigin = '',
    mergeKey = '',
    upToSeq = null,
    notificationKey = '',
    route,
    targetUrl = '',
    revealBeforeDispatch = true,
  } = {}) {
    const targetConsoleId = String(consoleId || '').trim();
    if (!targetConsoleId || !bindingStore.isBound(targetConsoleId)) {
      if (revealBeforeDispatch) revealWindowForClick({ closeOverlays: false });
      reportBlockedClick('CONSOLE_UNBOUND', '该通知来源的控制台未绑定或授权已失效，无法打开对应页面。', targetConsoleId || null);
      return { ok: false, code: 'CONSOLE_UNBOUND', retainUnread: true };
    }
    const consoleInfo = bindingStore.getConsole(targetConsoleId);
    const origin = String(consoleOrigin || consoleInfo?.origin || '').trim();
    const effectiveMergeKey = mergeKey || mergeKeyForNotificationRoute(targetConsoleId, route);
    const clickedUpToSeq = Number.isFinite(upToSeq)
      ? Number(upToSeq)
      : (effectiveMergeKey ? (unreadStore.get(effectiveMergeKey)?.seq ?? unreadStore.currentSeq()) : unreadStore.currentSeq());

    if (revealBeforeDispatch) {
      const uiMode = tabManager.getUiMode?.();
      revealWindowForClick({ closeOverlays: uiMode !== 'locked' });
    }

    const raw = await Promise.resolve(tabManager.dispatchNotificationRoute(targetConsoleId, {
      consoleId: targetConsoleId,
      consoleOrigin: origin,
      ...(notificationKey ? { notificationKey } : {}),
      ...(clickedUpToSeq !== null ? { upToSeq: clickedUpToSeq } : {}),
      route,
      targetUrl,
    }));
    const outcome = typeof raw === 'boolean'
      ? (raw ? { ok: true, found: true, located: true } : { ok: false, retainUnread: true })
      : (raw || { ok: false, retainUnread: true });

    if ((outcome.found === true || outcome.located === true || outcome.ok === true) && effectiveMergeKey) {
      unreadStore.clearUpTo(effectiveMergeKey, { upToSeq: clickedUpToSeq });
      onStateChange();
    } else if ((outcome.clearDeadUnread || (outcome.found === false && !outcome.offline)) && effectiveMergeKey) {
      unreadStore.remove(effectiveMergeKey);
      onStateChange();
    }
    return outcome;
  }

  async function openUnreadNotification(mergeKey, { upToSeq = null } = {}) {
    if (isQuitting) return { ok: false, code: 'QUITTING', retainUnread: true };
    const item = unreadStore.get(mergeKey);
    if (!item) return { ok: false, code: 'NOT_FOUND', retainUnread: false };
    if (unreadClicksInFlight.has(item.mergeKey)) {
      return { ok: false, code: 'IN_FLIGHT', retainUnread: true };
    }
    const clickedUpToSeq = Number.isFinite(upToSeq) ? Number(upToSeq) : item.seq;
    unreadClicksInFlight.add(item.mergeKey);
    try {
      const consoleInfo = bindingStore.getConsole(item.consoleId);
      const origin = stripTrailingSlashes(String(consoleInfo?.origin || ''));
      const targetUrl = origin ? `${origin}/#${item.route.view || 'overview'}` : `#${item.route.view || 'overview'}`;
      return await routeAndResolveUnread({
        consoleId: item.consoleId,
        consoleOrigin: origin,
        mergeKey: item.mergeKey,
        upToSeq: clickedUpToSeq,
        route: item.route,
        targetUrl,
        revealBeforeDispatch: true,
      });
    } finally {
      unreadClicksInFlight.delete(item.mergeKey);
    }
  }

  function markAllUnreadRead() {
    const cleared = unreadStore.clearAll();
    onStateChange();
    return cleared;
  }

  async function unbindAndCleanup(consoleId) {
    const result = await bindingStore.unbindConsole(consoleId);
    if (!result.removed || bindingStore.getConsole(consoleId)) return result;
    perConsole.delete(consoleId);
    releaseNotificationsForConsole(consoleId);
    unreadStore.clearConsole(consoleId);
    probes.delete(consoleId);
    notificationResponses.delete(consoleId);
    onUnbind?.(consoleId);
    await tabManager.destroyTabAndClearPartition(consoleId, result.partition);
    onStateChange();
    return result;
  }

  async function pollHealth(consoleId) {
    if (isQuitting || !bindingStore.isBound(consoleId)) return;
    const token = bindingStore.getDeviceToken(consoleId);
    if (!token) return;
    let probe = probes.get(consoleId);
    if (probe?.token !== token) {
      probe = { token, pending: false, failures: 0 };
      probes.set(consoleId, probe);
    }
    if (probe.pending) return;
    probe.pending = true;
    try {
      const previousName = bindingStore.getConsole(consoleId)?.name;
      const result = await bindingStore.verifyConsoleSession(consoleId, { probe: true });
      if (isQuitting || bindingStore.getDeviceToken(consoleId) !== token) return;
      if (result.revoked) {
        await unbindAndCleanup(consoleId);
      } else if (result.ok) {
        probe.failures = 0;
        const recovered = tabManager.getConsoleHealth(consoleId).status === 'offline';
        tabManager.markOnline(consoleId);
        if (result.consoleName !== previousName) onStateChange();
        if (recovered) await Promise.all([tabManager.reloadFailedTab(consoleId), pollConsole(consoleId)]);
      } else if (++probe.failures >= 3 && tabManager.getConsoleHealth(consoleId).status !== 'offline') {
        tabManager.markOffline(consoleId, '无法连接控制台，正在自动重连');
      }
    } finally {
      probe.pending = false;
    }
  }

  async function pollConsole(consoleId) {
    if (isQuitting || !bindingStore.isBound(consoleId) || inFlight.has(consoleId)) return;
    let consoleInfo = bindingStore.getConsole(consoleId);
    const token = bindingStore.getDeviceToken(consoleId);
    if (!consoleInfo || !token) return;

    inFlight.add(consoleId);
    try {
      let snapshots = notificationResponses.get(consoleId);
      if (snapshots?.token !== token) {
        snapshots = { token, responses: new Map() };
        notificationResponses.set(consoleId, snapshots);
      }
      const [stateRes, sessionsRes, dagRunsRes, sourceAuditsRes] = await Promise.all([
        fetchConsoleJson(consoleInfo.origin, token, '/api/mobile/api/state', snapshots.responses),
        fetchConsoleJson(consoleInfo.origin, token, '/api/mobile/api/sessions', snapshots.responses),
        fetchConsoleJson(consoleInfo.origin, token, '/api/mobile/api/dag-runs', snapshots.responses),
        fetchConsoleJson(consoleInfo.origin, token, '/api/mobile/api/source-audits', snapshots.responses),
      ]);

      // 异步拉取期间若已解绑或已触发彻底退出，立刻中止，严禁补发滞留通知。
      if (isQuitting || !bindingStore.isBound(consoleId) || bindingStore.getDeviceToken(consoleId) !== token) return;

      if (stateRes.revoked || sessionsRes.revoked || dagRunsRes.revoked || sourceAuditsRes.revoked) {
        await unbindAndCleanup(consoleId);
        return;
      }
      if (!stateRes.ok && !sessionsRes.ok) {
        return;
      }

      consoleInfo = bindingStore.getConsole(consoleId);
      const { descriptors, unreadCount, pendingCards, pendingDesignConfirms, pendingPermCount, pendingDesignSessionId, pendingPermTarget } = buildDesktopNotificationsFromPoll({
        consoleInfo,
        state: stateRes.ok ? stateRes.data : {},
        sessions: sessionsRes.ok ? sessionsRes.data : [],
        dagRuns: dagRunsRes.ok ? dagRunsRes.data : null,
        sourceAudits: sourceAuditsRes.ok ? sourceAuditsRes.data : null,
      });
      // 仅在全部待办与通知数据源完整成功（旧控制台 source-audits / dag-runs 404 除外）时更新角标与完成首轮种子；
      // 部分超时/5xx 保留上次角标不归零，且首轮未完整成功前不提前置 seeded 以免恢复后刷屏。
      const auditsComplete = sourceAuditsRes.ok || sourceAuditsRes.status === 404;
      const dagRunsComplete = dagRunsRes.ok || dagRunsRes.status === 404;
      const pollComplete = stateRes.ok && sessionsRes.ok && auditsComplete && dagRunsComplete;
      if (pollComplete) {
        tabManager.setUnreadCount(consoleId, unreadCount);
      }

      let tracker = perConsole.get(consoleId);
      if (!tracker) {
        tracker = { seeded: false, unreadSeeded: false, notified: new Set(), unreadRecorded: new Set() };
        perConsole.set(consoleId, tracker);
      }
      if (pollComplete) {
        const openTodoDescriptors = descriptors.filter(d => d.kind === 'todo');
        const openTodoMergeKeys = new Set(
          openTodoDescriptors
            .map(d => mergeKeyForNotificationRoute(consoleId, d.route))
            .filter(Boolean),
        );
        unreadStore.reconcileOpenTodos(consoleId, openTodoMergeKeys);
        if (!tracker.unreadSeeded) {
          for (const d of openTodoDescriptors) {
            unreadStore.record({
              consoleId,
              consoleName: consoleInfo?.name || '本机控制台',
              kind: 'todo',
              projectLabel: d.projectLabel,
              targetLabel: d.targetLabel,
              route: d.route,
            }, { seedOnly: true });
          }
          for (const d of descriptors) tracker.unreadRecorded.add(d.key);
          tracker.unreadSeeded = true;
        }
      }
      if (tracker.unreadSeeded) {
        for (const descriptor of descriptors) {
          if (isQuitting || !bindingStore.isBound(consoleId)) break;
          if (!tracker.unreadRecorded.has(descriptor.key)) {
            tracker.unreadRecorded.add(descriptor.key);
            unreadStore.record({
              consoleId,
              consoleName: consoleInfo?.name || '本机控制台',
              kind: descriptor.kind,
              projectLabel: descriptor.projectLabel,
              targetLabel: descriptor.targetLabel,
              route: descriptor.route,
            });
          }
        }
      }
      if (!tracker.seeded) {
        if (!pollComplete) {
          onStateChange();
          return;
        }
        const startupSummary = buildStartupPendingSummaryDescriptor({
          consoleInfo,
          pendingCards,
          pendingDesignConfirms,
          pendingPermCount,
          pendingDesignSessionId,
          pendingPermTarget,
        });
        if (startupSummary && !showNativeNotification(consoleInfo, startupSummary)) {
          onStateChange();
          return;
        }
        tracker.seeded = true;
        for (const d of descriptors) tracker.notified.add(d.key);
        onStateChange();
        return;
      }

      if (tracker.pendingStartup && pollComplete) {
        const summary = buildStartupPendingSummaryDescriptor({
          consoleInfo,
          pendingCards,
          pendingDesignConfirms,
          pendingPermCount,
          pendingDesignSessionId,
          pendingPermTarget,
        });
        tracker.pendingStartup = false;
        if (summary && !showNativeNotification(consoleInfo, summary)) tracker.pendingStartup = true;
      }

      for (const descriptor of descriptors) {
        if (isQuitting || !bindingStore.isBound(consoleId)) break;
        if (tracker.notified.has(descriptor.key)) continue;
        tracker.notified.add(descriptor.key);
        if (!showNativeNotification(consoleInfo, descriptor)) tracker.notified.delete(descriptor.key);
      }
      onStateChange();
    } finally {
      inFlight.delete(consoleId);
    }
  }

  async function pollAll() {
    if (isQuitting) return;
    const list = bindingStore.listConsoles();
    await Promise.all(list.filter(item => tabManager.getConsoleHealth(item.id).status !== 'offline').map(item => pollConsole(item.id)));
  }

  async function pollAllHealth() {
    if (isQuitting) return;
    const consoles = bindingStore.listConsoles();
    await Promise.all(consoles.map(item => pollHealth(item.id)));
  }

  function start() {
    if (timer || !pollIntervalMs || pollIntervalMs <= 0) return;
    void pollAll();
    void pollAllHealth();
    timer = setInterval(() => { void pollAll(); }, pollIntervalMs);
    timer.unref?.();
    healthTimer = setInterval(() => { void pollAllHealth(); }, 5000);
    healthTimer.unref?.();
  }

  function stopAllForQuit() {
    isQuitting = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    clearInterval(healthTimer);
    healthTimer = null;
    probes.clear();
    notificationResponses.clear();
    perConsole.clear();
    activeNotifications.clear();
  }

  return {
    pollHealth,
    pollConsole,
    pollAll,
    start,
    stopAllForQuit,
    unbindAndCleanup,
    sendTestNotification,
    notifyDownloadCompleted,
    openUnreadNotification,
    markAllUnreadRead,
    clearUnreadUpTo: (mergeKey, options) => {
      const res = unreadStore.clearUpTo(mergeKey, options);
      onStateChange();
      return res;
    },
    listUnreadNotifications: () => unreadStore.list(),
    getUnreadNotification: mergeKey => unreadStore.get(mergeKey),
    getTotalUnreadCount: () => unreadStore.totalCount(),
    pruneUnboundConsoles: () => unreadStore.pruneConsoles(new Set(bindingStore.listConsoles().map(item => item.id))),
    updateConsoleName: (consoleId, name) => unreadStore.updateConsoleName(consoleId, name),
    getDeliveryLog: limit => deliveryLog.list(limit),
    getActiveNotificationCount: () => activeNotifications.size,
    getNotificationPermission: () => permissionState,
    getNotificationPermissionDetail: () => ({ ...permissionDetail }),
    refreshNotificationPermission,
    setNotificationPermission(next) {
      updatePermissionState(next, { source: 'manual' });
    },
    isQuitting: () => isQuitting,
  };
}

// 装配完整桌面客户端（主窗口 + 顶部菜单栏 Tray + 关窗常驻 + Cmd+Q 彻底退出 + IPC 路由）。
export function readDesktopVersion(pkgPath = path.join(DESKTOP_ROOT, 'package.json')) {
  try {
    const version = String(JSON.parse(readFileSync(pkgPath, 'utf8'))?.version || '').trim();
    return DESKTOP_SEMVER_RE.test(version) ? version : null;
  } catch {
    return null;
  }
}

export function isSafeDmgName(name) {
  return typeof name === 'string' && DESKTOP_DMG_NAME_RE.test(name);
}

export function isAllowedDesktopUpdateUrl(rawUrl, { allowOss = true, allowGithub = true, allowRedirectHosts = false } = {}) {
  const maxLen = allowRedirectHosts ? 4096 : 600;
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length >= maxLen) return false;
  if (rawUrl.includes('\\')) return false;
  const rawPathPart = rawUrl.split(/[?#]/, 1)[0];
  let decodedPath;
  try { decodedPath = decodeURIComponent(rawPathPart); } catch { return false; }
  if (rawPathPart.includes('..') || decodedPath.includes('..') || decodedPath.includes('\\')) return false;
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return false; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false;
  if (!parsed.pathname || !parsed.pathname.startsWith('/') || parsed.pathname.includes('//') || parsed.pathname.includes('..')) return false;
  const host = parsed.hostname.toLowerCase();
  if (allowOss && host === 'nomoto.socialmore.net') return true;
  if (allowGithub && host === 'github.com') return true;
  if (allowRedirectHosts && DESKTOP_REDIRECT_HOSTS.has(host)) return true;
  return false;
}

function isBareDesktopOssReleaseDir(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    return parsed.hostname.toLowerCase() === 'nomoto.socialmore.net' && /^\/releases\/[^/]+\/$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

function compareDesktopSemver(a, b) {
  const left = DESKTOP_SEMVER_RE.exec(a);
  const right = DESKTOP_SEMVER_RE.exec(b);
  if (!left || !right) throw new TypeError(`桌面版本号不是 x.y.z：${a} / ${b}`);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(left[i]) - Number(right[i]);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function resolveDesktopUrl(raw, ossOrigin = DESKTOP_OSS_ORIGIN) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const text = raw.trim();
  if (text.startsWith('https://')) return isAllowedDesktopUpdateUrl(text) ? text : null;
  if (!text.startsWith('http://') && !text.includes('..')) {
    const candidate = `${ossOrigin.replace(/\/+$/, '')}/${text.replace(/^\/+/, '')}`;
    return isAllowedDesktopUpdateUrl(candidate) ? candidate : null;
  }
  return null;
}

function normalizeDesktopCatalog(payload, ossOrigin = DESKTOP_OSS_ORIGIN) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  let list = null;
  const collection = payload.releases ?? payload.versions ?? payload.tags ?? payload.items;
  if (Array.isArray(collection)) list = collection;
  else if (collection && typeof collection === 'object') {
    list = Object.entries(collection).map(([tag, item]) => (item && typeof item === 'object' ? { tag, ...item } : null));
  } else if ((payload.latest && typeof payload.latest === 'object') || (payload.channels && typeof payload.channels === 'object') || (payload.products && typeof payload.products === 'object') || (payload.lines && typeof payload.lines === 'object')) {
    list = Object.values(payload.latest || payload.channels || payload.products || payload.lines);
  }
  if (!Array.isArray(list)) return null;

  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const tag = String(entry.tag_name || entry.tag || '').trim();
    if (!/^(?:app-|desktop-)?v\d+\.\d+\.\d+$/.test(tag)) continue;
    const rawAssetSource = entry.assets ?? entry.files;
    const rawAssets = Array.isArray(rawAssetSource)
      ? rawAssetSource
      : (rawAssetSource && typeof rawAssetSource === 'object'
          ? Object.entries(rawAssetSource).map(([nameKey, val]) => (val && typeof val === 'object' ? { name: nameKey, ...val } : null))
          : []);
    const rawAssetByName = new Map();
    for (const a of rawAssets) {
      const n = String(a?.name || '').trim();
      if (n && !rawAssetByName.has(n)) rawAssetByName.set(n, a);
    }
    const shaNames = new Set([...rawAssetByName.keys()].filter(n => n.endsWith('.sha256')));
    const hasSha256SumsAsset = [...rawAssetByName.keys()].some(n => /^SHA256SUMS(?:-|$)/i.test(n));
    const assets = [];
    for (const item of rawAssets) {
      if (!item || typeof item !== 'object') continue;
      const name = String(item.name || '').trim();
      if (!name || name.includes('/') || name.includes('..')) continue;
      const isChecksumFile = name.endsWith('.sha256') || /^SHA256SUMS(?:-|$)/i.test(name);
      const direct = resolveDesktopUrl(item.browser_download_url || item.url, ossOrigin);
      const ossUrl = resolveDesktopUrl(item.ossUrl || item.oss_url || item.ossPath || item.path, ossOrigin)
        || (direct && new URL(direct).hostname.toLowerCase() === 'nomoto.socialmore.net' ? direct : null)
        || resolveDesktopUrl(`releases/${tag}/${name}`, ossOrigin);
      const githubUrl = resolveDesktopUrl(item.githubUrl || item.github_url, ossOrigin)
        || (direct && new URL(direct).hostname.toLowerCase() === 'github.com' ? direct : null)
        || `https://github.com/${DESKTOP_LEGACY_RELEASE_REPO}/releases/download/${tag}/${name}`;
      const companion = !isChecksumFile ? rawAssetByName.get(`${name}.sha256`) : null;
      const companionDirect = companion ? resolveDesktopUrl(companion.browser_download_url || companion.url, ossOrigin) : null;
      const companionOssUrl = companion
        ? (resolveDesktopUrl(companion.ossUrl || companion.oss_url || companion.ossPath || companion.path, ossOrigin)
            || (companionDirect && new URL(companionDirect).hostname.toLowerCase() === 'nomoto.socialmore.net' ? companionDirect : null)
            || resolveDesktopUrl(`releases/${tag}/${name}.sha256`, ossOrigin))
        : null;
      const companionGithubUrl = companion
        ? (resolveDesktopUrl(companion.githubUrl || companion.github_url, ossOrigin)
            || (companionDirect && new URL(companionDirect).hostname.toLowerCase() === 'github.com' ? companionDirect : null)
            || `https://github.com/${DESKTOP_LEGACY_RELEASE_REPO}/releases/download/${tag}/${name}.sha256`)
        : null;
      const canSynthesizeCompanion = !isChecksumFile && !hasSha256SumsAsset && /^[0-9a-fA-F]{64}$/.test(String(item.sha256 || '').trim());
      const hasSha = Boolean(companion)
        || Boolean(item.sha256Url || item.ossSha256Url || item.githubSha256Url)
        || canSynthesizeCompanion;
      const ossSha256Url = hasSha
        ? (resolveDesktopUrl(item.ossSha256Url || item.sha256Url, ossOrigin) || companionOssUrl || resolveDesktopUrl(`releases/${tag}/${name}.sha256`, ossOrigin))
        : null;
      const githubSha256Url = hasSha
        ? (resolveDesktopUrl(item.githubSha256Url, ossOrigin) || companionGithubUrl || `https://github.com/${DESKTOP_LEGACY_RELEASE_REPO}/releases/download/${tag}/${name}.sha256`)
        : null;
      assets.push({
        name,
        size: Number(item.size) || null,
        browser_download_url: ossUrl || githubUrl,
        ossUrl,
        ossSha256Url,
        githubUrl: isAllowedDesktopUpdateUrl(githubUrl, { allowOss: false, allowGithub: true }) ? githubUrl : null,
        githubSha256Url: isAllowedDesktopUpdateUrl(githubSha256Url, { allowOss: false, allowGithub: true }) ? githubSha256Url : null,
      });
      if (hasSha && !shaNames.has(`${name}.sha256`) && !isChecksumFile) {
        assets.push({
          name: `${name}.sha256`,
          browser_download_url: ossSha256Url || githubSha256Url,
          ossUrl: ossSha256Url,
          githubUrl: githubSha256Url,
        });
      }
    }
    const rawBody = entry.notes ?? entry.body ?? entry.releaseNotes ?? entry.changelog ?? '';
    const bodyText = typeof rawBody === 'string'
      ? rawBody
      : (rawBody && typeof rawBody === 'object'
          ? [
              ...(Array.isArray(rawBody.added) && rawBody.added.length ? [`新增：${rawBody.added.join('；')}`] : []),
              ...(Array.isArray(rawBody.fixed) && rawBody.fixed.length ? [`修复：${rawBody.fixed.join('；')}`] : []),
            ].join('\n')
          : '');
    const browsableHtmlUrl = [entry.html_url, entry.githubReleaseUrl, entry.releaseUrl]
      .map(v => String(v || '').trim())
      .find(u => isAllowedDesktopUpdateUrl(u) && !isBareDesktopOssReleaseDir(u));
    out.push({
      tag_name: tag,
      html_url: browsableHtmlUrl || `https://github.com/${DESKTOP_LEGACY_RELEASE_REPO}/releases/tag/${tag}`,
      body: bodyText,
      draft: Boolean(entry.draft),
      prerelease: Boolean(entry.prerelease),
      assets,
      _fromCatalog: true,
    });
  }
  return out;
}

function evaluateDesktopReleases(releases, current, preferredSource) {
  let best = null;
  for (const rel of Array.isArray(releases) ? releases : []) {
    if (!rel || rel.draft || rel.prerelease) continue;
    const tag = String(rel.tag_name || '');
    if (!tag.startsWith(DESKTOP_TAG_PREFIX)) continue;
    const ver = tag.slice(DESKTOP_TAG_PREFIX.length);
    if (!DESKTOP_SEMVER_RE.test(ver)) continue;
    if (!best || compareDesktopSemver(ver, best.version) > 0) best = { version: ver, release: rel };
  }
  if (!best) {
    return {
      status: 'no-release',
      kind: 'desktop',
      current,
      message: `当前更新源暂无 desktop-v* 正式版发布（当前 v${current}）。`,
    };
  }
  const behind = compareDesktopSemver(best.version, current) > 0;
  const htmlUrl = String(best.release.html_url || '');
  const notes = String(best.release.body || '').trim().split('\n').slice(0, 6).join('\n').slice(0, 600);
  const result = {
    status: behind ? 'update-available' : 'up-to-date',
    kind: 'desktop',
    current,
    latest: best.version,
    tag: best.release.tag_name,
    releaseUrl: isAllowedDesktopUpdateUrl(htmlUrl) ? htmlUrl : `https://github.com/${DESKTOP_LEGACY_RELEASE_REPO}/releases/tag/${best.release.tag_name}`,
    notes,
  };
  if (behind) {
    const assets = Array.isArray(best.release.assets) ? best.release.assets : [];
    const pkg = assets.find(a => isSafeDmgName(String(a?.name || '')) && isAllowedDesktopUpdateUrl(String(a?.browser_download_url || '')));
    if (pkg) {
      const sha = assets.find(a => a?.name === `${pkg.name}.sha256` && isAllowedDesktopUpdateUrl(String(a?.browser_download_url || '')));
      const ossUrl = isAllowedDesktopUpdateUrl(pkg.ossUrl, { allowOss: true, allowGithub: false }) ? pkg.ossUrl : null;
      const ossSha256Url = isAllowedDesktopUpdateUrl(pkg.ossSha256Url || sha?.ossUrl, { allowOss: true, allowGithub: false }) ? (pkg.ossSha256Url || sha?.ossUrl) : null;
      const githubUrl = isAllowedDesktopUpdateUrl(pkg.githubUrl, { allowOss: false, allowGithub: true })
        ? pkg.githubUrl
        : (isAllowedDesktopUpdateUrl(pkg.browser_download_url, { allowOss: false, allowGithub: true }) ? pkg.browser_download_url : null);
      const githubSha256Url = isAllowedDesktopUpdateUrl(pkg.githubSha256Url || sha?.githubUrl, { allowOss: false, allowGithub: true })
        ? (pkg.githubSha256Url || sha?.githubUrl)
        : (isAllowedDesktopUpdateUrl(sha?.browser_download_url, { allowOss: false, allowGithub: true }) ? sha.browser_download_url : null);
      const useOss = preferredSource === 'oss' && Boolean(ossUrl);
      const candidates = [];
      for (const src of preferredSource === 'oss' ? ['oss', 'github'] : ['github', 'oss']) {
        if (src === 'oss' && ossUrl && ossSha256Url) candidates.push({ source: 'oss', url: ossUrl, sha256Url: ossSha256Url });
        if (src === 'github' && githubUrl && githubSha256Url) candidates.push({ source: 'github', url: githubUrl, sha256Url: githubSha256Url });
      }
      result.dmg = {
        name: pkg.name,
        url: useOss ? ossUrl : (githubUrl || pkg.browser_download_url),
        sha256Url: useOss ? ossSha256Url : (githubSha256Url ?? sha?.browser_download_url ?? null),
        size: Number(pkg.size) || null,
        version: best.version,
        source: useOss ? 'oss' : 'github',
        ossUrl,
        ossSha256Url,
        githubUrl,
        githubSha256Url,
        ...(candidates.length ? { sources: candidates } : {}),
      };
    } else {
      result.dmg = null;
    }
  }
  return result;
}

export async function checkDesktopUpdate({
  current = readDesktopVersion(),
  source,
  country,
  probeTimeoutMs = DESKTOP_PROBE_TIMEOUT_MS,
  fetchImpl = (...args) => globalThis.fetch(...args),
  signal,
} = {}) {
  if (!current || !DESKTOP_SEMVER_RE.test(String(current))) {
    return { status: 'error', kind: 'desktop', current: null, error: 'unknown-version', message: '无法读取桌面客户端版本号。' };
  }
  const cfCountry = String(country || '').trim().toUpperCase();
  const preferredSource = (source === 'oss' || source === 'github')
    ? source
    : (/^[A-Z]{2}$/.test(cfCountry) && cfCountry !== 'CN' && cfCountry !== 'XX' && cfCountry !== 'T1' ? 'github' : 'oss');
  const order = preferredSource === 'oss' ? ['oss', 'github'] : ['github', 'oss'];
  let firstError = null;

  for (let i = 0; i < order.length; i += 1) {
    const candidate = order[i];
    const budgetMs = i + 1 < order.length ? probeTimeoutMs : 10000;
    if (candidate === 'oss') {
      const timeout = AbortSignal.timeout(budgetMs);
      try {
        const res = await fetchImpl(DESKTOP_OSS_CATALOG_URL, {
          headers: { accept: 'application/json', 'user-agent': 'nomoto-desktop-update' },
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (res.ok) {
          const releases = normalizeDesktopCatalog(await res.json(), DESKTOP_OSS_ORIGIN);
          if (releases) {
            return {
              ...evaluateDesktopReleases(releases, current, 'oss'),
              source: 'oss',
              sourceUrl: DESKTOP_OSS_ORIGIN,
              preferredSource,
              fallbackUsed: i > 0,
            };
          }
        }
        firstError ||= { error: 'oss-unavailable', message: '自有 OSS 更新源暂不可用。' };
      } catch {
        firstError ||= { error: 'oss-timeout', message: '自有 OSS 探活超时。' };
      }
    } else {
      const apis = [DESKTOP_RELEASES_API, DESKTOP_LEGACY_RELEASES_API];
      const timeout = AbortSignal.timeout(budgetMs);
      for (let k = 0; k < apis.length; k += 1) {
        try {
          const res = await fetchImpl(apis[k], {
            headers: { accept: 'application/vnd.github+json', 'user-agent': 'nomoto-desktop-update' },
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          });
          if (!res.ok) {
            if (res.status === 404 && k + 1 < apis.length) continue;
            firstError ||= {
              error: res.status === 403 || res.status === 429 ? 'rate-limited' : 'http',
              message: res.status === 403 || res.status === 429 ? 'GitHub 请求过于频繁，请稍后重试。' : `GitHub 返回 ${res.status}。`,
            };
            break;
          }
          const releases = await res.json();
          if (!Array.isArray(releases)) {
            firstError ||= { error: 'bad-response', message: 'GitHub 发布响应格式无效。' };
            break;
          }
          return {
            ...evaluateDesktopReleases(releases, current, 'github'),
            source: 'github',
            sourceUrl: `https://github.com/${DESKTOP_LEGACY_RELEASE_REPO}`,
            preferredSource,
            fallbackUsed: i > 0,
          };
        } catch {
          firstError ||= { error: 'network', message: '无法连接 GitHub 更新源。' };
          break;
        }
      }
    }
  }

  return {
    status: 'error',
    kind: 'desktop',
    current,
    source: preferredSource,
    preferredSource,
    fallbackUsed: true,
    error: firstError?.error || 'network',
    message: firstError?.message || '无法连接桌面更新源，请检查网络后重试。',
  };
}

function dmgError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function fetchWithAllowedDesktopRedirects(initialUrl, { fetchImpl, signal, headers = {} }) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= 5; hop += 1) {
    const res = await fetchImpl(currentUrl, {
      headers: { 'user-agent': 'nomoto-desktop-update', ...headers },
      redirect: 'manual',
      signal,
    });
    const status = Number(res?.status) || 0;
    if ([301, 302, 303, 307, 308].includes(status)) {
      const loc = typeof res?.headers?.get === 'function' ? res.headers.get('location') : res?.headers?.location;
      if (!loc) throw new Error(`HTTP ${status} 缺少 Location`);
      let nextUrl;
      try { nextUrl = new URL(String(loc), currentUrl).toString(); } catch { throw dmgError('DMG_BAD_URL', '重定向地址无法解析'); }
      if (!isAllowedDesktopUpdateUrl(nextUrl, { allowRedirectHosts: true })) {
        throw dmgError('DMG_BAD_URL', '重定向目标不在受信任白名单内');
      }
      currentUrl = nextUrl;
      continue;
    }
    if (!res?.ok) throw new Error(`HTTP ${status}`);
    if (res.url && !isAllowedDesktopUpdateUrl(res.url, { allowRedirectHosts: true })) {
      throw dmgError('DMG_BAD_URL', '下载重定向到非受信任主机');
    }
    return res;
  }
  throw new Error('重定向次数超限');
}

export async function downloadAndVerifyDesktopDmg({
  dmg,
  destDir,
  preferredSource,
  fetchImpl = (...args) => globalThis.fetch(...args),
  maxBytes = DESKTOP_MAX_DMG_BYTES,
  probeTimeoutMs = DESKTOP_PROBE_TIMEOUT_MS,
} = {}) {
  if (!dmg || typeof dmg !== 'object' || !isSafeDmgName(dmg.name)) {
    throw dmgError('DMG_BAD_URL', 'DMG 文件名不合法或缺失');
  }
  const rawCandidates = Array.isArray(dmg.sources) && dmg.sources.length
    ? [...dmg.sources]
    : [{ source: dmg.source || 'oss', url: dmg.url, sha256Url: dmg.sha256Url }];
  if (preferredSource === 'oss' || preferredSource === 'github') {
    rawCandidates.sort((a, b) => (a?.source === preferredSource ? -1 : b?.source === preferredSource ? 1 : 0));
  }
  for (const item of rawCandidates) {
    if (!isAllowedDesktopUpdateUrl(item?.url) || !isAllowedDesktopUpdateUrl(item?.sha256Url)) {
      throw dmgError('DMG_BAD_URL', 'DMG 下载地址不在受信任白名单内');
    }
  }

  mkdirSync(destDir, { recursive: true });
  const finalDmgPath = path.join(destDir, dmg.name);
  const finalShaPath = path.join(destDir, `${dmg.name}.sha256`);
  let partPath = null;
  let lastNetworkError = null;

  for (let i = 0; i < rawCandidates.length; i += 1) {
    const candidate = rawCandidates[i];
    const hasBackup = i + 1 < rawCandidates.length;
    const shaTimeout = AbortSignal.timeout(hasBackup ? probeTimeoutMs : 10000);
    let expectedSha = null;
    try {
      const shaRes = await fetchWithAllowedDesktopRedirects(candidate.sha256Url, {
        fetchImpl,
        signal: shaTimeout,
      });
      const shaText = String(await shaRes.text()).slice(0, 4096).trim();
      let matchedHex = null;
      for (const rawLine of shaText.split(/\r?\n/)) {
        const pair = /^([0-9a-fA-F]{64})\s+\*?([^\s]+)$/.exec(rawLine.trim());
        if (pair && path.basename(pair[2]) === dmg.name) {
          matchedHex = pair[1].toLowerCase();
          break;
        }
      }
      if (!matchedHex) {
        const single = DESKTOP_HEX64_RE.exec(shaText);
        if (single) matchedHex = single[0].toLowerCase();
      }
      if (!matchedHex) throw dmgError('DMG_NO_SHA', '未读取到合法的 64 位 SHA-256 校验值');
      expectedSha = matchedHex;
    } catch (error) {
      if (error?.code === 'DMG_BAD_URL') throw error;
      lastNetworkError = error;
      if (hasBackup) continue;
      if (error?.code === 'DMG_NO_SHA') throw error;
      throw dmgError('DMG_DOWNLOAD_FAILED', `无法获取 DMG 校验文件：${error?.message || error}`);
    }

    let fd = null;
    try {
      partPath = path.join(destDir, `.${dmg.name}.${expectedSha}.part`);
      let sizeBytes = existsSync(partPath) ? statSync(partPath).size : 0;
      if (sizeBytes > maxBytes) throw dmgError('DMG_TOO_LARGE', 'DMG 体积超过 300MB 安全上限');
      const dmgRes = await fetchWithAllowedDesktopRedirects(candidate.url, {
        fetchImpl,
        signal: AbortSignal.timeout(600000),
        ...(sizeBytes ? { headers: { range: `bytes=${sizeBytes}-` } } : {}),
      });
      if (sizeBytes && dmgRes.status === 206) {
        const contentRange = dmgRes.headers?.get?.('content-range') || '';
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
        if (!match || Number(match[1]) !== sizeBytes || Number(match[2]) < sizeBytes || Number(match[2]) >= Number(match[3]) || Number(match[3]) > maxBytes) throw new Error('续传范围不匹配');
      } else if (sizeBytes && dmgRes.status === 200) {
        sizeBytes = 0;
      } else if (sizeBytes) {
        throw new Error('续传响应不受支持');
      }
      fd = openSync(partPath, sizeBytes ? 'a' : 'w', 0o600);
      const hash = createHash('sha256');
      if (sizeBytes) for await (const chunk of createReadStream(partPath, { start: 0, end: sizeBytes - 1 })) hash.update(chunk);
      if (dmgRes.body && typeof dmgRes.body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of dmgRes.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          sizeBytes += buf.length;
          if (sizeBytes > maxBytes) throw dmgError('DMG_TOO_LARGE', 'DMG 体积超过 300MB 安全上限');
          hash.update(buf);
          writeSync(fd, buf);
        }
      } else if (typeof dmgRes.arrayBuffer === 'function') {
        const buf = Buffer.from(await dmgRes.arrayBuffer());
        sizeBytes = buf.length;
        if (sizeBytes > maxBytes) throw dmgError('DMG_TOO_LARGE', 'DMG 体积超过 300MB 安全上限');
        hash.update(buf);
        writeSync(fd, buf);
      } else {
        throw new Error('响应缺少可读流');
      }
      closeSync(fd);
      fd = null;

      const actualSha = hash.digest('hex').toLowerCase();
      if (actualSha !== expectedSha) {
        rmSync(partPath, { force: true });
        throw dmgError('DMG_SHA_MISMATCH', 'DMG 安装包 SHA-256 校验不一致，已阻断并删除文件');
      }

      renameSync(partPath, finalDmgPath);
      writeFileSync(finalShaPath, `${actualSha}  ${dmg.name}\n`, { mode: 0o644 });
      return {
        ok: true,
        dmgPath: finalDmgPath,
        sha256Path: finalShaPath,
        sha256: actualSha,
        sizeBytes,
        source: candidate.source || (new URL(candidate.url).hostname.toLowerCase() === 'nomoto.socialmore.net' ? 'oss' : 'github'),
      };
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      if (error?.code === 'DMG_SHA_MISMATCH' || error?.code === 'DMG_TOO_LARGE' || error?.code === 'DMG_BAD_URL') {
        if (partPath) rmSync(partPath, { force: true });
        throw error;
      }
      lastNetworkError = error;
      if (hasBackup) continue;
      throw dmgError('DMG_DOWNLOAD_FAILED', `下载 DMG 失败：${error?.message || error}`);
    }
  }

  throw dmgError('DMG_DOWNLOAD_FAILED', `下载 DMG 失败：${lastNetworkError?.message || '所有更新源均不可达'}`);
}

export function createDesktopApp({
  bindingStore,
  electron,
  preloadPath = path.join(__dirname, 'preload.mjs'),
  shellHtmlPath = path.join(__dirname, 'shell.html'),
  pollIntervalMs = 10000,
  fetchImpl = (...args) => globalThis.fetch(...args),
  checkNotificationPermission = null,
  probePath = null,
  dataDir = null,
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
  let notificationRouteNotice = null;
  let desktopUpdate = {
    status: 'idle',
    kind: 'desktop',
    current: readDesktopVersion(),
    latest: null,
    tag: null,
    source: null,
    preferredSource: null,
    fallbackUsed: false,
    releaseUrl: null,
    notes: '',
    dmg: null,
    downloading: false,
    verifiedDmgPath: null,
    downloadedSource: null,
    message: '',
  };

  const pushStateToRenderer = () => {
    const snapshot = getStateSnapshot();
    if (mainWindow && !mainWindow.isDestroyed?.()) {
      mainWindow.webContents?.send?.('desktop:state-changed', snapshot);
    }
    tabManager.broadcastNotificationPermission(snapshot.notificationPermission);
    updateTrayMenu(snapshot);
  };

  const handleNotificationRouteNotice = notice => {
    notificationRouteNotice = notice ? { ...notice } : null;
    pushStateToRenderer();
    if (notice?.message) {
      Promise.resolve(electron.dialog?.showMessageBox?.(
        mainWindow && !mainWindow.isDestroyed?.() ? mainWindow : undefined,
        { type: 'info', title: 'NoMoTo', message: notice.message, buttons: ['知道了'] },
      )).catch(() => {});
    }
  };

  let notifier;
  let downloadManager;
  const tabManager = createTabManager({
    bindingStore,
    electron,
    getMainWindow: () => mainWindow,
    preloadPath,
    canAccess: () => unlocked && !quitting,
    onChange: pushStateToRenderer,
    onRouteNotice: handleNotificationRouteNotice,
    onRevoked: async consoleId => {
      downloadManager?.cancelDownloadsForConsole?.(consoleId);
      if (notifier) await notifier.unbindAndCleanup(consoleId);
    },
    getTopOffset: ({ activeTab }) => {
      let y = TABBAR_HEIGHT;
      const permState = notifier?.getNotificationPermission?.();
      const permDetail = notifier?.getNotificationPermissionDetail?.();
      if (permState === 'denied' || (permState === 'granted' && permDetail?.alertStyle === 'banner')) {
        y += BANNER_HEIGHT;
      }
      if (activeTab && activeTab.status === 'offline') y += BANNER_HEIGHT;
      return y;
    },
    isOverlayOpen: () => Boolean(downloadManager?.isPanelOpen?.()),
    onWillDownload: ({ item, consoleId, consoleName }) => {
      downloadManager?.handleWillDownload(item, { consoleId, consoleName });
    },
    getNotificationPermission: () => notifier?.getNotificationPermission?.() || 'unknown',
  });

  const resolvedLogDir = dataDir || (typeof electron.app?.getPath === 'function'
    ? path.join(electron.app.getPath('userData'), 'nomoto-desktop')
    : null);
  downloadManager = createDownloadManager({
    canResume: consoleId => unlocked && !quitting && Boolean(consoleId && bindingStore.isBound(consoleId)),
    getDownloadsDir: () => (typeof electron.app?.getPath === 'function' ? electron.app.getPath('downloads') : null),
    storePath: resolvedLogDir ? path.join(resolvedLogDir, 'downloads.json') : null,
    shell: electron.shell,
    onChange: () => {
      tabManager.syncVisibilityAndBounds();
      pushStateToRenderer();
    },
    onCompleted: record => {
      notifier?.notifyDownloadCompleted?.(record, {
        onClick: () => {
          revealWindow();
          downloadManager.setPanelOpen(true);
        },
      });
    },
    onRetry: async record => {
      if (!unlocked || quitting) return { ok: false, error: '请先解锁 NoMoTo 后重试下载' };
      if (!record?.consoleId || !bindingStore.isBound(record.consoleId)) {
        return { ok: false, error: '来源控制台已解绑或授权失效，无法重试' };
      }
      if (!isRetryableConsoleDownloadUrl(record.url)) {
        return { ok: false, error: '该下载链接不支持重试，请回到原页面重新发起下载' };
      }
      let tab = tabManager.getTab(record.consoleId);
      if (!tab) tab = tabManager.openTab(record.consoleId);
      if (typeof tab?.view?.webContents?.downloadURL !== 'function') {
        return { ok: false, error: '当前控制台视图暂不支持重试下载' };
      }
      tab.view.webContents.downloadURL(record.url);
      return { ok: true };
    },
  });
  notifier = createDesktopNotificationCenter({
    bindingStore,
    tabManager,
    electron,
    getMainWindow: () => mainWindow,
    fetchImpl,
    pollIntervalMs,
    checkNotificationPermission,
    probePath,
    logDir: resolvedLogDir,
    onUnbind: consoleId => {
      downloadManager?.cancelDownloadsForConsole?.(consoleId);
    },
    onRevealWindow: ({ closeOverlays = false } = {}) => {
      revealWindow({ closeOverlays });
    },
    onRouteNotice: handleNotificationRouteNotice,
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
    const unreadNotifications = notifier.listUnreadNotifications();
    const totalUnread = notifier.getTotalUnreadCount();
    const uiMode = tabManager.getUiMode();
    return {
      uiMode,
      activeConsoleId: tabManager.getActiveConsoleId(),
      tabs: openTabs,
      consoles,
      totalUnread,
      unreadNotifications,
      notificationPermission: notifier.getNotificationPermission(),
      notificationPermissionDetail: notifier.getNotificationPermissionDetail(),
      notificationRouteNotice: notificationRouteNotice ? { ...notificationRouteNotice } : null,
      windowState: getWindowLifecycleState(),
      settings: bindingStore.getSettings(),
      desktopUpdate: { ...desktopUpdate },
      downloads: uiMode === 'locked'
        ? { items: [], activeCount: 0, completedCount: 0, totalProgress: null, hasIndeterminate: false, panelOpen: false, downloadsDir: '' }
        : downloadManager.getSnapshot(),
      icons: {
        app: icons.appIconDataUrl,
        tray: icons.trayIconDataUrl,
      },
    };
  }

  function revealWindow({ closeOverlays = false } = {}) {
    electron.app?.show?.();
    if (closeOverlays && downloadManager?.isPanelOpen?.()) {
      downloadManager.setPanelOpen(false);
    }
    if (mainWindow && !mainWindow.isDestroyed?.()) {
      if (mainWindow.isMinimized?.()) mainWindow.restore?.();
      mainWindow.show?.();
      mainWindow.moveTop?.();
      mainWindow.focus?.();
    }
    electron.app?.focus?.({ steal: true });
    tabManager.syncVisibilityAndBounds();
    pushStateToRenderer();
  }

  function updateTrayMenu(snapshot = getStateSnapshot()) {
    if (!tray || tray.destroyed) return;
    tray.setTitle?.(snapshot.totalUnread > 0 ? `● ${snapshot.totalUnread}` : '');
    tray.setToolTip?.('NoMoTo 桌面端 · 关闭窗口后仍常驻菜单栏持续收通知');
    const permInfo = describeNotificationPermission(
      snapshot.notificationPermission,
      snapshot.notificationPermissionDetail,
    );
    const consoleById = new Map((snapshot.consoles || []).map(item => [item.id, item]));
    const unreadList = Array.isArray(snapshot.unreadNotifications) ? snapshot.unreadNotifications : [];
    const unreadMenuItems = unreadList.length
      ? [
          ...unreadList.map(item => {
            const consoleState = consoleById.get(item.consoleId);
            const icon = item.kind === 'todo' ? '◷' : '▤';
            const labelParts = [consoleState?.name || item.consoleName, item.projectLabel, item.targetLabel].filter(Boolean);
            const offlineSuffix = consoleState?.status === 'offline' ? '（离线保留）' : '';
            return {
              id: `unread:${item.mergeKey}`,
              mergeKey: item.mergeKey,
              upToSeq: item.seq,
              count: item.count,
              label: `${icon} ${item.count}  ${labelParts.join(' · ')}${offlineSuffix}`,
              click: () => notifier.openUnreadNotification(item.mergeKey, { upToSeq: item.seq }),
            };
          }),
          { label: '全部标为已读', click: () => { notifier.markAllUnreadRead(); } },
        ]
      : [{ label: '当前无未读通知', enabled: false }];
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
      ...unreadMenuItems,
      { type: 'separator' },
      { label: permInfo.trayLabel, enabled: true, click: () => { void openNotificationSettings(); } },
      { label: '打开系统通知设置', click: () => { void openNotificationSettings(); } },
      { label: '发送测试通知', click: () => { notifier.sendTestNotification(); } },
      { type: 'separator' },
      ...consoleItems,
      { type: 'separator' },
      { label: '管理与绑定控制台', click: () => { revealWindow(); if (unlocked && bindingStore.hasAnyBinding()) tabManager.showManageView(); } },
      { label: '检查桌面端更新…', click: () => { openDesktopUpdateFromMenu(); } },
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

  function openDesktopUpdateFromMenu() {
    revealWindow();
    if (!bindingStore.hasAnyBinding()) {
      void runDesktopUpdateCheck();
      return;
    }
    if (!unlocked) {
      void unlock().then(ok => {
        if (ok) {
          tabManager.showManageView();
          void runDesktopUpdateCheck();
        }
      });
      return;
    }
    tabManager.showManageView();
    void runDesktopUpdateCheck();
  }

  async function runDesktopUpdateCheck(options = {}) {
    if (desktopUpdate.status === 'checking' || desktopUpdate.downloading) return { ...desktopUpdate };
    const source = options?.source === 'oss' || options?.source === 'github' ? options.source : undefined;
    desktopUpdate = { ...desktopUpdate, status: 'checking', message: '' };
    pushStateToRenderer();
    const checked = await checkDesktopUpdate({
      current: readDesktopVersion(),
      source,
      fetchImpl,
    });
    desktopUpdate = {
      ...desktopUpdate,
      ...checked,
      downloading: false,
      verifiedDmgPath: desktopUpdate.tag === checked.tag ? desktopUpdate.verifiedDmgPath : null,
      message: checked.message || '',
    };
    pushStateToRenderer();
    return { ...desktopUpdate };
  }

  async function runDesktopUpdateDownload(options = {}) {
    if (!desktopUpdate.dmg) {
      throw new Error('尚未发现可下载的桌面端 DMG 更新包');
    }
    if (desktopUpdate.downloading) {
      return { ok: false, code: 'DMG_BUSY', message: '正在下载并校验中，请稍候', state: getStateSnapshot() };
    }
    const preferredSource = (options?.source === 'oss' || options?.source === 'github')
      ? options.source
      : (desktopUpdate.source === 'oss' || desktopUpdate.source === 'github' ? desktopUpdate.source : undefined);
    desktopUpdate = { ...desktopUpdate, downloading: true, message: '正在流式下载并校验 DMG（SHA-256）…' };
    pushStateToRenderer();
    const baseDownloads = electron.app?.getPath?.('downloads') || tmpdir();
    const destDir = path.join(baseDownloads, 'NoMoTo-Updates');
    try {
      const res = await downloadAndVerifyDesktopDmg({
        dmg: desktopUpdate.dmg,
        destDir,
        preferredSource,
        fetchImpl,
      });
      const switchedOnDownload = Boolean(res.source && desktopUpdate.source && res.source !== desktopUpdate.source);
      desktopUpdate = {
        ...desktopUpdate,
        downloading: false,
        source: res.source || desktopUpdate.source,
        downloadedSource: res.source || desktopUpdate.source,
        fallbackUsed: Boolean(desktopUpdate.fallbackUsed || switchedOnDownload),
        verifiedDmgPath: res.dmgPath,
        message: `校验通过（SHA-256 一致）：已保存至 ${res.dmgPath}`,
      };
      pushStateToRenderer();
      return { ok: true, ...res, state: getStateSnapshot() };
    } catch (error) {
      desktopUpdate = {
        ...desktopUpdate,
        downloading: false,
        verifiedDmgPath: null,
        message: error?.message || 'DMG 下载或校验失败',
      };
      pushStateToRenderer();
      return { ok: false, code: error?.code || 'DMG_DOWNLOAD_FAILED', message: desktopUpdate.message, state: getStateSnapshot() };
    }
  }

  function revealVerifiedDmg() {
    if (!desktopUpdate.verifiedDmgPath || !existsSync(desktopUpdate.verifiedDmgPath)) {
      return { ok: false, message: '尚未找到已校验通过的 DMG 文件' };
    }
    electron.shell?.showItemInFolder?.(desktopUpdate.verifiedDmgPath);
    return { ok: true, dmgPath: desktopUpdate.verifiedDmgPath };
  }

  function setupApplicationMenu() {
    if (!electron.Menu?.setApplicationMenu || !electron.Menu?.buildFromTemplate) return;
    const appTemplate = [
      {
        label: 'NoMoTo',
        submenu: [
          {
            label: '检查桌面端更新…',
            click: () => { openDesktopUpdateFromMenu(); },
          },
          {
            label: '管理与绑定控制台',
            click: () => {
              revealWindow();
              if (unlocked && bindingStore.hasAnyBinding()) tabManager.showManageView();
            },
          },
          {
            label: '发送测试通知',
            click: () => { notifier.sendTestNotification(); },
          },
          {
            label: '打开系统通知设置',
            click: () => { void openNotificationSettings(); },
          },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { label: '彻底退出 NoMoTo', accelerator: 'CmdOrCtrl+Q', click: () => { quit(); } },
        ],
      },
      {
        label: '编辑',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
      {
        label: '视图',
        submenu: [
          { role: 'reload' },
          { role: 'togglefullscreen' },
        ],
      },
      {
        label: '窗口',
        submenu: [
          { role: 'minimize' },
          { role: 'zoom' },
          { type: 'separator' },
          { role: 'front' },
          { role: 'close' },
        ],
      },
    ];
    electron.Menu.setApplicationMenu(electron.Menu.buildFromTemplate(appTemplate));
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
    downloadManager.dispose();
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
        if (downloadManager.isPanelOpen()) downloadManager.setPanelOpen(false);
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
      downloadManager.updateConsoleName(consoleId, updated.name);
      notifier.updateConsoleName(consoleId, updated.name);
      pushStateToRenderer();
      return { ok: true, console: updated, state: getStateSnapshot() };
    });
    handleShell('desktop:open-tab', (_ev, consoleId) => {
      if (downloadManager.isPanelOpen()) downloadManager.setPanelOpen(false);
      tabManager.openTab(consoleId);
      return { ok: true, state: getStateSnapshot() };
    });
    handleShell('desktop:switch-tab', (_ev, consoleId) => {
      if (downloadManager.isPanelOpen()) downloadManager.setPanelOpen(false);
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
      if (downloadManager.isPanelOpen()) downloadManager.setPanelOpen(false);
      if (bindingStore.hasAnyBinding()) tabManager.showManageView();
      return { ok: true, state: getStateSnapshot() };
    });
    handleShell('desktop:get-downloads', () => {
      downloadManager.refreshFileStates();
      return downloadManager.getSnapshot();
    });
    handleShell('desktop:set-downloads-panel-open', (_ev, open) => {
      const res = downloadManager.setPanelOpen(Boolean(open));
      return { ...res, state: getStateSnapshot() };
    });
    handleShell('desktop:cancel-download', (_ev, id) => {
      const res = downloadManager.cancelDownload(String(id || ''));
      return { ...res, state: getStateSnapshot() };
    });
    handleShell('desktop:retry-download', async (_ev, id) => {
      const res = await downloadManager.retryDownload(String(id || ''));
      return { ...res, state: getStateSnapshot() };
    });
    handleShell('desktop:open-download', async (_ev, id) => {
      const res = await downloadManager.openDownload(String(id || ''));
      return { ...res, state: getStateSnapshot() };
    });
    handleShell('desktop:reveal-download', (_ev, id) => {
      const res = downloadManager.revealDownload(String(id || ''));
      return { ...res, state: getStateSnapshot() };
    });
    handleShell('desktop:open-downloads-folder', async () => downloadManager.openDownloadsFolder());
    handleShell('desktop:clear-downloads', () => {
      const res = downloadManager.clearCompleted();
      return { ...res, state: getStateSnapshot() };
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
    handleShell('desktop:send-test-notification', () => notifier.sendTestNotification());
    handleShell('desktop:check-update', (_ev, payload = {}) => runDesktopUpdateCheck(payload));
    handleShell('desktop:download-update', (_ev, payload = {}) => runDesktopUpdateDownload(payload));
    handleShell('desktop:reveal-update', () => revealVerifiedDmg());
    handleShell('desktop:open-release-url', async (_ev, rawUrl) => {
      if (!isAllowedDesktopUpdateUrl(String(rawUrl || ''))) throw new Error('拒绝打开非受信任的外部地址');
      await electron.shell?.openExternal?.(String(rawUrl));
      return { ok: true };
    });
    handleShell('desktop:set-launch-at-login', (_ev, enabled) => setLaunchAtLogin(enabled));
    handleShell('desktop:quit', () => { quit(); return { ok: true }; });
  }

  async function start() {
    await bindingStore.load();
    notifier.pruneUnboundConsoles();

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
      downloadManager.refreshFileStates();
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
    setupApplicationMenu();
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
    sendTestNotification: () => notifier.sendTestNotification(),
    getDeliveryLog: limit => notifier.getDeliveryLog(limit),
    setLaunchAtLogin,
    checkDesktopUpdate: runDesktopUpdateCheck,
    downloadDesktopUpdate: runDesktopUpdateDownload,
    getStateSnapshot,
    getWindowLifecycleState,
    isQuitting: () => quitting,
    tabManager,
    notifier,
    downloadManager,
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
    const desktopApp = createDesktopApp({ bindingStore, electron, dataDir });
    return desktopApp.start();
  }).catch(error => {
    console.error('NoMoTo desktop startup failed:', error);
    electron.app.exit(1);
  });
}
