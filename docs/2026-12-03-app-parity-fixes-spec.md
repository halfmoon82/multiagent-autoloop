# Spec：App 与网页回归修复与品牌统一（app-parity-fixes）

- PRD：docs/2026-12-03-app-parity-fixes-prd.md ｜ 计划：docs/dag-plans/2026-12-03-app-parity-fixes.json
- 设计基准：docs/design/2026-12-03-app-parity-fixes-baseline/（manifest + approval + verifier）

## 产品决策
| 问题 | 所选 | 备选 | 记录 |
|---|---|---|---|
| 星标点击后如何上星 | 打开仓库页，使用者自己点 Star | 使用者授权后一键上星；用本机 gh 凭据上星 | 主人 2026-12-03「选A」 |
| 设计稿确认方式 | 点卡与口头确认两项都保留，任一即视为确认 | 仅点卡；仅口头 | 主人 2026-12-03 |

## 设计面与节点归属
| 设计面 | 节点 | 范围 |
|---|---|---|
| 授权边界 | auth-boundary | 去掉 src/session-permission.mjs 设计会话放行前除只读外一律询问；只剩 6 类与既有硬拒绝 |
| 图标与顶栏品牌位 | brand-icons | 原图标（15 个 PNG 见基线 assets/original-icons）、NoMoTo、powered by halfmoon82、星标；gen-app-icons.mjs 改为从原图标生成 |
| 总览页 | overview-boxes | App 今日费用置顶 + 四个两列方框 |
| 会话对话框 | session-composer | 附件、状态小字、打断、立即引导、排队编辑稳定 |
| 最大会话数 | max-sessions-prompts | 读取/保存/超范围/失败提示两端同口径 |
| 通知直达 | notify-direct | 定位并高亮卡，已处理提示（仅 App） |
| 继续调度 | resume-platform | 平台下拉，不回退旧平台；与 session-composer 串行（共写 public/app.mjs、sessions.mjs） |
| 设计会话决策卡 | decision-card | 新增 src/decision-card.mjs；点选或口头回答，回写 decisions[].chosen |
| 设计稿确认卡 | design-confirm-card | 新增 src/design-confirm.mjs；摘要变化即失效 |

## 约定
- 每个 UI 节点实现处写 `design:<交互id>` 注释标记，verifier 在 worktree 内逐项核对，缺标记即设计偏差。
- 网页与 App 同一设计面用同一份文案；整合审阅逐面比对。
- 部署（deploy-live）默认关闭，创建 run 时勾选 deploy 才执行；部署后核对线上是新版本。

## 验收命令
- `npm test`
- `npm run test:browser`
- `grep -rn "Autoloop" public mobile/app/www`（排除 `Autoloop[A-Z]` 内部标识符与 window.Autoloop*，用户可见部分无输出）
