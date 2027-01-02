#!/usr/bin/env node
// 发布包组装 CLI：把控制台源码、docs/install/、examples/、README、LICENSE 组装成确定性发布目录与可选 tarball。
// 用法：
//   node scripts/release.mjs [--source <仓库根>] [--out <发布目录>] [--tarball] [--sha256sums] [--release-notes] [--apk <apk路径>] [--json]
//   默认 --source=本仓库根，--out=<source>/dist/release/<name>-<version>；--tarball 另写 <out>.tar.gz。
// 排除：上游内核（根 app/）、node_modules、运行状态（config.json/rules.json/数据库/日志）。
// 守门（命中即构建失败并列出文件，不静默跳过）：内核路径、密钥文件、私钥/token 内容、本机绝对路径。
// 产物先写同级临时目录，成功后原子就位；失败不留半成品。APK 只作为 manifest 附件清单项，不入包。
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

export class ReleaseError extends Error {
  constructor(message, hits = []) {
    super(message);
    this.name = 'ReleaseError';
    this.hits = hits;
  }
}

// A Windows scanner can briefly keep a just-written release directory open.
// Retry the same atomic rename only; never replace an unexpected destination.
function publishDirectory(stage, target) {
  for (let attempt = 0; ; attempt++) {
    try { renameSync(stage, target); return; }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error.code)
        || attempt >= 5 || existsSync(target)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1));
    }
  }
}

const ROOT_FILES = ['README.md', 'LICENSE', 'package.json', 'package-lock.json', 'NoMoTo.cmd'];
// mobile/src 是服务端运行时依赖（会话/通知/同步模块），mobile/app/www 是 App 网页资源（/mobile/* 静态服务）：
// 少了它们，装出来的控制台起不来（v1.6.0 发布包即因此不可全新安装）。android 工程与构建产物不入包。
const ROOT_DIRS = ['src', 'public', 'scripts', 'examples', 'docs/install', 'mobile/src', 'mobile/app/www'];
const REQUIRED = ['README.md', 'LICENSE', 'package.json', 'docs/install', 'src', 'public', 'examples', 'mobile/src', 'mobile/app/www', 'docs/install/portable-agent-contract.md'];

// 运行状态与依赖：在包含目录内遇到即排除（不是错误）
const EXCLUDED_SEGMENTS = new Set(['node_modules', '.git', '.worktrees', 'state', 'work']);
const EXCLUDED_NAMES = new Set(['config.json', 'rules.json', '.DS_Store']);
const EXCLUDED_SUFFIX = /\.(db|db-shm|db-wal|sqlite|sqlite3|log|pid)$/i;
// 密钥文件：遇到即守门失败
const SECRET_FILE = /(^|\/)(\.env(\..+)?|master\.key|[^/]+\.(pem|key|p12|pfx))$/i;
const SECRET_FILE_OK = /(^|\/)\.env\.example$/i;
// 上游内核：包含目录内任何 app/ 路径段；唯一例外是 App 网页资源 mobile/app/www（服务端要按 /mobile/* 提供）
const KERNEL_PATH = /(^|\/)app\//;
const MOBILE_WEB_PATH = /^mobile\/app\/www\//;

// 规则用字符类书写，保证本文件自身不含会触发规则的字面量
const CONTENT_RULES = [
  { name: '私钥', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { name: 'API key', re: /\b(?:sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,})/ },
  { name: '本机路径', re: /\/Users\/[^\s/]+|\/home\/[A-Za-z_][\w-]*\/|[A-Za-z]:\\Users\\/ }
];
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
export const MAX_RELEASE_ASSET_BYTES = 300 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

