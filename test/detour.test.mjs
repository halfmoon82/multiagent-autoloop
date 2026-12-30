import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DetourError, readDetours, recordDetour, dueForProbe, markProbeResult, revertDetour,
  setDetourPersisterForTest, findActiveDetour, parseQuotaReset, withStateLock,
} from '../src/detour.mjs';
import { saveRule } from '../src/rules.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const T0 = new Date('2026-11-15T08:00:00+08:00');

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'console-detour-'));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:50494', owner: 'test' }));
  const rulesFile = path.join(root, 'rules.json');
  const initial = {
    sources: { local: { name: '本机' } },
    agents: { workbuddy: { name: 'WorkBuddy' }, claude: { name: 'Claude Code' } },
    rules: [
      { name: '开发', when: { source: 'local', types: ['dev'] }, to: 'workbuddy', cwd: '/tmp/a', prompt: '写代码', emits: { source: 'local', types: ['review'] } },
      { name: '审阅', when: { source: 'local', types: ['review'] }, to: 'workbuddy', cwd: '/tmp/a', prompt: '审阅', resume: false },
      { name: '扫描', when: { cron: '*/5 * * * *' }, to: 'claude', cwd: '/tmp/b', prompt: '扫描' },
    ],
  };
  writeFileSync(rulesFile, JSON.stringify(initial, null, 2));
  return { config: { rulesFile, cliPath: '/unused', root }, initial };
}

const input = {
  id: 'wb-hy4-1', blockedAgent: 'workbuddy', blockedModel: 'hy4free',
  evidence: 'WP8 连续 5 次 refusal（429 配额）',
  fallbackAgent: 'claude', ruleNames: ['开发', '审阅'],
  probe: { command: ['/bin/true'], cooldownMinutes: 30 },
};

test('recordDetour flips named rules to the fallback and snapshots the original agent', () => {
  const { config, initial } = fixture();
  const record = recordDetour(config, input, T0);
  const saved = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  assert.equal(saved.rules[0].to, 'claude');
  assert.equal(saved.rules[1].to, 'claude');
  assert.equal(saved.rules[2].to, 'claude'); // 扫描本来就在 claude，未被记录却也不动
  assert.deepEqual(saved.rules[0].emits, initial.rules[0].emits); // 不动规则其他字段
  assert.equal(saved.rules[1].resume, false);
  assert.deepEqual(record.rules, [{ name: '开发', originalTo: 'workbuddy' }, { name: '审阅', originalTo: 'workbuddy' }]);
  assert.equal(record.status, 'detoured');
  assert.equal(record.fallbackAgent, 'claude');
  assert.equal(record.blockedModel, 'hy4free');
  assert.ok(existsSync(path.join(config.root, 'rules.json.bak-detour-wb-hy4-1')));
  assert.equal(JSON.parse(readFileSync(path.join(config.root, 'rules.json.bak-detour-wb-hy4-1'), 'utf8')).rules[0].to, 'workbuddy');
});

test('recordDetour resolves hub-session antigravity bridge to an ACP probe without duplicate --model', () => {
  const { config, initial } = fixture();
  initial.agents['antigravity-tier-heavy'] = { use: 'hub-acp', access: 'edit', command: ['/fixture/agy', 'acp', '--model', 'gemini-4-carbon-medium'], model: 'gemini-4-carbon-medium' };
  initial.agents['coord-acp-antigravity-tier-heavy'] = { use: 'hub-acp', access: 'edit', command: ['hub-session', 'antigravity-tier-heavy'], model: 'gemini-4-carbon-medium' };
  initial.agents['coord-acp-codex-full-tier-heavy'] = { use: 'hub-acp', access: 'edit', command: ['hub-session', 'codex-full-tier-heavy'], model: 'k3.1-pro' };
  initial.rules[0].to = 'coord-acp-antigravity-tier-heavy';
  writeFileSync(config.rulesFile, JSON.stringify(initial));
  const record = recordDetour(config, {
    id: 'agy-heavy-1', blockedAgent: 'coord-acp-antigravity-tier-heavy',
    evidence: 'Individual quota reached', fallbackAgent: 'coord-acp-codex-full-tier-heavy', ruleNames: ['开发'],
    probe: { command: ['hub-session', 'antigravity-tier-heavy', '-p', '只回复ok两个字母'], cooldownMinutes: 30 },
  }, T0);
  assert.equal(record.probe.command[2], '--acp-probe');
  assert.deepEqual(JSON.parse(record.probe.command[3]), { command: ['/fixture/agy', 'acp'], model: 'gemini-4-carbon-medium' });
});

