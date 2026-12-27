# 技术规格：模型分档策略重定（含逐平台选填专家档）、四端 HTML 产物预览修复与鸿蒙版直接下载带进度

- **状态**：已确认（2026-12-27，已完整吸收 100x 跨平台挑战 `opt-d30f9253e48176d4b1b23167` 全部 10 项轨 A 工程边界修补）
- **Plan ID**：`2026-12-27-model-tier-strategy`
- **对应 PRD**：[docs/2026-12-27-model-tier-strategy-prd.md](./2026-12-27-model-tier-strategy-prd.md)
- **DAG 计划**：[docs/dag-plans/2026-12-27-model-tier-strategy.json](./dag-plans/2026-12-27-model-tier-strategy.json)
- **设计基线清单**：[docs/design/2026-12-27-model-tier-strategy/design-manifest.json](./design/2026-12-27-model-tier-strategy/design-manifest.json)

## 1. 架构分层与互斥写范围（三条并行线）

为避免跨端改动互相阻塞并消除文件并发冲突，本计划拆分为 **6 个业务节点 + 1 个只读整合审阅节点**：

| 节点 ID | 职责 | 依赖 | 独占写范围（不含只读引用） |
| --- | --- | --- | --- |
| `tier-core-policy` | 分档核心、敏感路径双修、整合审阅全链事实推导、失败分类与按角色隔离升档、新版计划高档理由门禁 | `[]` | `src/dag-tier.mjs`, `src/dag-plan.mjs`, `src/dag-controller.mjs`, `src/dag-approach.mjs`, `src/dag-runtime.mjs`, `test/dag-*.test.mjs` |
| `pr-review-escalation` | PR 默认低档首审 + `ESCALATE` 升档复审闭环（`minTier`、轮次幂等 ID、巡检持久化与旧规则回退） | `["tier-core-policy"]` | `src/pr-review-chain.mjs`, `src/pr-dispatch-router.mjs`, `src/pr-review-sweep.mjs`, `test/pr-*.test.mjs` |
| `platform-models-and-session-tier` | 低档审阅规则生成与接线检查、逐平台选填 `xhigh`（独立于 `TIERS`）、四端会话单次显式 `tier` 校验与文档同步 | `["tier-core-policy"]` | `src/platform-models.mjs`, `src/platform-recommend.mjs`, `src/dag-wiring.mjs`, `src/scheduling-session.mjs`, `src/server.mjs`, `src/mobile-write.mjs`, `docs/scheduling-contract.md`, `test/platform-models.test.mjs`, `test/mobile-write-api.test.mjs`, `test/scheduling-session.test.mjs` |
| `clients-tier-ui` | Web / Mac / 鸿蒙内外屏 / 安卓管理后台第 4 列选填专家档、口径更新与新建会话单次选档 UI（7 surfaces） | `["platform-models-and-session-tier"]` | `public/admin-platform-models.mjs`, `public/index.html`, `public/app.mjs`, `public/styles.css`, `mobile/src/core/admin.mjs`, `mobile/app/www/pages/admin.mjs`, `mobile/app/www/pages/sessions.mjs`, `test/admin-platform-models.browser.test.mjs`, `test/mobile-admin.test.mjs` |
| `html-preview-20mb-fix` | HTML 预览独立 20MB 上限、`sendPreviewHtml` 补 `img-src data:`、四端杜绝原始 JSON（「美观输出」）入 `<iframe>` | `["platform-models-and-session-tier"]` | `src/artifacts.mjs`, `src/server.mjs`, `src/mobile-write.mjs`, `public/artifact-preview.mjs`, `desktop/src/device-view.mjs`, `harmony/entry/src/main/ets/NomotoSchemeHandler.ets`, `mobile/app/www/pages/artifacts.mjs`, `test/artifact-download-api.test.mjs`, `test/mobile-artifacts.test.mjs`, `test/browser-artifact-preview.spec.mjs`, `desktop/test/device-view.test.mjs` |
| `harmony-download-progress` | 鸿蒙 `DocumentSaveMode.DOWNLOAD` 免选目录直存「下载」+ 分块进度浮层 + 鸿蒙 `readArtifactPreview` 20MB HTML（1 surface） | `["html-preview-20mb-fix"]` | `harmony/entry/src/main/ets/NativeCapabilities.ets`, `harmony/entry/src/main/ets/EntryAbility.ets`, `scripts/build-harmony.mjs`, `harmony/entry/src/main/resources/rawfile/shell.html`, `harmony/entry/src/main/resources/rawfile/shell.mjs`, `harmony/entry/src/main/resources/rawfile/shell.css`, `test/harmony-artifact-actions.test.mjs`, `test/harmony-shell-contract.test.mjs` |
| `integration-review` | 只读整合审阅与跨端交付证据汇总 | 全部 6 个业务节点 | `[]`（只读） |

