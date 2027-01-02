import { t, i18nTable } from './i18n.mjs';
// 网页版语音输入的 DOM 层：事件委托处理所有 button.voice-mic，同一时间只允许一个输入框在录音。
// 文字只写入目标输入框（光标处插入并触发 input 事件以保存草稿/自动增高），永不自动发送。
import { createWebVoice, browserDeps, insertAtCursor, VOICE_MAX_SECONDS } from './voice-input.mjs';

const ICON = { idle: '🎤', checking: '…', recording: '■', transcribing: '…' };
const LABEL = i18nTable({ idle: '语音输入', checking: '正在检查语音环境', recording: '停止录音', transcribing: '正在转写' });

function targetOf(button, doc) {
  if (button.dataset.voiceTarget) return doc.getElementById(button.dataset.voiceTarget);
  return button.closest('form')?.querySelector('textarea') || null;
}

export function mountVoiceUi({ document: doc = document, window: win = window, deps = browserDeps() } = {}) {
  let activeButton = null;
  let activeTarget = null;
  let locator = null;       // 输入框被刷新重建后的重新定位方式
  let seconds = 0;
  let ticker = null;
  let voice = null;

  const hintOf = button => {
    const host = button.closest('.session-composer-tools, .text-answer, .voice-row') || button.parentElement;
    let node = host.parentElement?.querySelector(':scope > .voice-hint') || host.querySelector(':scope > .voice-hint');
    if (!node) {
      node = doc.createElement('div');
      node.className = 'voice-hint'; node.setAttribute('role', 'status');
      node.hidden = true;
      host.after(node);
    }
    return node;
  };
  const showHint = (button, message, kind = 'warn') => {
    const node = hintOf(button);
    node.textContent = '';
    node.className = `voice-hint ${kind}`;
    node.append(doc.createTextNode(message));
    if (kind !== 'info') {
      const close = doc.createElement('button');
      close.type = 'button'; close.className = 'voice-hint-close'; close.textContent = t('关闭'); close.setAttribute('aria-label', t('关闭提示'));
      close.addEventListener('click', () => { node.hidden = true; });
      node.append(close);
    }
    node.hidden = false;
  };
  const clearHint = button => { const node = hintOf(button); node.hidden = true; node.textContent = ''; };

  const statusOf = button => {
    let node = button.nextElementSibling?.classList?.contains('voice-status') ? button.nextElementSibling : null;
    if (!node) { node = doc.createElement('span'); node.className = 'voice-status'; node.setAttribute('aria-live', 'polite'); button.after(node); }
    return node;
  };
  const pad = n => String(n).padStart(2, '0');
  // 只在值变化时写 DOM：paint 由 MutationObserver 触发，重复写同值也会产生新的 mutation，导致死循环。
  const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  const setAttr = (node, name, value) => { if (node.getAttribute(name) !== value) node.setAttribute(name, value); };

  function paint() {
    const state = voice?.state || 'idle';
    if (state !== 'idle' && activeButton && !activeButton.isConnected && locator) {
      activeButton = currentTarget()?.closest('form')?.querySelector('button.voice-mic') || activeButton;
    }
    for (const button of doc.querySelectorAll('button.voice-mic')) {
      const mine = state !== 'idle' && button === activeButton;
      const show = mine ? state : 'idle';
      setText(button, ICON[show]);
      setAttr(button, 'aria-label', LABEL[show]);
      if (button.title !== LABEL[show]) button.title = LABEL[show];
      const rec = show === 'recording'; const busy = show === 'checking' || show === 'transcribing';
      if (button.classList.contains('rec') !== rec) button.classList.toggle('rec', rec);
      if (button.classList.contains('busy') !== busy) button.classList.toggle('busy', busy);
      setAttr(button, 'aria-pressed', rec ? 'true' : 'false');
      const locked = state !== 'idle' && !mine; // 其他输入框的按钮在录音期间不可用
      if (button.disabled !== locked) button.disabled = locked;
      const status = button.nextElementSibling?.classList?.contains('voice-status') ? button.nextElementSibling : null;
      if (mine && show === 'recording') setText(statusOf(button), t('● 录音中 {0}:{1} / 最长 {2} 秒', pad(Math.floor(seconds / 60)), pad(seconds % 60), VOICE_MAX_SECONDS));
      else if (mine && show === 'transcribing') setText(statusOf(button), t('转写中…'));
      else if (status) setText(status, '');
    }
  }

  function currentTarget() {
    if (activeTarget?.isConnected) return activeTarget;
    const found = locator ? locator() : null;
    return found?.isConnected ? found : null;
  }

  function insert(text) {
    const target = currentTarget();
    if (!target) return false;
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? start;
    const next = insertAtCursor(target.value, start, end, text);
    target.value = next.value;
    try { target.setSelectionRange(next.cursor, next.cursor); } catch { /* 不可聚焦时忽略 */ }
    target.dispatchEvent(new win.Event('input', { bubbles: true }));
    target.focus?.();
    return true;
  }

  function build() {
    return createWebVoice({
      isSecureContext: win.isSecureContext,
      mediaDevices: win.navigator?.mediaDevices,
      MediaRecorderCtor: typeof win.MediaRecorder === 'function' ? win.MediaRecorder : null,
      fetchStatus: deps.fetchStatus, upload: deps.upload,
      onState: (state, detail) => {
        clearInterval(ticker); ticker = null;
        if (state === 'recording') { seconds = 0; ticker = setInterval(() => { seconds += 1; paint(); }, 1000); }
        if (state === 'error' && activeButton) {
          const button = activeButton.isConnected ? activeButton : doc.querySelector('button.voice-mic');
          if (button) showHint(button, detail?.message || t('语音输入失败，请重试。'), 'bad');
        }
        if (state === 'idle' || state === 'error') { paint(); if (state === 'error') { activeButton = null; } return; }
        paint();
      },
      onText: text => {
        if (!insert(text) && activeButton?.isConnected) showHint(activeButton, t('输入框已刷新，识别结果未能写入，请重新录一次。'), 'warn');
      },
    });
  }

  doc.addEventListener('click', async event => {
    const button = event.target.closest?.('button.voice-mic');
    if (!button) return;
    event.preventDefault();
    voice ||= build();
    if (voice.state !== 'idle' && button !== activeButton) return;
    if (voice.state === 'idle') {
      activeButton = button;
      activeTarget = targetOf(button, doc);
      const session = button.closest('[data-session]')?.dataset.session;
      locator = session ? () => doc.querySelector(`[data-session="${CSS.escape(session)}"] textarea[name="message"]`) : null;
      clearHint(button);
    }
    await voice.toggle();
  });

  // 录音中切走页面：丢弃，不上传，释放麦克风。
  const cancel = () => { if (voice && voice.state !== 'idle') { voice.cancel(); activeButton = null; paint(); } };
  doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'hidden') cancel(); });
  win.addEventListener('pagehide', cancel);
  // 列表刷新会重建按钮：重绘一次，录音状态不丢。
  new win.MutationObserver(() => { if (voice && voice.state !== 'idle') paint(); }).observe(doc.body, { childList: true, subtree: true });
  paint();
  return { cancel };
}
