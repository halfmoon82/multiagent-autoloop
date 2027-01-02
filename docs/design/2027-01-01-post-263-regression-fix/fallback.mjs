import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export async function capture(payload) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  const checks = [];
  for (const id of payload.contract.surfaceIds) {
    const surface = payload.designBaseline.manifest.surfaces.find(item => item.id === id);
    if (!surface) throw new Error(`Missing surface: ${id}`);
    for (const viewport of surface.viewports) {
      for (const state of surface.states) {
        const target = path.join(payload.evidenceDir, `${id}-${viewport}-${state}.html`);
        copyFileSync(path.join(payload.worktree, surface.referencePaths[0]), target);
        captures.push({ path: target, surfaceId: id, viewport, state });
      }
    }
    checks.push({ ok: false, surfaceId: id, detail: 'Only the approved reference was collected; implementation remains unverified.' });
    for (const interaction of surface.interactions) {
      checks.push({ ok: false, surfaceId: id, kind: 'interaction', id: interaction, detail: 'Interaction was not verified.' });
    }
  }
  return { ok: false, checks, captures, knownDeviations: ['Implementation evidence unavailable.'] };
}
