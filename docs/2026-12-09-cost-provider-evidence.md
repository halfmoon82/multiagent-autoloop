# 平台计费证据与标准官价

对应 #806。2026-12-09 实时核验下列来源；金额是标准 API 文本 Token 官价估算，不是账号账单，不包含工具、运行时、地区、优先速度等附加费用。原始 Hub `cost` 不被覆盖，也不与估算相加。

## 价格表

单位：USD / 百万 Token。价格日期固定为 2026-12-09。

| 模型 | 普通输入 | 缓存读取 | 输出 | 缓存写入 |
| --- | --- | --- | --- | --- |
| gpt-6.2-astra | 8 | 0.40 | 40 | 缺保留时长证据时 unknown |
| gpt-6.2-sol / gpt-6.1-sol | 2 | 0.10 | 10 | 同上 |
| gpt-6.1-terra | 1 | 0.05 | 5 | 同上 |
| gpt-6-luna | 0.10 | 0.01 | 0.50 | 同上 |
| claude-fable-5-2 | 8 | 0.20 | 40 | 5 分钟 10；1 小时 16 |
| claude-opus-5-5 | 4 | 0.20 | 20 | 5 分钟 5；1 小时 8 |
| claude-sonnet-5-5 | 2 | 0.10 | 10 | 5 分钟 2.50；1 小时 4 |
| gemini-4-neon | 3 | 0.15 | 15 | 仅隐式缓存 |
| gemini-4-carbon | 4 | 0.20 | 20 | 仅隐式缓存 |

OpenAI 单次输入大于 272,000 Token 时，输入及缓存读取单价翻倍，输出单价乘 1.5。累计轮次不能直接套长上下文倍率；必须与逐请求 rollout 的总量、增量及实际模型全部匹配。Claude 表列模型在 1M 上下文内仍使用标准单价。Gemini 输出金额包括独立的 thinking Token；不能将 thinking 再加到已经包含它的输出字段中。

官方来源：

- OpenAI：[价格及上下文分界](https://developers.openai.com/api/docs/pricing)。Fast、Ultrafast、Batch、Flex 等不是本估算基准。
- Anthropic：[模型及缓存价格](https://platform.claude.com/docs/en/about-claude/pricing)、[API 模型 ID](https://platform.claude.com/docs/en/about-claude/models/overview)。输入字段不包含缓存读写，三类必须分别计价；正数缓存写入缺 5m/1h 分解时不计算。
- Google：[Gemini 4 Neon / Carbon 标准价格](https://ai.google.dev/gemini-api/docs/pricing)。thinking、缓存和 total 缺字段或无法核对时不计算。

## 启动到探针的覆盖

| 平台/入口 | 可核验来源 | 结果及限制 |
| --- | --- | --- |
| 原生 Codex | CLI `turn.completed` 与唯一 thread rollout 的 `turn_context`、逐请求 `token_count` | 按该轮实际模型计价；线程后来换模型不会重定价旧轮次；所有缓存类别必须存在 |
| Codex ACP 2.6.0 | `session/prompt` 响应 `_meta.quota.model_usage`；SDK `TokenCount` / `PromptTokenUsage` | input 为非缓存输入，重建含缓存总输入；prompt 增量传过 manager → finish → worker result → Hub stdout；累计超过分界时仍需逐请求 rollout |
| 原生 Claude | stream-json assistant 的实际模型/usage，或单模型 result usage；必须与 result.modelUsage 完整对账 | 缓存时长完整才估算；续接累计无法与本轮核对时 unknown，不把旧账重复记入 |
| Claude ACP 0.113.0 | 仅订阅 `_claude/sdkMessage` 的 assistant，按消息 ID 保存最终数字分类；与 prompt quota 的所有模型总量核对 | 不保存 SDK 消息正文；分片更新不重复计数；缺原始分类、遗漏模型或续接账不齐时 unknown |
| Antigravity `agy acp` | 只读 `agy models` 确认本机列出 `gemini-4-neon-high/xhigh`、`gemini-4-carbon-high` 等显示模型 | 已有 Google 规范模型计算器；当前 ACP 没有已核验的完整计费字段/规范模型映射，不能以显示名或上下文占用猜测，真实该入口仍 unknown |
| WorkBuddy | 执行时套餐快照 | 套餐不生成美元估算；不将套餐 Token 折成按量费用 |
| 直接 normal/design ACP | 独立 session 启动快照与本轮数字证据 | 不伪造 Hub run；尚未接入 Hub run 聚合，保留该边界 |
| 旧执行、快照不全、未知模型、失败 attempt 无完整用量 | 无法建立完整证据链 | unknown；不回填历史，不以部分 attempt 的金额冒充整轮 |

`usage_update.used/size` 只表示上下文占用，从不参与计价。相同 worker request 回执重读只计一次；冲突回执整轮 unknown。快照在 attempt 启动时冻结，后改本机配置不会改变历史。正/负探针缓存均在 15 秒后重新核对，后到的 attempt 不被永久漏计。

## 验证范围

`test/provider-cost.test.mjs` 以可手算样例覆盖三家规范模型、缓存与 thinking、缺字段、历史模式、回执去重、Codex 换模型和缓存到期。`test/provider-usage-pipeline.test.mjs` 经真实会话管理器、worker finish 与 stdout 探针验证两个原生 ACP adapter 的数据链，使用假 ACP，不调用真实模型。

这些测试证明实现与已核验协议的对应关系，不代表本机服务部署或真实平台执行验收。Antigravity 残余 unknown 在后续展示与整链报告中必须保留。
