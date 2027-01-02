# 安装 Playbook（给 Agent 读）

> 读者：用户本地的 Agent（Claude Code、Codex 等）。用户只需对你说一句「读 docs/install/playbook.md，帮我装好」。
> 你负责全部工程动作；只在本文标注【用户交互】的地方打扰用户。
> 以下 shell 步骤适用 macOS / Linux，Node.js 24+。Windows 请使用[原生安装入口](windows.md)，不要照搬 shell 命令。
> **会话接线必读**：[正确接入会话与 DAG](session-wiring-guide.md) 定义输入来源、实际工作区绑定、受控执行链、容量及跨区允许后的续接；新装/升级均执行，不能只跑自检。
> **v1.8 原生完全访问**：Codex / Claude 的后台开关经会话级执行前许可桥接入，跨区仍使用原会话允许卡。按接线教程 §3 的安装、保存、读回、实写和失败恢复顺序操作；不得用跳过权限参数替代。

> **⚠️ 从 `v2.6.3` 及更早版本升级到 `v2.7.0` 必读（包名已从 `multiagent-autoloop` 切换为 `nomoto`，不用重新安装数据目录或客户端）：**
> - **Git 克隆部署**：一步到位——依次执行 `git fetch`、`git checkout main`、`git merge --ff-only v2.7.0`、`npm install`，再重启控制台即可（GitHub 旧地址会自动 301 跳转，建议顺手将 `origin` 改为 `https://github.com/halfmoon82/nomoto.git`）。
> - **压缩包 + macOS 恢复脚本（`console-recovery`）且当前版本 `< 2.6.4`**：**必须先升过渡版 `v2.6.4`，再升 `v2.7.0`**（旧恢复脚本只认旧包名 `multiagent-autoloop`，跳过 `v2.6.4` 直接喂 `nomoto-2.7.0.tar.gz` 会安全拒升报 `release-name`）：
>   1. **第 1 步 · 先升 `v2.6.4`（刷新恢复脚本为双包名兼容）**：从 `https://dl.nomoto.socialmore.net/releases/v2.6.4/multiagent-autoloop-2.6.4.tar.gz`（备用：`https://github.com/halfmoon82/nomoto/releases/tag/v2.6.4`）下载，核对 SHA-256 `756b6736bcbf2333b2f3fa8fd60fc7e9521b016655ce76e5f0cb64905ba3fb14`，解包至新目录、`npm ci` 并经固定入口 `upgrade` 完成升级与健康核验。
>   2. **第 2 步 · 再升 `v2.7.0`**：从 `https://dl.nomoto.socialmore.net/releases/v2.7.0/nomoto-2.7.0.tar.gz`（备用：`https://github.com/halfmoon82/nomoto/releases/tag/v2.7.0`）下载，核对 SHA-256 `54b5b8f95e604d6ff502404170d79bbb8011e93610b73b62f4ed46f5b3915a6f`，同样走独立目录 `npm ci` + `upgrade`，再按下方只读命令核对 `rules.json` 路径对齐。
> - **客户端与数据**：`~/.agent-autoloop` 等运行目录与凭据完整保留；Android / Mac / 鸿蒙客户端本次维持 `v2.6.3`、安装包 ID 未变，无需重装或重绑。若误跳升报 `release-name`，不要删数据或重装，回到第 1 步先升 `v2.6.4` 即可。

> **配套技能**：涉及平台身份判定（WorkBuddy 桌面版 / `workbuddy` / `codebuddy` 三者区别）、登录核实、精确模型 ID、账号受限模型、六处配置一致性，或内核升级与服务自启的判断题时，先按 [docs/install/skills/configuring-runtime/SKILL.md](skills/configuring-runtime/SKILL.md) 的口径做决定，再回到本手册执行对应步骤；本手册只保留步骤与命令，不复述技能里的判断规则。

## 0. 总规则（每一步都适用）

### 执行顺序与完成标准

**沙盒 Agent 安装边界（WorkBuddy/CodeBuddy 等带沙盒工具必读）**：若负责执行本 Playbook 的 Agent 本身运行在沙盒/受限文件权限环境（如 WorkBuddy 桌面版或开启沙盒的 CodeBuddy 会话），Agent 可以完成依赖安装、初始化、配置文件读写与规则接线，但**交互登录、ACP 登录验证、系统自启单元安装（如写入 `~/Library/LaunchAgents/`）与启动控制台服务（1.7）绝不能在沙盒终端内执行**。CodeBuddy 的沙盒会把 `~/Library/Application Support/CodeBuddyExtension/Data/Public/auth/` 设为受保护目录，在沙盒内拉起的控制台或测试进程会继承沙盒限制，导致后续 `codebuddy --acp` 读取凭据时报错（`Brokered file token policy decision: ask` 或 `EPERM: operation not permitted`）并在建会话时报 `Authentication required`——即便此时 `/api/state` 仍返回 200。上述交互登录与启动动作必须交给用户在**不受沙盒限制的系统原生终端**执行；macOS 上也不要自建或使用第三方双击 `.app` 封装壳启动控制台（本仓库仅提供命令行/launchd 启动与 Apple Silicon `arm64` 桌面客户端）。

**macOS 控制台自启和升级**先读[固定启动器与独立恢复](console-recovery.md)。已有安装先核对守护状态和上次可用版本。更新包放入新的独立目录，交由固定入口的 `upgrade` 命令处理。不要覆盖旧目录、临时编写卸载再加载的脚本或配置反复执行的升级任务。涉及接线、数据或配置迁移时单独安排维护，先暂停自动救援，完成后恢复并复核。

不要把本机开发记录当成当前用户的配置或验收证据。所有路径、执行者 ID、服务名和模型均从当前安装发现；下文含占位符的命令先替换并核对，再运行。

| 当前状态 | 必须执行的路径 | 完成证据 |
| --- | --- | --- |
| 全新安装 | 1.1–1.8 初始化、登记所选平台与项目，然后 1.9 完整迁移与真实验证 | 控制台与 Hub 在线；所选能力逐项核实；项目开发/审阅及调度消息/动作各有唯一消费者 |
| 已有安装升级 | **若当前版本 `< 2.6.4` 且走压缩包/恢复脚本，先按页首说明升级过渡版 `v2.6.4` 再升 `v2.7.0`**。先读维护 runbook，确认原服务和私有备份；在稳定目录解包、npm ci，保留原配置，按接线教程 §2 预览、停服务、迁移、恢复服务；计费方式尚未设置的平台在「平台与模型」选择并保存（见 [v2.0.0 升级说明](2026-12-09-v200-upgrade.md)）。升级到 v2.3 还要按 [v2.3.0 升级说明](2026-12-16-v230-upgrade.md) 核对项目登记表；升级重启后核对 `rules.json` 的 `agents` 与 `rules[*].cwd` / `rules[*].prompt` 已对齐当前 release 目录（见下方只读核对命令；尚未包含启动对齐的旧版如 2.6.3 需备份后手工核对） | 新进程来自新包；容量与插件已生效；再次预览 changed=false；原角色、模型、provider、项目与凭据保留；项目登记表条数与升级前列表一致；核对已有计费设置与原生启动器；`rules.json` 的 `agents`、`rules[*].cwd`、`rules[*].prompt` 无旧 release 目录残留（若目标在新版中不存在则 fail-closed 保持原样，有改写时保留 `rules.json.bak-align-*` 备份与 `logs/rules-release-path-align.jsonl` 审计） |
| 新增项目或修改平台设置 | 重新读取项目列表与平台设置，按 1.9 检查和补接线；未纳入的本地 Git 仓库在顶栏「管理项目 → 扫描本地项目」中多选后点「一键导入 NoMoTo」加入（自动配齐后台规则；若仅规则接线未完成则保留项目并点「补齐规则接线」单独重试），移出会记入 `removed`，不再自动带回 | 新项目与历史项目遵守同一工作区契约；DAG 开发/审阅含启用的分档路由，无重复消费者 |
| 只有单轮 CLI 能力的平台 | 按八平台表登记 command，并明确 adapter:none 的能力范围 | 单轮任务可用不计为普通/设计/调度持续会话通过；不为凑全链路安装用户未选的平台 |

#### 升级后 `rules.json` release 路径核对（只读）

升级到新 release 并重启控制台后（本仓启动时会自动对齐 `agents`、`rules[*].cwd` 与 `rules[*].prompt`；仍建议复核，2.6.3 等未自动对齐 `rules[*]` 的旧版尤须执行），在当前 release 根目录运行：

```bash
# 只读输出仍指向其他 release 目录的字段位置与路径 token（不打印完整命令、提示词或凭据）
CURRENT_DIR="$(pwd -P)"
node -e '
const fs = require("fs");
const path = require("path");
const [rulesFile, currentDir] = process.argv.slice(1);
const raw = JSON.parse(fs.readFileSync(rulesFile, "utf8"));
const re = /(\/[^\s"'\''`]*\/releases\/(?:multiagent-autoloop|nomoto)-[^/\s"'\''`;,()&|<>，。；：、）]+)/g;
const current = path.resolve(currentDir);
const stale = [];
const scan = (loc, value) => {
  if (typeof value === "string") {
    for (const m of value.matchAll(re)) {
      if (path.resolve(m[1]) !== current) stale.push(`${loc} -> ${m[1]}`);
    }
  } else if (Array.isArray(value)) value.forEach((v, i) => scan(`${loc}[${i}]`, v));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) scan(`${loc}.${k}`, v);
};
scan("agents", raw.agents);
(raw.rules || []).forEach((r, i) => {
  const tag = `rules[${r?.name || i}]`;
  scan(`${tag}.cwd`, r?.cwd);
  scan(`${tag}.prompt`, r?.prompt);
});
if (stale.length) { console.log("发现旧 release 路径残留：\n" + stale.join("\n")); process.exit(1); }
console.log("ok: agents / rules.cwd / rules.prompt 无旧 release 路径残留");
' "$AGENT_AUTOLOOP_HOME/rules.json" "$CURRENT_DIR"
> 升级提示：若存量恢复脚本早于过渡兼容版 `v2.6.4`（仅识别旧包名 `multiagent-autoloop`），请先升级至过渡兼容版 `v2.6.4`，再切换至 `nomoto-<version>.tar.gz`。

