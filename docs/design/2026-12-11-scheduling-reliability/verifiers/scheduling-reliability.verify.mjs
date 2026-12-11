// DAG 1（调度可靠性与通知会话类型标识）主设计 verifier。
// 只依赖 Node.js 内置模块；导出 smoke（批准参考稿静态 DOM 检查）与 verify（参考稿 + 实现写范围约定标记检查）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"' };
const decode = value => String(value ?? '').replace(/&(amp|lt|gt|quot);/g, (_, name) => ENTITIES[name]);

function parseElements(html) {
  const elements = [];
  for (const match of html.matchAll(/<([a-zA-Z][\w-]*)\b([^<>]*)>/g)) {
    const attrs = {};
    for (const attr of match[2].matchAll(/([^\s=\/"'`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g)) {
      attrs[attr[1].toLowerCase()] = decode(attr[2] ?? attr[3] ?? '');
    }
    elements.push({ tag: match[1].toLowerCase(), attrs, index: match.index });
  }
  return elements;
}

const textOf = html => decode(html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^<>]*>/g, ' ')).replace(/\s+/g, ' ');
const makeDoc = html => ({ html, elements: parseElements(html), text: textOf(html) });
const excerpt = (value, limit = 400) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);

const hasAttr = (tag, attr, expected) => doc => {
  const hits = doc.elements.filter(e => (!tag || e.tag === tag) && e.attrs[attr] === expected);
  return { ok: hits.length > 0, detail: `元素 ${tag || '*'}[${attr}="${expected}"] 命中 ${hits.length}`, excerpt: hits[0] ? excerpt(doc.html.slice(hits[0].index, hits[0].index + 160)) : '' };
};

const hasText = (...needles) => doc => {
  const missing = needles.filter(n => !doc.text.includes(n));
  return { ok: missing.length === 0, detail: missing.length ? `缺少文案：${missing.join('、')}` : `命中文案：${needles.join('、')}`, excerpt: needles.join(' / ') };
};

