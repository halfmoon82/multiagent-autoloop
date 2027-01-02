import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ConsoleWorkerRequests, stripPureNoticeCardsFromReceipt } from '../src/console-acp-worker.mjs';

const event = { id: 'receipt-one', type: 'sched.command', subject: 'fixture-plan', detail: JSON.stringify({ action: 'dag.create', project: '/fixture/project', planId: 'fixture-plan', planDigest: 'a'.repeat(64), confirmedActionIds: ['worktree'] }) };
const fence = '```agent-autoloop\n' + JSON.stringify({ events: [event] }) + '\n```';

async function workerReply(t, reply, scheduling = true, prompt = 'Read approved fixture only') {
  mkdirSync('test-results', { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/receipt-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  const command = [process.execPath, '--acp'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { fixture: { use: 'console-acp', access: 'edit', command } } }));
  let launch;
  const requests = new ConsoleWorkerRequests({
    start: async options => { launch = options; return { id: 'child', sessionId: 'native-child' }; },
    list: () => [{ id: 'child', status: 'idle', stopReason: 'end_turn', messages: [{ role: 'agent', text: reply }] }],
  });
  const id = randomUUID();
  await requests.start({ root, rulesFile, projectRoots: [project] }, { requestId: id, command, cwd: project, scheduling, prompt });
  return { text: requests.finish(id).text, launch };
}

test('worker preserves receipt line boundary after ACP concatenates commentary and final', async t => {
  const { text } = await workerReply(t, 'Read the plan.' + fence);
  assert.equal(text, 'Read the plan.\n' + fence);
});

test('receipt boundary repair preserves split payload and does not rewrite existing lines or ordinary prose', async t => {
  for (const reply of ['Ready\n' + fence, 'Ready\r\n' + fence, 'ordinary response without a receipt', 'inline ```json\n{}\n```']) {
    assert.equal((await workerReply(t, reply, false)).text, reply);
  }
});

test('scheduling worker gets exact upstream receipt transport instructions', async t => {
  const { launch } = await workerReply(t, 'done');
  assert.match(launch.prompt, /detail.*JSON\.stringify/);
  assert.match(launch.prompt, /agent-autoloop.*独立.*行/);
  assert.match(launch.prompt, /进度.*正文.*不要.*notice/);
  assert.match(launch.prompt, /严禁使用 notice 发送中台卡片/);
  assert.match(launch.prompt, /≥2 个真实选项/);
  assert.match(launch.prompt, /Read approved fixture only/);
  assert.equal((await workerReply(t, 'done', false)).launch.prompt, 'Read approved fixture only');
});

test('scheduling 回执出口剥离纯通知卡，原文保留在会话正文且不写入卡片项', async t => {
  const reply = '本轮进度：节点已推进。\n```agent-autoloop\n' + JSON.stringify({
    notice: [
      { title: '进度更新', text: '节点已完成一半，正在继续。' },
      { title: '需要登录授权', text: '请提供验证码完成登录。' },
    ],
    ask: [
      { title: '是否继续', text: '继续还是暂停？', options: ['继续', '暂停'] },
    ],
    events: [event],
  }) + '\n```';
  const { text } = await workerReply(t, reply);
  assert.match(text, /【纯通知已剥离为会话记录（不写入中台卡片）】/);
  assert.match(text, /进度更新：节点已完成一半，正在继续。/);
  const fenceText = text.slice(text.indexOf('```agent-autoloop'));
  const parsed = JSON.parse(fenceText.replace(/^```agent-autoloop\n/, '').replace(/\n```\s*$/, ''));
  assert.equal(parsed.notice.length, 1);
  assert.equal(parsed.notice[0].title, '需要登录授权');
  assert.equal(parsed.ask.length, 1);
  assert.equal(parsed.ask[0].options.length, 2);
  assert.equal(parsed.events.length, 1);
});

test('审阅返工回归(P2-1)：非调度后台 worker 提示词带回执要求时补禁发 notice 纪律，普通轮提示词逐字不变', async t => {
  const plain = await workerReply(t, 'done', false);
  assert.equal(plain.launch.prompt, 'Read approved fixture only');
  const receiptPrompt = '请审阅这个 PR 并输出 agent-autoloop 回执块。';
  const background = await workerReply(t, 'done', false, receiptPrompt);
  assert.match(background.launch.prompt, /^请审阅这个 PR 并输出 agent-autoloop 回执块。/);
  assert.match(background.launch.prompt, /不要用回执 notice 发中台卡片/);
  assert.doesNotMatch(background.launch.prompt, /严禁使用 notice 发送中台卡片/);
});

