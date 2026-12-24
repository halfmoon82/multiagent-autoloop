# Portable agent contract

This distribution is the control plane. Target project code, credentials and
runtime state remain in their own locations and are not part of this package.
Read README.md and the installation playbook before using the control plane.
Keep target project work in its own isolated workspace, test behavior changes,
and review changes independently before integration. Scheduling sessions inspect
failures and resolve ordinary engineering issues; product decisions and actions
requiring a person's credentials or consent remain with that person. Event
subjects are stable ASCII identifiers; human-readable details belong in the
summary. Treat reported status, independent review and business acceptance as
separate evidence.

Use the configured local runtime directory for state and credentials. Do not
expose the console remotely without authentication and transport protection.
Deployment, publication, external communication and credential changes require
their own authorization. A successful build or test is not business acceptance.

## 项目与权限

- 用户选中的项目就是会话主工作区：进程 cwd、ACP session、权限判断、继续和恢复须一致。历史扫描项目与新建项目使用同一绑定；目录失效时明确报错，禁止回退控制面。
- 普通、设计、调度会话遵守各自模式。用户确认设计后及时保存 PRD/spec/issues 和 DAG JSON，并按项目契约及已获授权登记事项。仅本地 Git 项目保存本地计划和开发产物；远端事项需要可用的项目远端及相应授权。不把工程接线缺失包装成需要用户重新派发的产品决策。
- 写出项目范围时等待原会话详情中的允许/拒绝卡。允许一次后续接原操作一次，拒绝不写；不重新执行已完成工作，不改成全局 full/never，不替用户答卡。会话关闭、打断或过期后不得复用旧许可。
- Codex / Claude 完全访问必须由控制台注入并核验会话级执行前许可桥，原生模式本身会跳过常规审批，不能单独启用。后台设置缺省开，显式关闭仅影响新会话；未批准设计保持只读。安装步骤及恢复见 session-wiring-guide.md §3，运行时能力值保持私有。
- 主备平台、精确模型、档位、provider 和自定义程序参数都来自用户保存的配置；不得自行静默替换。只读审阅者保持只读。

## 调度和工程恢复

- 调度会话先查状态、失败原因、日志和真实规则。实现任务交给隔离 worker；开发与独立审阅分开。每个并行任务用独立分支/worktree，禁止多个 worker 写同一个目录。
- 纯工程问题由调度方定位、自愈、最小验证后恢复；不要靠反复唤醒模型重试。同一任务累计三次失败必须换平台/模型、拆小或改脚本；穷尽替代方式仍失败才向用户说明已试路径。
- 仅产品功能、个人隐私、财务、会影响他人理解的业务决定，以及只有用户掌握的凭据、授权和环境信息需要用户决定。工程选型、规则补齐、路径修复和模型频限绕行不能反复生成决策卡。
- 频限绕行记录原平台/模型、证据和时间；按冷却节奏低成本核实，恢复后回归原选择。频限本身不计入实现失败次数。
- worker.capacity 是不同对象的总执行容量，缺省安装写入 4，保留已有有效显式值；同一会话顺序处理。控制台可见会话数、规则 parallel、DAG 槽位各自独立，父会话及其内部 worker 不重复计算用户会话数。
- DAG 创建前，目标项目基础及已启用分档的开发/审阅事件各有唯一接收者，且声明 dag.node.advance 回执出口。缺失或交叉订阅先修复接线。202 表示创建仍在进行，只查询状态，禁止重复创建。
- Hub 回执的 agent-autoloop 起止围栏必须各自独立占一行；events[].detail 是文字，结构化动作使用 JSON.stringify 后的 JSON 字符串，不能直接放对象。完整 dag.create 构造示例见 docs/install/session-wiring-guide.md；只发送已授权动作，格式修复不得重做业务。
- GitHub 核对优先使用可用 CLI/API；浏览器宿主不可用不代表网络或权限受限。网络失败不能证明 token 失效；保留原凭据，分别报告网络、认证和许可证据。

## 证据与交付

- 修改前明确成功/失败标准，行为修复先复现后实现，运行适用测试。提交只包含当前任务，检查差异及凭据/个人路径；采用项目规定的独立审阅与合并流程。
- 所有 worker 命令 cwd、临时文件和审阅 worktree 留在项目允许目录中。执行前核对真实工作区，不能以控制面 Git 状态代表目标项目。
- 取消、重跑、重试、回执及进度须按 DAG root 实例归属处理；旧实例消息不得推进新实例。
- 分别记录静态检查、假适配器、真实内核、真实平台、Web/App 和推送验收。测试绿、合并、发布、部署、业务验收是不同事实；未知保持未知。
- 公开安装及升级按 docs/install/playbook.md 与 docs/install/session-wiring-guide.md 执行。迁移先零写入预览，应用前停止服务并进入维护窗口；保留原文件备份，中断先恢复，不覆盖崩溃后新增修改。代码更新后须刷新服务并核对实际运行来源。
- 会话只按用户授权保存决定与交付记录；跨项目知识写入须单独获得语义批准，不把本文件当成写入私人知识库的许可。
