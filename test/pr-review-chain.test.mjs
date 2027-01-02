// PR 审阅走 Hub 事件链：识别开 PR、登记审阅、回传结论、返工闭环。普通会话不自己派发审阅、不在会话里等结果。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  MAX_REVIEW_ROUNDS, MAX_SAME_HEAD_REREVIEWS, buildReviewReport, buildReviewRequest, isAlignmentGateOnlySummary, isWaitingForCiSummary,
  normalizeRereviewRound, parsePrCreate, parseReviewVerdict, prNumberFromEventId, reviewRequestId,
  reviewRoundsExhausted, splitStatements, summaryTail, generatedPrRules, prChainEventType, prNumberFromSubject, repoFromRemote, resolvePrRoute,
} from '../src/pr-review-chain.mjs';
import { SWEEP_STATE_FILE, createPrReviewSweeper, findCreatedPrs, readRecentAudit, registerPrForReview, reviewablePr } from '../src/pr-review-sweep.mjs';

const T0 = Date.parse('2026-12-04T02:00:00Z');
const audit = (command, over = {}) => ({ at: '2026-12-04T01:50:00Z', kind: 'normal', decision: 'allowed', toolKind: 'execute', session: 'sess-a', project: '/p', command, ...over });

test('识别创建 PR：取 --head 分支，兼容 owner:branch、-H、--repo；引号内与 heredoc 正文里提到 gh pr create 不算', () => {
  assert.deepEqual(parsePrCreate('gh pr create --base main --head fix/x --title "t"'), { head: 'fix/x', repo: null, base: 'main' });
  assert.equal(parsePrCreate('gh pr create -H me:feat/y -R halfmoon82/multiagent-autoloop --title t').head, 'feat/y');
  assert.equal(parsePrCreate('gh pr create --head=chore/z --repo=a/b').repo, 'a/b');
  assert.equal(parsePrCreate('git push -u origin fix/x 2>&1 | tail -2; gh pr create --head fix/x --title "x"').head, 'fix/x');
  assert.equal(parsePrCreate('echo "run gh pr create --head fix/x later"'), null, '引号内的提到不算');
  assert.equal(parsePrCreate('git commit -m "gh pr create is next"'), null);
  assert.equal(parsePrCreate('gh pr create --title "no head"').head, null, '缺 --head 返回 head=null，由巡检回退当前分支');
  assert.equal(parsePrCreate('gh pr create --head --title x').head, null, '--head 后面跟的是另一个 flag 不当分支');
  assert.equal(parsePrCreate('gh pr create --head "bad branch;rm -rf"'), null, '分支名含非法字符不接');
  assert.equal(parsePrCreate('gh pr create --head fix/x --repo "not a repo"'), null);
  assert.deepEqual(splitStatements('a && b; c\nd || e'), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(splitStatements('echo "a && b" && c'), ['echo "a && b"', 'c']);
});

test('只认普通会话放行的 execute 记录，且在回看窗口内；设计/调度会话、被拒、被询问的不算', () => {
  const rows = [
    audit('gh pr create --head fix/a --title t'),
    audit('gh pr create --head fix/design --title t', { kind: 'design' }),
    audit('gh pr create --head fix/sched --title t', { kind: 'scheduling' }),
    audit('gh pr create --head fix/denied --title t', { decision: 'denied' }),
    audit('gh pr create --head fix/asked --title t', { decision: 'asked' }),
    audit('gh pr create --head fix/read --title t', { toolKind: 'read' }),
    audit('gh pr create --head fix/old --title t', { at: '2026-12-03T01:00:00Z' }),
    audit('gh pr create --title "no head"'),
  ];
  assert.deepEqual(findCreatedPrs(rows, { now: T0 }).map(item => item.head), ['fix/a', null]);
});

test('审阅请求：subject=pr-<号>、type=chain.pr.review，同一 PR 同一提交 ID 相同，换提交或升档轮次换 ID，detail 带 minTier 与 escalationRound', () => {
  const a = buildReviewRequest({ repo: 'o/r', pr: 7, branch: 'fix/x', headSha: 'abc', session: 's1', project: '/p' });
  assert.equal(a.type, 'chain.pr.review');
  assert.equal(a.subject, 'pr-7');
  assert.deepEqual(JSON.parse(a.detail), { pr: 7, branch: 'fix/x', repo: 'o/r', headSha: 'abc', authorSession: 's1', project: '/p', round: 1, minTier: 'light', escalationRound: 0 });
  assert.equal(a.id, reviewRequestId({ repo: 'o/r', pr: 7, head: 'abc' }));
  assert.notEqual(a.id, reviewRequestId({ repo: 'o/r', pr: 7, head: 'def' }));
  const esc1 = buildReviewRequest({ repo: 'o/r', pr: 7, branch: 'fix/x', headSha: 'abc', session: 's1', project: '/p', minTier: 'standard', escalationRound: 1 });
  const esc2 = buildReviewRequest({ repo: 'o/r', pr: 7, branch: 'fix/x', headSha: 'abc', session: 's1', project: '/p', minTier: 'heavy', escalationRound: 2 });
  assert.notEqual(esc1.id, a.id, '同提交升档轮次不同，幂等 ID 必须不同');
  assert.notEqual(esc2.id, esc1.id, '不同升档轮次 ID 必须不同');
  assert.equal(esc1.id, reviewRequestId({ repo: 'o/r', pr: 7, head: 'abc', escalationRound: 1 }));
  assert.equal(prNumberFromEventId(esc1.id), 7, '升档事件 ID 仍可解析出 PR 号');
  assert.equal(JSON.parse(esc1.detail).minTier, 'standard');
  assert.equal(JSON.parse(esc1.detail).escalationRound, 1);
  const capped = buildReviewRequest({ repo: 'o/r', pr: 7, branch: 'fix/x', headSha: 'abc', session: 's1', project: '/p', minTier: 'xhigh', escalationRound: 1 });
  assert.equal(JSON.parse(capped.detail).minTier, 'heavy', 'minTier 最高封顶 heavy，绝不进入 xhigh');
  assert.throws(() => buildReviewRequest({ repo: 'o/r', pr: 0 }), /PR 号/);
  assert.throws(() => buildReviewRequest({ repo: 'bad repo', pr: 1 }), /仓库/);
  assert.ok(a.summary.length <= 80);
  assert.ok(esc1.summary.length <= 80);
});

test('审阅结论解析：MERGED / CHANGES / CLEAN / 待主人确认 / 占位被占 / 返工完成与阻塞 / 无法识别', () => {
  assert.deepEqual(parseReviewVerdict('MERGED: #596\n其后是要点'), { kind: 'merged', pr: 596, line: 'MERGED: #596' });
  assert.equal(parseReviewVerdict('VERDICT: CHANGES').kind, 'changes');
  assert.equal(parseReviewVerdict('VERDICT: CLEAN bbf4b9f1').kind, 'clean');
  assert.equal(parseReviewVerdict('VERDICT: APPROVE-PENDING-CONFIRM').kind, 'needs-owner');
  assert.equal(parseReviewVerdict('NEED-DESIGN-CONFIRM').kind, 'needs-owner');
  assert.equal(parseReviewVerdict('SKIPPED: 他人占位 sched-rev-525').kind, 'skipped');
  assert.equal(parseReviewVerdict('REWORK-DONE: 3').kind, 'rework-done');
  assert.equal(parseReviewVerdict('REWORK-DONE: 3').count, 3);
  assert.equal(parseReviewVerdict('REWORK-DONE: 0').kind, 'rework-done');
  assert.equal(parseReviewVerdict('REWORK-DONE: 0').count, 0);
  assert.equal(parseReviewVerdict('REWORK-BLOCKED: 缺权限').kind, 'blocked');
  assert.equal(parseReviewVerdict('').kind, 'unknown');
  assert.equal(parseReviewVerdict('我觉得没问题').kind, 'unknown');
  // 结论行前面有过程叙述时仍要认出来（run 60711 实况），但只在开头几行、且整行以判定词开头
  assert.equal(parseReviewVerdict('先读 context.json，确认仓库一致。\n已占位。\nVERDICT: CHANGES\n\n## 拦截项').kind, 'changes');
  assert.equal(parseReviewVerdict('过程一句\nREWORK-DONE: 2').count, 2);
  assert.equal(parseReviewVerdict('我核对过，没有看到 VERDICT: CLEAN 这种写法。\n继续说明').kind, 'unknown');
  // 末尾优先：前置叙述再长，全文最后的结论也要认（run 67180 修复后口径）；但开头几行之外、后面还有正文的不认
  assert.equal(parseReviewVerdict(`${Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行过程`).join('\n')}\nVERDICT: CHANGES`).kind, 'changes', '全文末尾的结论');
  assert.equal(parseReviewVerdict(`${Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行过程`).join('\n')}\nVERDICT: CHANGES\n后面还有正文`).kind, 'unknown', '中段结论不认');
  // 结论接在第一行末尾：中台回执只留第一行，不认就整轮变 unknown（run 62500 实况）
  assert.equal(parseReviewVerdict('我会先阅读 AGENT_GUIDE.md，并检查本轮的情况。仓库匹配。现在占用审查占位。VERDICT: CHANGES').kind, 'changes');
  assert.equal(parseReviewVerdict('占位已释放；VERDICT: CHANGES').kind, 'changes');
  assert.equal(parseReviewVerdict('结论：VERDICT：CHANGES').kind, 'changes');
  assert.equal(parseReviewVerdict('如果 CI 红就输出 VERDICT: CLEAN x 的写法').kind, 'unknown', '行尾放宽只给 CHANGES');
  assert.equal(parseReviewVerdict('过程里提到 VERDICT: CHANGES 但后面还有话').kind, 'unknown');
  assert.equal(parseReviewVerdict("I'll start by reading the guide and context.REWORK-DONE: 2").count, 2);
  assert.equal(parseReviewVerdict('返工完成，改了 3 个文件；REWORK-DONE: 3').count, 3);
  assert.equal(parseReviewVerdict('审阅者写「MERGED: #10」但 PR 还开着').kind, 'unknown', 'MERGED 仍只认行首，避免提前结案');
});

