// 新建项目时可选的 AGENTS.md 初始化模板（按项目名、Git 模式与部署选项渲染；不调用 LLM、不读任何外部文件）。
// 章节来自 architecture-skill-pack 的 architecture-agents-md-contract「Required Sections」，
// 部署条款对应 architecture-release-contract 的 Owner approval。
// 渲染后不得残留占位符。
import { fileURLToPath } from 'node:url';

const REGISTER_SCRIPT = fileURLToPath(new URL('../scripts/pr-review-register.mjs', import.meta.url));

const DEPLOY_APPROVAL = [
  '- **部署须主人批准**：任何部署、发布、数据库迁移、线上配置变更，先写清变更、环境、回滚路径，经主人明确同意后再执行。',
  '- 合并到主分支不等于授权部署。',
].join('\n');

const DEPLOY_DIRECT = [
  '- **主人已同意直接部署**：改动经独立审阅无 P0–P2 且验证全绿后，agent 可直接部署，不必再逐次请示。',
  '- 部署后必须跑冒烟检查并记录结果；冒烟失败立即按回滚路径回退，并如实汇报。',
  '- 数据迁移、凭据/权限变更、对外发送内容仍须主人批准，不在直接部署授权范围内。',
].join('\n');

const GIT_LOCAL = '- 使用本地分支交付，运行测试并提交，记录分支名与提交哈希。独立复核通过后按项目授权合入本地目标分支。';

const GIT_REMOTE = `- 通过 PR 合并，合并前验证全绿并经独立审阅。
- 禁止 force push 与删除远端分支，除非主人明确要求。

### PR 审阅链（控制台自动承接）

- 开 PR 后由控制台自动登记审阅：独立 reviewer 在本项目目录复跑测试并分级，P0–P2 清零、验证全绿即视为已获合并授权，由审阅方自动合并；有 P0–P2 时自动发返工，修完自动复审，满 3 轮仍未清零交主人。
- 开 PR 的会话不要自己派 reviewer、不要轮询或等待结果，也不要自己合并；结论会回到本会话。
- reviewer 以第 2 节「测试」命令为准，测试命令不明时不会合并——请保持第 2 节准确。
- 在后台/调度会话里开的 PR 不会被自动发现，开完在本项目目录执行 \`node "${REGISTER_SCRIPT}" --repo <owner/name> --pr <号>\` 登记。
- PR 描述里有未经主人确认的假设、或改了界面但没有主人确认的设计稿时，不会自动合并。`;

const TEMPLATE = `# {{PROJECT}} — AGENTS.md

本文件是项目记忆层：写下的规则对每次 AI 协作生效。发现重复犯的错，就把它转成这里的一条规则、一个测试或一项检查。

## 1. 项目目标与边界

- 目标：（待填：这个项目解决什么问题、给谁用）
- 当前边界：（待填：本阶段做什么、明确不做什么）
- 成功标准：（待填：可观察、可验收）

## 2. 技术栈与命令

- 技术栈：（待填：语言、框架、运行时版本）
- 安装：（待填）
- 运行：（待填）
- 测试：（待填，改动后必须跑并贴结果）
- 构建/检查：（待填：lint、类型检查）

## 3. 目录与模块边界

- 每个目录/模块写明职责、对外接口、不得依赖什么。
- 单文件过大或出现万能方法时先拆分，再加功能。
- 模块出错由该模块自己报告，不由调用方猜测。

## 4. AI 工作协议

- 先读本文件与相关文档，动手前先查受影响调用方与测试，再动代码；信息不足时先问，不猜。
- 追求最小完备改动：优先复用仓库已有实现、标准库或已有依赖，不为几行代码引入新依赖或多余抽象；一次只做一件事，不顺手重构。
- 永不削减信任边界校验、安全与防丢数据的错误处理；采用带已知上限的简化权衡时留一行注释 \`shortcut: <已知上限>, <何时升级>\`。
- 完成后给出验证证据（命令与结果），不用「应该可以」代替；正文末尾用 1–2 行交代跳过/未核验项与已知风险。
- 同一问题连续失败 3 次，换打法或向主人升级，不无限重试。

## 5. 测试规则

- 新功能带测试；修 bug 先写能复现的测试。
- 新增非平凡逻辑（分支、解析、持久化写入、资金、安全）至少留 1 个坏时会红的小测试或自检断言；平凡改动不强求补测。
- 不用只验证 mock 的测试冒充真实验证；关键路径需要端到端或冒烟测试。
- 测试失败如实报告，不删测试、不放宽断言来过关。

## 6. 日志与可观测

- 关键操作写结构化日志，带请求/任务标识，便于追溯。
- 日志与报错信息不得包含密钥、令牌、个人敏感数据。

## 7. Git 与 worktree 流程

- 不直推 main/master；任何改动先建分支（\`feat/<topic>\`、\`fix/<topic>\`），并行任务用独立 worktree。
- 提交信息写清做了什么、为什么；一个提交只做一件事。
{{GIT_POLICY}}

## 8. 发布与回滚

{{DEPLOY_POLICY}}
- 发布前列出：变更内容、目标环境、配置与数据变更、验证命令、回滚路径。
- 版本使用 tag 标记，发布说明写清变更与已知问题。

## 9. 安全禁区

- 密钥、令牌、口令只放环境变量或密钥管理，不进代码、日志、Issue、PR 或聊天。
- 不提交 \`.env\`、密钥库、数据库文件与真实用户数据。
- 对外发送内容（邮件、消息、公开发布）、删除数据、变更权限，先问主人。
`;

/** 渲染 AGENTS.md。directDeploy 缺省 false（部署须主人批准）。 */
export function renderAgentsMd({ name, directDeploy = false, localOnly = false } = {}) {
  if (typeof name !== 'string' || !name) throw new TypeError('renderAgentsMd 需要项目名称');
  const rendered = TEMPLATE
    .replaceAll('{{PROJECT}}', name)
    .replaceAll('{{DEPLOY_POLICY}}', directDeploy === true ? DEPLOY_DIRECT : DEPLOY_APPROVAL)
    .replaceAll('{{GIT_POLICY}}', localOnly === true ? GIT_LOCAL : GIT_REMOTE);
  if (/\{\{[A-Z_]+\}\}/.test(rendered)) throw new Error('AGENTS.md 模板渲染后仍有未替换的占位符');
  return rendered;
}
