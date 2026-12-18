// NoMoTo 原生鸿蒙独立客户端与华为 Pura X Max 双面 √2:1 阔屏工作台 3 设计面 verifier（主）。
// 导出 smoke（创建前批准样例演练）与 verify（节点精确提交实现核对）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const MARKERS = {
  // Surface 1: pura-outer-5tab-multidag-and-plugins
  'outer-streamlined-5tab-nav': {
    files: ['public/index.html', 'public/styles.css'],
    all: ['data-shell', 'harmony', 'data-view="dag"'],
  },
  'outer-multi-dag-capsule-ring-switch': {
    files: ['public/progress-view.mjs', 'public/dag.css'],
    all: ['data-harmony-dag-capsule', 'RING_BULGE'],
  },
  'outer-session-plugin-sandbox-and-import': {
    files: ['public/views.mjs', 'public/app.mjs'],
    any: ['session-plugins', 'import-local', 'scan-local'],
  },
  'harmony-only-zero-voice-mic-isolation': {
    files: ['public/styles.css', 'public/app.mjs'],
    all: ['harmony', 'voice-mic'],
  },

  // Surface 2: pura-inner-dmg-multiconsole-and-left-rail
  'inner-left-vertical-icon-rail-7workspaces': {
    files: ['public/index.html', 'public/styles.css'],
    all: ['data-fold-mode', 'data-view="dag"'],
  },
  'inner-session-singleline-38px-nowrap-header': {
    files: ['public/styles.css', 'public/views.mjs'],
    all: ['nowrap', '38px'],
  },
  'inner-default-collapsed-wave-ring-progress-toggle': {
    files: ['public/views.mjs', 'public/app.mjs'],
    all: ['data-harmony-progress-toggle', '项目任务进度'],
  },
  'fold-switch-preserve-session-draft-and-scroll': {
    files: ['public/app.mjs', 'test/browser-harmony-pura.spec.mjs'],
    all: ['data-fold-mode', '1264', '2584'],
  },

  // Surface 3: harmony-app-dmg-full-parity-matrix
  'harmony-bundle-and-zero-microphone-permission': {
    files: ['harmony/AppScope/app.json5', 'harmony/entry/src/main/module.json5'],
    all: ['cool.autoloop.console.hm', 'ohos.permission.INTERNET'],
    forbidIn: [
      { file: 'harmony/entry/src/main/module.json5', token: 'ohos.permission.MICROPHONE' },
      { file: 'harmony/entry/src/main/module.json5', token: 'ohos.permission.MANAGE_VPN' },
    ],
  },
  'multiconsole-tabbar-and-nomoto-scheme-isolation': {
    files: [
      'harmony/entry/src/main/resources/rawfile/shell.html',
      'harmony/entry/src/main/ets/ConsoleTabPool.ets',
      'harmony/entry/src/main/ets/NomotoSchemeHandler.ets',
    ],
    all: ['nomoto://console', 'isMainFrame'],
  },
  'userspace-tunnel-three-way-bind-and-revoke': {
    files: [
      'harmony/entry/src/main/ets/HarmonyTunnelClient.ets',
      'harmony/entry/src/main/ets/NativeCapabilities.ets',
    ],
    all: ['autoloop://bind', 'harmony'],
  },
  'two-tier-harmony-build-script-and-playbook': {
    files: ['scripts/build-harmony.mjs', 'docs/install/playbook.md'],
    all: ['--unsigned-verify', 'SIGNING_PROFILE_PENDING_DEVICE_UDID'],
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
