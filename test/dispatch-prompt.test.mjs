import test from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeDispatchPrompt as webLooks, DISPATCH_PRESELECT_HINT as webHint } from '../public/dispatch-prompt.mjs';
import { looksLikeDispatchPrompt as appLooks, DISPATCH_PRESELECT_HINT as appHint } from '../mobile/app/www/pages/dispatch-prompt.mjs';

// 2026-12-04 主人选定方案二：新建页命中调度口令特征时预选「调度」，不自动创建、不自动发送。
// 口径：计划编号 + docs/dag-plans/<planId>.json 路径，或同时出现两个及以上结构化指令词。
const CASES = [
  ['docs/dag-plans/2026-12-04-session-flow-notify.json 按这个计划派发', true],
  ['计划 2026-12-03-x，计划文件 docs/dag-plans/2026-12-03-x.json，请开始', true],
  ['请派发计划并创建 DAG', true],
  ['派发计划，按节点开子 Issue', true],
  ['这是调度会话，请按子 Issue 推进', true],
  ['帮我看看调度会话为什么停了', false],
  ['设计一个多租户计费方案并拆解为可并行的 DAG', false],
  ['排查失败任务并恢复调度规则', false],
  ['docs/dag-plans/ 目录不存在也没关系', false],
  ['', false],
  [null, false],
];

test('调度口令识别：网页与 App 两份实现同表一致，且按结构化特征判定', () => {
  for (const [text, expected] of CASES) {
    assert.equal(webLooks(text), expected, `网页实现判定错误：${text}`);
    assert.equal(appLooks(text), expected, `App 实现判定错误：${text}`);
  }
});

test('调度口令预选提示两端同一句，且不出现「推荐」字样', () => {
  assert.equal(webHint, appHint);
  assert.ok(webHint.includes('调度口令') && webHint.includes('预选'), 'hint must say what was preselected');
  assert.ok(!webHint.includes('推荐'), 'no 推荐 wording in the new-session dialog');
});

test('两端新建页都接上预选：网页与 App 的输入处理引用同一判定', async () => {
  const { readFileSync } = await import('node:fs');
  const web = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../mobile/app/www/pages/sessions.mjs', import.meta.url), 'utf8');
  for (const [name, source] of [['网页', web], ['App', app]]) {
    assert.ok(source.includes('looksLikeDispatchPrompt'), `${name}新建页必须调用口令识别`);
    assert.ok(source.includes('DISPATCH_PRESELECT_HINT'), `${name}新建页必须给出预选说明`);
  }
  assert.ok(web.includes("selectType(hit ? 'scheduling' : 'normal', false)"), '网页预选只在未手动选择时生效');
  assert.ok(app.includes('state.kindPicked'), 'App 手动点选后不再自动改类型');
});

test('public 顶层脚本与样式都在静态白名单里（漏登记会让整页脚本 404）', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const server = readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  const served = new Set([...server.matchAll(/\['\/([\w.-]+\.(?:mjs|css))',/g)].map(match => match[1]));
  const missing = readdirSync(new URL('../public', import.meta.url))
    .filter(name => /\.(mjs|css)$/.test(name))
    .filter(name => !served.has(name));
  assert.deepEqual(missing, [], `以下文件没有在 src/server.mjs 白名单登记：${missing.join('、')}`);
  assert.ok(root);
});

test('App 重进新建页按草稿重算预选：口令草稿不会以普通会话提交', async () => {
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../mobile/app/www/pages/sessions.mjs', import.meta.url), 'utf8');
  assert.ok(app.includes("state.selectedKind = looksLikeDispatchPrompt(state.newPrompt) ? 'scheduling' : null"), '重进新建页要按保留的草稿重算类型');
});
