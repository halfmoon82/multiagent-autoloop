import test from 'node:test';
import assert from 'node:assert/strict';
import { originalPromptText, initialTaskTitle, summarizeLightTaskTitle, taskTitleSource } from '../src/session-title.mjs';
import { originalPromptText as webCopy, sessionTitle } from '../public/views.mjs';
import { originalPromptText as appCopy, archiveSearchSummary as appSummary } from '../mobile/app/www/pages/sessions.mjs';
import { archiveSearchSummary, SessionArchive } from '../src/session-archive.mjs';
import { mobileSessionSummaries } from '../src/scheduling-session.mjs';
import { mobileSessionSummaries as appSessionSummaries } from '../mobile/src/features/sessions/projections.mjs';
import { buildSessionReplyNotification, buildPermissionNotification } from '../mobile/src/features/notifications/contract.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const wrap = (id, prompt, transcript = '【主人】hi') => `【会话续跑】这是此前调度会话（${id}，项目 /p）的最近 1 条记录。\n\n请阅读本仓库 AGENTS.md 等资料后接着推进。\n\n【首轮调度说明】\n${prompt}\n\n【最近转录】\n${transcript}`;

test('创建标题从长说明提取实际任务，忽略铺垫、背景及后续步骤', () => {
  const cases = [
    ['请先仔细看看当前项目里面已有的实现方式和相关文档，然后帮我修复手机通知标题被截断后无法辨认原任务的问题', '修复手机通知标题被截断'],
    ['现在手机收到的消息很难分辨。请帮我修复通知标题，然后运行测试。', '修复通知标题'],
    ['先阅读项目文档并分析现有实现，再新增设备离线提醒功能，最后汇报结果。', '新增设备离线提醒功能'],
    ['不要删除历史消息。请修复会话搜索结果重复的问题。', '修复会话搜索结果重复'],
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
  assert.match(output, /--bare\n--print\n--model\nfixture-light\n--tools\n\n--strict-mcp-config\n--disable-slash-commands\n--no-session-persistence\n/u);
  assert.match(output, /继续修复登录/u);
  assert.doesNotMatch(output, /fixture-password|ignored-fixture-option/u);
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
