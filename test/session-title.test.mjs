import test from 'node:test';
import assert from 'node:assert/strict';
import { originalPromptText } from '../src/session-title.mjs';
import { originalPromptText as webCopy, sessionTitle } from '../public/views.mjs';
import { originalPromptText as appCopy, archiveSearchSummary as appSummary } from '../mobile/app/www/pages/sessions.mjs';
import { archiveSearchSummary, SessionArchive } from '../src/session-archive.mjs';
import { mobileSessionSummaries } from '../src/scheduling-session.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const wrap = (id, prompt, transcript = '【主人】hi') => `【会话续跑】这是此前调度会话（${id}，项目 /p）的最近 1 条记录。\n\n请阅读本仓库 AGENTS.md 等资料后接着推进。\n\n【首轮调度说明】\n${prompt}\n\n【最近转录】\n${transcript}`;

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
