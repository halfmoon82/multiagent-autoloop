# Mac 通知与菜单栏未读、「扫描本地项目」一键导入 NoMoTo、协同缺口修复及 40 项开放单据收口方案（已确认）

状态：**已确认**（2026-12-16，主人在界面点击「确认计划 · 放行落盘」并回复「我已经确认放行落盘设计稿，如果有需要更新 PLAYBOOK 的话，一定要更新」；已吸收跨平台设计挑战 `opt-110cda1134a8b37dc1a5d4e3` 全部 7 项补漏结论并将 Playbook / 维护手册同步更新写入对应节点验收契约）。

配套可直接点击交互的图形界面设计稿：`docs/2026-12-16-mac-notify-and-reliability-design.html`
正式落盘三文档与计划：
- PRD：`docs/2026-12-16-mac-notify-and-reliability-prd.md`
- Spec：`docs/2026-12-16-mac-notify-and-reliability-spec.md`
- Issues：`docs/2026-12-16-mac-notify-and-reliability-issues.md`
- 原生 DAG 计划：`docs/dag-plans/2026-12-16-mac-notify-and-reliability.json`

---

## 一、五话题需求核对（全部闭合，`needs_confirmation = 0`）

### 1. 问题（哪里不顺、谁遇到、多常见）
- **Mac 系统通知投递失效与弹窗消失后无处找回（含 `#1068`）** `[user_confirmed]`：已安装正式版桌面端使用旧版系统通知通道被 macOS 拒绝导致不弹窗；且弹窗消失后缺乏钉钉式顶部菜单栏未读列表随时找回并直达对应页面。
- **「管理项目」缺少「扫描本地项目 → 多选未纳入本地 Git 工作区 → 一键导入 NoMoTo」且新建/导入项目接线与失败重试闭环缺失（新增诉求 + `#1090`）** `[user_confirmed]`：
  1. 现有「管理项目」按钮文案与扫描范围局限于初始配置目录，本机其他常用开发工作区里有本地 Git 仓库却尚未纳入的项目扫不出来，候选列表混入了已纳管项目，且缺少全选与「一键导入 NoMoTo」批量体验；
  2. 手机端新建或导入项目未调用自动生成后台规则，且网页与手机在「项目已入库但后台规则接线失败」时要么吞错、要么丢掉已建项目或误调远端 Git 推送重试；安装手册 `docs/install/playbook.md` 亦需同步新操作口径。
- **后台审阅结论唤醒偶发漏达且无据可查（`#1088`）** `[user_confirmed]`：同日 8 个事项中有 2 次审阅合并完成后原会话未收到唤醒通知，且本地无唤醒投递日志可查。
- **主人回答决策卡后等待中的任务不立即恢复，且复活提示词未注入回答正文（`#1073`）** `[user_confirmed]`：等待主人拍板（`owner-decision`）的节点停靠释放槽位后，主人答完卡片，续接轮次被判 `stale` 拒绝且可能误探旧槽位，控制器也未在下一周期携带卡片回答自动复活。
- **已获授权的强制重启仍被子进程检查阻拦，且包装脚本监管身份易误报失败（今日升级实证 + `#874` + `#994`）** `[user_confirmed]`：明确传入 `force` 时仍因 Hub 单元带子进程在身份识别阶段被拦；包装脚本单链拉起监听进程与在途子进程未区分，运行维护手册 `runtime-lifecycle.md` 需同步更新。
- **远端挂有 17 个代码已上线却未关单的历史单据** `[system_inferred]`：易干扰排期或引发重复开发。

