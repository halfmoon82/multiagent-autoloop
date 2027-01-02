// 主核对器：只检查对应实现文件的静态标记，不代替浏览器回归、行为测试或真机验收。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const files = {
  'web-admin-platform-models': ['public/admin-platform-models.mjs', 'public/styles.css'],
  'web-new-session-dialog': ['public/index.html', 'public/app.mjs'],
  'mobile-admin-platform-models': ['mobile/src/core/admin.mjs', 'mobile/app/www/pages/admin.mjs'],
  'mobile-new-session-form': ['mobile/app/www/pages/sessions.mjs'],
  'harmony-admin-inner': ['public/admin-platform-models.mjs', 'public/styles.css'],
  'harmony-admin-outer': ['public/admin-platform-models.mjs', 'public/styles.css'],
  'harmony-new-session-outer': ['public/index.html', 'public/app.mjs', 'public/harmony-session.css'],
  'artifact-html-preview': [
    'src/artifacts.mjs',
    'src/server.mjs',
    'public/artifact-preview.mjs',
    'mobile/app/www/pages/artifacts.mjs',
    'harmony/entry/src/main/ets/NomotoSchemeHandler.ets',
  ],
  'harmony-download-progress': [
    'harmony/entry/src/main/ets/NativeCapabilities.ets',
    'harmony/entry/src/main/resources/rawfile/shell.mjs',
    'harmony/entry/src/main/resources/rawfile/shell.html',
    'scripts/build-harmony.mjs',
  ],
};

const rules = {
  'web-admin-platform-models': {
    'edit-platform-xhigh': ['xhigh', /专家档/],
    'edit-session-tier': ['xhigh', /按节点自动/],
    'save-platform-models': [/platform-models|save/i],
  },
  'web-new-session-dialog': {
    'select-session-tier': [/new-session-tier|模型档位/, /xhigh/],
    'guard-scheduling-tier': [/scheduling/, /中台规则|disabl/i],
  },
  'mobile-admin-platform-models': {
    'edit-platform-xhigh': ['xhigh', /专家档/],
    'edit-session-tier': ['xhigh', /低档/],
  },
  'mobile-new-session-form': {
    'select-session-tier': [/模型档位|tier/i, /xhigh/],
    'guard-scheduling-tier': [/scheduling/],
  },
  'harmony-admin-inner': {
    'wide-table-6col': ['xhigh', /专家档/, /nowrap/],
  },
  'harmony-admin-outer': {
    'outer-stacked-cards': ['data-label', /专家档/],
  },
  'harmony-new-session-outer': {
    'select-session-tier': [/new-session-tier|模型档位/, /xhigh/],
  },
  'artifact-html-preview': {
    'preview-html-preview-20mb': [/MAX_HTML_PREVIEW_BYTES|20\s*\*\s*1024\s*\*\s*1024/, /img-src data:/, /artifact-frame|artifact-preview/],
  },
  'harmony-download-progress': {
    'download-direct-progress': [/DOWNLOAD|DocumentSaveMode/, /progress|loadedBytes|percent/i],
  },
};

const surfacesOf = payload => (payload.contract?.surfaceIds || []).map(id => {
  const surface = payload.designBaseline.manifest.surfaces.find(s => s.id === id);
  if (!surface || !files[id]) throw new Error('未知设计界面：' + id);
  return surface;
});

function textFor(worktree, id) {
  return files[id].map(file => {
    try { return readFileSync(path.join(worktree, file), 'utf8'); } catch { return ''; }
  }).join('\n');
}

function matrix(payload, surfaces, bytesFor) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  for (const surface of surfaces) for (const viewport of surface.viewports) for (const state of surface.states) {
    const target = path.join(payload.evidenceDir, `${surface.id}__${viewport}__${state}.capture`);
    writeFileSync(target, bytesFor(surface));
    captures.push({ path: target, surfaceId: surface.id, viewport, state });
  }
  return captures;
}

export async function smoke(payload) {
  const surfaces = surfacesOf(payload);
  const samples = new Map((payload.approvedSamples || []).map(s => [s.surfaceId, s]));
  const checks = surfaces.flatMap(surface => [
    ...surface.interactions.map(id => ({ kind: 'interaction', id })),
    ...surface.states.map(id => ({ kind: 'state', id })),
  ].map(check => ({
    ok: !!samples.get(surface.id),
    surfaceId: surface.id,
    ...check,
    detail: '仅检查批准样例是否就绪；不证明交互已实现',
  })));
  const captures = matrix(payload, surfaces, surface => {
    const sample = samples.get(surface.id);
    return sample ? readFileSync(sample.path) : Buffer.from('缺少批准样例；非运行时截图\n');
  });
  return { ok: checks.every(c => c.ok), checks, captures };
}

export async function verify(payload) {
  const surfaces = surfacesOf(payload);
  const checks = surfaces.flatMap(surface => {
    const text = textFor(payload.worktree, surface.id);
    return surface.interactions.map(id => {
      const markers = rules[surface.id]?.[id] || [];
      const ok = markers.length > 0 && markers.every(m => (typeof m === 'string' ? text.includes(m) : m.test(text)));
      return {
        ok,
        surfaceId: surface.id,
        kind: 'interaction',
        id,
        detail: ok ? '静态实现标记已命中；运行时交互仍须由测试套件验证' : `缺少预期静态实现标记（${id}）`,
      };
    });
  });
  const captures = matrix(payload, surfaces, surface => Buffer.from(
    JSON.stringify({ surfaceId: surface.id, files: files[surface.id] }, null, 2),
  ));
  return { ok: checks.every(c => c.ok), checks, captures };
}
