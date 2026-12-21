# PR #1265 修复台账返工核对

审阅来源：PR #1265 的第 1 轮 `VERDICT: CHANGES`，审阅提交 `0d5a3d2da744b23ff7e3966375b3bda2c1990492`，比较基线 `302b761734175e22f18c02bb09246a2d2733a35f`。唯一 P2 为触碰 41 条 active 台账却未声明逐条豁免；原检查已复现退出 3。本轮只补核对材料及 PR 描述，不修改实现、既有测试或台账状态，不以 supersedes 消除守护。

## 核对范围

已核对完整五文件 diff、命中条目的 summary/regressionTest 和相关调用路径。`app.mjs` 仅改会话工作区空输入框的保留条件及 `restoreFocus`；提交后的 skipKey 仍可更新，桌面替换输入框仍恢复焦点。`admin-platform-models.mjs` 仅改 rerender 的签名去重、焦点/选区/滚动恢复及读取失败时重置签名；签名包含控件当前值和 checked。`dom-stable.mjs` 仅在 click 和 lostpointercapture 后清除 pressTarget；pointerdown/up/cancel、窗口失焦、焦点及输入法守护仍在。两个浏览器文件仅新增断言。

下面每行同时用于 PR 描述。所列原回归入口是复核索引，不表示本轮分别执行过全部入口；本轮实际命令与结果见末节。豁免仍须独立 reviewer 核实，不代表自动批准。

## 逐条豁免依据

