# NoMoTo 2.5.0 整体正式版发布标准与执行规程（已确认）

- 日期：2026-12-22
- 状态：已确认（主人在会话明确拍板：「然后等你这个东西改完之后，我想整体发一个 2.5.0 的版本了」，并确认采用本三端默认范围）
- 前置依赖：Epic [#1305](https://github.com/halfmoon82/multiagent-autoloop/issues/1305)（控制台防半路停摆与巡检瘦身，`docs/dag-plans/anti-stall-and-sweep.json`）全部实施合并完成
- 台账依据：`docs/fix-ledger.jsonl`（`decision-anti-stall-2-5-0-release-after-1305-20261222`）
- 参考资料（上次 2.4.2 实际发布口径）：`docs/2026-12-22-v242-release.md`、`docs/2026-12-22-v242-release-report.md`、`AGENTS.md` §8（发布 tag 说明与双端同发 OSS 铁律）

## 1. 触发前置条件（全部满足才开打 tag）

1. `docs/dag-plans/anti-stall-and-sweep.json` 的 4 个节点（`review-tracking-and-sweep-slim`、`session-mission-and-turn-gate`、`mission-drawer-ui-four-surfaces`、`integration-review`）交付 PR 已全部经 Hub 审阅链合并到 `main`（独立审阅 P0–P2 清零，审查过的提交验证全绿）。
2. `npm test` 与 `npm run test:browser` 在最新 `origin/main` 上通过；整合审阅节点结论无遗留 P0–P2。
3. GitHub 子 Issues #1306、#1307、#1308、#1309 均已回写合并 PR 号并关闭。
4. 台账 `docs/fix-ledger.jsonl` 已为本次合并登记的修复追加 `type: "fix"` 记录（按仓库 §4.13 提示词纪律由合并/调度方登记）。

## 2. 发布范围（三端同发 2.5.0）

| 端 | tag 前缀与目标 tag | 是否重出包 | 资产与说明 |
| --- | --- | --- | --- |
| 控制台（网页服务端） | `v2.5.0`（相对上一个 `v2.4.2`） | 重新出包 | `multiagent-autoloop-2.5.0.tar.gz`、`manifest.json`、`SHA256SUMS-2.5.0`、`playbook.md`、安装文档 zip |
| Android App | `app-v2.5.0`（相对 `app-v2.4.2`） | **必须重新签名出包**（本次改了 `mobile/app/www` 会话页） | 命名沿用 `nomoto-...-v2.5.0.apk` 及同名 `.apk.sha256` |
| macOS 桌面客户端 | `desktop-v2.5.0`（相对 `desktop-v2.4.2`） | 重新出 DMG（内嵌/服务 `public/` 已变） | `NoMoTo-2.5.0-macOS-arm64.dmg` 及同名 `.sha256` |

- 鸿蒙端延续 2.4.2 口径：**本次不发布公开正式版**（`harmony-v` 个人内部分发机制与 `update-check` 的 `no-release` 优雅降级保持原样，不为本次改鸿蒙发版策略）。
- OSS 桶 `nomoto-dl-hk`（`https://dl.nomoto.socialmore.net`，页面域名 `https://nomoto.socialmore.net`）：`catalog.json` 中 `latest.console`、`latest.app`、`latest.desktop` 全部切到 `v2.5.0`、`app-v2.5.0`、`desktop-v2.5.0`；`releases/latest/console.json`、`releases/latest/app.json`、`releases/latest/desktop.json` 同步指向 2.5.0。

## 3. 发布步骤（严格按顺序，代码/配置绝不直推受保护 main）

### 步骤 A：版本号与发布说明 PR（`chore/release-2.5.0`）
1. 在独立 worktree 从最新 `origin/main` 拉分支 `chore/release-2.5.0`（如 `.worktrees/release-250`，命令 cwd 不出项目工作区）。
2. 版本号统一改为 `2.5.0`（同步对应 `package-lock.json` 的根 `version`/`packages[""].version`）：根 `package.json`、`mobile/app/package.json`、`desktop/package.json`。
3. `scripts/release.mjs` 的 `RELEASE_NOTES` 对象新增 `'2.5.0'` 键（控制台 v2.5.0 发布说明，格式对齐现有 `'2.4.2'` 条目）：内容**相对控制台 `v2.4.2`** 分「新增」与「修复」两部分，逐条用不懂技术的人能看懂的话写；依据 `docs/fix-ledger.jsonl` 与已合并 PR 实写，只写实际进入 2.5.0 的内容，严禁内部绝对路径、凭据或个人数据。
4. 另备三份 Release 正文文件（如写在独立 worktree 的 `release-notes-console.md`、`release-notes-app.md`、`release-notes-desktop.md`），分别写清「相对同前缀上一个正式版本（`v2.4.2` / `app-v2.4.2` / `desktop-v2.4.2`）的变更说明」与「## 新增」「## 修复」，便于 `validateReleaseNotes` 通过。
5. 运行验证：`npm test`、`npm run test:browser`、`desktop` 下 `npm test`，以及 `node --test test/release.test.mjs test/oss-release-mirror.test.mjs`；`git diff --check` 与敏感信息扫描通过后，单独 commit、单独 push（`git push origin chore/release-2.5.0`，`gh pr create` 显式 `--head chore/release-2.5.0`）。PR 审阅由 Hub 审阅链承接，合并后方可继续。

### 步骤 B：在合并后的精确提交上出包、打 annotated tag、发 GitHub Release
1. 用合并后的最新 `origin/main` 精确提交 `<C>`（`git rev-parse origin/main`）建干净 detached worktree 出包，保证三包同源同 commit。
2. 控制台发布包：`node scripts/release.mjs --source <worktree路径> --out <工作区内输出目录> --tarball --sha256sums --release-notes --apk <已构建的2.5.0 APK路径> --json`；按 2.4.2 清单核对并补齐 `playbook.md` 与安装文档 zip（脚本产出的 `manifest.json` 已含发布说明与附件清单）。
3. Android 签名 APK：使用 `node mobile/app/build-apk.mjs`（先 `node mobile/app/build-apk.mjs --help` 看其版本参数；脚本走 `gradlew assembleRelease` 并用 `AUTOLOOP_APK_KEYSTORE` 等仓库外环境变量签名）。密钥路径与口令由本机既有发布环境提供，**绝不写进命令行可见日志或提交文件**。产出命名为 `nomoto-2026-12-22-v2.5.0.apk`（日期按实际发布日）及同名 `.sha256`，核对 APK 内版本号/包名无误、挂载或静态校验通过。
4. macOS DMG：按 `desktop/scripts/build-dmg.mjs` 构建 `NoMoTo-2.5.0-macOS-arm64.dmg` 及 `.dmg.sha256`；挂载 DMG 实测 arm64 依赖与可启动性（参考 `docs/install/macos-dmg-guide.md`）。
5. 打 annotated tag（指向同一 `<C>`）并逐个单独 push（`git push origin v2.5.0` 等显式写远端与 tag 名，禁止裸 push）：
   - `git tag -a v2.5.0 -m "NoMoTo 控制台 v2.5.0" <C>`
   - `git tag -a app-v2.5.0 -m "NoMoTo Android v2.5.0" <C>`
   - `git tag -a desktop-v2.5.0 -m "NoMoTo macOS v2.5.0" <C>`
6. 用 `gh release create <tag> <资产...> --repo halfmoon82/multiagent-autoloop --title <标题> --notes-file <对应正文.md>` 分别发布 `v2.5.0`、`app-v2.5.0`、`desktop-v2.5.0` GitHub Release；核对 Release 附件大小与本地 SHA-256。

### 步骤 C：OSS 同步、官网页面切换与全量回读
1. 三端依次用 `scripts/oss-release-mirror.mjs` 先 `--dry-run` 后 `--confirm-publish`（远端同步必须显式 `--confirm-publish`）：
   `node scripts/oss-release-mirror.mjs --tag <tag> --previous-tag <旧tag> --notes-file <正文.md> --asset <文件1> --asset <文件2> ... --confirm-publish --json`
   脚本会把资产与 `release-notes.md` 同步到 OSS 并校验。若脚本某端不自动推进 `releases/latest/<kind>.json` 或 `catalog.json` 对应 latest 指针，用仓库既有 OSS 客户端工具补齐到 2.5.0 并回读 JSON 核实。
2. 更新 `scripts/lib/nomoto-site/` 下 `index.html`、`en.html`、`llms.txt`、`sitemap.xml` 中的版本号、下载直链与真实大小/SHA-256（用步骤 B 实测的真实数值），同时提交一个 `chore/site-2.5.0` 小 PR 走 Hub 审阅链合并到 `main`，保持仓库与线上一致。
3. 运行 `node scripts/site-publish.mjs`（先 `--dry-run --out-dir <临时目录>` 预检渲染，再 `--confirm-publish`）发布 6 个站点文件；上传后立即检查并确保 `index.html`、`en.html`（及页面对象）ACL 为 `public-read`（防止覆盖后 403）。
4. **逐项公开回读（未全绿不算发布完成）**：
   - `https://nomoto.socialmore.net/` 与 `https://nomoto.socialmore.net/en.html` 均返回 HTTP 200 且页面指向 2.5.0；
   - `https://dl.nomoto.socialmore.net/catalog.json` 三个 `latest.*` 均指向 2.5.0 对应 tag，`releases/latest/{console,app,desktop}.json` 一致；
   - 三端 Release 全部安装包、`.sha256`、`SHA256SUMS`、`manifest.json`、`playbook.md`、文档 zip 等公开直链逐个 HTTP 200，下载字节数与 GitHub 资产一致、SHA-256 与本地计算完全一致。
5. 写发布记录 `docs/2026-12-22-v250-release.md`（含资产大小、SHA-256 表与回读结果）与面向用户的发布报告 `docs/2026-12-22-v250-release-report.md`（写明做了什么、用户能看到什么变化、本机服务是否已更新），按 `docs/**` 文档级小修口径单独 commit、单独 push `main`（提交前确认其他已跟踪改动干净，走 `protected-push` 核验）。

## 4. 本机服务升级边界（必须单独确认）
- 发版完成 **不等于** 本机 `127.0.0.1:50761` 控制台已升级到新代码；2.4.2 当时也遵循了「本机服务本次未覆盖升级与重启，如需升级单独确认」的口径。
- 本机控制台何时切换运行代码、是否重启，**单独向主人确认**（或按主人另行明确授权的维护窗口执行），绝不借发版强杀在跑会话。
