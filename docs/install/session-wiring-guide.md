# 正确接入会话与 DAG（新装、升级共用）

本文是安装 Agent 的操作教程，不只是验收清单。先完成 [playbook](playbook.md) 1.1–1.8；在本发布包根目录执行命令。运行配置放在包目录外，沿用已有 `AGENT_AUTOLOOP_HOME`，不要另建第二个 Hub。只使用用户选择且当前版本帮助已核实的平台。

从旧版升级至 v1.9.9 时，先阅读 [v1.9.9 升级说明](2026-12-08-v199-upgrade.md)：仅更新软件包或重启控制台不会让运行中的 Hub 自动加载新版后台 ACP 执行入口。

## 1. 输入从哪里来、哪些值不能猜

| 输入 | 权威来源 | 接线时的动作 |
| --- | --- | --- |
| 运行目录与 Hub 地址 | 已运行进程、既有 `config.json` | 沿用，不复制密钥，不把 Hub 当控制台 |
| 项目路径 | `/api/projects` 发现列表、用户选定项目 | 历史扫描项目与新建项目同一契约；失效即报工程错误，不回退安装包目录 |
| 原生 CLI、provider 与 argv | `rules.json.agents` 和用户已有 CLI 配置 | 保留原 CLI 与参数；计费启动器包装原执行程序 |
| 平台计费方式 | `platform-models.json` 中的 `billingByPlatform` | 沿用已保存的套餐或按量计费设置 |
| 主备、模型、三档、会话平台 | `platform-models.json` 与 `detour-policy.json` | 已有设置按选定配置验收；新装按 Playbook 1.8 保存经过真实探测的默认路由 |
| 事件来源与 worker | 上游 init 生成的 `config.json`、`rules.json` | 复用来源与 worker，不重新生成凭据 |
| 并发容量 | `config.json.worker.capacity` | 缺省持久化 4；已有显式有效正整数保持原值 |

先初始化，再合并 `selectedPlatforms`；预建空 `config.json` 会使上游 init 误判已安装。公开契约见包内 `docs/install/portable-agent-contract.md`；不要求读取原开发机的私人 AGENTS 或个人技能路径。

## 2. 执行链必须这样连

### 新装/升级的完整预览与应用命令

本版统一入口为 `scripts/migrate-session-wiring.mjs`。它替代手工组合旧 `configure-scheduling` 与插件编辑；不重新 init、不重新选择平台、不迁移凭据。尚无分档设置时，只有一个已登记可写平台的安装会沿用该平台创建不分档设置；主备相同表示没有备用，不做自绕行。已有完整角色政策则保留；新装先按 Playbook 1.8 由安装 Agent 保存默认分档。多平台升级缺少角色分配时，核验现有模型并确认后保存，再迁移。先在包根目录设置并核实：

```bash
export CONSOLE_DIR="$(pwd -P)"
export CONSOLE_URL="http://127.0.0.1:$AUTOLOOP_CONSOLE_PORT"
node scripts/migrate-session-wiring.mjs --root "$AGENT_AUTOLOOP_HOME" --console-dir "$CONSOLE_DIR" --console-url "$CONSOLE_URL" --dry-run
```

默认自动发现 `projectRoots`、`projectsRoot` 和已有规则指向的 Git 项目。只为诊断特定项目时可追加 `--project "<已验证项目绝对路径>"`；此参数限定本次项目清单，不能代替全项目升级。预览输出 JSON 的 `changed`、`projects`、`capacity` 和 `billingLaunchers`；`recoveryRequired: true` 表示先恢复未完成迁移。预览全程零写入。

`billingLaunchers.install` 列出待补装的平台。`billingLaunchers.skipped` 列出找不到可执行文件的执行者（`executable-not-found`）或 Windows 上跳过的平台（`unsupported-platform`）。修复 CLI 路径或安装后可再次预览。用户明确计费方式后可保存。计费方式未知时保留原状态，不影响默认模型验收。

应用前按 [维护 runbook](skills/configuring-runtime/runtime-lifecycle.md) 核验控制台与内核的监听 PID/cwd，完成私有备份和两源空闲检查；然后在已授权的维护窗口停止本安装的控制台、Hub 及 worker/自启监管。**不是只看到当前空闲就在线改配置**。保留暂停状态，停止方式从本机既有 launchd/systemd 单元取值，不猜服务名。确认无旧 worker 能继续接单后执行：

```bash
node scripts/migrate-session-wiring.mjs --root "$AGENT_AUTOLOOP_HOME" --console-dir "$CONSOLE_DIR" --console-url "$CONSOLE_URL" --maintenance
```

