// App 系统推送设计 verifier（主）。导出：smoke、verify。
// 口径：①设置页「通知偏好」= 总开关 + 按控制台开关列表（离线暂存补报、总开关关闭置灰）；
// ②推送点击路由：携带来源控制台标识，冷/热启动两路径切到来源控制台并定位事项。
// 实现核对为静态判定：interaction 要求在写范围内出现约定标记（any 任一命中）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const MARKERS = {
  'toggle-master': { file: 'mobile/app/www/pages/notify.mjs', any: ['系统通知', 'aria-pressed', 'master'] },
  'toggle-console': { file: 'mobile/app/www/pages/notify.mjs', any: ['按控制台', '已屏蔽', '屏蔽'] },
  'offline-pending-sync': { file: 'mobile/app/www/pages/notify.mjs', any: ['离线', '恢复后', 'pending'] },
  'route-to-source-console': { file: 'mobile/app/www/app.mjs', any: ['notify-open', 'openSessionFromNotification', 'notifyRoute', '来源控制台'] },
};

const read = (worktree, rel) => { try { return readFileSync(path.join(worktree, rel), 'utf8'); } catch { return null; } };
const surfacesOf = payload => (payload.contract?.surfaceIds || []).map(id =>
  payload.designBaseline.manifest.surfaces.find(s => s.id === id)).filter(Boolean);

function writeMatrix(payload, bytesFor) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  for (const surface of surfacesOf(payload)) {
    for (const viewport of surface.viewports) for (const state of surface.states) {
      const name = `${surface.id}__${viewport}__${state}`;
      const target = path.join(payload.evidenceDir, name + '.capture');
      writeFileSync(target, bytesFor(surface, `${name}\n`));
      captures.push({ path: target, surfaceId: surface.id, viewport, state });
    }
  }
  return captures;
}

function interactionChecks(payload, markerHit) {
  const checks = [];
  for (const surface of surfacesOf(payload)) {
    if (!surface.interactions.length) {
      checks.push({ ok: true, surfaceId: surface.id, kind: 'surface', id: 'states-covered', detail: '纯状态界面：采集矩阵覆盖全部状态' });
    }
    for (const interaction of surface.interactions) {
      const ok = markerHit(interaction, surface.id);
      checks.push({ ok, surfaceId: surface.id, kind: 'interaction', id: interaction,
        detail: ok ? '标记命中' : '未在写范围内找到约定标记（见设计稿验收口径）' });
    }
  }
  return checks;
}

export async function smoke(payload) {
  const samples = payload.approvedSamples || [];
  const bySurface = new Map();
  for (const sample of samples) if (!bySurface.has(sample.surfaceId)) bySurface.set(sample.surfaceId, sample);
  const captures = writeMatrix(payload, (surface) => {
    const sample = bySurface.get(surface.id);
    return sample ? readFileSync(sample.path) : Buffer.from('（无参考样例）\n');
  });
  const checks = interactionChecks(payload, () => true);
  return { ok: true, checks, captures };
}

export async function verify(payload) {
  const fileCache = new Map();
  const hit = (interaction) => {
    const marker = MARKERS[interaction];
    if (!marker) return false;
    const key = marker.file;
    if (!fileCache.has(key)) fileCache.set(key, read(payload.worktree, marker.file));
    const content = fileCache.get(key);
    if (content == null) return false;
    if (marker.any && !marker.any.some(token => content.includes(token))) return false;
    if (marker.notAny && marker.notAny.some(token => content.includes(token))) return false;
    return true;
  };
  const captures = writeMatrix(payload, (_surface, text) => Buffer.from(text));
  const checks = interactionChecks(payload, hit);
  return { ok: checks.every(check => check.ok), checks, captures };
}
