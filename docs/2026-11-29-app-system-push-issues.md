# App 系统级推送通知 节点清单 — 2026-11-29

计划：docs/dag-plans/2026-11-29-app-system-push.json（plan_id: `2026-11-29-app-system-push`）
设计基线：docs/design/2026-11-29-app-system-push-baseline/（已批准，digest 1b877f96…）
波次：wave-0（N1）→ wave-1（N2 ∥ N3，写范围不相交）→ wave-2（N4）

## N1 console-push-core（wave-0，standard，无设计）

控制台推送核心：设备 push token 注册/注销 API（挂既有设备授权通道，解绑即失效）；设备级通知偏好存取（全局+本控制台，控制台侧过滤）；推送分发器复用 CardNotifier 事件源与通知契约（四类事件、revision 去重、凭据清洗），按设备×偏好过滤后调华为 Push API（OAuth 缓存刷新、失败静默）；凭据只读运行目录 config。
验收：fake 华为 API 覆盖四类事件×多设备×偏好过滤矩阵、去重、解绑停推、凭据不入日志；npm test 通过（RED→GREEN）。

## N2 app-push-client（wave-1，standard，依赖 N1；设计 surface: app-push-routing）

华为 Push Kit SDK 集成（Capacitor 原生桥，风格同 AutoloopNotify）；push token 上传每个已绑定控制台、刷新重传、解绑/401 注销；推送载荷携带来源控制台标识，点击复用 autoloop:notify-open 冷/热两路径切到来源控制台并定位事项，来源失效如实提示；装配接线走 www/app.mjs 与 mobile/src/features/，不改 pages/notify.mjs（与 N3 写范围不相交）。agconnect-services.json 属凭据构建期注入，缺省时推送降级并如实标注。
验收：token 上报/重传/注销与路由解析单测（fake 桥/API）；AndroidManifest/gradle 静态检查；npm test 通过。

## N3 settings-notify-ui（wave-1，standard，依赖 N1；设计 surface: app-notify-prefs）

设置页「通知偏好」分区按已确认设计稿：总开关（关闭时列表置灰）+ 按控制台开关列表（名称+origin+开关，关闭=屏蔽该控制台推送、不解绑）；状态上报对应控制台，离线本地暂存、恢复补报并行内提示；已解绑设备不出现；安全渲染。
验收：npm test + npm run test:browser 覆盖置灰联动、开关往返、离线暂存补报；浏览器回归遵守原子操作纪律。

## N4 push-e2e-acceptance（wave-2，light，依赖 N2、N3，无设计）

契约级端到端回归（fake 华为 API + fake 原生桥）：四类事件×多设备×偏好×解绑失效×凭据清洗×重复抑制、多控制台来源标识贯通；真机验收清单文档化（docs/2026-11-29-app-system-push-device-acceptance.md），真机执行需主人单独授权。
验收：npm test 全绿含回归矩阵；清单落 docs 并在 PR 描述链接；不调用真实华为 API。