## 2. 关键技术不变量（含 100x 挑战全部轨 A 工程修补）

### 2.1 分档核心与敏感底线（`tier-core-policy`）
- **`TIERS` 严格保持 `['light', 'standard', 'heavy']`**：确保 `bumpTier` 封顶 `heavy`，绝不自动进入 `xhigh`。
- **敏感路径双向修正**：
  - 精确豁免 `docs/fix-ledger.jsonl`（不命中 `ledger` 敏感正则）；
  - 补齐控制面安全文件：`src/session-permission.mjs`、`src/protected-push.mjs`、`src/git-safe.mjs`、`src/review-claim.mjs`、`src/service-restart.mjs` 纳入敏感路径，保证开发 `>= standard`、审阅 `heavy`。
- **取消按文件数推档**：普通 7+ 文件改动开发与首轮审阅均默认 `light`。
- **合法高档理由白名单 `HEAVY_REASON_CODES`**：
  - `security-boundary`、`funds-or-privacy`、`data-migration-or-consistency`、`concurrency-recovery`、`cross-system-protocol`、`unknown-root-cause`、`failed-standard-approach`；
  - 新版确认计划（`tierPolicyVersion >= 2`）要求高档节点（非敏感路径时）与高档整合审阅携带至少一项白名单理由及具体文件/契约证据；缺失或显式申报 `xhigh` 直接拒绝；存量历史计划（64 份无 `tierPolicyVersion`）继续只读兼容，不阻断恢复、预检与在途运行。
- **整合审阅全链事实定档**：`resolveIntegrationReviewTier(plan, chainFacts)` 输入为全链真实事实（敏感边界、合法 `heavyReasons`、依赖汇聚与并行波、共享契约/跨端交互声明、实际换打法证据），**绝不简单继承业务节点历史 `complexity: heavy` 标签**；未声明是否含共享契约时保守按 `standard`。
- **按角色隔离 `tierBump` + 结构化失败分类**：
  - 节点状态拆为 `tierBumpByRole: { dev, review }`（向后兼容旧单值 `tierBump`），开发失败满 3 次升档不抬高独立审阅档位；
  - `dag-approach.mjs` 引入结构化 `failureCategory`（`capability_gap | env | auth | deps | test_baseline | approach | unknown`）：仅 `capability_gap` 允许升一档（封顶 `heavy`）；非能力类失败不升档，执行修环境、跨平台切换、拆任务或改无模型脚本以满足 AGENTS.md §4.9。
- **旧规则缺低档审阅的确定性回退**：`dag-runtime.mjs` 在旧 `rules.json` 尚未重新保存、缺少 `light` 档审阅规则时，确定性回退 `standard` 并记录实际执行档位，禁止静默落回平台默认模型。

### 2.2 PR 低档首审与 `ESCALATE` 升档复审闭环（`pr-review-escalation`）
- 普通 PR 首审默认 `light`，命中敏感路径（含新增控制面安全文件、豁免 `docs/fix-ledger.jsonl`）仍为 `heavy`。
- 新增 `ESCALATE` 审阅结论解析（释放当前审阅占位、不计为通过）。
- `buildReviewRequest` detail 携带 `minTier` 与 `escalationRound`；事件幂等 ID 纳入 `escalationRound` 防止同 PR 同 head 升档请求被 Hub 去重。
- `pr-dispatch-router.mjs` 计算路由取 `max(fileRiskTier, minTier)`（只升不降，最高封顶 `heavy`）；旧规则缺 `light` 档审阅规则时确定性回落 `standard` 而非抛错。
- `pr-review-sweep.mjs` 持久化每个 PR 的 `minTier`，返工复审延续该下限并防无限循环。

### 2.3 逐平台选填 `xhigh` 与四端单次选档（`platform-models-and-session-tier`）
- `platform-models.mjs` 生成规则时补齐 DAG、PR、只读审阅者与跨平台换打法的 `light` 档审阅执行者与规则；`dag-wiring.mjs` 同步验证三档审阅接收者唯一。
- 每个平台在 `TIERS` 之外独立存储选填字段 `xhigh`（留空不影响保存与开发/审阅规则生成，绝不生成自动开发/审阅 `xhigh` 规则）。
- 会话默认档位：`sessions.design` 默认 `xhigh`（平台未配则回退 `heavy`）、`sessions.normal` 默认 `standard`、`sessions.coord` 默认 `light`。
- `POST /api/scheduling-sessions`、`POST /api/mobile/sessions` 与 `sessionLaunch` 接收可选单次 `tier` 并贯穿新建、续接与切换平台：
  - `scheduling` 会话拒绝单次 `tier` 覆盖（400）；
  - 未知/非法 `tier` 或所选平台未配置 `xhigh` 时明确返回 400 错误，严禁静默降档或落到平台默认模型。