test('审阅结论解析：前置对齐门卡片 + 英文进度播报 + 换行丢失粘成一行（run 67180 实况）', () => {
  const run67180 = '[对齐门] 模式：standard｜持久开放区：未检索（开放区足够）｜当前开放区：足够｜隐藏区：无触发｜盲区：无触发Still reviewing PR #294: tests pass (all green), now checking the weekly-close retry and pool-decision paths for real failure modes.VERDICT: CHANGES';
  assert.deepEqual(parseReviewVerdict(run67180), { kind: 'changes', line: 'VERDICT: CHANGES' });
  // 英文句点、直接粘在汉字/英文单词后面
  assert.equal(parseReviewVerdict('…failure modes.VERDICT: CHANGES').kind, 'changes');
  assert.equal(parseReviewVerdict('盲区：无触发VERDICT: CHANGES').kind, 'changes');
  assert.equal(parseReviewVerdict('checkingVERDICT: CHANGES').kind, 'changes');
  assert.equal(parseReviewVerdict('…done.VERDICT: CHANGES.').kind, 'changes', '结论后跟句点');
  assert.equal(parseReviewVerdict('…done.**VERDICT: CHANGES**').kind, 'changes', 'Markdown 加粗');
  // 末尾的 CLEAN / APPROVE-PENDING-CONFIRM / NEED-DESIGN-CONFIRM / REWORK-DONE 也认
  assert.deepEqual(parseReviewVerdict('[对齐门] 模式：standard｜盲区：无触发All checks green.VERDICT: CLEAN 7a5c901'), { kind: 'clean', line: 'VERDICT: CLEAN 7a5c901' });
  assert.equal(parseReviewVerdict('[对齐门] …盲区：无触发Design not confirmed.VERDICT: APPROVE-PENDING-CONFIRM').kind, 'needs-owner');
  assert.equal(parseReviewVerdict('[对齐门] …盲区：无触发界面未确认。NEED-DESIGN-CONFIRM').kind, 'needs-owner');
  assert.equal(parseReviewVerdict('[对齐门] …盲区：无触发Fixed both findings.REWORK-DONE: 2').count, 2);
  // 末尾的回执代码块不挡结论
  assert.equal(parseReviewVerdict('[对齐门] …过程说明\n\n```agent-autoloop\n{"events":[]}\n```').kind, 'unknown');
  assert.equal(parseReviewVerdict('[对齐门] …过程说明 VERDICT: CHANGES\n```agent-autoloop\n{"events":[]}\n```').kind, 'changes');
  // 不误判：中段提到、末尾不是结论的照旧 unknown；MERGED 不走末尾放宽
  assert.equal(parseReviewVerdict('[对齐门] …如果修好会给 VERDICT: CLEAN，目前还在跑测试').kind, 'unknown');
  assert.equal(parseReviewVerdict('[对齐门] …盲区：无触发Merged it.MERGED: #294').kind, 'unknown');
  assert.equal(parseReviewVerdict('[对齐门] …VERDICT: CLEANUP needed').kind, 'unknown');
  // 首行协议结论优先于末尾：findings 末尾写的「修完应得到 CLEAN」不覆盖首行 CHANGES
  assert.equal(parseReviewVerdict('VERDICT: CHANGES\n1. P1 修完后应得到 VERDICT: CLEAN').kind, 'changes');
});

