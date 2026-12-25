# NoMoTo Windows 本机启动器

适用于 Windows 11 x64、Node.js 24+、npm、Git for Windows，以及 Codex 或 Claude Code 的原生可执行程序。无需 WSL、管理员权限或更改 PowerShell 执行策略。范围限本机安装和网页控制台，平台登录和任务执行需要另行验证。

## 双击启动

1. 把完整的控制台源码或发布包解压后的目录放到固定、可写的本地短路径。安装后不要单独移动启动文件或目录，规则会记录绝对路径。
2. 双击根目录的 **`NoMoTo.cmd`**。第一次按 `Y` 同意在当前目录安装锁定的 npm 依赖。首次安装需要联网，依赖较大，下载时请保留窗口。
3. 输入 `1` 选 Codex，或 `2` 选 Claude Code，按回车即确认下载上游内核及创建本机配置。**未选平台不安装、不登记**。启动器只检测已安装的命令，找不到 `.exe` 时停止。不要把密钥发到聊天或粘贴进此窗口。
4. 看到启动确认后输入 `Y` 并回车。启动器先检查端口和规则，再启动 Hub、接单程序及网页。验证 NoMoTo 页面和 `/api/state` 成功后打开默认浏览器。若未自动打开，访问 **http://127.0.0.1:50761/**。
5. 使用期间保留命令窗口。等任务结束后在窗口按回车停止。下次再双击同一文件即可，不重复初始化。

## 安装会改什么

- 依赖安装在控制台目录的 `node_modules`。内核不随包分发，安装时从 `https://github.com/KKKKhazix/agent-autoloop` 获取，遵循上游 MIT 许可。采用上游 `init --no-service` 生成用户私有目录、密钥、数据库和规则。默认目录为 `%USERPROFILE%\.agent-autoloop`。**不覆盖已有安装**。遇到其他安装或中断状态先核对，禁止删除配置重试。
- 安装时预览并离线应用控制台的接线迁移，核验上游规则、唯一调度消息/动作接收者和二次预览。运行时备份留在私有目录。不导入现有业务项目；新项目根为 `%USERPROFILE%\NoMoTo-Projects`。不启用开机自启、远程通道或公网监听。不要在含不受信任文件的目录内安装。
- Hub 默认 `127.0.0.1:3350`，控制台默认 `127.0.0.1:50761`。端口不可用会停止，不会强制关闭其他程序。**只有安装时**读取 `NOMOTO_HUB_PORT`，之后沿用配置；自定义 `AUTOLOOP_CONSOLE_PORT` 和 `AGENT_AUTOLOOP_HOME` 时，安装、启动和检查需使用相同的值。运行目录必须在安装包外，且不能是磁盘根或链接。

## 命令行及验收

已使用双击入口的用户无需重跑安装。以下命令在控制台目录的 PowerShell 中执行，**分别代表安装和启动的显式授权**。

```powershell
npm.cmd ci --omit=dev --ignore-scripts --no-audit --no-fund
node scripts/windows.mjs install codex
node scripts/windows.mjs start
```

`install claude` 是另一个首次安装选项，二选一。命令行 `start` 只打印地址，不自动打开网页。保持启动窗口不动，另开一个窗口运行：

```powershell
node scripts/windows.mjs check
```

`pass console-reachable` 表示网页身份、状态 API 及 Hub 数据结构均已核实。完整检查也检查平台登录、精确模型 ID、规则、容量、项目与调度路由；任一失败或待核实则退出码非零。未登录或未确认模型时，**网页可用不等于真实模型可用**。本版本不替人登录、不推测模型、不执行真实任务验收。

## 开发者复验（临时环境，无需模型账号）

在单独检出的源码根目录运行。`npm ci` 会重建该目录的依赖，请勿直接在正在使用的安装目录执行。需要 Git for Windows 和 .NET Framework 4.x 的 64 位 C# 编译器（`%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`，仅集成测试需要）。测试在含空格和 Unicode 字符的临时目录编译只接受 `--help` 的替身，使用假 Hub、本机随机回环端口和临时浏览器配置。测试不会执行真实上游下载、平台登录或模型任务。

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd test -- --test-concurrency=3 test/windows-native.test.mjs test/config.test.mjs test/session-wiring-migration.test.mjs test/rules.test.mjs test/doctor-wiring.test.mjs
npm.cmd test -- --test-name-pattern=可执行文件解析 test/platform-probe.test.mjs
node node_modules/playwright/cli.js install --only-shell chromium
node --test test/windows-smoke.mjs
```

Windows CI 在 `windows-latest` 上运行以上专项。日志列出通过、失败及跳过的测试，摘要单列各步骤状态。集成测试验证打包清单、菜单取消、安装及重入、重复启动保护、状态/规则/项目接口、网页连接和回车停止后的端口释放。发布包不包含 `test/`，复跑请用源码检出目录。

扩展套件涉及原生平台探测和 POSIX 安装脚本，在 Windows 仍有已知失败。需要时可手动选择 `extended` 或单独运行下列命令。失败会返回非零退出码。原 Ubuntu CI 保持独立。

```powershell
npm.cmd test -- --test-concurrency=3 test/doctor.test.mjs test/installer-safety.test.mjs test/platform-probe.test.mjs
```

## 已知边界与恢复

- 本机网页启动器只管理本次拉起的进程，不接管既有服务。管理后台原有的 launchd/systemd 重启功能不适用于本版，请从命令窗口停止后重新启动。
- Windows 下不启用依赖 POSIX shell 的原生完全访问许可桥，保留受控权限。用文件登录的 Codex 在创建会话时需要链接 `auth.json`。如果系统禁止文件符号链接（`EPERM`），会话将拒绝启动，不复制密钥、不回退到全局权限；网页仍可用。请先核实本机符号链接策略，切勿以管理员权限运行整个控制台。
- 未覆盖其他 CLI、真实计费推理、跨项目写入、PR 自动审阅、DAG 全链路和远程设备。绑定项目、启用模型或迁移既有安装前，应按 [会话接线说明](session-wiring-guide.md) 另行核实授权和能力。
- 依赖下载中断可在解压目录重新执行上述 `npm.cmd ci`。若存在原有配置、目录迁移或 `.session-wiring-transaction.json`，先停服务并私下备份运行目录，按接线说明检查恢复；不要把日志、数据库或含密钥的配置打包发送给他人。
