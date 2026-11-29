# 完成主动汇报 + 产物落盘保证 节点清单 — 2026-11-29

计划：docs/dag-plans/2026-11-29-completion-report-artifact-delivery.json（plan_id: `2026-11-29-completion-report-artifact-delivery`）
无 UI 变更，不需设计基线。波次：wave-0（N1∥N2）→ wave-1（N3）

## N1 completion-report-mechanism（wave-0，standard）

dag-stall 唤醒指令补汇报职责；notifier 新增「整条链完成」事件（App+桌面，复用去重/角标）；报告字段齐全（节点/PR/测试/产物/返工）。
验收：单测覆盖恰好一条通知/字段齐全/重 tick 不重发/无产物如实；npm test 通过。

## N2 artifact-delivery-guarantee（wave-0，standard）

产物落盘通用契约：产物类节点标 done 前核验主 checkout 产物存在+sha256 一致，缺失不收口并唤醒重做交付；worker 派发 prompt 强制产物落主 checkout。
验收：单测覆盖缺失/不一致/齐全三态；npm test 通过。

## N3 apk-rebuild（wave-1，light，依赖 N2）

按新机制重建当前 main 签名 APK（含打断修复+总览环），落 apk/ 并回写校验和，经新收口校验通过。
验收：主 checkout apk/ 产物存在、sha256 与 PR 报告一致；npm test 通过。