// 2026-12-23 实证 run 21564：结论前是句末标点、结论后接「破折号 + 说明」，整句粘成第一行。
// 回传行要从 VERDICT 开始、保留破折号后的说明，前面的过程叙述不进回传文案。
test('审阅结论解析：句末标点 + CHANGES 后破折号说明（run 21564 实况）', () => {
  const explanation = 'PR #1389（同一执行者…）暂不合并：代码没发现问题，但 PR 描述缺台账豁免说明，按规则必须拦。';
  const run21564 = `…我跳过，只跑只读核对。VERDICT: CHANGES — ${explanation}`;
  assert.deepEqual(parseReviewVerdict(run21564), { kind: 'changes', line: `VERDICT: CHANGES — ${explanation}` });
  // VERDICT 前的句末标点集合：。 . ！ ! ； ;
  for (const punct of ['。', '.', '！', '!', '；', ';']) {
    const parsed = parseReviewVerdict(`核对完成${punct}VERDICT: CHANGES — ${explanation}`);
    assert.equal(parsed.kind, 'changes', `VERDICT 前是「${punct}」也要认`);
    assert.equal(parsed.line, `VERDICT: CHANGES — ${explanation}`, `「${punct}」前的叙述不进回传行`);
  }
  // CHANGES 后的破折号类分隔符：em dash / en dash / ASCII 连字符，前后空格可有可无
  for (const dash of ['—', '–', '-']) {
    for (const [before, after] of [['', ''], [' ', ''], ['', ' '], ['  ', '  ']]) {
      const parsed = parseReviewVerdict(`核对完成。VERDICT: CHANGES${before}${dash}${after}${explanation}`);
      assert.equal(parsed.kind, 'changes', `「${dash}」分隔符（前「${before}」后「${after}」）也要认`);
      assert.equal(parsed.line, `VERDICT: CHANGES${before}${dash}${after}${explanation}`, '回传行从 VERDICT 开始并保留说明');
    }
  }
  // 负例：VERDICT 前没有句末标点（假设/转述句）不放宽，照旧 unknown
  assert.equal(parseReviewVerdict('如果 CI 红就输出 VERDICT: CHANGES — 说明').kind, 'unknown', '假设句不认');
  assert.equal(parseReviewVerdict('规则要求输出 VERDICT: CHANGES–说明 这种格式').kind, 'unknown', '无句末标点不认');
  // 负例：有句末标点但 CHANGES 后没有破折号分隔符，照旧 unknown
  assert.equal(parseReviewVerdict('核对完成。VERDICT: CHANGES 但我还想补充').kind, 'unknown', '无破折号不认');
  // 负例：破折号后没有说明文本（结尾只剩破折号）不认，避免把分隔符当结论尾巴
  assert.equal(parseReviewVerdict('核对完成。VERDICT: CHANGES —').kind, 'unknown', '破折号后无说明不认');
});

// 2026-12-30 实证 run 26302：ACP 聚合把执行过程与终态回执粘到同一行；
// 终态明确携带 PR 号和破折号说明，不能再误报为 unknown 并触发无效唤醒。
test('审阅结论解析：句末标点 + MERGED 后破折号说明（run 26302 实况）', () => {
  const output = 'Head matches. Claim and diff.MERGED: #1524 — PR 审阅链修复已按 401875b 合并（合并提交 703c1c5，CI 全绿）。';
  assert.deepEqual(parseReviewVerdict(output), {
    kind: 'merged',
    pr: 1524,
    line: 'MERGED: #1524 — PR 审阅链修复已按 401875b 合并（合并提交 703c1c5，CI 全绿）。',
  });
  assert.equal(parseReviewVerdict('审阅者写「MERGED: #10 — 假设说明」但 PR 还开着').kind, 'unknown', '转述不是终态回执');
  assert.equal(parseReviewVerdict('Head matches. MERGED: #1524 但我还在等 CI').kind, 'unknown', '无破折号终态说明不认');
});

test('审阅结论解析：ESCALATE 升档结论识别与负例边界（不视为通过）', () => {
  assert.deepEqual(parseReviewVerdict('VERDICT: ESCALATE'), { kind: 'escalate', targetTier: null, line: 'VERDICT: ESCALATE' });
  assert.deepEqual(parseReviewVerdict('VERDICT: ESCALATE heavy — 涉及跨模块并发锁'), { kind: 'escalate', targetTier: 'heavy', line: 'VERDICT: ESCALATE heavy — 涉及跨模块并发锁' });
  assert.deepEqual(parseReviewVerdict('VERDICT: ESCALATE standard'), { kind: 'escalate', targetTier: 'standard', line: 'VERDICT: ESCALATE standard' });
  assert.equal(parseReviewVerdict('VERDICT: ESCALATE xhigh').targetTier, 'heavy', 'ESCALATE 目标档封顶 heavy');
  assert.equal(parseReviewVerdict('ESCALATE: 无法可靠判断并发边界').kind, 'escalate');
  assert.equal(parseReviewVerdict('先读 diff。\nVERDICT: ESCALATE — 需更高档复审').kind, 'escalate');
  assert.equal(parseReviewVerdict('核对完成。VERDICT: ESCALATE — 需中档以上核查').kind, 'escalate');
  assert.equal(parseReviewVerdict('[对齐门] …checking.VERDICT: ESCALATE').kind, 'escalate');
  assert.deepEqual(parseReviewVerdict('[对齐门] …checking.VERDICT: ESCALATE heavy'), { kind: 'escalate', targetTier: 'heavy', line: 'VERDICT: ESCALATE heavy' });
  assert.equal(parseReviewVerdict('如果判断不了就输出 VERDICT: ESCALATE — 原因').kind, 'unknown', '假设句不误认');
  assert.equal(parseReviewVerdict('VERDICT: ESCALATED').kind, 'unknown', '词边界防止误认 ESCALATED');
  assert.equal(parseReviewVerdict('VERDICT: CHANGES\n若仍不定再输出 VERDICT: ESCALATE').kind, 'changes', '首行结论优先于正文末尾');
  assert.equal(buildReviewReport({ verdict: { kind: 'escalate', line: 'VERDICT: ESCALATE' }, pr: 5 }), null, '普通升档内部接力不打扰作者');
  assert.match(buildReviewReport({ verdict: { kind: 'escalate-capped', line: 'VERDICT: ESCALATE' }, pr: 5 }), /heavy|最高档/);
});

test('未识别结论的回传文案：说明本轮没触发返工/合并/复审并附输出尾部', () => {
  const text = buildReviewReport({ verdict: { kind: 'unparsed', stage: 'review', runId: 67180, tail: '…failure modes.' }, pr: 294, round: 1 });
  assert.match(text, /未识别到结论/);
  assert.match(text, /run 67180/);
  assert.match(text, /没有触发返工、合并或复审/);
  assert.match(text, /输出尾部：\n…failure modes\./);
  assert.equal(summaryTail('x'.repeat(500), 10).length, 10);
  assert.ok(summaryTail('x'.repeat(500), 10).startsWith('…'));
});

test('回传文案：已合并→收尾；CHANGES→已串返工、不要自己再派；待主人确认；无关结论不叫醒', () => {
  assert.match(buildReviewReport({ verdict: { kind: 'merged', line: 'MERGED: #5' }, pr: 5 }), /回收.*worktree/);
  const changes = buildReviewReport({ verdict: { kind: 'changes', line: 'VERDICT: CHANGES' }, pr: 5, round: 2 });
  assert.match(changes, /第 2 轮/);
  assert.match(changes, /不需要自己再派审阅者或等通知/);
  assert.match(buildReviewReport({ verdict: { kind: 'needs-owner', line: 'x' }, pr: 5 }), /主人确认/);
  assert.equal(buildReviewReport({ verdict: { kind: 'skipped', line: 'x' }, pr: 5 }), null);
  assert.equal(buildReviewReport({ verdict: { kind: 'unknown', line: 'x' }, pr: 5 }), null);
  assert.equal(reviewRoundsExhausted(MAX_REVIEW_ROUNDS), true);
  assert.equal(reviewRoundsExhausted(MAX_REVIEW_ROUNDS - 1), false);
});

test('读审计尾部：丢掉被截断的第一行，坏行跳过，文件不存在返回空', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'prchain-audit-'));
  const file = path.join(dir, 'a.jsonl');
  writeFileSync(file, `${JSON.stringify(audit('first'))}\n${JSON.stringify(audit('second'))}\nnot json\n${JSON.stringify(audit('third'))}\n`);
  assert.equal(readRecentAudit(file).length, 3);
  const small = readRecentAudit(file, { maxBytes: 150 });
  assert.ok(small.every(item => item.command), '截断后的残行不会进结果');
  assert.deepEqual(readRecentAudit(path.join(dir, 'missing.jsonl')), []);
});