ledger-waiver: fix-web-overview-dag-progress 总览仍由 renderDagOverview 与 progress-view/dag-model 计算进度和指针；本次焦点保留限于会话工作区，不改 DAG 数据合并或弧末端算法，原守护 test/overview-dag-progress.test.mjs 保留。
ledger-waiver: fix-overview-dag-dedup-440 总览仍只使用完整 DAG 卡片路径，未恢复 serial-progress 的重复 DAG 行；会话输入框 pin 不作用于 DAG 去重，test/browser-dag.spec.mjs 及 App 归档实现均未改。
ledger-waiver: fix-model-catalog-accuracy-470 后台仍通过 modelChoiceOptions/formatModel 展示实际型号及倍率，具体已保存型号与只读平台工作分配未改；rerender 签名含控件值，新增 test/browser-admin.spec.mjs 断言后原目录/选择校验仍执行，test/model-catalog.test.mjs 保留。
ledger-waiver: fix-tier-workbuddy-473 三档表格、窄屏布局及工作分配资格函数不变，重绘只恢复视口和控件状态；test/browser-admin.spec.mjs 实跑包含窄屏三档、长标签和 WorkBuddy 开发选择，原 test/console-worker-identity.test.mjs 未改。
ledger-waiver: fix-workbuddy-runtime-validation-490 后台仍按 runtimeValidationSummary 展示精确模型连接证据，试运行请求及证据失效逻辑未改；签名包含输出文案与控件值，状态变化仍重绘，test/workbuddy-runtime-validation.test.mjs 和服务端实现保留。
ledger-waiver: decision-platform-probing-mechanism-20261202 平台状态仍来自服务端实证探查，unknown/broken 的展示和选择限制保留；签名不替换探查结论、不采集登录信息，未修改实际平台配置，核对 platformPanel 与 test/browser-admin.spec.mjs。
ledger-waiver: fix-resume-platform-no-fallback-586 continue 操作仍提交 state.resumePlatformChoice 所选 platform，失败仍提示且不换平台；新增 pin 仅限 session-message textarea，不处理存档平台下拉，test/session-archive.test.mjs 保留。
ledger-waiver: fix-decision-card-587 pick-decision 仍调用原保存路径、校验合法选择并在服务端确认后更新；焦点代码不生成决定或绕过未决门禁，test/decision-card.test.mjs 保留，双屏浏览器原决策选项保留断言继续执行。
ledger-waiver: fix-design-confirm-card-589 设计批准仍走原设计确认操作与摘要校验，新增粗指针焦点条件不提交确认、不更改主体或摘要；test/design-confirm.test.mjs 及服务端确认实现均未改。
ledger-waiver: fix-session-type-first-turn-620 新建默认 normal、显式 kind 与 session-upgrade 成功后关闭旧会话的路径未改；focusedComposer 仅保留已存在的输入节点，不新建/升级会话，test/session-upgrade.test.mjs 保留。
ledger-waiver: fix-dispatch-prompt-preselect-660 调度口令识别仍由 dispatch-prompt 模块处理并尊重手动改选，新建弹窗不属于 focusedComposer 的 session-workspace-body 范围；test/dispatch-prompt.test.mjs 及原浏览器预选断言保留。
ledger-waiver: fix-antigravity-acp-657 后台仍采用已探测的模型/权限元数据及 full-access 能力限制；rerender 不改适配器、平台资格和启动模式，test/browser-admin.spec.mjs 原 Antigravity 校验继续执行，test/platform-models.test.mjs 保留。
ledger-waiver: fix-platform-save-detour-667 save 仍调用原 API 并显示 result.detours.closed/kept，签名去重不跳过保存请求或修改草稿；服务端同锁对账未改，test/platform-models.test.mjs 保留。
ledger-waiver: fix-full-access-cards-676 allow_always 的显示与提交路径及服务端权限矩阵未改，指针释放仅清交互标记，不选择许可选项或记忆权限；test/session-full-access.test.mjs 保留。
ledger-waiver: feat-newsession-attachments-690 新建弹窗附件缓存、校验、冲突迁移及失败保留未改；工作区 textarea 的保留不替换常驻文件控件，test/web-newsession-attach-browser.test.mjs 保留，本轮 composer/attach 定向检查覆盖共享附件契约。
ledger-waiver: feat-platform-oneclick-691 oneClick 的 run 代次、取消后丢弃结果、建议应用/撤回路径未改；签名包含探测状态文案及表单值，探测结果变化仍重绘，test/platform-oneclick.test.mjs 保留。
ledger-waiver: fix-antigravity-steering-694 消息发送、运行中立即引导和回退队列的请求构造未改，保留 skipKey 使发送后的消息/状态正常更新；test/scheduling-session.test.mjs 保留，本轮 composer 契约检查确认默认发送不携带 interrupt。
ledger-waiver: fix-antigravity-steer-694 队列 id、立即引导和失败恢复逻辑未改，同节点 restoreFocus 不再重复聚焦但不重建队列；test/scheduling-session.test.mjs 保留，本轮桌面 Enter 后连续输入浏览器断言执行成功。
ledger-waiver: fix-decision-card-pick-695 pointerdown 仍钉住卡片，click 捕获阶段仅清残留 pressTarget、事件仍沿原路径提交选项；lostpointercapture 不清焦点/组词守护，test/decision-pick-press.browser.test.mjs 保留，双屏原选项及外屏刷新断言继续执行。
ledger-waiver: decision-quota-failover-trio-20261206 后台 roles/routingPanel 仍是原工作分配与绕行展示路径，rerender 不修改频限识别或设备会话平台选择；test/quota-failover.test.mjs 及服务端配置写入逻辑保留。
ledger-waiver: fix-decision-card-other-idea-748 其他想法的输入、非空校验和同卡提交路径未改，粗指针保留条件只匹配 session-message textarea；test/decision-card.test.mjs 与原输入卡渲染保留。
ledger-waiver: fix-delegate-cancel-resurface-755 退回调度仍走原 delegate 请求和失败展示，新增焦点处理不改取消重派或待代理决策汇总；test/card-delegate.test.mjs 与 work sections 数据路径保留。
ledger-waiver: fix-hub-update-check-759 检查更新及创建接手会话的事件分支未改，焦点/滚动恢复不执行升级或重启；test/hub-update-check.test.mjs 与 public/update-check.mjs 保留。
ledger-waiver: fix-session-summary-artifact-download-760 会话固定标题、产物下载入口及安全校验均未改；空输入框钉住时暂停卡片更新沿用既有交互守护，失焦后可刷新，test/session-title.test.mjs 和原产物渲染路径保留。
ledger-waiver: fix-session-artifact-scope-802 本会话产物归属仍由服务端快照差异决定，网页预览/下载操作未改；focusedComposer 不扩展产物扫描或下载范围，test/scheduling-session.test.mjs 与 artifact-panel/download-api 守护保留。
ledger-waiver: fix-notification-click-routing-cold-tab-867 通知处理仍切换会话类型并定位目标，焦点代码不改通知载荷或冷开路由；test/notifier.test.mjs、test/browser-notify-routing.spec.mjs 及 notify-banner 保留。
ledger-waiver: fix-macos-device-unlock-routing-873 本次仅网页会话焦点和后台重绘，未修改系统解锁、绑定存储或按 run/node 定位逻辑；app 的通知路由分支保持原样，test/desktop-device-routing.test.mjs 保留，未宣称 Mac 真机验收。
ledger-waiver: fix-macos-bound-console-plugins-dag-898 绑定主机名称、插件沙箱鉴权和旧网关 DAG 降级模块均未改；会话输入节点保留不改主机/插件范围，test/desktop-device-routing.test.mjs 与原双屏插件/DAG 浏览器断言保留。
ledger-waiver: fix-mac-decision-feedback-900 submitDecision 的同卡提交锁、真实回执后局部显示和旧快照保护均未改；清 pressTarget 不移除该锁或覆盖选择，test/decision-pick-press.browser.test.mjs 保留。
ledger-waiver: fix-final-report-integration-rework-914 终态报告采集、自愈/整合返工历史及归档产物请求路径未改；工作区输入框 pin 不改变归档权限或报告数据，test/dag-final-report.test.mjs 和 archived session 渲染保留。
ledger-waiver: fix-source-audit-async-start-932 source-audits 创建仍等待登记响应后刷新，未改异步初始化、结果不确定提示或错误传播；test/opt-chain-async-start.test.mjs 与体检提交处理器保留。
ledger-waiver: fix-console-refresh-fallback-1002 刷新按钮仍有进行中/完成反馈及失败整页兜底，click 清残留指针状态反而解除列表冻结；本轮 test/console-refresh.test.mjs 实跑覆盖刷新、超时与不循环重载，双屏手动刷新断言执行成功。
ledger-waiver: decision-design-gate-jump-and-dispatch-button-20261214 designHandoff 入口和确认后派发按钮的处理器未改；焦点保留不更改设计门禁或自动派发，test/source-audit-design-gate.test.mjs 与 test/design-dispatch.test.mjs 保留。
ledger-waiver: fix-mac-refresh-connection-status-1030 同轮会话读取成功与失败的连接提示分支未改；本轮 test/console-refresh.test.mjs 实跑包含 Mac 数据失败保留旧页面、设备视图刷新和连接状态场景。
ledger-waiver: fix-design-gate-jump-1009 source-audit-design-session 仍使用脱敏 designHandoff、原项目及设计 kind，防重复与失败提示未改；新增 pin 不匹配体检按钮，test/source-audit-design-gate.test.mjs 保留。
ledger-waiver: fix-design-dispatch-button-1010 派发按钮仍受 confirmed 计划与放行条件约束，按计划编号/摘要幂等的服务端路径未改；输入焦点恢复不会触发点击或派发，test/design-dispatch.test.mjs 保留。
ledger-waiver: fix-project-filter-aliases-1119 顶栏项目归一、aliases 去重和历史筛选算法未改；focusedComposer 仅匹配工作区消息 textarea，不钉住项目下拉，test/approved-projects.test.mjs 与原项目筛选浏览器回归保留。
ledger-waiver: fix-project-local-scan-wiring-1140 管理项目候选扫描、多选导入及失败提示的操作分支未改；后台重绘修改只在平台与模型 root 内，不涉及管理项目面板，test/approved-projects.test.mjs 和规则接线实现保留。
ledger-waiver: fix-inline-prompt-card-gate-1161 页内输入仍受焦点/组词守护保护；click/lostpointercapture 只清 pressTarget，不清输入状态；focusedComposer 不匹配维护卡输入，卡片质量门与专用退回通道未改，test/inline-prompt-web.test.mjs 保留。
ledger-waiver: fix-hundred-x-challenge-leap-audit-1169 体检量级跃迁勾选子集、双轨验真与派发补投处理器未改；焦点恢复不修改 checkbox 数据或构造新决策，test/opt-chain-100x-dual-track.test.mjs 及 challenge-audit 浏览器入口保留。
ledger-waiver: decision-harmony-push-setup-20261221 本 PR 只处理网页交互，不触碰鸿蒙推送配置、账号、密钥或权益申请；app 中注册/通知处理路径未改，自动化仅使用假 Hub，不把双屏浏览器结果当作真实通知或真机验收。

