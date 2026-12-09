# 计费执行入口证据矩阵

对应 #805；吸收 #793 的 `66aca11`、`aae171c`，不修改上游 Hub 内核。

| 入口 | 启动前快照 | 模型与 Token 证据 | 本节点结论 |
| --- | --- | --- | --- |
| Hub 原生 Codex / Claude | 平台设置保存时为原生 program 安装包装入口；按 Hub 提供的 `AGENT_AUTOLOOP_CONTEXT` 定位 attempt，先写 `billing-snapshot.json` 再启动原 CLI | 保持原 adapter 与 stdout；Codex thread/逐请求 rollout，Claude stream-json | Unix 原生入口已覆盖；包装不改变模型、权限、argv、退出码与 stdio |
| Hub ACP / console ACP / 受控调度 | `ConsoleWorkerRequests.start` 在 manager 启动前冻结 canonical platform 与模式；HTTP worker 传递受运行根目录限制的 context，Hub ACP 分档与原平台共享身份 | 目前 ACP 的上下文 `usage_update` 不能作为计费 Token；不足时 unknown | 快照已覆盖，计价证据适配属 #806 |
| 直接 normal/design ACP（Codex、Claude、其他 ACP） | `SchedulingSessionManager.start` 在进程启动前写 `console-billing/<session UUID>/billing-snapshot.json` | 当前没有可靠的逐请求 Token 与 Hub run 关联 | 保留独立会话启动快照；不伪造 Hub run，不据此直接计价 |
| Windows 原生 Hub CLI | 本次 Unix 可执行包装不适用；保留原 program | 没有启动快照 | 明确 unknown；后续需要 Windows 原生 shim，不能声称覆盖 |
| 历史执行 / 未配置平台 / 不可写或冲突快照 | 不补写、不按当前配置回填历史；冲突标记失效 | 即使用量存在也不能推断当时模式 | unknown |

每次 Hub attempt 独立冻结；同一 attempt 重试读取原快照，后续改配置不会覆盖。程序升级后的重新保存会解开旧的本机包装再生成新包装，避免重复嵌套。旧客户端保存不会清掉已有计费方式。

验证使用临时运行目录与实际子进程：原生子进程第一步读取快照；Codex、Claude、ACP 会话在 spawn 边界读取快照；未配置、损坏、平台冲突与配置更改由回归测试覆盖。单测或源码合入不代表本机服务已部署，也不代表 #806–#807 已完成。
