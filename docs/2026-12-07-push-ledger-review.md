# 推送改造与台账核查

本机华为通知增加控制台、项目、任务与回复开头的 30 字格式；点击时保留来源和目标，切换控制台后定位会话、待办或 DAG。

验证：`env -u CODEX_HOME npm test` 3280 通过、86 跳过；随后的推送和定位定向回归 57 通过。浏览器总览、移动壳、DAG、归档、管理、更新和重启回归通过；设计验证阶段 `npm ci` 长时间无响应而中止。独立审阅报告精确 head 的 CI 原生 Java 编译及单元测试成功，浏览器 CI 当时仍在运行。

草稿原因：运行中的本机控制台尚未找到完整华为凭据，真机推送与跨控制台点击尚未验证；此 PR 不代表服务已切换或手机已更新。

## 逐条台账核查

以下依据本 PR 对 `sessions.mjs` 的改动仅涉及通知目标加载/定位、对 `notify.mjs` 仅增加推送定位入口、对 DAG 仅增加按 runId 定位，以及各自列出的回归。历史上本就未实现的事项明确标出，不将未验证的真机行为写为通过。

ledger-waiver: fix9-decision-remove-authorize-button 会话页仅改通知打开路径，未添加执行范围按钮；设计会话按钮逻辑与 test/mobile-session-actions.test.mjs 保留。
ledger-waiver: fix9-remove-design-authorize-button 未恢复 design-authorize 入口，仍只使用现有设计会话操作；test/mobile-session-actions.test.mjs 保留守护。
ledger-waiver: fix-app-session-refresh-fix 仍使用原 reader、超时和详情刷新闸；通知打开时额外 quiet load，test/mobile-session-resume-refresh.test.mjs 保留。
ledger-waiver: fix-app-project-create 未改新建项目入口、校验或提交；test/mobile-app-project-create.test.mjs 保留。
ledger-waiver: fix-app-session-search 未改搜索及归档过滤逻辑，通知打开按原始 snapshot ID 查找；test/mobile-app-session-search.test.mjs 保留。
ledger-waiver: fix-app-steer-interrupt 未改打断发送与空输入逻辑；test/mobile-steer-interrupt.test.mjs 保留。
ledger-waiver: decision-app-system-push 沿用华为直连、多控制台 token、事件源与偏好过滤，本次只改格式及目标定位；test/push-e2e-contract.test.mjs 覆盖设备与偏好矩阵。
ledger-waiver: fix-overview-dag-dedup-440 不改变在途和归档分类，仅允许按 runId 选中已有条目，归档仍在折叠区；test/browser-dag.spec.mjs 保留。
ledger-waiver: fix-console-push-core-439 保留 OAuth 缓存、设备偏好、去重和失败隔离，只修改消息展示内容与路由字段；test/push-dispatch.test.mjs 和 test/push-e2e-contract.test.mjs 覆盖。
ledger-waiver: fix-app-push-client-443 保留 token 登记与更新、来源校验和切换流程，补传 permissionId 及前台原生通知来源；test/mobile-push-routing.test.mjs 覆盖切换和丢失暂存。
ledger-waiver: fix-settings-notify-ui-444 保留通知总开关、控制台偏好和离线补报，notify 页仅新增定位监听；test/mobile-notify-prefs.test.mjs 保留。
ledger-waiver: fix-push-e2e-acceptance-445 保留多设备、偏好、清洗和来源贯通矩阵，扩展权限 ID 路由断言；test/push-e2e-contract.test.mjs 覆盖，真机清单仍未执行。
ledger-waiver: decision-remove-keepalive-20261201 未新增前台服务、常驻通知或后台保活轮询；保留现有华为分发路径，test/notify-events.test.mjs 守护渠道声明。
ledger-waiver: decision-merge-permission-notification-20261201 基线仍存在独立 permission-request 事件，未完成本条要求的类别合并；本 PR 不增加新类别，保留会话内决策卡并补精确定位，该既有差异仍需后续处理。
ledger-waiver: fix-push-category-config-level-467 android.category=WORK 和 notification 不含 category 的结构未改；test/push-dispatch.test.mjs 的分类断言保留。
ledger-waiver: fix-push-intent-route-469 冷启动仍使用 S.data 和 CLEAR_TOP，载荷仍只带 consoleOrigin 与 route；新增 permissionId，test/push-dispatch.test.mjs 保留包名及 4096B 护栏。
ledger-waiver: fix-composer-empty-enter-472 未改输入框 keydown、空文本守卫或发送路径；test/mobile-composer-ux.test.mjs 保留。
ledger-waiver: fix-app-icon-branding-518 原生通知仍使用 R.drawable.ic_stat_autoloop，资源与打包步骤未改；test/ci-native-res-merge.test.mjs 和 CI 原生编译守护。
ledger-waiver: fix-badge-lifecycle-519 保留启动、回前台及答卡后的角标刷新，通知定位未改角标计数；test/mobile-notify.test.mjs 保留。
ledger-waiver: fix-queue-edit-focus-526 未改队列面板重建的聚焦守卫；test/mobile-design-queue.browser.test.mjs 保留，完整浏览器设计验证本机未完成。
ledger-waiver: fix-app-session-list-pull-565 保留 showView 与页面栈对齐，失效会话仍回列表；test/mobile-session-list-refresh.test.mjs 保留。
ledger-waiver: fix-mobile-notify-locate-560 新增推送事件复用原 locateTodo 和高亮逻辑，已处理卡仍提示；test/mobile-notify-locate.test.mjs 增加跨控制台目标定位。
ledger-waiver: fix-session-title-continuation-570 未改原任务标题还原或搜索匹配，推送使用现有 session.title；test/session-title.test.mjs 保留。
ledger-waiver: fix-app-detail-keyboard-fit-582 未改 fitDetail、viewport 监听或输入框布局；test/mobile-detail-fit-keyboard.test.mjs 保留。
ledger-waiver: fix-resume-platform-no-fallback-586 未改存档继续平台选择和失败行为；test/session-archive.test.mjs 保留。
ledger-waiver: fix-decision-card-587 未改会话内决策卡选择与回写，权限通知只定位现有权限卡而不替用户作答；test/decision-card.test.mjs 保留。
ledger-waiver: fix-design-confirm-card-589 未改设计稿确认生成、摘要检查或确认提交；test/design-confirm.test.mjs 保留。
ledger-waiver: fix-app-auto-refresh-623 保留定时器、当前 Tab 与在途闸，待办推送额外触发该 Tab 刷新，DAG 推送额外重载；test/mobile-auto-refresh.test.mjs 保留。
ledger-waiver: fix-session-type-first-turn-620 未改新建会话默认类型、升级决策或关闭逻辑；test/session-upgrade.test.mjs 和 test/session-classify.test.mjs 保留。
ledger-waiver: fix-notify-clear-on-read-643 保留推送 tag 和已读清理调用，原生数据分支只补路由字段；test/mobile-notify-clear.test.mjs 保留。
ledger-waiver: fix-session-closeout-ask-close-655 未改收口卡生成、关闭或保留处理；test/session-closeout-ask-close.test.mjs 保留。
ledger-waiver: fix-dispatch-prompt-preselect-660 未改新建页预选判断与用户手选优先；test/dispatch-prompt.test.mjs 保留。
ledger-waiver: fix-app-detail-scroll-steer-675 未改详情尺寸与消息区伸缩，通知仅滚动到目标权限卡；test/mobile-detail-steer-scroll.test.mjs 保留，真机未验证。
ledger-waiver: fix-full-access-cards-676 未改权限裁定或始终允许按钮与回写；新增 permissionId 仅用于定位，test/session-full-access.test.mjs 保留。
ledger-waiver: fix-antigravity-steering-694 未改 ACP 引导、队列回退和结果提示；test/scheduling-session.test.mjs 保留，真实 Antigravity 仍未实测。
ledger-waiver: fix-antigravity-steer-694 未改 steering 请求、原 ID 回退与前端防连点；test/scheduling-session.test.mjs 保留。
ledger-waiver: fix-decision-card-pick-695 未改决策按钮布局与按住时推迟重建逻辑；test/decision-pick-press.browser.test.mjs 保留，真机未验证。