const hasResponsiveCss = () => doc => {
  const ok = /@media\s*\(max-width/i.test(doc.html);
  return { ok, detail: ok ? '包含响应式断点布局规则' : '缺少响应式断点布局规则', excerpt: '@media (max-width)' };
};

const SPEC = {
  'dag-final-report-view': {
    section: hasAttr('section', 'data-surface-id', 'dag-final-report-view'),
    viewports: { '1440x900': hasResponsiveCss(), '390x844': hasResponsiveCss() },
    states: {
      'closeout-message-delivered': hasText('任务链已收口', '在「产物」页打开完整报告'),
      'artifact-report-preview': hasText('DAG 终态交付报告', '调度自动动作留痕', '.sha256'),
    },
    interactions: {
      'open-final-report-in-artifacts': hasText('在「产物」页打开完整报告', '产物'),
    },
  },
  'session-reply-kind-badge': {
    section: hasAttr('section', 'data-surface-id', 'session-reply-kind-badge'),
    viewports: { '1440x900': hasResponsiveCss(), '390x844': hasResponsiveCss() },
    states: {
      'mobile-push-kind-prefix': hasText('你有新会话回复', '【普通】', '【设计】', '【调度】'),
      'desktop-banner-kind-subtitle': hasText('副标题', '【设计】', '4096B'),
    },
    interactions: {
      'route-reply-by-session-kind': hasText('点击直达', '【普通】', '【设计】', '【调度】'),
    },
  },
  'session-fullwidth-collapsible-layout': {
    section: hasAttr('section', 'data-surface-id', 'session-fullwidth-collapsible-layout'),
    viewports: { '1440x900': hasResponsiveCss(), '390x844': hasResponsiveCss() },
    states: {
      'web-mac-fullwidth-collapsible-sidebar': hasText('100% 横向铺满屏幕', '会话管理', '双大屏并排'),
      'mobile-session-plugin-horizontal-swipe': hasText('左右滑动切换', '防沙箱吞手势', '画板面板'),
    },
    interactions: {
      'collapse-left-session-sidebar': hasText('收起', '会话栏', '四种组合随心切'),
      'swipe-mobile-chat-plugin-pages': hasText('向左滑切到插件', '右滑', '对话'),
    },
  },
};

const MARKERS = {
  'open-final-report-in-artifacts': {
    files: ['src/node-events.mjs', 'src/dag-runtime.mjs', 'src/artifacts.mjs', 'public/views.mjs'],
    any: ['终态', 'report', '产物', 'artifacts'],
  },
  'route-reply-by-session-kind': {
    files: ['src/push-dispatch.mjs', 'src/notifier.mjs', 'public/notify-banner.mjs', 'mobile/src/features/notifications/contract.mjs'],
    any: ['【普通】', '【设计】', '【调度】'],
  },
  'collapse-left-session-sidebar': {
    files: ['public/index.html', 'public/styles.css', 'public/app.mjs', 'public/session-plugins.mjs'],
    any: ['sidebar-collapsed', 'is-sidebar-collapsed', 'session-sidebar-rail', 'session-sidebar-toggle'],
  },
  'swipe-mobile-chat-plugin-pages': {
    files: ['mobile/app/www/pages/sessions.mjs', 'mobile/src/features/session-plugins/index.mjs', 'src/mobile-write.mjs'],
    any: ['session-plugins', 'plugin', '插件'],
  },
};

function selectedSurfaces(payload) {
  const contract = payload.contract || {};
  const pick = (req, avail) => (Array.isArray(req) ? req.filter(x => avail.includes(x)) : [...avail]);
  return (contract.surfaceIds || []).map(id => payload.designBaseline.manifest.surfaces.find(s => s.id === id)).filter(Boolean)
    .map(s => ({ ...s, viewports: pick(contract.viewports, s.viewports), states: pick(contract.states, s.states), interactions: pick(contract.interactions, s.interactions) }));
}

function referenceDoc(payload, surface, cache) {
  const sample = (payload.approvedSamples || []).find(item => item.surfaceId === surface.id);
  const file = sample ? sample.path : path.join(payload.worktree, surface.referencePaths[0]);
  if (!cache.has(file)) {
    let html = null;
    try { html = readFileSync(file, 'utf8'); } catch { html = null; }
    cache.set(file, html == null ? null : makeDoc(html));
  }
  return cache.get(file);
}

function referenceChecks(payload) {
  const cache = new Map();
  const checks = [];
  const detailFor = new Map();
  for (const surface of selectedSurfaces(payload)) {
    const spec = SPEC[surface.id];
    const doc = referenceDoc(payload, surface, cache);
    const run = (kind, id, fn) => {
      const res = !doc ? { ok: false, detail: `参考 HTML 不可读：${surface.referencePaths[0]}`, excerpt: '' }
        : !fn ? { ok: false, detail: `未定义检查 ${kind}:${id}`, excerpt: '' } : fn(doc);
      checks.push({ ok: res.ok, surfaceId: surface.id, kind: kind === 'interaction' ? 'reference-interaction' : kind, id, detail: res.detail });
      detailFor.set(`${surface.id}\0${kind}\0${id}`, res);
    };
    run('surface', 'section-present', spec?.section);
    for (const vp of surface.viewports) run('viewport', vp, spec?.viewports?.[vp]);
    for (const st of surface.states) run('state', st, spec?.states?.[st]);
    for (const act of surface.interactions) run('interaction', act, spec?.interactions?.[act]);
  }
  return { checks, detailFor };
}

function writeCaptures(payload, detailFor, extra = () => []) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  for (const surface of selectedSurfaces(payload)) {
    for (const vp of surface.viewports) for (const st of surface.states) {
      const name = `${surface.id}__${vp}__${st}`;
      const target = path.join(payload.evidenceDir, `${name}.capture`);
      const v = detailFor.get(`${surface.id}\0viewport\0${vp}`);
      const s = detailFor.get(`${surface.id}\0state\0${st}`);
      writeFileSync(target, [name, `mode=${payload.mode || ''}`, `[viewport ${vp}] ${v?.ok ? 'pass' : 'FAIL'} ${v?.detail || ''}`, `[state ${st}] ${s?.ok ? 'pass' : 'FAIL'} ${s?.detail || ''}`, s?.excerpt || '', ...extra(surface)].join('\n') + '\n');
      captures.push({ path: target, surfaceId: surface.id, viewport: vp, state: st });
    }
  }
  return captures;
}

export async function smoke(payload) {
  const { checks: ref, detailFor } = referenceChecks(payload);
  const checks = ref.map(c => (c.kind === 'reference-interaction' ? { ...c, kind: 'interaction' } : c));
  return { ok: checks.every(c => c.ok), checks, captures: writeCaptures(payload, detailFor) };
}

export async function verify(payload) {
  const { checks: ref, detailFor } = referenceChecks(payload);
  const checks = [...ref];
  const impl = new Map();
  for (const surface of selectedSurfaces(payload)) {
    for (const act of surface.interactions) {
      const marker = MARKERS[act];
      const hit = marker && marker.files.find(rel => {
        try { const txt = readFileSync(path.join(payload.worktree, rel), 'utf8'); return marker.any.some(tok => txt.includes(tok)); }
        catch { return false; }
      });
      impl.set(act, hit || null);
      checks.push({ ok: Boolean(hit), surfaceId: surface.id, kind: 'interaction', id: act, detail: hit ? `实现标记命中：${hit}` : `未在写范围内找到约定标记：${act}` });
    }
  }
  return { ok: checks.every(c => c.ok), checks, captures: writeCaptures(payload, detailFor, s => s.interactions.map(a => `${a}:${impl.get(a) || 'DEVIATION'}`)) };
}
