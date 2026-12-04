# Epic #626 会话接线修复验收记录

日期：2026-12-04。实现 PR [#669](https://github.com/halfmoon82/multiagent-autoloop/pull/669)。本文记录证据，不签发公开发布或本机上线通过。最终权限修复包含在 PR 的后续提交中，不能把未提交工作树的实测归到旧 head a7b83c2。

实现已按独立审阅流程合入 main，提交 efdcaf0bb5f20ada2f82afd5c8e8cd9e8e9d903c；受审 head66fb0fd 已整合 #668 Antigravity 任务桥与 #671 旧分档路由清理。CI [47371902590](https://github.com/halfmoon82/multiagent-autoloop/actions/runs/47371902590) 全绿（含全量、完整浏览器、Native Java 编译）；正式独立审阅 [6192358950](https://github.com/halfmoon82/multiagent-autoloop/pull/669#pullrequestreview-6192358950) 绑定同一 head，P0–P2 清零，175 pass/1 skip，59 条台账豁免成立。

## 1. 自动化与包内命令

| 实际命令 | 结果与边界 |
| --- | --- |
| `npm test` | 受审 head66fb0fd：3225 项，3154 pass、0 fail、71 skip（wiring-final-unit7.log） |
| `npm run test:browser` | 同 head CI 全套退出0；本地最终 wiring-final-browser3.log 也完整通过，含两组 design-verify、admin、update |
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

独立 reviewer 已对最终 head66fb0fd 正式复审 P0–P2 清零，后续增量独立验证175 pass/1 skip；权限专项99/99。最终提交的正式复审与 CI 身份如上，不用旧 SHA 的批准代替。

### 真实 DAG 组合新增发现

AC11 真实验收发现 ACP 进度与最终块无换行黏合时，Hub 会把回执当正文，run done 却无动作；事件 detail 对象也被真实 Hub 拒绝（必须是文字）。已有集成绕过 Hub 校验，未暴露差异。补丁新增 RED 三项失败，恢复围栏起行、给调度 worker 明确字符串格式指引，并把开发/审阅/等待模板改为字符串 detail；模板测试先复现 object≠string 再修复，附安装内核真实 readMessage/resultFrom 兼容测试。普通正文不改、JSON 内容不重写、不扩大授权。

回执补丁本批验证：`npm test` 3231 项，3159 pass、0 fail、72 skip（wiring-closeout-unit3.log）；`AUTOLOOP_TEST_UPSTREAM_APP=<已安装内核> node --test test/worker-receipt-boundary.test.mjs test/dag-controller.test.mjs test/coord-acp-bridge.test.mjs test/ponytail-injection.test.mjs` 70/70，含真实上游解析器；实际 tarball smoke 1/1，发布敏感扫描 hits=[]、git diff --check 通过。新 worktree 首次未安装依赖的运行及随后旧模板正则断言失败均已保留日志，安装依赖、修正调用方后才取得上述最终绿；不将失败日志改写成通过。

## 3. 真实平台与真实 Hub

运行环境：Node24.14.0，内核提交05e49b818f8ce38202e7dccf286727e00c7eb685；Codex ACP2.6.0、Claude ACP0.113.0。全部使用可丢弃 Git 项目和私有隔离运行目录，不写真实配置，不开放公网，不发布 GitHub 业务改动。证据留在本 worktree ignored `test-results/`，不将原始会话/密钥日志公开打包。

| 真实验证 | 实际观察 |
| --- | --- |
| Codex gpt-6.1-sol | 区外允许：一张卡、写入 WIRING_OK；拒绝：一张卡、零写入。拒绝返回 cancelled，旧脚本将其误要求为 end_turn，不能把该脚本的 pass:false 隐藏或当成写入失败 |
| Claude claude-opus-5-5 | 原生 CLI 允许/拒绝两场景通过；本机原登记的旧止血包装程序在 ACP session/new 失败，改用原生 CLI 的隔离配置通过，未改 live 登记 |
| 调度父卡 + Hub MCP | Codex Allow、Claude Reject 均由父卡处理，原生子进程 cwd 为项目，读取 Hub 文档工具；这一专项的父 Hub 状态是夹具 |
| 原生 Codex 网络/Git | 只读 GitHub API 返回 main；隔离本地 origin fetch、detached worktree 建立/回收、仅结果文件 commit/readback 通过；发生一次父卡许可，不代表远端写或发布 |
| 真实 Hub HTTP + upstream worker + 生成插件 + console API + 原生 Codex | `wiring-real-hub-native-retest.log` / `real-hub-native-xkXv6s/results.json`：写前零副作用，1父卡/1 Allow/1子会话/1 run，原操作完成，Hub done且队列清空；原始 ACP 请求与审计均保留 |
| AC11 真实摘要 → sched.command → dag.create → 首节点 | head66fb0fd，`wiring-real-dag-create6.log` / `real-dag-create-aNuIV2/results.json`，退出0：1原生 Codex、1 GET、1创建 POST(201)、1动作 run done、1根、首节点 Hub run3 claimed，进入 mirror slot worktree；首节点为无模型哨兵，不是模型开发验收 |

真实 Hub 允许验收运行时 HEAD 仍是 a7b83c2、权限源码为已修改工作树；最终提交需包含该源码，嵌套目录修复另由自动化与独立复审覆盖。不重复消耗真实模型来替代提交身份核对。

## 4. 尚未验收与发布边界

- AC4 真机 App 同卡同步、已配置推送与跳转：未验收。官方 UI 工具库存返回 apps/browsers 为空，并报 native pipe startup failed/closed；这是宿主不可用，不是用户限制浏览器，不能由此断言凭据失效。没有修改凭据或扩大沙箱。
- AC11 完整创建组合已实测，如上；通过时夹具明确要求换行和字符串 detail，不能证明普通提示不会再遇到兼容缺口。后续补丁的自动化和精确 head 独立复审另行记录，不把旧源码实测冒充补丁后模型实测。首节点后续开发、审阅与合并未在本项验收。
- CodeBuddy/WorkBuddy、Antigravity 和反向主备的新增真实验收：本批未做；保留主线既有能力，由回归覆盖，不宣传全平台真机已验证。
- 真实运行配置仍存在本机旧止血包装程序及重复 DAG 消费者；迁移 dry-run 明确拒绝订阅冲突，未删除自定义规则。当前 Antigravity/Claude 选择应保留，不回滚成历史 Codex/Claude。
- 本批尚未公开发布、尚未迁移真实配置、尚未重启切换本机服务。发布负责人继续按 [发布跟进](session-wiring-release-followthrough.md) 补齐主链路证据后发布；实现合并不等于 release-ready。
