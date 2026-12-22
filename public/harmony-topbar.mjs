// 鸿蒙壳顶栏、导航显隐与双面 √2:1 折叠态（html[data-shell="harmony"] 严格隔离）
export const isHarmonyShell = () => document.documentElement.dataset.shell === 'harmony';

export function initHarmonyShellFlag() {
  if (new URLSearchParams(location.search).get('shell') === 'harmony') {
    document.documentElement.dataset.shell = 'harmony';
  }
}

// Pura X Max 窗口折叠态（600vp 阈值）：兼容真机 vp 视口与 1264×1848 外屏 / 2584×1828 & 1828×2584 内屏物理像素仿真
export function computeHarmonyFoldMode() {
  const w = window.innerWidth || document.documentElement.clientWidth || 0;
  const h = window.innerHeight || document.documentElement.clientHeight || 0;
  const dpr = window.devicePixelRatio || 1;
  const vpWidth = (dpr < 2 && Math.max(w, h) >= 1800 && Math.min(w, h) >= 1200) ? (w / 3.04) : w;
  return vpWidth < 600 ? 'outer' : 'inner';
}

const isHarmonyTextField = node => !!node && node.matches?.('textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), [contenteditable=""], [contenteditable="true"]');

export function createHarmonyTopbar({ onSync } = {}) {
  function syncShell() {
    const harmony = isHarmonyShell();
    const dagNav = document.querySelector('.navigation [data-view="dag"]');
    if (dagNav) {
      dagNav.hidden = !harmony;
      dagNav.classList.toggle('nav-item', harmony);
      if (!harmony) { dagNav.classList.remove('active'); dagNav.removeAttribute('aria-current'); }
    }
    let fold = '';
    if (harmony) {
      // 鸿蒙端全界面隐藏并禁用自建 .voice-mic，统一由系统输入法提供语音
      document.querySelectorAll('.voice-mic').forEach(btn => { btn.hidden = true; btn.disabled = true; });
      fold = computeHarmonyFoldMode();
      if (document.documentElement.getAttribute('data-fold-mode') !== fold) {
        document.documentElement.setAttribute('data-fold-mode', fold);
      }
    } else if (document.documentElement.hasAttribute('data-fold-mode')) {
      document.documentElement.removeAttribute('data-fold-mode');
    }
    onSync?.({ harmony, fold });
  }

  function bindLifecycle() {
    syncShell();
    window.addEventListener('resize', () => syncShell());
    // 鸿蒙外屏：底部导航是 fixed。键盘压矮视口后它会盖住输入框，所以文本框聚焦时收起它，失焦后恢复。
    document.addEventListener('focusin', event => {
      if (!isHarmonyShell() || !isHarmonyTextField(event.target)) return;
      document.documentElement.setAttribute('data-keyboard-open', '1');
      // 键盘动画结束后视口才稳定，再把输入框滚进可视区。
      setTimeout(() => { if (document.activeElement === event.target) event.target.scrollIntoView?.({ block: 'center' }); }, 300);
    });
    document.addEventListener('focusout', () => {
      setTimeout(() => {
        if (!isHarmonyTextField(document.activeElement)) document.documentElement.removeAttribute('data-keyboard-open');
      }, 50);
    });
    new MutationObserver(() => syncShell()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-shell'] });
  }

  return { syncShell, bindLifecycle };
}