const RELEASE_NOTES = {
  '2.7.0': [
    '# NoMoTo 控制台 v2.7.0（正式更名版）',
    '',
    '相对控制台 `v2.6.4` 的变更说明。本版正式完成 NoMoTo 品牌统一的最后一步：**包名与控制台安装压缩包名从 `multiagent-autoloop` 切换为 `nomoto`（`nomoto-2.7.0.tar.gz`）**。Android 与 macOS 客户端继续保持 `v2.6.3`。',
    '',
    '## 新增',
    '',
    '- **包名与控制台安装包名正式统一为 `nomoto`**：根 `package.json` / `package-lock.json` 名称切换为 `nomoto`，控制台发布目录、压缩包与 `manifest.json` 统一产出为 `nomoto-2.7.0.tar.gz`（#1668）',
    '- **平滑兼容过渡**：`v2.6.4` 及以上控制台的升级恢复校验、项目识别与旧发布路径对齐同时接受 `multiagent-autoloop` 与 `nomoto` 双包名，支持直接升级与回滚',
    '',
    '## 修复',
    '',
    '- **升级引导提醒（`v2.6.3` 及更早用户必读）**：无需重装数据目录或客户端。Git 部署可一步升至 `v2.7.0`；压缩包 + 恢复脚本且版本 `< 2.6.4` 必须先升过渡版 `v2.6.4`（`multiagent-autoloop-2.6.4.tar.gz`，SHA-256 `756b6736bcbf2333b2f3fa8fd60fc7e9521b016655ce76e5f0cb64905ba3fb14`）再升 `v2.7.0`（`nomoto-2.7.0.tar.gz`）；详阅随附 `playbook.md` 页首说明',
  ].join('\n') + '\n',
  '2.6.4': [
    '# NoMoTo 控制台 v2.6.4（过渡兼容版）',
    '',
    '相对控制台 `v2.6.3` 的变更说明。本次仅发布**控制台服务端**过渡兼容版（仍保留包名 `multiagent-autoloop`），使存量部署先获得 `multiagent-autoloop` / `nomoto` 双包名恢复与识别能力，为后续 `v2.7.0` 正式切换为 `nomoto-2.7.0.tar.gz` 铺路；Android 与 Mac 客户端继续保持 `v2.6.3`。',
    '',
    '## 新增',
    '',
    '- **NoMoTo 品牌统一与双名兼容（阶段 A）**：控制台升级恢复校验、项目识别与旧 release 路径对齐同时兼容 `multiagent-autoloop` 与 `nomoto`；README、官网、`llms.txt`、顶栏外链与结构化数据统一指向 `halfmoon82/nomoto` 并补齐 AI Agent Harness / ADE 分类与消歧声明（#1668 #1677）',
    '- **产物页中文小标签双来源全覆盖**：支持受控显式中文标签登记并按文件类型自动兜底（#1614 #1635 #1659 #1675）',
    '- **PR 审阅并行迁移、事件边沿即时补位与交接度量**：支持存量 PR 规则成对并行迁移与生产入口边沿补位（#1639 #1658 #1674）',
    '- **DAG 全入口合并即时唤醒与空载安全退避**：合并创建/取消/复活/自动复活唤醒信号并在空载时拉长轮询间隔（#1640 #1665）',
    '- **直连会话脱敏轮次标识与包月套餐口径**：明确区分包月套餐内调用与按量官价估算（#1645 #1678）',
    '',
    '## 修复',
    '',
    '- **下载统计更名前后不断链**：第 1 页返回 404 时自动回退等价旧仓库名（#1677）',
    '- **主线防停摆与会话可靠性**：陈述式收尾默认续推、老会话续跑自动迁入 rollout、压缩失败回执净化与关闭分档明确提示（#1654）',
    '- **后台 worker 权限误拦五连修**：修复命令替换、heredoc、`ViewImage`、`DeferExecuteTool` 包装 MCP 与 `git push origin HEAD` 误拒（#1656）',
    '- **跨项目卡片隔离与升级路径对齐**：状态快照按本会话 lane 过滤卡片，启动对齐覆盖 `rules[*].cwd` 与 `rules[*].prompt`（#1651 #1673）',
    '- **新建/替换会话准确核对与鸿蒙 DAG 页去重**：修复创建不确定态误报并移除鸿蒙 DAG 页重复调度状态面板（#1666）',
    '- **中台库读连接与超时稳定性**：合并 `hub.db` 只读连接为共享单例并放宽快照超时至 180s（#1662）；`hub-acp` 默认 worker 建会话超时放宽至 420s（#1676）',
    '- **设计验证、插件与输出细节修复**：透传代理环境变量与依赖解析（#1660 #1663）；修复跨消息空行累积（#1627）、WorkBuddy 频限识别（#1649）、长上下文默认上游地址（#1642）与回执旁车兜底（#1661）',
  ].join('\n') + '\n',
  '2.6.3': [
    "# NoMoTo 控制台 v2.6.3",
    "",
    "相对控制台 `v2.6.1` 的变更说明（本次同时发布 Android App `app-v2.6.3` 与 Mac 桌面端 `desktop-v2.6.3` 正式版；鸿蒙版通过华为官方邀请测试提供）。",
    "",
    "## 新增",
    "",
    "- **总览新增「调度状态」面板**：直接看到正在执行、可立即派发、已配置容量与等待条件；空闲、串行等待、已达上限、失败阻塞、待核验分开说明，不会把正常串行等待误报成容量不足（#1539 #1576）",
    "- **有独立任务时更充分使用可用容量**：按真实上限及时派发可并行任务，慢任务不再拖住其他任务（#1558 #1532）",
    "- **调度会话可直接取消自己负责的 DAG 任务**：只限本会话所属项目与任务，保留审计、幂等与槽位回收（#1570 #1534）",
    "- **主线目标自动对账**：主线卡按已核验的 PR / 任务事实更新进度，并显示最后核验时间与每个 PR 的通俗状态；你手工勾选的子项不会被自动改掉（#1569 #1576）",
    "- **远端 Mac / 鸿蒙客户端补齐 DAG 取消等可用操作**：不支持的入口会说明原因与可用途径（#1574 #1537）",
    "- **PR 审阅链路更可靠**：跨仓同名分支、同一提交无结论重审、合并回执与占位释放等场景已补齐（#1529 #1524 #1526）",
    "",
    "## 修复",
    "",
    "- **产物下载取消 300MB 上限**：控制台网页与 Android 端不再提示「超过上限」并禁用下载；鸿蒙端改为分块写盘，内存只占一块（#1577）",
    "- **一键探测平台不再击落控制台**：ACP 子进程 stdin 关闭时不再把控制台带崩（#1568）",
    "- **重启后不再长时间白等状态锁**：持锁进程已退出时立即回收（#1559）",
    "- **大项目恢复工作区不再拖住调度链**：批量读取 Git 对象，避免上千次子进程卡住 DAG（#1520）",
    "- **没有收益时不再例行压缩上下文**（#1522）",
    "- **官方中转更稳**：容忍心跳抖动，同一设备的并发下载共用限速（#1563）",
    "- **Codex 许可桥并发核验不再互相覆盖**：冲突时退避重试（#1580）",
    "- **唤醒与结果送达可对账恢复**：续跑后找对当前接手会话，终态报告与事件不丢（#1530 #1531 #1566）",
    "- **无法核验的 PR 状态如实显示「待核验」**，不把关闭当合并（#1536）",
    "- **Antigravity 长上下文插件调用签名恢复**（#1535）",
    "- **官网发布后的首页不再 403**：发布流程为首页与英文首页显式设置公开可读",
    "",
    "## 鸿蒙版（邀请测试）",
    "",
    "- 产物下载改为分块写盘，取消 300MB 大小上限，内存只占一块（#1577）",
    "- 补齐 DAG 取消等远端操作接线（#1574）",
  ].join('\n') + '\n',
  '2.6.1': [
    '# NoMoTo 控制台 v2.6.1',
    '',
    '相对控制台 `v2.6.0` 的变更说明（本次同时发布 Android App `app-v2.6.1` 与 Mac 桌面端 `desktop-v2.6.1` 正式版；鸿蒙版通过华为官方邀请测试提供）。',
    '',
    '## 新增',
    '',
    '- **Easy Code 接入「完全访问」**：管理后台与新建会话支持按平台开关完全访问（保持 `default` 模式，不切 `yolo`；强推/删远端分支等硬拒绝不变）（#1492）',
    '- **Windows 本机启动器与测试支持**：新增 Windows 原生启动器、Windows CI 与隔离浏览器回归（#1408）',
    '',
    '## 修复',
    '',
    '- **三端 HTML 产物预览绕开 VPN 中转 403**：鸿蒙（#1488）、Android 与 Mac（#1498）统一在验票后改走 `/api/mobile/sessions/:id/download`，不再请求非 `/api/mobile/*` 的 `/mobile/preview`',
    '- **纯文档 `HEAD:main` 推送不再误弹卡**：detached HEAD worktree 核验真实源提交 `HEAD`，仍拒绝非文档文件及非白名单 refspec（#1492）',
    '- **任务收口后可继续派生后续 attempt**：修复 `hub-terminal-slot-release` 阻塞后续重试派发的问题（#1490）',
    '- **Antigravity 与巡检稳定性**：默认跳过 `billion-context`，强化 `dag-stall` 冷却去重与无人会话 150k 压缩（#1494）',
    '',
    '## 鸿蒙版（邀请测试）',
    '',
    '- HTML 预览改为 1MB 分块下载绕开 VPN 中转 403 与 5MB 单包上限（#1488）',
    '- 下载完成后新增「打开」主按钮，直接调用系统应用打开本地下载文件，保留「分享」「关闭」（#1488）',
  ].join('\n') + '\n',
  '2.6.0': [
    "# NoMoTo 控制台 v2.6.0",
    "",
    "相对控制台 `v2.5.2` 的变更说明（本次同时发布 Android App `app-v2.6.0` 与 Mac 桌面端 `desktop-v2.6.0` 正式版；鸿蒙版仅通过华为官方邀请测试提供）。",
    "",
    "## 新增",
    "",
    "- **模型档位更细，可按会话指定**：高、中、低档之外可另设专家档；新建会话时可单次选择档位（#1449 #1451 #1453）",
    "- **插件市场**：在会话与设置里查看、安装和开关官方插件（#1469 #1470 #1471）",
    "- **自动压缩插件（实验性）**：需要自行安装并同意后才启用。**能否省钱尚未核实，按量计费时个别情况可能更贵**；Antigravity 上的长对话压缩未验收（#1468 #1478 #1481 #1482）",
    "- **输入框上下文用量圆环**：随时看到当前会话用了多少上下文（#1469 #1470）",
    "- **接入 Easy Code 平台**（#1480）",
    "- **本机中台守护**：内存恢复后自动把中台拉起来，需按说明单独安装（#1452）",
    "",
    "## 调整",
    "",
    "- **审阅与派发默认走低档**：不再因为改动文件多就升到高档，审阅者认为需要时可要求升档复审（#1449 #1450）",
    "- **网页产物预览上限放宽到 20MB**，支持内嵌图片（#1454）",
    "- **会话主线自动归纳子项和完成度**，网页与 Mac 左侧会话栏直接显示主线进度（#1459）",
    "",
    "## 修复",
    "",
    "- **合理操作不再被权限误拦**：工作区内相对路径的修改、返工时推送原分支（#1439 #1440 #1467）",
    "- **任务清理不再丢文件**：清理工作区前保留产物，不覆盖已有存档（#1472）",
    "- **WorkBuddy 未登录时给出明确的中文处理指引**（#1455）",
    "",
    "## 鸿蒙版（邀请测试）",
    "",
    "- 产物直接存到系统下载目录并显示进度，大的网页产物可预览（#1457）",
    "- 插件市场与插件开关同步，专家档与会话选档可用（#1453 #1471 #1473 #1474）"
  ].join('\n') + '\n',
  '2.5.2': [
    "# NoMoTo 控制台 v2.5.2",
    "",
    "相对控制台 `v2.5.1` 的变更说明（本次同时发布 Android App `app-v2.5.2` 与 Mac 桌面端 `desktop-v2.5.2` 正式版；鸿蒙版随后仅通过华为官方邀请测试提供）。",
    "",
    "## 新增",
    "",
    "- **内置 NotebookLM 研究助手插件（可选）**：在会话插件里按需启用，可做研究检索、资料问答与生成研究产物，后台任务完成后结果回到会话（#1433）",
    "",
    "## 修复",
    "",
    "- **远程连接不再因 24 小时票据到期掉线**：票据过期时只换路重连，不再误判设备撤权（#1426）",
    "- **中转“假在线”自动恢复**：检测到无响应的中转通道后自动重连（#1416）",
    "- **主线归纳真正可用**：只由你本人的消息触发，安静几分钟后自动归纳，并带上关联 PR 的实时状态（#1425）",
    "- **同一个 PR 不再被两条审阅链重复接管**（#1421）",
    "- **Android 中转身份稳定，同网端口冲突给出提示**（#1420）",
    "",
    "## 调整",
    "",
    "- **不再提供自备域名的接入步骤**：远程连接统一使用官方免域名通道；本版服务端与网页端的既有自有域名配置未改动；Android App 自 v2.5.0 起已停用旧的自有域名连接，需重新绑定官方通道"
  ].join('\n') + '\n',
  '2.5.1': [
    "# NoMoTo 控制台 v2.5.1",
    "",
    "相对控制台 `v2.5.0` 的变更说明（本次同时发布 Android App `app-v2.5.1` 与 Mac 桌面端 `desktop-v2.5.1` 正式版；鸿蒙版本号同步升至 `2.5.1 (20501)`，鸿蒙安装包仅通过华为官方邀请测试提供，不在官网或公开安装包下载页提供，建议搭配使用）。",
    "",
    "## 新增",
    "",
    "- **鸿蒙与客户端启动锁和字号配套支持**：配合客户端启动锁首屏引导与五档整页字号缩放提供界面与接口支持（#1392）",
    "- **冷缓存调度续跑精炼交接与禁干等上限**：冷缓存下的调度普通续跑改用精炼交接缩短首轮耗时、减少无效上下文消耗，并设 4 分钟禁干等上限（#1411）",
    "",
    "## 修复",
    "",
    "- **慢文件读取不再卡死控制台网页**：隔离阻塞式文件读取，慢目录或大文件读取时其他控制台接口照常响应（#1406）",
    "- **主线目标归纳改用当前会话模型**：使用当前会话模型归纳主线；调度会话不进入主线门检，保留排队中的追问与纠偏消息（#1409）",
    "- **调度会话不再被例行审阅结论刷屏**：普通会话审阅回传保持不变；调度会话不再接收例行审阅结论聊天，仅保留极少数停手接力的独立任务（#1412）",
    "- **零文件 PR 不再卡死同组审阅**：分支合入最新主线后净改动为零的 PR 经空清单核验后按底线档位派发，不再反复重试或连带卡住其他审阅（#1369）",
    "- **大项目慢检查不再拖停全部 DAG 控制器**：工作区改动核对改为批量计算文件哈希，避免一次启动上万个子进程导致全局 DAG 心跳冻结（#1413，修复 #1410）",
    "- **符号链接项目路径路由修复**：按真实路径匹配项目目录，修复项目登记为符号链接时分档路由报无唯一接收规则的问题（#1220）"
  ].join('\n') + '\n',
  '2.5.0': [
    "# NoMoTo 控制台 v2.5.0",
    "",
    "相对控制台 v2.4.3 的变更说明（本次同时发布 Android App `app-v2.5.0` 与 Mac 桌面端 `desktop-v2.5.0` 正式版，建议搭配使用）。",
    "",
    "## 新增",
    "",
    "- **会话主线目标能力与回合末本地门检**：主线读写接口与每轮主线注入、回合结束本地检查目标推进情况，不消耗模型额度（#1340）",
    "- **会话「主线目标」抽屉**：工具区新增默认收起的「主线」入口，可编辑一句话主线、勾选任务清单并即时同步，入口收起时顶栏保持不变，回合末门检提示分色高亮（#1343）",
    "- **产物全类型列出与下载**：会话产物不再只显示少数类型，所有类型都能列出与下载，并按会话归属先过滤再展示（#1328）",
    "- **产物打开即全屏预览**：预览页顶栏提供返回、文件名、下载与分享，视频支持拖动进度、图片支持缩放，HTML 在沙箱中全屏展示（#1335）",
    "- **归档会话保留产物清单**：会话关闭归档时保留产物清单快照，之后仍能列出、预览与下载，原文件已清理的条目禁用下载（#1332）",
    "- **下载支持分段读取与内联播放**：产物下载支持合法区间请求，音视频与媒体文件加载更顺畅（#1331）",
    "- **附件放开全部文件类型**：单个不超过 5MB、合计不超过 30MB 时任意类型文件可附加，超限文件逐个提示不影响其余（#1338）",
    "- **新建项目入口与冲突保护**：网页与手机端支持新建项目，远端仓库默认私有；名称对应的路由冲突时提示且不建目录（#1377）",
    "- **macOS 控制台固定入口与独立恢复**：固定本机控制台启动入口，支持独立巡检执行换版、升级失败回滚与重建（#1367）",
    "- **普通会话容量不足自动拆批**：会话任务超过单轮容量时可自行拆批继续推进（#1372）",
    "- **下载页官方中转统计**：下载首页展示官方中转在线主机数与累计注册台数，自动定时更新（#1378）",
    "",
    "## 修复",
    "",
    "- **手动解绑安全与来源审计**：Mac 桌面与鸿蒙客户端手动解绑前需通过 Touch ID 或系统验证，取消不撤销绑定、后台自动清理不弹窗；服务端解绑审计记录来源通道、地址与客户端并在设备页展示（#1394）",
    "- **今日统计按设备时区计算**：今日用量、费用与时间显示跟随用户设备时区，缓存与账本按时区隔离，非法时区拒绝（#1380）",
    "- **同一中转多控制台隔离**：绑定多台电脑时凭证、推送通知与请求按控制台身份隔离，不跨控制台发送（#1390）",
    "- **额度绕行按工作类型补齐**：同一执行者兼做调度、审阅或开发时，额度耗尽为每一类分别登记绕行与核实回归（#1389）",
    "- **新项目接入保留已有绕行**：已有频限绕行时新建或补齐项目路由不再被整体阻挡，恢复后新旧规则一同回归（#1382）",
    "- **审阅结论破折号识别**：审阅结论带破折号补充说明时也能识别为需返工，不再漏触发返工（#1391）",
    "- **审阅链查回与巡检瘦身**：送审记录追踪表并按单号查回审阅结论，会话收口与优化编排巡检按需休眠减少空转（#1324）",
    "- **审阅巡检查询恢复**：审阅链巡检找不到 gh 命令或工作目录变化时恢复查询，不再中断审阅跟踪（#1374）",
    "- **设计确认卡不再串会话**：新设计会话只显示本会话的设计确认卡，有明确引用的归档设计仍可恢复（#1375）",
    "- **主线计划设计基线绑定**：主线收口计划绑定已确认设计基线，各界面节点对应明确设计范围（#1370）",
    "- **主线门检卡点补齐**：完善回合末门检硬卡点判定，避免检查误放行或反复空转（#1341）",
    "- **主线保存路由与推送链路补齐**：补齐 Mac 端主线目标保存的协议桥接路由，修复连接状态与推送分发上报链路（#1346）",
    "- **顶栏与推送链路修复**：修复顶栏连接状态链路、推送分发与上报问题（#1347）",
    "- **Mac 本机直连与扫码绑定恢复**：Mac 客户端恢复「连接本机」与官方中转二维码绑定（#1384）",
    "- **安卓绑定简化与格式容错**：绑定入口聚焦同 Wi-Fi、扫码与绑定码，带空格的 6 位码可配对，非法或变形码明确拒绝并提示原因（#1385）",
    "- **跨端绑定整合回归**：同网、扫码、绑定码、撤销与多控制台隔离补齐整合回归测试（#1398）",
    "- **提示词纪律减少无效额度消耗**：注入跨平台上下文与工具调用纪律，减少无效探索与重复调用（#1395）",
    "- **测试环境隔离**：测试不再读取真实运行目录，服务关闭时清理空闲连接减少收尾超时（#1373）",
  ].join('\n') + '\n',
  '2.4.3': [
    "## NoMoTo 控制台 v2.4.3",
    "",
    "相对控制台 v2.4.2 的紧急稳定性修复。Android 与 Mac 客户端继续沿用已发布的 `app-v2.4.2` 与 `desktop-v2.4.2`，无需重新安装。",
    "",
    "### 新增",
    "",
    "- **后台状态读取防刷守卫**（#1225 #1232 后续收口）：新增回归测试与静态守卫，固定“快照超期只回旧快照、绝不降级直打全量接口”，并确保启动脚本必须把内存快照传给所有后台巡检。",
    "- **快照传输来源标识核验**：保留并核验快照来源字段，确认快照按固定周期单读者读取，不再混入额外的轻量接口探测。",
    "",
    "### 修复",
    "",
    "- **修复控制台内部巡检漏接内存快照的接线问题**：内存快照改由服务端直接暴露并在启动入口挂回共享配置，桌面通知、DAG 巡检与卡片收口不再因读不到内存句柄而退化到磁盘兜底路径。",
    "- **修复快照超期后反复直打中台的正反馈卡死**：删除磁盘快照超期时的降级直读分支；快照超过 5 分钟未更新时只沿用最近一份快照并记录日志，后台巡检不再集中重压中台主线程。仅首次冷启动尚未生成快照文件时保留原有跨进程限频回退。",
    "- **撤掉每轮无效的摘要插件探测**：上游已明确不采用路由插件，快照默认路径直接读取全量状态，去掉每 30 秒一次注定失败的探测请求。",
    "- **重启预检与健康检查减负**：重启后健康检查改用轻量存活探测接口，不再反复请求全量状态接口导致“重启已成功却被误判超时”；重启前空闲预检优先读取内存快照；独立执行进程无内存快照时的兜底读取沿用全量状态接口默认超时，避免中台响应慢被误判为挂死。",
    "- **修复非 ASCII 路径下读取来源追踪误判**：状态读取守卫的来源路径先解码再比对仓库根目录，中文或空格路径下也能准确识别真实调用方。",
    "",
    "### 客户端沿用（无需重新安装）",
    "",
    "- **Android `app-v2.4.2`**：继续沿用 `nomoto-2026-12-21-v2.4.2.apk`（SHA-256：`e14415bc2d67e569d98fc420181dc90683d126a9e96ed4d7c677f294e500430d`），已写入本版 `manifest.json` 与下载站。",
    "- **Mac `desktop-v2.4.2`**：继续沿用 `NoMoTo-2.4.2-macOS-arm64.dmg`（SHA-256：`6d9827b54f03de49ccc87911e6bb919dcaf5c37b9d3f24d0add77e0ae388b829`）。",
  ].join('\n') + '\n',
  '2.4.2': [
    '# NoMoTo 控制台 v2.4.2',
    '',
    '相对控制台 v2.4.1 的变更说明',
    '',
    '## 新增',
    '',
    '- 官方跨网通道统一使用固定的官方中转地址，兼容已绑定设备。',
    '- 网页与移动端会话采用定稿的闭合 O 环品牌标志。',
    '',
    '## 修复',
    '',
    '- 修复本机服务环境中创建设计会话时的认证接线，以及 Mac 中转创建失败时的反馈。',
    '- 普通及设计会话的选项卡留在所属会话，实施期间需要拍板的事项进入待我处理，减少重复卡片。',
    '- 修复旧决策卡选项以字符串保存时解析失败的问题。',
    '- 修复网页会话刷新冻结、输入焦点跳动和管理后台滚动位置丢失的问题。',
    '- 修复语音录制时页面刷新导致停止录音和转写回填失效的问题。',
    '- 修复官方直连及中转下的会话产物下载路径、子目录预览与下载问题。',
    '- 修复 Antigravity 绕行恢复探测的地区误判，以及独立审阅长叙述结论无法识别的问题。',
  ].join('\n') + '\n',
};

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function scanSensitiveText(text, label = '文本') {
  const hits = [];
  const content = String(text ?? '');
  for (const rule of CONTENT_RULES) {
    if (rule.re.test(content)) hits.push(`${label}：${rule.name}`);
  }
  return hits;
}