test('recordDetour keeps the rest of rules.json (agents/sources/other rules) intact', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  const saved = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  assert.deepEqual(saved.agents, { workbuddy: { name: 'WorkBuddy' }, claude: { name: 'Claude Code' } });
  assert.deepEqual(saved.sources, { local: { name: '本机' } });
});

test('recordDetour refuses unknown rule names and duplicate active ids', () => {
  const { config } = fixture();
  assert.throws(() => recordDetour(config, { ...input, ruleNames: ['不存在'] }, T0), DetourError);
  recordDetour(config, input, T0);
  assert.throws(() => recordDetour(config, { ...input, id: 'wb-hy4-1' }, T0), /已有同名/);
});

test('recordDetour refuses when a named rule is already on the fallback', () => {
  const { config } = fixture();
  assert.throws(() => recordDetour(config, { ...input, ruleNames: ['扫描'] }, T0), /不在被拦 Agent/);
});

test('readDetours tolerates a missing file and round-trips what was recorded', () => {
  const { config } = fixture();
  assert.deepEqual(readDetours(config), []);
  recordDetour(config, input, T0);
  const detours = readDetours(config);
  assert.equal(detours.length, 1);
  assert.equal(detours[0].id, 'wb-hy4-1');
});

test('dueForProbe fires immediately for a fresh detour and then only after cooldown', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  const at = (min) => new Date(T0.getTime() + min * 60000);
  assert.deepEqual(dueForProbe(config, at(0)).map((d) => d.id), ['wb-hy4-1']);
  markProbeResult(config, 'wb-hy4-1', false, at(0));
  assert.deepEqual(dueForProbe(config, at(29)), []);
  assert.deepEqual(dueForProbe(config, at(30)).map((d) => d.id), ['wb-hy4-1']);
});

test('一次无恢复时间的失败会清掉旧排期，退回冷却而不是每轮都探', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  const at = (min) => new Date(T0.getTime() + min * 60000);
  markProbeResult(config, 'wb-hy4-1', false, at(0), { output: 'Resets in 62h+' });
  assert.equal(readDetours(config)[0].nextProbeAt, at(62 * 60 + 2).toISOString());
  // 到点那轮探测失败但没给恢复时间（超时/网络错误/措辞变了）：旧排期必须清掉。
  markProbeResult(config, 'wb-hy4-1', false, at(62 * 60 + 2), { output: 'probe timeout' });
  assert.equal(readDetours(config)[0].nextProbeAt, undefined);
  assert.deepEqual(dueForProbe(config, at(62 * 60 + 3)), [], '排期已清，按 30 分钟冷却，不再每轮都探');
  assert.deepEqual(dueForProbe(config, at(62 * 60 + 32)).map((d) => d.id), ['wb-hy4-1'], '冷却到期后照常再探');
  // 读到已经过去的绝对时间同样退回冷却。
  markProbeResult(config, 'wb-hy4-1', false, at(200), { output: 'reset at 2026-11-15T00:00:00+08:00' });
  assert.equal(readDetours(config)[0].nextProbeAt, undefined);
});

test('parseQuotaReset reads both relative and absolute reset hints', () => {
  const now = new Date('2026-12-17T14:51:00Z');
  assert.equal(parseQuotaReset('⚠ Individual quota reached. Resets in 62h+', now).toISOString(), '2026-12-20T04:51:00.000Z');
  assert.equal(parseQuotaReset('quota exhausted; resets in 4h 30m', now).toISOString(), '2026-12-17T19:21:00.000Z');
  assert.equal(parseQuotaReset('Rate limited. reset at 2026-12-20T04:00:00Z', now).toISOString(), '2026-12-20T04:00:00.000Z');
  assert.equal(parseQuotaReset('额度已用尽，请稍后再试', now), null);
  assert.equal(parseQuotaReset('', now), null);
});

