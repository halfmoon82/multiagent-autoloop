# PR #760 台账核对

核对基准：`a3a0713` → `9ebadfb`。本次改动集中在固定首轮标题、会话通知文本和产物下载；逐项记录与现有约束的关系，供独立复审。

ledger-waiver: decision-project-create-with-remote 仅在产物对话框加下载按钮；新建项目的远端创建和默认私有逻辑未动，test/agents-md-init.test.mjs 保留。
ledger-waiver: fix-overview-dag-progress-api 服务端仅扩展会话产物下载为 HEAD；serial-progress 聚合与脱敏代码未动，test/overview-progress.test.mjs 保留。
ledger-waiver: fix-web-overview-dag-progress 网页 app.mjs 只改产物点击分支；DAG 总览的渲染和指针逻辑未动，test/overview-dag-progress.test.mjs 保留。
ledger-waiver: fix-overview-dag-dedup-440 只改会话产物处理和下载路由；DAG 去重、节点摘要及归档逻辑未动，test/browser-dag.spec.mjs 保留。
ledger-waiver: fix-today-cost-caliber-441 views.mjs 的 countsChips 和项目今日用量取值未改；test/mobile-dag-ring-parity.test.mjs 守护今日口径。
ledger-waiver: fix-actual-model-442 下载路由新增 HEAD 处理，未改 run-model 采集和模型投影；test/run-model.test.mjs 保留。
ledger-waiver: fix-app-push-client-443 通知契约只在权限通知正文加入清洗后的会话标题；HMS 注册、令牌与点击路由未改，test/push-e2e-contract.test.mjs 保留。
ledger-waiver: decision-remove-keepalive-20261201 权限通知正文加摘要不新增保活通道，系统推送分发未改；test/notify-events.test.mjs 保留。
ledger-waiver: fix-acp-probe-lifecycle-468 server.mjs 仅更改产物下载方法；ACP 探测与进程清理未动，test/probe-acp.test.mjs 保留。
ledger-waiver: decision-merge-permission-notification-20261201 权限通知种类、角标和点击定位未改，仅正文加清洗后标题；test/notify-events.test.mjs 保留。
ledger-waiver: decision-workbuddy-writable-20261202 CSS 只调整产物列表行；平台分档布局、用途选择和权限裁定未改，test/browser-admin.spec.mjs 保留。
ledger-waiver: fix-tier-workbuddy-473 改动仅涉及产物 CSS 和下载路由；分档表格及 ACP 权限接线未改，test/console-worker-identity.test.mjs 保留。
ledger-waiver: fix-workbuddy-runtime-validation-490 app.mjs 和 CSS 的修改限于产物下载和列表样式；平台运行验证逻辑未改，test/workbuddy-runtime-validation.test.mjs 保留。
ledger-waiver: fix-dag-runs-latency-512 server.mjs 的 DAG 缓存和 Hub 翻页代码未改，HEAD 限定会话下载；test/dag-runs-cache.test.mjs 保留。
ledger-waiver: fix-nomoto-qr-scan-recovery browser.spec.mjs 只扩展产物夹具和下载断言；扫码绑定及错误回归仍保留。
ledger-waiver: fix-project-list-dedup-556 server.mjs 仅增加下载 HEAD；项目 realpath 去重与发现逻辑未动，test/projects.test.mjs 保留。
ledger-waiver: decision-nomoto-self-contained-bind-qr-20261203 新增 HEAD 只匹配会话下载路由，二维码载荷与绑定路由未改，test/mobile-qr-scan.browser.test.mjs 保留。
ledger-waiver: fix-nomoto-self-contained-bind-567 下载 HEAD 和产物列表样式不触及二维码编码、解析和绑定；test/mobile-qr-scan.browser.test.mjs 保留。
ledger-waiver: fix-brand-icons-topbar-555 index.html 仅为产物对话框加按钮，品牌顶栏和服务端站点名未改；test/brand-parity.test.mjs 保留。
ledger-waiver: fix-session-visibility-551 下载路由 HEAD 不改调度或 DAG 创建状态及事件；test/hub-scheduling-session.test.mjs 保留。
ledger-waiver: decision-dag-create-202-progress 会话下载 HEAD 与 DAG 创建路由分离，202 返回、后台创建和复用逻辑未改，test/dag-api.test.mjs 保留。
ledger-waiver: fix-update-check-agents-init-564 修改不涉及更新检查、项目初始化或首轮注入；test/update-check.test.mjs 和 test/agents-md-init.test.mjs 保留。
ledger-waiver: fix-session-title-continuation-570 网页优先服务端固定标题，旧记录回退 originalPromptText；test/session-title.test.mjs 仍覆盖多层续跑包装和原提示搜索。
ledger-waiver: fix-resume-platform-no-fallback-586 会话标题与产物下载改动未改 continue 路由及平台选择；test/session-archive.test.mjs 保留。
ledger-waiver: fix-app-session-limit-tunnel-581 server.mjs 下载 HEAD 不改移动会话上限网关或总览布局；test/mobile-write-api.test.mjs 保留。
ledger-waiver: fix-decision-card-587 会话详情只改标题与产物区；决策卡点选、口头回写及未决门禁未改，test/decision-card.test.mjs 保留。
ledger-waiver: fix-design-confirm-card-589 下载按钮不改设计确认路由、摘要校验或人工确认；test/design-confirm.test.mjs 保留。
ledger-waiver: fix-session-type-first-turn-620 仅更换会话标题显示和下载交互；类型缺省、升级选择及原会话关闭逻辑未改，test/session-upgrade.test.mjs 保留。
ledger-waiver: fix-web-voice-input-647 产物按钮与标题不改麦克风、转写路由或鉴权；test/web-speech.test.mjs 保留。
ledger-waiver: fix-session-closeout-ask-close-655 会话卡片新增标题不改变收口询问生成或选择；test/session-closeout-ask-close.test.mjs 保留。
ledger-waiver: fix-official-cost-estimate-659 views 和 server 仅改会话标题与下载 HEAD；官价探针、实报分账及费用展示未改，test/official-cost.test.mjs 保留。
ledger-waiver: fix-dispatch-prompt-preselect-660 产物交互及浏览器夹具变更不改调度口令识别或手选优先；test/dispatch-prompt.test.mjs 保留。
ledger-waiver: fix-antigravity-task-tier-dispatch-668 下载路由 HEAD 不触及平台分档生成和 ACP 启动；test/platform-models.test.mjs 保留。
ledger-waiver: fix-full-access-cards-676 网页变更不触及权限裁定与始终允许选项；test/session-full-access.test.mjs 保留。
ledger-waiver: feat-newsession-attachments-690 会话产物下载改动不改变新建弹窗附件状态、大小校验或提交；test/web-newsession-attach-browser.test.mjs 保留。
ledger-waiver: feat-platform-oneclick-691 CSS 新增产物行样式且 server 只改下载路由；一键探测与草稿配置未改，test/platform-oneclick.test.mjs 保留。
ledger-waiver: fix-antigravity-steering-694 app 与 views 的改动仅限标题、产物；引导方法、回退队列和提示未改，test/scheduling-session.test.mjs 保留。
ledger-waiver: fix-antigravity-steer-694 会话产物和标题不更改 session/prompt 引导、队列 ID 及 steered 状态；test/scheduling-session.test.mjs 保留。
ledger-waiver: fix-decision-card-pick-695 网页产物点击分支不改按住期间卡片钉住或释放逻辑；test/decision-pick-press.browser.test.mjs 保留。
ledger-waiver: fix-service-restart-703 会话下载 HEAD 路由独立于重启维护锁、两源空闲门和独立执行器；test/service-restart.test.mjs 保留。
ledger-waiver: fix-card-delegate-project-fallback-706 server.mjs 只改会话下载；退回调度的项目解析和事件路径未改，test/card-delegate.test.mjs 保留。
ledger-waiver: decision-hub-restart-with-worker-20261207 index.html 只改产物预览弹窗，Hub 重启确认文案及同进程 worker 行为未改，test/browser-restart.spec.mjs 保留。
ledger-waiver: fix-hub-worker-restart-710 index.html 只改产物预览弹窗，Hub 重启按钮、状态框和空闲门逻辑未改；test/browser-restart.spec.mjs 保留。
ledger-waiver: fix-decided-card-closeout-717 会话标题及产物行不改 renderCards 的选项和结案按钮；test/decided-card-closeout.test.mjs 保留。
ledger-waiver: fix-app-parity-attach-restart-720 服务端下载 HEAD 不改移动附件和设备鉴权重启路由；test/mobile-write-api.test.mjs 保留。
ledger-waiver: decision-local-push-minimal-20261207 权限通知正文增加固定摘要；推送分发器的 30 字预算、来源和点击路由未改，test/push-dispatch.test.mjs 保留。
ledger-waiver: fix-local-push-routing-722 通知描述只改权限正文，推送来源与点击路由、正文分配实现不变；test/push-e2e-contract.test.mjs 保留。
ledger-waiver: fix-notification-summary-727 新增测试验证网页、App 和通知使用服务端固定摘要；首轮提取、归档继承及推送 30 字分配未改，test/scheduling-session.test.mjs 与 test/push-dispatch.test.mjs 保留。
ledger-waiver: fix-decision-card-other-idea-748 标题和产物点击不改变决策卡其他想法的提交、服务端记录与解除待决；test/decision-card.test.mjs 保留。
ledger-waiver: fix-delegate-cancel-resurface-755 下载和标题不触及退回调度重派、失败状态及显示；test/card-delegate.test.mjs 保留。
