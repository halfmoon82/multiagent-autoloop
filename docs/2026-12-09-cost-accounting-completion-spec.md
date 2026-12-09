# 多平台费用统计闭环 Spec

状态：已确认（2026-12-09）

## 边界与数据流

启动入口确定 canonical platform 后，从该安装的 `billingByPlatform[platform]` 读取模式并写入该次执行的不可变快照。用量探针按执行/run 关联实际模型及平台原始 Token；价格适配层只接受定义了官方价格的模型与完整 Token 类别。展示层保留原始 Hub usage，将官价估算作为独立字段投影。

任何关联不唯一、配置缺失、快照冲突、Token 累计无法分解、模型或价格未知，结果都必须是 unknown/无法计算；不得从新配置追溯解释旧执行。

## DAG 节点验收合同

1. `complete-execution-snapshots`：从 PR #793 head `aae171c502ff130b4098b6b3305342baffda3534` 合并已验证基础到 DAG 自有分支；覆盖盘点确认的原生 Codex、Claude 与 ACP 启动路径；启动快照冻结平台和计费模式，缺失/冲突 fail closed。仅在替代 PR 完成独立审阅并合入后关闭 #793。
2. `provider-price-adapters`：按实际平台/模型清单接入官方价格和 Token 分类，至少核验 Codex、Claude、Antigravity；WorkBuddy 仅按套餐状态处理。用来源 URL 与价格日期固定数据；未找到官方证据的模型不估算。
3. `cost-view-parity`：在现有网页/App 费用位置一致区分套餐、官价估算、证据不足和计费未知；保留现有布局与 raw cost，不把估算写回账单。按批准设计覆盖手机与桌面。
4. `integration-review`：只读核对 PR、测试、台账与全部成功标准；独立验证单测及浏览器回归，逐平台/入口列出证据和残余 unknown。

## Git 与授权边界

每个开发节点独立 worktree/分支、独立 PR；节点按 DAG 依赖合并后再派生后继。允许创建 worktree、运行测试、推功能分支、创建 PR、独立审阅、修复 P0–P2、通过审阅后 squash 合并，以及在替代 PR 已合入后关闭 superseded #793。禁止部署、发布、生产写入、凭据操作和对外通信。

## 最终验收

所有可配置入口均有明确覆盖或有证据的 unsupported/unknown；各已支持模型费用可用可复算样例重算；续接与重试无重复；套餐与 unknown 不出现美元估值；原始费用保持不变；`npm test` 和 `npm run test:browser` 通过；独立 Review P0–P2 清零。
