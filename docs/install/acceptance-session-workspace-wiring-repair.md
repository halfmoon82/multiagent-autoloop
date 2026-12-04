# Epic #626 会话接线修复验收记录

日期：2026-12-04。实现 PR [#669](https://github.com/halfmoon82/multiagent-autoloop/pull/669)。本文记录证据，不签发公开发布或本机上线通过。最终权限修复包含在 PR 的后续提交中，不能把未提交工作树的实测归到旧 head a7b83c2。

## 1. 自动化与包内命令

| 实际命令 | 结果与边界 |
| --- | --- |
| `npm test` | 含重定向和嵌套目录增量的最终源码：3221 项，3150 pass、0 fail、71 skip（wiring-final-unit6.log） |
| `npm run test:browser` | 退出0；overview/mobile/session、DAG、archive、design-verify（7+3 checks）、admin、update 全套通过 |
| `node test/browser.spec.mjs` | 权限改动后退出0；会话卡、移动页面、扫码、消息窗口通过；不是真机 App 验收 |
| `node --test test/session-command-workspace.test.mjs test/session-permission-push.test.mjs test/session-permission-matrix.test.mjs test/permission-continuation.test.mjs` | 99/99；含 Codex/Claude/ACP 的区外编辑、cwd、symlink、重定向允许/拒绝、单次副作用及生命周期 |
| `node --test test/release-runtime-smoke.test.mjs` | 实际 tarball smoke 1/1；解压后 npm ci、服务/通知模块导入、假 Hub API、mobile 静态资源和便携必读契约 |
| `AUTOLOOP_TEST_UPSTREAM_APP=<已核实内核目录> node --test test/upstream-wiring.test.mjs` | 1/1；真实内核/worker/进程，capacity4、第五等待、同对象串行；任务进程为无模型 sentinel |
| `git diff --check` | 通过；最终暂存差异另行核对 |

包内 CLI 另以 ignored `test-results/wiring-tarball-migration.mjs` 验收：从实际 tarball 解压并 npm ci，不导入开发 checkout 模块；使用已安装上游内核执行真实 `check`。两场景均完成教程的 dry-run → maintenance → maintenance：

- 单平台无设置的新装：缺省容量4，首次生成不分档设置，DAG dev/review 恰好一个消费者。
- 旧发布目录已删除的升级：调度 cwd、sched-action 程序迁到新包；保留显式容量7、自定义提示词与 parallel；二次应用 changed=false。

这是隔离运行目录与实际发布包/内核命令验收，不代表已把真实用户运行配置迁移或服务切换。

## 2. RED → GREEN 与独立审阅

除项目绑定、路由、root 隔离和崩溃恢复回归外，真实模型联测发现了两条权限缺陷并补测：

1. `printf ... > <区外路径>` 的 cwd 虽在项目内，但写目标曾被 tokenizer 丢弃；RED 显示未出卡，修复后按目标 realpath 判定。完整命令用于裁定，不再先截断为400字符；审计展示仍有长度上限。
2. `cd ../outside && bash -c 'printf ok > result.txt'` 曾在内层使用旧 cwd；RED 复现后将目录变化状态传入 shell/eval。三组嵌套用例均要求原卡确认。

区内字面目标、引号中的 `>`、fd 复制 `2>&1` 保持原行为；强推仍硬拒绝，跨区重定向不能搭文档直推 main 的预授权。动态/无法静态确认的重定向范围保守出卡，不变成全局访问授权。

独立 reviewer 已在 a7b83c2 正式复审 P0–P2 清零；上述后续增量只读复审39/39，未发现新增 P0–P2。最终提交的正式复审与 CI 身份在 PR 更新，不用旧 SHA 的批准代替。

## 3. 真实平台与真实 Hub

运行环境：Node24.14.0，内核提交05e49b818f8ce38202e7dccf286727e00c7eb685；Codex ACP2.6.0、Claude ACP0.113.0。全部使用可丢弃 Git 项目和私有隔离运行目录，不写真实配置，不开放公网，不发布 GitHub 业务改动。证据留在本 worktree ignored `test-results/`，不将原始会话/密钥日志公开打包。

| 真实验证 | 实际观察 |
| --- | --- |
| Codex gpt-6.1-sol | 区外允许：一张卡、写入 WIRING_OK；拒绝：一张卡、零写入。拒绝返回 cancelled，旧脚本将其误要求为 end_turn，不能把该脚本的 pass:false 隐藏或当成写入失败 |
| Claude claude-opus-5-5 | 原生 CLI 允许/拒绝两场景通过；本机原登记的旧止血包装程序在 ACP session/new 失败，改用原生 CLI 的隔离配置通过，未改 live 登记 |
| 调度父卡 + Hub MCP | Codex Allow、Claude Reject 均由父卡处理，原生子进程 cwd 为项目，读取 Hub 文档工具；这一专项的父 Hub 状态是夹具 |
| 原生 Codex 网络/Git | 只读 GitHub API 返回 main；隔离本地 origin fetch、detached worktree 建立/回收、仅结果文件 commit/readback 通过；发生一次父卡许可，不代表远端写或发布 |
| 真实 Hub HTTP + upstream worker + 生成插件 + console API + 原生 Codex | `wiring-real-hub-native-retest.log` / `real-hub-native-xkXv6s/results.json`：写前零副作用，1父卡/1 Allow/1子会话/1 run，原操作完成，Hub done且队列清空；原始 ACP 请求与审计均保留 |

真实 Hub 允许验收运行时 HEAD 仍是 a7b83c2、权限源码为已修改工作树；最终提交需包含该源码，嵌套目录修复另由自动化与独立复审覆盖。不重复消耗真实模型来替代提交身份核对。

## 4. 尚未验收与发布边界

- AC4 真机 App 同卡同步、已配置推送与跳转：未验收。官方 UI 工具库存返回 apps/browsers 为空，并报 native pipe startup failed/closed；这是宿主不可用，不是用户限制浏览器，不能由此断言凭据失效。没有修改凭据或扩大沙箱。
- AC11 真实模型读取计划摘要 → 回执 sched.command/dag.create → 唯一首节点领取：组件/假 ACP 集成已通过，真实 Hub+原生模型权限链已通过，但完整创建组合尚未实测，不能合并两类证据后称其通过。
- CodeBuddy/WorkBuddy、Antigravity 和反向主备的新增真实验收：本批未做；保留主线既有能力，由回归覆盖，不宣传全平台真机已验证。
- 真实运行配置仍存在本机旧止血包装程序及重复 DAG 消费者；迁移 dry-run 明确拒绝订阅冲突，未删除自定义规则。当前 Antigravity/Claude 选择应保留，不回滚成历史 Codex/Claude。
- 本批尚未公开发布、尚未迁移真实配置、尚未重启切换本机服务。发布负责人继续按 [发布跟进](session-wiring-release-followthrough.md) 补齐主链路证据后发布；实现合并不等于 release-ready。
