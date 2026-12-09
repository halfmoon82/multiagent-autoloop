# 2026-12-09 Open 事项分类处理报告

口径：逐个核对 PR/提交/代码/验收记录后处置，不按标题猜测。主人授权：可关闭的关闭；V1.9.9 前的真机验收已完成（验收新缺陷已另行登记）。
结果：原 67 个 open → 关闭 41 个，保留 26 个（#633 经逐项核验后补关）。

## 一、已关闭 40 个（每条附关闭依据）

| # | 关闭依据 |
| --- | --- |
| #57 | 会话管理页与新建语义分类已由 PR #166 交付，#224 修复移动端网关。 |
| #59 | 已由 PR #78 交付项目级费用与 Token 聚合（#441 修口径）。 |
| #61 | dispatch_task 已退役：PR #63 落实控制台会话仅人工创建、禁止嵌套调度。 |
| #75 | 已由 PR #79 交付：统一 serial/DAG 环形总进度与运行详情视图。 |
| #85 | 已由 PR #87 交付：调度事件写入改用 source 密钥。 |
| #89 | 已由 PR #90 交付：调度事件 payload 映射到中台 schema。 |
| #91 | 品牌统一 NoMoTo + 导航计数徽标已落地。 |
| #92 | 已由 PR #94 交付：按真实响应形状派生状态并改走存档恢复。 |
| #93 | 已由 PR #95 交付：过滤器版本发布入口，评测通过才注册入库。 |
| #96 | 已由 PR #98 交付：存档恢复不再把 ACP 旧会话误判为活跃。 |
| #97 | 已由 PR #99 交付：服务端 publish 路由与快照单一写者。 |
| #102 | 已由 PR #103 交付：Hub close 终态持久化到 sidecar。 |
| #283 | 已收敛：退回调度改为幂等（同一卡同一 revision 只投一次，delegateEventId），卡片路由人工门禁先行（HUMAN_GATES），不再自动改写重发同一问题。 |
| #314 | 已修复：/api/dag-runs 与总览改为聚合子 run 真实节点状态（dag-service nodeRuns 投影），根 run 排队态不再掩盖节点进展。 |
| #326 | 已由 PR #623 交付：App 定时自动刷新当前 Tab（双端一致）+下拉刷新，其后 #619 补自愈。 |
| #337 | 进度环对齐已随 parity-closeout 链交付（#422 接入 DAG view、#498 双端 parity、#510 顺序对齐、#623 刷新），并按主人验收口径（V1.9.9 前真机验收已完成）关闭。 |
| #347 | 已由 PR #139 修复：审阅基准改按分支取回控制器自有 ref（fetchHead），不再因 BASELINE_MISSING 空转。 |
| #359 | 已由 PR #743 修复：审阅链巡检自愈两类死锁——head 前进自动重派审阅、审过未合并自动重派合并。 |
| #457 | 引导式运行环境配置已交付：PR #460/#468 合并，收官记录 docs/2026-12-02-guided-runtime-closeout.md。 |
| #458 | 本机验收已完成：PR #460/#468 合并，closeout 证据见 docs/2026-12-02-guided-runtime-closeout.md（控制台更新重启、projects API 核对）。 |
| #474 | Epic 完成：全部 14 节点交付（PR #491-#525 系列）、整链整合审阅通过并发布 v1.5.0（#525）。 |
| #476 | closeout-scanner 已由 PR #493 交付：会话收口扫描器（无模型巡检+去重+直达唤醒）。 |
| #477 | johari-inject 已由 PR #492 交付：人类交互会话启动注入乔哈里、worker 排除。 |
| #478 | ci-native-compile 已由 PR #494 交付：CI 增加 native java 编译门禁。 |
| #479 | test-baseline 已由 PR #500 交付：doctor 单测隔离机器探测、断言改规范路径。 |
| #480 | merge-cleanup 已由 PR #497 交付：review-claim merge 删分支失败重试+登记+汇报，含回归测试。 |
| #481 | parity-ring 已由 PR #498 交付（聚合 DAG 环默认选中修复+双端三态 parity 锁口），其后 #510 总览顺序对齐、#525 v1.5.0 发布。 |
| #482 | parity-composer 已由 PR #522 交付；其后附件/乐观上屏相关修复在 #656 等继续收敛。 |
| #483 | parity-status 已由 PR #523 交付：App 会话详情补运行状态显示。 |
| #484 | parity-overview 已由 PR #510 交付：总览四段顺序对齐网页+接下来待复查。 |
| #486 | 真机验收已完成（主人确认：V1.9.9 以前真机验收全部做完；验收中新缺陷已另行登记）。 |
| #487 | 整链整合审阅已执行：n13 审阅报告 PR #524 合并，残留 D-01/D-09 随后清零并发布 v1.5.0（#525）。 |
| #488 | deploy-release 已完成：PR #525 记录 v1.5.0 版本号、控制台重启与新 APK 部署执行。 |
| #489 | admin-max-sessions 已由 PR #499 交付：最大会话数双端可配置。 |
| #507 | 已修复：App 现带自动重试与错误文案区分（mobile app.mjs 连接异常自动重试 + shouldAutoRetry），#757 再补会话列表断网韧性。 |
| #536 | notify-direct 已实现：mobile/app/www/pages/notify.mjs 带 design:notify-locate-highlight 滚动高亮与 design:notify-handled-hint 已处理提示。 |
| #546 | 真机验收已完成（主人确认：V1.9.9 以前真机验收全部做完；原生扫码与相册选择已交付，验收中新缺陷已另行登记）。 |
| #618 | 已修复：槽位创建即软链共享依赖（dag-slots sharedDepsLinked/linkSharedDeps），派发提示明确依赖就绪，含 dag-shared-deps 回归测试。 |
| #626 | Epic 主体完成：六实现节点经 #669/#653 交付回写关闭，#629 验收按主人口径完成。 |
| #633 | 七项审计逐项核验修完：打包 mobile（#663）、初始化顺序、Access 先行、doctor 身份核验、六平台 bootstrap、便携契约入包+16KiB 分页读取、APK 双 tag 指引。 |
| #629 | 实现 PR #669 已合并（efdcaf0）；剩余真机 App 同卡/推送跳转验收已按主人口径完成（V1.9.9 前真机验收已做完）。 |

