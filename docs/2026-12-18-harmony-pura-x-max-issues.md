# NoMoTo 原生鸿蒙独立客户端与华为 Pura X Max 双面 √2:1 阔屏工作台 Issues 清单

- 日期：2026-12-18
- 状态：**已确认并落盘**（2026-12-18，主人于 `2026-12-18T12:51:14+08:00` 在控制台界面确认计划并放行落盘，已完成 GitHub Epic 与 4 个 DAG 节点子 Issue 登记）。
- 配套 PRD：`docs/2026-12-18-harmony-pura-x-max-prd.md`
- 配套 Spec：`docs/2026-12-18-harmony-pura-x-max-spec.md`
- 唯一采用的可交互设计基线：`docs/2026-12-18-harmony-pura-x-max-design.html`（3 设计面，`designDigest = 2f5dfc8eb3671075a230f86286d03d7c02ca49d6e2ef52ac2f0abff84ddb8e6a`）
- **GitHub Epic**：[#1187](https://github.com/halfmoon82/multiagent-autoloop/issues/1187)
- **目标原生 DAG 计划**：`docs/dag-plans/2026-12-18-harmony-pura-x-max.json`（`status: "confirmed"`，子单 `#1188`～`#1191`）

---

## 1. 并行 DAG 节点与 GitHub 事项映射（Wave 1 三路零重叠并发 + Wave 2 只读整合审阅）

| 波次 | 节点 ID | GitHub 子 Issue | 唯一归属设计面 | 依赖节点（`depends_on`） | 核心交付与验收摘要 |
| --- | --- | --- | --- | --- | --- |
| **Wave 1** | `harmony-server-push-artifacts-and-update` | [#1188](https://github.com/halfmoon82/multiagent-autoloop/issues/1188) | 无（纯后端适配） | 无（`[]`） | `device-auth` / `push-dispatch` 新增 `'harmony'` Push Kit REST v3 双应用分流与自分类状态提示（安卓 `'hms'` 零改动）；`artifacts` 新增 `.hap / .app(isFile) / .sha256`、根级 `hap/` 与 `includeFiles` 下载汇总；`update-check` 新增 `harmony-v` 与内部分发 `no-release` 优雅返回 |
| **Wave 1** | `harmony-stage-shell-and-multiconsole-bridge` | [#1189](https://github.com/halfmoon82/multiagent-autoloop/issues/1189) | `harmony-app-dmg-full-parity-matrix` | 无（`[]`） | 独立正式鸿蒙包名 `cool.autoloop.console.hm` Stage 工程（零 `MICROPHONE` / 零全局 `MANAGE_VPN` 权限）；多控制台独立存储 `ArkWeb` 保活池、`nomoto://console/` 顶层桥隔离与进程内用户态直连通道；`scripts/build-harmony.mjs`（`--unsigned-verify` + 真机 `.p7b` 签名打包）与 `docs/install/playbook.md` |
| **Wave 1** | `pura-dual-screen-adaptive-workbench` | [#1190](https://github.com/halfmoon82/multiagent-autoloop/issues/1190) | `pura-outer-5tab-multidag-and-plugins`、`pura-inner-dmg-multiconsole-and-left-rail` | 无（`[]`） | `html[data-shell="harmony"]` 隔离双屏布局与零语音按钮（安卓与常规网页零改动）；`5.4"` 外屏 5 栏底栏与多活跃 DAG 粘性胶囊 + `RING_BULGE` 扇区膨出环；`7.7"` `√2:1` 内屏左竖向图标轨 + `38px` 单行不折行会话顶栏与默认收起波次环按钮按需开关「项目任务进度」；四视口 Playwright 回归 |
| **Wave 2** | `integration-review` | [#1191](https://github.com/halfmoon82/multiagent-autoloop/issues/1191) | 无（`integration_review: true`） | `#1188`、`#1189`、`#1190` | 只读复跑 `npm test`、`npm run test:browser`、`node scripts/build-harmony.mjs --unsigned-verify`、`git diff --check`，核查三节点接口对齐、3 设计面 verifier 通过及安卓/网页零回归 |

---

## 2. 交付收口约定（`AGENTS.md §10.2`）

- 每个业务节点 PR 经独立审阅 P0–P2 清零并由 `scripts/review-claim.mjs merge` 合并后，将合并 PR 号与 commit SHA 回写对应子 Issue 并关闭；
- `integration-review`（`#1191`）只读验收全绿并登记项目台账 `fix` 条目后，关闭 `#1191` 与 Epic `#1187`（真机 Pura X Max 到手后的设备 UDID 签名包下载装机与物理开合终验单列真机验收记录）。
