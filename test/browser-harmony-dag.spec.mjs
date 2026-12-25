// 华为 Pura X Max 鸿蒙壳：DAG 页工具栏（新建 DAG + 源码优化体检）、环顶圆点与滑动切换（不循环、到头回弹）、
// 串行任务链/源码体检进度与历史/已归档任务环迁入排序、运行详情放开与「‹ 返回 DAG」返回原条、常规网页零变化
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function runHarmonyDagSpec({ page, url, repoA, pageErrors }) {
  await page.setViewportSize({ width: 1264, height: 1848 });
  await page.goto(`${url}/?shell=harmony`);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();

  await page.evaluate(() => document.querySelector('.navigation [data-view="dag"]')?.click());
  await page.waitForFunction(() => document.querySelectorAll('#harmony-dag-stage [data-harmony-ring-dot]').length >= 2);
  // 扇区要等 DAG 详情异步到达后才渲染；同时等选中与未选中扇区就绪。
  await page.waitForFunction(() => {
    const segs = [...document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]')];
    return segs.some(s => s.classList.contains('selected')) && segs.some(s => !s.classList.contains('selected'));
  });

  // 1) 工具栏、去掉胶囊、环顶圆点与 n / N、页面不写「不循环」、RING_BULGE=12、查看运行详情贴右侧节点详情顶部
  const initial = await page.evaluate(() => {
    const isVisible = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
    const viewDag = document.getElementById('view-dag');
    const stage = document.getElementById('harmony-dag-stage');
    const dots = [...(stage?.querySelectorAll('[data-harmony-ring-dot]') || [])];
    const dotsBox = stage?.querySelector('[data-harmony-ring-dots]');
    const ringSvg = stage?.querySelector('.overview-ring-svg');
    const segs = [...(stage?.querySelectorAll('.ring-seg[data-ring-node]') || [])];
    const selected = segs.find(s => s.classList.contains('selected'));
    const unselected = segs.find(s => !s.classList.contains('selected'));
    const detailBtn = stage?.querySelector('[data-harmony-dag-open-detail]');
    const nodeHead = stage?.querySelector('.overview-node-head');
    const dotsRect = dotsBox?.getBoundingClientRect();
    const ringSvgRect = ringSvg?.getBoundingClientRect();
    const btnRect = detailBtn?.getBoundingClientRect();
    const headRect = nodeHead?.getBoundingClientRect();
    return {
      newDagVisible: isVisible(document.getElementById('dag-new')),
      auditBtnVisible: isVisible(document.getElementById('harmony-dag-source-audit')),
      auditBtnText: document.getElementById('harmony-dag-source-audit')?.textContent?.trim() || '',
      capsuleCount: viewDag?.querySelectorAll('[data-harmony-dag-capsule]').length || 0,
      hasCapsulesBar: Boolean(viewDag?.querySelector('.harmony-dag-capsules')),
      dotIds: dots.map(d => d.dataset.harmonyRingDot || ''),
      activeDotId: dots.find(d => d.classList.contains('active'))?.dataset.harmonyRingDot || '',
      counter: stage?.querySelector('.harmony-ring-counter')?.textContent?.trim() || '',
      dotsAboveRing: Boolean(dotsRect && ringSvgRect && dotsRect.bottom <= ringSvgRect.top + 8),
      mentionsNoLoop: (viewDag?.textContent || '').includes('不循环'),
      segCount: segs.length,
      bulgeDiff: selected && unselected ? Number(selected.getAttribute('stroke-width')) - Number(unselected.getAttribute('stroke-width')) : 0,
      detailBtnText: detailBtn?.textContent?.trim() || '',
      detailBtnAboveHead: Boolean(btnRect && headRect && btnRect.top <= headRect.top + 2),
      activeRunId: stage?.querySelector('[data-harmony-active-run]')?.dataset.harmonyActiveRun || '',
      hasSwipeHost: Boolean(stage?.querySelector('[data-harmony-ring-swipe]')),
    };
  });
  assert.equal(initial.newDagVisible, true, 'DAG 页工具栏应保留「新建 DAG（执行授权）」');
  assert.equal(initial.auditBtnVisible, true, 'DAG 页工具栏应有「源码优化体检」入口');
  assert.match(initial.auditBtnText, /源码优化体检/);
  assert.equal(initial.capsuleCount, 0, 'DAG 页不得再渲染切换胶囊');
  assert.equal(initial.hasCapsulesBar, false, 'DAG 页不得存在 .harmony-dag-capsules 容器');
  assert.equal(initial.dotIds.length, 2, '环顶应显示 2 个 DAG 指示圆点');
  assert.equal(initial.counter, '1 / 2', '环顶应显示「1 / 2」计数');
  assert.equal(initial.dotsAboveRing, true, '圆点与 n / N 应位于环顶');
  assert.equal(initial.mentionsNoLoop, false, '页面不得出现「不循环」字样');
  assert.equal(initial.bulgeDiff, 12, '选中扇区向外膨出宽度应精确等于 RING_BULGE=12');
  assert.equal(initial.detailBtnText, '查看运行详情 →', '节点详情顶部应提供「查看运行详情 →」');
  assert.equal(initial.detailBtnAboveHead, true, '「查看运行详情 →」应贴在节点详情顶部');
  assert.equal(initial.hasSwipeHost, true, '环区应支持水平滑动切换');

  // 2) 点击同一环内另一扇区：膨出扇区与紧邻下方的节点详情联动更新，且「查看运行详情 →」与滑动宿主不丢失
  const pickedNodeResult = await page.evaluate(() => {
    const targetSeg = [...document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]')].find(s => !s.classList.contains('selected'));
    const targetId = targetSeg?.dataset.ringNode || '';
    targetSeg?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const afterSeg = document.querySelector(`#harmony-dag-stage .ring-seg[data-ring-node="${CSS.escape(targetId)}"]`);
    const otherSeg = [...document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]')].find(s => s.dataset.ringNode !== targetId);
    const ringRect = document.querySelector('#harmony-dag-stage .overview-ring')?.getBoundingClientRect();
    const detailRect = document.querySelector('#harmony-dag-stage .overview-node')?.getBoundingClientRect();
    const detailBtn = document.querySelector('#harmony-dag-stage [data-harmony-dag-open-detail]');
    const nodeHead = document.querySelector('#harmony-dag-stage .overview-node-head');
    const btnRect = detailBtn?.getBoundingClientRect();
    const headRect = nodeHead?.getBoundingClientRect();
    return {
      isSelected: Boolean(afterSeg?.classList.contains('selected')),
      bulgeDiff: afterSeg && otherSeg ? Number(afterSeg.getAttribute('stroke-width')) - Number(otherSeg.getAttribute('stroke-width')) : 0,
      detailBelowRing: Boolean(ringRect && detailRect && detailRect.top >= ringRect.bottom - 4),
      detailBtnStillAtTop: Boolean(btnRect && headRect && btnRect.top <= headRect.top + 2),
      swipeStillPresent: Boolean(document.querySelector('#harmony-dag-stage [data-harmony-ring-swipe]')),
    };
  });
  assert.equal(pickedNodeResult.isSelected, true, '点击扇区后该扇区应进入膨出选中态');
  assert.equal(pickedNodeResult.bulgeDiff, 12, '新选中扇区膨出厚度应保持 RING_BULGE=12');
  assert.equal(pickedNodeResult.detailBelowRing, true, '外屏节点详情应紧邻圆环正下方展示');
  assert.equal(pickedNodeResult.detailBtnStillAtTop, true, '切换节点扇区后「查看运行详情 →」仍应贴在节点详情顶部');
  assert.equal(pickedNodeResult.swipeStillPresent, true, '切换节点扇区后环区滑动手势宿主仍应保留');

  // 3) 环上左右滑切换不循环、到头回弹，圆点点击也能切换
  const swipeResult = await page.evaluate(() => {
    const swipe = deltaX => {
      const target = document.querySelector('#harmony-dag-stage [data-harmony-ring-swipe]');
      if (!target) return null;
      const r = target.getBoundingClientRect();
      const x0 = r.left + r.width / 2;
      const y0 = r.top + r.height / 2;
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x0, clientY: y0, pointerId: 21, pointerType: 'touch' }));
      target.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x0 + deltaX, clientY: y0, pointerId: 21, pointerType: 'touch' }));
      const moveTransform = target.style.transform || '';
      const bounceEdge = target.dataset.harmonyRingBounce || '';
      target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x0 + deltaX, clientY: y0, pointerId: 21, pointerType: 'touch' }));
      return {
        moveTransform,
        bounceEdge,
        counter: document.querySelector('#harmony-dag-stage .harmony-ring-counter')?.textContent?.trim() || '',
        runId: document.querySelector('#harmony-dag-stage [data-harmony-active-run]')?.dataset.harmonyActiveRun || '',
        segCount: document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]').length,
      };
    };
    const atStartRight = swipe(90);
    const next = swipe(-90);
    const atEndLeft = swipe(-90);
    // 圆点点击切回第 1 条再切到第 2 条
    const dotsBefore = [...document.querySelectorAll('#harmony-dag-stage [data-harmony-ring-dot]')];
    dotsBefore[0]?.click();
    const afterDot0 = document.querySelector('#harmony-dag-stage .harmony-ring-counter')?.textContent?.trim() || '';
    const dotsAfter = [...document.querySelectorAll('#harmony-dag-stage [data-harmony-ring-dot]')];
    dotsAfter[1]?.click();
    const afterDot1 = {
      counter: document.querySelector('#harmony-dag-stage .harmony-ring-counter')?.textContent?.trim() || '',
      runId: document.querySelector('#harmony-dag-stage [data-harmony-active-run]')?.dataset.harmonyActiveRun || '',
    };
    return { atStartRight, next, atEndLeft, afterDot0, afterDot1 };
  });
  assert.equal(swipeResult.atStartRight?.counter, '1 / 2', '第一条继续右滑不循环');
  assert.equal(swipeResult.atStartRight?.runId, initial.activeRunId, '第一条右滑到头不应切到末尾 DAG');
  assert.match(swipeResult.atStartRight?.moveTransform || '', /translateX\(/, '到头继续滑应有回弹位移反馈');
  assert.equal(swipeResult.next?.counter, '2 / 2', '左滑应切换到下一条 DAG');
  assert.notEqual(swipeResult.next?.runId, initial.activeRunId, '左滑后主舞台应切到另一条在途 DAG');
  assert.notEqual(swipeResult.next?.segCount, initial.segCount, '切换不同节点数 DAG 后扇区数应即时变化');
  assert.equal(swipeResult.atEndLeft?.counter, '2 / 2', '最后一条继续左滑不循环');
  assert.equal(swipeResult.atEndLeft?.runId, swipeResult.next?.runId, '最后一条左滑到头不应绕回第一条');
  assert.equal(swipeResult.afterDot0, '1 / 2', '点击第 1 个圆点应切回 1 / 2');
  assert.equal(swipeResult.afterDot1.counter, '2 / 2', '点击第 2 个圆点应切到 2 / 2');

  // 4) 在第 2 条 DAG 点击「查看运行详情 →」进入复用网页运行详情视图，取消运行可见、其余写按钮隐藏，点「‹ 返回 DAG」回到原条
  const targetRunId = swipeResult.afterDot1.runId;
  await page.evaluate(() => document.querySelector('#harmony-dag-stage [data-harmony-dag-open-detail]')?.click());
  await page.waitForFunction(() => (
    document.getElementById('view-dag')?.dataset.harmonyRunDetail === '1'
    && Boolean(document.querySelector('#dag-detail [data-dag-cancel]'))
  ));

  const detailCheck = await page.evaluate(() => {
    const isVisible = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
    const detail = document.getElementById('dag-detail');
    const backBtn = document.querySelector('[data-harmony-dag-back="1"]');
    const sessionBackBar = document.getElementById('harmony-run-detail-backbar');
    // 校验鸿蒙壳隐藏运行详情中除取消运行外的写按钮（slot-release / slot-verify / dag-revive）
    const probeRelease = document.createElement('button');
    probeRelease.dataset.slotRelease = '1';
    const probeRevive = document.createElement('button');
    probeRevive.dataset.dagRevive = '1';
    const probeLabel = document.createElement('label');
    probeLabel.className = 'confirm-check';
    const probeVerify = document.createElement('input');
    probeVerify.type = 'checkbox';
    probeVerify.dataset.slotVerify = '1';
    probeLabel.append(probeVerify);
    detail?.append(probeRelease, probeRevive, probeLabel);
    const otherWriteHidden = (
      getComputedStyle(probeRelease).display === 'none'
      && getComputedStyle(probeRevive).display === 'none'
      && getComputedStyle(probeVerify).display === 'none'
      && getComputedStyle(probeLabel).display === 'none'
    );
    probeRelease.remove();
    probeRevive.remove();
    probeLabel.remove();
    return {
      stageHidden: !isVisible(document.getElementById('harmony-dag-stage')),
      detailVisible: isVisible(detail),
      detailRunId: detail?.querySelector('[data-dag-run]')?.dataset.dagRun || '',
      hasWaves: Boolean(detail?.querySelector('.waves-panel')),
      cancelVisible: isVisible(detail?.querySelector('[data-dag-cancel]')),
      backVisible: isVisible(backBtn),
      backText: backBtn?.textContent?.trim() || '',
      sessionBackHidden: !isVisible(sessionBackBar),
      otherWriteHidden,
    };
  });
  assert.equal(detailCheck.stageHidden, true, '进入运行详情后应隐藏 DAG 舞台');
  assert.equal(detailCheck.detailVisible, true, '运行详情页 #dag-detail 应可见');
  assert.equal(detailCheck.detailRunId, targetRunId, '运行详情页应展示当前选中的那条 DAG');
  assert.equal(detailCheck.hasWaves, true, '运行详情页应复用网页波次与节点视图');
  assert.equal(detailCheck.cancelVisible, true, '运行详情页应保留「取消运行」按钮');
  assert.equal(detailCheck.otherWriteHidden, true, '鸿蒙运行详情页应隐藏除取消运行外的其他写按钮');
  assert.equal(detailCheck.backVisible, true, '运行详情页应提供「‹ 返回 DAG」按钮');
  assert.equal(detailCheck.backText, '‹ 返回 DAG');
  assert.equal(detailCheck.sessionBackHidden, true, '从 DAG 页进入运行详情时不应同时显示「‹ 返回会话」条');

  await page.evaluate(() => document.querySelector('[data-harmony-dag-back="1"]')?.click());
  await page.waitForFunction(() => document.getElementById('view-dag')?.dataset.harmonyRunDetail !== '1');
  const returnedState = await page.evaluate(() => {
    const isVisible = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
    return {
      stageVisible: isVisible(document.getElementById('harmony-dag-stage')),
      runId: document.querySelector('#harmony-dag-stage [data-harmony-active-run]')?.dataset.harmonyActiveRun || '',
      counter: document.querySelector('#harmony-dag-stage .harmony-ring-counter')?.textContent?.trim() || '',
    };
  });
  assert.equal(returnedState.stageVisible, true, '点击「‹ 返回 DAG」后应恢复 DAG 舞台');
  assert.equal(returnedState.runId, targetRunId, '返回 DAG 页后应回到进入前的原那条 DAG');
  assert.equal(returnedState.counter, '2 / 2', '返回 DAG 页后计数应保持 2 / 2');

  // 5) 已归档任务环默认折叠，点击展开可见终态归档 DAG
  const archCheck = await page.evaluate(() => {
    const archToggle = document.querySelector('#harmony-dag-stage [data-harmony-dag-archive-toggle]');
    const archListBefore = document.querySelector('#harmony-dag-stage [data-harmony-dag-archive-list]')?.hidden;
    archToggle?.click();
    const archListEl = document.querySelector('#harmony-dag-stage [data-harmony-dag-archive-list]');
    return {
      collapsedInitially: archListBefore === true,
      expandedAfterClick: archListEl ? !archListEl.hidden : false,
      archText: archListEl?.textContent || '',
    };
  });
  assert.equal(archCheck.collapsedInitially, true, '底部已归档任务环默认应折叠');
  assert.equal(archCheck.expandedAfterClick, true, '点击已归档任务环折叠条应展开');
  assert.match(archCheck.archText, /mac-notify-reliability/, '已归档列表应显示终态归档 DAG');

  // 6) 串行任务链、源码体检进度与历史、已归档任务环在 DAG 页按顺序展示 + 工具栏启动体检提示「进度在 DAG 页」
  const serialHandler = route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      chains: [
        {
          sourceFile: 'demo-serial.json',
          project: repoA || '/tmp/demo',
          percent: 50,
          updatedAt: '2026-12-22T04:00:00Z',
          order: ['s1', 's2'],
          current: { id: 's2' },
          nodes: [
            { id: 's1', title: '串行步骤一', status: 'done', percent: 100 },
            { id: 's2', title: '串行步骤二', status: 'in_progress', percent: 40 },
          ],
        },
      ],
      dagRuns: [],
    }),
  });
  const auditHandler = route => {
    if (route.request().method() === 'POST') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, id: 'audit-started-1' }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        active: [
          {
            id: 'audit-active-1',
            project: repoA || '/tmp/demo',
            projectLabel: 'multiagent-autoloop',
            round: 1,
            maxRounds: 2,
            steps: [],
          },
        ],
        pendingCards: [],
        history: [
          {
            id: 'audit-hist-1',
            project: repoA || '/tmp/demo',
            projectLabel: 'multiagent-autoloop',
            approvalState: 'archived-silent',
            archivedSilent: true,
            reportedAt: '2026-12-22T03:00:00Z',
          },
        ],
      }),
    });
  };
  await page.route('**/api/serial-progress', serialHandler);
  await page.route('**/api/source-audits', auditHandler);
  try {
    await page.goto(`${url}/?shell=harmony`);
    await page.getByRole('heading', { name: '今天的自动化' }).waitFor();
    await page.evaluate(() => document.querySelector('.navigation [data-view="dag"]')?.click());
    await page.waitForFunction(() => (
      Boolean(document.querySelector('#harmony-dag-stage [data-harmony-serial-section="1"]'))
      && Boolean(document.querySelector('#harmony-dag-stage [data-harmony-audit-section="1"]'))
    ));

    const orderCheck = await page.evaluate(() => {
      const toolbar = document.querySelector('#view-dag .dag-toolbar')?.getBoundingClientRect();
      const mainStage = document.querySelector('#harmony-dag-stage .harmony-dag-main-stage')?.getBoundingClientRect();
      const serial = document.querySelector('#harmony-dag-stage [data-harmony-serial-section="1"]')?.getBoundingClientRect();
      const audit = document.querySelector('#harmony-dag-stage [data-harmony-audit-section="1"]')?.getBoundingClientRect();
      const archive = document.querySelector('#harmony-dag-stage .harmony-dag-archive')?.getBoundingClientRect();
      return {
        validRects: Boolean(toolbar && mainStage && serial && audit && archive),
        strictOrder: Boolean(toolbar && mainStage && serial && audit && archive
          && toolbar.top < mainStage.top
          && mainStage.top < serial.top
          && serial.top < audit.top
          && audit.top < archive.top),
        serialText: document.querySelector('#harmony-dag-stage [data-harmony-serial-section="1"]')?.textContent || '',
        auditText: document.querySelector('#harmony-dag-stage [data-harmony-audit-section="1"]')?.textContent || '',
      };
    });
    assert.equal(orderCheck.validRects, true, 'DAG 页应同时展示工具栏、在途 DAG 环、串行链、体检区与已归档区');
    assert.equal(orderCheck.strictOrder, true, 'DAG 页自上而下顺序应为：工具栏 → 在途 DAG 环 → 串行链 → 源码体检 → 已归档任务环');
    assert.match(orderCheck.serialText, /串行步骤一/, 'DAG 页应承接展示串行任务链');
    assert.match(orderCheck.auditText, /后台源码优化体检/, 'DAG 页应承接展示源码体检进度');
    assert.match(orderCheck.auditText, /查看最近源码体检历史/, 'DAG 页应承接展示源码体检历史');

    // 通过工具栏「🔍 源码优化体检」启动体检，提示文案改为「进度在 DAG 页」
    await page.evaluate(() => document.getElementById('harmony-dag-source-audit')?.click());
    await page.waitForFunction(() => Boolean(document.querySelector('#source-audit-dialog[open]')));
    await page.evaluate(() => document.getElementById('source-audit-submit')?.click());
    await page.waitForFunction(() => (document.getElementById('toast')?.textContent || '').includes('进度在 DAG 页'));
    const toastText = await page.evaluate(() => document.getElementById('toast')?.textContent?.trim() || '');
    assert.match(toastText, /进度在 DAG 页/, '鸿蒙壳启动源码优化体检后的提示应写明「进度在 DAG 页」');
  } finally {
    await page.unroute('**/api/serial-progress', serialHandler);
    await page.unroute('**/api/source-audits', auditHandler);
  }

  // 7) 内屏（2584×1828）布局核对：零横向溢出、圆点在环顶、节点详情在右侧、「查看运行详情 →」贴节点详情顶部
  await page.setViewportSize({ width: 2584, height: 1828 });
  await page.goto(`${url}/?shell=harmony`);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();
  await page.evaluate(() => document.querySelector('.navigation [data-view="dag"]')?.click());
  await page.waitForFunction(() => (
    document.querySelectorAll('#harmony-dag-stage [data-harmony-ring-dot]').length >= 2
    && document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]').length >= 2
  ));
  const innerCheck = await page.evaluate(() => {
    const ringRect = document.querySelector('#harmony-dag-stage .overview-ring')?.getBoundingClientRect();
    const detailRect = document.querySelector('#harmony-dag-stage .overview-node')?.getBoundingClientRect();
    const dotsRect = document.querySelector('#harmony-dag-stage [data-harmony-ring-dots]')?.getBoundingClientRect();
    const svgRect = document.querySelector('#harmony-dag-stage .overview-ring-svg')?.getBoundingClientRect();
    const btnRect = document.querySelector('#harmony-dag-stage [data-harmony-dag-open-detail]')?.getBoundingClientRect();
    const headRect = document.querySelector('#harmony-dag-stage .overview-node-head')?.getBoundingClientRect();
    return {
      noOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
      sideBySide: Boolean(ringRect && detailRect && detailRect.left >= ringRect.right - 8),
      dotsAboveRing: Boolean(dotsRect && svgRect && dotsRect.bottom <= svgRect.top + 8),
      btnAtTopOfDetail: Boolean(btnRect && headRect && btnRect.top <= headRect.top + 2),
    };
  });
  assert.equal(innerCheck.noOverflow, true, '内屏 DAG 页不得横向溢出');
  assert.equal(innerCheck.sideBySide, true, '内屏节点详情应位于进度环右侧');
  assert.equal(innerCheck.dotsAboveRing, true, '内屏圆点与 n / N 应位于环顶');
  assert.equal(innerCheck.btnAtTopOfDetail, true, '内屏「查看运行详情 →」应贴在右侧节点详情顶部');

  // 8) 常规网页（非鸿蒙壳）零变化
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/`);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();
  const desktopCheck = await page.evaluate(() => {
    const isVisible = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
    const stage = document.getElementById('harmony-dag-stage');
    return {
      shell: document.documentElement.dataset.shell || '',
      overviewAuditVisible: isVisible(document.getElementById('overview-source-audit')),
      stageHidden: !stage || stage.hidden === true,
      stageEmpty: !stage || stage.childElementCount === 0,
      dagAuditVisible: isVisible(document.getElementById('harmony-dag-source-audit')),
      dagBackVisible: isVisible(document.querySelector('[data-harmony-dag-back="1"]')),
    };
  });
  assert.equal(desktopCheck.shell, '', '常规网页不应设置 data-shell');
  assert.equal(desktopCheck.overviewAuditVisible, true, '常规网页总览「源码优化体检」入口保持原样');
  assert.equal(desktopCheck.stageHidden, true, '常规网页 #harmony-dag-stage 必须保持隐藏');
  assert.equal(desktopCheck.stageEmpty, true, '常规网页 #harmony-dag-stage 不得挂载内容');
  assert.equal(desktopCheck.dagAuditVisible, false, '常规网页 DAG 工具栏不得出现鸿蒙体检按钮');
  assert.equal(desktopCheck.dagBackVisible, false, '常规网页 DAG 工具栏不得出现鸿蒙返回按钮');

  assert.deepEqual(pageErrors, [], `浏览器运行期不得抛出未捕获异常：${pageErrors.join('; ')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { withHarmonyPuraEnv } = await import('./browser-harmony-pura.spec.mjs');
  await withHarmonyPuraEnv(runHarmonyDagSpec);
}
