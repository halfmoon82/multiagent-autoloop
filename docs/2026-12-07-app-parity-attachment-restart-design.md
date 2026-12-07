# App 双端对齐设计稿：新建会话附件 + 管理后台服务重启（2026-12-07）

状态：**待主人确认**（确认后进入实现；两项均为网页端已有能力的 App 对齐，网页端为既定设计基线）

## 背景与问题

主人在 v1.9.6 APK 真机上发现两处双端不同步：

1. App「新建会话」没有添加附件入口；网页端新建会话表单已有「＋ 添加附件」（public/index.html:117）。
2. App「管理后台 → 运行环境」只有只读状态，没有网页端的「重启控制台 / 重启 Hub 中台」面板（public/index.html:98 + public/service-restart.mjs）。

## PRD 五话题

| 话题 | A. 新建会话附件 | B. 管理后台服务重启 |
| --- | --- | --- |
| 问题 | 手机上建会话无法带文件，只能先建会话再进会话补发附件，多一轮且首轮上下文缺材料 | 手机端无法重启控制台/Hub；服务异常时主人不在电脑前就没有恢复手段（救援 CLI 需要终端） |
| 目标 | App 新建会话表单与网页端能力一致：一次多选、随首轮提示词一起提交 | App 管理后台与网页端一致：两个按钮分别重启控制台/Hub，带确认与进度反馈 |
| 成功标准 | 真机：新建页选 1~N 个附件（单个 ≤5MB）→ 创建成功 → 会话首轮消息含全部附件；超 5MB 单文件只提示该文件、其余照常（与网页同口径）；网页端既有行为不变 | 真机：管理后台点「重启控制台」→ 确认弹窗 → 显示阶段进度 → 控制台重连后状态恢复；「重启 Hub 中台」同理；有进行中工作时按服务端门禁阻止并显示原因 |
| 非目标 | 不改网页端新建表单；不改附件大小/类型限制；不做附件拖拽 | 不新增重启目标（worker 单独重启等）；不改重启内核与空闲门禁；不做版本切换/升级 |
| 用户场景 | 主人在手机上让 Agent 分析截图/日志/文档，建会话时直接带上 | 主人在外发现控制台异常或要应用更新，从手机管理后台重启 |

## 设计

### A. 新建会话附件（App）

- **表单**：新建会话页提示词输入区下方加「＋ 添加附件」按钮（样式复用会话内 composer 的 `sessions-attach-btn`），已选附件以芯片列表展示在输入框内、工具行之上（复用 `sessions-attachments` / `sessions-attachment-chip`，图片显示缩略图，可单个移除）。
- **行为**：系统选择器一次多选、数量不设上限；单个 >5MB 只提示该文件、其余照常添加（design:composer-attach-multi 同口径）；提交时附件随 `createSession` 一并发出，成功后清空；创建失败保留附件可重试。
- **链路**：App `createSession({ ..., attachments })` → 移动端写路由 `session-create` 转发 `attachments`（与网页 `/api/scheduling-sessions` 同一 `sessions.start`，同一 `MAX_ATTACHMENT_REQUEST_BYTES` 请求上限与 5MB/30MB 校验口径，服务端已有，不新增校验逻辑）。
- **服务端改动**：仅 `src/mobile-write.mjs` 的 `sessionCreateRoute` 透传并校验 attachments（对齐 sessionMessageRoute 既有写法）；`/api/scheduling-sessions` 已支持，不动。

### B. 管理后台服务重启（App）

- **位置**：管理后台「运行环境」分区顶部加「服务重启」面板（与网页端面板同序：控制台在上、Hub 中台在下）。
- **交互**（逐项对齐网页 `service-restart.mjs`）：
  - 两行列表：「控制台——网页和本机会话将短暂断连；不会重启 Hub 或 worker」「Hub 中台——中台连接将短暂中断；与 Hub 同进程的 worker 会一起重启。有进行中的工作时会阻止操作」。
  - 点击弹确认对话框（标题/正文/确认按钮文案与网页一致）；确认后按钮置灰、显示阶段进度（正在交接给独立执行者 → 已受理 → 正在重启 → 正在验证新进程与健康状态）。
  - 重启控制台导致断连时走 App 既有重连链路，恢复后刷新状态；失败显示错误与终端救援提示（同网页 RESCUE 文案）。
  - `supported:false`（运行目录不支持安全重启）时面板显示不可用房态，不出按钮。
- **链路**：移动端网关新增两条设备授权路由（`x-device-token`，与 push-token 同一通道）：
  - `GET /api/mobile/service-restart`（可带 operationId/requestId 查询）→ 中继 `GET /api/admin/service-restart`；
  - `POST /api/mobile/service-restart` `{ target: 'console' | 'hub', requestId }` → 中继 `POST /api/admin/service-restart`。
  - 重启内核、互斥、空闲门禁全部复用 `src/service-restart.mjs` 现状，不新增服务端逻辑；审计记 `admin.service.restart`（含来源设备）。
- **安全口径**：与网页端同一能力，仅设备授权持有者可用；请求幂等（requestId），重复提交返回同一操作。

## 影响面与测试

- 改动文件：`mobile/app/www/pages/sessions.mjs`（新建表单）、`mobile/app/www/pages/admin.mjs`（重启面板）、`mobile/src/features/sessions/browser.mjs`（createSession 参数）、`src/mobile-write.mjs`（两条路由 + 透传）、对应 css。
- 测试：`test/mobile-write*.test.mjs` 补 session-create 附件透传与重启路由（含未授权拒绝、target 校验、幂等）；sessions/admin 页既有 fake-dom 测试补新建附件芯片渲染与重启面板交互；`npm test` 全量；APK 重打后真机验收（成功标准两条）。
- 风险：重启为对外可见操作，但能力口径与网页完全一致、且主人明确要求 App 补齐；移动端路由全部走既有设备授权与审计。

## 待主人确认

1. 以上两项的交互与范围是否按此实现？
2. B 项把「重启控制台/Hub」能力开放到手机端（设备授权通道）——确认无额外限制要求（如仅 Wi-Fi/仅某台设备，默认不加）。
