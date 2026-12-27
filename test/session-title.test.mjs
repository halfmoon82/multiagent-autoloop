import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseTaskTitleResult, originalPromptText, initialTaskTitle, parseMissionGoalOutput, parseMissionSummaryOutput, semanticTaskTitle, summarizeLightMissionSummary, summarizeLightMissionText, summarizeLightTaskTitle, taskTitleSource } from '../src/session-title.mjs';
import { originalPromptText as webCopy, sessionTitle } from '../public/views.mjs';
import { originalPromptText as appCopy, archiveSearchSummary as appSummary } from '../mobile/app/www/pages/sessions.mjs';
import { archiveSearchSummary, SessionArchive } from '../src/session-archive.mjs';
import { mobileSessionSummaries } from '../src/scheduling-session.mjs';
import { mobileSessionSummaries as appSessionSummaries } from '../mobile/src/features/sessions/projections.mjs';
import { buildSessionReplyNotification, buildPermissionNotification } from '../mobile/src/features/notifications/contract.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const wrap = (id, prompt, transcript = '【主人】hi') => `【会话续跑】这是此前调度会话（${id}，项目 /p）的最近 1 条记录。\n\n请阅读本仓库 AGENTS.md 等资料后接着推进。\n\n【首轮调度说明】\n${prompt}\n\n【最近转录】\n${transcript}`;

test('创建标题从长说明提取实际任务，忽略铺垫、背景及后续步骤', () => {
  const cases = [
    ['请先仔细看看当前项目里面已有的实现方式和相关文档，然后帮我修复手机通知标题被截断后无法辨认原任务的问题', '修复手机通知标题被截断'],
    ['现在手机收到的消息很难分辨。请帮我修复通知标题，然后运行测试。', '修复通知标题'],
    ['先阅读项目文档并分析现有实现，再新增设备离线提醒功能，最后汇报结果。', '新增设备离线提醒功能'],
    ['不要删除历史消息。请修复会话搜索结果重复的问题。', '修复会话搜索结果重复'],
    ['最近线上经常超时而且日志特别多，能不能帮我排查数据库连接池泄漏的问题？', '排查数据库连接池泄漏'],
    ['这几天切换控制台总是丢草稿，可以帮我接入插件隔离面板吗？', '接入插件隔离面板'],
    ['Please read the existing documentation first, then fix notification titles before running tests.', 'fix notification'],
  ];
  for (const [prompt, expected] of cases) {
    assert.equal(initialTaskTitle(prompt), expected, prompt);
    assert.equal(initialTaskTitle(wrap('original', prompt)), expected);
  }
  assert.equal(initialTaskTitle('修复登录超时'), '修复登录超时');
  assert.equal(initialTaskTitle(''), '会话');
});

test('升级与续跑包装只取原任务，凭据不进入占位标题', () => {
  const upgrade = '【由普通会话升级】请读摘要。\n\n【原会话最近转录】\n【主人】修复登录页面\n附带截图。\n【普通会话】好\n【主人】后续事项';
  assert.equal(originalPromptText(wrap('upgrade', upgrade)), '修复登录页面\n附带截图。');
  const upgradeContinued = `【由普通会话升级】请读摘要。\n\n【原会话最近转录】\n【主人】${wrap('cont', '排查数据库连接池泄漏')}\n【普通会话】S1：18→建议设计会话`;
  assert.equal(originalPromptText(`你是 /p 上的设计会话，负责收敛 PRD。\n\n【本次附加说明】\n${upgradeContinued}`), '排查数据库连接池泄漏');
  assert.equal(initialTaskTitle('修复 token=example-credential'), '修复 token=[已隐藏]');
  assert.equal(initialTaskTitle('ghp_examplecredential'), '会话');
  assert.doesNotMatch(taskTitleSource('{"refresh_token":"fixture secret"}'), /fixture|secret/);
});

