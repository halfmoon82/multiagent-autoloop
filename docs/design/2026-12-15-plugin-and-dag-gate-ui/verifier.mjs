// App 插件面板隔离（#906）、DAG 暂停文案（#766 界面）、远程一键导入插件（#1063）、项目显式登记表（#1064）设计 verifier（主）。
// 导出 smoke（创建前批准样例演练）与 verify（节点精确提交实现核对）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const MARKERS = {
  // Surface 1: mobile-plugin-panel-bridge (#906)
  'top-level-message-bridge': {
    files: [
      'mobile/app/native/java/cool/autoloop/console/auth/AutoLoopBridge.java',
      'mobile/app/native/java/cool/autoloop/console/push/AutoLoopPush.java',
      'mobile/app/native/java/cool/autoloop/console/notify/AutoLoopNotifications.java',
    ],
    any: ['addWebMessageListener', 'WEB_MESSAGE_LISTENER'],
    forbidIn: [
      { file: 'mobile/app/native/java/cool/autoloop/console/push/AutoLoopPush.java', token: 'addJavascriptInterface(' },
      { file: 'mobile/app/native/java/cool/autoloop/console/notify/AutoLoopNotifications.java', token: 'addJavascriptInterface(' },
    ],
  },
  'panel-fail-closed-guard': {
    files: ['mobile/src/features/session-plugins/index.mjs'],
    any: ['无法安全隔离插件面板', '无法隔离插件面板'],
  },
  'panel-return-chat-draft': {
    files: ['mobile/src/features/session-plugins/index.mjs'],
    any: ["selectPage('chat')", 'selectPage("chat")'],
  },

  // Surface 2: dag-gate-wording-ui (#766 UI)
  'rework-human-wording': {
    files: ['mobile/src/core/contract.mjs'],
    any: ['连续返工达上限'],
  },
  'three-ends-shared-gate-text': {
    files: ['public/dag-model.mjs'],
    any: ['gateText', 'formatGateSummary'],
  },
  'gated-state-no-residue': {
    files: ['public/dag-model.mjs'],
    any: ["state === 'gated'", 'state === "gated"'],
  },

  // Surface 3: remote-plugin-local-import (#1063)
  'device-plugin-import-routes': {
    files: ['src/mobile-write.mjs'],
    all: ['scan-local', 'import-local'],
  },
  'mac-device-plugin-import': {
    files: ['desktop/src/device-view.mjs'],
    all: ['scan-local', 'import-local'],
  },
  'app-plugin-import-states': {
    files: ['mobile/src/features/session-plugins/index.mjs'],
    any: ['一键导入本机配置', 'scan-local'],
  },

  // Surface 4: approved-projects-registry (#1064)
  'explicit-approved-projects-store': {
    files: ['src/projects.mjs'],
    any: ['approved-projects.json'],
  },
  'add-existing-project-candidates': {
    files: ['public/index.html', 'public/app.mjs', 'public/views.mjs'],
    any: ['添加已有项目'],
  },
  'remove-project-non-destructive-confirm': {
    files: ['public/app.mjs', 'public/views.mjs', 'mobile/app/www/pages/project-filter.mjs', 'mobile/app/www/pages/sessions.mjs'],
    any: ['移出列表'],
  },
  'remote-project-candidates-guard': {
    files: ['src/mobile-write.mjs'],
    any: ['import-candidates', 'projects/candidates'],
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
