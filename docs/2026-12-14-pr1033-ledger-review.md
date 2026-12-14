# PR #1033：Mac 会话产物下载中断后续传

Mac 会话产物下载在中断后原先只能从头重试。设备网关现在提供版本标识及单段 Range 响应，Mac 代理透传分段头，仍存活的 Electron 下载任务可在授权有效时继续；已取消或失去授权不继续。下载流不再因固定两分钟总时限被切断。

## 第一轮返工核对

审阅提交为 `5f9bb9994ee7ec3438b01212e0d74e3188f891d6`。唯一 P2 为 PR 描述缺少触碰台账的逐条说明；本轮用 GitHub 正文和 PR 文件清单复现，台账检查退出码 3，26 条 active 条目均无豁免。以下按每条原约束核对，返工仅补文档和 PR 正文。

`src/mobile-write.mjs` 的行为差异仅在 `sessionDownload` 中增加请求头、分段状态及文件版本标识，并在原分派处传入 `req`。`desktop/src/main.mjs` 仅向下载管理器传入解锁、未退出且仍绑定的续传判定。`desktop/src/device-view.mjs` 的下载分支增加 Range 请求及白名单响应头透传；JSON 请求仍保留原超时、解析及错误分支。

## 台账约束逐条核对

ledger-waiver: fix3-artifact-preview-xfo 下载分段响应仍使用 securityHeaders；HTML 预览票据和沙箱分支不走 sessionDownload，未添加阻挡 iframe 的响应头。守护：test/mobile-write-api.test.mjs 的预览票据、Mac HTML 沙箱与预览标记用例。
ledger-waiver: fix4-decision-card-lifecycle sessionDownload 的 req 参数只在下载路由使用，卡片回答、结案和会话归属筛选不变。守护：test/mobile-card-lifecycle.test.mjs。
ledger-waiver: fix6-card-two-places-consistency 下载路由没有改变卡片回答服务、409 幂等处理及双处收起逻辑。守护：test/mobile-card-two-places.test.mjs 与 test/mobile-write-api.test.mjs 的跨端卡片提交用例。
ledger-waiver: fix12-artifact-list-restore 本次只改变已解析产物文件的传输方式，未改列表过滤或扩展名选择，二进制产物仍可列出并下载。守护：test/mobile-artifacts.test.mjs 与 test/mobile-write-api.test.mjs 的绑定设备下载用例。
ledger-waiver: fix-app-steer-interrupt session-message 分支没有改动，忙时打断、空文本纯停止与非 interrupt 空文本校验保持原约束。守护：test/mobile-steer-interrupt.test.mjs。
ledger-waiver: fix-acp-probe-lifecycle-468 新增文件读取仅用于产物下载，未修改 ACP 探测进程、stdin、进程树清理及异步调用。守护：test/probe-acp.test.mjs。
ledger-waiver: fix-project-list-dedup-556 下载仍由 resolveSessionDownload 校验已选产物，未修改项目发现、realpath 归一、别名或 worktree 筛选。守护：test/projects.test.mjs。
ledger-waiver: fix-session-visibility-551 未修改调度会话状态、事件投递和 DAG 创建预检；下载流持续时间与创建任务的后台化及幂等无共享状态。守护：test/hub-scheduling-session.test.mjs。
ledger-waiver: fix-update-check-agents-init-564 未修改版本查询、tag 前缀、外发请求或项目创建；设备代理仍按原白名单映射更新检查，JSON 超时保持。守护：test/update-check.test.mjs 与 desktop/test/desktop-tabs-binding.test.mjs。
ledger-waiver: fix-session-type-first-turn-620 session-create、classify、upgrade 和 continue 分派未修改；新增 req 仅传给 session-download，不改变普通会话缺省与升级成败处理。守护：test/session-upgrade.test.mjs 与 test/mobile-write-api.test.mjs 的缺省 kind、升级卡用例。
ledger-waiver: fix-card-delegate-project-fallback-706 card-delegate 分支及源 run cwd 项目解析保持原样，没有用下载路径替代事件项目来源。守护：test/card-delegate.test.mjs。
ledger-waiver: fix-app-parity-attach-restart-720 附件透传、设备鉴权及重启 GET/POST 与 force 处理均未修改；下载 Range 只作用于下载入口。守护：test/mobile-write-api.test.mjs 的附件、重启和 force 用例。
ledger-waiver: fix-session-artifact-scope-802 下载仍先调用 resolveSessionDownload 再打开已核验文件，未修改会话文件归属、列表来源及图片/PDF inline 白名单；HTML 仍走独立沙箱预览。守护：test/mobile-artifacts.test.mjs、test/artifact-download-api.test.mjs 与 test/mobile-write-api.test.mjs。
ledger-waiver: fix-session-closeout-toggle-796 未修改收口开关的设备认证、持久化和扫描入口；下载的长连接不参与开关读写。守护：test/session-closeout-setting.test.mjs 与 test/mobile-write-api.test.mjs 的收口开关用例。
ledger-waiver: fix-notification-click-routing-cold-tab-867 main.mjs 仅增加下载续传授权回调，没有修改通知 sessionType、冷开标签及加载完成后的定位。守护：desktop/test/desktop-tabs-binding.test.mjs 的通知冷开与 sessionType 用例。
ledger-waiver: fix-source-audit-notify-badge-and-dag-approve-868 main.mjs 的变更位于下载管理器初始化，不改变通知消费、角标计算或批准 DAG 的 202 幂等流程。守护：test/opt-chain-split.test.mjs 与 desktop/test/desktop-tabs-binding.test.mjs。
ledger-waiver: fix-macos-device-unlock-routing-873 代理仍先检查 canAccess、绑定和设备令牌，续传另要求 unlocked、未退出且仍绑定；未改系统验证或通知定位。守护：desktop/test/desktop-tabs-binding.test.mjs 与 desktop/test/desktop-downloads.test.mjs 的锁定、解绑及取消用例。
ledger-waiver: fix-desktop-electron-ready-870 下载管理器增加同步判定函数，不引入顶层 await，Electron ready 回调注册和初始化失败退出流程保持。守护：desktop/test/desktop-tabs-binding.test.mjs 的主模块先求值后 ready 用例。
ledger-waiver: decision-macos-web-interface-console-name-20261211 下载代理增加分段头，不改桌面网页入口、绑定存储和主机名称同步，仍使用当前绑定控制台的 origin 与 token。守护：desktop/test/desktop-tabs-binding.test.mjs 的旧绑定及双控制台隔离用例。
ledger-waiver: fix-macos-desktop-web-console-name-875 原桌面网页、隔离分区和 HTML 预览票据兑换分支保持；分段响应只在下载分支生效，预览沙箱不随下载响应头透传。守护：test/mobile-write-api.test.mjs 的 Mac HTML 预览与 desktop/test/desktop-tabs-binding.test.mjs。
ledger-waiver: decision-macos-bound-console-plugins-20261211 插件路由、绑定名称、面板凭证和插件管理权限保持原逻辑；Range 只转发到下载路由，未向插件面板放开权限。守护：test/session-plugins.test.mjs 与 desktop/test/desktop-tabs-binding.test.mjs。
ledger-waiver: fix-macos-bound-console-plugins-dag-898 保留绑定主机插件列表及面板沙箱，未改旧网关 DAG 详情 404 回退；JSON 响应路径继续采用原解析和超时。守护：test/session-plugins.test.mjs、desktop/test/desktop-tabs-binding.test.mjs；旧网关进度渲染本轮仅核对源码，真实 Mac 未验收。
ledger-waiver: decision-mac-download-panel-905-20261211 本 PR 在既有下载管理器中补续传、状态刷新和授权判定，继续沿用现有栏目、下载列表及 Finder 操作，不引入新的面板设计或改变原 DAG 排期。守护：desktop/test/desktop-downloads.test.mjs。
ledger-waiver: fix-final-report-integration-rework-914 终态报告生成、归档会话产物列表与已关闭会话读取均未修改；下载仍复用原 resolveSessionDownload 入口。守护：test/dag-final-report.test.mjs 与 test/mobile-artifacts.test.mjs。
ledger-waiver: fix-source-audit-async-start-932 体检 POST 仍使用 jsonTimeoutMs，非 JSON、无效 JSON、断流仍返回启动结果不确定，结构化拒绝仍原样保留；仅下载流去掉固定总超时。守护：test/opt-chain-async-start.test.mjs 与 desktop/test/desktop-tabs-binding.test.mjs 的体检代理用例。
ledger-waiver: fix-mac-update-relay-997 desktopDevicePath 与更新检查路由未修改，下载分支不匹配更新检查，控制台/Hub JSON 转发继续采用设备令牌与原超时。守护：test/update-check.test.mjs 与 desktop/test/desktop-tabs-binding.test.mjs 的 Mac 更新映射用例。