## 本轮验证

- RED：原 PR 正文与全部五个改动文件交给 `node scripts/ledger-review.mjs --root . --files-from .tmp/rework-1265/files.txt --body-file .tmp/rework-1265/pr-body-before.md`，退出 3，41 条未豁免，台账格式无错误。
- GREEN：同一检查使用补齐后的 `--body-file .tmp/rework-1265/pr-body-after.md` 及包含本报告的完整文件清单，退出 0，41 条均有豁免，invalidWaivers、unusedWaivers、ledgerProblems 均为空；结论为 waived，仍需独立 reviewer 确认理由。
- `npm test -- test/browser-atomic-lint.test.mjs test/console-refresh.test.mjs test/console-poll-performance.test.mjs test/web-composer-parity.test.mjs test/web-attach-refresh.test.mjs test/harmony-shell-contract.test.mjs test/ledger-review.test.mjs`：51 通过、10 跳过、0 失败。跳过因默认 Playwright Chromium 缺失，不计为通过。
- `node test/browser-admin.spec.mjs` 与 `node test/browser-harmony-pura.spec.mjs`：分别退出 0，使用已安装 Chrome、临时 profile 和假 Hub。包含本 PR 的空输入焦点、失焦轮询、桌面连续输入、外屏列表、后台焦点/选区/滚动及无变化不重绘断言。
- `npm test -- test/decision-pick-press.browser.test.mjs test/inline-prompt-web.test.mjs test/overview-dag-progress.test.mjs test/source-audit-design-gate.test.mjs test/design-dispatch.test.mjs`：23 通过、0 跳过、0 失败，包含决策卡指针跨轮询与回执、页内输入、DAG 指针、设计门禁及派发的现有守护。
- 上述命令均使用 worktree 内 TMPDIR；浏览器启动前移除继承的 AGENT_AUTOLOOP_* 与 CODEX_HOME，未读写真实规则或调用真实模型。
- 返工开始时重新读取原提交的 GitHub checks，test、Native Java、CodeQL/analyze 均成功；这是远端 CI 证据，本轮未独立重跑完整 `npm test` / `npm run test:browser`。作者此前本地全量失败/未跑完的记录保留，不改写成通过。
- 未验收 Pura X Max 原生键盘和真实设备通知。本轮未部署、发布或派审阅。

本地协作工具首轮软截止，未留下文件修改；由主 Agent 接手逐条核对、落盘及最终验证。