## 二、保留 27 个（分类与下一步）

### 新计划/新缺陷（12-09 登记，待排期）

- #766 DAG 节点状态文案「等待人工决策：outcome:rework」语义误导，且非 gated 态残留显示、审阅打回 gate 后 gatedRole 误记为 review
- #769 DAG 创建失败 10 分钟后被静默清除：原因不落日志、重启丢在途任务，主人无从得知是否创建成功
- #770 Epic：设计会话自动 Hub 跨平台优化编排链（多机环境自适应）与研发流水线提速降本
- #771 opt-hub-chain：设计会话自动触发的 Hub 跨平台优化编排链与多机环境弹性适配
- #772 test-runner-sha-cache：单测入口位置参数秒级单跑修复与同版本干净提交测试缓存
- #773 precheck-and-cross-platform-approach：跨项目零模型提交前自检脚本与连败满 3 次跨平台换打法策略
- #774 async-verify-rework-tail-playbook：有界异步 verify、轮询待补跑标记、重派失败日志注入与跨平台技能入库
- #775 integration-review：全链路独立整合审阅、多机环境矩阵核验与验收报告落盘
- #776 integration-review：集中推送服务整链整合审阅（全量回归 + PRD 成功标准核对）
- #778 审阅链回传缺口：CHANGES 结论说 findings 在 PR 评论，但评论里没有

### 推送服务 Epic（计划就绪，未开工）

- #634 push-service-core：推送服务核心
- #635 push-service-delivery：推送服务投递
- #636 console-push-client：控制台侧改造
- #637 app-push-registration：App 注册与点击路由
- #638 app-push-status-ui：设置页推送状态行
- #639 app-push-bind-ui：绑定控制台页
- #640 app-push-manage-ui：已绑定控制台管理页
- #641 push-e2e-acceptance：阶段 A 联通验收清单
- #642 Epic：发行方集中推送服务（2026-12-04-central-push-service）

### 发布防线/产物（等授权）

- #749 打包含决策卡自定义回答的新 Android APK

### 旧缺陷仍在（核实未修或仅部分修）

- #88 chain-usage 台账跟进项（PR #83 遗留 P3）
- #446 App 系统推送：链后跟进（分发器接线 start.mjs、chain-done 点击路由缺 nodeId 等）
- #447 chain-closeout 收口 mtexec 链时未暂停 cron 规则（词干匹配缺口），控制器缺文件自建新链致全链重跑
- #448 DAG 跨项目两大缺口：派发规则不覆盖新项目 + verify 仅支持 npm test
- #465 通知器静默死亡：CardNotifier 停止派发 2.5+ 小时无任何日志信号（真机验收实证）
- #520 通知链路可观测性：每次推送落盘（kind/key/badge/当时待办与未决权限快照），让「收到通知但无对应事项」可追溯

### 说明
- 推送服务 9 项：计划与设计基线已就绪（Epic #642），等排期开工；#641 阶段 A 含真机步骤需单独授权。
- #749：打包含决策卡自定义回答的 APK，与待授权的 APK 打包一并处理。
- #446：三小项中「分发器接线」（notifier withPush + server.pushDispatcher）与「chain-done 通知含 runId 点击」已修；**仍真**：chain-done 事件在代码里没有生产者（只有提示词要求会话投递）。
- #447：**仍真**：chain-closeout 仍按规则名前缀匹配链文件词干（serial-progress chainRuleNames），「执行波串行推进」型规则名匹配不到 mtexec-serial。
- #448：缺口 1（派发规则覆盖校验 assertDagConsumers）已修；**仍真**：缺口 2——DAG verify 固定跑 `npm test`（dag-runtime defaultRunTests），非 npm 项目无法配置验证命令。
- #465：**仍真**：notifier 全程无日志输出、无看门狗；fetch 失败静默等下一轮，事后无法复盘（当日事故即此）。
- #520：**仍真**：未实现 notifications.jsonl 推送落盘（kind/key/badge/待办快照），「收到通知无对应事项」仍不可追溯。
- #88：**仍真（P3）**：chain-usage 仍按现役规则名映射项目（改名后历史落「未识别」），counted/seen 仍为线性数组；仅环形视图文案断言部分覆盖。

操作时间：2026-12-09；关闭均以 `gh issue close --reason completed` 并留依据评论。
