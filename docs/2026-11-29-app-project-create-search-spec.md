# App 端「新建项目 + 会话搜索 + 刷新修复 + APK」Spec — 2026-11-29

对应 PRD：docs/2026-11-29-app-project-create-search-prd.md。计划：docs/dag-plans/2026-11-29-app-project-create-search.json。
设计基线：docs/design/2026-11-29-app-project-create-search-baseline/（digest 386d8883…，已批准）。
跨计划依赖：POST /api/projects 由在跑计划 2026-11-29-console-project-create-search 的 N1 交付；本计划 N2 只消费不修改。

## 1. 回前台刷新修复（N1，bug 修复）

- 现状：mobile/app/www 壳有 visibilitychange/resume 重连探测，但会话详情轮询在后台中断后回前台不恢复，需退回列表重进。
- 修复：回前台（visibilitychange 变可见 / Capacitor resume）时，若当前在会话详情视图，立即触发一次拉取并恢复轮询定时器；不重建整个页面、不动输入草稿。
- 回归测试必须覆盖：后台→前台后详情数据刷新被触发（先复现缺陷再修，RED→GREEN）。

## 2. App 新建项目（N2）

- 入口：会话页头部「＋」纯图标按钮（aria-label/title「新建项目」）。
- 面板：bottom sheet；名称 kebab-case 实时校验；本地（Projects/<名>）与远端（github.com/halfmoon82/<名>，私有）实时预览；创建中状态；成功/失败（本地/远端分类）提示；成功后就地更新项目选择并选中新项目。
- 调用 POST /api/projects（既有写安全口径：X-Console-Request 等按 App 既有 API 封装）。
- 渲染安全：textContent/node() 既有安全方式。

## 3. App 会话搜索（N3）

- 匹配字段：标题/首轮提示词/项目名/归档摘要（与网页版同口径，归档摘要来自既有归档元数据/API）。
- 结果分「进行中」「已归档」两组 + 条数 + 命中来源 + 关键词高亮；点进行中进会话详情；点已归档开只读归档视图；无结果如实提示覆盖范围。
- 保留既有类型筛选/项目筛选与搜索的组合行为，PR 说明取舍。

## 4. APK 打包（N4）

- 跑 mobile/app/build-apk.mjs 出签名 APK；产物放 apk/ 目录（产物机制可下载，深度 ≤3）。
- 校验：构建成功、签名有效（既有脚本自验口径）、文件名含日期/版本；如实报告大小与校验和。
- 不发布、不上传任何外部渠道。

## 5. 验收命令

```bash
npm test
# 移动端相关测试按仓库既有脚本（含模拟器 smoke 如可用）
```
