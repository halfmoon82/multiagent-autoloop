# App 系统级推送通知（华为通道优先，多对多全量覆盖）— PRD · 2026-11-29

- 文档状态：已确认——2026-11-29 主人在设计会话中确认 product-spec（含全部 decisions）与设计稿。
- specDigest：`41a0bafc1c39980a3b6ff2b99dc8bff2042254516e73423209d9a165aac2b828`
- 设计基线：docs/design/2026-11-29-app-system-push-baseline/（designDigest `1b877f96…`，主人 2026-11-29 确认）
- 计划：docs/dag-plans/2026-11-29-app-system-push.json

## 1. 问题（user_confirmed）

NoMoTo App（Capacitor Android 壳，cool.autoloop.console）现有通知依赖 App 存活时的 15 秒轮询与本地通知桥；被系统杀后台或冻结后，「待我处理」「节点成功完成」等关键事件完全无法触达手机。且 App 与控制台是多对多关系（一个控制台绑定多台设备、一台手机绑定多台控制台），需要通知全量覆盖两个方向。

## 2. 目标（user_confirmed）

App 被杀后仍能经厂商通道收到系统推送；控制台事件推给全部绑定设备；一台手机收齐所有已绑定控制台的事件；通知可区分来源控制台并点击直达对应事项。

## 3. 成功标准（可观察、可验收）

见 product-spec successCriteria（8 条）：杀 App 后四类事件经华为 Push Kit 触达；多设备全量覆盖、解绑即停；多控制台来源标注与点击路由；事件范围/去重/凭据清洗沿用现有契约；设置页全局+按控制台开关；凭据只存运行目录；npm test 与 npm run test:browser 全绿。

## 4. 非目标

见 product-spec nonGoals（7 条）：本期不接非华为厂商通道与聚合推送（后续迭代）；不做 iOS/HarmonyOS NEXT 原生；不自建推送服务器；不新增事件类型与事件级开关；不代办账号注册；真机联调单独授权。

## 5. 用户场景

1. 主人外出，App 被系统杀死；台式机调度链出现「待我处理」，手机锁屏收到通知，锁屏直复或点开直达事项。
2. 主人手机绑定台式机与笔记本两台控制台；笔记本链路节点完成，通知标注「来自笔记本」，点击后 App 自动切到笔记本控制台并定位。
3. 半夜笔记本自动跑任务通知频繁，主人在设置页只关掉笔记本的推送，台式机待办照常收到。

## 6. 决策记录（decisions[]）

| # | 问题 | 选项 | 选定 | 状态 |
| --- | --- | --- | --- | --- |
| d1 | 推送通道策略 | 聚合推送 SDK / 逐厂商官方通道 / 华为优先分期 | 华为 Push Kit 优先、聚合推送（覆盖小米/OPPO/vivo/荣耀）列为后续迭代——自用场景华为免费无额度顾虑 | user_confirmed |
| d2 | 通知事件范围 | 沿用四类 / 加失败升级 / 只推待办 | 沿用现有四类（待我处理、节点成功完成、会话新回复、整链完成） | user_confirmed |
| d3 | 通知偏好粒度 | A 只留全局 / B 全局+按控制台 / C 控制台×事件类型 | B 全局+按控制台（可单独屏蔽某台电脑而不解绑） | user_confirmed |

## 7. 设计稿

- `docs/2026-11-29-design-preview-app-notify-prefs.html`：设置页「通知偏好」分区（总开关 + 按控制台开关列表 + 离线暂存补报），主人 2026-11-29 确认。
- `docs/design/2026-11-29-app-system-push-baseline/refs/app-push-routing.html`：推送点击路由行为演示稿（无视觉变更，对应成功标准第 3 条）。

## 8. 前置条件（主人名下动作，不阻塞开发、阻塞真机联调）

华为开发者账号注册+实名 → AppGallery Connect 建应用（包名 cool.autoloop.console）→ 开通推送服务 → 申请通知自分类权益（否则每设备每日限 2~5 条）→ agconnect-services.json 与客户端密钥配入各控制台运行目录（不进仓库）。
