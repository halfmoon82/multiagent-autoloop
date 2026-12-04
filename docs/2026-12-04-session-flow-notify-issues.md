# Issues 拆解：session-flow-notify（9 节点）

- 计划：[docs/dag-plans/2026-12-04-session-flow-notify.json](dag-plans/2026-12-04-session-flow-notify.json) ｜ PRD/Spec：[prd](2026-12-04-session-flow-notify-prd.md) / [spec](2026-12-04-session-flow-notify-spec.md)
- Epic：[#605](https://github.com/halfmoon82/multiagent-autoloop/issues/605)
- 子 Issue 号已回写计划文件（每个节点的 `issue` 字段），下表与 GitHub 一致。
- 设计基准：[docs/design/2026-12-04-session-flow-notify-baseline/](design/2026-12-04-session-flow-notify-baseline/)（主人 2026-12-04 确认，四个设计面）

## 节点顺序

`deploy-node-no-pr` 排最前：它是 `deploy-live` 能正常收口的前提。控制器目前还不认识 `producesPr`，部署节点要等机制节点合并且控制台重启后才会正常验收。

| # | 节点 | 一句话 | 依赖 | 子 Issue |
|---|---|---|---|---|
| 0 | deploy-node-no-pr | 不改代码的节点能正常验收，不再被当成失败无限重派（控制器机制） | — | [#606](https://github.com/halfmoon82/multiagent-autoloop/issues/606) |
| 1 | trusted-write-paths | 受信写入目录（知识库、Claude 记忆）不再出「待我允许」 | — | [#607](https://github.com/halfmoon82/multiagent-autoloop/issues/607) |
| 2 | session-type-first-turn | 新建恒为普通会话；首轮 S1 建议升级；升级成功关闭原会话 | — | [#608](https://github.com/halfmoon82/multiagent-autoloop/issues/608) |
| 3 | notify-clear-on-read | 通知随已读消失：推送 tag 带会话 id，App 已读/决策后撤销 | — | [#609](https://github.com/halfmoon82/multiagent-autoloop/issues/609) |
| 4 | closeout-gating | 收口巡检按会话类型分流，普通会话只查自己的事、静默 30 分钟才催 | — | [#610](https://github.com/halfmoon82/multiagent-autoloop/issues/610) |
| 5 | review-via-chain | 普通会话开 PR 后由控制台派发独立审阅 | trusted-write-paths、session-type-first-turn | [#611](https://github.com/halfmoon82/multiagent-autoloop/issues/611) |
| 6 | closeout-ask-close | 收口全部处理完后问「是否关闭本会话」 | closeout-gating、session-type-first-turn、review-via-chain | [#612](https://github.com/halfmoon82/multiagent-autoloop/issues/612) |
| 7 | integration-review | 整合审阅：双端逐面比对设计稿 + 全量验证（只读） | 全部开发节点（含 deploy-node-no-pr） | [#613](https://github.com/halfmoon82/multiagent-autoloop/issues/613) |
| 8 | deploy-live | 部署控制台、核对线上版本、构建新 APK（授权点，不产出 PR） | integration-review | [#614](https://github.com/halfmoon82/multiagent-autoloop/issues/614) |

## 验收口径摘要

- 每个节点的完整交付、验收标准、失败行为与写范围见对应子 Issue 正文。
- UI 节点（session-type-first-turn、notify-clear-on-read、closeout-ask-close）按已批准设计基线施工，设计面与验收在子 Issue 内列明；`integration-review` 逐面核对 App 与网页表现。
- `deploy-live` 是本计划唯一声明 `producesPr:false` 的节点：控制器按部署证据（进程与端口、线上版本、产物校验和）验收，不要求合并 PR。
- PRD 成功标准 1–8 由 `integration-review` 逐项核对；反例（未声明不产出 PR 却无提交的节点仍按失败重派）由 `deploy-node-no-pr` 的回归测试守住。

## 本轮勘误（派发前）

1. `deploy-node-no-pr` 原在计划里误标 `producesPr:false`。它本身要改控制器代码并发 PR；若保留该标记，控制器会跳过它的提交，代码永不合并、机制永不生效。已移除该标记。
2. `integration-review` 的核对口径原写「PRD 成功标准 1–6」，PRD 现有 8 条，已更正为 1–8。

## 增补（2026-12-04 主人定，并入 session-type-first-turn）

- 场景：设计已在别处完成，用户拿「派发口令」来开调度；新设计删掉首句分类后这类口令会落进普通会话，而普通会话没有调度链工具。
- 决定（方案二）：新建页（网页 + App）在首轮输入命中**调度口令特征**时把类型**预选**为「调度」，不自动创建、不自动发送、用户可改；服务端缺省仍是普通会话，不恢复关键词自动分类；设计仍走 S1 建议卡。
- 口令特征只看结构化信号：计划编号 + `docs/dag-plans/<planId>.json` 路径，或同时出现「派发计划 / 创建 DAG / 子 Issue / 调度会话」这类明确指令。
- 归属：并入 #608 / PR #620（同一分支），主人认可可能多跑一轮返工。