test('parseQuotaReset covers retry-after, Chinese and available-at phrasings', () => {
  const now = new Date('2026-12-18T07:10:00Z');
  // HTTP Retry-After 惯例：裸数字按秒
  assert.equal(parseQuotaReset('429 Too Many Requests, retry after 3600', now).toISOString(), '2026-12-18T08:10:00.000Z');
  assert.equal(parseQuotaReset('quota exceeded, try again in 5m', now).toISOString(), '2026-12-18T07:15:00.000Z');
  // 中文：绝对时间按本机时区解析（本机 Asia/Shanghai）
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const cnAbs = parseQuotaReset('额度恢复时间：2026-12-20 04:00', now);
  assert.equal(cnAbs.toISOString(), tz === 'Asia/Shanghai' ? '2026-12-19T20:00:00.000Z' : cnAbs.toISOString());
  // 中文相对时间
  assert.equal(parseQuotaReset('额度已用尽，2 小时 30 分钟后恢复', now).toISOString(), '2026-12-18T09:40:00.000Z');
  assert.equal(parseQuotaReset('请 59 分钟后重试', now).toISOString(), '2026-12-18T08:09:00.000Z');
  assert.equal(parseQuotaReset('可用时间 2026-12-20T04:00:00Z', now).toISOString(), '2026-12-20T04:00:00.000Z');
  // WorkBuddy 实测提示只有购买链接、没有恢复时间：不得编造
  assert.equal(parseQuotaReset('429 额度已用尽，请访问以下链接，购买加量包以获取更多额度：https://www.codebuddy.cn/profile/usage', now), null);
});

test('a probe that reports a reset time schedules the next check just after it', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  const at = (min) => new Date(T0.getTime() + min * 60000);
  markProbeResult(config, 'wb-hy4-1', false, at(0), { output: '⚠ Individual quota reached. Resets in 62h+' });
  const [saved] = readDetours(config);
  assert.equal(saved.nextProbeAt, at(62 * 60 + 2).toISOString());
  // 冷却（30 分钟）到了也不再探，等恢复时间；过了恢复时间 +2 分钟才到期。
  assert.deepEqual(dueForProbe(config, at(31)), []);
  assert.deepEqual(dueForProbe(config, at(62 * 60 + 1)), []);
  assert.deepEqual(dueForProbe(config, at(62 * 60 + 2)).map((d) => d.id), ['wb-hy4-1']);
});

test('a probe without a reset hint keeps the normal cooldown', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  const at = (min) => new Date(T0.getTime() + min * 60000);
  markProbeResult(config, 'wb-hy4-1', false, at(0), { output: 'error: connection reset' });
  assert.equal(readDetours(config)[0].nextProbeAt, undefined);
  assert.deepEqual(dueForProbe(config, at(29)), []);
  assert.deepEqual(dueForProbe(config, at(30)).map((d) => d.id), ['wb-hy4-1']);
});

test('markProbeResult ok reverts rules to the original agent and closes the detour', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  const result = markProbeResult(config, 'wb-hy4-1', true, T0);
  const saved = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  assert.equal(saved.rules[0].to, 'workbuddy');
  assert.equal(saved.rules[1].to, 'workbuddy');
  assert.equal(saved.rules[2].to, 'claude');
  assert.equal(result.record.status, 'reverted');
  assert.deepEqual(result.reverted, ['开发', '审阅']);
  assert.deepEqual(result.skipped, []);
});

test('markProbeResult skips rules that left the fallback and reports them', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  raw.rules[1].to = 'codex'; // 期间被人手工改去别处
  writeFileSync(config.rulesFile, JSON.stringify(raw, null, 2));
  const result = markProbeResult(config, 'wb-hy4-1', true, T0);
  const saved = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  assert.equal(saved.rules[0].to, 'workbuddy');
  assert.equal(saved.rules[1].to, 'codex'); // 不强行拽回
  assert.deepEqual(result.skipped, [{ name: '审阅', currentTo: 'codex', reason: 'left-fallback' }]);
});

