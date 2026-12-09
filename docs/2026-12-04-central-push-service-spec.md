# 发行方集中推送服务 — Spec · 2026-12-04

- 状态：已确认——2026-12-04 主人确认 PRD 与设计稿。
- PRD：`docs/2026-12-04-central-push-service-prd.md`
- 计划：`docs/dag-plans/2026-12-04-central-push-service.json`（plan_id：`2026-12-04-central-push-service`）
- 设计基线：`docs/design/2026-12-04-central-push-baseline/`（designDigest `50aadcc2…`，主人 2026-12-04 确认）
- 取代：`docs/2026-11-29-app-system-push-spec.md` 中「控制台直连华为」的发送方式。其四类事件、偏好与点击路由口径继续沿用。

## 1. 架构口径

```
控制台（事件源、偏好过滤）──HTTPS──▶ 推送服务（push.westatement.cn，境内）──HTTPS──▶ 华为 Push Kit ──▶ 手机
                                          ▲
App ── 绑定令牌 / Token 注册 / 偏好 / 解绑 ─┘
```

- 推送服务是仓库内新增的独立包 `push-service/`，独立部署，不属于本机控制台进程。
- 控制台不再持有华为凭据；华为 OAuth 凭据只存推送服务的秘密管理。
- 控制台主流程不等待推送服务或华为 API。

## 2. 模块边界

| 模块 | 拥有 | 不拥有 |
| --- | --- | --- |
| `push-service/`（新） | 绑定令牌、安装与控制台身份、限流封禁、幂等、偏好、华为调用、重试、状态与指标、留存清理 | 事件生成、会话内容存储 |
| `src/push-dispatch.mjs`（改） | 订阅现有事件源，按偏好过滤，向推送服务提交事件，保管控制台发送身份 | 华为凭据、设备 Token 长期保管 |
| `mobile/src/features/push-registration`（改） | Token 获取、上报、刷新、注销，路由载荷解析 | DOM、服务端密钥 |
| `mobile/app/www/pages/`（改、新增） | 设置页推送状态行、绑定页、管理页 | 推送逻辑 |

## 3. 接口契约（草案，push-service-core 落地时冻结）

所有接口版本化为 `/v1/...`，仅 HTTPS，JSON，请求体大小有上限。

| 接口 | 调用方 | 说明 |
| --- | --- | --- |
| `POST /v1/bind-tokens` | 控制台 | 申请绑定令牌，10 分钟有效、单次消费；首次调用同时注册控制台并返回发送身份。 |
| `POST /v1/bindings` | App | 提交绑定令牌、Push Token、平台、安装标识，建立绑定。 |
| `PUT/DELETE /v1/devices/self/token` | App | 更新或注销 Push Token。 |
| `GET/PUT /v1/devices/self/prefs` | App | 总开关与按控制台开关。 |
| `GET /v1/devices/self/bindings` | App | 已绑定控制台列表。 |
| `DELETE /v1/bindings/{consoleId}` | App | 解绑，立即停发并清理待发。 |
| `POST /v1/events` | 控制台 | 提交事件，返回 accepted / duplicate / rejected。 |

事件体：`{ eventId, kind, projectName, sessionTitle, routeId }`。`kind` 取现有四类事件。`consoleId` 来自发送身份，不由请求体声明。

通知正文与载荷：
- 新会话回复：`[${projectName}] ${sessionTitle} 有新回复`，标题最长 30 字。无标题时的兜底文案：`会话`，即 `[项目名] 会话 有新回复`（Spec 建议值）。
- 载荷只含 `kind`、`eventId`、`consoleId`、`routeId`。

## 4. 安全要求

- 安装身份：App 首次绑定时由服务生成不可猜测的设备凭据，只保存在手机上；控制台发送身份同理，按控制台独立，可轮换、可撤销。
- 绑定令牌：128 位以上随机，只存哈希，单次消费，10 分钟过期。
- 限流与封禁：按控制台与按设备分别计数；超限先限流，持续异常自动封禁该身份。具体阈值在 push-service-core 中以配置给出，初值取小并随试点数据调整（PRD d2）。
- 日志与指标不含通知正文、Push Token、绑定令牌、发送身份与华为凭据。
- 数据库、备份、队列静态加密；华为凭据走秘密管理并支持轮换；运维读取留审计。

## 5. 数据与留存（PRD d4）

| 数据 | 保留 |
| --- | --- |
| 通知正文（队列） | 成功、永久失败或超过 24 小时即删除 |
| 设备映射与 Push Token | 解绑后 30 天内删除；Token 失效后标记并停发 |
| 状态与指标（不含正文） | 按聚合计数保留，周期在运维文档中给出 |
| 审计记录 | 访问与管理操作，不含正文 |

## 6. 状态与指标（PRD d5）

内部状态：`queued`、`provider-accepted`、`retrying`、`failed`、`expired`。无设备回执时不生成 `delivered`。指标按 PRD 第 10 节的阶段与分母统计，推广期不设目标值。

## 7. 失败与降级

沿用 PRD 第 8.3 节。要点：推送服务或华为不可用时，控制台主流程不受影响，App 靠轮询和刷新；凭据缺失时服务整体停用并如实标注。

## 8. 部署与前置条件

- 部署在中国大陆境内；域名 `push.westatement.cn`，DNS 记录与证书上线前创建（2026-12-04 探测：记录尚未创建）。
- 阶段 A（本机控制台 + 主人手机）的推送服务部署方式（本机运行或境内测试实例）及手机如何访问它，由 `push-service-core` 节点实现前向主人确认，本 Spec 不预设。
- 其余前置条件见 PRD 第 14 节。

## 9. 验收

- 自动：`npm test`、`npm run test:browser`，以及 `push-service` 自带测试（命令在 `push-service/package.json` 中给出，`push-service-core` 节点落地时同步写入本节）。
- 真机：`docs/2026-12-04-central-push-device-acceptance.md`（`push-e2e-acceptance` 节点交付），真机步骤需华为账号与 Push 服务就绪并经主人单独授权。

## 10. 节点与波次

| 波次 | 节点 | 依赖 |
| --- | --- | --- |
| wave-0 | push-service-core | 无 |
| wave-1 | push-service-delivery、console-push-client、app-push-registration | push-service-core |
| wave-2 | app-push-status-ui、app-push-bind-ui、app-push-manage-ui | 见计划 JSON |
| wave-3 | push-e2e-acceptance | 全部 |
| 终审 | integration-review | 全部（只读整合审阅，无写范围） |

UI 节点写范围命中 `mobile/app/www/`，计划已带 design 块，三个界面各归属一个 UI 节点，设计覆盖检查通过（23 项）。
