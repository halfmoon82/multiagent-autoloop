# Issues 拆解：parity-closeout（15 节点）

- 计划：docs/dag-plans/2026-12-02-parity-closeout.json ｜ PRD/Spec：docs/2026-12-02-parity-closeout-{prd,spec}.md
- Epic 与子 Issue 号在 GitHub 登记后回写本表。

## Wave 1（并行）
| 节点 | 一句话 | 依赖 |
|---|---|---|
| parity-audit | 双端差异全面审计 → 差异清单 + App 独有功能保护清单 | — |
| closeout-scanner | 会话收口扫描器（无模型）+ 去重 + 唤醒直达 + 单测 | — |
| johari-inject | 三类人类交互会话内生乔哈里，worker 排除 | — |
| ci-native-compile | CI 加 native java 编译检查 | — |
| test-baseline | doctor/browser 环境性失败治理，基线复绿 | — |
| merge-cleanup | review-claim merge 删分支失败兜底 | — |
| admin-max-sessions | 管理后台可配置最大会话数（双端） | — |

## Wave 2
| 节点 | 一句话 | 依赖 |
|---|---|---|
| parity-ring | 环渲染对齐（#471 回归 + 清单余项） | parity-audit |
| parity-composer | 网页附件 + 乐观上屏 + steer 统一 | parity-audit |
| parity-status | App 补运行中/时长/工具调用显示 | parity-audit |
| parity-overview | App 总览区块顺序对齐网页 | parity-audit |
| closeout-prompt | 收口自检提示词 + 汇报口径 + 升级卡片 | closeout-scanner |
| badge-e2-e4 | E2/E4 角标真机验收（配合点：主人 10 分钟） | — |

## Wave 3
| integration-review | 整链整合审阅 + 双端回归 + 基线绿 | 全部 Wave1/2 |

## Wave 4
| deploy-release | 部署控制台 + 新 APK + v1.5.0 tag（授权点） | integration-review |
