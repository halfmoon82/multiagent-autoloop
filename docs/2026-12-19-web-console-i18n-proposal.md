# NoMoTo 网页控制台中英双语设计方案与 PRD（待确认）

- **日期**：2026-12-19
- **状态**：**待主人确认设计稿与计划**（前置立项已由主人在决策卡 `518` 于 `2026-12-18T19:43Z` 拍板批准；确认后立即按 `AGENTS.md §10` 落盘正式 PRD / Spec / 事项清单 / `design-manifest.json` / `design-approval.json` / `docs/dag-plans/2026-12-19-web-console-i18n.json` 并登记 GitHub Epic 与子 Issue）
- **可直接预览的可交互图形界面设计稿**：[`docs/2026-12-19-web-console-i18n-design.html`](2026-12-19-web-console-i18n-design.html)

---

## 一、五话题产品需求核对（含来源标记，`needs_confirmation = 0`）

### 1. 问题（哪里不顺、谁遇到、多常见）
- **网页控制台目前只有中文界面，无法在中文与英语之间切换** `[user_confirmed]`（出处：卡 `453` 与决策卡 `518`）：使用英文环境或向英文协作者展示 NoMoTo 网页控制台时，顶栏、七大工作区（总览、调度规则、会话管理、执行轮次、DAG 与执行授权、待我处理、管理后台与设备授权）及各类弹窗全部固定为中文。
- **前期基准验证暴露三项共同漏翻缺口与窄屏伪元素盲点** `[system_inferred]`（出处：`i18n-v3` 基准与 `origin/main` `v2.4.0` 源码核查）：
  1. 服务端返回到网页的中文文案（计费摘要如 `实报 $x · 计费方式未确定`、授权预检与计划校验错误、平台探测状态与证据、软件更新提示）未覆盖；
  2. `<textarea placeholder>`（如会话消息输入框、新建会话提示词框）被漏翻，且语言切换器自身的 `aria-label` / `title` 写死中文；
  3. 最新主干 `public/styles.css` 在窄屏（`≤800px` / `≤600px`）存在 CSS `::before { content: "管理" / "设备" }` 硬编码伪元素以及管理后台表格 `content: attr(data-label)` 属性表头，若不专门覆盖会在窄屏英文模式下残留中文，且 `390px` 手机窄屏英文词长增加易引发顶栏横向挤压。

### 2. 目标（做完以后什么变了）
- **顶栏新增恒定可达的「中文 / EN」两段式语言切换器** `[user_confirmed]`：放在顶栏右侧操作区（紧邻「刷新 / Refresh」右侧），一点即在简体中文与英语之间实时切换，选择保存在浏览器本地（刷新后保持，隐私模式无法读写时平稳回落中文且不报错），首屏切英文零中文闪烁。
- **全网页界面英文零残留、中文原版逐字无损还原** `[user_confirmed]`：切到英文后，网页控制台全部主视图、折叠区、弹窗、占位符、无障碍提示（`aria-label` / `title`）、窄屏伪元素/表头以及服务端返回到网页的固定句式全部显示自然准确的英文；切回中文后与改动前逐字一致。
- **严格保护用户原文与项目内容不被误翻** `[system_inferred]`：会话对话气泡、Markdown 正文与代码块、项目名称、规则名、分支/PR 标题、决策卡业务题干与品牌名（`NoMoTo`、`powered by halfmoon82`）一律原样保留，绝不篡改用户写下的文字。

### 3. 成功标准（可观察、可验收）
1. **全视图英文零中文残留** `[user_confirmed]`：切换至 `EN` 后，逐一打开总览、已归档展开、调度规则与规则编辑弹窗、新建项目、管理项目、新建会话、会话管理（含插件与源码体检弹窗）、待我处理卡片、DAG 运行详情、执行授权预检、管理后台（平台与模型、运行环境与服务重启、软件更新）、设备授权管理与执行轮次，除用户内容与品牌名外中文字符残留为 `0`。
2. **中文模式零回归** `[user_confirmed]`：默认 `中文` 模式及从 `EN` 切回 `中文` 后，所有界面文本、属性与改动前逐字一致。
3. **持久化与首屏一致性** `[system_inferred]`：切换至 `EN` 后连续刷新两次仍保持英文且 `html[lang="en"]`；切回 `中文` 刷新后保持中文；`localStorage` 不可用时回落中文且控制台零报错。
4. **窄屏（`768px` 与 `390px`）零溢出、零伪元素残留** `[system_inferred]`：窄屏下顶栏切换器清晰可点、无横向滚动裁切，顶栏「Manage / Devices」伪元素与管理后台手机卡片表头（`data-label`）全部正确显示英文。
5. **自动化守卫与回归全绿** `[system_inferred]`：`public/` 中文字面量词典覆盖守卫测试、`npm test`、`npm run test:browser`（含新增 `test/browser-i18n.spec.mjs`）全部通过，且原有测试不删不放宽。

### 4. 非目标（明确不做的）
- **不改手机 App（`mobile/`）、Mac 桌面端（`desktop/`）、原生鸿蒙端（`harmony/`）各自的原生界面** `[user_confirmed]`。
- **不改服务端（`src/`）与共享核心（`mobile/src/core/billing.mjs`）的返回内容与接口格式** `[user_confirmed]`（服务端返回到网页的中文统一由前端词典与带参固定句式覆盖）。
- **不做中英以外的第三种语言；合并不等于发布或重启本机服务** `[user_confirmed]`（打 tag、发 release 与服务重启按 `AGENTS.md` 另行授权）。