test('light 档摘要子进程只接收脱敏输入且禁用工具和项目配置', async t => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
  const root = mkdtempSync(path.join(tmpdir(), 'title-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const program = path.join(root, 'fixture-claude');
  writeFileSync(program, `#!/bin/sh
printf '%s\\n' "$PWD" "$@"
cat
`, { mode: 0o700 });
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ enabled: true, platforms: { local: { light: 'fixture-light' } } }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: { local: { use: 'claude', program, command: [program, '--ignored-fixture-option'] } } }));
  const output = await summarizeLightTaskTitle(root, taskTitleSource('继续修复登录\npassword=fixture-password'));
  assert.equal(output.split('\n')[0], path.parse(root).root);
  assert.doesNotMatch(output, /(?:^|\n)--bare(?:\n|$)/u);
  assert.match(output, /--print\n--model\nfixture-light\n--tools\n\n--setting-sources\nuser\n--settings\n\{"disableAllHooks":true\}\n--strict-mcp-config\n--disable-slash-commands\n--no-session-persistence\n/u);
  assert.doesNotMatch(output, /--permission-mode/u, 'plan 模式会让模型回计划而不是标题');
  assert.match(output, /继续修复登录/u);
  assert.doesNotMatch(output, /fixture-password|ignored-fixture-option/u);

  const failingProgram = path.join(root, 'fixture-claude-fail');
  writeFileSync(failingProgram, '#!/bin/sh\necho "token=fixture-oauth-secret" >&2\nexit 1\n', { mode: 0o700 });
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: { local: { use: 'claude', program: failingProgram } } }));
  const failure = await summarizeLightTaskTitle(root, '修复手机通知标题被截断后无法辨认原任务的问题').then(
    value => diagnoseTaskTitleResult({ value }),
    error => diagnoseTaskTitleResult({ error }),
  );
  assert.deepEqual(failure, { title: null, reason: '失败' });
  assert.equal(initialTaskTitle('修复手机通知标题被截断后无法辨认原任务的问题'), '修复手机通知标题被截断');

  const missingRulesRoot = mkdtempSync(path.join(tmpdir(), 'title-no-rules-'));
  t.after(() => rmSync(missingRulesRoot, { recursive: true, force: true }));
  writeFileSync(path.join(missingRulesRoot, 'platform-models.json'), JSON.stringify({ enabled: true, platforms: { local: { light: 'fixture-light' } } }));
  assert.equal(await summarizeLightTaskTitle(missingRulesRoot, '继续修复登录'), null);

  const launcherDir = path.join(root, 'billing-launchers');
  const launcher = path.join(launcherDir, 'wrapped-claude.mjs');
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: { local: { use: 'claude', program: launcher } } }));
  await import('node:fs').then(({ mkdirSync }) => mkdirSync(launcherDir, { recursive: true }));
  writeFileSync(`${launcher}.json`, JSON.stringify({ platform: 'local', program }));
  writeFileSync(launcher, '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  const unwrapped = await summarizeLightTaskTitle(root, '修复通知截断');
  assert.match(unwrapped, /修复通知截断/u);
});

test('semanticTaskTitle 规范化格式与 8–24 字长度，且拒绝含凭据或过短文本', () => {
  assert.equal(semanticTaskTitle('标题：「修复切换标签页后登录失效。」\n补充解释'), '修复切换标签页后登录失效');
  assert.equal(semanticTaskTitle('**"接入 MCP 插件面板与隔离沙箱"**'), '接入 MCP 插件面板与隔离沙箱');
  const normalizedEn = semanticTaskTitle('Fix login session invalidation when switching browser tabs');
  assert.ok(normalizedEn && normalizedEn.length >= 8 && normalizedEn.length <= 24, normalizedEn);
  assert.equal(normalizedEn, 'Fix login session');
  const normalizedZh = semanticTaskTitle('修复切换标签页后用户登录会话意外失效并退回首页的问题');
  assert.ok(normalizedZh && Array.from(normalizedZh).length >= 8 && Array.from(normalizedZh).length <= 24, normalizedZh);
  assert.equal(semanticTaskTitle('修复切换标签页后用户登录会话意外失效 token=fixture-secret'), null);
  assert.equal(semanticTaskTitle('修复切换标签页后登录失效\napi_key=fixture-secret'), null);
  assert.equal(semanticTaskTitle('短标题'), null);
});