// ---- 巡检：登记 + 回传 + 返工闭环 ----
// 规则表：项目 /p（远端 o/r）沿用 chain.pr.review / chain.pr.rework 这对规则
const RULES = [
  { name: 'PR独立审阅', cwd: '/p', when: { source: 'local', types: ['chain.pr.review'] } },
  { name: 'PR返工', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework'] } },
];
const ROUTING = { readRules: async () => RULES, repoOf: async project => (project === '/p' ? 'o/r' : null) };
function fakeSweeper(over = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'prchain-sweep-'));
  const posted = []; const woken = []; const logs = [];
  const world = { audit: [audit('gh pr create --head fix/x --base main --title "t"')], runs: [], prs: { 'fix/x': { number: 42, title: 'fix x', headSha: 'sha1', repo: 'o/r' } } };
  const clock = { t: T0 };
  const sweeper = createPrReviewSweeper({
    root, now: () => clock.t, log: line => logs.push(line),
    readAudit: async () => world.audit,
    lookupPr: async ({ head }) => world.prs[head] ?? null,
    postEvent: async event => { posted.push(event); },
    readRuns: async () => world.runs,
    wake: async (id, text) => { woken.push({ id, text }); },
    ...ROUTING,
    ...over,
  });
  return { root, sweeper, posted, woken, logs, world, clock };
}
const run = (id, rule, summary, pr = 42) => ({ id, rule, state: 'done', summary, events: [{ type: 'chain.pr.review', subject: `pr-${pr}` }] });

test('worktree 跟踪项回退主项目路由，审阅返工与 head 前进自愈均能继续', async () => {
  const f = fakeSweeper({ repoOf: async () => 'o/r', rootOf: async () => '/p' });
  f.world.audit = [];
  writeFileSync(path.join(f.root, SWEEP_STATE_FILE), JSON.stringify({ prs: { x: { number: 42, repo: 'o/r', project: '/p/.worktrees/x', branch: 'fix/x', session: 'sess-a', round: 1, reviewHead: 'sha1' } }, reported: {} }));
  f.world.runs = [run(910, 'PR独立审阅', 'VERDICT: CHANGES')];
  assert.deepEqual((await f.sweeper.sweep()).reworked, [42]);
  assert.equal(f.posted.at(-1).type, 'chain.pr.rework');
  assert.match(f.woken.at(-1).text, /已投返工请求/);
  f.world.runs = [];
  f.world.prs['fix/x'].headSha = 'sha2';
  assert.deepEqual((await f.sweeper.sweep()).healed, [42]);
  assert.equal(JSON.parse(f.posted.at(-1).detail).headSha, 'sha2');
});

test('worktree 远端不匹配时不回退，不投事件也不回传', async () => {
  const f = fakeSweeper({ repoOf: async () => 'other/repo', rootOf: async () => '/p' });
  f.world.audit = [];
  writeFileSync(path.join(f.root, SWEEP_STATE_FILE), JSON.stringify({ prs: { x: { number: 42, repo: 'o/r', project: '/p/.worktrees/x', branch: 'fix/x', session: 'sess-a', round: 1, reviewHead: 'old' } }, reported: {} }));
  f.world.runs = [run(910, 'PR独立审阅', 'VERDICT: CHANGES')];
  await f.sweeper.sweep();
  assert.deepEqual(f.posted, []);
  assert.deepEqual(f.woken, []);
});