### 5. 用户场景（谁、什么情况、做什么、得到什么）
- **场景 A（桌面宽屏日常双语切换）** `[user_confirmed]`：主人在电脑浏览器打开 NoMoTo 控制台，点顶栏右上角 `EN`，总览、会话、DAG 环详情、管理后台及计费/探测提示即时切换为英文，刷新页面依然保持英文；会话里的中文聊天记录与项目名毫发无损；点 `中文` 立即恢复原版中文。
- **场景 B（手机/分屏窄屏访问网页控制台）** `[system_inferred]`：主人在分屏（`≤800px`）或手机浏览器（`390px`）查看英文模式控制台，顶栏紧凑排列无横向裁切，「Manage」「Devices」与管理后台折叠卡片表头均为英文，随时可点 `中文 / EN` 切换。

---

## 二、已决产品取舍记录（decisions）

1. **`card-518-web-console-bilingual`**（已选定 `[user_confirmed]`，出处：决策卡 `518`，`2026-12-18T19:43Z`，源于卡 `453`）：选择「现在在 NoMoTo 最新代码上正式做双语化」——网页版所有界面支持中文和英语切换，预计云端费用 10–20 美元、约半天，结果合入主线。

当前无未决产品决策（`needs_confirmation = 0`）。

---

## 三、图形界面设计稿清单（产物页可直接打开交互预览）

| 设计面 ID（Surface） | 归属 DAG 节点（1 对 1 唯一归属） | 覆盖视口 | 覆盖状态 | 稿件路径 |
| --- | --- | --- | --- | --- |
| `topbar-language-switcher` | `i18n-runtime-switcher` | `1440x900`、`768x900`、`390x844` | `zh-default`（默认中文）、`en-active`（英文激活态）、`narrow-compact`（窄屏紧凑零溢出与伪元素覆盖） | `docs/2026-12-19-web-console-i18n-design.html` |
| `bilingual-sessions-rules-cards` | `i18n-dict-sessions` | `1440x900`、`390x844` | `sessions-and-dialogs-en`（会话、插件、体检与新建弹窗英文态 + 对话气泡保护）、`rules-and-editor-en`（调度规则与编辑表单英文态）、`decision-cards-en`（待我处理卡片英文外框 + 题干保护） | `docs/2026-12-19-web-console-i18n-design.html` |
| `bilingual-overview-dag-admin` | `i18n-dict-dag-admin` | `1440x900`、`390x844` | `overview-and-archive-en`（总览、进度环与已归档英文态）、`dag-and-authorize-en`（DAG 详情、暂停白话文案与授权预检英文态）、`admin-devices-and-server-phrases-en`（管理后台、设备授权、窄屏 `data-label` 与服务端返回句式英文态） | `docs/2026-12-19-web-console-i18n-design.html` |
| `bilingual-persistence-and-zero-residue` | `i18n-browser-regression` | `1440x900`、`390x844` | `en-double-reload-persisted`（英文连续刷新两次保持）、`zh-roundtrip-byte-identical`（切回中文逐字一致）、`all-views-zero-cjk-residue`（假 Hub 全视图零中文残留） | `docs/2026-12-19-web-console-i18n-design.html` |

---

## 四、确认后拟落盘的 5 节点并行 DAG 预览（含完整设计稿门禁契约）

主人确认设计稿与本方案后，将立即落盘冻结设计包 `docs/design/2026-12-19-web-console-i18n/`（含 `design-manifest.json`、`design-approval.json`、`verifier.mjs`、`fallback.mjs`）与 `docs/dag-plans/2026-12-19-web-console-i18n.json`（4 个触碰 `public/` 的业务节点一对一绑定上述 4 个 `surfaceIds`，消除预检 `DESIGN_BASELINE_MISSING` 与 `DESIGN_CONTRACT_MISSING`）：

1. **`i18n-runtime-switcher`**（Wave 1）：首屏启动脚本 `public/i18n-boot.js`、零侵入运行时 `public/i18n.mjs`（含 `data-label` 与 `textarea placeholder` 支持、`WeakMap` 原文还原、`data-i18n-skip` 用户内容跳过）、外壳词典 `public/i18n-en-core.mjs` + 两份分块词典空骨架、`public/index.html` 顶栏「中文 / EN」切换器、`public/styles.css` 切换器与窄屏 `html[lang="en"]` 伪元素样式、`src/server.mjs` 静态白名单登记及单测。
2. **`i18n-dict-sessions`**（Wave 2，与节点 3 并行，零文件重叠）：填充 `public/i18n-en-sessions.mjs`（会话、规则、卡片、插件、语音、通知、新建项目/管理项目/源码体检弹窗全部界面中文与固定句式）及中文字面量覆盖守卫测试。
3. **`i18n-dict-dag-admin`**（Wave 2，与节点 2 并行，零文件重叠）：填充 `public/i18n-en-dag-admin.mjs`（总览、归档、进度环、DAG、授权预检、管理后台、更新检查、服务重启、设备授权，以及服务端返回到网页的计费摘要、探测证据、预检错误、Hub 版本提示固定句式）及覆盖守卫测试。
4. **`i18n-browser-regression`**（Wave 3，依赖节点 2、3）：新增 `test/browser-i18n.spec.mjs` 接入 `npm run test:browser`，在假 Hub 下逐视图断言英文零中文残留、中文逐字一致、连续两次刷新持久化及窄屏表现，并补齐动态渲染漏网词条。
5. **`integration-review`**（Wave 4，只读整合审阅，`integration_review: true`，`files: []`）：逐项核对中文零回归、英文全视图覆盖、用户内容未误翻、CSP 与静态白名单、未改 `src/` 返回内容与 `mobile/desktop/harmony`、设计 verifier 与全量测试通过。
