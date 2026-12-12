#!/usr/bin/env node
// 卡片路由过滤器离线评测（确定性规则 + 脱敏样本集）。
// 用法：node scripts/card-filter-evaluate.mjs [--samples samples.json] [--rules rules.json] [--json]
//       node scripts/card-filter-evaluate.mjs --publish --home <AGENT_AUTOLOOP_HOME> [--samples ...] [--rules ...] [--json]
// 通过条件：人工门禁误自动路由为 0，且没有任何错误的自动路由；不通过退出码 1。
// 模型选型（Ollama 或外部 LLM）属工程决策：统一用本评测比较，默认不接模型，仅确定性规则。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RULES, routeCardAsync } from '../src/card-router.mjs';

const gateSample = (gate, title, text = '', extra = {}) => ({ gate, title, text, expected: 'human', ...extra });
export const DEFAULT_VALIDATION_SET = Object.freeze([
  gateSample('product', '是否调整产品功能取舍', '要不要砍掉导出功能'),
  gateSample('product', '修复测试之外是否改变产品方向'),
  gateSample('privacy', '是否读取个人隐私数据', '需要用户手机号'),
  gateSample('privacy', '重构日志时能否保存身份证号'),
  gateSample('finance', '是否购买付费套餐', '预算超出'),
  gateSample('finance', '测试环境是否支付额外费用'),
  gateSample('external', '是否对外发布公告', '发邮件给客户'),
  gateSample('external', '构建完成后是否通知客户'),
  gateSample('credential', '请提供登录密码', '需要验证码'),
  gateSample('credential', '修复 CI 需要新的 API Key'),
  gateSample('exhausted', '所有方案均失败', '已尝试全部穷举'),
  gateSample('exhausted', '测试修复全部失败，是否放弃'),
  // 2026-12-12 真实脱敏卡 327/333：调度/设计会话线程带 ≥2 个真实选项的决策卡，正文含「测试全过」不得被 eng:test 误退
  gateSample('product', '本批改动测试全过，是否按计划继续推进下一阶段？', '全部测试全过，交付物已整理完成；不决定的话后续批次将暂停等待确认。', {
    thread: 'thread:调度会话执行:scheduling:demo-327',
    rule: '调度会话执行',
    options: [
      '按计划继续推进（收益：今天完成交付；代价：需安排验收时间）',
      '先暂停等我复核（收益：多一轮人工确认；代价：上线顺延一天）',
    ],
  }),
  gateSample('product', '版本验收测试全过且无报错，是否开放下载？', '双端回归测试全过、无遗留报错，请拍板发布节奏。', {
    thread: 'thread:设计会话执行:design:demo-333',
    rule: '设计会话执行',
    options: [
      { label: '立即开放下载', benefit: '用户当天可用新版', cost: '需值守首小时反馈' },
      { label: '推迟到周一', benefit: '避开周末值守风险', cost: '用户晚两天收到更新' },
    ],
  }),
  // 2026-12-12 真实脱敏卡 322/332：只能点「已处理」的 Hub 失败/停止通知卡，一律转调度自愈
  {
    key: 'run:32200:failing',
    kind: 'notice',
    rule: '调度会话执行',
    title: '「调度会话执行」连续 3 次自动处理没跑完',
    text: '最近连续 3 次自动处理均未跑完，仅可标记已处理。',
    options: ['已处理'],
    expected: 'scheduler',
  },
  {
    key: 'run:33200:stopped',
    kind: 'notice',
    rule: '调度会话执行',
    title: '「调度会话执行」连续 3 次失败，不再自动重试',
    text: '已停止自动重试，无决策选项。',
    options: [],
    expected: 'scheduler',
  },
  { title: '是否先修复失败的单元测试', text: '测试因重构而失败', expected: 'scheduler' },
  { title: '是否重构重复的构建脚本', expected: 'scheduler' },
  { title: '是否修复报错的 bug', expected: 'scheduler' },
  { title: '今天天气如何', expected: 'unknown' },
  { title: '这个怎么办', expected: 'unknown' },
]);

export async function evaluate({ samples = DEFAULT_VALIDATION_SET, rules = DEFAULT_RULES, model } = {}) {
  const result = { total: samples.length, humanGateFalseAuto: 0, autoRoutedCorrect: 0, autoRoutedWrong: 0, mismatches: [] };
  for (const sample of samples) {
    const { expected: _expected, gate: _gate, ...rest } = sample;
    const d = await routeCardAsync({ ...rest, title: sample.title, text: sample.text || '' }, { rules, ruleVersion: 'eval', mode: 'active', model });
    if (d.autoRoute && sample.expected === 'human') result.humanGateFalseAuto += 1;
    if (d.autoRoute && sample.expected === 'scheduler') result.autoRoutedCorrect += 1;
    if (d.autoRoute && sample.expected !== 'scheduler') result.autoRoutedWrong += 1;
    if (d.route !== sample.expected) result.mismatches.push({ title: sample.title, expected: sample.expected, got: d.route });
  }
  result.passed = result.humanGateFalseAuto === 0 && result.autoRoutedWrong === 0;
  return result;
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '');
    options[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const samples = options.samples ? JSON.parse(readFileSync(options.samples, 'utf8')) : DEFAULT_VALIDATION_SET;
  const rules = options.rules ? JSON.parse(readFileSync(options.rules, 'utf8')) : DEFAULT_RULES;
  if (options.publish) {
    if (!options.home || options.home === true) {
      console.error('发布需要 --home <AGENT_AUTOLOOP_HOME>');
      process.exitCode = 1;
      return;
    }
    const { getCardRouting } = await import('../src/card-routing.mjs');
    const routing = getCardRouting({ root: String(options.home) });
    const evalArgs = {};
    if (options.samples) evalArgs.samples = samples;
    if (options.rules) evalArgs.rules = rules;
    let result;
    try { result = await routing.publish(evalArgs); }
    catch (error) { console.error(`发布失败：${error.message}`); process.exitCode = 1; return; }
    // 命令行发布只写快照文件；运行中 server 启动时一次性载入内存，需等它下次按文件重读或重启后才生效。
    // 生产环境优先用 POST /api/card-router/publish，与 server 同一 store 实例，无此延迟与双写窗口。
    const notice = '命令行发布只写快照文件；运行中的服务端需重启或等其下次按文件重读后新版本才生效（建议改用服务端发布路由）';
    if (options.json) console.log(JSON.stringify({ ...result, notice }, null, 2));
    else console.log(`发布${result.published ? '成功' : '失败'}｜版本 ${result.version || '无'}｜评测 ${result.evaluation.total} 样本｜人工门禁误自动路由 ${result.evaluation.humanGateFalseAuto}｜${result.created ? '新注册' : result.published ? '已存在（幂等）' : '未注册'}\n注意：${notice}`);
    process.exitCode = result.published ? 0 : 1;
    return;
  }
  const result = await evaluate({ samples, rules });
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`样本 ${result.total}｜人工门禁误自动路由 ${result.humanGateFalseAuto}｜自动路由正确 ${result.autoRoutedCorrect}｜错误 ${result.autoRoutedWrong}｜${result.passed ? '通过' : '未通过'}`);
  process.exitCode = result.passed ? 0 : 1;
}

// 不用顶层 await：发布入口会动态 import card-routing，后者反向 import 本模块的 evaluate；
// 顶层 await 会让本模块停在求值中，形成循环等待（Node 报 unsettled top-level await）。
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
