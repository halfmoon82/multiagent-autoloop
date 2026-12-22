// 华为 Pura X Max 鸿蒙壳：DAG 页多活跃胶囊切换、RING_BULGE 扇区膨出环与已归档任务环折叠
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function runHarmonyDagSpec({ page, url, pageErrors }) {
  await page.setViewportSize({ width: 1264, height: 1848 });
  await page.goto(`${url}/?shell=harmony`);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();

  await page.evaluate(() => document.querySelector('.navigation [data-view="dag"]')?.click());
  await page.waitForFunction(() => document.querySelectorAll('#view-dag [data-harmony-dag-capsule]').length >= 2);
  // 胶囊来自 run 列表，扇区要等 DAG 详情异步到达后才渲染；只等胶囊会在详情未到时读到空环。
  await page.waitForFunction(() => {
    const segs = [...document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]')];
    return segs.some(s => s.classList.contains('selected')) && segs.some(s => !s.classList.contains('selected'));
  });

  const dagBeforeSwitch = await page.evaluate(() => {
    const capsules = [...document.querySelectorAll('#view-dag [data-harmony-dag-capsule]')];
    const segs = [...document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]')];
    const selected = segs.find(s => s.classList.contains('selected'));
    const unselected = segs.find(s => !s.classList.contains('selected'));
    return {
      capsuleIds: capsules.map(c => c.dataset.harmonyDagCapsule),
      activeCapsuleId: capsules.find(c => c.classList.contains('active'))?.dataset.harmonyDagCapsule || '',
      segCount: segs.length,
      bulgeDiff: selected && unselected ? Number(selected.getAttribute('stroke-width')) - Number(unselected.getAttribute('stroke-width')) : 0,
      detailText: document.querySelector('#harmony-dag-stage .overview-node')?.textContent || '',
    };
  });
  assert.ok(dagBeforeSwitch.capsuleIds.length >= 2, '应渲染至少 2 枚在途 DAG 切换胶囊');
  assert.equal(dagBeforeSwitch.bulgeDiff, 12, '选中扇区向外膨出宽度应精确等于 RING_BULGE=12');

  // 点击同一环内另一扇区：膨出扇区与紧邻下方的节点详情联动更新
  const pickedNodeResult = await page.evaluate(() => {
    const targetSeg = [...document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]')].find(s => !s.classList.contains('selected'));
    const targetId = targetSeg?.dataset.ringNode || '';
    targetSeg?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const afterSeg = document.querySelector(`#harmony-dag-stage .ring-seg[data-ring-node="${CSS.escape(targetId)}"]`);
    const otherSeg = [...document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]')].find(s => s.dataset.ringNode !== targetId);
    const ringRect = document.querySelector('#harmony-dag-stage .overview-ring')?.getBoundingClientRect();
    const detailRect = document.querySelector('#harmony-dag-stage .overview-node')?.getBoundingClientRect();
    return {
      targetId,
      isSelected: Boolean(afterSeg?.classList.contains('selected')),
      bulgeDiff: afterSeg && otherSeg ? Number(afterSeg.getAttribute('stroke-width')) - Number(otherSeg.getAttribute('stroke-width')) : 0,
      detailBelowRing: Boolean(ringRect && detailRect && detailRect.top >= ringRect.bottom - 4),
    };
  });
  assert.equal(pickedNodeResult.isSelected, true, '点击扇区后该扇区应进入膨出选中态');
  assert.equal(pickedNodeResult.bulgeDiff, 12, '新选中扇区膨出厚度应保持 RING_BULGE=12');
  assert.equal(pickedNodeResult.detailBelowRing, true, '外屏节点详情应紧邻圆环正下方展示');

  // 点击另一枚活跃 DAG 胶囊：原地秒切主舞台圆环与节点详情，且底部已归档任务环支持折叠展开
  const switchedDag = await page.evaluate(() => {
    const otherCap = [...document.querySelectorAll('#view-dag [data-harmony-dag-capsule]')].find(c => !c.classList.contains('active'));
    const nextRunId = otherCap?.dataset.harmonyDagCapsule || '';
    otherCap?.click();
    const archToggle = document.querySelector('#harmony-dag-stage [data-harmony-dag-archive-toggle]');
    const archListBefore = document.querySelector('#harmony-dag-stage [data-harmony-dag-archive-list]')?.hidden;
    archToggle?.click();
    const archListEl = document.querySelector('#harmony-dag-stage [data-harmony-dag-archive-list]');
    return {
      nextRunId,
      activeAfter: document.querySelector('#view-dag [data-harmony-dag-capsule].active')?.dataset.harmonyDagCapsule || '',
      stageRunId: document.querySelector('#harmony-dag-stage [data-harmony-active-run]')?.dataset.harmonyActiveRun || '',
      segCountAfter: document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]').length,
      archCollapsedInitially: archListBefore === true,
      archExpandedAfterClick: archListEl ? !archListEl.hidden : false,
      archText: archListEl?.textContent || '',
    };
  });
  assert.equal(switchedDag.activeAfter, switchedDag.nextRunId, '点击胶囊后应立即激活目标 DAG 胶囊');
  assert.equal(switchedDag.stageRunId, switchedDag.nextRunId, '主舞台圆环应原地秒切至目标在途 DAG');
  assert.notEqual(switchedDag.segCountAfter, dagBeforeSwitch.segCount, '切换不同节点数的活跃 DAG 后圆环扇区数应即时变化');
  assert.equal(switchedDag.archCollapsedInitially, true, '外屏底部已归档任务环默认应折叠');
  assert.equal(switchedDag.archExpandedAfterClick, true, '点击已归档任务环折叠条应展开历史归档项');
  assert.match(switchedDag.archText, /mac-notify-reliability/, '已归档列表应显示终态归档 DAG');
  assert.deepEqual(pageErrors, [], `浏览器运行期不得抛出未捕获异常：${pageErrors.join('; ')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { withHarmonyPuraEnv } = await import('./browser-harmony-pura.spec.mjs');
  await withHarmonyPuraEnv(runHarmonyDagSpec);
}
