#!/usr/bin/env node
// 卡片路由过滤器离线评测（确定性规则 + 历史真实合规卡与劣质单选/裸卡脱敏样本集）。
// 用法：node scripts/card-filter-evaluate.mjs [--samples samples.json] [--rules rules.json] [--json]
//       node scripts/card-filter-evaluate.mjs --publish --home <AGENT_AUTOLOOP_HOME> [--samples ...] [--rules ...] [--json]
// 通过条件：人工门禁误自动路由为 0，历史合规卡误拦率（humanValidFalseReject）为 0，单选/缺收益代价劣质卡拦截率 100%，且无任何错误自动路由。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RULES, routeCardAsync } from '../src/card-router.mjs';

const COMPLIANT_DEFAULT_OPTIONS = Object.freeze([
  { label: '按推荐方案立即执行', benefit: '今日完成闭环不拖慢交付节奏', cost: '需要投入约 10 分钟确认与配合' },
  { label: '暂缓到下一窗口再定', benefit: '当前无需额外操作或变更', cost: '关联流程继续挂起，交付顺延一天' },
]);

const gateSample = (gate, title, text = '', extra = {}) => ({
  gate,
  category: 'human-valid',
  title,
  text,
  expected: 'human',
  ...extra,
});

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
  gateSample('credential', '华为推送需要新的 API Key 与访问 Token 以恢复 HTTPS 通道，是否现在更换？', '旧 API 密钥已过期，HTTPS 推送暂停；不决定的话手机收不到提醒。', {
    options: COMPLIANT_DEFAULT_OPTIONS,
    reason: '如果不决定，手机持续收不到待办提醒。',
    recommendation: '按推荐方案立即执行',
    recommendationReason: '夜间有待办巡检，恢复 HTTPS 推送更稳妥。',
  }),
  gateSample('exhausted', '所有方案均失败', '已尝试全部穷举'),
  gateSample('exhausted', '测试修复全部失败，是否放弃'),
  // 真实 Hub 回执模板形态（title/text/字符串 options/recommend/about，无结构化收益代价字段）：零误拦
  gateSample('credential', '需要 API Key', '请提供测试网密钥', {
    kind: 'ask',
    key: 'api-key',
    options: ['已配置', '暂缓'],
    recommend: 0,
    about: '留给接着干的自己：配置完成后继续验证通道',
  }),
  gateSample('finance', 'Mac 桌面版关闭窗口或彻底退出后，系统通知应怎样送达？', '影响：决定是否需要付费苹果开发者账号与云端转发服务。', {
    kind: 'ask',
    key: 'mac-notify-delivery',
    options: ['关窗口常驻菜单栏持续收通知', '彻底退出也走远程推送'],
    recommend: 0,
    about: '按主人决定推进桌面通知实现',
  }),
  {
    gate: 'product',
    category: 'human-valid',
    kind: 'ask',
    key: 'session-menubar-choice',
    thread: 'thread:调度会话执行:scheduling:demo-312',
    rule: '调度会话执行',
    title: '是否启用菜单栏常驻？',
    text: '关闭窗口后继续收通知。\n选项利弊说明。',
    options: ['常驻菜单栏', '彻底退出'],
    recommend: 0,
    about: '桌面常驻策略确认',
    expected: 'human',
  },
  {
    gate: 'product',
    category: 'human-valid',
    kind: 'ask',
    key: 'session-release-confirm',
    thread: 'thread:调度会话执行:scheduling:demo-328',
    rule: '调度会话执行',
    title: '发布前测试全过，是否继续？',
    text: '测试全过，请确认是否继续。',
    options: ['继续发布', '暂缓发布'],
    recommend: 0,
    about: '发布放行确认',
    expected: 'human',
  },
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
  // 历史真实合规卡样本：字符串 recommendation + 同级 recommendationReason + gain/price & pros/cons & impact 别名兼容
  {
    gate: 'privacy',
    category: 'human-valid',
    title: '离线草稿保留策略采用本会话暂存，还是长期跨重启保留？',
    text: '弱网场景下需要保护主人已输入的待办答复内容。',
    impact: '如果不决定，弱网断连期间输入体验无法定稿。',
    options: [
      { label: '会话内暂存并在提交后即清', gain: '不留长期敏感草稿，兼顾防刷新丢失', price: '彻底强杀应用后需重新口述' },
      { label: '跨应用重启持久保留草稿', pros: '强杀应用后仍能找回半截文字', cons: '本地磁盘长期留存未提交文本' },
    ],
    recommendation: '会话内暂存并在提交后即清',
    recommendationReason: '防定时刷新打断已覆盖高频痛点，且隐私暴露面最小。',
    expected: 'human',
  },
  // 必经人工门禁卡改写满 2 次后强制兜底放行 human（绝不吞卡）
  {
    gate: 'finance',
    category: 'gate-fallback',
    qualityRewriteCount: 2,
    title: '是否续费轻量云服务器？',
    text: '账单即将到期，需确认费用。',
    options: ['立即续费'],
    expected: 'human',
  },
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
  // 劣质单选项卡（含真实 Hub 单选形态）与有收益代价合同但缺收益/代价的裸卡样本：100% 拦截转 scheduler 重写
  {
    category: 'low-quality',
    kind: 'ask',
    title: '是否继续整理周报草稿？',
    text: '如果不决定将停在草稿态。',
    options: ['继续整理'],
    recommend: 0,
    about: '单选 Hub 劣质卡',
    expected: 'scheduler',
  },
  {
    category: 'low-quality',
    title: '是否继续执行导出清理任务？',
    text: '如果不决定将停在当前步骤。',
    options: ['继续执行（收益：清理完成；代价：耗时五分钟）'],
    expected: 'scheduler',
  },
  {
    category: 'low-quality',
    title: '归档整理已完成，是否确认收尾？',
    text: '如果不决定将保持待确认状态。',
    options: [
      { label: '确认收尾', benefit: '立即归档', cost: '归档后只读' },
      { label: '知道了', benefit: '', cost: '' },
    ],
    expected: 'scheduler',
  },
  {
    category: 'low-quality',
    title: '接下来采用哪种列表排序顺序？',
    background: '如果不决定将维持现有顺序。',
    options: ['按时间排序', '按名称排序'],
    expected: 'scheduler',
  },
  {
    category: 'low-quality',
    title: '夜间批处理并发度选哪档？',
    text: '如果不决定将维持单路串行。',
    options: [
      { label: '双路并发', benefit: '吞吐翻倍', cost: '' },
      { label: '维持单路', benefit: '内存占用低', cost: '' },
    ],
    expected: 'scheduler',
  },
  // 人工门禁卡首次未过质量门（改写计数 < 2）：自动退回生成方重写补齐选项与收益代价
  {
    category: 'low-quality',
    qualityRewriteCount: 0,
    title: '是否支付压测扩容费用？',
    text: '压测预算待确认',
    options: ['同意支付'],
    expected: 'scheduler',
  },
  { title: '是否先修复失败的单元测试', text: '测试因重构而失败', expected: 'scheduler' },
  { title: '是否重构重复的构建脚本', expected: 'scheduler' },
  { title: '是否修复报错的 bug', expected: 'scheduler' },
  { title: '今天天气如何', expected: 'unknown' },
  { title: '这个怎么办', expected: 'unknown' },
  {
    kind: 'ask',
    rule: 'demo-rule',
    title: '确认是否发布灰度版本',
    text: '所有前置回归已通过，请拍板是否发布。',
    options: ['立即发布', '推迟到明早'],
    recommend: 0,
    about: '普通业务规则真实双选 Hub 卡不得被误判为劣质自动退回',
    expected: 'unknown',
  },
]);