仍有活动频限绕行时预览和应用均拒绝，保持现有规则与绕行记录；按原冷却/核实流程恢复后再迁移，不为升级强行撤销绕行。程序在状态锁内检查上游规则草稿，保全原字节/模式并依次更新 `rules.json`、缺省容量、`detour-policy.json`、`plugins/console-acp/agent.ts`、`plugins/hub-acp/agent.ts` 与首次缺失的 `platform-models.json`；不把多个 rename 说成单次原子事务。成功返回 `restartRequired: true` 时恢复原服务启动方式，让新插件和容量生效。成功重入应 `changed: false`，不重复生成规则或备份。刷新服务后核对监听来源，运行本教程 §6 doctor，再做 §3–5 的真实验证。

应用会为已有计费设置、能找到 CLI 的原生 Codex / Claude 补装启动器，并更新规则中的执行程序。已有计费方式保持原值。回滚规则后，无引用的启动器文件留在运行目录中，重试时可复用。

如果中断留下 `.session-wiring-transaction.json` 或维护标记，保持服务停止，先恢复原文件：

```bash
node scripts/migrate-session-wiring.mjs --root "$AGENT_AUTOLOOP_HOME" --console-dir "$CONSOLE_DIR" --console-url "$CONSOLE_URL" --maintenance --recover
node scripts/migrate-session-wiring.mjs --root "$AGENT_AUTOLOOP_HOME" --console-dir "$CONSOLE_DIR" --console-url "$CONSOLE_URL" --dry-run
```

恢复遇到 `recovery conflict` 说明文件已被其他操作改过：保留私有日志和当前文件，工程方比较后恢复，不覆盖他人改动、不把部分接线重新上线。`.session-wiring-backup-*.json` 含旧配置与可能的密钥，保持私有，不贴聊天、不提交。成功迁移后的整批回滚按维护备份恢复代码/配置/插件/绑定；无需数据库迁移时不回滚数据库，避免丢失新事件。

| 失败输出类别 | 具体修复 |
| --- | --- |
| live service / up.pid still alive | 查已核实的服务/worker 与监管，停止后重试；不杀未知 PID、不删除活 pid 文件 |
| 主备角色、事件来源或 worker 未登记 | 回到 playbook1.4/1.6/1.8 补本机登记，保留原主备和凭据，再预览 |
| 接收者/订阅冲突、规则名称冲突 | 读出冲突规则及通配范围，明确归属再修复；不直接删自定义规则 |
| capacity 非法显式值 | 查配置来源修复成用户原意的有效正整数；缺省才填4，不静默覆盖 |
| upstream check 失败 | 保留原活文件，修正草稿所报字段，再运行同一入口；不跳过 check |

### 预期配置与运行契约

普通/设计会话直接使用所选项目；调度消息通过 Hub 生命周期接单，受控 ACP 执行器在 Hub 后台轮次中运行，不创建控制台普通会话。执行器引用已登记的原平台，不复制或重写 provider 配置。规则 `cwd` 即使是安装目录，也**不能**被当成会话项目：`scheduling.message` 的项目来自事件中已验证的 `project`，DAG 开发/审阅来自该次节点事件的独立 `worktree`。不允许用提示词里的“记得切目录”代替实际绑定。

需要同时存在以下消费者：

1. `scheduling.message` → 已选调度主/备的受控桥接执行者；保留 resume 和 Hub 回执。
2. `sched.command` → 当前包的 `scripts/sched-action.mjs`，不是模型执行者。
3. 对每个已发现/新建项目，`dag.<项目slug>.dev` 与 `dag.<项目slug>.review` → 已选开发和独立审阅执行者。
4. 分档开启时具备 dev 的 light、standard、heavy 以及 review 的 standard、heavy 事件路由（审阅最低 standard）；事件名使用程序的 `dagEventType`，不手工拼截短值。

每个实际事件必须只有一个接收者。`dag.*` 与精确项目路由重叠会重复派发；不要为“补齐”直接叠加规则，也不要自动删除用户自定义规则。发现零/多接收者先修接线，不创建一个永远排队的 DAG。不同项目同 basename 的事件冲突同样要先解决。新增项目、后台保存平台/模型或切换分档后，重新验证本节。

Codex/Claude 保留原生 program 与固定参数，由 ACP 适配器把会话项目、模型和许可请求传入；WorkBuddy/CodeBuddy 开发模板保留 edit/default，审计保留 acp/read/plan。新生成的受控轮次由 `hub-acp` 加载原平台，而不是复用控制台普通会话。Antigravity 沿用已验证的 `agy acp`。Gemini/OpenCode/Qwen 若本版目录仍标 `adapter: none`，只算 Hub 单轮命令能力，不能宣称持续会话已接好；bootstrap 路径按 playbook 七平台表执行。

