// 同步预置语言（CSP 禁内联脚本，故独立文件）：英文模式先隐藏页面，待 i18n.mjs 译完再显示，避免中文闪现。
try {
  if (localStorage.getItem('nomoto.lang') === 'en') {
    var root = document.documentElement;
    root.lang = 'en';
    root.classList.add('i18n-pending');
    setTimeout(function () { root.classList.remove('i18n-pending'); }, 1500);
  }
} catch (e) { /* 隐私模式：保持默认中文 */ }