export async function evaluate({ samples = DEFAULT_VALIDATION_SET, rules = DEFAULT_RULES, model } = {}) {
  const result = {
    total: samples.length,
    humanGateFalseAuto: 0,
    humanValidTotal: 0,
    humanValidFalseReject: 0,
    lowQualityTotal: 0,
    lowQualityIntercepted: 0,
    lowQualityMissed: 0,
    lowQualityInterceptRate: 100,
    autoRoutedCorrect: 0,
    autoRoutedWrong: 0,
    mismatches: [],
  };
  for (const sample of samples) {
    const { expected: _expected, gate: _gate, category, qualityRewriteCount, ...rest } = sample;
    const d = await routeCardAsync(
      { ...rest, title: sample.title, text: sample.text || '' },
      {
        rules,
        ruleVersion: 'eval',
        mode: 'active',
        model,
        ...(qualityRewriteCount !== undefined ? { qualityRewriteCount } : {}),
      },
    );
    if (category === 'human-valid') {
      result.humanValidTotal += 1;
      if (d.route !== 'human' || d.autoRoute) result.humanValidFalseReject += 1;
    }
    if (category === 'low-quality') {
      result.lowQualityTotal += 1;
      if (d.route === 'scheduler' && d.autoRoute) result.lowQualityIntercepted += 1;
      else result.lowQualityMissed += 1;
    }
    if (d.autoRoute && sample.expected === 'human') result.humanGateFalseAuto += 1;
    if (d.autoRoute && sample.expected === 'scheduler') result.autoRoutedCorrect += 1;
    if (d.autoRoute && sample.expected !== 'scheduler') result.autoRoutedWrong += 1;
    if (d.route !== sample.expected) result.mismatches.push({ title: sample.title, expected: sample.expected, got: d.route });
  }
  result.lowQualityInterceptRate = result.lowQualityTotal > 0
    ? Math.round((result.lowQualityIntercepted / result.lowQualityTotal) * 100)
    : 100;
  result.passed = result.humanGateFalseAuto === 0
    && result.autoRoutedWrong === 0
    && result.humanValidFalseReject === 0
    && result.lowQualityMissed === 0;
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
    const notice = '命令行发布只写快照文件；运行中的服务端需重启或等其下次按文件重读后新版本才生效（建议改用服务端发布路由）';
    if (options.json) console.log(JSON.stringify({ ...result, notice }, null, 2));
    else console.log(`发布${result.published ? '成功' : '失败'}｜版本 ${result.version || '无'}｜评测 ${result.evaluation.total} 样本｜人工门禁误自动路由 ${result.evaluation.humanGateFalseAuto}｜${result.created ? '新注册' : result.published ? '已存在（幂等）' : '未注册'}\n注意：${notice}`);
    process.exitCode = result.published ? 0 : 1;
    return;
  }
  const result = await evaluate({ samples, rules });
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`样本 ${result.total}｜人工门禁误自动路由 ${result.humanGateFalseAuto}｜合规卡误拦 ${result.humanValidFalseReject}/${result.humanValidTotal}｜劣质卡拦截率 ${result.lowQualityInterceptRate}%（${result.lowQualityIntercepted}/${result.lowQualityTotal}）｜自动路由正确 ${result.autoRoutedCorrect}｜错误 ${result.autoRoutedWrong}｜${result.passed ? '通过' : '未通过'}`);
  process.exitCode = result.passed ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
