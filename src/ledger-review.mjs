// 台账审阅核查：PR diff 触碰的文件 × 台账 active 条目 → 触碰清单与豁免校验。
// 只做核查与结论输出；不判定审阅结论、不合并、不发 Hub 事件。台账读取与查询复用 fix-ledger.mjs。
import { readLedger, queryActive } from './fix-ledger.mjs';

const WAIVER_LINE = /^\s*ledger-waiver:(?:[ \t]+(\S+)(?:[ \t]+(\S.*?))?)?\s*$/;
const ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const WAIVER_FORMAT = 'ledger-waiver: <entry-id> <理由>';

/** 从 PR 描述解析豁免：返回 { valid:[{id,reason}], invalid:[{line,reason}] }。格式须为 `ledger-waiver: <entry-id> <理由>`。 */
export function parseWaivers(description) {
  const valid = [];
  const invalid = [];
  for (const raw of String(description ?? '').split(/\r?\n/)) {
    if (!/^\s*ledger-waiver\b/.test(raw)) continue;
    const match = WAIVER_LINE.exec(raw);
    if (!match || !match[1] || !match[2]) invalid.push({ line: raw.trim(), reason: `缺少条目 id 或理由，格式应为 ${WAIVER_FORMAT}` });
    else if (!ID_PATTERN.test(match[1])) invalid.push({ line: raw.trim(), reason: `条目 id 不是 kebab-case：${match[1]}` });
    else valid.push({ id: match[1], reason: match[2] });
  }
  return { valid, invalid };
}

const norm = (f) => String(f).replace(/^\.\//, '');
const hits = (guarded, touched) => {
  const g = norm(guarded);
  const t = norm(touched);
  if (g === t) return true;
  if (g.endsWith('/') && (t === g.slice(0, -1) || t.startsWith(g))) return true;
  if (t.endsWith('/') && (g === t.slice(0, -1) || g.startsWith(t))) return true;
  return false;
};

/**
 * 核查 PR：root 为目标项目根，files 为 diff 文件清单，description 为 PR 描述。
 * verdict：no-ledger（台账缺失，不阻塞）/ clear（未触碰）/ waived（触碰且全部有合法豁免，待 reviewer 确认理由）/ blocked（有触碰无豁免，P2）。
 */
export function reviewLedger({ root, files = [], description = '' }) {
  const ledger = readLedger(root);
  const waivers = parseWaivers(description);
  const base = { touched: [], invalidWaivers: waivers.invalid, unusedWaivers: [], ledgerProblems: ledger.problems };
  if (ledger.missing) {
    return { ...base, verdict: 'no-ledger', severity: null, summary: `无台账：${ledger.note}；不阻塞审阅` };
  }
  const changed = files.map(norm);
  const touched = queryActive(ledger, { files: changed }).entries.map((entry) => {
    const matchedFiles = changed.filter((t) => entry.files.some((g) => hits(g, t)));
    const waiver = waivers.valid.find((w) => w.id === entry.id) ?? null;
    return { id: entry.id, type: entry.type, title: entry.title, matchedFiles, waived: Boolean(waiver), waiver };
  });
  const touchedIds = new Set(touched.map((t) => t.id));
  const unusedWaivers = waivers.valid.filter((w) => !touchedIds.has(w.id));
  const unwaived = touched.filter((t) => !t.waived);
  const result = { ...base, touched, unusedWaivers };
  const invalidNote = waivers.invalid.length ? `；${waivers.invalid.length} 条豁免格式非法，按无豁免处理` : '';
  if (touched.length === 0) return { ...result, verdict: 'clear', severity: null, summary: `未触碰任何 active 台账条目${invalidNote}` };
  if (unwaived.length) {
    return { ...result, verdict: 'blocked', severity: 'P2', summary: `触碰 ${touched.length} 条 active 台账条目，其中 ${unwaived.map((t) => t.id).join('、')} 无豁免，按 P2 处理${invalidNote}` };
  }
  return { ...result, verdict: 'waived', severity: null, summary: `触碰 ${touched.length} 条 active 台账条目，均有豁免；须 reviewer 确认理由成立${invalidNote}` };
}
