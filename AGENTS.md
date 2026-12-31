# AGENTS.md — Multiagent Autoloop

> 通用工程纪律（分支、PR、审阅、合并、门禁、乔哈里对齐门、PRD/设计稿/DAG 通用流程、产物页、上下文纪律、安全红线）统一以 **NoMoTo 运行时注入** 与 **`~/AGENTS.md`（细则 `~/.agents/refs/*.md`）** 为准；本文件仅保留本项目独有信息与业务红线。

## 1. 项目目标与边界

本仓库是 Agent Autoloop v1.8.1 本地化运行环境的**控制面**，用于维护浏览器控制台、调度规则管理、事件链接入和调度事务契约。

- 调度会话可以在本项目中创建和管理。
- 被调度的具体需求、代码、测试和交付仍在各自项目的隔离工作区中执行。
- 不把目标项目的源码、数据库、密钥、真实提示词、运行状态或交付文件复制进本仓库。
- 不用本仓库的 Git 状态代表目标项目状态；每个目标项目独立提交、审阅和交付。
- 当前仓库不包含 Autoloop 上游完整内核。上游修复与本项目扩展分开提交，记录适用版本和行为差异，不静默改写上游语义。

## 2. 冷启动与需求契约

修改前先读 `README.md`、`docs/architecture.md`、`docs/scheduling-contract.md` 和相关测试。

新功能必须能回答：用户/场景、输入、输出、成功标准、失败行为、非目标和验收命令。信息不足时先补契约，不用产品猜测代替用户决策。

- 控制台功能修改通常拥有 `src/`、`public/` 与对应 `test/`。
- 调度行为修改先明确是控制台能力、运行时规则，还是目标项目实现；不得跨层顺手修改。
- 真实试点脚本只有在去除个人路径、真实项目配置和凭据，并具备独立测试后，才能作为通用模块入库。

### 目标项目的工程指引

使用 NoMoTo 调度的项目可以在自己的根 `AGENTS.md` 中，按任务链接仓库内的工程资料。每条写清触发条件、先读的文件和验证入口。例如，改支付回调前先读项目的支付接口契约和幂等回归用例，修改后运行对应测试。只引用项目实际维护的资料，并让链接和目标文件随同一提交进入工作区。

项目已采用 AWS FDE Delivery Kit 的 NoMoTo 工作区输出时，可以在根 `AGENTS.md` 加一条指引：“涉及本项目 AI 应用交付时，先读 `.nomoto/AGENTS.md`，再查阅本任务适用的技能与参考资料。” 权限、审批和发布依项目规则及控制台权限裁定执行。派发前确认引用及其目标文件都在派发使用的提交中，便于新会话或更换底层 Agent 后按同一入口查阅。

## 3. 模块边界

