# v1.6.0 安装与发布补充审计

日期：2026-12-04。状态：已确认缺口，未修复声明。承接 [Epic #626](https://github.com/halfmoon82/multiagent-autoloop/issues/626) 与 [修复版发布跟进](session-wiring-release-followthrough.md)。

本批沿公开资产、新装顺序、平台引导、本机自检、公网暴露和调度文档读取检查。没有真实公网开通、凭据变更、模型调用或生产写入；不代表整本 Playbook 已全面审计。既有工作区/权限链、DAG 规则与容量缺口不重复计数。

## 1. 发布包缺少启动必需模块（发布阻断）

- 事实：公开 `v1.6.0` 的 `multiagent-autoloop-1.6.0.tar.gz` 共 150 个 manifest 文件，`mobile/` 文件数为 0；下载 SHA-256 与发布资产一致：`bd13879099e301fd1c9954c0d3376669291b95157b2b7328fe71f9541d1f83ff`。
- 复现：解压公开资产后导入 `src/server.mjs`，报 `ERR_MODULE_NOT_FOUND`，缺 `mobile/src/features/device-sync/index.mjs`；导入 `src/notifier.mjs`，同样缺通知模块。运行于包外提供依赖也不能补回缺失的相对源码。
- 根因：[scripts/release.mjs](https://github.com/halfmoon82/multiagent-autoloop/blob/v1.6.0/scripts/release.mjs#L26) 的白名单没有 `mobile/`；[device-auth.mjs](https://github.com/halfmoon82/multiagent-autoloop/blob/v1.6.0/src/device-auth.mjs#L7)、[notifier.mjs](https://github.com/halfmoon82/multiagent-autoloop/blob/v1.6.0/src/notifier.mjs#L8) 与 push-dispatch 的服务端导入依赖其中模块。源码 checkout 运行正常会掩盖此问题。
- 修复验收：包内包含服务端依赖闭包及承诺提供的移动静态资源；对真实 tarball 解压、安装后运行入口 smoke，使用假 Hub 和隔离配置得到可读 API。不能只核对 manifest 文件名或在源码树跑测试。

## 2. 保存平台选择会阻断首次初始化（发布阻断）

- 事实：[Playbook 1.1a](playbook.md#11a-选择-cli-平台) 要求立即在 `config.json` 保存 `selectedPlatforms`；后续 1.4 以该文件存在为由跳过 `init`，同段又明确禁止初始化前手写该文件。
- 复现：在私有隔离 fixture 仅写 `selectedPlatforms`，运行已安装上游 `init --no-service`，退出 1 并报“已经装过了”。源码 `cli/main.ts` 的 `init` 首先检查配置文件存在，不核实是否已完整初始化。没有创建凭据或服务。
- 影响：干净用户可能缺 url、owner、source、worker 和起步规则，随后被错误引导到手工补密钥；开发机已有完整配置不会暴露。
- 修复验收：平台选择先保存于安装流程内存/安全暂存，在上游成功初始化后合并；存在半初始化配置时明确恢复策略，不能覆盖用户凭据。测试必须按文档完整顺序从空目录执行。

## 3. 公网隧道先于 Access 保护启动（发布阻断）

- 事实：Playbook 2.1 先启用 publicHost，2.3 绑定 DNS、前台试跑隧道并安装常驻，2.4 才配置 Access；2.4 自身承认无 Access 时任何人可打开控制台。
- 最小证据：只在 loopback 起隔离假控制台，配置 publicHost，对 `/api/scheduling-sessions` 发送无认证的对应 Host 请求，返回 HTTP 200。没有开真实隧道、没有使用真实项目或会话。
- 影响：从 2.3 隧道连通直到 2.4 策略生效存在未保护窗口；安装在两步之间中断会持续暴露。仅要求“暂不告诉用户已可用”不会关闭访问。
- 修复验收：先建立默认拒绝的保护，再允许隧道路由到真实控制台；中途失败保持拒绝。验证必须能区别 Access 登录拒绝、错误路由 404 和其他服务，而不只判断“不是 2xx”。

## 4. doctor 把错误服务判为控制台可达

- 复现：给 `runDoctor` 注入 HTTP 200、302、401、404 响应，`console-reachable` 四种全部为 pass。[src/doctor.mjs](https://github.com/halfmoon82/multiagent-autoloop/blob/v1.6.0/src/doctor.mjs#L56) 仅判断 `<500`。
- 影响：1.7 依据该检查跳过启动，可能沿用错误端口、旧进程或未授权服务；根页面可达也不能证明 Hub 凭据、API 和当前发布来源正确。
- 修复验收：识别本产品及预期 API/版本，核验 Hub 连接与来源；401/404/重定向、假 HTTP 200 均不能宣称就绪。与 #631 的 doctor 改进合并验证。

## 5. 六平台选择与内核引导未接齐

- 事实：1.1a 允许只选 CodeBuddy、Gemini、OpenCode 或 Qwen，并要求只安装所选平台；1.4 却直接执行无平台参数的上游 `init`。当前上游 `agentsToUse` 默认只发现 Claude/Codex，替代入口是 `--command`，本教程没有给出与所选平台相符的引导与后续替换流程。
- 对照：在无配置的隔离目录运行 `init --no-service --agent gemini`，退出 1 并要求安装 Claude/Codex 或显式 command；只产生空运行目录，无凭据/服务。本结果证明初始化选择器未接 Gemini，不是 Gemini 模型能力或登录失败证据。
- 影响：只使用其他四平台的干净用户不能按本教程完成初始化，不能以要求其额外安装未选平台作为修复。
- 修复验收：每种宣称支持的平台提供经验证的 bootstrap 与正式登记命令；初始化前后的执行者、权限与模型保持选择一致。失败说明应指出实际接线缺口，不归因为用户未登录。

## 6. 必读文档未入包，且读取工具拒绝现有文档

- 事实：公开包没有 `AGENTS.md`、`docs/architecture.md`、`docs/scheduling-contract.md`、`docs/setup.md`；安装与调度提示词仍引用这些材料。
- 独立复现：完整源码中的 `resolveConsoleDoc` 同样拒读 `AGENTS.md`（19,652 字节）与调度契约（44,438 字节），而架构文件可读。工具上限是 16,384 字节；报错为“不存在、不是普通文件或超过上限”，没有分页/分节入口。提示词却要求派发前必读。
- 修复验收：发布安全的必要控制面契约与文档引用闭包；支持有界分页/分节或等价可读契约，使 Agent 能读完必读内容，并明确拒绝原因。不能要求外部用户去开发机寻找这些文件。

## 附加文档偏差与已有独立工作

- APK 指引仍称在“获取本发布包的同一页面”下载 APK，实际控制台 `v1.6.0` 只有 tarball/校验文件，APK 在 `app-v1.6.0`；manifest 的 APK 状态为 pending、无校验值。教程应给正确的双 tag 下载与校验路径，不影响已正确取得 APK 的用户。
- 新用户后台推送需要厂商发送端配置；绑定成功不等于推送已就绪。该问题已有独立的发行方集中推送方案，本批不改其设计或代替其上线验收；修复版说明不能把本机已配推送推广成所有外部用户开箱即用。

## 接入现有修复与发布

不修改在途六节点 DAG 的摘要。初始化/平台引导/公网顺序、doctor 与教程契约交 #631，文档工具与打包闭包作为正式发布前补充修复，#632 必须逐项读回证据；文件归属超出原节点时走明确工程补充任务，不能硬挤到旧 allowlist，也不能把报告写成已修复。补丁发布在这些阻断项关闭后执行。

已执行证据：公开资产下载及 SHA-256、150 文件 manifest 检查、包内两入口导入、两项隔离 init 失败、四种 doctor 状态对照、loopback 匿名 Host 请求、三份文档读取对照。未做完整真实新装、Cloudflare 账号策略、四种其他平台模型调用或 App 真机验收，这些仍须在修复后补齐。
