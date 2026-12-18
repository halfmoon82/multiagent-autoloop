// 鸿蒙原生 Stage 顶层壳前端（零 innerHTML，全程 createElement + textContent，零自建语音麦克风）：
// 承载 >=600vp DMG 同款多控制台保活标签栏、<600vp 顶栏控制台快切胶囊、三合一新增绑定、下载内容弹窗与独立「设备与偏好」面板。

const SIX_DIGIT_RE = /^\d{6}$/;
const BARE_TOKEN_RE = /^[0-9a-f]{64}$/i;

export function isValidHarmonyBindInput(raw) {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (!value) return false;
  if (BARE_TOKEN_RE.test(value)) return true;
  if (value.startsWith('autoloop://bind')) {
    try {
      const parsed = new URL(value);
      const token = (parsed.searchParams.get('token') || '').trim();
      return parsed.protocol === 'autoloop:' && parsed.hostname === 'bind' && BARE_TOKEN_RE.test(token);
    } catch {
      return false;
    }
  }
  try {
    const webUrl = new URL(value);
    return /^#bind=[0-9a-f]{64}$/i.test(webUrl.hash) && !webUrl.username && !webUrl.password;
  } catch {
    return false;
  }
}

export function isValidSixDigitPin(raw) {
  return SIX_DIGIT_RE.test(String(raw ?? '').replace(/[\s-]+/g, ''));
}

export function formatSelfClassificationText(status) {
  if (status === 'approved') return '平台标识：harmony · 华为「工作事项提醒」自分类权益：已生效';
  if (status === 'pending') return '平台标识：harmony · 华为「工作事项提醒」自分类权益：审核中（生效前每日通知受系统频控限制）';
  return '平台标识：harmony · 华为「工作事项提醒」自分类权益：未配置（未获批前每日通知受系统频控限制）';
}

export function createHarmonyShellController({ bridge }) {
  if (!bridge) throw new TypeError('createHarmonyShellController 需要原生壳桥接对象');
  return {
    syncFoldMode(widthVp) {
      return Number(widthVp) < 600 ? 'outer' : 'inner';
    },
    async bindByCode({ bindCode, deviceName = '', consoleName = '' } = {}) {
      const clean = String(bindCode ?? '').trim();
      if (!isValidHarmonyBindInput(clean)) {
        throw new Error('绑定码格式无效，请在目标控制台重新生成完整备用绑定码或二维码');
      }
      return bridge.bindConsole({ bindCode: clean, deviceName: deviceName.trim(), consoleName: consoleName.trim() });
    },
    async bindByWifiPin({ pairCode, deviceName = '' } = {}) {
      const cleanPin = String(pairCode ?? '').replace(/[\s-]+/g, '');
      if (!isValidSixDigitPin(cleanPin)) {
        throw new Error('请输入电脑屏幕上的 6 位数字对位码');
      }
      return bridge.pairWifiSixDigit({ pairCode: cleanPin, deviceName: deviceName.trim() });
    },
    switchConsole: consoleId => bridge.switchTab(consoleId),
    retryOfflineConsole: consoleId => bridge.retryTab(consoleId),
    unbindConsole: consoleId => bridge.revokeConsole(consoleId),
    listDownloads: consoleId => bridge.listDownloads(consoleId, { includeFiles: true }),
    checkHarmonyUpdate: consoleId => bridge.checkHarmonyUpdate(consoleId),
  };
}

function mountHarmonyShellDom() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const bridge = window.nomotoHarmonyShell;
  if (!bridge) return;
  const ctrl = createHarmonyShellController({ bridge });
  const $ = id => document.getElementById(id);

  const applyFold = () => {
    const mode = ctrl.syncFoldMode(window.innerWidth || 800);
    document.documentElement.dataset.foldMode = mode;
  };
  applyFold();
  window.addEventListener('resize', applyFold);

  const downloadsPopup = $('downloads-popup');
  const prefsPanel = $('device-prefs-panel');
  $('btn-downloads')?.addEventListener('click', () => {
    if (downloadsPopup) downloadsPopup.hidden = !downloadsPopup.hidden;
  });
  $('btn-downloads-close')?.addEventListener('click', () => {
    if (downloadsPopup) downloadsPopup.hidden = true;
  });
  $('btn-device-prefs')?.addEventListener('click', () => {
    if (prefsPanel) prefsPanel.hidden = !prefsPanel.hidden;
  });
  $('btn-prefs-close')?.addEventListener('click', () => {
    if (prefsPanel) prefsPanel.hidden = true;
  });
  $('btn-harmony-check-update')?.addEventListener('click', async () => {
    const statusEl = $('harmony-update-status');
    if (!statusEl) return;
    try {
      const res = await ctrl.checkHarmonyUpdate(bridge.getActiveConsoleId?.() || '');
      statusEl.textContent = res?.message || '当前为个人内部分发构建';
    } catch {
      statusEl.textContent = '当前为个人内部分发构建（暂未发布公开 harmony-v 版本）';
    }
  });
}

mountHarmonyShellDom();
