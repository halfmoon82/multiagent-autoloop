# Spec：App 与网页回归修复与品牌统一（app-parity-fixes）

- PRD：docs/2026-12-03-app-parity-fixes-prd.md ｜ 计划：docs/dag-plans/2026-12-03-app-parity-fixes.json
- 设计基准：docs/design/2026-12-03-app-parity-fixes-baseline/（manifest + approval + verifier）

## 产品决策
| 问题 | 所选 | 备选 | 记录 |
|---|---|---|---|
| 星标点击后如何上星 | 打开仓库页，使用者自己点 Star | 使用者授权后一键上星；用本机 gh 凭据上星 | 主人 2026-12-03「选A」 |
| 设计稿确认方式 | 点卡与口头确认两项都保留，任一即视为确认 | 仅点卡；仅口头 | 主人 2026-12-03 |

## 设计面与节点归属
| 设计面 | 节点 | 范围 |
|---|---|---|
| 授权边界 | auth-boundary | 去掉 src/session-permission.mjs 设计会话放行前除只读外一律询问；只剩 6 类与既有硬拒绝 |
| 图标与顶栏品牌位 | brand-icons | 原图标（15 个 PNG 见基线 assets/original-icons）、NoMoTo、powered by halfmoon82、星标；gen-app-icons.mjs 改为从原图标生成 |
| 总览页 | overview-boxes | App 今日费用置顶 + 四个两列方框 |
| 会话对话框 | session-composer | 附件、状态小字、打断、立即引导、排队编辑稳定 |
| 最大会话数 | max-sessions-prompts | 读取/保存/超范围/失败提示两端同口径 |
| 通知直达 | notify-direct | 定位并高亮卡，已处理提示（仅 App） |
| 继续调度 | resume-platform | 平台下拉，不回退旧平台；与 session-composer 串行（共写 public/app.mjs、sessions.mjs） |
| 设计会话决策卡 | decision-card | 新增 src/decision-card.mjs；点选或口头回答，回写 decisions[].chosen |
| 设计稿确认卡 | design-confirm-card | 新增 src/design-confirm.mjs；摘要变化即失效 |

## 约定
- 每个 UI 节点实现处写 `design:<交互id>` 注释标记，verifier 在 worktree 内逐项核对，缺标记即设计偏差。
- 网页与 App 同一设计面用同一份文案；整合审阅逐面比对。
- 部署（deploy-live）默认关闭，创建 run 时勾选 deploy 才执行；部署后核对线上是新版本。

## 验收命令
- `npm test`
- `npm run test:browser`
- `grep -rn "Autoloop" public mobile/app/www`（排除 `Autoloop[A-Z]` 内部标识符与 window.Autoloop*，用户可见部分无输出）

## 整合审阅（integration-review，2026-12-04，main a0a36ea）
结论：**拦截**。最大会话数（App）有 P1，总览（App）有 P2，修复在未合并的 #581；#581 合并后复审这两个设计面即可放行。

### 测试与验收命令
- `npm test`：2897 项、2895 通过、0 失败（2 项跳过），在干净环境下跑（`env -i HOME PATH`）。直接在 worker 环境里跑会失败 11 项：`AGENT_AUTOLOOP_HOME` 被继承导致项目发现排除了测试目录，`ANTHROPIC_API_KEY`/`CLAUDE_*` 被继承导致平台探查判定变化。代码本身没问题（P3，测试隔离）。
- `npm run test:browser`：10 组全部 PASS。
- 设计标记：verifier 的 25 个交互、37 处 `design:<id>` 标记全部存在。
- `grep -rn "Autoloop" public mobile/app/www`（排除内部标识符）：只剩 `mobile/app/www/shell.mjs:230` 一行代码注释，界面不可见。

