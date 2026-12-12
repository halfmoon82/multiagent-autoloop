// 独立备用采集：收集参考稿状态矩阵，不作实现通过结论；主 verifier 的偏差由控制器保留。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export async function capture(payload) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const checks = [], captures = [];
  const contract = payload.contract || {};
  for (const id of contract.surfaceIds || []) {
    const surface = payload.designBaseline.manifest.surfaces.find(item => item.id === id);
    if (!surface) throw new Error(`备用采集未知设计面：${id}`);
    const file = path.join(payload.worktree, surface.referencePaths.find(item => item.endsWith('.html')));
    const html = readFileSync(file, 'utf8');
    checks.push({ surfaceId: id, kind: 'prototype-script', id: 'offline-model-and-driver', ok: html.includes('<script id="prototype-state">') && html.includes('<script id="prototype-ui">'), detail: '备用采集核对交互模型与驱动存在，不代替浏览器点击验收' });
    const section = html.match(new RegExp(`<section[^>]*data-surface-id="${id}"[^>]*>([\\s\\S]*?)<\\/section>`))?.[1] || '';
    const pick = key => contract[key] === undefined ? surface[key] : contract[key].filter(value => surface[key].includes(value));
    for (const interaction of pick('interactions')) checks.push({ surfaceId: id, kind: 'interaction', id: interaction, ok: section.includes(`data-interaction="${interaction}"`), detail: '备用参考稿采集；未验收实现交互' });
    for (const viewport of pick('viewports')) for (const state of pick('states')) {
      const ok = section.includes(`data-viewport="${viewport}"`) && section.includes(`data-state="${state}"`);
      checks.push({ surfaceId: id, kind: 'reference-matrix', id: `${viewport}/${state}`, ok, detail: '备用采集仅核对参考稿维度' });
      const target = path.join(payload.evidenceDir, `${id}__${viewport}__${state}.capture`);
      writeFileSync(target, `静态参考稿备用采集，非实现截图\n${id}/${viewport}/${state}\n${section}\n`);
      captures.push({ path: target, surfaceId: id, viewport, state });
    }
  }
  return { ok: checks.length > 0 && checks.every(item => item.ok), checks, captures, renderer: { name: 'static-reference-fallback', version: '1' } };
}

export async function verify(payload) { return capture(payload); }
