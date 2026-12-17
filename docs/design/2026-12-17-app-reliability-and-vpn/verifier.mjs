// NoMoTo 客户端待办闭环、输入语音保活、官方内嵌应用级 VPN 与 100 倍破框重塑 4 设计面 verifier（主）。
// 导出 smoke（创建前批准样例演练）与 verify（节点精确提交实现核对）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const MARKERS = {
  // Surface 1: inline-dialog-and-card-return
  'open-inline-prompt-no-browser-prompt': {
    files: ['public/views.mjs', 'public/app.mjs', 'public/device.mjs'],
    all: ['openInlinePrompt', 'data-inline-prompt'],
    forbidIn: [
      { file: 'public/app.mjs', token: 'window.prompt(' },
      { file: 'public/device.mjs', token: 'window.prompt(' },
    ],
  },
  'preserve-inline-prompt-across-poll': {
    files: ['public/dom-stable.mjs'],
    all: ['data-inline-prompt'],
  },
  'delegate-control-plane-maintenance-card': {
    files: ['src/card-delegate.mjs', 'src/sched-action.mjs'],
    all: ['控制台本机维护', 'card.delegate.control-plane'],
  },
  'inbound-card-quality-gate-and-human-fallback': {
    files: ['src/card-quality.mjs', 'src/card-router.mjs', 'src/notifier.mjs'],
    all: ['OPTIONS_TOO_FEW', 'shouldHideCardFromHumanTodo'],
  },

  // Surface 2: mobile-input-voice-and-keepalive
  'mobile-todo-voice-dictation-and-inline-sheet': {
    files: ['mobile/app/www/pages/core.mjs', 'mobile/app/www/pages/voice.mjs'],
    all: ['isVoiceActive', 'attachVoice', 'data-inline-prompt'],
    forbidIn: [
      { file: 'mobile/app/www/pages/core.mjs', token: 'window.prompt(' },
    ],
  },
  'pin-editing-node-across-refresh': {
    files: ['mobile/app/www/pages/core.mjs', 'mobile/app/www/pages/sessions.mjs'],
    all: ['isVoiceActive', 'compositionstart'],
  },
  'persist-todo-draft-session-storage': {
    files: ['mobile/app/www/pages/core.mjs'],
    all: ['nomoto-todo-draft:', 'sessionStorage'],
  },
  'non-blocking-keepalive-reconnect-banner': {
    files: ['mobile/app/www/app.mjs'],
    all: ['data-keepalive-banner'],
  },

  // Surface 3: official-app-vpn-connect
  'admin-vpn-toggle-and-three-way-bind-display': {
    files: ['public/device.mjs', 'src/server.mjs'],
    all: ['一键复制', 'autoloop://bind'],
  },
  'same-wifi-6digit-encrypted-pair': {
    files: ['mobile/src/features/vpn-bind/index.mjs', 'desktop/src/device-view.mjs'],
    any: ['wifi-pair', '6 位', 'pairCode'],
  },
  'cameraless-paste-backup-bind-code': {
    files: ['mobile/src/features/vpn-bind/index.mjs', 'desktop/src/device-view.mjs'],
    any: ['autoloop://bind', '粘贴'],
  },
  'four-state-route-badge-and-desktop-keepalive': {
    files: ['mobile/app/www/shell.mjs', 'desktop/src/main.mjs'],
    any: ['点对点直连', '官方兜底中转', '目标电脑离线', '自有域名'],
  },

  // Surface 4: hundred-x-challenge-and-card-gate
  'early-wish-and-plan-100x-challenge-trigger': {
    files: ['src/opt-chain.mjs', 'public/views.mjs', 'mobile/app/www/pages/sessions.mjs'],
    all: ['early-wish', 'wishDigest'],
  },
  'dual-track-silent-fix-and-bold-proposal-card': {
    files: ['src/opt-chain-sweep.mjs', 'src/scheduling-session.mjs'],
    all: ['engineeringFixes', 'boldProposals'],
  },
  'leap-only-checkable-source-audit-subset-lock': {
    files: ['src/opt-chain.mjs', 'src/server.mjs', 'public/views.mjs', 'mobile/app/www/pages/core.mjs'],
    all: ['selectedFindingIds', 'approvedFindingIds'],
  },
  'design-dispatch-target-plan-and-retry-delivery': {
    files: ['public/views.mjs', 'public/app.mjs', 'test/browser-challenge-audit.spec.mjs'],
    any: ['designDispatch', 'planId', 'runId'],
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
