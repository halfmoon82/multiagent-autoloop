# 会话工作区修复：当前会话接管记录

## 授权与范围

用户要求由当前会话接管 Epic #626 已批准 PRD/Spec、r2 八节点（AC1–AC19），取消 Hub 执行。本批在独立 worktree、`fix/local-wiring-repair` 实现；主 checkout 的其他工作不改动。发布授权见 [发布跟进](session-wiring-release-followthrough.md)。

旧根 run `dagrun-mx8qjpbv-a694b354` 与 Hub run 543 已确认取消；WIP 与历史保留。

## 已实现

- 所有入口以实际项目目录启动、授权和续聊；失效/漂移绑定拒绝启动，不回退控制面。受控 Codex/Claude/ACP 桥保留程序、参数、provider 和所选模型。
- 子会话越区请求由父会话卡片处理，允许/拒绝续接原请求，关闭/打断撤销待确认；内部执行子会话不重复占用用户会话额度。
- 完整离线迁移入口、零写入预览、缺省容量 4、配置保留、维护锁、私有备份、崩溃恢复及冲突拒绝覆盖。
- 历史/新建项目开发和审阅消费者、档位、回执出口；项目角色覆盖和只读审阅；DAG 实例重跑的节点、重试、费用、槽位与取消隔离。
- Playbook 直接教完整入口、维护/恢复命令、实际验收；公开包携带便携协作契约、有界文档分页、完整运行依赖。

## 验证与未完成边界

| 验证 | 结果 |
| --- | --- |
| `npm test`（含权限重定向及嵌套目录修复） | 3221 项：3150 通过、0 失败、71 跳过；权限专项 99/99 |
| `npm run test:browser` | 全套通过：overview/mobile、DAG、archive、design-verify、admin、update；权限改动后另跑 browser.spec 通过 |
| 真实 tarball smoke | 1/1；压缩包解压、npm ci、模块/API/必读契约与索引通过 |
| 压缩包内迁移 CLI | 单平台新装默认4、旧发布目录已删除升级保留显式7，两场景真实上游 check、零写预览、应用及幂等通过 |
| 实际上游内核与 worker 容量验收 | 1/1；真实队列四运行、第五等待、同对象串行；执行进程为无模型 sentinel |
| 真实 Hub → worker → 原生 Codex → 父卡 → 回执 | 1 卡、1 次 Allow、1 原生子会话、1 Hub run；写前目标不存在，允许后续写，Hub done，无重派 |
| Codex / Claude 真实平台 | 隔离项目允许/拒绝、父卡与 Hub MCP 读取已实测；Hub+模型组合只实测 Codex |
| 独立审阅 | a7b83c2 代码 P0–P2 清零；后续权限重定向与嵌套目录增量复审 39/39，无新增 P0–P2；最终提交身份仍须绑定 |

详细命令、证据类型和未覆盖项见 [本批验收记录](acceptance-session-workspace-wiring-repair.md)。浏览器宿主连接失败不是用户权限限制；真机 App、真实推送、真实模型正式创建 DAG 到首节点的组合验收仍未完成。源码合并、公开发布、本机切换分别记录，不能互相替代。