### 9 个设计面逐面核对
| 设计面 | 节点 PR | App | 网页 | 结论 |
|---|---|---|---|---|
| 授权边界 | #548 | 同一服务端逻辑 | 同一服务端逻辑 | 通过：`src/session-permission.mjs` 已无设计会话「只读以外一律询问」，只剩 6 类 |
| 图标与顶栏品牌位 | #555 | NoMoTo、powered by halfmoon82、空心星标，均链到仓库页；桌面/圆形/前景图标与原图标逐字节一致，通知小图标与 mdpi 圆形由原图等比缩放 | 标题 NoMoTo，顶栏同款文案与链接，图标共用 `/mobile/icon.svg`（内嵌原图标） | 通过 |
| 总览页 | #550 | 今日费用已置顶 + 四方框，但底部「今日用量」区块仍在（费用出现两次），四方框上方还挂着「四类任务计数」标题 | 网页不改（非目标） | **P2**：与设计稿不一致，#581 删除重复区块与标题 |
| 会话对话框 | #569 | 添加附件（多选、单个 ≤5MB）、打断、立即引导、空队列提示、状态小字 | 同一套文案（`QUEUE_EMPTY_HINT` 等同字） | 通过 |
| 最大会话数 | #549 | 经隧道访问时请求 `/api/session-limit`，隧道只放行 `/api/mobile/*`，读取恒为「读取失败（404）」，保存也失败 | 本机正常 | **P1**：App 远程使用时该设计面四个状态都到不了。#581 新增 `/api/mobile/session-limit` |
| 通知直达 | #560 | 定位并高亮卡，已处理提示 | 仅 App | 通过 |
| 继续调度 | #586 | 平台下拉，失败不回退旧平台 | 同 | 通过 |
| 设计会话决策卡 | #587 | 点选或口头回答，回写 `decisions[].chosen` | 同 | 通过 |
| 设计稿确认卡 | #589 | 点卡或口头确认，摘要变化即失效 | 同 | 通过 |

### PRD 成功标准
- 9 个设计面与设计稿一致：7 个通过，总览、最大会话数（App）未通过，见上表。
- 网页「添加附件」：代码已具备；线上是否为新版本由 deploy-live 核对，本节点不核。
- 原图标与顶栏品牌：通过。
- public/ 与 mobile/app/www/ 无用户可见 Autoloop：通过。
- 设计会话放行前非 6 类操作不弹「待我允许」：通过（代码与回归测试）。

### 剩余问题清单
- P1 最大会话数（App 经隧道）404：修复在 #581（未合并）。
- P2 App 总览费用重复、多余标题：修复在 #581（未合并）。
- P3 服务端仍有用户可见的「Autoloop」：`src/hub.mjs` 连不上中台的报错（App 横幅会显示）、`src/mem-throttle.mjs` 内存告警推送标题、`src/scheduling-session.mjs` 调度会话自我介绍。不在 PRD 的 public/、mobile/app/www/ 范围内，建议后续统一为 NoMoTo。
- P3 测试隔离：`npm test` 继承 worker 的 `AGENT_AUTOLOOP_HOME`、`ANTHROPIC_API_KEY`、`CLAUDE_*` 后有 11 项失败，测试应自行清理这些变量。

## 整合复审（integration-review attempt 3，2026-12-04，main 02a430a，#581 已合并）
结论：**仍拦截**。#581 修好了上轮的 P1、P2，但它让 App 总览的浏览器回归测试变红（新 P2），`npm test` 不全绿。

### 上轮问题复核
- P1 最大会话数（App 经隧道）：已修。App 改为请求 `/api/mobile/session-limit`（`mobile/app/www/pages/admin.mjs`），服务端新增设备鉴权的 GET/PUT，与网页共用 `sessionLimitPayload`/`parseMaxSessionsValue`；`test/mobile-write-api.test.mjs` 覆盖未鉴权拒绝、读取、非法值。该设计面两端一致，通过。
- P2 App 总览重复费用与多余标题：已修。`OVERVIEW_SECTIONS` 去掉 `usage`，`counters` 标题置空且不渲染 `<h3>`；费用只在四方框上方的 `[data-overview-cost]` 出现一次。该设计面通过。

### 测试（干净环境 `env -i HOME PATH`）
- `npm test`：2898 项，2895 通过，**1 失败**，2 跳过。失败项为 `test/mobile-ui-core.browser.test.mjs`「浏览器：五页渲染真实字段……」，单独跑两次都稳定复现，超时位置在第 135 行。
- `npm run test:browser`：10 组全部 PASS。
- `grep -rn "Autoloop" public mobile/app/www`（排除内部标识符）：仍只剩 `mobile/app/www/shell.mjs:230` 一行代码注释，界面不可见。