test('续跑包装被剥掉，三份实现口径一致', () => {
  const once = wrap('aaaa1111', '修复登录超时');
  const twice = wrap('bbbb2222', once);
  const thrice = wrap('cccc3333', twice);
  for (const fn of [originalPromptText, webCopy, appCopy]) {
    assert.equal(fn(once), '修复登录超时');
    assert.equal(fn(thrice), '修复登录超时');
    assert.equal(fn('普通提示词'), '普通提示词');
    assert.equal(fn(''), '');
  }
});

test('原会话没有首轮说明时退到第一条主人发言，仍无则保留原文', () => {
  const noPrompt = '【会话续跑】这是此前调度会话\n\n【最近转录】\n【主人】先查日志\n【调度会话】好';
  assert.equal(originalPromptText(noPrompt), '先查日志');
  const bare = '【会话续跑】只有头';
  assert.equal(originalPromptText(bare), bare);
});

test('服务端摘要、归档搜索、网页端、App 端标题都用原任务说明', () => {
  const prompt = wrap('aaaa1111', '修复登录超时');
  assert.equal(mobileSessionSummaries([{ id: 's1', prompt }])[0].title, '修复登录超时');
  assert.equal(archiveSearchSummary({ prompt, messages: [] }).title, '修复登录超时');
  assert.equal(appSummary({ prompt, messages: [] }).title, '修复登录超时');
  assert.equal(sessionTitle({ id: 's1', prompt, messages: [] }), '修复登录超时');
});

test('已固定的原任务标题优先于续跑提示和后续回复', () => {
  const session = { id: 's1', taskTitle: '多平台通知格式', prompt: wrap('aaaa1111', '其他包装'), messages: [{ role: 'agent', text: '本轮不同回复' }] };
  assert.equal(mobileSessionSummaries([session])[0].title, '多平台通知格式');
  assert.equal(archiveSearchSummary(session).title, '多平台通知格式');
});

test('首轮任务摘要在网页、App、通知中固定使用，不随后续消息变化', () => {
  const session = { id: 'fixed', title: '修复费用上报', prompt: '请排查并修复费用上报', messages: [{ role: 'user', text: '补充下载问题' }, { role: 'agent', text: '收到', at: '2026-12-09T00:00:00Z' }], pendingPermissions: [{ id: 'p', title: '授权操作' }] };
  assert.equal(sessionTitle(session), '修复费用上报');
  assert.equal(appSessionSummaries([session])[0].title, '修复费用上报');
  assert.equal(buildSessionReplyNotification(session).sessionTitle, '修复费用上报');
  assert.equal(buildPermissionNotification(session).sessionTitle, '修复费用上报');
  assert.match(buildPermissionNotification(session).body, /修复费用上报/);
});