# 若本次启动触发了自动对齐，核对备份与审计记录：
test -f "$AGENT_AUTOLOOP_HOME/logs/rules-release-path-align.jsonl" && tail -n 5 "$AGENT_AUTOLOOP_HOME/logs/rules-release-path-align.jsonl"
```

退出码 `0` 表示无旧 release 路径残留；退出码 `1` 时逐项核实目标文件/目录在当前 release 中是否存在（不存在的项会被 fail-closed 保留原样，确认不再使用后停用或修正规则）。

阶段一交付前执行接线教程 §3–6：可丢弃项目内写入、跨区允许/拒绝与原操作续接、未批准设计零写、实际 Hub 派发、容量并行验证。最小真实推理和试写须处于用户授权范围；未授权则单列待验，不能拿 doctor 或假服务替代。阶段二独立记录远程通道、设备绑定、手机实际收到通知和答同卡，未连接手机就报告未验。

向用户交付当前安装的版本、稳定目录、监听来源、所选平台及支持范围、项目绑定、容量、事件消费者、真实许可和派发结果，以及尚未通过的项和恢复位置。不要只回复“安装成功”。

1. **每步 = 动作 + 验证 + 失败修复。** 验证命令退出码 0 才进入下一步；非 0 按该步「失败修复」处理后重跑本步验证。
2. **全程可重入。** 任何时候中断后重新开始，从第一步起逐步跑「验证」：已通过的步骤直接跳过，不重复动作、不覆盖用户已有文件。每步动作都写成「已存在就不动」。
3. **不留半成品。** 写文件一律「临时文件 + rename」；失败就删临时文件，原文件保持不变。
4. **凭据纪律（硬约束）。**
   - 凭据（宿主密钥 `owner` 等）**只能由用户本人在自己的终端窗口运行 `scripts/secret-write.mjs` 输入**。该脚本隐藏输入、二次确认、写入 0600 文件，值不出现在输出、日志、进程参数与 shell history。
   - **禁止**让用户把凭据贴进聊天；用户主动贴了也不要转写，告诉对方「这段已进聊天记录，请到原平台作废换新，再用 secret-write 写入新值」。
   - 你自己**不读取、不打印**凭据文件内容（不 `cat`、不 `echo`）。验证凭据存在只用本文给出的「只看有没有、不输出值」命令。
   - 你的命令工具通常没有交互终端，不能代用户跑 secret-write：把完整命令给用户，请对方在**自己的终端窗口**执行。
5. **什么时候问用户。** 按包内[公开协作契约](portable-agent-contract.md)，只在设计决策、业务含义、外部授权、凭据、部署目标、不可逆操作这些门禁处提问。其余（目录选择、端口、依赖安装、配置修复、脚本报错）都由你自己决定并处理，不要把工程选项丢给用户挑。
6. **升级口径。** 某步按「失败修复」处理 3 次仍不过，停下，用大白话告诉用户：卡在哪一步、已经试过什么、需要对方做什么（只限上面六类）。不要无限重试。

### 用户交互预算

| 阶段 | 次数上限 | 交互点 |
| --- | --- | --- |
| 阶段一（本机网页版） | **≤ 6 次** | ① 启动指令 ② 选择要安装/使用的平台 ③ 上游内核获取授权 ④ 用户在自己终端写入宿主密钥（已生成时跳过）⑤ 确认精确模型 ID ⑥ 确认 Git 项目根目录 |
| 阶段二（远程 + 手机 App） | 按需，逐项标注 | 开启官方远程通道（外部授权）、手机安装 App 并扫码 |

阶段一除这 6 次外不得再打扰用户；平台选择、模型确认和项目路径预览可以合并在一次交互中完成。

### 约定变量

下面所有命令都假定在**本发布包根目录**（含 `package.json` 的目录）执行，并先设置：

```bash
export AGENT_AUTOLOOP_HOME="${AGENT_AUTOLOOP_HOME:-$HOME/.agent-autoloop}"  # 运行目录 = 上游内核的数据目录，必须在本目录之外
export AUTOLOOP_CONSOLE_PORT="${AUTOLOOP_CONSOLE_PORT:-50761}"              # 控制台端口；doctor 默认也查 50761
```

你的命令工具若每次新开 shell，每条命令前都要带上这两行。

**运行目录必须和上游内核用同一个。** 上游默认把程序装在 `~/.agent-autoloop/app`、配置和数据放在 `~/.agent-autoloop`，上面的默认值与它一致。用户已经装过上游时**沿用它的目录，绝不另建**：另建会多出第二套密钥、第二个系统服务，并与已有中台抢同一个端口（默认 3350）。设置变量前先探测：

```bash
command -v agent-autoloop >/dev/null && readlink -f "$(command -v agent-autoloop)"   # 输出形如 <目录>/app/bin/agent-autoloop.ts
test -e "$HOME/.agent-autoloop/config.json" && echo "已有默认位置的上游安装"
```

第一条输出的 `<目录>` 就是已有运行目录，把 `AGENT_AUTOLOOP_HOME` 设为它；只有第二条命中时用 `~/.agent-autoloop`；都没有才是全新安装，用默认值。

### doctor 速查

`node scripts/doctor.mjs --phase local|public [--json]`：只读自检，可反复运行。退出码 **0 = 全部通过**，**1 = 有失败项**，**2 = 用法错误**（如漏写 `--phase`）。每个失败项带「修复：」一行。

单项验证（只看某一项是否通过）用下面的 `CHECK` 函数（bash/zsh 均可；每个新 shell 先定义一次）。`CHECK <id>` 查 local 阶段的项，`CHECK --public <id>` 查 public 阶段的项；该项 pass 退出码 0，fail/skip 退出码 1，id 写错退出码 2：

```bash
CHECK() {
  local phase=local; if [ "$1" = "--public" ]; then phase=public; shift; fi
  node scripts/doctor.mjs --phase "$phase" --json | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));const c=r.checks.find(x=>x.id===process.argv[1]);if(!c){console.log("无此检查项");process.exit(2)}console.log(c.status,c.detail);if(c.fix)console.log("修复：",c.fix);process.exit(c.status==="pass"?0:1)' "$1"
}
```

| 阶段 | 检查项 id |
| --- | --- |
| local | `node-version`、`home-layout`、`console-reachable`、`rules-draft`、`scheduling-route`、`worker-capacity`、`dag-routes`、`selected-platform-*`、`project-root-*`、`project-roots` |
| public（在 local 之后追加） | `public-host`、`tunnel-config`、`public-reachable`、`access-blocks-anonymous`、`mobile-api` |

`skip` 不算失败（例如没给设备令牌时 `mobile-api` 为 skip）。`mobile-api` 正常安装时保持 skip，手机绑定改用 2.6 的验证命令确认。

---

## 阶段一：本机网页版（无域名、零凭据门槛）

完成后：用户在 `http://127.0.0.1:50761` 打开完整网页控制台。本阶段**不开启任何远程访问**。

### 1.1 环境检查

- **动作**：确认操作系统为 macOS 或 Linux；确认 `node`、`npm`、`git` 可用。
- **验证**：
  ```bash
  uname -s && node --version && npm --version && git --version
  CHECK node-version
  ```
  （`CHECK node-version` 不依赖运行目录，此时其余项失败属正常。）
- **失败修复**：Node 低于 24 → 用 nvm 等工具安装 `nvm install 24 && nvm use 24`，或用系统包管理器升级；缺 git → 用系统包管理器安装。Windows → 改走 [Windows 本机版](windows.md)，不要运行本页的 POSIX 安装脚本。

### 1.1a 选择 CLI 平台