test('stripPureNoticeCardsFromReceipt 剥离无 ≥2 真实选项的 ask，保留凭据/真机授权项与非调度轮回执', async t => {
  const receipt = '```agent-autoloop\n' + JSON.stringify({
    notice: [{ title: '纯通知', text: '进度更新' }, { title: '真机扫码授权', text: '请本人扫码完成设备授权' }],
    ask: [{ title: '单项确认', text: '请确认', options: ['知道了'] }, { title: '二选一', text: '怎么选？', options: ['方案甲', '方案乙'] }],
  }) + '\n```';
  const stripped = stripPureNoticeCardsFromReceipt(receipt, { log: () => {} });
  assert.match(stripped, /【纯通知已剥离为会话记录（不写入中台卡片）】/);
  assert.match(stripped, /纯通知：进度更新/);
  const parsed = JSON.parse(stripped.slice(stripped.indexOf('```agent-autoloop')).replace(/^```agent-autoloop\n/, '').replace(/\n```\s*$/, ''));
  assert.equal(parsed.notice.length, 1);
  assert.equal(parsed.notice[0].title, '真机扫码授权');
  assert.equal(parsed.ask.length, 1);
  assert.equal(parsed.ask[0].title, '二选一');

  // 仅纯通知时删除空字段
  const onlyNotice = '```agent-autoloop\n' + JSON.stringify({ notice: [{ title: '纯通知', text: '完成' }], events: [event] }) + '\n```';
  const stripped2 = stripPureNoticeCardsFromReceipt(onlyNotice, { log: () => {} });
  const parsed2 = JSON.parse(stripped2.slice(stripped2.indexOf('```agent-autoloop')).replace(/^```agent-autoloop\n/, '').replace(/\n```\s*$/, ''));
  assert.equal(parsed2.notice, undefined);
  assert.equal(parsed2.events.length, 1);

  // 非调度轮（prChain / 普通轮）不剥离单选项 ask
  const prReply = '```agent-autoloop\n' + JSON.stringify({ ask: [{ title: '是否重试', text: '再试一次？', options: ['好'], key: 'keep-ask' }] }) + '\n```';
  assert.equal((await workerReply(t, prReply, false)).text, prReply);
});

test('installed upstream accepts repaired bridge receipt without a repair turn', { skip: !process.env.AUTOLOOP_TEST_UPSTREAM_APP }, async t => {
  const { text } = await workerReply(t, 'Read the plan.' + fence);
  const contract = pathToFileURL(path.resolve(process.env.AUTOLOOP_TEST_UPSTREAM_APP, 'worker/contract.ts')).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    const { readMessage, resultFrom } = await import(${JSON.stringify(contract)});
    const parsed = resultFrom(readMessage(${JSON.stringify(text)}), {});
    assert.equal(parsed.problem, undefined);
    assert.deepEqual(parsed.result.events, ${JSON.stringify([{ ...event, summary: '', link: '', hops: 0 }])});
  `], { cwd: process.cwd(), encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr + result.stdout);
});

test('stripPureNoticeCardsFromReceipt 放行命中财务/隐私/对外/穷尽门禁的单选 ask 至 card-router，仍剥离非门禁单选 ask', () => {
  const receipt = '```agent-autoloop\n' + JSON.stringify({
    ask: [
      { title: '是否续费轻量云服务器？', text: '账单即将到期，需确认费用。', options: ['立即续费'] },
      { title: '重试已穷尽，是否放弃？', text: '所有方案均失败。', options: ['放弃'] },
      { title: '是否读取个人隐私数据？', text: '需要用户手机号。', options: ['读取'] },
      { title: '是否对外发布公告？', text: '发邮件给客户。', options: ['发布'] },
      { title: '是否继续整理周报草稿？', text: '如果不决定将停在草稿态。', options: ['继续整理'] },
      { title: '单项确认', text: '请确认', options: ['知道了'] },
    ],
  }) + '\n```';
  const stripped = stripPureNoticeCardsFromReceipt(receipt, { log: () => {} });
  const parsed = JSON.parse(stripped.slice(stripped.indexOf('```agent-autoloop')).replace(/^```agent-autoloop\n/, '').replace(/\n```\s*$/, ''));
  const titles = parsed.ask.map(item => item.title);
  assert.deepEqual(titles, ['是否续费轻量云服务器？', '重试已穷尽，是否放弃？', '是否读取个人隐私数据？', '是否对外发布公告？']);
  assert.match(stripped, /【纯通知已剥离为会话记录（不写入中台卡片）】/);
  assert.match(stripped, /是否继续整理周报草稿？/);
});

test('审阅返工回归(P2-1)：非调度后台 worker 回执出口同样剥离无选项纯 notice，保留单选 ask', async t => {
  // 直接调用：fields=['notice'] 只剥 notice，不动 ask
  const receipt = '```agent-autoloop\n' + JSON.stringify({
    notice: [{ title: '定时巡检完成', text: '本次检查无异常，不需要人工处理。' }],
    ask: [{ title: '是否重试', text: '再试一次？', options: ['好'], key: 'keep-ask' }],
  }) + '\n```';
  const onlyNotice = stripPureNoticeCardsFromReceipt(receipt, { log: () => {}, fields: ['notice'] });
  const parsedOnly = JSON.parse(onlyNotice.slice(onlyNotice.indexOf('```agent-autoloop')).replace(/^```agent-autoloop\n/, '').replace(/\n```\s*$/, ''));
  assert.equal(parsedOnly.notice, undefined);
  assert.equal(parsedOnly.ask.length, 1);
  assert.equal(parsedOnly.ask[0].key, 'keep-ask');

  // 走后台 worker（非调度）出口：notice 被剥离并在正文留痕，ask 与 events 原样保留
  const reply = '巡检完成，无异常。\n```agent-autoloop\n' + JSON.stringify({
    notice: [{ title: '定时巡检完成', text: '本次检查无异常，不需要人工处理。' }],
    ask: [{ title: '是否重试', text: '再试一次？', options: ['好'], key: 'keep-ask' }],
    events: [event],
  }) + '\n```';
  const { text } = await workerReply(t, reply, false);
  assert.match(text, /【纯通知已剥离为会话记录（不写入中台卡片）】/);
  const parsed = JSON.parse(text.slice(text.indexOf('```agent-autoloop')).replace(/^```agent-autoloop\n/, '').replace(/\n```\s*$/, ''));
  assert.equal(parsed.notice, undefined);
  assert.equal(parsed.ask.length, 1);
  assert.equal(parsed.ask[0].key, 'keep-ask');
  assert.equal(parsed.events.length, 1);
});
