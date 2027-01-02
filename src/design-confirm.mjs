// 设计稿确认卡（设计稿 ⑥）：设计会话的计划带设计稿时，在「待我处理」出「设计稿待确认」卡。
// 确认只由主人产生：点卡（网页/App）或在会话里口头确认，二者等效；系统不代主人确认。
// 确认记录确认人、时间与设计稿摘要；设计稿改动后摘要变化，已有确认失效并提示重新确认。
// 开发中的设计偏差只在卡片报告并走返工（见 requestRevision），不再要主人确认。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export class DesignConfirmError extends Error {
  constructor(message, { status = 400 } = {}) {
    super(message);
    this.name = 'DesignConfirmError';
    this.status = status;
  }
}

const SESSION_ID = /^[0-9A-Za-z-]{1,80}$/;
const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;
const MAX_NOTE = 600;
const SOURCE_LABELS = { web: '网页卡片', app: 'App 卡片', word: '会话口头确认' };
const sha256 = value => createHash('sha256').update(value).digest('hex');
const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const normRel = value => String(value ?? '').replace(/\\/g, '/').trim().replace(/^\.\//, '');
const canonical = value => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};

// ---- 设计稿摘要：读取候选计划，对清单与全部产物字节取哈希 ----
function inside(root, relative) {
  if (typeof relative !== 'string' || !relative.trim() || path.isAbsolute(relative)) return null;
  const resolved = path.resolve(root, relative);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`) ? resolved : null;
}

function fileDigest(file) {
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size > MAX_ARTIFACT_BYTES) return 'unreadable';
    return sha256(readFileSync(file));
  } catch { return 'missing'; }
}

const statSig = file => { try { const info = statSync(file); return `${info.mtimeMs}:${info.size}`; } catch { return 'x'; } };

// 返回 null = 没有带设计稿的计划（不出卡）。设计稿文件损坏时也按「没有」处理，不抛错。
// cache（Map）按文件修改时间与大小判断是否需要重算摘要：会话列表被频繁轮询，不能每次都重读全部产物。
export function readSessionDesign(projectRoot, cache = null, scope = null) {
  if (!projectRoot) return null;
  const planIds = scope?.planIds instanceof Set ? scope.planIds : new Set();
  const artifacts = new Set([...(scope?.artifacts || [])].map(normRel).filter(Boolean));
  if (scope && !planIds.size && !artifacts.size) return null;
  const root = path.resolve(String(projectRoot));
  const plansDir = path.join(root, 'docs', 'dag-plans');
  let best = null;
  let names = [];
  try { names = readdirSync(plansDir).filter(name => name.endsWith('.json')); } catch { return null; }
  const planSigs = [];
  for (const name of names) {
    const file = path.join(plansDir, name);
    planSigs.push(`${name}:${statSig(file)}`);
  }
  const quick = planSigs.join('|');
  const cacheKey = scope ? `${root}\0${[...planIds].sort().join(',')}\0${[...artifacts].sort().join(',')}` : root;
  const hit = cache?.get(cacheKey);
  if (hit && !artifacts.size && hit.quick === quick && hit.inputs === hit.currentInputs()) return hit.design;
  for (const name of names) {
    try {
      const file = path.join(plansDir, name);
      const plan = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof plan?.design?.manifestPath !== 'string') continue;
      const planId = name.replace(/\.json$/, '');
      if (scope && !planIds.has(planId)) {
        const manifestFile = inside(root, plan.design.manifestPath);
        if (!manifestFile || !artifacts.size) continue;
        const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
        const paths = [
          plan.design.manifestPath,
          ...(Array.isArray(manifest?.artifacts) ? manifest.artifacts.map(item => item?.path) : []),
          ...(Array.isArray(manifest?.surfaces) ? manifest.surfaces.flatMap(item => (Array.isArray(item?.referencePaths) ? item.referencePaths : [])) : []),
        ].map(normRel).filter(Boolean);
        if (!paths.some(item => artifacts.has(item))) continue;
      }
      const mtime = statSync(file).mtimeMs;
      if (!best || mtime > best.mtime) best = { plan, mtime, planId };
    } catch { /* 坏计划跳过 */ }
  }
  const remember = (design, files = []) => {
    if (!cache) return design;
    const currentInputs = () => files.map(file => `${file}:${statSig(file)}`).join('|');
    cache.set(cacheKey, { quick, design, inputs: currentInputs(), currentInputs });
    return design;
  };
  if (!best) return remember(null);
  const manifestFile = inside(root, best.plan.design.manifestPath);
  if (!manifestFile) return remember(null);
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestFile, 'utf8')); } catch { return remember(null, [manifestFile]); }
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.surfaces) || !Array.isArray(manifest.artifacts)) return remember(null, [manifestFile]);
  const targets = manifest.artifacts.map(artifact => inside(root, artifact?.path));
  const files = manifest.artifacts.map((artifact, index) => ({ path: String(artifact?.path ?? ''), sha256: targets[index] ? fileDigest(targets[index]) : 'escaped' }));
  const digest = sha256(canonical({ manifest, files }));
  const title = clean(best.plan.title || manifest.title || manifest.designId, 80) || '设计稿';
  const preview = manifest.surfaces.flatMap(surface => (Array.isArray(surface?.referencePaths) ? surface.referencePaths : [])).find(item => typeof item === 'string' && /\.html?$/i.test(item));
  const design = { planId: best.planId, digest, title, surfaceCount: manifest.surfaces.length, summary: `${title} · ${manifest.surfaces.length} 个设计面`, previewPath: preview || null };
  return remember(design, [manifestFile, ...targets.filter(Boolean)]);
}

// ---- 状态机（纯函数，可测） ----
export function createDesignConfirmState() {
  return { planId: null, digest: null, summary: '', title: '', surfaceCount: 0, previewPath: null, status: 'pending', confirmation: null, invalidated: null, revision: null };
}

// design:confirm-digest-invalidate 设计稿改动后摘要变化：已有确认失效并提示重新确认；返回是否有变化需落盘。
export function observeDesign(state, design, { now = () => new Date() } = {}) {
  if (!design) return false;
  const same = state.digest === design.digest && state.planId === design.planId;
  const meta = { title: design.title, surfaceCount: design.surfaceCount, previewPath: design.previewPath, summary: design.summary };
  if (same) {
    const changed = Object.keys(meta).some(key => state[key] !== meta[key]);
    Object.assign(state, meta);
    return changed;
  }
  const first = state.digest === null;
  if (!first && state.status === 'confirmed') {
    state.status = 'invalidated';
    state.invalidated = { at: now().toISOString(), previousDigest: state.confirmation?.digest ?? state.digest, previousConfirmation: state.confirmation };
    state.confirmation = null;
  } else if (!first && state.status === 'revise') {
    state.status = 'pending';
  }
  state.planId = design.planId;
  state.digest = design.digest;
  Object.assign(state, meta);
  return true;
}

// 摘要不匹配时拒绝记录确认：卡片上看到的设计稿已不是现在的设计稿。
function assertCurrent(state, digest) {
  if (state.digest === null) throw new DesignConfirmError('这个会话没有待确认的设计稿', { status: 404 });
  if (typeof digest !== 'string' || digest !== state.digest) throw new DesignConfirmError('设计稿已更新，卡片上的摘要已过期，请刷新后重新确认', { status: 409 });
}

// design:confirm-by-click / design:confirm-by-word 共用：记录确认人、时间、设计稿摘要。
export function confirmDesign(state, digest, { by = '主人', source = 'web', now = () => new Date() } = {}) {
  assertCurrent(state, digest);
  if (state.status === 'confirmed') return state.confirmation;
  state.confirmation = { by: clean(by, 40) || '主人', at: now().toISOString(), digest: state.digest, summary: state.summary, source };
  state.status = 'confirmed';
  state.invalidated = null;
  state.revision = null;
  return state.confirmation;
}

// 需要修改：回到设计会话，旧确认作废。
export function requestRevision(state, digest, note, { by = '主人', source = 'web', now = () => new Date() } = {}) {
  assertCurrent(state, digest);
  const text = clean(note, MAX_NOTE);
  if (!text) throw new DesignConfirmError('请写明要改什么', { status: 400 });
  state.status = 'revise';
  state.confirmation = null;
  state.revision = { by: clean(by, 40) || '主人', at: now().toISOString(), note: text, source };
  return state.revision;
}

// design:confirm-by-word 口头确认：整句必须明确指向设计稿并表示确认；疑问、讨论、迟疑、否定一律不记录。
const NOT_AN_ANSWER = /[?？]|吗|呢|么|会不会|是不是|要不要|能不能|行不行|好不好|还没|没想好|不确定|不一定|也许|或许|可能|大概|先别|等等|等一下|再说|但是|不过|可是|先别/;
const SPOKEN_CONFIRM = [
  /^(?:(?:好的?|行|嗯+|ok)[，,、\s]*)?(?:我)?(?:确认|同意|批准|通过|认可)(?:了)?(?:这份|这个|该|本)?设计稿(?:吧|了)?$/i,
  /^(?:(?:好的?|行|嗯+|ok)[，,、\s]*)?(?:这份|这个|该|本)?设计稿(?:我)?(?:确认|同意|批准|通过|认可)(?:了|吧)?$/i,
  /^(?:(?:好的?|行|嗯+|ok)[，,、\s]*)?设计稿(?:没问题|可以|ok)(?:了|吧)?$/i,
];
export function isSpokenConfirm(message) {
  const said = String(message ?? '').trim().replace(/[。！!.~～\s]+$/, '');
  if (!said || said.length > 40 || NOT_AN_ANSWER.test(said)) return false;
  return SPOKEN_CONFIRM.some(pattern => pattern.test(said));
}

export function publicDesignConfirm(state) {
  if (!state || state.digest === null) return null;
  const sourceLabel = state.confirmation ? SOURCE_LABELS[state.confirmation.source] || '卡片' : null;
  return {
    status: state.status, planId: state.planId, title: state.title, summary: state.summary, surfaceCount: state.surfaceCount,
    digest: state.digest, previewPath: state.previewPath,
    confirmation: state.confirmation ? { ...state.confirmation, sourceLabel } : null,
    invalidated: state.invalidated ? { at: state.invalidated.at } : null,
    revision: state.revision ? { ...state.revision } : null,
  };
}

export function reviseText(view, note) {
  return `【设计稿需要修改】主人看过设计稿「${view.summary}」，要求修改：${note}\n之前的确认已作废。请按这条意见修订设计稿，改完后主人会重新确认；确认前不进入拆解。`;
}

// ---- 旁车：<root>/<会话 id>.design-confirm.json，重启后确认记录不丢；缺失或损坏按空状态 ----
const sidecar = (root, sessionId) => (root && SESSION_ID.test(String(sessionId ?? '')) ? path.join(root, `${sessionId}.design-confirm.json`) : null);

export function readDesignConfirmState(root, sessionId) {
  const file = sidecar(root, sessionId);
  const state = createDesignConfirmState();
  if (!file) return state;
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof data?.digest !== 'string') return state;
    return { ...state, ...data, status: ['pending', 'confirmed', 'revise', 'invalidated'].includes(data.status) ? data.status : 'pending' };
  } catch { return state; }
}

export function writeDesignConfirmState(root, sessionId, state) {
  const file = sidecar(root, sessionId);
  if (!file) return;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

// ---- 服务：给 server.mjs 用，按会话 id 持有状态；session = { id, kind, cwd } ----
export function createDesignConfirmService({ root = null, now = () => new Date(), readDesign = readSessionDesign } = {}) {
  const states = new Map();
  const designCache = new Map();
  const save = (id, state) => {
    try { writeDesignConfirmState(root, id, state); } catch { console.error('[design-confirm] 确认状态写入失败，仅保留在内存'); }
  };
  const isDesign = session => Boolean(session?.id) && (session.kind || 'scheduling') === 'design';
  const sessionDesignScope = session => {
    const planIds = new Set();
    const artifacts = new Set(
      (Array.isArray(session.artifacts) ? session.artifacts : [])
        .map(item => normRel(typeof item === 'string' ? item : item?.path))
        .filter(Boolean),
    );
    const sources = [
      session.prompt,
      ...(Array.isArray(session.messages) ? session.messages.map(item => item?.text) : []),
      ...artifacts,
    ];
    for (const source of sources) {
      for (const match of String(source || '').matchAll(/(?:^|[^\w/.])(?:\.\/)?docs\/dag-plans\/([a-zA-Z0-9][a-zA-Z0-9._-]*)\.json\b/g)) {
        planIds.add(match[1]);
      }
    }
    return { planIds, artifacts };
  };
  function load(session) {
    if (!isDesign(session)) return null;
    const projectRoot = session.cwd || session.project;
    const scope = sessionDesignScope(session);
    const design = readDesign === readSessionDesign
      ? readDesign(projectRoot, designCache, scope)
      : readDesign(projectRoot, designCache);
    if (!design) return createDesignConfirmState();
    let state = states.get(session.id);
    if (!state) { state = readDesignConfirmState(root, session.id); states.set(session.id, state); }
    if (observeDesign(state, design, { now })) save(session.id, state);
    return state;
  }
  return {
    view(session) { const state = load(session); return state ? publicDesignConfirm(state) : null; },
    annotate(sessions) {
      return (Array.isArray(sessions) ? sessions : []).map(session => {
        if (!isDesign(session)) return session;
        const designConfirm = this.view(session);
        return designConfirm ? { ...session, designConfirm } : session;
      });
    },
    confirm(session, digest, { by = '主人', source = 'web' } = {}) {
      const state = load(session);
      if (!state) throw new DesignConfirmError('只有设计会话有设计稿确认卡', { status: 400 });
      const confirmation = confirmDesign(state, digest, { by, source, now });
      save(session.id, state);
      return { confirmation, designConfirm: publicDesignConfirm(state) };
    },
    revise(session, digest, note, { by = '主人', source = 'web' } = {}) {
      const state = load(session);
      if (!state) throw new DesignConfirmError('只有设计会话有设计稿确认卡', { status: 400 });
      const revision = requestRevision(state, digest, note, { by, source, now });
      save(session.id, state);
      return { revision, designConfirm: publicDesignConfirm(state), text: reviseText(publicDesignConfirm(state), revision.note) };
    },
    // 口头确认：只在卡片待确认/已失效时、且整句是明确确认句式才记录；返回是否记录。
    spoken(session, text) {
      const state = load(session);
      if (!state || state.digest === null || !['pending', 'invalidated'].includes(state.status) || !isSpokenConfirm(text)) return false;
      confirmDesign(state, state.digest, { by: '主人', source: 'word', now });
      save(session.id, state);
      return true;
    },
  };
}
