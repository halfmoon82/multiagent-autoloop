# NoMoTo macOS 桌面客户端（Apple Silicon DMG）安装、首次打开与回退指引

本指引适用于 **NoMoTo macOS 桌面客户端** 首批自用与小范围分发安装包（决策口径：`d-dmg-distribution`）。

- **支持芯片与系统**：Apple Silicon（`arm64`，M1 / M2 / M3 / M4 系列 Mac），macOS 13 Ventura 及以上版本（首版不提供 Intel `x86_64` 安装包）。
- **签名与公证策略**：安装包已完成本机 Apple Silicon `arm64` ad-hoc 签名，**首版不走付费苹果开发者公证（Notarization）**；首次启动按下方第 3 步做一次系统 Gatekeeper 放行即可正常长期使用。
- **安全与隔离边界**：DMG 安装包内**仅包含**桌面客户端壳与官方满幅图标资源，**不包含** `AGENT_AUTOLOOP_HOME` 运行目录、`rules.json`、`config.json` 或任何服务端密钥；安装或卸载客户端对既有服务端控制台零改动。

---

## 1. SHA-256 完整性校验（挂载前必做）

将 `NoMoTo-macOS-arm64.dmg` 与同名校验文件 `NoMoTo-macOS-arm64.dmg.sha256` 放在同一目录，在「终端（Terminal）」进入该目录执行：

```bash
shasum -a 256 -c NoMoTo-macOS-arm64.dmg.sha256
```

预期输出必须为：

```text
NoMoTo-macOS-arm64.dmg: OK
```

> 若输出 `FAILED`、提示找不到校验文件或哈希值不一致，说明安装包传输不完整或已被篡改，**请立即删除该 `.dmg` 文件并重新获取，严禁挂载安装**。

---

## 2. 挂载与拖拽安装

1. 双击校验通过的 `NoMoTo-macOS-arm64.dmg` 挂载磁盘映像。
2. 在弹出的 `NoMoTo` 窗口中，将左侧 **NoMoTo.app** 图标直接拖入右侧 **Applications（应用程序）** 文件夹。
3. 等待复制完成后，在访达（Finder）侧边栏点击 `NoMoTo` 旁的推出图标卸载磁盘映像。

---

## 3. 未公证首次打开 Gatekeeper 放行步骤

由于首版为自用/小范围包、未走付费苹果公证，从「应用程序」首次双击 `NoMoTo.app` 时，macOS Gatekeeper 可能会弹出「Apple 无法验证“NoMoTo”是否包含恶意软件」或「未验证开发者」提示。按以下任一方式做**一次性放行**：

### 方式 A：通过「系统设置 → 隐私与安全性」放行（推荐，兼容 macOS 13–15+）

1. 在弹出的系统安全提示框中点击 **「完成」**（或「好」，**不要点移到废纸篓**）。
2. 打开 **系统设置（System Settings） → 隐私与安全性（Privacy & Security）**。
3. 向下滚动到底部「安全性」区域，可以看到关于“已阻止使用 NoMoTo”的提示，点击右侧 **「仍要打开」**。
4. 在确认弹窗中再次点击 **「仍要打开」** 并通过 Touch ID 或本机登录密码验证，应用即可正常启动（后续再次打开无需重复放行）。

### 方式 B：访达右键打开（macOS 13 / 14 快捷方式）

1. 打开「访达 → 应用程序」，按住 `Control` 键（或鼠标右键）点击 **NoMoTo.app**，在菜单中选择 **「打开」**。
2. 在弹出的确认框中点击 **「打开」** 即可。

### 方式 C：浏览器下载隔离属性清理（仅在提示“已损坏，无法打开”时使用）

若经浏览器或聊天工具中转下载被附加了 `com.apple.quarantine` 隔离属性，**在已完成第 1 步 `shasum -a 256 -c` 校验且结果为 `OK` 的前提下**，可在终端执行：

