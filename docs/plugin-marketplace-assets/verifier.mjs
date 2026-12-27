// 主核对器：只检查对应实现文件的静态标记，不代替浏览器回归、行为测试或真机验收。
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const web = ['public/session-plugins.mjs', 'public/views.mjs', 'public/app.mjs'];
const mobile = ['mobile/app/www/pages/sessions.mjs', 'mobile/src/features/session-plugins', 'mobile/src/features/sessions'];
const files = {
  'session-plugins-marketplace-web': web,
  'billion-context-settings-panel': web,
  'session-composer-context-ring-web': web,
  'session-plugins-marketplace-mobile': mobile,
  'session-composer-context-ring-mobile': mobile,
};
const rules = {
  'session-plugins-marketplace-web': {
    'switch-tab': ['插件市场', '已安装'],
    'install-marketplace-plugin': [/marketplace/, /install/],
    'toggle-plugin': [/enabled/],
    'uninstall-plugin': ['卸载'],
  },
  'billion-context-settings-panel': {
    'accept-consent-and-install': ['consentAccepted', 'billion-context'],
    'toggle-master': ['billion-context', /enabled/],
    'toggle-user-sessions': ['applyToUserSessions'],
    'toggle-background-tasks': ['applyToBackgroundTasks'],
    'restart-proxy': ['billion-context', /restart/, /重启/],
    uninstall: ['billion-context', '卸载'],
  },
  'session-composer-context-ring-web': {
    'hover-or-click-context-ring': ['contextUsage'],
    'trigger-manual-compact': ['手动压缩', /compact/],
  },
  'session-plugins-marketplace-mobile': {
    'switch-tab': ['插件市场', '已安装'],
    'remote-install-plugin': ['billion-context', 'consentAccepted'],
    'toggle-plugin': [/enabled/],
  },
  'session-composer-context-ring-mobile': {
    'tap-context-ring': ['contextUsage'],
    'trigger-manual-compact': ['手动压缩', /compact/],
  },
};

const surfacesOf = payload => (payload.contract?.surfaceIds || []).map(id => {
  const surface = payload.designBaseline.manifest.surfaces.find(s => s.id === id);
  if (!surface || !files[id]) throw new Error('未知设计界面：' + id);
  return surface;
});

function read(target) {
  try {
    if (!statSync(target).isDirectory()) return readFileSync(target, 'utf8');
    return readdirSync(target).filter(name => name.endsWith('.mjs')).sort()
      .map(name => readFileSync(path.join(target, name), 'utf8')).join('\n');
  } catch { return ''; }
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
    const text = files[surface.id].map(file => read(path.join(payload.worktree, file))).join('\n');
    return surface.interactions.map(id => {
      const markers = rules[surface.id][id] || [];
      const missing = markers.filter(m => !(typeof m === 'string' ? text.includes(m) : m.test(text)));
      const ok = markers.length > 0 && !missing.length;
      return {
        ok, surfaceId: surface.id, kind: 'interaction', id,
        detail: ok ? '静态实现标记已命中；运行时交互仍须由浏览器回归验证'
          : `缺少静态实现标记：${missing.map(String).join('、')}（查找范围：${files[surface.id].join('、')}）`,
      };
    });
  });
  const captures = matrix(payload, surfaces, surface => Buffer.from(JSON.stringify({
    scope: 'static-source-markers-only; not a screenshot or runtime acceptance',
    surfaceId: surface.id, files: files[surface.id], checks: checks.filter(c => c.surfaceId === surface.id),
  }, null, 2) + '\n'));
  return { ok: checks.every(c => c.ok), checks, captures };
}
