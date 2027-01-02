// 主核对器：只检查对应实现文件的静态标记，不代替截图、行为测试或真机验收。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const files = {
  'web-project-create': ['public/index.html', 'public/app.mjs'],
  'web-device-credentials': ['public/index.html', 'public/device.mjs'],
  'web-time-display': ['public/app.mjs', 'public/views.mjs', 'src/usage-settlement.mjs'],
  'android-device-bind': ['mobile/app/www/index.html', 'mobile/app/www/app.mjs'],
  'harmony-device-bind': ['harmony/entry/src/main/resources/rawfile/shell.html', 'harmony/entry/src/main/resources/rawfile/shell.mjs'],
  'mac-device-bind': ['desktop/src/shell.html', 'desktop/src/shell.mjs', 'desktop/src/preload.mjs'],
  'peer-isolation-layout': ['mobile/app/www/app.mjs', 'mobile/app/www/pages/notify.mjs', 'mobile/app/www/pages/settings.mjs', 'mobile/app/www/shell.mjs'],
};
const rules = {
  'web-project-create': {
    'edit-project-name': ['project-create-name'],
    'edit-repository-name': [/repoName|repositoryName|repository-name|repo-name/i],
    'select-visibility': ['visibility'],
    'toggle-agents-md': ['project-create-agents'],
    'cancel-project-create': ['js-close-project-create'],
    'create-project': ['project-create-submit'],
  },
  'web-device-credentials': {
    'select-wifi-mode': ['device-mode-wifi'],
    'select-remote-mode': ['device-mode-remote'],
    'regenerate-credentials': ['device-pair-create', 'device-qr-create'],
    'copy-binding-code': ['clipboard', 'writeText'],
  },
  'android-device-bind': {
    'select-wifi-mode': [/role=["']tab["']/, /wifi/i],
    'select-remote-mode': [/role=["']tab["']/, /remote/i],
    'connect-wifi': ['pairWithSixDigitCode'],
    'paste-binding-code': ['bindPayload'],
    'scan-qr': ['scanBind'],
    'select-qr-image': ['albumBind'],
    'connect-remote': ['doBind'],
  },
  'harmony-device-bind': {
    'select-wifi-mode': [/role=["']tab["']/, /wifi/i],
    'select-remote-mode': [/role=["']tab["']/, /remote/i],
    'connect-wifi': ['btn-wifi-bind', 'pairCode'],
    'paste-binding-code': ['input-bind-code'],
    'scan-qr': ['scanQrCode'],
    'select-qr-image': [/pick.*[Ii]mage|album|image.*[Qq]r/],
    'connect-remote': [/bindWith|bindCode/],
  },
  'mac-device-bind': {
    'select-wifi-mode': [/role=["']tab["']/, /wifi/i],
    'select-remote-mode': [/role=["']tab["']/, /remote/i],
    'select-local-mode': [/role=["']tab["']/, /local/i],
    'edit-local-address': ['originInput'],
    'connect-local': [/connectLocal|connect-local/],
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
// 仅比较交付提交与其首父的静态布局标记；动态布局和多提交累计差异仍须独立审阅。
function unchangedLayout(payload) {
  if (!/^[0-9a-f]{40,64}$/.test(payload.commit || '')) return false;
  const signature = text => JSON.stringify([
    ...(text.match(/<\/?[a-z][^<>]*>/gi) || []),
    ...(text.match(/\.(?:innerHTML|outerHTML|className|classList|style|hidden)\b[^;\n]*/g) || []),
    ...(text.match(/\b(?:el|createElement)\s*\([^;\n]*/g) || []),
  ]);
  try {
    return files['peer-isolation-layout'].every(file => {
      const read = revision => execFileSync('git', ['-c', 'core.fsmonitor=false', '--no-pager',
        'show', `${revision}:${file}`], { cwd: payload.worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
      return signature(read(`${payload.commit}^`)) === signature(read(payload.commit));
    });
  } catch { return false; }
}
function matrix(payload, surfaces, bytesFor) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  for (const surface of surfaces) for (const viewport of surface.viewports) for (const state of surface.states) {
    const target = path.join(payload.evidenceDir, surface.id + '__' + viewport + '__' + state + '.capture');
    writeFileSync(target, bytesFor(surface));
    captures.push({ path: target, surfaceId: surface.id, viewport, state });
  }
  return captures;
}
export async function smoke(payload) {
  const surfaces = surfacesOf(payload);
  const samples = new Map((payload.approvedSamples || []).map(s => [s.surfaceId, s]));
  const checks = surfaces.flatMap(surface => [...surface.interactions.map(id => ({ kind: 'interaction', id })),
    ...surface.states.map(id => ({ kind: 'state', id }))].map(check => ({
    ok: !!samples.get(surface.id), surfaceId: surface.id, ...check,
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
    if (surface.id === 'peer-isolation-layout') return [{
      ok: unchangedLayout(payload), surfaceId: surface.id, kind: 'state', id: 'layout-unchanged',
      detail: '交付提交与首父的静态 HTML/布局操作标记比较；读取失败按偏差，不代替运行时或累计差异审阅',
    }];
    if (surface.id === 'web-time-display') return surface.states.map(id => ({
      ok: id === 'device-timezone' ? /timeZone/.test(text) : /settlementDayKey|startOfDay|dayStart/.test(text),
      surfaceId: surface.id, kind: 'state', id,
      detail: '仅核对设备时区与日界线相关实现标记；跨午夜行为须由时区回归验证',
    }));
    return surface.interactions.map(id => {
      const markers = rules[surface.id]?.[id];
      const ok = !!markers && markers.every(m => typeof m === 'string' ? text.includes(m) : m.test(text));
      return { ok, surfaceId: surface.id, kind: 'interaction', id,
        detail: (ok ? '命中' : '缺少') + '静态实现标记；非运行时验收：' + files[surface.id].join(', ') };
    });
  });
  const captures = matrix(payload, surfaces, surface => Buffer.from(JSON.stringify({
    scope: 'static-source-markers-only; not a screenshot or runtime acceptance',
    surfaceId: surface.id, files: files[surface.id], checks: checks.filter(c => c.surfaceId === surface.id),
  }, null, 2) + '\n'));
  return { ok: checks.every(c => c.ok), checks, captures };
}