## 3. 工作区与跨区许可怎么验

### Codex / Claude 完全访问的正确接入

在管理后台「平台与模型」保存 Codex、Claude Code 的完全访问开关；缺省开启，显式关闭持久保存。不要向 `rules.json` 添加 `--yolo`、`--dangerously-skip-permissions` 或 `approval_policy=never`。控制台使用原生 ACP 模式，并注入随包分发的 `scripts/native-permission-hook.mjs`：每个工具执行前，经独立本机许可连接回到同一会话的权限矩阵和审计。Codex 的 SessionFlags hooks 须按当前 hash 核验并信任；Claude 使用会话级 settings 注入，不能靠用户全局 hooks。未批准设计保持 read-only/plan，批准后才切换；回执修复不开放工具。Hub 调度桥使用原平台同一设置，不新增全局授权。

先用当前受控权限或用户已有配置验收基础会话与工作区内开发。用户选择完全访问时，按以下操作验收许可桥与完全访问功能：

1. 从完整发布包运行 `npm ci`；核对两个原生适配器与许可 hook 文件实际存在，所选原生 CLI 的 `--version` 可执行。
2. 沿用 1.4/1.6 登记的原生 `use`、绝对 `program`、provider 和固定 argv；在后台保存开关与既有主备。读取 `GET /api/admin/platform-models`，核对相应行的 `fullAccess.supported/enabled`，不能只看按钮。
3. 以可丢弃项目新建普通会话，验证区内、区外写入都直接执行、不出卡；需要同时验收受控模式时，关闭开关后另建会话，确认回到 workspace-write/default，再验证本节的跨区允许/拒绝卡。验收结束后恢复用户选择的开关。旧会话不受开关即时改写。
4. 新建设计会话：完全访问下计划未批准时仍是平台原生 Plan Mode，但联网、MCP、计划文件等工具不被控制台拦截、不出卡；关闭完全访问时验证计划未批准零写入。批准后验证落盘。再从真实 Hub 调度消息验证父会话卡与原操作续接。
5. 如果报告「许可桥未加载/未能核验」，保留失败日志：核对 CLI/适配器版本、完整包和原生程序登记，修复后重建会话。Claude 必须在初始化阶段收到本会话的 SessionStart 认证回连；组织托管策略屏蔽 hooks 时不会开启 bypass 或发送提示词。不能改全局 never、关闭 hooks 或替用户自动答卡；无法核验完全访问时关闭该平台开关，保留受控安全模式，并如实标记尚未验收。

运行目录中每会话生成的许可连接资料含随机能力值，只用于本机子进程；不读出、不贴聊天、不提交。会话关闭撤销连接；同一原操作的许可不授权另一个请求。

完全访问移除了平台文件沙箱，行为与原生 Agent 的完全访问一致：开启后不出任何确认卡（2026-12-05 起），shell 命令、区外编辑、受保护分支直推等原本会出卡的请求一律直接放行；强推、删除远端分支等硬拒绝仍然拒绝。需要确认卡或工作区约束的安装请关闭完全访问，让平台工作区沙箱与权限矩阵接管；不要为消卡绕过许可桥。

在已登记的本地验收项目新建普通、设计、调度会话；升级时还应抽查已有项目。核对实际进程 cwd、ACP session cwd、权限判断和恢复记录均绑定该项目。项目移动、删除、别名变化时必须明确失败或重新验证，不能默默落回控制面。worker 开发使用独立 worktree；全部命令 cwd 和临时文件落在工作区内。

用专门的可丢弃项目和文件，经用户同意、在**关闭完全访问**的会话里执行跨区试写：绝对路径、越区命令 cwd、指向区外的符号链接各测一次。预期不是“重新派发”，而是原会话详情出现同一请求的允许/拒绝卡。

- 允许：恢复原操作并只写入一次，不自动重发整轮；一次许可不变成永久全局授权。
- 拒绝：零写入；关闭、取消、重启后的旧卡不能让旧操作迟到执行。
- 调度子会话：卡归属可追溯到父调度会话；Web 与 App 答复同一请求，状态一致。
- 已绑定并配置通知的 App：收到推送且跳到对应会话卡；未配置或发送失败如实显示，不阻断网页答复。

