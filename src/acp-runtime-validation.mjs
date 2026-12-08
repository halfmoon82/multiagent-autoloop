import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const RUNTIME_VALIDATION_TTL_MS = 6 * 60 * 60_000;
const digest = value => createHash('sha256').update(value).digest('hex');
const read = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const identities = new Map();
const writeFailures = new Set();

function fileIdentity(file) {
  const resolved = realpathSync(file);
  const stat = statSync(resolved);
  if (!stat.isFile()) throw new Error('ACP executable identity is not a file');
  const stamp = JSON.stringify([resolved, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
  if (!identities.has(stamp)) {
    if (identities.size > 128) identities.clear();
    identities.set(stamp, digest(readFileSync(resolved)));
  }
  return [resolved, stamp, identities.get(stamp)];
}

function commandIdentity(command) {
  const executable = command?.[0];
  if (!executable) throw new Error('ACP command is missing');
  const candidates = executable.includes(path.sep) ? [executable] : (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, executable));
  const resolved = candidates.find(file => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } });
  if (!resolved) throw new Error('ACP executable is unavailable');
  // Include launcher script files as well as the executable (e.g. node + cli.mjs).
  return [fileIdentity(resolved), ...command.slice(1).filter(arg => path.isAbsolute(arg)).flatMap(arg => {
    try { return [fileIdentity(arg)]; } catch { return []; }
  })];
}

// Only server-side registered launches construct this binding; HTTP payloads never supply it.
export function runtimeValidationContext(config, platformId, requestedModel, { legacyConsoleTransport = false } = {}) {
  if (!config.root || !requestedModel) return null;
  const platform = platformId.replace(/-tier-(light|standard|heavy)$/, '');
  const agents = read(config.rulesFile)?.agents || {};
  if (!['console-acp', 'hub-acp'].includes(agents[platformId]?.use)) return null;
  const family = Object.entries(agents).filter(([id]) => id === platform || ['light', 'standard', 'heavy'].some(tier => id === `${platform}-tier-${tier}`)).sort(([a], [b]) => a.localeCompare(b))
    .map(([id, agent]) => [id, legacyConsoleTransport && agent.use === 'hub-acp' ? { ...agent, use: 'console-acp' } : agent]);
  const registrationDigest = digest(JSON.stringify(family));
  const executableDigest = digest(JSON.stringify(family.map(([, agent]) => commandIdentity(agent.command))));
  const agent = agents[platformId];
  const command = [];
  for (let i = 0; i < agent.command.length; i++) {
    if (agent.command[i] === '--model' || agent.command[i] === '-m') { i++; continue; }
    if (/^(--model|-m)=/.test(agent.command[i])) continue;
    command.push(agent.command[i]);
  }
  // Both transports run the same registered ACP launcher; tier proofs must also be readable via the base platform.
  const use = agent.use === 'hub-acp' ? 'console-acp' : agent.use;
  const launchDigest = digest(JSON.stringify([use, agent.access || 'edit', command]));
  const fingerprint = digest(JSON.stringify([registrationDigest, executableDigest, launchDigest, requestedModel]));
  const directory = path.join(config.root, 'acp-runtime-validation');
  return { config, platformId, platform, requestedModel, registrationDigest, executableDigest, launchDigest, fingerprint, directory,
    file: path.join(directory, `${digest(JSON.stringify([platform, requestedModel, launchDigest]))}.json`),
    authFile: path.join(directory, `${digest(platform)}-auth.json`) };
}

function save(context, file, value) {
  try {
    mkdirSync(context.directory, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    renameSync(temporary, file);
    writeFailures.delete(file);
  } catch (error) { writeFailures.add(file); throw error; }
}
const authGeneration = context => {
  const auth = read(context.authFile);
  return auth?.registrationDigest === context.registrationDigest && auth?.executableDigest === context.executableDigest ? auth.generation : null;
};

export function beginRuntimeValidation(context, at = new Date()) {
  if (!context) return null;
  const attempt = { ...context, attempt: randomUUID(), authGeneration: authGeneration(context) };
  save(attempt, attempt.file, { status: 'pending', fingerprint: context.fingerprint, attempt: attempt.attempt, attemptedAt: at.toISOString(), requestedModel: context.requestedModel });
  return attempt;
}

export function finishRuntimeValidation(context, { success = false, reportedModel = null, authenticationFailure = false, at = new Date() } = {}) {
  if (!context) return;
  const current = runtimeValidationContext(context.config, context.platformId, context.requestedModel);
  if (current?.fingerprint !== context.fingerprint) return;
  if (authenticationFailure) save(context, context.authFile, { registrationDigest: context.registrationDigest, executableDigest: context.executableDigest, generation: randomUUID() });
  // A superseded attempt must not overwrite the newest result.
  if (read(context.file)?.attempt !== context.attempt) return;
  const passed = success && reportedModel === context.requestedModel && authGeneration(context) === context.authGeneration;
  save(context, context.file, {
    status: passed ? 'recent-success' : 'failed', source: passed ? 'server-acp-prompt' : 'server-acp-session',
    fingerprint: context.fingerprint, registrationDigest: context.registrationDigest, executableDigest: context.executableDigest, launchDigest: context.launchDigest,
    attempt: context.attempt, authGeneration: context.authGeneration,
    requestedModel: context.requestedModel, reportedModel,
    attemptedAt: at.toISOString(),
    ...(passed ? { verifiedAt: at.toISOString(), expiresAt: new Date(at.getTime() + RUNTIME_VALIDATION_TTL_MS).toISOString() } : {}),
  });
}

export function readRuntimeValidation(context, at = new Date()) {
  const unknown = { status: 'unverified', requestedModel: context?.requestedModel || null };
  if (!context) return unknown;
  if (writeFailures.has(context.file) || writeFailures.has(context.authFile)) return { ...unknown, status: 'failed' };
  const proof = read(context.file);
  if (!proof) return unknown;
  if (proof.fingerprint !== context.fingerprint) return { ...unknown, status: 'invalidated' };
  const { source, requestedModel, reportedModel = null, attemptedAt, verifiedAt, expiresAt } = proof;
  let status = proof.status;
  if (status === 'recent-success') {
    if (authGeneration(context) !== proof.authGeneration) status = 'failed';
    else if (reportedModel !== requestedModel || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(verifiedAt) > at.getTime() || at.getTime() >= Date.parse(expiresAt)) status = 'expired';
  }
  return { status, source, requestedModel, reportedModel, attemptedAt, verifiedAt, expiresAt };
}
