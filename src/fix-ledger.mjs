// 修复台账（防回退）：目标项目 docs/fix-ledger.jsonl 的读写、校验与查询。
// JSONL append-only，一行一条已修缺陷（fix）或已定决策（decision）；原子写；台账缺失降级为空集合。
// 只拥有台账格式与存取；不做业务判断，不发 Hub 事件，不接派发/审阅（由其他模块消费）。
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const LEDGER_RELATIVE_PATH = 'docs/fix-ledger.jsonl';

const ALLOWED = new Set(['id', 'date', 'type', 'title', 'summary', 'source', 'regressionTest', 'decisionRef', 'files', 'status', 'supersedes', 'gap']);
const ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const PERSONAL_PATH = /\/(?:Users|Volumes|home)\//;

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isRelative = (value) => isText(value) && !path.isAbsolute(value) && !/^[a-zA-Z]:[\\/]/.test(value) && !value.split(/[\\/]/).includes('..');

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** 校验单条台账条目；返回 { ok, errors:[{field,message}] }。root 给出时额外核对回归测试文件存在。 */
export function validateEntry(entry, { root } = {}) {
  const errors = [];
  const bad = (field, message) => errors.push({ field, message });
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, errors: [{ field: '(entry)', message: '条目必须是 JSON 对象' }] };
  }
  for (const key of Object.keys(entry)) if (!ALLOWED.has(key)) bad(key, `未知字段 ${key}`);
  if (!isText(entry.id) || !ID_PATTERN.test(entry.id)) bad('id', 'id 须为 ASCII kebab-case（小写字母/数字，连字符分隔）');
  if (!validDate(entry.date)) bad('date', 'date 须为真实日期 YYYY-MM-DD');
  if (entry.type !== 'fix' && entry.type !== 'decision') bad('type', 'type 只能是 fix 或 decision');
  if (!isText(entry.title)) bad('title', '请填写 title');
  if (!isText(entry.summary)) bad('summary', '请填写 summary');
  if (entry.status !== 'active' && entry.status !== 'superseded') bad('status', 'status 只能是 active 或 superseded');
  if (entry.supersedes != null && (!isText(entry.supersedes) || !ID_PATTERN.test(entry.supersedes))) bad('supersedes', 'supersedes 须为 null 或既有条目 id');
  if (entry.gap != null && !isText(entry.gap)) bad('gap', 'gap 须为非空说明文字');

  if (!Array.isArray(entry.files) || (entry.type === 'fix' && entry.files.length === 0)) bad('files', 'files 须为相对路径数组（fix 至少一项）');
  else if (!entry.files.every(isRelative)) bad('files', 'files 只能是仓库内相对路径（不含绝对路径与 ..）');

  if (entry.source != null) {
    const source = entry.source;
    const okShape = source && typeof source === 'object' && !Array.isArray(source)
      && Object.keys(source).every((k) => ['pr', 'commit', 'issue'].includes(k))
      && ['pr', 'issue'].every((k) => source[k] == null || (Number.isInteger(source[k]) && source[k] > 0))
      && (source.commit == null || (typeof source.commit === 'string' && /^[0-9a-f]{7,40}$/.test(source.commit)));
    if (!okShape) bad('source', 'source 只允许 pr/issue（正整数）与 commit（7–40 位十六进制）');
  }

  if (entry.type === 'fix') {
    if (!isRelative(entry.regressionTest)) bad('regressionTest', 'type=fix 必须有 regressionTest（仓库内相对路径）');
    else if (root && !existsSync(path.join(root, entry.regressionTest))) bad('regressionTest', `回归测试文件不存在：${entry.regressionTest}`);
  } else if (entry.type === 'decision' && !isText(entry.decisionRef)) {
    bad('decisionRef', 'type=decision 必须有 decisionRef（决策出处）');
  }
  if (entry.regressionTest != null && entry.type !== 'fix' && !isRelative(entry.regressionTest)) bad('regressionTest', 'regressionTest 须为相对路径');

  for (const key of ['title', 'summary', 'decisionRef', 'gap', 'regressionTest']) {
    if (typeof entry[key] === 'string' && PERSONAL_PATH.test(entry[key])) bad(key, '台账不得写入个人绝对路径');
  }
  if (Array.isArray(entry.files) && entry.files.some((f) => typeof f === 'string' && PERSONAL_PATH.test(f))) bad('files', '台账不得写入个人绝对路径');
  return { ok: errors.length === 0, errors };
}

const ledgerFile = (root) => path.join(root, LEDGER_RELATIVE_PATH);