- **只读盘点**：分别用 `command -v <命令>` 与 `<命令> --version` 检查 Codex CLI、Claude Code、WorkBuddy/CodeBuddy、Antigravity CLI、Easy Code、Gemini CLI、OpenCode、Qwen Code。版本命令限于 `--version`；不调用模型，不运行登录变更或提示词。登录状态若无法由已核实的非交互命令确认，记为「需本人核实登录」，不标成已登录。
- **WorkBuddy 身份判定（先于登记）**：WorkBuddy 桌面版、`@workbuddy/cli-vnext`（`workbuddy` 可执行，API/OAuth CLI）与 `@tencent-ai/codebuddy-code`（`codebuddy` 可执行，编码 CLI）是三个产品。本控制台登记的编码 CLI 是后者，命令为 `codebuddy --acp`；`npm install -g @tencent-ai/codebuddy-code` 安装。三者安装与登录互不通用：一个客户端的登录态过期不推断其他客户端也过期，逐个核实。不要把 `workbuddy` 登记为 `codebuddy`，不要对它套用 `--acp` 参数假设。
- **选择与安装**：先把八类平台的已发现版本、会话适配能力、模型清单状态展示给用户，再一次询问要使用哪些平台。只安装其选择的平台。使用官方安装/登录文档：[Codex CLI](https://developers.openai.com/codex/cli/)、[Claude Code](https://docs.anthropic.com/en/docs/claude-code/overview)、[WorkBuddy/CodeBuddy](https://www.codebuddy.ai/)、[Antigravity](https://antigravity.google/docs/getting-started/)、[Easy Code](https://github.com/OrionStarAI/EasyCode)、[Gemini CLI](https://github.com/google-gemini/gemini-cli)、[OpenCode](https://opencode.ai/docs/)、[Qwen Code](https://github.com/QwenLM/qwen-code)。不同版本的命令可能变化；先读所选平台当前官方说明，再执行，不得从旧记录复制未经核实的安装或认证命令。
- **Antigravity 安装与接入**：仅在用户选择 Antigravity 后，在 macOS/Linux 用户自己的终端复制执行下面整段。首次运行会进入 `agy` 交互入口并按提示打开浏览器登录。凭据和验证码由本人输入，不发给 Agent；登录完成后按 Ctrl+C 退出交互入口。此步骤不发送模型提示词。
  ```bash
  set -eu
  if ! command -v agy >/dev/null 2>&1; then
    curl -fsSL https://antigravity.google/cli/install.sh | bash
    hash -r
  fi
  command -v agy
  agy --version
  agy
  ```
  若安装后终端仍找不到 `agy`，按[官方 troubleshooting](https://antigravity.google/docs/cli/overview)重新打开终端再执行；`agy install` 只配置 PATH/别名，不下载 CLI。控制台接入步骤见 1.8。ACP 启动不得使用 `--dangerously-skip-permissions`。
- **Easy Code 安装与接入**：仅在用户选择 Easy Code 后，在 macOS/Linux 的系统原生终端执行。
  ```bash
  node --version   # 需 >= 22.20.0（easycode-ai 包要求）
  npm install -g easycode-ai
  command -v easycode
  easycode --version
  easycode --help  # 核对包含 --acp 与 --prompt
  ```
  登录由用户本人完成：`easycode --login-browser` 会打印 `AUTH_URL=...`，在浏览器完成登录后终端出现 `AUTH_OK`；或由本人运行 `easycode --login "$EASYCODE_API_KEY"`（不要把密钥发到聊天）。登录凭据位于 `~/.easycode-user/jwt-token.json`；控制台只检查存在性与有效期，不读取凭据值。无消耗 ACP 自检：
  ```bash
  printf '{"command":["%s","--acp"],"metadata":true,"timeoutMs":5000}\n' "$(command -v easycode)" | node scripts/probe-acp.mjs
  ```
  预期包含 `"sessionAdapter":"verified-acp"`、`"authStatus":"authenticated"` 与模型清单。Easy Code 的 ACP 默认权限模式是 yolo；控制台在发提示词前强制切到 `default`，设计会话再用 `_dvcode/plan/set` 开启规划模式并回读核验。不要在登记命令里加 `--yolo`、`--bypass` 或跳过权限参数。控制台接入步骤见 1.8。
- **登录**：由用户在所选 CLI 自带的终端或官方界面完成登录。凭据不进入本仓库配置、命令参数、日志或聊天。若需要浏览器登录，沿用本轮实际已连接的浏览器入口；没有入口时交回用户登录，不改用另一个浏览器。
- **WorkBuddy / CodeBuddy 登录与非沙盒自检**：若用户选择 WorkBuddy / CodeBuddy（编码 CLI `@tencent-ai/codebuddy-code`，命令 `codebuddy`；注意与 WorkBuddy 桌面版、`@workbuddy/cli-vnext` 的 `workbuddy` 登录态互相独立），请用户在**不受沙盒限制的系统原生终端**（macOS「终端」或 iTerm，不要在 WorkBuddy 沙盒终端内）执行以下登录与无消耗探查（不发推理 prompt）：
  ```bash
  # 1) 如未安装先安装编码 CLI
  npm install -g @tencent-ai/codebuddy-code
  # 2) 启动交互会话并输入 /login 完成扫码登录，完成后退出
  codebuddy
  # 3) 在同一原生终端做非交互 ACP session/new 自检（不消耗额度）
  printf '{"command":["%s","--acp"],"metadata":true,"timeoutMs":5000}\n' "$(command -v codebuddy)" | node scripts/probe-acp.mjs
  ```
  预期输出包含 `"sessionAdapter":"verified-acp"`、`"authStatus":"authenticated"` 与模型清单。注意：`codebuddy --acp`（2.192.0 等版本）在 `initialize` 响应中即使已登录也会始终返回 `authMethods`；ACP 客户端不能因为看到 `authMethods` 就在 `session/new` 前自动调用 `authenticate`（该操作会先登出当前登录态并重新拉起交互扫码）。若探查输出 `"authStatus":"unauthenticated"`，需确认是否在原生终端完成 `/login` 且当前壳未处于沙盒/隔离权限下。
- **暂存选择**：先在会话中记录所选平台，不创建或修改运行目录配置。完成 1.4 初始化并核验 1.5 后，再合并保存到已有 `config.json` 的 `selectedPlatforms`；ID 只允许 `codex`、`claude`、`codebuddy`、`antigravity`、`easycode`、`gemini`、`opencode`、`qwen`。保留其他配置字段和文件权限，用临时文件 + rename。模型在 1.8 确认后回填精确 ID。
- **验证**：本机 doctor 为每个所选平台单独报告可执行文件、认证状态、会话适配器和模型清单；Antigravity 检查项为 `selected-platform-antigravity`。未知登录状态写「需本人核实登录」，不能声称已就绪。未选择的平台不阻塞本机安装。
- **失败修复**：命令不存在时只给出所选平台的官方安装文档；控制台以有超时、缓存和进程树清理的 ACP `initialize` / `session/new` 读取模型元数据，不发送模型提示词。模型名、ID 与 CLI 上报积分分别保留；Claude 精确 ID 仅采用登记 CLI 的 SDK `supportedModels()` 返回的 `resolvedModel`，不从别名、标签或二进制字符串推断。发现不完整时保留已配置 ID，并标记支持情况未核实；目录失败仍可手填，不据此推断不支持。握手失败时不把该平台放进持续会话选择，也不在 `rules.json` 写控制台私有状态；无法安全验证登录时保留 unknown。

#### 八平台 bootstrap 与正式登记

上游 `init --agent` 只按名称自动发现 Claude/Codex，不保留传入的包装脚本或自定义路径。因此首次初始化用 `--command` 传入已核实的绝对路径；**不要求为此安装未选的 Claude/Codex**。Antigravity bootstrap 仅用 `agy --print {prompt}` 满足上游单次命令入口；正式会话仍通过管理后台登记的 `agy acp`，不把 ACP 服务当成单次 prompt 命令。1.4 随后把本次生成的 Codex/Claude 执行者原子登记为原生 `use` + `program`，不会长期以通用命令替代原生适配器。先用当前所选 CLI 的 `--help` 核对下表，再把第一主选平台的 ID 和绝对可执行路径传给 1.4。多选时其余执行者在 1.6 增量登记；不从 bootstrap 推断主备、模型或登录状态。

| 平台 ID | 帮助核对与 bootstrap 参数 | 1.6 正式接入 |
| --- | --- | --- |
| `codex` | `codex --help` 有 `exec`；`init --command '"<绝对路径>" exec {prompt}'` | 1.4 将生成的 `agent` 改为原生 `use: "codex"`、`program: "<绝对路径>"`；保留模型与 provider |
| `claude` | `claude --help` 有 `--print`；`init --command '"<绝对路径>" --print {prompt}'` | 1.4 将生成的 `agent` 改为原生 `use: "claude"`、`program: "<绝对路径>"`；保留模型和用途 |
| `codebuddy` | `codebuddy --help` 有 `--print`、`--permission-mode`、`--acp`；`init --command '"<绝对路径>" --print --permission-mode default {prompt}'` | bootstrap 的 `agent` 不承担正式开发；按下方工具以新 ID `workbuddy` 登记 `console-acp`/edit/default，审计用 acp/read/plan；不要把非 ACP 的 bootstrap ID 传给配置工具 |
| `antigravity` | `agy --help` 有 `--print`；`init --command '"<绝对路径>" --print {prompt}'` | 管理后台以 `agy acp` 登记持续会话平台；bootstrap 的 `--print` 不代替 ACP |
| `easycode` | `easycode --help` 有 `--acp`、`--prompt`；`init --command '"<绝对路径>" --prompt {prompt}'` | 控制台自动发现 `easycode --acp` 为可写 `console-acp` 平台；在「平台与模型」保存后生成 `hub-acp` 三档执行者；bootstrap 的 `--prompt` 不代替 ACP |
| `gemini` | `gemini --help` 有 `--prompt`；`init --command '"<绝对路径>" --prompt {prompt}'` | `use: "command"`、`command: ["<绝对路径>", "--prompt", "{prompt}"]`；仅 Hub 单轮命令，不冒称有持续会话适配 |
| `opencode` | `opencode --help` 有 `run`，再核对 `opencode run --help`；`init --command '"<绝对路径>" run {prompt}'` | `use: "command"`、`command: ["<绝对路径>", "run", "{prompt}"]`；仅 Hub 单轮命令 |
| `qwen` | `qwen --help` 有 `--prompt`；`init --command '"<绝对路径>" --prompt {prompt}'` | `use: "command"`、`command: ["<绝对路径>", "--prompt", "{prompt}"]`；仅 Hub 单轮命令 |

2026-12-04 帮助证据：实际执行了 Codex 0.153.4、Claude Code 2.1.327、CodeBuddy 2.188.1、Antigravity CLI 1.5.24、Gemini CLI 0.72.0、OpenCode 1.19.6、Qwen Code 0.29.4 的 `--help`，以及上游 `init --help`。后三个 CLI 用隔离临时目录取得发行包运行帮助，没有登录或调用模型；安装到用户环境时仍须重新核对当前版本。Qwen 0.29.4 的 `--prompt` 仍可用但标为 deprecated，移除后按新帮助更新参数，不能带旧参数硬跑。

后三者当前在控制台目录仍为 `adapter: none`，认证、精确模型目录与持续会话保持 unknown；命令登记可用不等于 normal/design/scheduling 已接入。不伪造原生 `use: "gemini|opencode|qwen"` 插件。模型参数仅在当前帮助确认后沿用已有精确 ID（Gemini/Qwen 的 `--model`、OpenCode `run --model`）；不改角色主备、三档或已有模型。未核验的项目留在 doctor 报告里，不以本机网页可达宣告全链路完成。

### 1.2 安装依赖

- **动作**：`npm ci`（已有 `node_modules` 且与锁文件一致时可跳过）。
- **验证**：`npm ls --depth=0 >/dev/null && echo ok`
- **失败修复**：网络错误 → 重试一次；仍失败检查代理/镜像设置（`npm config get registry`）。锁文件不一致 → 不要改 `package-lock.json`，确认当前目录是完整发布包后重跑 `npm ci`。

### 1.3 生成运行目录

- **动作**：
  ```bash
  mkdir -p "$AGENT_AUTOLOOP_HOME" && chmod 700 "$AGENT_AUTOLOOP_HOME"
  ```
  运行目录**必须在本发布包目录之外**（里面会放密钥与数据库）。已存在就不动。
- **验证**：
  ```bash
  test -d "$AGENT_AUTOLOOP_HOME" && case "$(cd "$AGENT_AUTOLOOP_HOME" && pwd -P)/" in "$(pwd -P)/"*) echo "运行目录在发布包内，不允许"; false;; *) echo ok;; esac
  ```
  （用 `false` 而不是 `exit 1` 表示失败：在常驻 shell 里 `exit` 会把整个 shell 关掉。）
- **失败修复**：权限不足 → 换到用户主目录下的路径；运行目录落在发布包内 → 换路径重建。

### 1.4 获取上游内核【用户交互 ②：上游内核获取授权】

本项目**不分发**上游内核（知识产权要求），只给地址：`https://github.com/KKKKhazix/agent-autoloop`。

- **先验证再动作**：`test -e "$AGENT_AUTOLOOP_HOME/app/bin/agent-autoloop.ts" && echo 已有内核`。已有就跳过下载，不需要问用户。已有 `config.json` 只能说明曾开始配置，仍须核验规则、配置和服务状态。
- **动作**：向用户说明「需要从上游作者的 GitHub 仓库下载内核到你的运行目录，下载后受上游许可约束；可以吗？」。得到同意后下载并初始化：
  ```bash
  test -e "$AGENT_AUTOLOOP_HOME/app/bin/agent-autoloop.ts" || git clone https://github.com/KKKKhazix/agent-autoloop "$AGENT_AUTOLOOP_HOME/app"
  ```
  然后用下面的初始化步骤：把代码块作为 `node --input-type=module - "$AGENT_AUTOLOOP_HOME" "<首选平台ID>" "<该CLI绝对路径>"` 的标准输入执行。脚本只执行帮助检查、首次 init、生成执行者的原生登记、规则 check 与 status；不发送模型请求。已有配置一律不重跑 init；仅当 `agent` 的 worker 和完整 command 与本步骤的 bootstrap 精确一致时才完成原生登记。已有其他执行者及主备、模型、provider 均不改；半初始化不覆盖凭据。

<!-- installer:init-selected -->
```js
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const [root, id, executable] = process.argv.slice(2);
let temporary;
try {
  const cli = path.join(root, 'app/bin/agent-autoloop.ts');
  const configFile = path.join(root, 'config.json');
  const rulesFile = path.join(root, 'rules.json');
  const commands = { codex: ['exec'], claude: ['--print'], codebuddy: ['--print', '--permission-mode', 'default'], antigravity: ['--print'], easycode: ['--prompt'], gemini: ['--prompt'], opencode: ['run'], qwen: ['--prompt'] };
  if (!Object.hasOwn(commands, id)) throw new Error();
  const command = [executable, ...commands[id], '{prompt}'];
  const env = { ...process.env, AGENT_AUTOLOOP_HOME: root };
  const run = (file, args) => execFileSync(file, args, { env, timeout: 60000, maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  fs.accessSync(cli, fs.constants.X_OK);
  if (!fs.existsSync(configFile)) {
    if (!path.isAbsolute(executable) || /["\r\n]/.test(executable)) throw new Error();
    fs.accessSync(executable, fs.constants.X_OK);
    const help = run(executable, ['--help']).toString();
    const required = { codex: 'exec', claude: '--print', codebuddy: '--print', antigravity: '--print', easycode: '--prompt', gemini: '--prompt', opencode: 'run', qwen: '--prompt' };
    if (!help.includes(required[id])) throw new Error();
    run(cli, ['init', '--command', [`"${executable}"`, ...commands[id], '{prompt}'].join(' ')]);
  }
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  if (!config.owner || !config.worker?.name || !config.worker?.key || !config.source?.key || !/^http:\/\/127\.0\.0\.1:\d+$/.test(config.url)) throw new Error();
  if (['codex', 'claude'].includes(id)) {
    const original = fs.readFileSync(rulesFile, 'utf8');
    const rules = JSON.parse(original);
    const bootstrap = rules.agents?.agent;
    if (bootstrap?.use === 'command' && bootstrap.worker === config.worker.name
      && JSON.stringify(bootstrap.command) === JSON.stringify(command)) {
      const { command: unused, ...agent } = bootstrap;
      const next = { ...rules, agents: { ...rules.agents, agent: { ...agent, use: id, program: executable } } };
      const mode = fs.statSync(rulesFile).mode & 0o777;
      temporary = `${rulesFile}.native-${process.pid}`;
      fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { mode, flag: 'wx' });
      run(cli, ['check', temporary]);
      const backup = `${rulesFile}.before-native-registration`;
      if (!fs.existsSync(backup)) fs.writeFileSync(backup, original, { mode, flag: 'wx' });
      fs.renameSync(temporary, rulesFile);
      temporary = undefined;
    }
  }
  run(cli, ['check', rulesFile]);
  run(cli, ['status']);
  console.log('初始化及上游状态已核验，可继续 1.5');
} catch {
  console.error('初始化未完成：核对所选 CLI 帮助、上游文件与服务；已有配置按半初始化恢复，保留全部凭据');
  process.exitCode = 1;
} finally { if (temporary) fs.rmSync(temporary, { force: true }); }
```

  **版本口径：一律装上游最新版本，不锁定具体版本号**（`git clone` 默认取 main 最新；上游会持续升级，按旧版本号安装会与新版冲突）。已有旧版内核要升级时：`git -C "$AGENT_AUTOLOOP_HOME/app" fetch --tags origin && git -C "$AGENT_AUTOLOOP_HOME/app" checkout <最新 tag>`（本地有未上游化的补丁先提交到本地分支再 rebase 到新 tag），然后跑上游 `npm run test:quick` 验证，再用共用安全重启入口重启中台（管理后台「重启 Hub 中台」或 `node scripts/service-restart.mjs restart --target hub`，见 [runtime-lifecycle §4 安全重启](skills/configuring-runtime/runtime-lifecycle.md)）并用 `agent-autoloop status` 确认在线。
  `init` 是上游的安装命令：注册本机 worker 名，生成宿主密钥（`owner`）等全部密钥，写好 `config.json`（含 `url`，默认 `http://127.0.0.1:3350`）和起步用的 `rules.json`，装上系统服务并等中台起来。`init` 发现 `config.json` 已存在会报「已经装过了」并退出，所以**在它之前不要手写 config.json**。`agent-autoloop up` 只负责启动（平时由系统服务调用），没 `init` 过直接 `up` 会提示先运行 `init`。其余细节以上游 README / INSTALL.md 为准，本文不复述。
- **验证**：
  ```bash
  test -x "$AGENT_AUTOLOOP_HOME/app/bin/agent-autoloop.ts" && test -e "$AGENT_AUTOLOOP_HOME/config.json" && test -e "$AGENT_AUTOLOOP_HOME/rules.json" && "$AGENT_AUTOLOOP_HOME/app/bin/agent-autoloop.ts" status
  ```
  （控制台直接执行这个文件做规则校验，所以它必须可执行。）
- **失败修复**：
  - 用户拒绝 → 停在这里，告诉用户没有内核无法继续，随时可以回来接着装（重入后从本步开始）。
  - 已有配置但规则或服务检查失败 → 按半初始化处理，保留所有现有文件和凭据，不删除配置、不覆盖密钥，也不盲目重跑 `init`；先查上游的恢复说明并验证恢复结果。
  - clone 失败（网络/目录已存在且非空）→ 目录非空时不要删，先 `git -C "$AGENT_AUTOLOOP_HOME/app" status` 看是不是已有的 clone，是就 `git pull`；否则换网络重试。
  - `init` 报「这台电脑上没找到 Claude Code 或 Codex」→ 按八平台表用所选平台的绝对路径和 `--command` 重试；不安装未选择的平台，不另造配置绕过 init。
  - 原生登记的规则 `check` 失败 → 原规则未替换、临时草稿已清理；修复校验原因后用同一平台和路径重入 1.4，不重跑 init、不删除凭据。`.before-native-registration` 保留转换前的规则；核对 `agents.agent.use` 为所选 `codex` / `claude`、`program` 为已验证的绝对路径，规则的 `to` 仍引用原 ID。
  - `init` 报端口被占（中台起不来）→ 先确认是不是本机已有另一份上游安装（回到「约定变量」的探测，改用那个目录）；确实不是时加 `--port <空闲端口>` 重跑 `init`。
  - 文件存在但不可执行 → 按上游 README 的安装方式处理（通常是 `chmod +x` 该文件并确保其解释器可用）。

### 1.5 核对 config.json 与宿主密钥【用户交互 ③：仅在缺宿主密钥时，用户在自己终端写入】

`config.json` 字段：`url` = 上游中台的监听地址（只能是 127.0.0.1）；`owner` = 宿主密钥（**凭据**）。样例见 [examples/config.example.json](../../examples/config.example.json)。正常情况下 1.4 的 `init` 已把两者都写好，本步只需跑下面的「验证」，通过就直接进入 1.6，**不打扰用户**。

只有验证报「缺 owner」时才做下面的动作（例如这台电脑是用上游 `join` 接入别人的中台、配置里本来就没有 owner）：

- **动作 A（你做）**：config.json 不存在（`init` 没跑成）时回到 1.4 重跑 `init`，不要手写 config.json。
- **动作 B（用户做）**：把下面这条命令原样发给用户，请对方在**自己的终端窗口**（不是聊天框）执行，按提示粘贴宿主密钥两次（屏幕不显示属正常）：
  ```bash
  cd "<本发布包绝对路径>" && AGENT_AUTOLOOP_HOME="<运行目录绝对路径>" node scripts/secret-write.mjs owner
  ```
  成功时输出 `已写入 config.json`。告诉用户：**不要把密钥发到聊天里**。
- **验证（只看有没有，不输出值）**：
  ```bash
  node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const ok=typeof c.url==="string"&&/^http:\/\/127\.0\.0\.1:\d+/.test(c.url)&&typeof c.owner==="string"&&c.owner.length>0&&!c.owner.startsWith("<");console.log(ok?"ok":"config.json 缺 url 或 owner");process.exit(ok?0:1)' "$AGENT_AUTOLOOP_HOME/config.json"
  ```
- **失败修复**（secret-write 退出码 0 = 写入成功，1 = 未写入；未写入时原文件不变，可直接重跑）：
  - `不允许的 key` → 命令里的 key 拼错，只能是 `owner` 或 `cloudflare-token`。
  - `请设置 AGENT_AUTOLOOP_HOME` → 命令缺了运行目录前缀，重发完整命令。
  - `config.json 读取或解析失败，未写入` / `config.json 格式不对，未写入` → config.json 已损坏：升级口径，告诉用户上游配置文件损坏，建议用上游 `agent-autoloop backup` / `restore` 恢复，不要自行删除或重写（里面还有其他密钥）。
  - `两次输入不一致，未写入` / `值为空，未写入` → 请用户重跑同一条命令。
  - 用户手里没有宿主密钥 → 请用户在**中台所在电脑**自己的终端运行上游 `agent-autoloop key new owner console` 为控制台新建一把（只显示这一次；用新名字 `console`，不要覆盖已有的 `owner`），再用上面的 secret-write 命令写入。

#### 初始化后保存平台选择

1.4 与本步验证都成功后，把下段作为 `node --input-type=module - "$AGENT_AUTOLOOP_HOME" '<所选平台JSON数组>'` 的标准输入执行，例如数组 `[{"id":"codex","model":""}]`。先校验再备份、原子合并；空模型保留原值，重复执行不写文件。不删除已有选择、主备、模型、项目或任何密钥；撤销平台另行明确处理。1.8 核实模型后以同一步回填精确 ID。

<!-- installer:save-selection -->
```js
import fs from 'node:fs';
import path from 'node:path';
const [root, input] = process.argv.slice(2);
let temporary;
try {
  const file = path.join(root, 'config.json');
  const original = fs.readFileSync(file, 'utf8');
  const config = JSON.parse(original);
  const rules = JSON.parse(fs.readFileSync(path.join(root, 'rules.json'), 'utf8'));
  if (!config.owner || !config.worker?.key || !config.source?.key || !config.url || !rules.agents || !Array.isArray(rules.rules)) throw new Error();
  const selected = JSON.parse(input);
  const ids = ['codex', 'claude', 'codebuddy', 'antigravity', 'easycode', 'gemini', 'opencode', 'qwen'];
  if (!Array.isArray(selected) || !selected.length || selected.some(item => !ids.includes(item?.id) || (item.model !== undefined && typeof item.model !== 'string'))) throw new Error();
  const merged = new Map((config.selectedPlatforms || []).map(item => [typeof item === 'string' ? item : item.id, typeof item === 'string' ? { id: item, model: '' } : item]));
  for (const item of selected) {
    const old = merged.get(item.id) || {};
    merged.set(item.id, { ...old, id: item.id, model: item.model || old.model || '' });
  }
  const next = [...merged.values()];
  if (JSON.stringify(next) !== JSON.stringify(config.selectedPlatforms)) {
    const mode = fs.statSync(file).mode & 0o777;
    const backup = `${file}.before-platform-selection`;
    if (!fs.existsSync(backup)) fs.writeFileSync(backup, original, { mode, flag: 'wx' });
    temporary = `${file}.selection-${process.pid}`;
    fs.writeFileSync(temporary, JSON.stringify({ ...config, selectedPlatforms: next }, null, 2) + '\n', { mode, flag: 'wx' });
    fs.renameSync(temporary, file);
    temporary = undefined;
  }
  console.log('平台选择已保存，模型与认证仍须分别核验');
} catch {
  console.error('未保存：先恢复完整初始化或修正平台选择；原配置与凭据保持不变');
  process.exitCode = 1;
} finally { if (temporary) fs.rmSync(temporary, { force: true }); }
```

### 1.6 登记执行者与持久项目根目录

- **动作**：
  1. 只为已选、已安装的平台登记执行者。1.4 的 `init` 通常已生成起步 `rules.json`，此时**不覆盖**；已有规则和 Agent 不替换。WorkBuddy/CodeBuddy 按用户已明确的用途登记：开发/编辑用 `dev`，审计/只读用 `audit`；新登记用途不明确时才询问，既有只读意图默认保留。使用下面的登记工具，不给 Hub 规则添加控制台私有字段。
  2. 逐项请用户确认 Git 仓库根路径，只选其明确选择的仓库，不扫描整个主目录。预览每个绝对路径，并验证目录存在且 `git -C <path> rev-parse --show-toplevel` 与该路径一致；不自动加入工作树、备份或依赖目录。
  3. 保留 `config.json` 其他字段，把规范化后的路径写入 `projectRoots`。用临时文件 + rename，并保留原文件权限。`AUTOLOOP_PROJECT_ROOTS` 仅作兼容入口，不作为持久保存方式。
  4. 项目列表是显式登记表：首次打开项目列表（网页或 App）时，控制台把当前能发现的项目自动写入 `$AGENT_AUTOLOOP_HOME/approved-projects.json`（0600），之后三端和 DAG 建链只认这张表。升级后核对条数与升级前列表一致；此后新增的本地仓库不会自动混入，需在顶栏「管理项目 → 扫描本地项目 → 多选 → 一键导入 NoMoTo」中有界扫描未纳入的本地 Git 工作区（支持全选/清空，单批上限 200）并自动配齐 DAG 与 PR 审阅规则；若项目已入库但后台规则接线失败，保留项目并点独立的「补齐规则接线」单独重试（零远端 Git 操作）；移出的项目记入 `removed`，不会被自动迁移带回（仍可显式扫描重新导入）。备份与恢复要连同此文件一起保留。
- **验证**：
  ```bash
  CHECK rules-draft
  AGENT_AUTOLOOP_HOME="$AGENT_AUTOLOOP_HOME" "$AGENT_AUTOLOOP_HOME/app/bin/agent-autoloop.ts" check "$AGENT_AUTOLOOP_HOME/rules.json"
  node scripts/doctor.mjs --phase local --json
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log("登记项目",r.projects.length,"已移出",(r.removed||[]).length)' "$AGENT_AUTOLOOP_HOME/approved-projects.json"
  ```
  上游校验退出码 0；doctor 对每个所选 CLI 与每个项目根目录分别列出状态。登录或 ACP 状态未知不得标成可用。
- **失败修复**：`rules-draft` 失败按其 detail 逐条修；上游 check 报错按提示修字段。执行端缺失时只登记已选平台；项目路径不是 Git 根时回到路径预览修正。

#### WorkBuddy 用途与受控开发桥接

CodeBuddy 的 `--permission-mode default` 是正常审批下的可写模式，`plan` 是计划模式；本集成仅使用这两种模式，不使用绕过审批的模式。先核对安装版本的帮助与 ACP 模式元数据（本轮只读盘点版本为 2.188.1），不能只凭可执行或握手成功宣称能开发。

上游原生 `use: "acp"` 的 `access: "edit"` 只允许工作区文件编辑和读/搜索，**所有 execute 请求都拒绝**，无法据此运行构建和测试。开发登记使用本控制台提供的 `console-acp` 插件：Hub 轮次转交本机控制台普通会话，复用 `src/session-permission.mjs`、模式落账核验、权限审计和会话内「允许一次/拒绝」回调。工作区编辑、测试按既有策略执行；强推硬拒绝；需要主人的操作继续显示权限卡。没有额外的全权限或绕过开关。

在最终安装目录运行，`--root` 是运行目录；插件记录本安装目录的绝对启动路径，迁移/移除安装目录前须重新登记。控制台须在同机运行并已登记项目根目录（包含派发 worktree）；桥接只接受直接回环访问，不接受公网或移动代理入口。

```bash
# 首次全新登记（尚未在 rules.json 登记 workbuddy 时，必须传 --worker 与 --executable）：
WORKER_NAME="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).worker.name)' "$AGENT_AUTOLOOP_HOME/config.json")"
CODEBUDDY_BIN="$(command -v codebuddy)"
node scripts/configure-workbuddy.mjs --root "$AGENT_AUTOLOOP_HOME" --agent workbuddy --intent dev --worker "$WORKER_NAME" --executable "$CODEBUDDY_BIN" --dry-run
node scripts/configure-workbuddy.mjs --root "$AGENT_AUTOLOOP_HOME" --agent workbuddy --intent dev --worker "$WORKER_NAME" --executable "$CODEBUDDY_BIN"

# 已有执行者：只预览。intent=dev 是用户明确选择开发后的变更；audit 明确保留只读。
node scripts/configure-workbuddy.mjs --root "$AGENT_AUTOLOOP_HOME" --agent workbuddy --intent dev --dry-run
node scripts/configure-workbuddy.mjs --root "$AGENT_AUTOLOOP_HOME" --agent workbuddy --intent dev
# 已明确只读的安装：原生 ACP + read + plan，不安装开发桥接。
node scripts/configure-workbuddy.mjs --root "$AGENT_AUTOLOOP_HOME" --agent workbuddy --intent audit
# 不传 intent：保留已有用途，不静默升级只读权限。
node scripts/configure-workbuddy.mjs --root "$AGENT_AUTOLOOP_HOME" --agent workbuddy
```

新登记还需 `--worker <已登记本机worker名> --executable <codebuddy绝对路径>`。非默认控制台端口使用 `--console-url http://127.0.0.1:<端口>`。工具在状态锁内生成草稿、执行上游 `check`、备份原规则，再原子替换；更新指定执行者和已生成三档的适配器/权限模式，保留各档模型、其他执行者、规则和配置。不修改登录或凭据。`config.json` 的 `selectedPlatforms` 仍按 1.1a 保存，不由此工具改写。

开发规则必须 `resume: false`：每轮业务新建普通会话，完成/失败时关闭并留存档；不恢复旧 ACP 进程，也不支持通用业务续跑。启动前由客户端生成请求身份，同一身份只启动一次且绑定完整启动参数；即使启动响应丢失，也按该身份取消。初始化期间取消会阻止后续业务提示词，取消先到时拒绝迟到的创建请求。

调度规则使用 `resume: true`：桥接依据调度事件绑定已登记项目，恢复同一 ACP 会话并重新核验权限模式；控制台重启后从运行目录的续接记录恢复绑定。卡片回答和定时复查沿用已有绑定，无法核验时停止，不新开业务会话。调度执行中需要用户批准的权限请求同时显示在对应调度会话。

开发桥接关闭 worker 会话时，先取消未答复的权限卡；ACP 取消和关闭请求各最多等待 1 秒，超时也继续关闭连接、留存会话与权限审计。随后终止本次启动拥有的进程：POSIX 使用独立进程组，先 SIGTERM、150 毫秒后 SIGKILL（含组内后代）；Windows 使用该子进程的 taskkill 进程树清理。清理结束才释放工作区槽位，不扫描或终止其他会话进程。交互式会话与 Hub 调度会话的关闭方式不变。

上游 Hub 即使规则为 `resume: false`，遇到损坏回执仍会携带上一轮 `session` 发送 `repairPrompt`。桥接返回的是私有请求标识：仅对同一工作区、命令和模型的已完成答复接受这种回执修复。控制台从私有记录取原始最终答复（包括待决问题和原回执），以新 ACP 会话的 `plan` 模式重写回执，并通过既有权限裁定和审计明确拒绝所有工具请求；不附业务分支操作提示，不重做文件编辑或命令。完整重写文本仍交给 Hub 原有回执解析器校验，不剥除损坏回执或伪造成功。私有记录只在当前控制台进程中保留；重启后或记录缺失时拒绝修复，不重跑业务。

并发、会话数量和同工作区唯一性沿用控制台限制；控制台离线、模式核验失败或调用超时会使轮次失败，不回退到其他执行者。只读审计保持原生 ACP 的限制。交互式普通 WorkBuddy 会话使用 `default`；设计会话批准前仍使用 `plan`，批准后才转 `default`。

验收应分别记录：规则 `check`、安装预览、ACP 初始化/新建及 `mode` 回读、假 ACP 的 edit/execute/拒绝/人工批准回调，以及在单独授权后执行的真实开发轮次。未发送推理提示词时，模型额度与实际开发可用性仍未验证；元数据不能证明认证或计费。

#### WorkBuddy 首次安装与升级后的真实验证

安装、版本命令、ACP 握手和模型目录均不消耗推理额度，也不证明真实调用可用。真实验证须另获模型额度授权：在隔离的 Git fixture 项目中，用户显式选择 WorkBuddy 创建普通会话，发出最小文本请求。未知状态允许试运行，不能悄悄改用 Codex。普通会话核验 `default`；设计会话核验批准前 `plan`、确认计划后 `default`；审计执行者仍保持 `read` / `plan`，不能因验证改为可写或使用 `full` / bypass。

服务端从 `session/new` 的模型元数据或 `session/set_config_option` 的 `configOptions` 回读报告模型，要求与精确请求 ID 相同后才发 prompt。别名与版本 ID 无等价证据时拒绝发送，不能把命令行参数当成实际模型。成功文本回复只证明该精确模型的连接可用，不等于文件编辑、测试、项目开发或计费验收。再在同一隔离项目独立验证最小文件改动、测试和审批/拒绝回调，保留项目、请求 ID、报告 ID 与结果的一致性。

分别检查平台基础默认模型和三档实际配置，不把一档成功推广为全部模型就绪。例如使用 `deepseek-v4.1-flash` / `glm-5.3` / `kimi-k3.1-pro` 三档时，逐档经普通会话或 Hub 的 `console-acp` worker 执行最小真实请求；基础默认 `gpt-6.1-sol` 另测。此处是核验步骤，不替用户设置模型，也不构成额度授权。模型目录的免费/积分文案仅为 CLI 原文标注，不能证明账户无需付费；目录未报告或未真实验证的 `hy4-flash` 不承诺可用。

目录列出的模型还可能受账号套餐限制。若 ACP 仅返回 `Internal error`，从本次 CLI 日志提取脱敏的模型 ID、错误码与原因；例如 `model [...] is not allowed for user type [personal_free_user]` 是账号无权调用，不能靠重启、放宽文件权限或重复请求解决。保留该模型未通过的结果，在已授权的配置范围内改用当前账号已实测可调用的精确模型，并核验变更后的默认模型和各档实际派发；多个档位可以使用同一可用模型，但不能宣称获得了套餐未开放的模型。保留受限模型则由用户恢复相应账号权限，不自动购买、升级套餐或切换身份。不得上传包含凭据的完整 CLI 日志。

两条受控路径共用运行目录私有 `acp-runtime-validation/` 记录，没有 HTTP 导入或 worker 自报证明入口。仅 `end_turn` 且有非空文本、模型精确匹配的成功 prompt 可记 `recent-success`；登录状态仍为 `unknown`。记录绑定注册平台及其三档启动配置、可执行文件/启动脚本的文件身份和精确请求模型，有效期 **6 小时**，以限制登录态、额度和服务状态变化造成的陈旧绿灯。配置/CLI 升级使旧证据失效，失败、中断或无文本回复覆盖本模型旧成功，已知认证失败使同配置其他模型旧成功失效。运行中显示验证中，不保留旧绿；验证来源和起止时间在管理后台逐模型展示。

升级后重复以上最小验证。失败时先查请求/报告模型、当前 CLI 版本和启动配置，再核对登录及额度；需本人登录时交回本人恢复，不能自动登录或调整权限。修复后由用户再次显式请求，不能后台反复消耗额度。过期或配置变化后的状态只是待重新验证，不能以旧成功对外报告验收完成。

### 1.7 启动控制台

- **先验证再动作**：控制台已在跑（`CHECK console-reachable` 通过）就跳过启动。
- **沙盒禁区（重要）**：若负责安装的 Agent 运行在 WorkBuddy 等沙盒终端内，**严禁**由 Agent 直接执行下面的后台启动命令或写 `~/Library/LaunchAgents/`（否则控制台进程会继承沙盒，后续拉起 `codebuddy --acp` 时因无法读取凭据文件而报 `Authentication required`）。请把启动命令交给用户在**系统原生终端**执行；也不要用自定义双击 `.app` 包装壳启动。
- **动作**：在不受沙盒限制的原生终端后台启动并把日志写进运行目录：
  ```bash
  mkdir -p "$AGENT_AUTOLOOP_HOME/logs"
  nohup env AGENT_AUTOLOOP_HOME="$AGENT_AUTOLOOP_HOME" AUTOLOOP_CONSOLE_PORT="$AUTOLOOP_CONSOLE_PORT" npm start >> "$AGENT_AUTOLOOP_HOME/logs/console.log" 2>&1 &
  ```
  需要开机自启时：新机器先在原生终端按[runtime-lifecycle §3 控制台登录自启](skills/configuring-runtime/runtime-lifecycle.md)（第 3 节）生成并加载用户级 LaunchAgent / systemd 服务（已建立服务的 macOS 机器再按[固定启动器与独立恢复](console-recovery.md)做一次性迁移）。注意：`codebuddy` 等全局 npm CLI 依赖 `#!/usr/bin/env node`，若 `node` 装在 `fnm`/`nvm` 目录下，需在自启单元或私有 env 文件中确保 `PATH` 包含 `node` 所在目录。不要让临时后台进程和自启服务争用端口。
- **验证**：
  ```bash
  CHECK console-reachable
  curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:$AUTOLOOP_CONSOLE_PORT/api/state"   # 期望 200
  # 若选择了 WorkBuddy/CodeBuddy，额外确认非沙盒会话认证探测未报 unauthenticated：
  CHECK selected-platform-codebuddy
  ```
  `console-reachable` 同时核对 NoMoTo 页面标识、`/api/state` 的 200 JSON 及 Hub 状态结构；只有 HTTP 200 不够，302/401/404、登录页或其他产品页面均不算就绪，且 `/api/state` 返回 200 本身也不证明控制台未处于沙盒中。
- **失败修复**（看 `$AGENT_AUTOLOOP_HOME/logs/console.log` 末尾）：
  - `请设置 AGENT_AUTOLOOP_HOME` / `读不到 …config.json` → 启动命令漏了环境变量，重启。
  - `缺少中台地址或本人密钥` → 回到 1.5。
  - `控制台启动失败：…EADDRINUSE` → 端口被占：先确认占用者是不是已在跑的本控制台（是就不用再启）；否则换一个端口，并在后续所有命令里用同一个 `AUTOLOOP_CONSOLE_PORT`。
  - `/api/state` 返回 502 → 上游内核没在跑或 `url` 端口不对：用 `"$AGENT_AUTOLOOP_HOME/app/bin/agent-autoloop.ts" status` 看中台是否在线，不在线就 `"$AGENT_AUTOLOOP_HOME/app/bin/agent-autoloop.ts" service install`（或前台 `up`）拉起，再核对 config.json 的 `url`。返回 401/403 → 宿主密钥不对，按 1.5 动作 B 写入正确的值。

### 1.8 确认模型分档【用户交互 ④：确认模型分档】

- **Easy Code 后台接入**（仅在已选择时）：安装并登录后，控制台自动发现 `easycode --acp`。打开「管理后台 → 平台与模型」核对 Easy Code 的会话握手、登录状态和精确模型清单，配齐三档并保存后，会生成可调度的 `hub-acp` 三档执行者与 `plugins/console-acp`、`plugins/hub-acp` 接线。Easy Code 目前不提供控制台「完全访问」开关；普通会话强制 `default`，设计会话批准前通过 `_dvcode/plan/set` 开启规划模式并回读 `_dvcode/session/status`，批准后关闭；所有工具请求仍走控制台权限矩阵。真实对话、工具调用和派发仍须另获模型额度授权后单独验收；仅 ACP 握手通过不能宣称已接通。
- **Antigravity 后台接入**（仅在已选择时）：此时控制台已在 1.7 启动。打开「管理后台 → 平台与模型」，确认 `agy acp` 握手和精确模型清单通过；失败时先修复，不保存为可用。按下方分档条件选择普通/设计会话平台、模型档位和工作分配后保存。档位值是控制台使用的组合标识，不是 ACP 清单原样返回的完整模型名；例如 `gemini-4-neon-high` 表示 ACP 基础模型 `gemini-4-neon` 与 `thought_level=high`。启动 ACP 时不传 `--model`，会话通过 ACP `session/set_config_option` 分别设置并回读核验 `model` 与 `thought_level`。完全访问默认开启，可在 Antigravity 行关闭；该设置不能覆盖设计会话批准计划前的 `plan` 模式。完成 1.6「保存平台选择」后运行 `CHECK selected-platform-antigravity`；退出码 0 且状态为 `pass` 才表示平台登记与探测通过，不等于真实会话或任务派发已验收。登录状态无法确认时保留「需本人核实登录」，不得报为已就绪。
- **普通会话真机验收**：保存后，在控制台新建一条平台为 Antigravity 的普通会话，发送最小可辨认请求；必须收到预期回复，并在会话详情/状态中核对实际模型（示例 `gemini-4-neon-high`）。若显示 `acp closed`、无回复或实际模型不符，回到 ACP 启动命令、登录态和模型设置修复后重试；不得仅凭后台可选、保存成功或 doctor 通过报告普通会话已接通。2026-12-04 本机已按此步骤创建普通会话，收到预期文本，回读模型为 `gemini-4-neon-high`。
- **Hub 任务派发与验收**：受控执行者使用随安装包提供的 `hub-acp` 后台执行器，轮次由 Hub 进程启动，不在控制台创建普通会话。模型档位标识随已登记执行器传递，在启动 `agy` 前剥除；后台通过 ACP 分别设置基础 `model` 与 `thought_level` 并回读核验，完全访问开关对应 ACP `accept-edits` 模式，关闭时使用 `default`。权限策略未允许的后台请求会拒绝并报告调度方，不能在不可见会话里等待。旧安装按会话与 DAG 完整接线教程预览并在另行授权的维护窗口迁移；仅更新软件包不会改运行中规则。握手、普通会话成功或后台保存均不能代替任务验收：经单独授权后派发低风险任务，核对结果和实际模型档位；未真机验证时不得报告任务平台已接通。
  - **本机验收记录（2026-12-04）**：保存档位设置后，`dag.multiagent-autoloop.dev.light` 的 dry-run 仅匹配 `antigravity-tier-light`。Hub run `580` 完成只读核答；任务结果符合预期。ACP 运行时校验记录的 requested/reported model 均为 `gemini-4-neon-high`；管理后台当前 `fullAccess=true`。由此确认 Antigravity 任务档位通过本机 `console-acp` 桥接实际派发成功。

- **先判断平台数**（你做，不问用户）：
  ```bash
  curl -s "http://127.0.0.1:$AUTOLOOP_CONSOLE_PORT/api/admin/platform-models" | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));const w=r.platforms.filter(p=>p.access!=="read");console.log("可写平台数",w.length,w.map(p=>p.name).join("、"));process.exit(w.length>=2?0:1)'
  ```
  - 退出码 0（≥ 2 个已核实认证且可写平台）→ 走下面的动作。
  - 退出码 1（平台不足）→ 跳过分档，不打扰用户；单平台新装在 1.9 完整迁移时沿用唯一登记平台建立不分档设置、无备用；未核实认证的平台不能计入可写平台数。
- **动作**：请用户打开 `http://127.0.0.1:50761` →「管理后台」→「平台与模型」。核对每个平台展示的精确模型 ID 和状态；保留用户已有模型字符串。只从已发现目录选择模型，确认轻/标准/重档与工作分配后保存，并把用户确认的精确模型 ID 回填到 `config.json.selectedPlatforms`。同一页面「计费方式」区为每个平台选择「套餐」或「按量计费」（确实不确定可留「尚未设置」）。升级迁移与页面保存共用启动器安装逻辑，为已设置计费方式且能找到 CLI 的原生 Codex / Claude 在 `billing-launchers/` 补装启动器。Windows 沿用原执行程序。
- **验证**：
  ```bash
  curl -s "http://127.0.0.1:$AUTOLOOP_CONSOLE_PORT/api/admin/platform-models" | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));const ok=Boolean(r.lastSaved)&&r.platforms.some(p=>p.tiers);console.log(ok?"ok":"分档尚未保存");process.exit(ok?0:1)'
  # 计费方式：逐平台打印，unknown 表示尚未设置（允许，但费用只显示未确定）
  curl -s "http://127.0.0.1:$AUTOLOOP_CONSOLE_PORT/api/admin/platform-models" | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(r.platforms.map(p=>p.id+"="+p.billingMode).join(" "))'
  ```
- **失败修复**：页面提示「三档要么都填，要么都不填」或「模型名不合法」→ 按提示改后再保存；「主/备平台必须是已登记的平台」或「主平台和备用平台不能相同」→ 在「工作分配」里改选两个列表中实际存在的不同平台；「是只读执行者，不能承担…」→ 选可写平台；平台列表为空 → 回到 1.6 检查 `agents` 登记。
- **配置一致性**：`config.json.selectedPlatforms[].model`、基础默认、三档、角色主备、会话平台与 `projectRoots` 六处如何互相咬合、基础默认被账号限制时怎么改（管理后台不编辑基础默认），按 [configuring-runtime 技能](skills/configuring-runtime/SKILL.md) 的「配置一致性」表执行；`selectedPlatforms` 回填的是模板执行者的基础默认精确 ID。
- 工作分配显示所有登记平台并解释禁用原因。只读 WorkBuddy 配齐三档后可用于审阅，保持 `read` / `plan`，不能用于开发、调度或可写会话；明确选择开发的登记走 1.6 的 `console-acp` / `edit` / `default` 桥接，三档生成保留这套模式。积分仅展示 CLI 原文，不根据模型 ID 宣称免费或补造未上报模型。

### 1.9 阶段一总自检

#### 接通调度会话

先在「管理后台 → 平台与模型」配置主备平台与档位，确认执行者登记和接单程序在线。在安装包根目录预览完整接线：

```bash
export CONSOLE_DIR="$(pwd -P)"
export CONSOLE_URL="http://127.0.0.1:$AUTOLOOP_CONSOLE_PORT"
node scripts/migrate-session-wiring.mjs --root "$AGENT_AUTOLOOP_HOME" --console-dir "$CONSOLE_DIR" --console-url "$CONSOLE_URL" --dry-run
```

随后严格执行 [会话与 DAG 接线教程 §2](session-wiring-guide.md#2-执行链必须这样连) 的维护步骤：核实监听来源、私有备份及空闲状态，停止本安装的控制台、Hub、worker 与自启监管，再运行同一入口的 `--maintenance` 应用；按原方式重启服务并核验实际来源。迁移中断时保持停止，按教程执行 `--maintenance --recover`，再预览和应用。不要用旧 `configure-scheduling` 的局部安装替代本步骤。

统一入口安装受控原生桥、调度消息/动作、项目 DAG 开发/审阅及档位消费者，并在容量缺失时持久化默认值 4，保留已有有效配置。继续完成教程 §3–6 的实际项目工作区、允许/拒绝续接、容量与 doctor 验证。不得以提示词“核对目标项目”替代 ACP 和进程的实际绑定；静态路由检查不证明执行成功，也不得恢复用户主动暂停的规则。

#### 接通普通会话 PR 审阅

普通会话 PR 审阅与 DAG 节点审阅是两条独立链。完整接线迁移不安装前者；仅有开 PR 自动投事件的代码或 DAG 审阅规则不算接通。使用包含 `install-pr-review-wiring.mjs` 的安装包，在包根目录设置已登记的可写 Hub 原生 Codex/Claude 执行者、绝对项目路径和该项目的 GitHub 仓库：

```bash
node scripts/install-pr-review-wiring.mjs --project "$PROJECT_DIR" --console-dir "$CONSOLE_DIR" --agent "$REVIEW_AGENT" --repo "$REVIEW_REPO"
node scripts/install-pr-review-wiring.mjs --project "$PROJECT_DIR" --console-dir "$CONSOLE_DIR" --agent "$REVIEW_AGENT" --repo "$REVIEW_REPO" --apply
```

先检查预览，再应用；安装器会校验完整规则、备份原文件并原子替换。已有同名规则或同来源的重叠事件订阅时停止，先核实冲突，不覆盖或删除自定义规则。重入应显示无需更改。审阅与返工规则固定在所选仓库执行，巡检白名单只包含该仓库；其他仓库需要自己的明确接线。安装器为审阅链创建独立的 `full` 后台执行者，因为 Codex 的 `edit` 沙箱不能访问 GitHub；这意味着该后台进程具有本机完整访问权限，应只用于受信的审阅与返工工作。审阅使用独立 worktree、审阅占位和 `review-claim.mjs merge`，不以普通会话替代后台轮次。

在 Hub 状态核实 `chain.pr.review`、`chain.pr.rework` 各有一个未暂停接收者，且 `PR审阅链巡检` 每 5 分钟运行；再用已授权的真实 PR 验证事件实际路由到审阅 run、占位、结论回传和必要的返工复审。仅显示“已登记”或 Hub 收到事件不证明已派发；检查事件的 `routed` 和关联 run。原事件若在安装前已被 Hub 接收但未匹配规则，同一事件 ID 的重复投递不会自动补派，须先检查记录并按运行环境的补派流程处理，避免重复审阅。安装包更新或 PR 合并本身不改运行中的规则。

- **验证**：`node scripts/doctor.mjs --phase local`，退出码 0、末行 `结果：全部通过`。
- `scheduling-route` 检查缺少 `scheduling.message` 接收规则时，调度会话未接线，不得报告安装完成。上游 `init` 的试运行规则不包含本控制台的调度规则；规则存在也只证明静态匹配，需另核验是否暂停、执行者、项目工作目录与权限，再通过受控派发验证。
- 原生 Hub 规则的静态 `cwd` 不是用户项目绑定；受控桥必须验证事件项目/节点 worktree 后作为实际会话工作区。不能为通过检查擅自改变执行者权限，现有自定义规则不覆盖或删除。
- doctor 中出现「需本人核实登录」或「ACP 握手未验证」时，保留为未验收状态，不把它改写成平台可用；ACP `initialize` 仅核验协议适配，不代表认证或模型调用成功。只对用户实际选择的平台逐项检查。
- **失败修复**：按每个 `✗` 项下的「修复：」处理，回到对应步骤，修好后重跑本步。
- **交付**：告诉用户「本机控制台已可用：http://127.0.0.1:50761（只有这台电脑能打开）。要连接手机 App 或另一台 Mac 客户端，可直接在网页『设备授权管理』开启官方免域名远程通道（无需域名、无需外部账号、支持同 Wi-Fi 6 位码 / 扫码 / 一键复制粘贴三合一绑定）」

### 1.9a 新用户装完后的第一次使用说明（交付时用人话讲清）

安装 Agent 在向用户交付「安装完成」前，除了给出自检证据与访问地址，还要用非技术语言确认以下当前真实产品行为（让用户装完知道怎么用、不会误解）：

1. **登录与后台模型**：浏览器打开控制台即可进入本机会话；后台消耗的是所选 CLI 平台自己的模型额度。管理后台「平台与模型」里确认当前三档模型与全访问能力开关符合主人选择，不替用户擅自开启全访问。
2. **新建项目的 GitHub 公开/私有可选**：网页与安卓 App「新建项目」里有「远端仓库可见性」单选——**默认「私有」**，也可主动选「公开」（界面明确提示公开仓库任何人可见）。创建在 `gh` 当前登录账号名下；服务端推送前会核验远端真实可见性，若与所选不符会中止推送并保留本地仓库供重试，不会把私有内容误推到公开仓库。
3. **启动锁默认关闭与字号**：Mac、安卓、鸿蒙首次启动会出现启动锁引导页，用户可自行选择开启或「暂不开启」（默认关闭、记住选择）。开启前会当场做系统生物识别/密码验证；锁定期间不可绕过。需要放大字体时在各端设置/偏好里选五档字号（安卓也可继续跟随系统字体）。
4. **发附件规则**：会话内可发送任意类型附件，**单文件不超过 5MB、合计不超过 30MB**；超限文件逐个单独提示未添加，不影响其余附件发出。若之前旧包发附件失败，先确认已升级到 v2.5.0 及以上版本并重试。
5. **解绑保护**：Mac 与鸿蒙手动解绑前要通过系统身份验证并二次点击确认（取消不会解绑）；后台因凭证失效自动清理时不会乱弹验证框。
6. **官方安装包与鸿蒙下载边界**：安卓 APK、Mac DMG、控制台服务端 tar.gz 只从官网（`https://nomoto.socialmore.net/`）或 GitHub 正式 Release 下载并核对 SHA-256。**鸿蒙当前只提供华为官方邀请测试，不在官网或公开 GitHub 提供安装包下载**；受邀用户按华为邀请通知安装，未受邀不要引导去公开页面找鸿蒙包。若需要远程公网连接再按阶段二走官方免域名通道或自有域名 Access。

---

## 阶段二：远程连接 + 手机 App / Mac 客户端（官方免域名通道）

> 本手册不再提供新的自有域名接入步骤；此前已按自有域名配置好的服务端与网页访问配置不要改动；但 Android App 自 v2.5.0 起已停用旧的自有域名连接，手机需按下文重新绑定。

### 2.0 官方免域名内嵌应用级 VPN + 三合一绑定

- **服务器部署与运维索引**：官方 `vpn-service` 的生产部署拓扑、带宽/容量口径、只读日志检查与升级/回滚步骤见 [`relay-operations.md`](relay-operations.md)。本节描述用户绑定流程；不要从这里复制旧临时部署命令去变更生产服务器。
- **适用**：不想买域名、不想注册 Cloudflare/第三方 VPN 账号，只装 NoMoTo 应用本身即可连接本机控制台（**不装第二个软件、不占系统全局 VPN**）。
- **安全边界**：本机控制台仍**严格只监听 `127.0.0.1`**；内置通道桥（`src/app-vpn.mjs`）仅回环转发经设备独立凭证鉴权的 `/api/mobile/*` 请求（强制带 `x-app-vpn-forward: 1` 隔离守卫，严禁访问 `/api/devices` 等管理后台路由）；局域网发现与配对端口（`src/wifi-pair.mjs`）**仅在点击生成绑定后的 10 分钟显式窗口内临时开启**，到期/兑换成功/6 位对位码连错满 3 次立即关闭归零，全程采用 X25519 + 6 位码 HKDF-SHA256 / AES-256-GCM 加密信封交换，**零明文设备令牌**；解绑设备 1 秒内主动掐断活跃通道流并吊销票据。
- **同机轻量云隔离部署（自建或运维 `vpn-service` 时）**：
  - 独立服务包 `vpn-service/` 仅依赖 Node 24 原生 `http/https/http2/crypto` 与 RFC 6455 多路复用升级帧，可与官方集中推送服务 `push-service/` 合住同一台轻量云服务器，**端口与数据目录必须完全物理隔离**（服务启动强制校验 `VPN_SERVICE_DATA_DIR !== PUSH_SERVICE_DATA_DIR`）：
    ```bash
    VPN_SERVICE_HOST=127.0.0.1 VPN_SERVICE_PORT=50781 \
      VPN_SERVICE_DATA_DIR=/var/lib/nomoto-vpn-service \
      PUSH_SERVICE_DATA_DIR=/var/lib/nomoto-push-service \
      VPN_SERVICE_MAX_RELAY_BYTES_PER_SEC=524288 \
      npm --prefix vpn-service start
    ```
  - 由前置 Nginx/Caddy 终结 HTTPS 与 WebSocket `Upgrade` 反代至 `127.0.0.1:50781`；服务内置按主机 `peerId` 与客户端 `deviceInstallId` 双令牌桶限流，并对 `/download` 或 `> 5MB` 响应流自动施加单设备流式限速（默认 `512 KB/s`）。
- **开启通道与三合一单次消费绑定步骤**：
  1. 在电脑浏览器打开 `http://127.0.0.1:$AUTOLOOP_CONSOLE_PORT` → 点顶栏「设备授权」→ 在「官方免域名远程通道（内嵌应用级 VPN）」填入官方/自建 `vpn-service` HTTPS 地址（仅同局域网配对时可留空）并点「开启官方免域名通道」，随后点「生成一次性二维码」。
  2. 页面一次性生成同源三份凭证（10 分钟有效，**任一入口绑定成功其余立即作废**）：
     - **方式 ① 同 Wi-Fi 自动发现 + 6 位对位码（免扫码、免复制）**：手机 App 或另一台 Mac 客户端点「扫描同 Wi-Fi」，输入电脑屏幕上的 **6 位一次性对位码** 点「6 位码一键绑定」——**一次配对同时开通局域网直连与外网应用级 VPN 凭证**，出门切 5G 无缝续连且共享同一稳定控制台分区（`con_<sha256(peerId)前16位>`，草稿与令牌不丢失）。
     - **方式 ② 相机扫码 / 相册截图识别**：对准电脑屏幕二维码或选截图完成绑定。
     - **方式 ③ 跨网无相机设备「一键复制 → 粘贴连接」**：点电脑页面备用绑定码旁的「一键复制」（完整 `autoloop://bind?route=...&peer=...&fp=...&token=...` 寻址串），在无相机 Mac 台式机或平板点「粘贴完整备用绑定码连接」一步直连。
  3. 绑定后客户端顶栏与设置页如实展示四态链路：**`点对点直连` / `官方兜底中转` / `目标电脑离线`**（存量自有域名环境另显示 `自有域名`）；弱网或断连时保留主界面与未提交草稿，仅在顶部展示非阻塞重连横幅。

---

### 2.6 手机 App 下载与绑定【用户交互：手机安装 App 并扫码】

先按 2.0 开启官方免域名远程通道（仅同一局域网使用时可不开）。

- **动作**：
  1. 从国内高速镜像 [https://nomoto.socialmore.net/](https://nomoto.socialmore.net/#download) 或官方 [GitHub Releases](https://github.com/halfmoon82/nomoto/releases)（`halfmoon82/nomoto` 与历史名称 `halfmoon82/multiagent-autoloop` 双向等价兼容，更名后自动重定向）分开定位：控制台安装包在正式 `v*` release，Android APK 在正式 `app-v*` release，macOS 桌面端 DMG 在正式 `desktop-v*` release（排除 draft/prerelease），不假定同版号或同一页面有 APK，不用可能指向其他产品线的 `/releases/latest` 找 App。读取对应 App release 的实际附件名、下载链接和随附校验和；若该版未附 APK 或校验和，如实报告缺失，不编造路径或声称控制台 `manifest.json` 提供 APK 校验。请用户下载实际 APK 附件并在 Android 安装（需允许「安装未知来源应用」）。
  2. 用户在电脑浏览器打开 `http://127.0.0.1:$AUTOLOOP_CONSOLE_PORT` →「设备授权」→「生成一次性二维码」（10 分钟内单次消费有效，同时展示二维码、同 Wi-Fi 6 位对位码与一键复制备用绑定码）。
  3. 用户在手机 App 或 Mac 客户端的「设备绑定」页任选其一完成绑定：① 同 Wi-Fi 下扫描发现并输入 **6 位对位码**；② 点「相机扫码/选截图」扫电脑上的二维码；③ 无相机或跨设备时点电脑端「一键复制」完整绑定码后粘贴连接。
- **验证**（你做，不需要用户提供任何令牌）：
  ```bash
  curl -s "http://127.0.0.1:$AUTOLOOP_CONSOLE_PORT/api/devices" | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));const n=r.devices.filter(d=>d.status==="authorized").length;console.log("已授权设备数",n);process.exit(n>0?0:1)'
  ```
  退出码 0 即绑定成功，网页「设备授权管理 → 已绑定设备」里也能看到这台手机。App 首页能刷出任务列表，说明手机到 `/api/mobile` 的整条链路是通的。
  设备令牌保存在 App 内部，用户看不到，所以**不要向用户索要**。doctor 的 `mobile-api` 项需要设备令牌，正常安装时它保持 skip，远程接入收尾以上面的验证为准，不要求它 pass。
- **失败修复**：
  - 绑定失败「二维码已过期」或一次性令牌已用 → 回到第 2 步重新生成二维码。
  - 同 Wi-Fi 找不到控制台 → 确认两台设备在同一网络，且仍在生成绑定后的 10 分钟窗口内；否则改用扫码或粘贴绑定码。
  - 外网连不上 → 确认网页「设备授权」里官方免域名通道已开启、电脑未休眠。
  - 设备被「解除授权」后 → 重新生成二维码再绑定。
- **交付**：告诉用户「手机已绑定。开启官方远程通道后，可在外网用 App 管理；远程通信经官方中转服务器转发，传输用 HTTPS 加密，中转端不做端到端加密。解绑设备在网页『设备授权管理』里操作。」

### 2.7 原生鸿蒙客户端（HarmonyOS NEXT / Pura X Max）内部分发装机与原地转正上架

原生鸿蒙独立客户端位于 `harmony/`（Stage 模型，独立正式包名 `cool.autoloop.console.hm`，与 Android 版 `cool.autoloop.console` 物理隔离；全端零麦克风权限、零全局 VPN 权限，原生桥仅向顶层 `nomoto://console` 主框架开放）。构建采用两级核验机制，所有签名证书与密钥库严禁放入代码仓库。

- **第一级：无真机 UDID 时的离线契约与语法核验（CI / 新机到手前）**
  - 在未安装闭源 `hvigorw` 或尚未写入真机 `.p7b` Profile 的机器上直接运行：
    ```bash
    node scripts/build-harmony.mjs --unsigned-verify
    ```
  - 脚本自动核验 `cool.autoloop.console.hm` 包名、权限禁令、`NomotoSchemeHandler` 路由白名单一致性、`NativeCapabilities` 顶层来源守卫及全部 `.ets`（含合成 Stage 页面 `pages/Index.ets`）的 HarmonyOS NEXT ArkTS 严格编译子集（零 `unknown`/`any`、零对象/迭代器展开、零 `globalThis`/非鸿蒙全局对象、零 `typeof` 类型查询与受限 TS 工具类型、零解构与匿名内联对象类型）；当 `~/.config/autoloop/harmony-signing.env` 尚未配置真机 `.p7b` 时输出 `SIGNING_PROFILE_PENDING_DEVICE_UDID` 并以退出码 `0` 完成核验。
  - 该脚本还会即时合成并校验完整的 Stage 构建工作区：将 `public/` 控制台静态资源打包进 `rawfile/console/`，并生成/校验 `entry/build-profile.json5`、`entry/hvigorfile.ts`、`oh-package.json5`、`resources/base/*` 与 `pages/Index.ets` 等骨架文件，确保无需闭源 `hvigorw` 也能通过契约核验。可选加 `--stage-dir <dir>`，将上述内容导出为一个已解包、可直接用 DevEco Studio 打开的工程目录。
- **第二级：Pura X Max 真机到手后的个人内部分发签名打包与装机**
  1. 连接华为真机执行 `hdc shell bm get --udid` 读取设备 UDID，在华为 AppGallery Connect 登记调试/内部测试设备并为包名 `cool.autoloop.console.hm` 导出包含该 UDID 的 `.p7b` Profile（如需鸿蒙系统级通知与角标，同步在控制台服务端独立配置 `huaweiHarmony` Push Kit v3 凭据并申请华为「工作事项提醒」自分类权益；获批前 `⚙ 设备与偏好` 会如实展示系统频控状态）。
  2. 在仓库外的 `~/.config/autoloop/harmony-signing.env`（权限 `0600`）写入本机签名材料路径：
     ```bash
     mkdir -p "$HOME/.config/autoloop" && chmod 700 "$HOME/.config/autoloop"
     umask 077
     cat > "$HOME/.config/autoloop/harmony-signing.env" <<'EOF'
     HARMONY_PROFILE_P7B=$HOME/.config/autoloop/certs/autoloop-hm-debug.p7b
     HARMONY_STORE_FILE=$HOME/.config/autoloop/certs/autoloop-hm.p12
     HARMONY_CERT_FILE=$HOME/.config/autoloop/certs/autoloop-hm.cer
     HARMONY_KEY_ALIAS=autoloop_hm
     HARMONY_STORE_PASSWORD=<你的密钥库口令>
     HARMONY_KEY_PASSWORD=<你的密钥口令>
     EOF
     ```
     此处必须使用带引号的 `<<'EOF'`（禁止 shell 提前插值），以保护口令中的 `$`、反引号等特殊字符原样落盘，同时让 `$HOME` / `~/` 以字面量写入。`scripts/build-harmony.mjs` 在打包时会自行展开证书路径中的 `$HOME` 与 `~/` 前缀；若 `harmony-signing.env` 已存在但引用的 `.p7b`/`.p12`/`.cer` 文件缺失、无效或存在无法展开的变量，脚本会以非零退出码「失败即报错」，绝不静默降级回退到 `--unsigned-verify`。
  3. 执行正式打包并校验哈希：
     ```bash
     node scripts/build-harmony.mjs
     shasum -a 256 -c hap/nomoto-harmony-*-arm64.hap.sha256
     ```
     产出 `hap/nomoto-harmony-<version>-arm64.hap` 及同名 `.hap.sha256`。可通过 `hdc install hap/nomoto-harmony-<version>-arm64.hap` 直装，或在控制台会话「产物 / 下载内容」直接下载，装机后与 2.6 一样通过同 Wi-Fi 6 位对位码、鸿蒙相机扫码/相册识码或粘贴 `autoloop://bind` 备用码完成三合一绑定（支持 `>= 600vp` 阔内屏多控制台保活标签栏与 `< 600vp` 外屏快切胶囊无缝接续）。
     真正的 PushKit v3 系统推送、ScanKit 扫码、AssetStore TEE 安全存储与生物识别解锁，均由 HarmonyOS NEXT 系统 Kit 提供：只有在完成 UDID `.p7b` 签名并经 `hdc install`（或应用市场）安装到真机后，这些能力才会随系统运行时下发；离线或无 UDID 签名的包不具备这些系统级权限。
- **大文件下载与当前安全交互（2.5.1 口径）**：产物 `downloadArtifact` 改按 8MB 一块 Range 分块拉取再拼接，避免百 MB 级文件整包下载撞中转单次响应上限报 502（上限 300MB；对端不支持 Range 返回 200 时回退整包；后续块非 206 直接报错，不拼残缺文件）。外屏输入时自动收起底部导航防键盘遮挡。手动解绑需先过系统身份验证并在 4 秒内二次点击确认（取消或超时均不解绑）；启动锁默认关闭，开启前当场系统验证；支持五档整页字号缩放。
- **邀请测试与公开上架的渠道边界（硬约束，2.5.1 起）**：
  - 在主人未明确决定公开分发前，鸿蒙安装包**只通过华为官方邀请测试（或受邀本人设备 `hdc install` 直装）分发**。仓库是公开仓库，因此**不得把鸿蒙 `.app` / `.hap` 挂到公开 GitHub Release 附件，也不得传到 OSS 下载站、官网下载页或修改 `catalog.json` / `releases/latest/` 指针**；如需留存代码版本对应关系，只打不含安装包附件的 `harmony-v<semver>` 纯源码标签。客户端检查更新（`kind=harmony`）在无公开 Release 时优雅返回 `no-release`，不会误推 Android `.apk`。
  - 后续主人明确授权公开上架后，再把正式上架证书签出的安装包按当时拍板的公开渠道发布；届时也不要改 `cool.autoloop.console.hm` 包名。

---

## 附：重入速查

| 现象 | 从哪步续 |
| --- | --- |
| `CHECK node-version` 不过 | 1.1 |
| `node_modules` 缺失 | 1.2 |
| `home-layout` 缺 `app/bin/agent-autoloop.ts` | 1.4 |
| `home-layout` 缺 `config.json` | 1.4（上游 `init`） |
| owner 验证不过 | 1.5 |
| `home-layout` 缺 `rules.json` 或 `rules-draft` 不过 | 1.6 |
| `scheduling-route` 不过 | 1.9，先核实调度接线与权限 |
| `selected-platform-*` 未通过或待核实 | 1.1a |
| `project-root-*` 不过 | 1.6 |
| `console-reachable` 不过 | 1.7 |
| 分档验证不过（≥ 2 个可写平台时） | 1.8 |
| `mobile-api` 不过 | 2.6 |
