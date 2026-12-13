// 控制台合批（#962 刷新兜底 + #842 复制框 + #975 App 连不上页）设计 verifier（主）。导出：smoke（批准样例模式）、verify（实现核对模式）。
// 口径：①右上角刷新按钮点击有「刷新中」反馈与防重复、重拉当前视图数据、失败/超时整页重新加载；②Agent 回复独立文本块显示复制框，完整复制原文，失败如实提示；③App 连不上页立即重试有可见反馈且必发探测、提供切换控制台入口；④App 去除深色硬编码色改浅色主题、文字对比度 ≥4.5:1。
// 实现核对为静态判定：interaction 要求在写范围内出现约定标记（any 任一命中）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const MARKERS = {
  'click-shows-refreshing': { file: 'public/app.mjs', any: ['刷新中'] },
  'reload-current-view': { file: 'public/app.mjs', any: ['manualRefresh', 'refreshCurrentView', 'currentViewRefresh'] },
  'success-toast-time': { file: 'public/app.mjs', any: ['已刷新'] },
  'fallback-page-reload': { file: 'public/app.mjs', any: ['location.reload'] },
  'copy-block-web': { file: 'public/views.mjs', any: ['copy-block'] },
  'copy-block-app': { file: 'mobile/app/www/pages/sessions.mjs', any: ['copy-block'] },
  'copy-full-text': { file: 'mobile/src/features/passphrase/index.mjs', any: ['copyBlock', 'codeBlock', 'splitCopyBlocks'] },
  'app-retry-feedback': { file: 'mobile/app/www/app.mjs', any: ['正在重试'] },
  'app-retry-always-probes': { file: 'mobile/app/www/shell.mjs', any: ['forceProbe', 'manualRetry({', 'force: true'] },
  'app-reconnect-switch-console': { file: 'mobile/app/www/app.mjs', any: ['reconnect-switch'] },
  'challenge-steps-light': { file: 'mobile/app/www/pages/sessions.css', any: ['sessions-challenge-step.now'] },
  'notify-light-tokens': { file: 'mobile/app/www/pages/notify.css', any: ['var(--card)', 'var(--line)'] },
  'copy-failure-feedback': { file: 'public/views.mjs', any: ['copy-block-failed', 'copyBlockFailed'] },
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
    if (!fileCache.has(marker.file)) fileCache.set(marker.file, read(payload.worktree, marker.file));
    const content = fileCache.get(marker.file);
    if (content == null) return false;
    return marker.any.some(token => content.includes(token));
  };
  const results = new Map();
  const checks = interactionChecks(payload, (interaction) => { const ok = hit(interaction); results.set(interaction, ok); return ok; });
  const captures = writeMatrix(payload, (surface, head) => {
    const lines = [head.trimEnd(), `surface=${surface.id} 核对摘要`];
    for (const interaction of surface.interactions) lines.push(`- ${interaction}: ${results.get(interaction) ? 'pass' : 'DEVIATION'}`);
    return Buffer.from(lines.join('\n') + '\n');
  });
  return { ok: checks.every(c => c.ok), checks, captures };
}
