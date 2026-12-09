import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const MODES = new Set(['unknown', 'subscription', 'pay-as-you-go']);

export function readBillingSnapshot(runDirectory) {
  try {
    if (existsSync(path.join(runDirectory, 'billing-snapshot-invalid'))) return null;
    const value = JSON.parse(readFileSync(path.join(runDirectory, 'billing-snapshot.json'), 'utf8'));
    return typeof value?.platform === 'string' && value.platform && MODES.has(value.mode)
      ? { platform: value.platform, mode: value.mode } : null;
  } catch { return null; }
}

export function captureBillingSnapshot({ root, contextFile, platform }) {
  if (typeof platform !== 'string' || !platform) throw new Error('缺少执行平台');
  const runs = path.join(realpathSync(root), 'worker', 'runs');
  const context = realpathSync(contextFile);
  const relative = path.relative(runs, context);
  if (!/^[0-9]+-[0-9]+[\\/]context\.json$/.test(relative)) throw new Error('计费快照路径不属于 Hub 运行目录');
  return captureAt(root, path.dirname(context), platform);
}

// Direct normal/design ACP processes have no Hub run. Keep an independent,
// immutable launch snapshot under the console session UUID; never invent a run.
export function captureSessionBillingSnapshot({ root, sessionId, platform }) {
  if (!/^[a-f0-9-]{36}$/i.test(sessionId) || typeof platform !== 'string' || !platform) throw new Error('计费快照会话身份无效');
  const dir = path.join(realpathSync(root), 'console-billing', sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return captureAt(root, dir, platform);
}

function captureAt(root, dir, platform) {
  const file = path.join(dir, 'billing-snapshot.json');
  let mode = 'unknown';
  try {
    const settings = JSON.parse(readFileSync(path.join(root, 'platform-models.json'), 'utf8'));
    const configured = settings?.billingByPlatform?.[platform];
    if (MODES.has(configured)) mode = configured;
  } catch { /* 未配置或损坏的配置不能推断计费方式 */ }
  try { writeFileSync(file, JSON.stringify({ platform, mode }) + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const snapshot = readBillingSnapshot(dir);
  if (!snapshot || snapshot.platform !== platform) {
    try { writeFileSync(path.join(dir, 'billing-snapshot-invalid'), '', { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw Object.assign(new Error('无法使冲突的计费快照失效'), { code: 'BILLING_SNAPSHOT_UNSAFE' });
    }
    return null;
  }
  return snapshot;
}