test('markProbeResult fail keeps the fallback and stays detoured', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  markProbeResult(config, 'wb-hy4-1', false, T0);
  const saved = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  assert.equal(saved.rules[0].to, 'claude');
  const [detour] = readDetours(config);
  assert.equal(detour.status, 'detoured');
  assert.equal(detour.lastProbeOk, false);
});

test('revertDetour forces the rules back without a probe', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  revertDetour(config, 'wb-hy4-1', T0);
  const saved = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  assert.equal(saved.rules[0].to, 'workbuddy');
  assert.equal(readDetours(config)[0].status, 'reverted');
});

test('repeated probe failures accumulate history; revert writes a history entry', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  markProbeResult(config, 'wb-hy4-1', false, T0);
  revertDetour(config, 'wb-hy4-1', new Date(T0.getTime() + 3600000));
  const [detour] = readDetours(config);
  assert.equal(detour.history.length, 3);
  assert.equal(detour.history.at(-1).event, 'reverted');
});

// ---- reviewer 复审修复的回归测试 ----

test('recordDetour rejects ids that could escape the backup filename', () => {
  const { config } = fixture();
  for (const bad of ['../evil', 'a/b', 'a\\b', 'a b', '..']) {
    assert.throws(() => recordDetour(config, { ...input, id: bad }, T0), DetourError);
  }
});

test('recordDetour rejects a reused id even after the first detour reverted', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  revertDetour(config, 'wb-hy4-1', T0);
  assert.throws(() => recordDetour(config, input, T0), /已有同名绕行记录/);
});

test('recordDetour refuses rules that are on a third agent, not the blocked one', () => {
  const { config } = fixture();
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  raw.rules[0].to = 'codex';
  raw.agents.codex = { name: 'Codex' };
  writeFileSync(config.rulesFile, JSON.stringify(raw, null, 2));
  assert.throws(() => recordDetour(config, input, T0), /不在被拦 Agent/);
});

test('dueForProbe tolerates hand-edited records without a probe block', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  const file = path.join(config.root, 'detours.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  delete raw.detours[0].probe;
  writeFileSync(file, JSON.stringify(raw, null, 2));
  const at = (min) => new Date(T0.getTime() + min * 60000);
  assert.deepEqual(dueForProbe(config, at(0)).map((d) => d.id), ['wb-hy4-1']);
});

test('readDetours refuses a corrupt file loudly; a locked write path quarantines it and proceeds', () => {
  const { config } = fixture();
  const file = path.join(config.root, 'detours.json');
  writeFileSync(file, '{not json');
  assert.throws(() => readDetours(config), DetourError);
  recordDetour(config, input, T0); // 持锁写路径留档隔离后照常登记
  const [quarantine] = readdirSync(config.root).filter((name) => name.startsWith('detours.json.corrupt-'));
  assert.ok(quarantine);
  assert.equal(readFileSync(path.join(config.root, quarantine), 'utf8'), '{not json');
  assert.equal(readDetours(config)[0].id, 'wb-hy4-1');
});

test('markProbeResult on a reverted record says there is no active detour', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  revertDetour(config, 'wb-hy4-1', T0);
  assert.throws(() => markProbeResult(config, 'wb-hy4-1', true, T0), /没有进行中的绕行/);
});

test('revertDetour on an already reverted record reports it plainly', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  const first = revertDetour(config, 'wb-hy4-1', T0);
  const second = revertDetour(config, 'wb-hy4-1', T0);
  assert.equal(second.already, true);
  assert.equal(second.record.status, 'reverted');
  assert.deepEqual(first.reverted, ['开发', '审阅']);
});


// ---- 第二轮复审修复的回归测试 ----

test('recordDetour rolls rules.json back when the detours write fails', () => {
  const { config, initial } = fixture();
  setDetourPersisterForTest(() => { throw new Error('磁盘满'); });
  try {
    assert.throws(() => recordDetour(config, input, T0), /已回滚/);
  } finally { setDetourPersisterForTest(null); }
  assert.deepEqual(JSON.parse(readFileSync(config.rulesFile, 'utf8')), initial); // 一字未动
  assert.deepEqual(readDetours(config), []); // 也没有半截登记
});