export function streamFileSha256Sync(filePath, maxBytes = MAX_RELEASE_ASSET_BYTES) {
  const fd = openSync(filePath, 'r');
  try {
    const st = fstatSync(fd);
    if (st.size > maxBytes) {
      throw new ReleaseError(`发布附件超过 300MB 上限：${basename(filePath)}（${st.size} > ${maxBytes}）`, [basename(filePath)]);
    }
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let total = 0;
    while (true) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      total += read;
      if (total > maxBytes) {
        throw new ReleaseError(`发布附件超过 300MB 上限：${basename(filePath)}（${total} > ${maxBytes}）`, [basename(filePath)]);
      }
      hash.update(read === buf.length ? buf : buf.subarray(0, read));
    }
    return { sha256: hash.digest('hex'), size: total };
  } finally {
    closeSync(fd);
  }
}

export function formatSha256Sums(items) {
  return `${items.map(({ name, sha256: digest }) => `${digest}  ${name}`).join('\n')}\n`;
}

function isText(buffer) {
  return !buffer.subarray(0, 8000).includes(0);
}

function walk(absDir, relDir, out) {
  for (const name of readdirSync(absDir).sort()) {
    const rel = `${relDir}/${name}`;
    const abs = join(absDir, name);
    if (EXCLUDED_SEGMENTS.has(name) || EXCLUDED_NAMES.has(name) || EXCLUDED_SUFFIX.test(name)) continue;
    const st = lstatSync(abs);
    if (st.isDirectory()) walk(abs, rel, out);
    else out.push({ rel, abs, st });
  }
}

