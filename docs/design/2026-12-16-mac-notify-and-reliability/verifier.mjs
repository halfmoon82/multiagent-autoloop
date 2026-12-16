// Mac 菜单栏未读通知（#1068）与「管理项目 › 扫描本地项目」一键导入 NoMoTo 设计 verifier（主）。
// 导出 smoke（创建前批准样例演练）与 verify（节点精确提交实现核对）。
// 注：Electron Tray + Menu 属 macOS 原生 NSMenu，不通过浏览器 DOM 选择器截取原生菜单栏，
// 由本校验器对交互标记、窗口内提示与桌面菜单构造契约做精确源码核验，并结合 desktop 单测与真机验收。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const MARKERS = {
  // Surface 1: mac-menubar-unread (#1068 & 菜单栏未读列表)
  'merge-by-session-and-persist': {
    files: ['desktop/src/unread-store.mjs', 'desktop/src/notifications.mjs', 'desktop/src/main.mjs'],
    all: ['unread', 'upToSeq'],
  },
  'click-route-ack-clear': {
    files: ['desktop/src/main.mjs', 'desktop/src/unread-store.mjs'],
    all: ['dispatchNotificationRoute', '全部标为已读'],
  },
  'retain-unread-on-failure': {
    files: ['desktop/src/main.mjs', 'desktop/src/unread-store.mjs'],
    any: ['CONSOLE_OFFLINE', 'APP_LOCKED'],
  },
  'open-system-notification-settings': {
    files: ['desktop/src/notifications.mjs', 'desktop/src/main.mjs', 'desktop/scripts/build-dmg.mjs'],
    all: ['打开系统通知设置', 'NSUserNotificationAlertStyle'],
  },

  // Surface 2: project-scan-local-import (扫描本地项目一键导入 NoMoTo + #1090 统一接线)
  'click-scan-local-projects': {
    files: ['public/views.mjs', 'mobile/app/www/pages/project-filter.mjs'],
    all: ['扫描本地项目'],
  },
  'multi-select-one-click-import': {
    files: ['public/views.mjs', 'mobile/app/www/pages/project-filter.mjs'],
    all: ['一键导入 NoMoTo', '全选'],
    forbidIn: [
      { file: 'public/views.mjs', token: '一键导入工作台' },
      { file: 'public/views.mjs', token: '一键导入到工作台' },
      { file: 'mobile/app/www/pages/project-filter.mjs', token: '一键导入工作台' },
      { file: 'mobile/app/www/pages/project-filter.mjs', token: '一键导入到工作台' },
    ],
  },
  'auto-wire-on-import': {
    files: ['src/server.mjs', 'src/mobile-write.mjs'],
    all: ['ensureProjectDagRoutes', 'wiringFailed', 'retryWiring'],
  },
  'bounded-local-scan-budget': {
    files: ['src/projects.mjs'],
    all: ['truncated', '400'],
  },
};

const read = (worktree, rel) => {
  try { return readFileSync(path.join(worktree, rel), 'utf8'); } catch { return null; }
};

const surfacesOf = payload => (payload.contract?.surfaceIds || [])
  .map(id => payload.designBaseline.manifest.surfaces.find(s => s.id === id))
  .filter(Boolean);

function writeMatrix(payload, bytesFor) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  for (const surface of surfacesOf(payload)) {
    for (const viewport of surface.viewports) {
      for (const state of surface.states) {
        const name = `${surface.id}__${viewport}__${state}`;
        const target = path.join(payload.evidenceDir, `${name}.capture`);
        writeFileSync(target, bytesFor(surface, `${name}\n`));
        captures.push({ path: target, surfaceId: surface.id, viewport, state });
      }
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
      checks.push({
        ok,
        surfaceId: surface.id,
        kind: 'interaction',
        id: interaction,
        detail: ok ? '标记命中' : `未在约定写范围内找到标记 ${interaction}（或仍残留禁止项）`,
      });
    }
  }
  return checks;
}

export async function smoke(payload) {
  const samples = payload.approvedSamples || [];
  const bySurface = new Map();
  for (const sample of samples) {
    if (!bySurface.has(sample.surfaceId)) bySurface.set(sample.surfaceId, sample);
  }
  const captures = writeMatrix(payload, surface => {
    const sample = bySurface.get(surface.id);
    return sample ? readFileSync(sample.path) : Buffer.from('（无参考样例）\n');
  });
  const checks = interactionChecks(payload, () => true);
  return { ok: true, checks, captures };
}

export async function verify(payload) {
  const cache = new Map();
  const contentOf = rel => {
    if (!cache.has(rel)) cache.set(rel, read(payload.worktree, rel));
    return cache.get(rel);
  };
  const hit = interaction => {
    const rule = MARKERS[interaction];
    if (!rule) return false;
    if (Array.isArray(rule.forbidIn)) {
      for (const item of rule.forbidIn) {
        const text = contentOf(item.file);
        if (text == null || text.includes(item.token)) return false;
      }
    }
    const texts = (rule.files || []).map(contentOf).filter(v => v != null);
    if (!texts.length) return false;
    const joined = texts.join('\n');
    if (Array.isArray(rule.all) && !rule.all.every(token => joined.includes(token))) return false;
    if (Array.isArray(rule.any) && !rule.any.some(token => joined.includes(token))) return false;
    return true;
  };
  const results = new Map();
  const checks = interactionChecks(payload, interaction => {
    const ok = hit(interaction);
    results.set(interaction, ok);
    return ok;
  });
  const captures = writeMatrix(payload, (surface, head) => {
    const lines = [head.trimEnd(), `surface=${surface.id} 核对摘要`];
    for (const interaction of surface.interactions) {
      lines.push(`- ${interaction}: ${results.get(interaction) ? 'pass' : 'DEVIATION'}`);
    }
    return Buffer.from(`${lines.join('\n')}\n`);
  });
  return { ok: checks.every(c => c.ok), checks, captures };
}