### 新 P2：总览浏览器回归测试断言已删除的区块
- 现象：第 135 行等待 `[data-core-section="usage"]`，#581 已删掉这个区块，元素永远不出现，测试超时失败。
- 为什么 CI 没拦住：CI 先跑 `npm test`、后装 Playwright Chromium，`npm test` 阶段这条浏览器测试被跳过；本机已装浏览器时才会真跑。#581 只改了 `test/mobile-dag-ring-parity.test.mjs` 的区块顺序断言，漏了这条。
- 修法（交回对应节点或后续 PR，本节点不返工）：把断言改到费用的新位置 `[data-overview-cost]`。审阅时临时改这一行验证过，该文件 1/1 通过，验证后已还原。顺带把 `mobile/app/www/pages/core.mjs:376` 注释里的「今日用量」去掉。

### 9 个设计面（复审后）
- 授权边界、图标与顶栏品牌位、会话对话框、通知直达、继续调度、设计会话决策卡、设计稿确认卡：与上轮一致，通过。
- 最大会话数、总览：#581 合并后两端与设计稿一致，通过。
- 9/9 设计面通过；阻塞只剩上面的测试 P2。

### 剩余问题清单（复审后）
- P2 `test/mobile-ui-core.browser.test.mjs:135` 断言已删除的 `usage` 区块，本机 `npm test` 红。
- P3 CI 顺序：`npm test` 在安装 Chromium 之前跑，浏览器类单测在 CI 恒跳过。建议把安装步骤挪到 `npm test` 之前。
- P3 服务端用户可见的「Autoloop」（`src/hub.mjs`、`src/mem-throttle.mjs`、`src/scheduling-session.mjs`），同上轮。
- P3 测试隔离（继承 `AGENT_AUTOLOOP_HOME`、`ANTHROPIC_API_KEY`、`CLAUDE_*` 时失败），同上轮。

## 整合复审（integration-review attempt 4，2026-12-04，main 02a430a）
结论：**仍拦截**。main 自 attempt 3 以来没有新提交，也没有修 `test/mobile-ui-core.browser.test.mjs:135` 的 PR。
- `npm test`（`env -i HOME PATH`）：2898 项，2895 通过，1 失败，2 跳过；失败项仍是第 135 行等待已删除的 `[data-core-section="usage"]`，超时 30 秒。
- `npm run test:browser`：10 组全部 PASS。
- 9 个设计面结论与 attempt 3 相同：9/9 通过。
- 放行条件：有人合并一个把第 135 行断言改到 `[data-overview-cost]` 的 PR。本节点只读，不替节点返工；在此之前重派本节点结论不会变。

## 整合复审（integration-review generation 2 attempt 1，2026-12-04，main 02a430a）
结论：**仍拦截**，与 attempt 3、4 相同。main 仍是 02a430a，没有新的修复 PR；本分支除本文件外与 main 无差异。
- `npm test`（`env -i HOME PATH`）：2898 项，2895 通过，1 失败，2 跳过；失败项仍是 `test/mobile-ui-core.browser.test.mjs:135` 等待已删除的 `[data-core-section="usage"]`。
- `npm run test:browser`：10 组全部 PASS。
- 9/9 设计面通过，结论不变。
- 本节点写范围只有本文件，不能改测试。再次重派不会改变结论；需要另开一个把第 135 行断言改为 `[data-overview-cost]` 的修复 PR 并合并，之后重派本节点即可放行。

## 整合复审（integration-review generation 2 attempt 2，2026-12-04，main 02a430a）
结论：**仍拦截**。main 仍是 02a430a，open PR 里只有本节点的 #590，没有修第 135 行的 PR。
- `npm test`（`env -i HOME PATH`）：2898 项，2895 通过，1 失败，2 跳过；失败项仍是 `test/mobile-ui-core.browser.test.mjs:135` 等待已删除的 `[data-core-section="usage"]`，超时 30 秒，单独跑该文件同样复现。
- `npm run test:browser`：全部 PASS。
- 9/9 设计面通过，结论不变。
- 放行条件不变：合并一个把第 135 行断言改为 `[data-overview-cost]` 的修复 PR 后再重派本节点。

## 整合复审（integration-review generation 2 attempt 3，2026-12-04，main 02a430a）
结论：**仍拦截，等待 #591 合并**。main 仍是 02a430a；修复 PR #591（`fix/mobile-ui-usage-assert`）已开、CI 全绿、尚未合并。
- `npm test`（`env -i HOME PATH`）：2898 项，2895 通过，1 失败，2 跳过；失败项仍是 `test/mobile-ui-core.browser.test.mjs:135` 等待已删除的 `[data-core-section="usage"]`。
- `npm run test:browser`：10 组全部 PASS。
- #591 核对：只把第 135 行断言改为 `[data-overview-cost]`，无产品代码改动。本地把同一改动套到 main 上单跑该文件：1/1 通过，确认它能消除唯一的 P2。
- 9/9 设计面通过，结论不变。
- 放行条件：#591 合并后重派本节点，复跑 `npm test` 全绿即放行。