test('markProbeResult ok rolls rules.json back when the detours write fails', () => {
  const { config } = fixture();
  recordDetour(config, input, T0);
  setDetourPersisterForTest(() => { throw new Error('磁盘满'); });
  try {
    assert.throws(() => markProbeResult(config, 'wb-hy4-1', true, T0), /已回滚/);
  } finally { setDetourPersisterForTest(null); }
  const saved = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  assert.deepEqual(saved.rules.map((rule) => rule.to), ['claude', 'claude', 'claude']); // 仍绕行
  assert.equal(readDetours(config)[0].status, 'detoured');
});

test('saveRule holds the lock across a slow draft check; a concurrent detour in another process survives', async () => {
  const { config } = fixture();
  const slow = () => new Promise((resolve) => setTimeout(resolve, 2000)); // 拉开窗口：慢机上无锁变异也能被子进程抓到
  const saving = saveRule(config, { name: '新规则', trigger: 'cron', cron: '0 9 * * *', to: 'claude', cwd: '/tmp', prompt: '新', parallel: '', resume: false }, null, slow);
  // 模拟生产形态：绕行 CLI 是独立进程，与本进程内 server 的表单保存竞争同一把锁
  // （spawn 保持异步，父进程事件循环不被堵，锁才能按时交接）
  const childDone = new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      const { loadConsoleConfig } = await import('./src/config.mjs');
      const { recordDetour } = await import('./src/detour.mjs');
      recordDetour(loadConsoleConfig(), ${JSON.stringify(input)});
    `], { cwd: path.resolve(fileURLToPath(new URL('..', import.meta.url))), env: { ...process.env, AGENT_AUTOLOOP_HOME: config.root }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('exit', (code) => resolve({ code, err }));
  });
  const [child] = await Promise.all([childDone, saving.then(() => null)]);
  assert.equal(child.code, 0, child.err);
  const saved = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  const detoured = saved.rules.find((rule) => rule.name === '开发');
  const added = saved.rules.find((rule) => rule.name === '新规则');
  assert.equal(detoured.to, 'claude'); // 两种变更都存活
  assert.ok(added);
});

test('withStateLock reclaims a lock left by a dead holder without waiting out staleMs', () => {
  const { config } = fixture();
  let deadPid = 0;
  for (let pid = 999999; pid > 1000; pid -= 1) {
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') { deadPid = pid; break; } }
  }
  assert.ok(deadPid > 0, '找不到可用的已退出进程号');
  const lock = path.join(config.root, '.console-state.lock');
  writeFileSync(lock, `${deadPid}-${Date.now()}-deadbeef`);
  const started = Date.now();
  const value = withStateLock(config, () => 'ran', { timeoutMs: 300, staleMs: 30 * 60_000 });
  assert.equal(value, 'ran');
  assert.ok(Date.now() - started < 250, '应立刻回收，不能空等到 staleMs 或超时');
  assert.equal(existsSync(lock), false, '用完要释放锁');
});

test('withStateLock still waits while the holder pid is alive or the token is unrecognized', () => {
  const { config } = fixture();
  const lock = path.join(config.root, '.console-state.lock');
  for (const token of [`${process.pid}-${Date.now()}-self`, 'not-a-lock-token']) {
    writeFileSync(lock, token);
    let ran = false;
    assert.throws(() => withStateLock(config, () => { ran = true; }, { timeoutMs: 80, staleMs: 60 * 60_000 }), /状态被其他操作占用/);
    assert.equal(ran, false, '占用期间不得进入临界区');
    assert.equal(readFileSync(lock, 'utf8'), token, '不能误删别人持有的锁');
  }
});

// ---- 控制台展示：公开序列化 ----
import { publicDetour } from '../src/detour.mjs';

test('publicDetour keeps display fields and strips the probe command', () => {
  const { config } = fixture();
  const record = recordDetour(config, { ...input, probe: { command: ['/secret/path/probe.sh', '--key', 'abc'], cooldownMinutes: 15 } }, T0);
  const shown = publicDetour(record);
  assert.equal(shown.id, 'wb-hy4-1');
  assert.equal(shown.status, 'detoured');
  assert.equal(shown.blockedAgent, 'workbuddy');
  assert.equal(shown.blockedModel, 'hy4free');
  assert.equal(shown.fallbackAgent, 'claude');
  assert.equal(shown.evidence, record.evidence);
  assert.deepEqual(shown.rules, [{ name: '开发', originalTo: 'workbuddy' }, { name: '审阅', originalTo: 'workbuddy' }]);
  assert.equal(shown.probe, undefined);
  assert.equal(JSON.stringify(shown).includes('probe.sh'), false);
  assert.equal(shown.cooldownMinutes, 15);
  assert.equal(shown.probeCount, 0, '刚登记还没有探测历史');
  assert.equal(shown.verification, 'automatic', '配置探测命令的绕行由定时任务自动核实');
});

test('publicDetour marks manual verification when no probe command is configured', () => {
  const { config } = fixture();
  const record = recordDetour(config, { ...input, id: 'wb-hy4-manual', probe: { command: null, cooldownMinutes: 30 } }, T0);
  const shown = publicDetour(record);
  assert.equal(shown.verification, 'manual');
  assert.equal(shown.probeCount, 0);
  assert.equal(shown.probe, undefined);
  assert.equal(JSON.stringify(shown).includes('/secret'), false);
});

test('publicDetour returns null for malformed records instead of throwing', () => {
  assert.equal(publicDetour(null), null);
  assert.equal(publicDetour({ id: 'x' }), null); // 缺 rules 数组
  assert.equal(publicDetour({ id: 'x', status: 'detoured', rules: [] }).id, 'x');
  const partial = publicDetour({ id: 'x', status: 'detoured', rules: [{}] });
  assert.equal(partial.rules[0].name, ''); // 缺字段兜底空串，不裸印 undefined
});

// ---- 自动侦测登记：来源标记与去重辅助 ----

test('recordDetour keeps an origin marker and publicDetour surfaces it for console trace', () => {
  const { config } = fixture();
  const record = recordDetour(config, { ...input, origin: 'auto-scan' }, T0);
  assert.equal(record.origin, 'auto-scan');
  assert.equal(publicDetour(record).origin, 'auto-scan');
  const other = fixture();
  const plain = recordDetour(other.config, input, T0);
  assert.equal(plain.origin, undefined);
  assert.equal(publicDetour(plain).origin, undefined);
});

test('findActiveDetour matches blocked agent/model and ignores reverted records', () => {
  const { config } = fixture();
  assert.equal(findActiveDetour(config, { blockedAgent: 'workbuddy', blockedModel: 'hy4free' }), null);
  recordDetour(config, input, T0);
  assert.equal(findActiveDetour(config, { blockedAgent: 'workbuddy', blockedModel: 'hy4free' }).id, 'wb-hy4-1');
  assert.equal(findActiveDetour(config, { blockedAgent: 'workbuddy', blockedModel: 'hy4flash' }), null);
  assert.equal(findActiveDetour(config, { blockedAgent: 'claude' }), null);
  revertDetour(config, 'wb-hy4-1', T0);
  assert.equal(findActiveDetour(config, { blockedAgent: 'workbuddy', blockedModel: 'hy4free' }), null);
});

test('publicDetour 暴露探测次数与冷却，供总览显示自动核实进度', () => {
  const { config } = fixture();
  const record = recordDetour(config, { ...input, probe: { command: ['/secret/path/probe.sh'], cooldownMinutes: 30 } }, T0);
  // 手动造一次探测历史（markProbeResult 要求 detoured 状态 + 走锁）
  record.history.push({ at: '2026-11-19T15:00:00Z', event: 'probe-fail' });
  record.history.push({ at: '2026-11-19T15:30:00Z', event: 'probe-fail' });
  record.history.push({ at: '2026-11-19T16:00:00Z', event: 'probe-ok' });
  const shown = publicDetour(record);
  assert.equal(shown.probeCount, 3);
  assert.equal(shown.cooldownMinutes, 30);
});

// 政策闸（2026-12-14）：开发备用平台是 codex-full 时，手工登记到 Claude 必须被拒；
// 破例必须显式带登记人与理由，并随绕行记录落盘。
function policyFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'console-detour-policy-'));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:50494', owner: 'test' }));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({
    enabled: true,
    platforms: { workbuddy: { light: 'glm-5.3-flash', standard: 'glm-5.3-flash', heavy: 'minimax-m4' }, 'codex-full': { light: 'qwen3.8-flash', standard: 'kimi-for-coding', heavy: 'k3.1-pro' }, claude: { light: 'haiku', standard: 'sonnet', heavy: 'opus' } },
    roles: { dev: { primary: 'workbuddy', fallback: 'codex-full' }, review: { primary: 'antigravity', fallback: 'codex-full' }, coord: { primary: 'codex-full', fallback: 'claude' } },
  }));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { workbuddy: { name: 'WorkBuddy' }, codex: { name: 'Codex' }, claude: { name: 'Claude Code' } },
    rules: [{ name: 'DAG·demo·dev', when: { source: 'local', types: ['dag.demo.dev'] }, to: 'workbuddy', cwd: '/tmp/demo', prompt: '开发' }],
  }, null, 2));
  return { config: { rulesFile, cliPath: '/unused', root } };
}

const policyInput = {
  id: 'wb-policy-1', blockedAgent: 'workbuddy', blockedModel: 'glm-5.3-flash',
  evidence: '连续 3 次 429', fallbackAgent: 'claude', ruleNames: ['DAG·demo·dev'],
  probe: { command: ['/bin/true'], cooldownMinutes: 30 },
};

test('recordDetour 拒绝绕过政策：开发备用平台是 codex-full 时不准手工登记到 Claude', () => {
  const { config } = policyFixture();
  assert.throws(() => recordDetour(config, policyInput, T0), /替代平台与政策不符/);
  const saved = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  assert.equal(saved.rules[0].to, 'workbuddy', '拒绝时不能改规则');
});

test('recordDetour 允许按政策备用平台绕行，无需破例标记', () => {
  const { config } = policyFixture();
  const record = recordDetour(config, { ...policyInput, fallbackAgent: 'codex-full' }, T0);
  assert.equal(record.fallbackAgent, 'codex-full');
  assert.equal(record.overrideBy, undefined);
});

test('recordDetour 破例必须带登记人与理由，并写入记录', () => {
  const { config } = policyFixture();
  assert.throws(() => recordDetour(config, { ...policyInput, overridePolicy: true }, T0), /破例登记人/);
  const record = recordDetour(config, { ...policyInput, overridePolicy: true, by: 'demo-session', reason: 'codex 也在 429，临时切 Claude' }, T0);
  assert.equal(record.fallbackAgent, 'claude');
  assert.equal(record.overrideBy, 'demo-session');
  assert.match(record.overrideReason, /临时切 Claude/);
  assert.equal(record.origin, 'manual-override');
});

test('renderAttention 多项目频限绕行显示规则范围，不冒用首条规则的项目名', async () => {
  const dom = await import('./mobile-dag-ring-fake-dom.test.mjs');
  dom.installFakeDom();
  const { renderAttention } = await import('../public/views.mjs');
  const rules = [
    { name: 'DAG·本地脱敏-archive-20261001·review·heavy', cwd: '/projects/本地脱敏-archive-20261001' },
    { name: 'DAG·tjfund·review·heavy', cwd: '/projects/tjfund' },
  ];
  const detours = [{
    id: 'auto-agy-heavy', status: 'detoured', blockedAt: '2026-12-15T07:30:00Z',
    blockedAgent: 'coord-acp-antigravity-tier-heavy', blockedModel: 'gemini-4-carbon-medium',
    fallbackAgent: 'coord-acp-codex-full-tier-heavy', evidence: 'Individual quota reached',
    rules: [{ name: rules[0].name, originalTo: 'coord-acp-antigravity-tier-heavy' }, { name: rules[1].name, originalTo: 'coord-acp-antigravity-tier-heavy' }],
    probeCount: 94, lastProbeAt: '2026-12-17T07:49:05Z', cooldownMinutes: 30, verification: 'automatic',
  }];
  const text = dom.textOf(renderAttention({ runs: [], cards: [] }, rules, {}, detours)[0]);
  assert.match(text, /范围 · 跨项目 · 2 条规则/);
  assert.match(text, /模型 · coord-acp-antigravity-tier-heavy\/gemini-4-carbon-medium/);
  assert.ok(!text.includes('项目 · 本地脱敏-archive-20261001'), '不能把全局模型绕行标成第一条规则所属项目');
});
