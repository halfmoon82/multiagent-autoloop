// parity-closeout 设计 verifier（主）。导出：smoke、verify。
// 口径：双端对齐三原则（谁缺补谁/渲染以网页为准/取值同源权威）+ App 独有功能零回退；
// 交互标记在节点交付的 worktree 内核对（实现后必须命中的代码标记）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const MARKERS = {
  // dual-ring-parity（#471 已落地，回归核对）
  'waiting-pointer-parity': { file: 'mobile/app/www/pages/core.mjs', any: ["'gated', 'waiting'"] },
  'default-selection-parity': { file: 'mobile/src/features/dag-ring/progress.mjs', any: ["'external'"] },
  'status-label-same-source': { file: 'public/dag-model.mjs', any: ['等待到期'] },
  // dual-composer（n8 交付后必须命中）
  'attachment-upload': { file: 'public/app.mjs', any: ['attachment', '附件'] },
  'optimistic-send': { file: 'public/app.mjs', any: ['乐观', 'optimistic', '发送中'] },
  'steer-explicit-only': { file: 'mobile/app/www/pages/sessions.mjs', any: ['sendComposer(true)', 'interrupt'] },
  'empty-enter-noop': { file: 'mobile/app/www/pages/sessions.mjs', any: ['canSend(composerInput.value)'] },
  // app-run-status（n9 交付后必须命中）
  'busy-indicator': { file: 'mobile/app/www/pages/sessions.mjs', any: ['正在运行', '运行中', 'busy'] },
  'elapsed-time': { file: 'mobile/app/www/pages/sessions.mjs', any: ['时长', 'elapsed', 'turnStartedAt'] },
  'tool-calls': { file: 'mobile/app/www/pages/sessions.mjs', any: ['工具', 'tool'] },
  // app-overview-order（n10 交付后必须命中）
  'section-order-parity': { file: 'mobile/app/www/pages/core.mjs', any: ['待复查', '接下来'] },
  'four-counters': { file: 'mobile/app/www/pages/core.mjs', any: ['正在运行', '待调度处理'] },
  'project-progress': { file: 'mobile/app/www/pages/core.mjs', any: ['项目任务进度'] },
  'four-groups-recent5': { file: 'mobile/app/www/pages/core.mjs', any: ['slice(0, 5)', '最近 5', 'recent'] },
  'next-review': { file: 'mobile/app/www/pages/core.mjs', any: ['待复查', '接下来'] },
  // admin-max-sessions（n15 交付后必须命中）
  'view-current': { file: 'public/admin-platform-models.mjs', any: ['maxSessions'] },
  'edit-save': { file: 'src/server.mjs', any: ['maxSessions'] },
  'validation-error': { file: 'src/config.mjs', any: ['maxSessions'] },
  'same-source-bounds': { file: 'mobile/app/www/pages/admin.mjs', any: ['maxSessions'] },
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
    for (const interaction of surface.interactions) {
      const ok = markerHit(interaction, surface.id);
      checks.push({ ok, surfaceId: surface.id, kind: 'interaction', id: interaction,
        detail: ok ? '标记命中' : '未在写范围内找到约定标记（见设计基准验收口径）' });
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
    if (marker.any && !marker.any.some(token => content.includes(token))) return false;
    if (marker.notAny && marker.notAny.some(token => content.includes(token))) return false;
    return true;
  };
  const results = new Map();
  const checks = interactionChecks(payload, (interaction) => { const ok = hit(interaction); results.set(interaction, ok); return ok; });
  const captures = writeMatrix(payload, (surface, head) => {
    const lines = [head.trimEnd(), `surface=${surface.id} 核对摘要`];
    for (const interaction of surface.interactions) lines.push(`- ${interaction}: ${results.get(interaction) ? 'pass' : 'DEVIATION'}`);
    return Buffer.from(lines.join('\n') + '\n');
  });
  return { ok: checks.every(check => check.ok), checks, captures };
}
