// 独立备用采集：批准样例及实现文件完整性，不判定交互或视觉符合性，不导入主核对器。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const files = {
  'web-admin-platform-models': ['public/admin-platform-models.mjs', 'public/styles.css'],
  'web-new-session-dialog': ['public/index.html', 'public/app.mjs'],
  'mobile-admin-platform-models': ['mobile/src/core/admin.mjs', 'mobile/app/www/pages/admin.mjs'],
  'mobile-new-session-form': ['mobile/app/www/pages/sessions.mjs'],
  'harmony-admin-inner': ['public/admin-platform-models.mjs', 'public/styles.css'],
  'harmony-admin-outer': ['public/admin-platform-models.mjs', 'public/styles.css'],
  'harmony-new-session-outer': ['public/index.html', 'public/app.mjs', 'public/styles.css'],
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

async function collect(payload) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  const checks = [];
  for (const id of (payload.contract?.surfaceIds || [])) {
    const surface = payload.designBaseline.manifest.surfaces.find(s => s.id === id);
    if (!surface || !files[id]) throw new Error('未知设计界面：' + id);
    const sample = (payload.approvedSamples || []).find(s => s.surfaceId === id);
    const sources = files[id].map(file => {
      try {
        return {
          file,
          sha256: createHash('sha256').update(readFileSync(path.join(payload.worktree, file))).digest('hex'),
        };
      } catch {
        return { file, missing: true };
      }
    });
    let sampleBytes;
    try { if (sample) sampleBytes = readFileSync(sample.path); } catch { /* 缺样例按失败报告 */ }
    const ok = !!sampleBytes?.length && sources.every(source => !source.missing);
    for (const interaction of surface.interactions) checks.push({
      ok,
      surfaceId: id,
      kind: 'interaction',
      id: interaction,
      detail: '仅备用完整性采集；缺批准样例或实现文件即失败，不代表交互/视觉验收',
    });
    for (const state of surface.states) checks.push({
      ok,
      surfaceId: id,
      kind: 'state',
      id: state,
      detail: '仅备用样例/源文件完整性检查；不判定状态或布局符合性',
    });
    const metadata = Buffer.from(JSON.stringify({
      scope: 'fallback-integrity-only; not runtime acceptance',
      surfaceId: id,
      sources,
      approvedSamplePresent: !!sampleBytes?.length,
    }, null, 2) + '\n');
    for (const viewport of surface.viewports) for (const state of surface.states) {
      const target = path.join(payload.evidenceDir, `${id}__${viewport}__${state}.capture`);
      writeFileSync(target, Buffer.concat([metadata, sampleBytes || Buffer.alloc(0)]));
      captures.push({ path: target, surfaceId: id, viewport, state });
    }
  }
  return { ok: checks.every(c => c.ok), checks, captures };
}

export async function capture(payload) { return collect(payload); }
export async function verify(payload) { return collect(payload); }
