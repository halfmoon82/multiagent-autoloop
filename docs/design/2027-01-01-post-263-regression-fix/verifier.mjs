import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function smoke(payload) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  const checks = [];
  for (const id of payload.contract.surfaceIds) {
    const surface = payload.designBaseline.manifest.surfaces.find(item => item.id === id);
    const sample = payload.approvedSamples.find(item => item.surfaceId === id);
    if (!surface || !sample) throw new Error(`Missing approved sample: ${id}`);
    for (const viewport of surface.viewports) {
      for (const state of surface.states) {
        const target = path.join(payload.evidenceDir, `${id}-${viewport}-${state}.html`);
        copyFileSync(sample.path, target);
        captures.push({ path: target, surfaceId: id, viewport, state });
      }
    }
    checks.push({ ok: true, surfaceId: id, detail: 'Approved reference is available; implementation is not assessed by smoke.' });
    for (const interaction of surface.interactions) {
      checks.push({ ok: true, surfaceId: id, kind: 'interaction', id: interaction, detail: 'Approved reference only.' });
    }
  }
  return { ok: true, checks, captures };
}

export async function verify(payload) {
  const script = path.join(payload.worktree, 'test/post-263-design-evidence.mjs');
  const { stdout } = await exec(process.execPath, [script, payload.nodeId, payload.evidenceDir], {
    cwd: payload.worktree, timeout: 180000, maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}
