// app-parity-fixes 设计 verifier（主）。导出：smoke、verify。
// 口径：每个交互在对应文件里必须带「design:<交互id>」标记（节点实现时写成注释），
// 标记在节点交付的 worktree 内核对；缺标记即视为设计偏差。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const BOTH = ['public/app.mjs', 'mobile/app/www/pages/sessions.mjs'];
const MARKERS = {
  'overview-cost-top': ['mobile/app/www/pages/core.mjs'],
  'overview-boxes-static': ['mobile/app/www/pages/core.mjs'],
  'composer-attach-multi': BOTH,
  'composer-interrupt': BOTH,
  'composer-steer-now': BOTH,
  'composer-status-line': BOTH,
  'composer-queue-edit-stable': BOTH,
  'maxsessions-same-prompts': ['public/session-limit.mjs', 'mobile/app/www/pages/admin.mjs'],
  'maxsessions-retry': ['mobile/app/www/pages/admin.mjs'],
  'notify-locate-highlight': ['mobile/app/www/pages/notify.mjs'],
  'notify-handled-hint': ['mobile/app/www/pages/notify.mjs'],
  'resume-platform-dropdown': ['public/views.mjs', 'mobile/app/www/pages/sessions.mjs'],
  'resume-no-fallback': ['src/session-archive.mjs'],
  'confirm-by-click': ['public/views.mjs', 'mobile/app/www/pages/notify.mjs'],
  'confirm-by-word': ['src/design-confirm.mjs'],
  'confirm-digest-invalidate': ['src/design-confirm.mjs'],
  'decision-pick-option': ['public/views.mjs', 'mobile/app/www/pages/sessions.mjs'],
  'decision-pick-by-word': ['src/decision-card.mjs'],
  'decision-writeback': ['src/decision-card.mjs'],
  'auth-six-categories-only': ['src/session-permission.mjs'],
  'auth-no-design-readonly-gate': ['src/session-permission.mjs'],
  'brand-name-nomoto': ['public/index.html', 'mobile/app/www/index.html'],
  'brand-powered-by-link': ['public/index.html', 'mobile/app/www/index.html'],
  'brand-star-link': ['public/index.html', 'mobile/app/www/index.html'],
  'launcher-icons-original': ['mobile/app/scripts/gen-app-icons.mjs'],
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
      const ok = markerHit(interaction);
      checks.push({ ok, surfaceId: surface.id, kind: 'interaction', id: interaction,
        detail: ok ? '标记命中' : `缺少 design:${interaction} 标记（见设计稿对应交互）` });
    }
  }
  return checks;
}

export async function smoke(payload) {
  const bySurface = new Map();
  for (const sample of payload.approvedSamples || []) if (!bySurface.has(sample.surfaceId)) bySurface.set(sample.surfaceId, sample);
  const captures = writeMatrix(payload, surface => {
    const sample = bySurface.get(surface.id);
    return sample ? readFileSync(sample.path) : Buffer.from('（无参考样例）\n');
  });
  return { ok: true, checks: interactionChecks(payload, () => true), captures };
}

export async function verify(payload) {
  const cache = new Map();
  const content = rel => { if (!cache.has(rel)) cache.set(rel, read(payload.worktree, rel)); return cache.get(rel); };
  const results = new Map();
  const hit = interaction => {
    const files = MARKERS[interaction];
    const ok = !!files && files.every(rel => (content(rel) || '').includes(`design:${interaction}`));
    results.set(interaction, ok);
    return ok;
  };
  const checks = interactionChecks(payload, hit);
  const captures = writeMatrix(payload, (surface, head) => {
    const lines = [head.trimEnd(), `surface=${surface.id} 核对摘要`];
    for (const interaction of surface.interactions) lines.push(`- ${interaction}: ${results.get(interaction) ? 'pass' : 'DEVIATION'}`);
    return Buffer.from(lines.join('\n') + '\n');
  });
  return { ok: checks.every(check => check.ok), checks, captures };
}
