# v1.8.0 验收记录

日期：2026-12-05。发布前候选版本；最终 Git、部署与 release 身份由发布记录绑定。

| 验证 | 已取得证据 |
| --- | --- |
| npm test | 3240 项，3168 通过，72 跳过，0 失败；跳过包括需显式真实上游环境的用例 |
| 原生 Codex | gpt-6.1-sol，原生 agent-full-access；跨区拒绝 1 卡零写，允许 1 卡续接写 WIRING_OK；两次完整允许/拒绝组合通过，SessionStart hook 已回连 |
| 原生 Claude Code | claude-opus-5-5，原生 bypassPermissions；跨区拒绝 1 卡零写，允许 1 卡续接写 WIRING_OK；两次组合通过，SessionStart hook 已回连 |
| 后台浏览器专项 | 两平台默认开、分别关闭、保存和 reload 读回通过；窄屏回归通过 |
| 许可桥回归 | 路径归一、patch Move/Add/Update、命令 cwd、错误能力值拒绝、原请求等待答复、桥关闭拒绝、未批准设计零写 |
| 安装教程入包 | playbook 引用完整教程，许可 hook 随包分发，相对链接可达，默认容量与恢复命令检查通过 |
| 新版 tarball | npm ci、服务模块导入与 HTTP 启动通过；真实上游 check 下，新装默认4、升级保留7、dry-run零写、迁移重入无变更 |
| 真实 Hub | 实际 Hub HTTP、上游 worker、原生 Codex：1父卡、1次允许、1子进程、1run done，cwd为选定项目，未重派 |
| 容量 | 实际上游 worker 同时运行4个独立对象，第5个等待，同一对象后续轮次顺序；6个run全部完成 |
| 模式矩阵 | Codex/Claude各测开关关闭跨区1卡、未批准设计只读、已批准设计写入，6/6通过 |
| 原生 shell | Codex/Claude均跨区拒绝1卡零写、允许1卡续接写入；cp与解释器写入另有实际临时文件回归 |
| 独立审阅 | 已修复Claude hook加载核验、别名开关映射、设计只读调研、内部计划工具、shell写范围和长命令截断；专项84/84通过 |

实际验收命令（从当前候选包源码根执行）：

```bash
npm test
node test/browser.spec.mjs
node test/browser-dag.spec.mjs
node test/browser-archive.spec.mjs
node test/browser-design-verify.spec.mjs
node test/browser-admin.spec.mjs
node test/browser-update-agents.spec.mjs
node --test test/release-runtime-smoke.test.mjs
AUTOLOOP_TEST_UPSTREAM_APP=<已安装内核绝对目录> node --test test/upstream-wiring.test.mjs
```

浏览器主套首次运行在输入框焦点断言失败，重跑通过；其余全部子套通过，不隐去首次失败。公开测试不包含私有真机脚本和用户配置。App源版本随控制台同步1.8.0，未构建或发布新的APK；公开App仍为app-v1.7.0。

真实平台证据保存在本次独立 worktree 的私有 test-results 中，不随公开包分发。测试只写可丢弃 Git 项目，不修改用户业务项目。原生适配器不支持 session/cancel 请求时留下清理告警，所属进程组仍被终止；不将清理告警说成用户取消或业务失败。

浏览器自动化宿主本轮报告 native pipe 不可用；自动化浏览器回归使用项目既有测试工具。手机未连接，App 推送接收、点击和答同卡保持未验收；不以假 Hub、HTTP 成功或移动视口替代。之前接线修复 #669/#672 的真实 Hub、DAG 首节点与迁移证据见 [接线修复验收](acceptance-session-workspace-wiring-repair.md)。