/** 读台账。缺失返回空集合并标注 missing；坏行跳过并记入 problems（含行号），不抛错。 */
export function readLedger(root) {
  const file = ledgerFile(root);
  if (!existsSync(file)) return { entries: [], problems: [], missing: true, note: `台账文件缺失（${LEDGER_RELATIVE_PATH}），按无台账处理` };
  const entries = [];
  const problems = [];
  readFileSync(file, 'utf8').split('\n').forEach((raw, index) => {
    if (!raw.trim()) return;
    let parsed;
    try { parsed = JSON.parse(raw); } catch { problems.push({ line: index + 1, errors: [{ field: '(line)', message: '不是合法 JSON' }] }); return; }
    const result = validateEntry(parsed);
    if (result.ok) entries.push(parsed); else problems.push({ line: index + 1, errors: result.errors });
  });
  return { entries, problems, missing: false, note: '' };
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function withLock(file, fn, { timeoutMs = 5000, staleMs = 30000 } = {}) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { closeSync(openSync(lock, 'wx')); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try { if (Date.now() - statSync(lock).mtimeMs > staleMs) unlinkSync(lock); } catch { /* 锁恰好消失 */ }
      if (Date.now() > deadline) throw new Error('台账正被其他写入占用，请稍后重试');
      sleepSync(50);
    }
  }
  try { return fn(); } finally { try { unlinkSync(lock); } catch { /* 已被回收 */ } }
}

function writeAtomic(file, content) {
  const tmp = `${file}.${process.pid}-${Date.now()}.tmp`;
  try {
    const fd = openSync(tmp, 'w');
    try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* 临时文件未创建 */ }
    throw error;
  }
}

/** 追加一条（checkPaths=true 时同时核对回归测试文件存在）。非法条目/重复 id/supersedes 悬空 → { ok:false, errors } 且不写盘；写盘失败抛错且原文件不变。 */
export function appendEntry(root, entry, { checkPaths = false } = {}) {
  const checked = validateEntry(entry, checkPaths ? { root } : {});
  if (!checked.ok) return checked;
  const file = ledgerFile(root);
  mkdirSync(path.dirname(file), { recursive: true });
  return withLock(file, () => {
    const existing = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const known = new Set(readLedger(root).entries.map((e) => e.id));
    const errors = [];
    if (known.has(entry.id)) errors.push({ field: 'id', message: `id 已存在：${entry.id}` });
    if (entry.supersedes && !known.has(entry.supersedes)) errors.push({ field: 'supersedes', message: `supersedes 指向不存在的条目：${entry.supersedes}` });
    if (errors.length) return { ok: false, errors };
    const base = existing && !existing.endsWith('\n') ? `${existing}\n` : existing;
    writeAtomic(file, `${base}${JSON.stringify(entry)}\n`);
    return { ok: true, errors: [] };
  });
}

const trimDir = (value) => value.replace(/^\.\//, '');
function fileHit(guarded, touched) {
  const g = trimDir(guarded);
  const t = trimDir(touched);
  const gDir = g.endsWith('/') ? g : null;
  const tDir = t.endsWith('/') ? t : null;
  if (g === t) return true;
  if (gDir && (t === gDir.slice(0, -1) || t.startsWith(gDir))) return true;
  if (tDir && (g === tDir.slice(0, -1) || g.startsWith(tDir))) return true;
  return false;
}

/** 条目当前是否仍生效：显式 superseded，或被任一后续条目的 supersedes 指向，都不再拦截。 */
export function activeEntries(entries) {
  const replaced = new Set(entries.map((e) => e.supersedes).filter(Boolean));
  return entries.filter((e) => e.status === 'active' && !replaced.has(e.id));
}

/** 查询 active 条目：files 命中守护路径（精确或目录前缀），keywords 命中 id/title/summary（任一）。
 *  两者都给时取并集；都不给返回全部 active。total 为 active 总数，供调用方注明截断。 */
export function queryActive(ledger, { files = [], keywords = [] } = {}) {
  const active = activeEntries(ledger?.entries ?? []);
  const wantsFiles = files.length > 0;
  const wantsWords = keywords.length > 0;
  const words = keywords.map((w) => String(w).toLowerCase()).filter(Boolean);
  const entries = (wantsFiles || wantsWords) ? active.filter((entry) => {
    const byFile = wantsFiles && entry.files.some((g) => files.some((t) => fileHit(g, t)));
    const hay = `${entry.id}\n${entry.title}\n${entry.summary}`.toLowerCase();
    const byWord = wantsWords && words.some((w) => hay.includes(w));
    return byFile || byWord;
  }) : active;
  return { entries, total: active.length, missing: Boolean(ledger?.missing), note: ledger?.note ?? '' };
}