export function collectFiles(sourceRoot) {
  const missing = REQUIRED.filter((p) => !existsSync(join(sourceRoot, p)));
  if (missing.length) throw new ReleaseError(`发布源缺少必需内容：${missing.join('、')}`, missing);
  const files = [];
  for (const name of ROOT_FILES) {
    const abs = join(sourceRoot, name);
    if (existsSync(abs)) files.push({ rel: name, abs, st: lstatSync(abs) });
  }
  for (const dir of ROOT_DIRS) {
    const abs = join(sourceRoot, dir);
    if (existsSync(abs)) walk(abs, dir, files);
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return files;
}

export function scanFiles(files) {
  const hits = [];
  for (const file of files) {
    if (file.st.isSymbolicLink()) { hits.push(`${file.rel}：符号链接`); continue; }
    // 先在 App 网页资源目录内剥掉前缀再判：www 里再出现 app/ 段（如 mobile/app/www/app/x.mjs）仍按内核拦。
    if (KERNEL_PATH.test(file.rel.replace(MOBILE_WEB_PATH, ''))) hits.push(`${file.rel}：上游内核文件`);
    if (SECRET_FILE.test(file.rel) && !SECRET_FILE_OK.test(file.rel)) hits.push(`${file.rel}：密钥文件`);
    if (!file.st.isFile() || file.st.size > MAX_SCAN_BYTES) continue;
    const buffer = readFileSync(file.abs);
    if (!isText(buffer)) continue;
    const text = buffer.toString('utf8');
    hits.push(...scanSensitiveText(text, file.rel));
  }
  return hits;
}

function tarHeader(name, size, mode) {
  const header = Buffer.alloc(512);
  let prefix = '';
  let base = name;
  if (Buffer.byteLength(name) > 100) {
    const idx = name.slice(0, 156).lastIndexOf('/');
    if (idx < 0 || Buffer.byteLength(name.slice(idx + 1)) > 100) throw new ReleaseError(`路径过长无法打包：${name}`);
    prefix = name.slice(0, idx);
    base = name.slice(idx + 1);
  }
  header.write(base, 0, 100);
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136); // mtime 固定为 0，保证确定性
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  header.write(prefix, 345, 155);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return header;
}