不能用 `full/never`、`--yolo`、`--dangerously-skip-permissions`、全局 trusted paths 或自动批准来让试验变绿。静态规则和假 ACP 通过不能代替实际平台及 App 证据。

## 4. 容量、排队与正式创建

下文的自动代码交付需要已连接 GitHub 的验收仓库，包含工作分支、PR 和独立审阅。仅本地 Git 安装按 Playbook 1.9 验收会话、本地提交和 Hub 派发，单列 PR 链为未启用。

`worker.capacity` 是 worker 同时承接的不同对象总数，不是同一会话可同时处理的轮次；同一会话保持顺序。规则 `parallel`、控制台会话数量上限、DAG 槽位数各有边界，不能互相代替。用在线 worker 状态核对加载的容量；验收默认容量的并行行为时，用四个独立、可回收对象确认能并行、第五等待。用户已有容量如 2 或 8 则按该值验，不擅改为 4。

调度会话先读取本机 `GET /api/dag-plan` 的 `planDigest` 与 `allowedActions`，在既有执行授权内以正式回执 `sched.command` 的 `dag.create` 创建；没有同名 MCP 工具不等于没有入口。返回 202 是后台受理：只查询 creations/run 状态，不重复创建。取消/完成后同计划再次运行，要核对新的 rootRunId、节点、重试、旧回执、取消和进度均隔离。

**回执传输格式**：agent-autoloop 开始和结束代码围栏必须各自独立占一行；`events[].detail` 是文字，结构化动作须先 `JSON.stringify(action)`，不能直接嵌入对象。以下代码展示回执数据的构造方式（变量必须来自实际读取且已授权的当前计划，不使用占位符派发）：

```js
const action = { action: "dag.create", project, planId, planDigest, confirmedActionIds };
const receipt = { events: [{ id: stableEventId, type: "sched.command",
  subject: planId, detail: JSON.stringify(action) }] };
// 将 JSON.stringify(receipt) 放在独立起止行的 agent-autoloop 代码块中返回。
```

不要把未触发调度动作当成已创建成功：核对动作回执、唯一 root 和首节点领取。回执格式错误时只修复回执，不重做已完成的业务；已受理的创建只查状态。

## 5. 网络、浏览器、Git 与凭据分开诊断

GitHub 状态核对优先已授权可用的 `gh`/Git/API。桌面浏览器宿主不可用不是 GitHub 操作的前置阻塞，也不自动代表权限限制。先记录无敏感正文的错误类别，再选择恢复路径：

| 证据 | 归因与动作 |
| --- | --- |
| DNS、连接、TLS 或超时 | 网络链路未核实；无网络时 `gh auth status` 失败不能证明 token 失效 |
| 浏览器宿主/入口断开 | 仅浏览器能力不可用；继续可用 CLI/API，不要求用户恢复不需要的浏览器 |
| CLI 找不到登录存储、环境缺失 | 凭据不可达或宿主环境不同；不打印凭据，不自动注销/换 key |
| 远端明确 401/认证拒绝 | 记录状态与端点类别，需本人登录时才交回本人 |
| 沙箱/权限拒绝、许可后仍拒绝 | 检查许可传递与 cwd，不包装成用户产品决策；原卡允许后应续接原操作 |

最小能力验证要包含允许范围内的 loopback 计划读取、GitHub 只读 API，以及专用工作区的 fetch/worktree/commit 元数据操作。不以 workspace-write 启动成功代替这些实证，不为测试修改真实业务项目。远端写动作及发布/部署遵守各自授权。

## 6. 最终验收与失败恢复

```bash
node scripts/doctor.mjs --phase local --json
```

必须同时检查 `worker-capacity`、`scheduling-route`、`dag-routes`、所选平台和项目；只看到产品首页或一条调度回复不算安装可派发。doctor 是只读静态/可达性检查，不能证明在线暂停状态、真实模型/额度、跨区续接、推送和容量调度已通过。记录实际命令、通过数量和未执行边界。

升级先备份并留存迁移日志，进入维护窗口停止新接单；按 §2 的完整预览/应用/恢复命令执行。恢复完成保留原有暂停状态，不能把升级前用户主动暂停的规则一律 resume。工具缺失或参数与本教程不符即发布缺陷，不让安装 Agent 自己拼手工修复脚本。

真实控制台公网路由开启前先验证 Access 默认拒绝保护；控制台产品从仓库 `v*` release 下载，App 从 `app-v*` release 下载。升级完成还须从实际 tarball 解压、`npm ci`、假 Hub 启动确认完整依赖和 mobile 资源；不要拿源码目录的测试替代发布包验收。