test('分档审阅和返工事件接续当前 PR，活跃轮次不重复重派', async () => {
  const rules = [...RULES,
    { name: 'PR独立审阅·pr-tier-standard', cwd: '/p', when: { source: 'local', types: ['chain.pr.review.standard'] } },
    { name: 'PR独立审阅·pr-tier-heavy', cwd: '/p', when: { source: 'local', types: ['chain.pr.review.heavy'] } },
    { name: 'PR返工·pr-tier-light', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework.light'] } },
    { name: 'PR返工·pr-tier-heavy', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework.heavy'] } },
  ];
  const f = fakeSweeper({ readRules: async () => rules });
  f.world.prs['fix/x'].files = ['src/a.mjs'];
  await f.sweeper.sweep();
  assert.equal(f.posted.at(-1).type, 'chain.pr.review');
  f.world.runs = [run(910, 'PR独立审阅·pr-tier-standard', 'VERDICT: CHANGES')];
  await f.sweeper.sweep();
  assert.equal(f.posted.at(-1).type, 'chain.pr.rework');
  f.world.runs.push(run(911, 'PR返工·pr-tier-light', 'REWORK-DONE: 1'));
  await f.sweeper.sweep();
  assert.equal(f.posted.at(-1).type, 'chain.pr.review');
  const count = f.posted.length;
  f.world.runs.push({ ...run(912, 'PR独立审阅·pr-tier-standard', ''), state: 'claimed' });
  f.world.prs['fix/x'].headSha = 'sha2';
  await f.sweeper.sweep();
  assert.equal(f.posted.length, count);
});

test('登记：作者会话开 PR → 向 Hub 投一条审阅请求；重复巡检、重启后都不重复投', async () => {
  const f = fakeSweeper();
  const r1 = await f.sweeper.sweep();
  assert.deepEqual(r1.requested, [42]);
  assert.equal(f.posted.length, 1);
  assert.equal(f.posted[0].type, 'chain.pr.review');
  assert.equal(f.posted[0].subject, 'pr-42');
  await f.sweeper.sweep();
  assert.equal(f.posted.length, 1, '同一 PR 只投一次');
  const again = createPrReviewSweeper({ root: f.root, now: () => f.clock.t, log: () => {}, readAudit: async () => f.world.audit, lookupPr: async () => f.world.prs['fix/x'], postEvent: async e => f.posted.push(e), readRuns: async () => [], wake: async () => {}, ...ROUTING });
  await again.sweep();
  assert.equal(f.posted.length, 1, '重启后（状态落盘）也不重复投');
  assert.equal(JSON.parse(readFileSync(path.join(f.root, SWEEP_STATE_FILE), 'utf8')).prs['o/r#fix/x'].number, 42);
});

test('登记：查不到 PR、标题带 [skip-review]、投事件失败——都不记已登记（失败的下轮重试，其余不投）', async () => {
  const f = fakeSweeper();
  f.world.prs = {};
  await f.sweeper.sweep();
  assert.equal(f.posted.length, 0, '查不到 PR 不投');
  f.world.prs = { 'fix/x': { number: 43, title: '[skip-review] 补台账', headSha: 's', repo: 'o/r' } };
  await f.sweeper.sweep();
  assert.equal(f.posted.length, 0, '显式声明跳过审阅的不投');
  let fail = true;
  const g = fakeSweeper({ postEvent: async event => { if (fail) throw new Error('中台不可达'); g.posted.push(event); } });
  const r = await g.sweeper.sweep();
  assert.deepEqual(r.requested, []);
  assert.match(r.errors.join(), /投审阅请求失败/);
  fail = false;
  await g.sweeper.sweep();
  assert.equal(g.posted.length, 1, '失败不记已登记，下轮重试');
});

test('回传：审阅已合并 → 唤醒作者会话收尾；同一个 run 只回传一次；不是本巡检登记的 PR 不插手', async () => {
  const f = fakeSweeper();
  await f.sweeper.sweep();
  f.world.runs = [run(900, 'PR独立审阅', 'MERGED: #42'), run(901, 'PR独立审阅', 'MERGED: #99', 99)];
  const r = await f.sweeper.sweep();
  assert.deepEqual(r.reported, [42]);
  assert.equal(f.woken.length, 1);
  assert.equal(f.woken[0].id, 'sess-a');
  assert.match(f.woken[0].text, /PR #42/);
  await f.sweeper.sweep();
  assert.equal(f.woken.length, 1, '同一结论只回传一次');
});

test('返工闭环：CHANGES → 投返工请求并告知作者；返工完成 → 再投复审（第 2 轮）；满 3 轮停下并汇报不再自动复审', async () => {
  const f = fakeSweeper();
  await f.sweeper.sweep();
  f.world.runs = [run(910, 'PR独立审阅', 'VERDICT: CHANGES')];
  const r1 = await f.sweeper.sweep();
  assert.deepEqual(r1.reworked, [42]);
  assert.equal(f.posted.at(-1).type, 'chain.pr.rework');
  assert.match(f.woken.at(-1).text, /已投返工请求/);
  f.world.runs.push(run(911, 'PR返工', 'REWORK-DONE: 2'));
  await f.sweeper.sweep();
  const review2 = f.posted.at(-1);
  assert.equal(review2.type, 'chain.pr.review');
  assert.equal(JSON.parse(review2.detail).round, 2);
  f.world.runs.push(run(912, 'PR独立审阅', 'VERDICT: CHANGES'));
  await f.sweeper.sweep();
  f.world.runs.push(run(913, 'PR返工', 'REWORK-DONE: 1'));
  await f.sweeper.sweep();
  assert.equal(JSON.parse(f.posted.at(-1).detail).round, 3);
  const before = f.posted.length;
  f.world.runs.push(run(914, 'PR独立审阅', 'VERDICT: CHANGES'));
  await f.sweeper.sweep();
  assert.equal(f.posted.length, before, '满 3 轮仍有 P0–P2：不再自动投返工');
  assert.match(f.woken.at(-1).text, /阻塞|分歧点|主人/);
});

test('巡检不抛：读审计/读 runs/唤醒失败都只记错误；唤醒失败不记已回传，下轮重试', async () => {
  let failWake = true;
  const f = fakeSweeper({ wake: async (id, text) => { if (failWake) throw new Error('控制台不可达'); f.woken.push({ id, text }); } });
  await f.sweeper.sweep();
  f.world.runs = [run(920, 'PR独立审阅', 'MERGED: #42')];
  const r = await f.sweeper.sweep();
  assert.match(r.errors.join(), /回传失败/);
  failWake = false;
  await f.sweeper.sweep();
  assert.equal(f.woken.length, 1);
  const broken = fakeSweeper({ readAudit: async () => { throw new Error('读不到'); } });
  const rb = await broken.sweeper.sweep();
  assert.match(rb.errors.join(), /巡检失败/);
});

test('缺 --head 的 gh pr create：回退会话项目当前分支登记；取不到或在 main 上则跳过', async () => {
  const f = fakeSweeper({ resolveBranch: async ({ project }) => (project === '/p' ? 'fix/x' : null) });
  f.world.audit = [audit('gh pr create --base main --title "t"')];
  assert.deepEqual((await f.sweeper.sweep()).requested, [42]);
  const g = fakeSweeper({ resolveBranch: async () => 'main' });
  g.world.audit = [audit('gh pr create --title t')];
  assert.deepEqual((await g.sweeper.sweep()).requested, []);
  const h = fakeSweeper({ resolveBranch: async () => { throw new Error('git 失败'); } });
  h.world.audit = [audit('gh pr create --title t')];
  assert.deepEqual((await h.sweeper.sweep()).requested, []);
});

test('cd <worktree> && gh pr create 缺 --head：按命令目录解析分支与远端，空缓存可重试补登并归一到主 checkout', async () => {
  const wt = '/p/.worktrees/wt';
  assert.deepEqual(parsePrCreate(`cd ${wt} && gh pr create --title "t"`), { head: null, repo: null, base: null, cwd: wt });
  const parsed = findCreatedPrs([audit(`cd .worktrees/wt && gh pr create --title t`)], { now: T0 });
  assert.equal(parsed[0].cwd, wt);

  const seenProjects = [];
  const f = fakeSweeper({
    resolveBranch: async ({ project }) => { seenProjects.push(project); return project === wt ? 'fix/x' : 'main'; },
    repoOf: async project => (project === wt || project === '/p' ? 'o/r' : null),
    rootOf: async project => (project === wt ? '/p' : null),
  });
  f.world.audit = [audit(`cd ${wt} && gh pr create --title t`, { project: '/other' })];
  // 预置旧逻辑留下的空缓存：主目录在 main 上被钉成 ''，修复后应重试并按 cd 目录补登
  writeFileSync(path.join(f.root, SWEEP_STATE_FILE), JSON.stringify({ prs: {}, reported: {}, resolved: { 'sess-a:tc-1': '' } }));
  f.world.audit[0].toolCallId = 'tc-1';
  const result = await f.sweeper.sweep();
  assert.deepEqual(result.requested, [42]);
  assert.deepEqual(seenProjects, [wt]);
  assert.equal(JSON.parse(f.posted[0].detail).project, '/p');
});

test('投复审失败不推进轮次；返工被阻塞会叫醒作者', async () => {
  let fail = true;
  const f = fakeSweeper({ postEvent: async e => { if (fail && e.id.includes('pr-review') && f.posted.length) throw new Error('中台不可达'); f.posted.push(e); } });
  await f.sweeper.sweep();
  f.world.runs = [run(930, 'PR独立审阅', 'VERDICT: CHANGES'), run(931, 'PR返工', 'REWORK-DONE: 1')];
  await f.sweeper.sweep();
  fail = false;
  await f.sweeper.sweep();
  const reviews = f.posted.filter(e => e.type === 'chain.pr.review');
  assert.equal(JSON.parse(reviews.at(-1).detail).round, 2, '失败重试后仍是第 2 轮');
  f.world.runs.push(run(932, 'PR返工', 'REWORK-BLOCKED: 缺权限'));
  await f.sweeper.sweep();
  assert.match(f.woken.at(-1).text, /阻塞/);
});

test('缺 --head：回退结果按审计条目钉住，分支之后切换也不会把同一条命令误登记成别的 PR', async () => {
  let branch = 'fix/x';
  const f = fakeSweeper({ resolveBranch: async () => branch });
  f.world.audit = [audit('gh pr create --title t', { toolCallId: 'call-1' })];
  f.world.prs['fix/x'] = null;
  await f.sweeper.sweep(); // 此时 fix/x 还查不到 PR，分支被钉住
  branch = 'fix/other';
  f.world.prs['fix/other'] = { number: 77, title: 'other', headSha: 's', repo: 'o/r' };
  f.world.prs['fix/x'] = { number: 42, title: 'fix x', headSha: 'sha1', repo: 'o/r' };
  const r = await f.sweeper.sweep();
  assert.deepEqual(r.requested, [42], '仍按第一次解析的分支登记，不会登成别人的 #77');
});

test('按项目路由：PR 仓库与会话项目远端不符、项目未接入审阅规则，一律不投且只记一次日志', async () => {
  const f = fakeSweeper();
  f.world.audit = [audit('gh pr create --head fix/x --repo other/repo --title t')];
  f.world.prs['fix/x'] = { number: 5, title: 't', headSha: 's', repo: 'other/repo' };
  await f.sweeper.sweep();
  await f.sweeper.sweep();
  assert.equal(f.posted.length, 0, 'PR 属于别的仓库（会话项目远端是 o/r）');
  assert.equal(f.logs.filter(line => /未登记/.test(line)).length, 1, '同一 PR 只记一次');
  const g = fakeSweeper({ readRules: async () => [] });
  await g.sweeper.sweep();
  assert.equal(g.posted.length, 0, '项目还没有审阅规则');
  assert.match(g.logs.join(), /尚未接入审阅规则/);
});

test('按项目路由：生成规则的项目投该项目的事件；自带闭环（留学辅导式）只转告结论、不插手返工', async () => {
  const gen = generatedPrRules({ project: '/w/wealth', source: 'local', reviewTo: 'claude', reworkTo: 'claude' });
  const selfLoop = [
    { name: '留学辅导PR审阅', cwd: '/w/liuxue', when: { source: 'local', types: ['liuxue.pr.review'] }, emits: { source: 'local', types: ['liuxue.pr.rework'] } },
    { name: '留学辅导PR返工', cwd: '/w/liuxue', when: { source: 'local', types: ['liuxue.pr.rework'] }, emits: { source: 'local', types: ['liuxue.pr.review'] } },
  ];
  const remotes = { '/w/wealth': 'o/wealth', '/w/liuxue': 'o/liuxue' };
  const f = fakeSweeper({ readRules: async () => [...RULES, ...gen, ...selfLoop], repoOf: async p => remotes[p] ?? null });
  f.world.audit = [
    audit('gh pr create --head fix/a --title a', { project: '/w/wealth', session: 'sess-w' }),
    audit('gh pr create --head fix/b --title b', { project: '/w/liuxue', session: 'sess-l', toolCallId: 'c2' }),
  ];
  // 两个仓库都是 #144：按仓库区分，不串号
  f.world.prs = { 'fix/a': { number: 144, title: 'a', headSha: 's1', repo: 'o/wealth' }, 'fix/b': { number: 144, title: 'b', headSha: 's2', repo: 'o/liuxue' } };
  await f.sweeper.sweep();
  const byType = Object.fromEntries(f.posted.map(event => [event.type, event]));
  assert.equal(byType[prChainEventType('/w/wealth', 'review')].subject, 'pr-144');
  assert.equal(byType['liuxue.pr.review'].subject, 'liuxue-pr-144', '沿用专属规则自己的 subject 约定');
  f.world.runs = [
    { id: 1, rule: '留学辅导PR审阅', state: 'done', summary: 'VERDICT: CHANGES', events: [{ subject: 'liuxue-pr-144' }] },
    { id: 2, rule: gen[0].name, state: 'done', summary: 'VERDICT: CHANGES', events: [{ subject: 'pr-144' }] },
  ];
  const before = f.posted.length;
  await f.sweeper.sweep();
  const reworks = f.posted.slice(before);
  assert.deepEqual(reworks.map(event => event.type), [prChainEventType('/w/wealth', 'rework')], '只给生成规则的项目投返工；自带闭环的不插手');
  assert.deepEqual(f.woken.map(item => item.id).sort(), ['sess-l', 'sess-w'], '两个作者会话各自收到结论');
  assert.ok(f.woken.some(item => /o\/liuxue PR #144/.test(item.text)), '回传文案带仓库，避免同号混淆');
});

test('生成规则与路由契约：生成的事件类型 == 路由解析出的类型；项目已有专属规则时不再生成', () => {
  const [review, rework] = generatedPrRules({ project: '/w/wealth', source: 'local', reviewTo: 'claude', reworkTo: 'codex' });
  assert.equal(review.cwd, '/w/wealth');
  assert.equal(review.to, 'claude');
  assert.equal(rework.to, 'codex');
  assert.equal(review.parallel, 2, '生成的审阅规则带 parallel：不同 PR 可并行，同 PR 仍串行');
  assert.equal(rework.parallel, 2, '生成的返工规则带 parallel');
  const route = resolvePrRoute([review, rework], '/w/wealth');
  assert.equal(route.reviewType, prChainEventType('/w/wealth', 'review'));
  assert.equal(route.reworkType, prChainEventType('/w/wealth', 'rework'));
  assert.equal(route.reviewRule, review.name);
  assert.equal(route.selfLoop, false);
  assert.equal(resolvePrRoute([review, rework], '/w/other'), null);
  assert.ok(prChainEventType('/w/' + 'x'.repeat(100), 'review').length <= 64, '事件类型截短到 64 字符');
  assert.match(review.prompt, /--repo <detail\.repo>/, '合并命令按事件里的仓库，不写死');
  assert.doesNotMatch(review.prompt, /--head <审过的完整提交> --delete-branch/, '合并命令不删远端分支');
  assert.match(review.prompt, /禁止.*(?:timers|later)/i, '审阅提示词必须明令禁止自设定时复查');
  assert.match(review.prompt, /VERDICT:\s*ESCALATE/, '审阅提示词包含升档复审结论与释放占位指引');
  assert.match(rework.prompt, /禁止.*(?:timers|later)/i, '返工提示词必须明令禁止自设定时复查');
  assert.match(rework.prompt, /不要写 \/tmp/, '返工提示词要求临时文件与重定向写在项目内：后台 worker 写 /tmp 会被权限门整轮拒掉');
  assert.match(rework.prompt, /git reset --hard 需主人确认/, '返工提示词说明 reset --hard 要主人确认、后台等于整轮作废');
  assert.match(rework.prompt, /已推送的分支用 git fetch origin && git merge/, '返工提示词对已推送分支要求 merge 而不是 rebase：rebase 后普通 push 会被拒');
  assert.equal(prNumberFromSubject('liuxue-pr-12'), 12);
  assert.equal(prNumberFromSubject('pr-7'), 7);
  assert.equal(prNumberFromSubject('dag-x'), null);
  assert.equal(repoFromRemote('git@github.com:halfmoon82/liuxue-agent.git'), 'halfmoon82/liuxue-agent');
  assert.equal(repoFromRemote('https://github.com/o/r'), 'o/r');
  assert.equal(repoFromRemote('https://gitlab.com/o/r.git'), null);
});

// 后台/调度会话开的 PR 不进权限审计（普通会话才有），需要显式登记入口（2026-12-04 实证：#652 挂了 78 分钟没人审）。
test('可登记判定：只接真实存在的开放 PR，草稿/已关/标 [skip-review] 的不投递', () => {
  assert.deepEqual(reviewablePr({ number: 652, state: 'OPEN', title: 'fix: x' }), { ok: true, number: 652 });
  assert.equal(reviewablePr({ number: 652, state: 'CLOSED', title: 'x' }).ok, false);
  assert.match(reviewablePr({ number: 652, state: 'CLOSED', title: 'x' }).reason, /CLOSED/);
  assert.equal(reviewablePr({ number: 652, state: 'OPEN', title: 'x', isDraft: true }).ok, false);
  assert.equal(reviewablePr({ number: 652, state: 'OPEN', title: '[skip-review] docs' }).ok, false);
  assert.equal(reviewablePr(null).ok, false, '查不到 PR 不投递');
});

test('登记待审阅：按 PR+head 生成事件投递，未开放/名单外/重复都如实返回', async () => {
  const posted = [];
  const lookupPr = async ({ pr }) => ({ number: Number(pr), state: 'OPEN', title: 'fix: x', headRefName: 'fix/x', headSha: 'a'.repeat(40) });
  const postEvent = async event => { posted.push(event); return { duplicate: false }; };
  const route = { rules: [{ name: 'PR独立审阅', cwd: '/p', when: { types: ['chain.pr.review'] } }], repoOf: async () => 'halfmoon82/multiagent-autoloop', rootOf: async () => null, project: '/p' };
  const ok = await registerPrForReview({ repo: 'halfmoon82/multiagent-autoloop', pr: 652, ...route, lookupPr, postEvent });
  assert.equal(ok.registered, true);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].subject, 'pr-652');
  assert.equal(posted[0].type, 'chain.pr.review');
  assert.equal(JSON.parse(posted[0].detail).headSha, 'a'.repeat(40));

  const notAllowed = await registerPrForReview({ repo: 'evil/repo', pr: 1, ...route, lookupPr, postEvent });
  assert.equal(notAllowed.registered, false);
  assert.match(notAllowed.reason, /不是 evil\/repo/);
  assert.equal(posted.length, 1, '项目远端不是该仓库不投递');

  const closed = await registerPrForReview({ repo: 'halfmoon82/multiagent-autoloop', pr: 652, ...route,
    lookupPr: async () => ({ number: 652, state: 'MERGED', title: 'x' }), postEvent });
  assert.equal(closed.registered, false);
  assert.match(closed.reason, /MERGED/);
  assert.equal(posted.length, 1, '已合并的不投递');

  const dup = await registerPrForReview({ repo: 'halfmoon82/multiagent-autoloop', pr: 652, ...route,
    lookupPr, postEvent: async event => { posted.push(event); return { duplicate: true }; } });
  assert.equal(dup.registered, true);
  assert.equal(dup.duplicate, true, '同 PR 同提交中台幂等去重，登记方如实知道是重复');
});

// ---- 自愈（2026-12-08 实证两个死锁：审阅中 head 前进无人重审；审阅通过等 CI 无人合并）----
const reviewRun = (over = {}) => ({ id: 'rv1', rule: 'PR独立审阅', state: 'done', summary: 'VERDICT: CLEAN', finished_at: '2026-12-04T01:55:00Z', events: [{ type: 'chain.pr.review', subject: 'pr-42' }], ...over });
const stateItem = root => Object.values(JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8')).prs)[0];

test('登记时把审阅 head 记进跟踪表，供 head 前进自愈比对', async () => {
  const f = fakeSweeper();
  await f.sweeper.sweep();
  assert.equal(stateItem(f.root).reviewHead, 'sha1');
});

test('自愈：审阅完成后 head 前进（旧结论合并不了）→ 对新 head 重派审阅，且同一 head 不重复', async () => {
  const f = fakeSweeper();
  await f.sweeper.sweep(); // 登记 reviewHead=sha1
  f.world.runs = [reviewRun()]; // 旧 head 的审阅已完成
  f.world.prs['fix/x'] = { ...f.world.prs['fix/x'], headSha: 'sha2' }; // 作者又推了新提交
  f.clock.t += 16 * 60 * 1000;
  const r = await f.sweeper.sweep();
  assert.deepEqual(r.healed, [42]);
  const again = f.posted.filter(e => e.id === reviewRequestId({ repo: 'o/r', pr: 42, head: 'sha2' }));
  assert.equal(again.length, 1, '对新 head 投一条审阅请求');
  assert.equal(stateItem(f.root).reviewHead, 'sha2');
  f.clock.t += 16 * 60 * 1000;
  const r2 = await f.sweeper.sweep();
  assert.deepEqual(r2.healed, [], '同一 head 不重复重派（事件 ID 幂等 + 基线已更新）');
});

test('自愈：审阅通过但迟迟未合并 → 过宽限期重派合并审阅（重试 ID 后缀），宽限期内与有在途 run 时不动', async () => {
  const f = fakeSweeper();
  await f.sweeper.sweep();
  f.world.runs = [reviewRun()];
  f.clock.t += 5 * 60 * 1000; // 结论刚出 10 分钟内（finished 01:55，T0+5min=02:05）→ 还在宽限期
  assert.deepEqual((await f.sweeper.sweep()).healed, []);
  f.world.runs = [reviewRun(), { id: 'rv2', rule: 'PR独立审阅', state: 'claimed', events: [{ subject: 'pr-42' }] }];
  f.clock.t += 30 * 60 * 1000;
  assert.deepEqual((await f.sweeper.sweep()).healed, [], '有在途审阅 run 时不插手');
  f.world.runs = [reviewRun()];
  const r = await f.sweeper.sweep();
  assert.deepEqual(r.healed, [42]);
  assert.ok(f.posted.some(e => e.id.endsWith(':merge-retry-1')), '重派事件带重试后缀，避开同 head 幂等去重');
  assert.deepEqual((await f.sweeper.sweep()).healed, [], '自愈动作之间的间隔内不重复');
});

test('自愈：合并重试满 3 次仍未合并 → 唤醒作者会话一次并停手', async () => {
  const f = fakeSweeper();
  await f.sweeper.sweep();
  f.world.runs = [reviewRun()];
  for (let i = 0; i < 3; i += 1) { f.clock.t += 16 * 60 * 1000; assert.deepEqual((await f.sweeper.sweep()).healed, [42]); }
  f.clock.t += 16 * 60 * 1000;
  assert.deepEqual((await f.sweeper.sweep()).healed, []);
  assert.equal(f.woken.length, 1);
  assert.match(f.woken[0].text, /PR #42.*停止自动重试/);
  assert.equal(stateItem(f.root).stuck, true);
  f.clock.t += 16 * 60 * 1000;
  await f.sweeper.sweep();
  assert.equal(f.woken.length, 1, '升级只发一次');
});

test('自愈：PR 已合并/关闭 → 标记 done 停止跟踪；merged 结论回传后同样 done', async () => {
  const f = fakeSweeper();
  await f.sweeper.sweep();
  f.world.runs = [reviewRun({ summary: 'MERGED: #42' })];
  await f.sweeper.sweep();
  assert.equal(stateItem(f.root).done, true, 'merged 结论回传后即停止跟踪');
  const g = fakeSweeper();
  await g.sweeper.sweep();
  g.world.prs['fix/x'] = null; // gh 查不到 open PR = 已合并或关闭
  g.clock.t += 16 * 60 * 1000;
  await g.sweeper.sweep();
  assert.equal(stateItem(g.root).done, true);
  assert.deepEqual(g.posted.filter(e => e.id.includes('merge-retry')), []);
});

// #790 / #823：审阅 run 接单超阈值且无心跳/输出增长 → 取消 + 释放占位 + 同 head 重投。
test('自愈：审阅僵死轮次取消、释放占位并按同 head 重投（#790）', async () => {
  const cancelled = []; const released = [];
  const f = fakeSweeper({ cancelRun: async id => { cancelled.push(id); }, releaseClaim: async input => { released.push(input); } });
  await f.sweeper.sweep(); // 首次登记，钉住 reviewHead
  f.clock.t += 50 * 60 * 1000;
  f.world.runs = [{ id: 900, rule: 'PR独立审阅', state: 'claimed', createdAt: new Date(f.clock.t - 50 * 60 * 1000).toISOString(), events: [{ type: 'chain.pr.review', subject: 'pr-42' }] }];
  const result = await f.sweeper.sweep();
  assert.ok(result.healed.includes(42), '僵死轮次必须被自愈');
  assert.deepEqual(cancelled, [900]);
  assert.equal(released[0].holder, 'hub-pr-review-42');
  assert.equal(released[0].pr, 42);
  const retry = f.posted.at(-1);
  assert.match(retry.id, /:stuck-retry-1$/, '重投事件 ID 必须换新后缀，绕过 Hub 按 head 去重');
  assert.equal(retry.subject, 'pr-42');
  assert.match(retry.summary, /僵死已重投/);
});

test('自愈：连续僵死达上限后停止自动重试并唤醒作者会话（#790）', async () => {
  const f = fakeSweeper({ cancelRun: async () => {}, releaseClaim: async () => {} });
  await f.sweeper.sweep();
  for (let round = 1; round <= 3; round += 1) {
    f.clock.t += 50 * 60 * 1000;
    f.world.runs = [{ id: 900 + round, rule: 'PR独立审阅', state: 'claimed', createdAt: new Date(f.clock.t - 50 * 60 * 1000).toISOString(), events: [{ type: 'chain.pr.review', subject: 'pr-42' }] }];
    await f.sweeper.sweep();
  }
  assert.ok(f.woken.some(item => /僵死/.test(item.text) && /PR #42/.test(item.text)), '超过重试上限必须升级唤醒作者会话');
  const state = JSON.parse(readFileSync(path.join(f.root, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(state.prs['o/r#fix/x'].stuck, true);
});

// 回归：审阅结论前后夹带 billion-context 压缩提示行时，结论解析与末尾回执剥离不受影响。
test('parseReviewVerdict and summaryTail tolerate billion-context compressed hint lines around the verdict', () => {
  const summary = [
    '📦 [ACP] Compressed 4200->600 tokens',
    'VERDICT: CLEAN (P0=0 P1=0 P2=0)',
    '正文：实现符合设计，无阻塞问题。',
    '```agent-autoloop',
    '{"action": "pr_comment", "summary": "ok"}',
    '```',
  ].join('\n');
  const verdict = parseReviewVerdict(summary);
  assert.equal(verdict.kind, 'clean', '夹带压缩行时仍须解析出 CLEAN（P0=0 P1=0 P2=0）');
  assert.ok(!summaryTail(summary).includes('📦 [ACP] Compressed'), 'summaryTail 不得含压缩提示行');
});

// #1499/#1504：同 head 显式重审轮次原语 + 对齐门/等待 CI 占位输出识别。
test('normalizeRereviewRound：非法或 <=0 归 0，正小数向下取整', () => {
  assert.equal(MAX_SAME_HEAD_REREVIEWS, 3);
  assert.equal(normalizeRereviewRound(0), 0);
  assert.equal(normalizeRereviewRound(-2), 0);
  assert.equal(normalizeRereviewRound('abc'), 0);
  assert.equal(normalizeRereviewRound(null), 0);
  assert.equal(normalizeRereviewRound(undefined), 0);
  assert.equal(normalizeRereviewRound(NaN), 0);
  assert.equal(normalizeRereviewRound(2.7), 2, '正整数向下取整');
  assert.equal(normalizeRereviewRound('2'), 2);
  assert.equal(normalizeRereviewRound(3), 3);
});

test('同 head 重审：rereviewRound 生成新幂等 ID 并进 detail，超上限抛 REREVIEW_LIMIT_EXCEEDED', () => {
  const base = buildReviewRequest({ repo: 'o/r', pr: 9, headSha: 'abc' });
  // 默认不传重审轮次：ID 与原格式一致，detail 不含 rereview 字段（向后兼容）。
  assert.equal(base.id, reviewRequestId({ repo: 'o/r', pr: 9, head: 'abc' }));
  assert.equal('rereviewRound' in JSON.parse(base.detail), false);
  // 同 head 显式重审：新幂等 ID，普通重复投递仍去重。
  const r1 = buildReviewRequest({ repo: 'o/r', pr: 9, headSha: 'abc', rereviewRound: 1, rereviewReason: '作者要求修复后复查' });
  assert.notEqual(r1.id, base.id, '同 head 显式重审必须生成新幂等 ID');
  assert.equal(r1.id, reviewRequestId({ repo: 'o/r', pr: 9, head: 'abc', rereviewRound: 1 }));
  const d = JSON.parse(r1.detail);
  assert.equal(d.rereviewRound, 1);
  assert.equal(d.rereviewReason, '作者要求修复后复查');
  // 升档 + 重审同时存在：两个轮次都进 ID。
  const both = buildReviewRequest({ repo: 'o/r', pr: 9, headSha: 'abc', escalationRound: 2, rereviewRound: 3 });
  assert.ok(both.id.endsWith(':esc-2:r3'), `期望后缀 :esc-2:r3，实际 ${both.id}`);
  assert.equal(JSON.parse(both.detail).rereviewRound, 3);
  assert.equal(JSON.parse(both.detail).escalationRound, 2);
  // 超出同 head 重审上限：抛带 code 的 Error，不静默截断。
  assert.throws(
    () => buildReviewRequest({ repo: 'o/r', pr: 9, headSha: 'abc', rereviewRound: MAX_SAME_HEAD_REREVIEWS + 1 }),
    err => err.code === 'REREVIEW_LIMIT_EXCEEDED',
  );
  assert.equal(buildReviewRequest({ repo: 'o/r', pr: 9, headSha: 'abc', rereviewRound: MAX_SAME_HEAD_REREVIEWS }).id
    .endsWith(`:r${MAX_SAME_HEAD_REREVIEWS}`), true, '上限值本身仍可用');
});

test('对齐门 only 与等待 CI 输出：识别占位形态，绝不被 parseReviewVerdict 判成终态结论（#1499/#1504）', () => {
  // 对齐门 only。
  const gate = '[对齐门] 模式：light｜持久开放区：无相关知识｜当前开放区：足够｜隐藏区：无触发｜盲区：无触发';
  assert.equal(isAlignmentGateOnlySummary(gate), true);
  assert.equal(isAlignmentGateOnlySummary(`  ${gate}\n\n`), true, '去空白后仍只含对齐门行');
  assert.equal(isAlignmentGateOnlySummary(''), false);
  assert.equal(isAlignmentGateOnlySummary('正文结论'), false);
  assert.equal(isAlignmentGateOnlySummary(`${gate}\nVERDICT: CHANGES`), false, '带实质结论行就不是 only');
  // run 67180 实况：对齐门卡片与结论粘成一行——有结论，不是 only。
  assert.equal(isAlignmentGateOnlySummary('[对齐门] …盲区：无触发Still reviewing.VERDICT: CHANGES'), false);
  // 等待 CI。
  assert.equal(isWaitingForCiSummary('tests all green, Waiting for CI checks to finish.'), true);
  assert.equal(isWaitingForCiSummary('进度播报\n等待 CI 结果'), true);
  assert.equal(isWaitingForCiSummary('CI 尚未完成，暂无结论'), true);
  assert.equal(isWaitingForCiSummary(''), false);
  assert.equal(isWaitingForCiSummary('全部检查通过，可以合并了'), false);
  assert.equal(isWaitingForCiSummary('Waiting for CI, all good\nVERDICT: CLEAN abc1234'), false, '已有终态结论就不是纯等待');
  // 这两类文本经 parseReviewVerdict 稳定落在非终态 kind（unknown），绝不误判为 merged/clean/approve/changes。
  for (const text of [gate, 'still running tests, Waiting for CI to finish']) {
    const kind = parseReviewVerdict(text).kind;
    assert.equal(kind, 'unknown', `占位形态被误判为 ${kind}`);
    assert.ok(!['merged', 'clean', 'approve', 'changes'].includes(kind));
  }
});