| 模块 | 拥有 | 不拥有 |
| --- | --- | --- |
| `src/config.mjs` | 外部运行目录、Hub 地址、服务端密钥和监听配置 | 浏览器配置、业务规则 |
| `src/hub.mjs` | Autoloop Hub 请求、超时和错误转换 | 路由级参数校验、任意 URL 代理 |
| `src/rules.mjs` | 规则表单转换、草稿校验和原子替换 | Agent 权限定义、目标项目执行 |
| `src/scheduling-session.mjs` | 本地 Codex/已登记 ACP 会话启动、模式核验、状态与关闭 | 浏览器直接启动进程、绕过控制台权限矩阵 |
| `src/ponytail-guide.mjs` | 开发/设计/审阅与上下文/工具调用纪律纯提示词契约（最小完备改动、复用阶梯、实证审阅与 P3 精简边界、跨平台上下文效率） | 运行时副作用、UI 开关、权限裁定、上游内核改写 |
| `src/session-permission.mjs` / `src/session-codex-home.mjs` | 按 kind 的权限裁定矩阵；会话专用 CODEX_HOME（强制 on-request） | 不继承用户全局 approval_policy，不信任提示词护栏 |
| `src/session-archive.mjs` | 调度会话写穿存档（console-sessions/）与继续提示词拼装 | ACP 进程恢复、会话业务逻辑 |
| `src/protected-push.mjs` | 文档级小修直推 main/master 的 git 证据核验（docs/** 与根 Markdown，fail closed） | 权限矩阵裁定、feature 分支推送放行 |
| `src/models.mjs` | 本机模型标签的只读发现与默认文案 | 模型计费推断、凭证采集 |
| `src/official-cost.mjs` | Codex 运行日志探针、按 OpenAI Standard API 文本 Token 官价估算并与 Hub 实报字段分离 | 实际 provider 账单、未观测的缓存写入/计费档位推断、Hub 数据写入 |
| `src/dag-tier.mjs` | DAG 节点成本优先分档（light/standard/heavy）、审阅与敏感节点底线、换打法升档、`platform-models.json` 开关只读与分档规则存在性检查 | 具体模型名、执行者映射（属 Hub 规则）、rules.json 写入 |
| `src/platform-probe.mjs` | 平台可用性实证探查：可执行文件解析与常见安装位置回退、多源证据链（CLI 状态 / provider 段 / 凭据与 env key 存在性 / ACP 握手、模型与模式元数据）、三级判定（verified/broken/unknown）、结果 TTL 缓存 | 凭据采集与登录动作、改写目标平台配置、模型目录发现、规则写入 |
| `src/platform-models.mjs` | 管理后台「平台与模型」：平台自动发现与可选模型只读发现、Antigravity 虚拟注册、全访问能力门控与持久化、三档模型/工作分配/会话档位校验、在状态锁内原子生成分档执行者与规则（含备份）、写 `platform-models.json` 与 `detour-policy.json` defaults、会话启动模型/权限模式 | 节点分档判定、频限绕行登记、会话工具权限裁定 |
| `src/serial-progress.mjs` | 串行编排状态文件（`*-serial.json`）读取、项目映射与进度计算 | 编排状态写入、节点计划定义 |
| `src/chain-closeout.mjs` | 串行链收口巡检（无模型）：完成链独占 cron 规则暂停（中台 pause）、链文件归档（`.done-<日期>` 后缀）、无限期暂停规则幽灵排队 run 的宽限取消与收口审计（`closeouts.jsonl`） | rules.json 编辑、编排状态写入、事件路由 |
| `src/dag-stall.mjs` | DAG 巡检（无模型）：读节点持续报错（`errorSince/errorCount`）、「等待人工决策」（`gated`）与「claimed 接单未回执」发现卡住；读控制器本轮 `progress` 把需要调度会话接手的变化（blocked/gated 与整条链完成）合并成一条 `scheduling.message` 唤醒调度会话，正常推进不叫醒（凭据去敏、按事件 ID 去重）；链终结时收尾「已被更高 attempt 取代且从未派出」的非终态孤儿 run | 节点推进与重试、修复动作本身、中台规则、claimed 存活 run 的处置 |
| `src/detour.mjs` | 频限绕行登记（`detours.json`）、冷却核实、rules.json 原子回归与状态锁（`withStateLock`，rules.mjs 表单保存共用） | 探测命令实现、Hub 事件、规则表单校验 |
| `src/design-baseline.mjs` | 可选设计清单、产物 hash、一次批准记录、创建前冻结字节与恢复演练、不可变 run 快照与 UI 节点合同子集校验 | 浏览器渲染、PRD 自由文本语义判定、执行授权、运行中重新批准 |
| `src/git-safe.mjs` | 控制器侧 hardened Git、无 clean/smudge filter 的 tree 构造与工作区恢复 | worker 可信 Git config、任意 hooks/filter/shell 执行 |
| `src/dag-mirror.mjs` | 控制器 owned mirror、可信 remote/base 快照与 remote URL 校验 | worker 可写项目 ref/config、任意 ext transport |
| `src/design-verify.mjs` | 从精确 commit 建临时只读 worktree、校验 verifier sha256，在净化子进程执行并用专用 fd+nonce 回传有上限结果 | PRD 语义、执行授权、任意 shell 命令、控制器进程内导入项目代码 |
| `src/design-publish.mjs` | product-spec 与设计摘要确认后在目标项目 `docs/<planId>` 分支提交 PRD、设计包并创建 PR（授权快照、幂等、临时 worktree） | HTTP 路由、merge、deploy/release、凭据 |
| `src/service-restart.mjs` | 控制台 / Hub 安全重启内核：操作互斥与幂等、维护锁、两源空闲门禁、显式 `force` 强制重启（跳过空闲门禁、中断清单写入操作记录，2026-12-07 主人授权）、用户 launchd/systemd 身份绑定、独立执行者交接与脱离证明、kickstart/restart、新进程身份 + 健康验证与有界恢复 | 版本切换与 plist/单元改写、bootout 目标服务、worker 单独重启 |
| `src/review-claim.mjs` | PR 审阅占位（PR 评论记录、服务器时间判先后、持有者校验与按审过提交合并） | 审阅结论判定、PR 创建、分级口径 |
| `src/server.mjs` | 本机 HTTP API、静态资源、安全校验和路由允许列表 | 调度业务状态存储 |
| `public/` | 状态展示、表单和交互 | 密钥、直接 Hub 访问、业务文件写入 |
| `scripts/` | 通用启动入口、`detour.mjs` 频限绕行 CLI、`review-claim.mjs` 审阅占位 CLI、`pr-review-register.mjs` 登记待审阅 PR CLI、`service-restart.mjs` 安全重启救援 CLI | 真实试点绝对路径或项目部署逻辑 |
| `test/` | 单元、集成和假 Hub 浏览器回归 | 真实模型调用、真实项目数据依赖 |

修改跨模块行为时，先写拥有该行为的边界测试。不要把目标项目的异常错误转移到控制台修补。

## 4. 调度会话与事件链

1. 调度方负责读取状态、失败原因和日志，推进任务并解决可自愈的本地配置、脚本、状态和规则问题。
2. 自愈后必须做最小验证，再恢复或重触发相应规则；不得靠反复唤醒模型空转。
3. 只有设计决策、业务含义、外部授权、凭据、部署目标、不可逆操作等门禁才向用户提问。
4. 部署、开发、审阅等可并行事件分支不得互为前提；部署结果不得阻塞开发调度。
5. 事件 `subject` 使用无空格的稳定 ASCII 标识；自然语言说明放 `summary`/`detail`。
6. 定时异常扫描优先无模型实现；发现异常后再按需唤醒调度 Agent，并对同一异常设置冷却。
7. 调度会话必须根据任务复杂度、失败成本和审阅风险派发最具性价比的模型；独立审阅优先可靠性，不能为省钱降低资金、数据或安全审阅质量。
8. 并行 worker 不共享可写工作目录；每个任务有独立分支/工作区和明确交付边界。
9. 重试纪律（2026-11-14 主人定）：同一任务的执行尝试（含首次执行与换打法后的再执行）累计满 3 次仍失败，必须改变打法——改派 Agent、换模型、拆小任务或改无模型脚本，禁止同一原因无限重试。每次再执行前必须先定位失败原因并修复或换打法，并在调度记录里写明失败原因与已尝试路径；所有替代方式穷尽仍失败的，按第 10 条升级给用户。
10. 升级纪律（强化第 3 条，2026-11-14 主人定，同日按主人产品经理口径收紧）：解决不掉的待处理任务必须回到调度会话向用户提问，覆盖两类：一是只有用户掌握的环境、key、凭据、授权；二是《升级给用户的最小门禁》中的产品决策——仅限产品功能、个人隐私、财务、对他人会造成误会影响的事件（清单与反模式见 docs/scheduling-contract.md，用户不懂也不应被要求权衡工程选项）。纯工程类问题（实现选型与方案对比、worktree 绑定与新开、模型无额度需更换、环境变量补齐、脚本与状态修复、依赖与本地配置等）由调度方自行决定、执行并担责，不得升级给用户，禁止把工程方案包装成选项卡片，禁止对同一工程问题反复生成卡片催人；按第 9 条穷尽替代方式仍失败的任务除外——此类任务挂起并升级给用户。
11. Worker 模型性价比（强化第 7 条，2026-11-14 主人定）：每次派发 worker 前按任务复杂度、失败成本和审阅风险选择最优性价比模型——简单分析、轮询、扫描用低成本模型；复杂开发与独立审阅用可靠模型；不为省钱降低资金、数据、安全审阅质量，也不对 trivial 任务使用明显过贵的模型。
12. 频限绕行与恢复（2026-11-15 主人定）：会话因模型频限被拦下时，调度方可以派发其他模型甚至迁移宿主平台继续推进，无需升级用户，也不计入重试纪律的失败次数；但必须记录被拦模型/宿主、拦下时间与频限证据，按冷却节奏做最小成本核实；核实恢复后回归正常派发规则——恢复原模型/宿主为默认，绕行不沉淀为新的派发偏好，长期未恢复则维持绕行并保留记录。
13. 会话沉淀闭环（2026-11-28 主人定）：调度/设计会话中主人拍板的事项（决策、否决、范围确认）当轮在项目台账（目标项目 `docs/fix-ledger.jsonl`）追加 `type=decision` 条目（写明决策出处 `decisionRef`，必要时更新既有条目），沉淀完成才算该轮闭环；跨项目可复用的协作模式教训走统一知识库 admission（`knowledge-admission` 流程）。责任在调度会话；worker 子会话不跑对齐门、不写台账，只消费沉淀结果，其修复交付由审阅/调度方在合并时登记 `fix` 条目。这是提示词纪律，不改变乔哈里技能的对齐门语义，不新增硬门禁；口径见 `docs/scheduling-contract.md` §16。

## 5. 控制台信息契约

- 总览保留“正在运行、等待重试、今日完成、待调度处理”四组，每组展示最近 5 条标题概要。
- 规则和执行条目显示实际发现的模型；未知时显示未配置或默认文案，不编造。
- 今日完成显示已上报费用；只有 Token 时显示 Token 与“费用未上报”；完全未上报时如实标注。
- “待调度处理”不等于“待用户处理”；只有真正需要用户决策的卡片才升级给用户。
- 已完结 DAG run 收进「已归档」，项目任务进度区只留在途 run（2026-11-30 主人定，与 App 端 2026-11-25 口径一致）。
- 上游文本用 `textContent` 等安全方式渲染，不拼接不可信 HTML。

## 6. 配置与安全

- 默认仅监听 `127.0.0.1`；不得在未加认证、HTTPS 和私网/VPN 或等价保护前暴露远程访问。
- `AGENT_AUTOLOOP_HOME` 指向仓库外的运行目录。`config.json`、`rules.json`、数据库、日志和密钥不得提交。
- Autoloop 密钥仅存在 Node 服务端，不进入浏览器、截图、测试快照或日志。
- 写操作保持 Host/Origin、自定义请求头、JSON 内容类型、ID 和路由允许列表校验。
- 测试使用临时目录、临时浏览器 profile 和假 Hub，不调用真实模型，不操作真实规则。
- 公开推送前检查完整暂存 diff 和文件清单；敏感信息若已进入历史，不得只靠后续删除宣称完成清理。
- 新建远端仓库默认私有，公开须主人明确授权。

## 7. 测试与完成证据

行为修改采用 RED → GREEN → Refactor：先写能复现缺陷或定义行为的测试，确认按预期失败，再最小实现。

```bash
npm test
npm run test:browser
```

- 本仓 macOS 的 `.worktrees/<任务名>` 开发、PR 审阅和返工先直接运行 `npm test`，入口会从匹配的 DAG 缓存克隆独立依赖。单跑 `node --test` 或浏览器测试前可执行 `node scripts/worktree-deps.mjs`。不要例行先跑 `npm ci` 或 `npm install`，它们会重建大文件。缓存缺失或依赖变化时才在自己的工作树独立安装，已有共享软链不得原地重装。CI、发布和主 checkout 的安装流程不变。
- 纯逻辑和 API 修改至少运行 `npm test`。
- UI、交互或安全响应头修改同时运行浏览器回归。
- CI 使用 Node.js 24 和 `npm ci`，不得依赖本机私有状态。
- 修复重复缺陷必须留下回归测试；不得只贴代码或口头宣称完成。
- 浏览器回归读写会被定时重建的元素时，用单个 `page.evaluate` 在页面内定位当前节点并完成操作；不用 locator 的 `boundingBox`/`evaluate`/`evaluateHandle`/`screenshot`/`scrollIntoViewIfNeeded`/`selectText`/`elementHandle(s)`（先定位、后执行，撞上 2 秒整块重建会读到已摘除节点）。确属有意时在同一行或紧邻上一行写 `// atomic-ok: <理由>`（跨行链式调用写在链首行、接收者行或 `.方法(` 行旁均可）。`test/browser-atomic-lint.test.mjs` 在 `npm test` 中守门。
- 完成汇报列出实际运行的命令、通过数量和仍未覆盖的边界。

## 8. Git、审阅与合并（本仓库特例）

- 通用分支/PR/审阅/合并纪律见 NoMoTo 运行时与 `~/AGENTS.md`（细则 `~/.agents/refs/pr-loop.md`）。
- 本仓库合并命令：`scripts/review-claim.mjs merge`（独立审阅 P0–P2 清零且验证绿后执行，禁止直推 `main`）。

## 9. 本机服务维护

维护 `127.0.0.1:50761` 前先用进程 cwd 和监听信息确认服务来源。源码合并不等于服务已切换；重启、切换运行目录或修改真实规则必须单独验证并明确汇报影响。

官方应用级中转服务器的部署拓扑、发布/回滚、只读巡检入口与日志诊断，统一从 [`docs/install/relay-operations.md`](docs/install/relay-operations.md) 查阅；开发 `vpn-service/` 或排查官方中转可用性前先读该手册。实例身份与认证方式按当前本机部署记录核实，不把 IP、账号或密钥写进通用文档。

脱离交互 shell 的重启/推送链（launchd、cron、nohup 等）调用 node 或 CLI 一律写绝对路径（先 `which node` 取值），脚本首步做 `command -v` 预检并 fail-loud 写日志；链执行后必须由存活会话核查结果日志再汇报，不得默认成功（2026-12-02 实证：launchd 环境无 node PATH，终验推送静默未发）。

## 10. 设计会话交付契约（2026-11-21 主人定）

设计会话（按 prd-guide 思路产出 PRD/spec 并拆解 DAG 的会话）中，**用户确认计划的那一刻，确认即同时授权「落盘」与「GitHub 登记」**。这两个动作是确认后的自动 follow-through，不得以任何门禁拦截或二次停等——包括但不限于：要求二次确认、能力登记/接入预检未完成、远端 Git 动作授权询问、设计稿门复核、对齐门隐藏区再次确认。此类动作在计划确认时即已获授权。**本豁免仅限落盘与登记两个动作，不覆盖后续实现代码的门禁（设计稿门等照常生效）。**

1. **落盘（立即）**：PRD/spec/issues 文档与 `docs/dag-plans/<plan>.json` 写入，并按 §8 文档级小修口径提交推送（仅限本仓库文档与计划文件，不涉及代码与规则配置）；文档状态字段同步改为已确认，禁止留下与实际不符的「待确认」。
   - **多节点计划必须含整合审阅节点**（2026-12-09 主人定）：业务节点 ≥2 的 DAG 必须带一个只读整合审阅节点（`id=integration-review` 或节点上 `integration_review: true`，`files` 为空、依赖全部业务节点）；单节点计划豁免。缺了会在控制台创建时被 `INTEGRATION_REVIEW_MISSING` 拒绝。
   - **改现有界面设计稿必须交付改动前/改动后对照**（2026-12-22 主人定）：新计划设计清单使用 `schema: 2`，每个 surface 必填 `change`（`modify` / `new`），`modify` 必带纳入 `artifacts` hash 的单文件对照 HTML（`comparisonPath`）并导出 ≤5MiB PDF 供控制台确认，缺对照按 `DESIGN_COMPARISON_MISSING` 拒绝。
2. **登记 GitHub 事项（立即）**：本仓库建 1 个 Epic Issue（正文链接 PRD/spec/issues 三文档与 DAG JSON）+ 每个 DAG 节点 1 个子 Issue（标题 `<节点id>：一句话`，正文含验收标准、依赖节点与 DAG JSON 链接）；节点交付后把 PR 号回写并关闭对应 Issue。

- 两项完成前，设计会话不得宣告交付完成，也不得让调度会话接手；**调度会话只读已落盘的 `docs/dag-plans/*.json` 与 GitHub Epic/issues，不读聊天记录**。
- 「同意」「按这个执行」「给我口令」等明确针对计划整体的口头/文字确认即视为计划确认，不需要任何表格或字段流转；确认后仍停等 = 违反本契约。
