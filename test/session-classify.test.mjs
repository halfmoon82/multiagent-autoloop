import test from 'node:test';
import assert from 'node:assert/strict';
import { classifySessionRequest } from '../src/session-classify.mjs';
import { BRANCH_DISCIPLINE_PROMPT } from '../src/scheduling-session.mjs';

// session-type-first-turn：新建默认普通会话，关键词与 45 字规则删除；是否升级交给首轮 agent 按 S1 判断。
test('classifySessionRequest 恒返回 normal：关键词与长句都不再推荐设计/调度', () => {
  for (const text of [
    '分析一下账单 API 的依赖关系',
    '排查失败任务并恢复调度规则',
    '设计一个多租户计费方案，并拆解为可并行执行的 DAG',
    '帮我把登录页的报错提示改成中文，顺便检查下其他页面，看看还有哪些地方的英文提示需要一并改成中文的',
    '做一个多租户的计费系统，从 PRD 开始',
    '',
    null,
  ]) {
    const result = classifySessionRequest(text);
    assert.equal(result.kind, 'normal', `「${text}」应为普通会话`);
    assert.equal(typeof result.reason, 'string');
    assert.ok(result.reason.length > 0);
  }
});

test('普通会话首轮提示用 S1 标准替换模糊的「跨模块新能力」说法', () => {
  const prompt = BRANCH_DISCIPLINE_PROMPT;
  assert.ok(!prompt.includes('跨模块新能力'), '模糊说法应被替换');
  assert.match(prompt, /S1/);
  assert.match(prompt, />\s*15/, '总分 >15');
  assert.match(prompt, /3 个以上|≥\s*3|>=\s*3/, '可并行节点 >=3');
  assert.match(prompt, /跨会话|跨天/);
  assert.match(prompt, /三条都满足|同时满足/);
  assert.match(prompt, /拿不准.{0,6}不升级/);
  assert.match(prompt, /首轮回复就必须先给 S1 评分行/, '复杂改造类需求首轮必答 S1，不得推迟到需求确认之后');
  assert.match(prompt, /走复杂流程/);
  assert.match(prompt, /S1：<总分>→建议设计会话/, '只在建议升级时输出固定格式的评分行');
  assert.match(prompt, /日常.{0,12}不输出评分行/);
});
