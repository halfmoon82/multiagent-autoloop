# App 系统级推送通知 — Spec · 2026-11-29

PRD：docs/2026-11-29-app-system-push-prd.md（specDigest `41a0bafc…`）
计划：docs/dag-plans/2026-11-29-app-system-push.json（plan_id: `2026-11-29-app-system-push`）

## 1. 架构口径

```
控制台实例（Node，推送发送方）──HTTPS──▶ 华为推送云 ──系统长连接──▶ 手机
```

- 不自建服务器：控制台即「服务端」，只需出站 HTTPS；手机从不直连控制台，推送不要求控制台有公网入口。
- 多对多：每个控制台只向自己绑定的设备推送（方向 1）；App 把同一个 push token 上传给它绑定的每个控制台（方向 2）。无中心节点。
- 按控制台开关必须在控制台侧过滤：App 被杀后厂商通道通知由系统直接展示，App 代码不运行。

## 2. 模块边界

| 模块 | 拥有 | 不拥有 |
| --- | --- | --- |
| `src/push-dispatch.mjs`（新，N1） | 推送分发：订阅 CardNotifier 同一事件源，按设备×偏好过滤，调华为 Push API（OAuth token 缓存刷新、失败静默隔离） | 通知内容口径（属 mobile/src/features/notifications）、设备授权判定 |
| `src/device-auth.mjs`（N1 扩展） | 设备记录新增 push token 与通知偏好（全局+本控制台）字段；解绑即失效 | 推送发送 |
| `src/server.mjs`（N1 扩展） | token 注册/注销与偏好存取 API（x-device-token 认证、既有安全校验口径） | 推送业务逻辑 |
| `mobile/src/features/push-registration`（新，N2） | token 获取/上报/重传/注销纯逻辑、路由载荷解析 | DOM、原生实现 |
| `mobile/app/android/`（N2） | 华为 Push Kit SDK 集成、原生桥（风格同 AutoloopNotify） | 业务状态 |
| `mobile/app/www/pages/notify.*`（N3） | 设置页「通知偏好」分区 UI（按已批准设计基线） | 推送分发、token 管理 |

## 3. 接口契约（N1 对 N2/N3 冻结）

- `POST /api/mobile/push-token`（x-device-token）：`{ token, platform: 'hms' }` 注册/更新；`DELETE` 注销。解绑设备自动失效。
- `GET/PUT /api/mobile/notify-prefs`（x-device-token）：`{ master: boolean, consoles: { <本控制台恒为自身>: boolean } }`——按控制台开关由各控制台各自存储本机位（App 向每个控制台分别上报），缺省开启。
- 推送载荷（华为 data 消息）：`{ kind, key, consoleOrigin, consoleName, title, body, route }`——kind ∈ 四类事件；内容经既有白名单+凭据清洗；不含密钥/token。

## 4. 失败与降级

- 华为凭据未配置：推送分发整体停用并如实标注，轮询通知不受影响。
- 单设备推送失败/华为 API 不可达：脱敏日志、跳过，不阻塞主流程与其他设备。
- 偏好上报失败：App 本地暂存，恢复后补报；读取失败按缺省开启。
- 未申请自分类权益：华为按资讯营销类频控（每设备每日 2~5 条）——属主人前置动作，验收清单如实标注。

## 5. 验收

- 自动：`npm test`（分发过滤矩阵、token API、去重、凭据不入日志、路由解析）、`npm run test:browser`（设置页交互、离线暂存补报）。
- 手动（单独授权）：docs/2026-11-29-app-system-push-device-acceptance.md（N4 交付）。