## 验证

- 原提交新增回归覆盖分段与版本变化回退、中断续传、锁定/解绑保护、代理头及取消信号；第一轮独立审阅定向 44 项、桌面入口 41 项均成功。
- 原提交的 GitHub CI：test、Native Java 编译检查、CodeQL 与 analyze 均成功；本轮通过 `gh pr checks 1033 --repo halfmoon82/multiagent-autoloop` 核对。
- 返工定向命令如下，22 个文件共 346 项；首次 341 通过、5 失败，均属于 card-delegate 夹具路径。首次把临时目录放在 worktree 内，触发现有 `/.worktrees/` 项目根收拢；将临时目录设为主项目内的审阅目录后，单独重跑该文件 39 项全部通过。其余 307 项首次全部通过，无跳过。未修改生产代码或测试断言。

```sh
npm test -- --test-concurrency=2 desktop/test/desktop-downloads.test.mjs desktop/test/desktop-tabs-binding.test.mjs desktop/test/dmg-build.test.mjs desktop/test/desktop-update-check.test.mjs test/mac-session-timer-refresh.test.mjs test/mobile-write-api.test.mjs test/mobile-card-lifecycle.test.mjs test/mobile-card-two-places.test.mjs test/mobile-artifacts.test.mjs test/mobile-steer-interrupt.test.mjs test/probe-acp.test.mjs test/projects.test.mjs test/hub-scheduling-session.test.mjs test/update-check.test.mjs test/session-upgrade.test.mjs test/card-delegate.test.mjs test/session-closeout-setting.test.mjs test/opt-chain-split.test.mjs test/session-plugins.test.mjs test/dag-final-report.test.mjs test/opt-chain-async-start.test.mjs test/artifact-download-api.test.mjs
npm test -- --test-concurrency=1 test/card-delegate.test.mjs
```

- 上述命令均设置 `TMPDIR` 到项目内一次性测试目录；重跑目录位于主项目 `.review-artifacts/` 下，避免被识别为被测项目的 worktree。
- 台账检查（相同 `reviewLedger` API，输入 GitHub PR 文件清单加本文、正文使用本文）：修复前 `blocked`（退出码 3）；修复后 `waived`（退出码 0），26/26 匹配，非法豁免、未使用豁免及台账问题均为 0。逐条理由仍需独立复审确认。
- 本轮仅补文档和 PR 描述，未重跑完整 `npm test` 或 `npm run test:browser`，不将上述定向结果当作全量测试结论。

## 已知边界

真实 Electron/Mac 网络中断续传未验证；应用退出后或原任务不可恢复时仍从头重试，桌面更新包下载仍不支持断点续传。需控制台与 Mac 客户端均更新才能使用新接口。返工不部署、打包、发布或派发审阅。
