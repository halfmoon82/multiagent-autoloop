// 设计稿 smoke 与实现源码标记检查；.capture 是静态文本证据，不冒充运行时截图。
// macOS 通知实际投递、Finder 与下载状态流转仍由节点测试和真机验收负责。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const IMPLEMENTATION = {
  'mac-download-panel': {
    files: ['desktop/src/shell.html', 'desktop/src/shell.mjs', 'desktop/src/downloads.mjs'],
    groups: [['下载'], ['取消'], ['重试'], ['Finder'], ['打开下载文件夹'], ['清除列表'], ['文件已删除']],
  },
  'mac-notify-permission': {
    files: ['desktop/src/shell.html', 'desktop/src/shell.mjs', 'desktop/src/main.mjs', 'desktop/src/notifications.mjs'],
    groups: [['未授权', '已关闭'], ['已授权', 'granted'], ['无法确认'], ['系统通知设置', '系统设置'], ['发送测试通知']],
  },
  'dag-node-fallback': {
    files: ['public/dag-views.mjs'],
    groups: [['agent'], ['model'], ['usageText'], ['未上报']],
  },
};

function selected(payload) {
  const contract = payload.contract || {};
  const pick = (key, surface) => contract[key] === undefined ? surface[key] : contract[key].filter(id => surface[key].includes(id));
  return (contract.surfaceIds || []).map(id => {
    const surface = payload.designBaseline.manifest.surfaces.find(item => item.id === id);
    if (!surface) throw new Error(`未知设计面：${id}`);
    return { ...surface, viewports: pick('viewports', surface), states: pick('states', surface), interactions: pick('interactions', surface) };
  });
}

function reference(payload, surface) {
  const sample = (payload.approvedSamples || []).find(item => item.surfaceId === surface.id && item.path.endsWith('.html'));
  const file = sample?.path || path.join(payload.worktree, surface.referencePaths.find(item => item.endsWith('.html')));
  const html = readFileSync(file, 'utf8');
  // 本设计稿 section 不嵌套；仅在所属 surface 内检查维度，避免其他面偶然命中。
  return html.match(new RegExp(`<section[^>]*data-surface-id="${surface.id}"[^>]*>([\\s\\S]*?)<\\/section>`))?.[1] || '';
}

async function collect(payload, implementation) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const checks = [], captures = [];
  for (const surface of selected(payload)) {
    const html = reference(payload, surface);
    const add = (kind, id, ok, detail) => checks.push({ surfaceId: surface.id, kind, id, ok, detail });
    add('surface', 'reference-present', Boolean(html), '设计稿所属 section 可读');
    for (const viewport of surface.viewports) add('viewport', viewport, html.includes(`data-viewport="${viewport}"`), '设计稿视口声明');
    for (const state of surface.states) add('state', state, html.includes(`data-state="${state}"`), '设计稿状态标注');
    let source = '';
    if (implementation) {
      const spec = IMPLEMENTATION[surface.id];
      if (!spec) throw new Error(`缺少实现检查：${surface.id}`);
      source = spec.files.map(file => {
        try { return readFileSync(path.join(payload.worktree, file), 'utf8'); } catch { return ''; }
      }).join('\n');
      for (const [index, alternatives] of spec.groups.entries()) {
        add('implementation-source', `marker-${index}`, alternatives.some(token => source.includes(token)), `仅检查实现源码标记：${alternatives.join(' / ')}；不代表运行时交互通过`);
      }
    }
    for (const id of surface.interactions) {
      add('interaction', id, html.includes(`data-interaction="${id}"`), '仅检查参考稿交互契约存在；运行时效果须由节点验收');
    }
    for (const viewport of surface.viewports) for (const state of surface.states) {
      const target = path.join(payload.evidenceDir, `${surface.id}__${viewport}__${state}.capture`);
      writeFileSync(target, JSON.stringify({ renderer: 'static-contract', surfaceId: surface.id, viewport, state, reference: html, ...(implementation ? { source } : {}) }, null, 2) + '\n');
      captures.push({ path: target, surfaceId: surface.id, viewport, state });
    }
  }
  return { ok: checks.length > 0 && checks.every(check => check.ok), checks, captures, renderer: { name: 'static-contract', version: '1' } };
}

export async function smoke(payload) { return collect(payload, false); }
export async function verify(payload) { return collect(payload, true); }
