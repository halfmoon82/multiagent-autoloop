# 完成主动汇报 + 产物落盘保证 Spec — 2026-11-29

对应 PRD：docs/2026-11-29-completion-report-artifact-delivery-prd.md。计划：docs/dag-plans/2026-11-29-completion-report-artifact-delivery.json。

## 1. N1 完成汇报机制

- src/dag-stall.mjs：整条链完成的唤醒指令补汇报职责——核实收口后必须产出主人可读完成报告（计划名/节点与 PR/测试结果摘要/产物路径与校验和/失败与返工记录），投递到通知通道并写入调度会话转录；不再「核实后本轮结束」了事。
- src/notifier.mjs + mobile/src/features/notifications：新增「整条链完成」事件类型（复用既有去重/角标/分发，不建第二套状态），macOS 桌面 + App 通知；首次轮询种子口径沿用（重启不对存量补发）。
- 报告文案如实：无产物则写明无产物；费用未上报按既有口径标注。
- 回归测试：链完成事件 → 恰好一条通知 + 报告内容字段齐全；重复 tick 不重发。

## 2. N2 产物落盘保证

- 产物契约：节点 contract.files 或 PR 报告声明的产物相对路径（如 apk/xxx.apk）以**主 checkout** 为准。
- 收口校验（控制器/收口链路）：产物类节点标 done 前核验主 checkout 路径存在；有 .sha256 时校验一致；缺失/不一致 → 不收口，按既有唤醒通道叫调度会话按重试纪律重做交付步骤（重做只补交付不重跑开发）。
- worker 派发 prompt 对产物节点强制：产物必须落主 checkout 约定路径（worktree 内构建的要拷回主 checkout 并核验），交付证据（路径/大小/sha256）写入 PR。
- 回归测试：模拟产物缺失/校验和不一致 → 不收口且唤醒；产物齐 → 正常收口。

## 3. N3 本次 APK 重建

- 依赖 N2 机制：worker 重建当前 main 的签名 APK（含打断修复+总览进度环），落主 checkout apk/，回写 sha256 与大小，经新收口校验通过。

## 4. 验收命令

npm test