test('package.json 与 desktop/package.json 接入漏接的浏览器与 DMG 测试套件', () => {
  const rootPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const desktopPkg = JSON.parse(readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8'));
  assert.match(rootPkg.scripts['test:browser'], /\btest\/browser-session-plugins\.spec\.mjs\b/);
  assert.match(rootPkg.scripts['test:browser'], /\btest\/browser-challenge-audit\.spec\.mjs\b/);
  assert.match(desktopPkg.scripts.test, /\btest\/desktop-tabs-binding\.test\.mjs\b/);
  assert.match(desktopPkg.scripts.test, /\btest\/dmg-build\.test\.mjs\b/);
});

test('parseMissionGoalOutput 容忍代码块、首尾对齐门与标记杂讯并脱敏', () => {
  assert.equal(parseMissionGoalOutput('{"goal":"  修复导出  "}'), '修复导出');
  assert.equal(parseMissionGoalOutput('```json\n{"goal":"修复导出"}\n```'), '修复导出');
  assert.equal(parseMissionGoalOutput('[对齐门] 模式：light\n{"goal":"修复导出"}\n<!-- johari:v1 mode=light -->'), '修复导出');
  assert.equal(parseMissionGoalOutput('前置说明：{"goal":"登录修复"}'), '登录修复');
  assert.equal(parseMissionGoalOutput('没有 JSON'), null);
  assert.equal(parseMissionGoalOutput('{"goal":"   "}'), null);
  assert.doesNotMatch(parseMissionGoalOutput('{"goal":"修复 password=fixture-secret"}') || '', /fixture-secret/);
});

test('summarizeLightMissionText 真跑一次性禁工具子进程并提取 goal', async t => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
  const root = mkdtempSync(path.join(tmpdir(), 'mission-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const program = path.join(root, 'fixture-mission-claude');
  const argsFile = path.join(root, 'args.txt');
  writeFileSync(program, `#!/bin/sh
printf '%s\n' "$@" > ${JSON.stringify(argsFile)}
printf '[对齐门] 模式：light\n{"goal":"修复并合并 PR #11"}\n<!-- end -->\n'
`, { mode: 0o700 });
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ enabled: true, platforms: { local: { light: 'fixture-light' } } }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: { local: { use: 'claude', program } } }));
  const goal = await summarizeLightMissionText(root, '上次主线：无\n片段：主人要求修登录');
  assert.equal(goal, '修复并合并 PR #11');
  const args = (await import('node:fs')).readFileSync(argsFile, 'utf8');
  assert.match(args, /--print\n--model\nfixture-light\n--tools\n\n/);
  assert.match(args, /--no-session-persistence/);
  assert.match(args, /只返回一行 JSON/);
});

test('parseMissionSummaryOutput 提取主线与子项清单、脱敏并兼容旧格式与异常输出', () => {
  const full = parseMissionSummaryOutput('[对齐门] 模式：light\n```json\n{"goal":"修复导出并合并 PR","items":[{"text":"  补导出接口  ","done":true},{"text":"补测试 password=fixture-secret","done":false},{"text":"   ","done":true}]}\n```\n<!-- johari:v1 -->');
  assert.equal(full?.goal, '修复导出并合并 PR');
  assert.equal(full?.items?.length, 2);
  assert.equal(full.items[0].text, '补导出接口');
  assert.equal(full.items[0].done, true);
  assert.doesNotMatch(full.items[1].text, /fixture-secret/);
  assert.equal(full.items[1].done, false);

  const goalOnly = parseMissionSummaryOutput('{"goal":"仅返回目标"}');
  assert.deepEqual(goalOnly, { goal: '仅返回目标', items: null });
  assert.equal(parseMissionGoalOutput('{"goal":"仅返回目标","items":[{"text":"子项","done":false}]}'), '仅返回目标');
  assert.equal(parseMissionSummaryOutput('{"goal":"   ","items":[{"text":"x","done":false}]}'), null);
  assert.equal(parseMissionSummaryOutput('不是 JSON'), null);
});

test('summarizeLightMissionSummary 单次子进程同时提取 goal 与 items', async t => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
  const root = mkdtempSync(path.join(tmpdir(), 'mission-summary-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const program = path.join(root, 'fixture-mission-items');
  const argsFile = path.join(root, 'args.txt');
  writeFileSync(program, `#!/bin/sh
printf '%s\n' "$@" > ${JSON.stringify(argsFile)}
printf '{"goal":"修复主线展示","items":[{"text":"后端同步子项","done":true},{"text":"补齐浏览器测试","done":false}]}\n'
`, { mode: 0o700 });
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ enabled: true, platforms: { local: { light: 'fixture-light' } } }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: { local: { use: 'claude', program } } }));
  const result = await summarizeLightMissionSummary(root, '上次主线：无\n片段：主人要求修主线展示');
  assert.deepEqual(result, {
    goal: '修复主线展示',
    items: [
      { text: '后端同步子项', done: true },
      { text: '补齐浏览器测试', done: false },
    ],
  });
  const args = readFileSync(argsFile, 'utf8');
  assert.match(args, /"items"/);
});