### 2.4 四端管理后台与新建会话 UI（`clients-tier-ui`）
- 严格对齐 7 组已确认 UI 对照表面（Web/Mac 管理后台与新建会话、安卓管理后台与新建会话、鸿蒙内屏 850×601 管理后台、鸿蒙外屏 416×608 管理后台与新建会话）。
- 鸿蒙/响应式 CSS 不变量：仅在 `@media (min-width: 601px)` 下按比例分配 6 列宽（`24% / 15% / 15% / 15% / 15% / 16%`）并给「完全访问」开关文案加 `white-space: nowrap`；`<600px` 外屏单元格携带 `data-label="专家档（选填）"`，保持 100% 宽度堆叠卡无横向溢出。

### 2.5 四端 HTML 产物预览修复（`html-preview-20mb-fix`）
- `src/artifacts.mjs` 新增 `MAX_HTML_PREVIEW_BYTES = 20 * 1024 * 1024`（20MB），保留 `MAX_BYTES = 500 * 1024` 供纯文本/Markdown `/file` 读取（保障既有单测契约）。
- `/api/scheduling-sessions/:id/preview`、`/api/archive/preview`、`POST /api/mobile/sessions/:id/preview-ticket`、`/mobile/preview` 全部采用 `MAX_HTML_PREVIEW_BYTES`。
- `sendPreviewHtml`（`src/mobile-write.mjs`）的 CSP 补齐 `img-src data:`，保持 `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'`。
- 彻底杜绝原始 JSON（「美观输出」）进入 `<iframe>`：`public/artifact-preview.mjs` 预览 HTML 不再额外请求 500KB 受限的 `/file`，先校验预览响应并在失败时渲染友好提示卡 +「下载」按钮；`/preview`、`/mobile/preview`、Mac `device-view.mjs`、鸿蒙 `NomotoSchemeHandler.ets` 异常时均输出可读错误 HTML 提示页或由前端拦截，安卓 `mobile/app/www/pages/artifacts.mjs` 同步友好错误态。

### 2.6 鸿蒙版免选目录直接下载与进度浮层（`harmony-download-progress`）
- `NativeCapabilities.ets` 的 `defaultSaveArtifact` 改用 HarmonyOS NEXT API 12+ `@kit.CoreFileKit` 的 `picker.DocumentSaveOptions` + `pickerMode = picker.DocumentSaveMode.DOWNLOAD`，首次获取并持久化复用应用下载目录 URI，后续直接写入系统「下载」目录（不再弹出文件夹选择器，同名文件自动编号防覆盖如 `file (1).html`）。
- `fetchArtifactBytesForConsole` 按 1–2MB Range 分块拉取并持续回调 `{ downloadId, fileName, loadedBytes, totalBytes, percent, phase }`（`downloading | saving | done | error`）。
- 网页内点击下载（`scripts/build-harmony.mjs` 的 `onLoadIntercept` / `onDownloadStart`）与顶部原生「下载」抽屉（`shell.mjs` / `shell.html` / `shell.css`）统一拉起底部非阻塞下载进度浮层，完成后切换为「已保存到下载」并提供「分享 / 关闭」。
- 同步修复 `NativeCapabilities.ets` 的 `readArtifactPreview`，对 `.html/.htm` 改走 20MB 预览通道而非 500KB `/file`。

## 3. 必补回归测试清单

1. 7 个普通文件的 DAG 开发与 PR 首审均为 `light`。
2. 普通改动加 `docs/fix-ledger.jsonl` 不升高档；改 `src/session-permission.mjs` / `src/protected-push.mjs` / `src/git-safe.mjs` 审阅必为 `heavy`。
3. 低档审阅返回 `ESCALATE` 后，同一 PR 同一 head 确实以更高档重新派发且不形成死循环；旧规则缺 `light` 审阅时回退 `standard` 不抛错。
4. 开发失败满 3 次升档不影响独立审阅档位；环境/依赖/凭据类失败不升档；任意次数失败永不进入 `xhigh`。
5. 存量历史计划继续通过 `loadNativePlan`；新版计划声明 `heavy` 缺合法理由或声明 `xhigh` 被直接拦截。
6. Web / Mac / 鸿蒙 / 安卓四端打开 2MB 带内嵌图片的 HTML 正常渲染且不出现「美观输出」原始 JSON；超 20MB 返回友好错误卡与下载按钮。
7. 鸿蒙原生桥下载走 `DocumentSaveMode.DOWNLOAD`（无目录选择弹窗）并连续触发进度事件与完成状态。
