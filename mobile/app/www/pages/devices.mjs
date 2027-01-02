// 设备页面接缝：展示本机绑定信息与同步状态（只读，仅本机设备；解除他人设备不在移动端开放）。
// 所有文本用 textContent 渲染；同步失败保留上次已显示内容并给出可读提示。
import { t, onLangChange } from '../i18n.mjs';
const loadViewModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/device-sync/index.mjs');

export { loadViewModel };

/** 页面挂载点。ctx 含 client / state / hooks。 */
export function mount(ctx) {
  if (typeof document === 'undefined') return;
  const host = document.getElementById('page-devices');
  if (!host) return;
  const make = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const banner = make('div', 'devices-banner');
  const list = make('div', 'devices-info');
  const title = make('h2', 'devices-title');
  const refresh = make('button', 'devices-refresh');
  refresh.type = 'button';
  host.replaceChildren(title, banner, list, refresh);

  let model = null;
  let syncClient = null;
  let last = null;
  let lastError = null;
  const render = error => {
    lastError = error;
    const view = model.buildDeviceView(last, error);
    banner.textContent = view.kind === 'stale' ? t('同步暂不可用，已保留上次一致状态（版本 {0}），请稍后重试', view.revision) : t('同步正常');
    banner.dataset.kind = view.kind;
    list.replaceChildren(...view.rows.map(([label, value], index) => {
      const row = make('div', 'devices-row');
      row.append(make('span', 'devices-label', t(label)), make('span', 'devices-value', index === 2 ? t(value) : value));
      return row;
    }));
  };
  async function load() {
    try {
      model = model || await loadViewModel();
      if (!model) return;
      syncClient = syncClient || model.createDeviceSyncClient(ctx.client);
      last = await syncClient.fetchSync();
      render(null);
    } catch (error) {
      if (model) render(error); // 保留上次一致状态并提示
      else banner.textContent = String(error?.message || t('同步暂不可用'));
    }
  }
  refresh.addEventListener('click', () => { void load(); });
  const renderLanguage = () => {
    title.textContent = t('本机设备与同步');
    refresh.textContent = t('刷新同步状态');
    if (model) render(lastError);
  };
  onLangChange(renderLanguage);
  renderLanguage();
  void load();
}