```bash
xattr -dr com.apple.quarantine /Applications/NoMoTo.app
```

---

## 4. 首次绑定多台控制台与菜单栏常驻说明

1. **绑定控制台（客户端消费方）**：
   - 首次启动直接进入客户端「绑定控制台」页面；
   - 在目标控制台的网页端打开「设备授权管理」生成一次性二维码与绑定码；
   - 回到 Mac 客户端粘贴完整绑定码、选择二维码截图图片识别，或开启摄像头扫码即可绑定并在新标签页打开；
   - 点击顶部标签栏右侧 `+ 绑定 / 管理控制台` 可继续绑定第 2 台及更多控制台（如公司主力机 + 家里主机），各台控制台运行在独立隔离分区（`persist:console-<id>`），设备令牌加密存于 macOS 钥匙串，切换标签页不重载、不丢会话草稿。
2. **菜单栏常驻与通知生命周期**：
   - 首次打开时请允许 macOS 系统通知权限（若曾关闭，点击客户端顶部黄色提示条可一键跳转系统通知设置恢复）；
   - 点击窗口左上角**红色关闭按钮**仅隐藏主窗口，应用会自动驻留 macOS 顶部菜单栏（透明单色官方图标）持续监听全部已绑定控制台并推送 5 类多行长文通知，点击通知直达对应控制台标签与事项；
   - 按 **`Cmd+Q`**（或在顶部菜单栏图标菜单点击「彻底退出 NoMoTo（Cmd+Q）」）才会彻底退出进程，退出后立即停止后台轮询且不再弹窗。

---

## 5. 卸载与回退说明（不影响既有服务端控制台）

如需卸载 Mac 桌面客户端或回退至纯网页端访问：

1. **彻底退出客户端**：在 `NoMoTo` 激活状态下按 **`Cmd+Q`**，或点顶部菜单栏图标选择「彻底退出 NoMoTo（Cmd+Q）」（若开启过开机自启，先在菜单栏菜单取消勾选开机自启，或在「系统设置 → 通用 → 登录项」中移除）。
2. **（可选）解绑设备凭证**：可在卸载前进入客户端「绑定 / 管理控制台」对各控制台点「解绑」立即吊销令牌，也可随时在网页端控制台「设备授权管理」撤销该 Mac 设备。
3. **移除应用本体**：在「访达 → 应用程序」中将 **NoMoTo.app** 移到废纸篓。
4. **（可选）清理本机客户端缓存与绑定记录**：如需彻底清除本机保存的控制台绑定元数据与各标签独立分区缓存，在终端执行：
   ```bash
   rm -rf "$HOME/Library/Application Support/nomoto-desktop"
   ```
5. **无损回退保障**：卸载 Mac 客户端**不会影响**任何正在运行的服务端控制台进程、Autoloop Hub、`AGENT_AUTOLOOP_HOME`、`rules.json`、进行中的会话或 DAG 编排任务；卸载后可立即无缝回到浏览器继续访问各控制台网页端。

---

## 6. 本机打包与自动化校验命令（供构建与发布核验）

```bash
# 1) 生成官方满幅无白底 .icns 与透明单色菜单栏模板图（默认输出至 desktop/build/icons）
node desktop/scripts/gen-mac-icons.mjs

# 2) 免 Electron 运行时预检（图标满幅无双层白底 + 敏感文件/运行目录拦截 + 体积守门）
node desktop/scripts/build-dmg.mjs --dry-run

# 3) 完整构建 Apple Silicon arm64 DMG 与同名 .sha256（需已准备 desktop Electron 运行时或传 --electron-app）
node desktop/scripts/build-dmg.mjs

# 4) 对已产出的 DMG 执行 SHA-256、体积 (< 300MB)、只读挂载与净度复核
node desktop/scripts/build-dmg.mjs --verify-only outputs/NoMoTo-macOS-arm64.dmg
```