export function buildTarball(entries, rootName) {
  const chunks = [];
  for (const { rel, data, mode } of entries) {
    chunks.push(tarHeader(`${rootName}/${rel}`, data.length, mode), data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

function binaryAttachment(kind, filePath, defaultName) {
  if (filePath && existsSync(filePath) && statSync(filePath).isFile()) {
    const { sha256: digest, size } = streamFileSha256Sync(filePath);
    return { kind, name: basename(filePath), status: 'present', sha256: digest, size };
  }
  return { kind, name: filePath ? basename(filePath) : defaultName, status: 'pending', sha256: null, size: null };
}

export function buildRelease({ sourceRoot, outDir, tarball = false, apk = null, dmg = null, sha256sums = false, releaseNotes = false } = {}) {
  const root = resolve(sourceRoot);
  const files = collectFiles(root);
  const hits = scanFiles(files);
  if (hits.length) throw new ReleaseError(`发布守门命中 ${hits.length} 处：\n${hits.map((h) => `  - ${h}`).join('\n')}`, hits);

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const name = String(pkg.name || 'release');
  const version = String(pkg.version || '0.0.0');
  const notes = releaseNotes ? RELEASE_NOTES[version] : null;
  if (releaseNotes && (!notes || !tarball || !sha256sums)) {
    throw new ReleaseError('生成发行说明需要已登记版本及 --tarball --sha256sums');
  }
  const target = resolve(outDir || join(root, 'dist', 'release', `${name}-${version}`));
  if (target === root || root.startsWith(target + sep)) throw new ReleaseError('输出目录不能是发布源或其上级');

  const entries = files.map((file) => {
    const data = readFileSync(file.abs);
    const mode = file.st.mode & 0o111 ? 0o755 : 0o644;
    return { rel: file.rel, data, mode, sha256: sha256(data), size: data.length };
  });
  const attachments = [binaryAttachment('apk', apk, 'NoMoTo.apk')];
  if (dmg) attachments.push(binaryAttachment('dmg', dmg, 'NoMoTo-macOS-arm64.dmg'));
  const manifest = {
    name,
    version,
    files: entries.map(({ rel, sha256: digest, size }) => ({ path: rel, sha256: digest, size })),
    attachments
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;

  mkdirSync(dirname(target), { recursive: true });
  const stage = mkdtempSync(join(dirname(target), `.release-stage-${process.pid}-`));
  const backup = `${stage}.old`;
  const tarPath = `${target}.tar.gz`;
  const sumsPath = join(dirname(target), `SHA256SUMS-${version}`);
  const notesPath = join(dirname(target), `release-notes-${version}.md`);
  const siteDir = `${target}-site`;
  const manifestDigest = sha256(Buffer.from(manifestText));
  try {
    for (const entry of entries) {
      const dest = join(stage, entry.rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, entry.data);
      chmodSync(dest, entry.mode);
    }
    writeFileSync(join(stage, 'manifest.json'), manifestText);
    let tarStage = null;
    let sumsStage = null;
    if (tarball) {
      const all = [...entries, { rel: 'manifest.json', data: Buffer.from(manifestText), mode: 0o644 }]
        .sort((a, b) => (a.rel < b.rel ? -1 : 1));
      tarStage = `${stage}.tar.gz`;
      writeFileSync(tarStage, buildTarball(all, `${name}-${version}`));
    }
    if (sha256sums) {
      const sumItems = [];
      if (tarStage) {
        sumItems.push({ name: basename(tarPath), sha256: streamFileSha256Sync(tarStage).sha256 });
      }
      sumItems.push({ name: 'manifest.json', sha256: manifestDigest });
      sumsStage = `${stage}.sha256sums`;
      writeFileSync(sumsStage, formatSha256Sums(sumItems));
    }
    if (notes) {
      const digest = streamFileSha256Sync(tarStage).sha256;
      mkdirSync(`${stage}.site`);
      for (const file of ['index.html', 'en.html', 'harness.html', 'robots.txt', 'sitemap.xml', 'llms.txt']) {
        let body = readFileSync(join(stage, 'scripts/lib/nomoto-site', file), 'utf8');
        if (file === 'index.html' || file === 'en.html') {
          // 包内页面参与 tarball 哈希，待压缩包生成后才回填独立的发布页。
          const marker = /<small>[^<]*SHA-256([：:])\s*<code data-console-checksum([^>]*)>[0-9a-f]{64}<\/code><\/small>/g;
          if ([...body.matchAll(marker)].length !== 1) throw new ReleaseError(`缺少唯一控制台校验值标记：${file}`);
          body = body.replace(marker, `<small>SHA-256$1 <code$2>${digest}</code></small>`);
        }
        writeFileSync(join(`${stage}.site`, file), body);
      }
      writeFileSync(`${stage}.notes`, notes);
    }
    if (existsSync(target)) renameSync(target, backup);
    publishDirectory(stage, target);
    if (tarStage) renameSync(tarStage, tarPath);
    if (sumsStage) renameSync(sumsStage, sumsPath);
    if (notes) {
      mkdirSync(siteDir, { recursive: true });
      for (const name of readdirSync(`${stage}.site`)) renameSync(join(`${stage}.site`, name), join(siteDir, name));
      rmSync(`${stage}.site`, { recursive: true, force: true });
      renameSync(`${stage}.notes`, notesPath);
    }
    rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    rmSync(`${stage}.tar.gz`, { force: true });
    rmSync(`${stage}.sha256sums`, { force: true });
    rmSync(`${stage}.site`, { recursive: true, force: true });
    rmSync(`${stage}.notes`, { force: true });
    if (existsSync(backup) && !existsSync(target)) renameSync(backup, target);
    throw error;
  }
  return {
    outDir: target,
    tarball: tarball ? tarPath : null,
    ...(sha256sums ? { sha256sums: sumsPath } : {}),
    ...(notes ? { releaseNotes: notesPath, siteDir } : {}),
    manifest,
    manifestSha256: manifestDigest,
    fileCount: entries.length
  };
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '');
    options[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const here = dirname(fileURLToPath(import.meta.url));
  try {
    const result = buildRelease({
      sourceRoot: options.source && options.source !== true ? options.source : resolve(here, '..'),
      outDir: options.out && options.out !== true ? options.out : undefined,
      tarball: Boolean(options.tarball),
      apk: options.apk && options.apk !== true ? options.apk : null,
      dmg: options.dmg && options.dmg !== true ? options.dmg : null,
      sha256sums: Boolean(options.sha256sums),
      releaseNotes: Boolean(options['release-notes'])
    });
    if (options.json) console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    else console.log(`发布包已生成：${result.outDir}（${result.fileCount} 个文件，manifest sha256=${result.manifestSha256.slice(0, 12)}）${result.tarball ? `\ntarball：${result.tarball}` : ''}`);
  } catch (error) {
    if (error instanceof ReleaseError) {
      console.error(`发布构建失败：${error.message}`);
      process.exit(1);
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
