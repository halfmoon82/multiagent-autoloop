// DAG 3（双端流式发布、三端更新与 GEO/SEO 公开落地页）主设计 verifier。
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

const textOf = html => decode(html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^<>]*>/g, ' ')).replace(/\s+/g, ' ');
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

const hasRaw = (...needles) => doc => {
  const missing = needles.filter(n => !doc.html.includes(n));
  return { ok: missing.length === 0, detail: missing.length ? `源码缺少：${missing.join('、')}` : `源码命中：${needles.join('、')}`, excerpt: needles.join(' / ') };
};

const hasResponsiveCss = () => doc => {
  const ok = /@media\s*\(max-width/i.test(doc.html);
  return { ok, detail: ok ? '包含响应式断点布局规则' : '缺少响应式断点布局规则', excerpt: '@media (max-width)' };
};

const SPEC = {
  'tri-client-update-panel': {
    section: hasAttr('section', 'data-surface-id', 'tri-client-update-panel'),
    viewports: { '1440x900': hasResponsiveCss(), '390x844': hasResponsiveCss() },
    states: {
      'web-console-handoff-oss-default': hasText('交给会话处理', 'nomoto.socialmore.net', '复制更新命令'),
      'android-app-oss-and-legacy-compat': hasText('从 OSS 下载并校验安装', 'UPDATE_BAD_URL', 'URI.getHost'),
      'macos-dmg-update-fallback': hasText('desktop/src/shell.html', '下载并校验 DMG', 'halfmoon82/nomoto'),
    },
    interactions: {
      'handoff-console-update-to-session': hasText('交给会话处理', 'main'),
      'switch-update-source': hasText('切至 GitHub 源', '重试 OSS 源'),
    },
  },
  'public-landing-summary': {
    section: hasRaw('application/ld+json', 'SoftwareApplication', 'FAQPage'),
    viewports: { '1440x900': hasResponsiveCss(), '768x1024': hasResponsiveCss(), '390x844': hasResponsiveCss() },
    states: {
      'geo-seo-ten-sections': hasText('四层职责架构', '六大核心治理机制', '常见问题解答', '两阶段部署路径'),
      'oss-download-and-ip-stats': hasRaw('OSS 独立下载统计', 'releases/v2.0.0/', 'tabindex="0"'),
    },
    interactions: {
      'download-oss-release-asset': hasRaw('releases/v2.0.0/', 'SHA-256'),
      'star-on-github': hasRaw('在 GitHub 打星', 'https://github.com/halfmoon82/nomoto'),
    },
  },
};

const MARKERS = {
  'handoff-console-update-to-session': {
    files: ['public/update-check.mjs'],
    any: ['交给会话处理', 'handoffPrompt'],
  },
  'switch-update-source': {
    files: ['src/update-check.mjs', 'public/update-check.mjs', 'mobile/app/www/update.mjs', 'desktop/src/main.mjs', 'desktop/src/shell.html'],
    any: ['nomoto.socialmore.net', 'desktop-v'],
  },
  'download-oss-release-asset': {
    files: ['scripts/lib/nomoto-site/index.html'],
    any: ['releases/', 'SHA-256'],
  },
  'star-on-github': {
    files: ['scripts/lib/nomoto-site/index.html'],
    any: ['在 GitHub 打星', 'halfmoon82/nomoto'],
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