### 2. 目标（做完以后什么变了）
- **Mac 桌面端通知与菜单栏未读闭环** `[user_confirmed]`：桌面端升级至 Electron `^42.11.18` 并在打包环节拦截旧运行时；顶部菜单栏常驻未读总数与按会话/待办合并的未读列表，重启保留、不存敏感正文；系统通知与菜单栏点击均按页面定位回执与水位线（`upToSeq`）清除未读，离线/未解锁保留未读，已归档/已处理事项自动消未读并提供「全部标为已读」兜底。
- **「管理项目 › 扫描本地项目」一键导入 NoMoTo、独立规则补接线与 Playbook 同步（新增诉求 + `#1090`）** `[user_confirmed]`：
  1. 三端「管理项目」统一提供 **「扫描本地项目」** 按钮，有界只读扫描配置目录、本机安全代码工作区与本地编码工具记录过的有效 Git 仓库，**仅列出尚未纳入的仓库**，支持**多选、全选/清空（单批上限 200）**与点击 **「一键导入 NoMoTo（已选 N 个）」**；
  2. 三端新建项目与一键导入项目统一自动补齐 DAG 派发与 PR 审阅/返工规则；若「项目已创建/已导入登记、仅后台规则接线失败」，明确保留项目并提供**纯本地「补齐规则接线」重试入口（零远端 Git 建仓或推送调用）**；同步更新 `docs/install/playbook.md`。
- **其余三项后台协同断点同步修通并更新维护手册** `[user_confirmed]`：审阅结论唤醒与 `item.done` 解耦、带稳定幂等键有界重试并落 `pr-review-wakes.jsonl`（`#1088`）；`owner-decision` 节点绑定卡片身份、答卡后下一周期识别排入复活并将回答原文注入新 attempt 派发提示词，旧停靠轮次的续接在拉起进程前零启动短路（`#1073`）；`service-restart` 区分包装脚本单链与额外子进程，`force` 放宽 Hub 额外子进程门禁并合并写入 `interrupted` 审计，同步更新 `docs/install/skills/configuring-runtime/runtime-lifecycle.md`（今日实证 + `#874` + `#994`）。
- **17 个已交付历史单据零重做核清** `[user_confirmed]`：由整链只读整合审阅逐单核对主干已合并证据，供照单关单。

---

## 二、已闭合产品决策记录（decisions）

1. **`d-iteration-scope-20261216`**（`status: "approved"` `[user_confirmed]`，出处：`主人 · App 卡片 · 2026-12-16T05:06:42.719Z`）：**`合并桌面通知与四项待修缺口，并核对已交付旧单`**。
2. **补充交互、文案与 Playbook 同步确认（2026-12-16T14:44 / 15:09 / 15:55+08:00）** `[user_confirmed]`：管理项目增加「扫描本地项目」按钮，多选未纳入本地 Git 工作区后点击 **「一键导入 NoMoTo」**（禁写「一键导入工作台」）；涉及安装与维护流程变更必须同步更新 Playbook（`docs/install/playbook.md` 与 `docs/install/skills/configuring-runtime/runtime-lifecycle.md`）。

---

## 三、已落盘并行 DAG 节点（5 个零文件交集并行节点 + 1 个只读整合审阅）

1. **`mac-notify-unread-menubar`**（Wave 1，UI 绑定 `mac-menubar-unread`，`#1068`）：`desktop/**`
2. **`project-local-scan-and-wiring`**（Wave 1，UI 绑定 `project-scan-local-import`，`#1090` + 扫描本地项目一键导入 NoMoTo + `docs/install/playbook.md`）
3. **`pr-review-wake-audit-retry`**（Wave 1，`#1088`）：`src/pr-review-sweep.mjs`、`scripts/pr-review-sweep.mjs`、`test/pr-review-sweep.test.mjs`
4. **`dag-waiting-card-revive`**（Wave 1，`#1073`）：`src/dag-controller.mjs`、`src/dag-run.mjs`、`src/console-acp-worker.mjs`、`test/dag-controller.test.mjs`、`test/console-acp-worker.test.mjs`
5. **`service-restart-wrapper-force`**（Wave 1，`#874` + `#994` + 强制重启子进程放行 + `runtime-lifecycle.md`）：`src/service-restart.mjs`、`docs/install/skills/configuring-runtime/runtime-lifecycle.md`、`test/service-restart.test.mjs`
6. **`integration-review`**（Wave 2，只读整合审阅，`files: []`，依赖上述全部 5 个节点，核对代码、双设计面校验器、Playbook/Runbook 更新与 17 项已上线历史单据关单证据）
