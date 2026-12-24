// 华为 Pura X Max 鸿蒙壳：顶栏、折叠态导航（外屏 5 栏 / 内屏 54px 7 栏）与常规桌面页零回归
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function runHarmonyTopbarSpec({ page, url, assertNoOverflow, pageErrors }) {
  await page.addInitScript(() => {
    window.topbarActions = [];
    window.topbarState = {
      activeConsoleId: 'home',
      tabs: [{ consoleId: 'home', title: '家里很长的 Mac Studio 控制台名称' }, { consoleId: 'office', title: '公司主力机' }],
      routeState: 'custom-domain', offline: false, notificationEnabled: true, fontScale: 1,
    };
    window.nomotoHarmonyNative = {
      topbarState: async () => window.topbarState,
      topbarAction: async (action, consoleId) => {
        window.topbarActions.push({ action, consoleId });
        return { ok: true };
      },
    };
  });
  // ① 外屏与 <600vp 分屏窄窗（?shell=harmony @ 1264×1848 与 440×640）
  await page.setViewportSize({ width: 1264, height: 1848 });
  await page.goto(`${url}/?shell=harmony`);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();

  for (const width of [416, 850]) {
    await page.setViewportSize({ width, height: 608 });
    await page.waitForFunction(() => document.querySelector('#connection')?.textContent === '自有域名');
    const layout = await page.evaluate(() => {
      const bar = document.querySelector('.topbar');
      const hidden = selector => !document.querySelector(selector)?.getClientRects().length;
      const summary = document.querySelector('#summary');
      const consoleSelect = document.querySelector('#harmony-console-select');
      const count = document.getElementById('manage-projects-count');
      const clear = document.getElementById('clear-project-filter');
      const original = { count: count.textContent, hidden: clear.hidden };
      count.textContent = '（99）';
      clear.hidden = false;
      const result = {
        height: bar.getBoundingClientRect().height,
        fits: bar.scrollWidth <= bar.clientWidth,
        overflow: getComputedStyle(bar).overflowX,
        hidden: ['#new-project-entry', '.device-entry', 'section[aria-labelledby="progress-title"]'].every(hidden),
        brand: ['.brand-text', '.brand-powered', '.brand-star'].every(selector => !hidden(selector)),
        addOption: consoleSelect?.lastElementChild?.textContent,
        note: [...summary.querySelectorAll('.metric')].find(el => el.querySelector('.metric-label')?.textContent === '今日完成')?.querySelector('.metric-note')?.textContent,
        spending: summary.previousElementSibling?.textContent,
        notificationAbsent: !document.querySelector('[data-harmony-topbar-action="notification"]'),
      };
      count.textContent = original.count;
      clear.hidden = original.hidden;
      return result;
    });
    assert.equal(layout.height, 57);
    assert.equal(layout.fits, width === 850, `顶栏宽度 ${width}`);
    assert.equal(layout.overflow, 'auto');
    assert.equal(layout.hidden, true);
    assert.equal(layout.brand, true);
    assert.equal(layout.addOption, '＋ 添加控制台');
    assert.equal(layout.note, '今天已完成的轮次');
    assert.match(layout.spending, /今日费用.+Token/);
    assert.equal(layout.notificationAbsent, true, '手机顶栏不要通知按钮');
  }
  await page.setViewportSize({ width: 850, height: 608 });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-fold-mode') === 'inner');
  const innerBrandLayout = await page.evaluate(() => {
    const a = document.querySelector('.brand').getBoundingClientRect();
    const b = document.querySelector('.brand-credit').getBoundingClientRect();
    const c = document.querySelector('.header-actions').getBoundingClientRect();
    return {
      sameRow: Math.abs((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2) < 4,
      noOverlap: a.right <= b.left + 1 && b.right <= c.left + 1,
      order: a.left < b.left && b.left < c.left,
    };
  });
  assert.deepEqual(innerBrandLayout, { sameRow: true, noOverlap: true, order: true }, '内屏品牌 Logo/NoMoTo 与 powered by 平铺一行、不上下重叠');
  await page.setViewportSize({ width: 440, height: 640 });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-fold-mode') === 'outer');
  const outerStacked = await page.evaluate(() => {
    const a = document.querySelector('.brand').getBoundingClientRect();
    const b = document.querySelector('.brand-credit').getBoundingClientRect();
    return b.top >= a.bottom - 2;
  });
  assert.equal(outerStacked, true, '外屏仍保持两层叠放不变');
  await page.setViewportSize({ width: 850, height: 608 });
  await page.waitForTimeout(100);
  await page.setViewportSize({ width: 850, height: 608 });
  await page.waitForTimeout(100);
  const settingsVisibleAt740 = await page.evaluate(() => {
    const b = document.querySelector('[data-harmony-topbar-action="settings"]');
    const r = b.getBoundingClientRect();
    return !b.disabled && r.left >= 0 && r.right <= window.innerWidth;
  });
  assert.equal(settingsVisibleAt740, true, '内屏标准 850vp 宽度下设置按钮必须完整露在屏幕内');
  await page.evaluate(() => { document.querySelector('.topbar').scrollLeft = 0; });
  await page.evaluate(() => { document.querySelector('#connection').click(); });
  await page.waitForFunction(() => !document.getElementById('harmony-conn-help')?.hidden);
  assert.match(await page.locator('#harmony-conn-help').innerText(), /经官方中转/);
  await page.evaluate(() => { document.querySelector('#connection').click(); });
  await page.waitForFunction(() => document.getElementById('harmony-conn-help')?.hidden === true);
  await page.setViewportSize({ width: 416, height: 608 });
  await page.evaluate(() => { document.querySelector('.topbar').scrollLeft = 220; });
  await page.waitForFunction(() => document.querySelector('.topbar').scrollLeft > 0);
  const scrollLeft = await page.evaluate(() => document.querySelector('.topbar').scrollLeft);
  await page.waitForTimeout(2200);
  assert.equal(await page.evaluate(() => document.querySelector('.topbar').scrollLeft), scrollLeft, '状态轮询不得自动移动顶栏');
  await page.setViewportSize({ width: 850, height: 608 });
  await page.evaluate(() => {
    const select = document.querySelector('#harmony-console-select');
    select.value = 'office';
    select.dispatchEvent(new Event('change'));
  });
  await page.waitForFunction(() => window.topbarActions.some(item => item.action === 'switch-console' && item.consoleId === 'office'));
  await page.evaluate(() => {
    const select = document.querySelector('#harmony-console-select');
    select.value = select.lastElementChild.value;
    select.dispatchEvent(new Event('change'));
    for (const action of ['downloads', 'settings']) document.querySelector(`[data-harmony-topbar-action="${action}"]`).click();
  });
  await page.waitForFunction(() => ['add-console', 'downloads', 'settings'].every(action => window.topbarActions.some(item => item.action === action)));
  assert.equal(await page.evaluate(() => window.topbarActions.some(item => item.action === 'notification')), false);
  for (const [routeState, offline, text] of [['p2p', false, '点对点'], ['relay', false, '官方中转'], ['', false, '在线'], ['offline', true, '已断开']]) {
    await page.evaluate(({ routeState, offline }) => Object.assign(window.topbarState, { routeState, offline }), { routeState, offline });
    await page.waitForFunction(text => document.querySelector('#connection')?.textContent === text, text);
  }
  await page.evaluate(() => Object.assign(window.topbarState, { routeState: 'custom-domain', offline: false }));
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent === '自有域名');
  const reconnecting = await page.evaluate(async () => {
    const connection = document.querySelector('#connection');
    connection.className = 'connection offline';
    connection.replaceChildren(document.createElement('span'), document.createTextNode('正在重连'));
    await Promise.resolve();
    return { text: connection.textContent, status: connection.dataset.harmonyStatus };
  });
  assert.deepEqual(reconnecting, { text: '重连中', status: 'reconnecting' });

  for (const vp of [{ width: 1264, height: 1848, label: 'outer-1264x1848' }, { width: 440, height: 640, label: 'split-440x640' }]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForFunction(() => document.documentElement.getAttribute('data-fold-mode') === 'outer');
    const outerMeta = await page.evaluate(() => {
      const html = document.documentElement;
      const isVisible = el => {
        if (!el || el.hidden) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const navButtons = [...document.querySelectorAll('.navigation [data-view]')].filter(isVisible);
      const visibleMics = [...document.querySelectorAll('.voice-mic')].filter(isVisible);
      const navRect = document.querySelector('.navigation')?.getBoundingClientRect();
      return {
        shell: html.dataset.shell,
        foldMode: html.dataset.foldMode,
        visibleViews: navButtons.map(btn => btn.dataset.view),
        visibleLabels: navButtons.map(btn => btn.textContent.replace(/\s+/g, ' ').trim()),
        visibleMicCount: visibleMics.length,
        navBottomAnchored: Boolean(navRect && Math.abs(navRect.bottom - window.innerHeight) <= 2),
      };
    });
    assert.equal(outerMeta.shell, 'harmony', `${vp.label}: data-shell 应为 harmony`);
    assert.equal(outerMeta.foldMode, 'outer', `${vp.label}: data-fold-mode 应为 outer`);
    assert.deepEqual(outerMeta.visibleViews, ['overview', 'sessions', 'dag', 'cards', 'admin'], `${vp.label}: 外屏底栏应固定精简为 5 栏`);
    assert.equal(outerMeta.visibleLabels.some(t => t.includes('产物')), false, `${vp.label}: 不得存在独立产物主导航 Tab`);
    assert.equal(outerMeta.visibleMicCount, 0, `${vp.label}: 鸿蒙端全界面必须零可见 .voice-mic`);
    assert.equal(outerMeta.navBottomAnchored, true, `${vp.label}: 外屏 5 栏导航应固定于底部`);
    await assertNoOverflow(vp.label);
  }

  // ② 内屏 54px 竖向 7 工作区图标轨（2584×1828 与 1828×2584）
  for (const vp of [{ width: 2584, height: 1828, label: 'inner-topbar-2584x1828' }, { width: 1828, height: 2584, label: 'inner-topbar-1828x2584' }]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForFunction(() => document.documentElement.getAttribute('data-fold-mode') === 'inner');
    const innerNav = await page.evaluate(() => {
      const isVisible = el => {
        if (!el || el.hidden) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const nav = document.querySelector('.navigation');
      const navRect = nav?.getBoundingClientRect();
      const navItems = [...document.querySelectorAll('.navigation [data-view]')].filter(isVisible);
      return {
        foldMode: document.documentElement.dataset.foldMode,
        navWidth: Math.round(navRect?.width || 0),
        navLeft: Math.round(navRect?.left ?? -1),
        visibleViews: navItems.map(b => b.dataset.view),
        consoleInNav: Boolean(nav?.contains(document.querySelector('#harmony-console-select'))),
      };
    });
    assert.equal(innerNav.foldMode, 'inner', `${vp.label}: data-fold-mode 应为 inner`);
    assert.equal(innerNav.navWidth, 54, `${vp.label}: 内屏左侧竖向图标轨定宽应为 54px`);
    assert.equal(innerNav.navLeft, 0, `${vp.label}: 内屏竖向图标轨应贴左展示`);
    assert.equal(innerNav.consoleInNav, true, `${vp.label}: 控制台切换应放进原有深绿色导航栏`);
    assert.equal(innerNav.visibleViews.length, 7, `${vp.label}: 内屏竖轨应完整承载 7 大工作区`);
    for (const expected of ['overview', 'sessions', 'dag', 'runs', 'rules', 'cards', 'admin']) {
      assert.equal(innerNav.visibleViews.includes(expected), true, `${vp.label}: 内屏竖轨缺少工作区 ${expected}`);
    }
    await assertNoOverflow(vp.label);
  }

  // ③ 无 ?shell=harmony 的默认桌面页面 100% 零回归（1440×900）
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();
  await page.waitForFunction(() => document.querySelector('#summary .metric-note'));
  assert.equal(await page.evaluate(() => Boolean(document.querySelector('#harmony-console-select'))), false);
  assert.equal(await page.evaluate(() => Boolean(document.querySelector('section[aria-labelledby="progress-title"]').getClientRects().length)), true);
  assert.match(await page.evaluate(() => document.querySelector('#summary').textContent), /输入与输出合计.+Token · 今日费用/);
  await page.evaluate(() => {
    document.querySelector('.navigation .nav-item[data-view="sessions"]')?.click();
  });
  await page.waitForFunction(() => Boolean(document.querySelector('#session-workspace textarea[name="message"]')));
  const baselineDesktop = await page.evaluate(() => {
    const isVisible = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0);
    return {
      shell: document.documentElement.dataset.shell || '',
      foldMode: document.documentElement.dataset.foldMode || '',
      navTexts: [...document.querySelectorAll('.navigation .nav-item')].map(n => n.innerText.replace(/\s+\d+$/, '').replace(/\s+/g, ' ').trim()),
      dagNavHidden: document.querySelector('.navigation [data-view="dag"]')?.hidden !== false,
      visibleMicCount: [...document.querySelectorAll('#session-workspace button.voice-mic')].filter(isVisible).length,
    };
  });
  assert.equal(baselineDesktop.shell, '', '常规桌面页不得带 data-shell');
  assert.equal(baselineDesktop.foldMode, '', '常规桌面页不得带 data-fold-mode');
  assert.deepEqual(baselineDesktop.navTexts, ['总览', '调度规则', '会话管理', '执行轮次', '待我处理', '管理后台'], '常规桌面页必须保持 6 项基线导航零变化');
  assert.equal(baselineDesktop.dagNavHidden, true, '常规桌面页不得显示鸿蒙专属 DAG 顶级导航项');
  assert.ok(baselineDesktop.visibleMicCount >= 1, '常规桌面页会话输入栏必须原样保留可见 .voice-mic');
  await page.evaluate(() => {
    const input = document.querySelector('#session-workspace textarea[name="message"]');
    input.focus(); input.value = 'desktop Enter focus regression';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('#session-workspace')?.textContent.includes('收到：desktop Enter focus regression'));
  assert.equal(await page.evaluate(async () => {
    await (await import('/app.mjs')).refreshSessions({ force: true });
    return document.activeElement === document.querySelector('#session-workspace textarea[name="message"]');
  }), true, 'desktop Enter send retains focus through polling');
  await page.keyboard.type('continued typing');
  assert.equal(await page.locator('#session-workspace textarea[name="message"]').inputValue(), 'continued typing', 'desktop users can continue typing without clicking again');
  assert.deepEqual(pageErrors, [], `浏览器运行期不得抛出未捕获异常：${pageErrors.join('; ')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { withHarmonyPuraEnv } = await import('./browser-harmony-pura.spec.mjs');
  await withHarmonyPuraEnv(runHarmonyTopbarSpec);
}
