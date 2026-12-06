# 控制台 / Hub 安全重启 — 普通会话接力口

状态：已确认范围，待实现。日期：2026-12-06。仅文档交付，不代表功能已实现或本机已部署。

## 1. 直接开工口令

在本仓库实施「管理后台安全重启控制台 / Hub」已确认方案。先读 AGENTS.md、README.md、docs/architecture.md、docs/scheduling-contract.md，再读本接力口及下列 PRD / Spec / Issues / DAG 和 GitHub Epic / 子 Issue。不得依赖聊天记录，不重新询问已确认的两个独立按钮范围。

先 git fetch origin main，记录 FETCH_HEAD 的精确 SHA；再单独执行 git worktree add .worktrees/service-restart -b feat/service-restart <精确SHA>。所有开发、测试、提交都在该独立 worktree，不切换共享 checkout，不从运行服务的旧 release HEAD 开发。若系统已提供独立任务槽位，核实后复用，不嵌套创建。所有命令 cwd 和临时文件在项目工作区内，不用 /tmp；命令不串链，push 显式指定远端及分支。

先给出实施步骤和验证方式，RED → GREEN；复用现有模块与后台风格。若项目 UI 设计门要求设计产物，补最小设计证据再实现，不据此改变已确认功能。工程实现自行决定，不让用户权衡 launchd / systemd 等工程选项。节点默认串行完成，无需为三个节点另建调度系统；若委派 worker，每人独立 worktree 并显式传递本段 cwd 纪律。

完成 npm test、npm run test:browser、脚本/假监管集成及发布包包含性验证；独立 reviewer 按 docs/review-severity.md 审阅，先 review-claim claim，占位冲突停止；P0–P2 清零且验证绿后通过 review-claim merge 合并，不直接 gh pr merge 或推代码到 main。逐节点回填 PR、关闭子 Issue，登记 fix 台账和最终验证证据。

本任务授权实现、测试及按项目规则 Git 交付；不授权真实控制台/Hub/worker 的停止、启动、重启、安装服务、切换版本、发布 release、改真实配置/规则或凭据。不得为证明脚本有效重演真实停服。合并后明确说明未部署及真机未验收项。

GitHub Epic：https://github.com/halfmoon82/multiagent-autoloop/issues/686；节点 #687、#688、#689。DAG 当前不是可派发的批准设计快照；本任务由普通会话顺序实现，若要实际创建 native DAG，先按既有设计门补设计基线/批准及节点合同。

## 2. 权威资料

- PRD：docs/2026-12-06-service-restart-prd.md
- Spec：docs/2026-12-06-service-restart-spec.md
- Issues：docs/2026-12-06-service-restart-issues.md（含 GitHub 编号）
- DAG：docs/dag-plans/2026-12-06-service-restart.json
- 运行技能：docs/install/skills/configuring-runtime/SKILL.md 及 runtime-lifecycle.md
- 当前工作区可能滞后且有无关改动；远端 main 与安装目录各自核验，不能把仓库 HEAD 当运行版本。

## 3. 本次事故（脱敏事实）

2026-12-06 北京时间：09:30:27 用户确认切换 v1.9.2；Agent 把控制台 launchd 启动项从 v1.8.0 改为 v1.9.2，格式校验通过；09:31:10 在控制台承载的普通会话里执行 bootout 卸载自身服务，之后记录中断，没有 bootstrap。现场为 plist 已指向新版但服务未登记、50761 无监听；外部独立会话补 bootstrap 后，同一 v1.9.2 安装立即启动，doctor 17/17 通过。

结论：本次直接故障为自卸载后执行链中断，不是已证实的 v1.9.2 启动缺陷。KeepAlive 不会复活被 bootout 卸载的 job。现有 playbook 缺少自身宿主重启的完整交接流程。普通规则 rules.json 支持自动重读，不以重启 Hub 代替规则刷新。

原始 launchctl print 输出曾含敏感环境值；不得复制原始会话或环境输出到代码、文档、测试、PR。只用上面脱敏事实复现。凭据处理是独立事项，不在本实现中擅自轮换。

## 4. 最短完成定义

管理后台两个按钮 + 同源受控 API + 独立执行的共用 CLI；能复现并防止「停了自己却没拉起」；操作去重、空闲检查、用户确认、持久状态、超时失败、健康验证与页面重连完整；控制台坏时可从终端救援；macOS / Linux 有夹具验证，真实平台未验收如实列出。没有一键全重启，没有自动升级。
