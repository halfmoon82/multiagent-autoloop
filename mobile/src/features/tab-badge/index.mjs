// 待办 Tab 角标渲染（issue #452）：只负责把 core 页推送的开放待办计数画到底部 Tab 栏的角标挂点上。
// 数据源是待办页既有拉取节奏（core 页 renderCurrent → hooks.tabs.setTodoBadge），
// 本模块不自己拉数据、不新增轮询，也不依赖将被移除的通知轮询桥（#451 衔接）。
import { formatTabBadge } from './contract.mjs';

export const TODO_BADGE_SELECTOR = '[data-tab-badge="todos"]';

// tabBar：底部 Tab 栏容器（index.html #tab-bar）。缺挂点（Node 边界/旧壳）降级为空操作，不抛错。
export function mountTabBadge(tabBar) {
  const badge = tabBar?.querySelector?.(TODO_BADGE_SELECTOR) || null;
  return {
    setTodoBadge(count) {
      if (!badge) return;
      const text = formatTabBadge(count);
      badge.textContent = text;
      badge.hidden = text === '';
    },
  };
}
