# NoMoTo 控制台接入 Antigravity 设计

## 状态

设计已由用户确认；实现待设计文档复核。

## 目标

让 NoMoTo 控制台把本机 Google Antigravity CLI 作为可发现的平台，展示可用模型，并允许用户将其分配给 worker、普通会话和设计会话。接入复用 Antigravity CLI 的 Agent Client Protocol（ACP）接口，不新增另一套会话协议。

## 非目标

- 不在控制台中执行 Google 登录、登出或凭据迁移。
- 不读取、复制或记录 Antigravity 的凭据内容。
- 不使用 `--dangerously-skip-permissions`。
- 不修改 Antigravity 上游 CLI、其他执行平台或目标项目代码。
- 不自动修改 `rules.json`；平台页 GET 和探测保持只读，规则变更只发生在用户显式保存时。

## 方案

使用本机 `agy` CLI 的 `agy acp` 命令作为 ACP 服务端，并沿用控制台当前的 ACP metadata probe、模型目录和会话管理路径。

平台自动发现使用 `resolveExecutable('agy')`，沿用 PATH 与常见本机安装目录解析。检测到可执行文件后，平台视图提供一个临时 Antigravity 平台候选，其执行配置为 `use: 'acp'`、命令 `[绝对路径, 'acp']`。候选只存在于读取结果中，不在页面加载或探测时写入规则文件。

用户保存了该平台的模型档位、工作分配或会话配置后，保存路径在校验和生成分档执行者前，将基础 Antigravity ACP 执行者写入新的 `rules.json` 草稿。保存继续使用现有状态锁、中台配置校验、备份和原子替换。未选择 Antigravity 时不登记该执行者。

模型清单通过 ACP 的 `initialize` 和 `session/new` 元数据读取，不发送 prompt。此探测可能在 Antigravity 侧建立一个空会话；关闭 ACP 子进程，不调用模型生成。模型 ID 只接受 ACP 精确上报的值；缺少模型元数据时保持“清单暂不可用”，不猜测模型名。

## 登录与可用性

控制台复用由用户此前在 Antigravity CLI 建立的登录态。官方文档提供 `agy acp --login`，但没有说明独立的只读登录状态命令，因此控制台不调用登录命令，也不检查凭据文件内容。

- 可执行文件缺失或 ACP 无法启动：标记不可用，并展示具体探测证据。
- ACP 明确返回认证错误：标记未登录；提示用户在 Antigravity CLI 完成登录后重试。
- ACP 初始化或元数据不足以确认状态：标记未知，保留证据，不伪报已登录。
- ACP 握手成功且返回模型元数据：标记 ACP 已验证；这不单独等同于长期认证有效。

探测错误和证据沿用现有长度上限与脱敏边界；不记录环境变量值、认证响应正文或凭据。

## 会话生命周期与权限

普通会话和设计会话通过现有 ACP 会话管理器启动 `agy acp`，由控制台提供已选项目工作目录，使用已有的 session new、prompt、cancel、close、进程清理和存档流程。用户选定的模型必须由 ACP 会话配置精确确认后，才发送首条 prompt。

非 Codex 会话必须通过 ACP `session/set_mode` 与 `session/set_config_option` 设置模式，并从返回配置中读回确认。普通会话要求 `default`，未批准计划的设计会话要求 `plan`；任一模式不可用、设置失败或无法读回时拒绝启动，不发送 prompt。ACP 权限请求继续由控制台权限矩阵处理。Antigravity CLI 的跳过权限参数不得加入启动命令。

运行时不支持恢复会话时，沿用控制台对 ACP 适配器的现有恢复语义，不承诺跨服务重启恢复 Antigravity 进程。

## 错误处理

- 安装缺失：不提供可选会话平台，平台页显示不可用原因。
- ACP 启动或握手失败：会话创建失败并清理子进程。
- 未登录：保留平台项和证据，但阻止启动；用户在 Antigravity CLI 登录后可重试。
- 模型目录不可用：允许平台状态如实显示未知；当会话模型未配置或无法精确验证时，不发送 prompt。
- 模式缺失或读回不一致：拒绝对应会话创建，关闭进程，不降级为宽权限模式。
- 保存规则失败：保留原 `rules.json`，返回可读错误，清理草稿文件。

## 验收标准

1. 存在可执行 `agy` 时，平台页发现 Antigravity；不存在时不虚构可用平台。
2. 平台页读取与 ACP 探测不会写规则文件；只有显式保存被选中的 Antigravity 配置才登记执行者。
3. ACP 上报的模型以精确 ID 展示；无清单时显示不可用/未知状态，不编造模型。
4. 认证错误、未知认证状态和 ACP 验证成功可以区分，且所有响应和日志均不含凭据。
5. 普通与设计会话分别验证 `default` / `plan` 模式，并在模型和模式都核实后才发送 prompt。
6. 任何 ACP、认证、模型或模式验证失败均关闭会话进程，且不回退到跳过权限或未验证模型。
7. 平台显式保存仍通过现有锁、`agent-autoloop check`、备份与原子替换流程。

## 验证计划

使用临时目录和假 ACP 子进程验证安装缺失、ACP 握手、认证错误、模型元数据、会话模式读回、失败清理、只读 GET 与显式保存规则生成。UI 侧验证平台状态与可选会话列表。真实 Google 账号登录及真实 prompt 不属于自动化验证；真实环境 smoke 在实现完成后单独确认授权再进行。

## 证据与限制

- Google Antigravity ACP 文档：<https://antigravity.google/docs/cli/acp/>，说明 `agy acp` 以 stdio 提供 ACP，并复用 Antigravity CLI 登录态。
- Google Antigravity CLI 参考：<https://antigravity.google/docs/cli/reference/>，列出 `agy models` 子命令。
- 本机只读检查确认 `/Users/smy/.local/bin/agy` 存在，且 `agy acp --help` 可运行；未启动 ACP 会话、未检查登录或调用模型。
- 官方公开页面没有说明只读认证状态接口，也没有明确承诺 ACP 暴露 `default` 与 `plan` 两种会话模式。实现必须以运行时 ACP 能力和精确读回为准，能力不足时失败关闭。