## 整合复审（integration-review generation 2 attempt 4，2026-12-04，main 5533378，#591 已合并）
结论：**放行**。#591（b1c824e）已合并，唯一的 P2 已消除；本轮无 P0–P2。
- main 自 02a430a 以来的改动：#591 把 `test/mobile-ui-core.browser.test.mjs` 的断言改为 `[data-overview-cost]`；#592 只补修复台账；5533378 只加一篇复盘文档。没有产品代码改动，9 个设计面结论不受影响。
- `npm test`（`env -i HOME PATH`，本节点文档叠在 main 5533378 上）：2898 项，2896 通过，0 失败，2 跳过，连续两次全绿。第一次跑出现过 1 项失败：同一文件第 121 行等待折叠卡片接线，5 秒超时，当时本机负载约 12；单独跑该文件 3/3 通过，之后两次全量都通过。判为高负载下的偶发超时（P3）。
- `npm run test:browser`：10 组全部 PASS。
- 设计 verifier：9 个设计面、25 个交互的 `design:<id>` 标记全部命中，无偏差。
- `grep -rn "Autoloop" public mobile/app/www`（排除内部标识符）：只剩 `mobile/app/www/shell.mjs:230` 一行代码注释，界面不可见。
- 9/9 设计面两端与设计稿一致。PRD 成功标准：设计面、原图标与顶栏品牌、public/ 与 mobile/app/www/ 无用户可见 Autoloop、非 6 类操作不弹「待我允许」，都已满足；网页「添加附件」线上版本由 deploy-live 核对。

### 剩余问题清单（全部 P3，不拦合并）
- P3 `test/mobile-ui-core.browser.test.mjs:121` 折叠卡片接线等待只给 5 秒，本机高负载时偶发超时，建议放宽到默认超时。
- P3 CI 先跑 `npm test` 后装 Chromium，浏览器类单测在 CI 恒跳过（#581 的漏网就是这么来的），建议把安装步骤挪到前面。
- P3 服务端用户可见的「Autoloop」：`src/hub.mjs` 连不上中台的报错、`src/mem-throttle.mjs` 内存告警标题、`src/scheduling-session.mjs` 调度会话自我介绍，建议统一为 NoMoTo。
- P3 测试隔离：继承 `AGENT_AUTOLOOP_HOME`、`ANTHROPIC_API_KEY`、`CLAUDE_*` 时有测试失败，测试应自行清理这些变量。

## 部署核对（deploy-live generation 2 attempt 1，2026-12-04，main 218aeb9）
结论：**线上已是合并后的版本，新 APK 可从产物页下载**。主人 2026-12-04 09:05 授权部署。
- 前置：开放 PR 为 0；main CI run 47258001847（#603）success。
- 控制台：上一轮（g1a5）已在 11:23 按 main 218aeb9 重启，监听 127.0.0.1:50761，进程工作目录为主 checkout。本轮未再重启。
- 网页：线上 `/app.mjs`、`/index.html` 与仓库 `public/` 逐字一致（sha256 相同）；源码含 `design:composer-attach-multi`、`design:brand-name-nomoto`（顶栏 NoMoTo + 原图标）、`design:brand-star-link`（空心星标指向仓库页）。
- APK：`apk/nomoto-2026-12-04-v1.6.0.apk` 出现在调度会话产物页列表；经产物下载接口取回 200、5353927 字节，sha256 与随附 `.sha256` 一致（68b06439…）。APK 内启动图标 PNG 与仓库 `mobile/app/native/res/mipmap-*/ic_launcher*` 逐个比对一致（mdpi 圆形图标被打包工具去重，其余全部命中）。APK 打包基线 93d182d 之后 `mobile/` 无改动，不需要重新构建。
- 回滚口径：控制台回到上一版只需在主 checkout 切回前一提交后重启 `npm start`；App 回滚改发上一版 APK（产物页保留 2026-11-28 版本）。不自动重试。
