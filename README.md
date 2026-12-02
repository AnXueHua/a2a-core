# a2a-core

A2A Core 将负责派单的 **A 端**、持久化任务与反馈的 **中间层**、执行任务的 **B 端** 分开。A 端以 MCP 客户端连接中间层，B 端由 daemon 按配置加载，通过同一套任务、回复和取消接口工作。两端默认使用任务指定的同一个本地项目目录。

## 安装选择

需要 Node.js 24 或更高版本。先安装和登录你选择的宿主，再从本仓库运行：

```powershell
npm run setup -- --a antigravity --b codex --workspace D:\Code\my-project
npm run setup -- --a antigravity --b codex --workspace D:\Code\my-project --apply
# 非审查版（跳过会话沙箱/审批/权限与模型白名单校对，避免手动接管同一 B 端会话后拦截 A2A）：
npm run setup -- --a antigravity --b codex --workspace D:\Code\my-project --no-audit --apply
```

第一条预览配置。加 `--check` 可在预览阶段检查 B 端可用性。加 `--apply` 会先检查 B 端，再写入选定配置。安装时可通过 `--audit`（审查版，默认，严格校对沙箱/审批/权限一致性）或 `--no-audit`（非审查版，跳过上述会话权限校对）选择运行模式；也可用环境变量 `A2A_AUDIT_EFFECTIVE_CONFIG=false` 或配置中的 `"auditEffectiveConfig": false` 切换。A、B 两个参数独立选择 `codex`、`antigravity`、`claude`、`dsh`。支持自定义可执行文件的宿主可使用 `--leader-bin` 或 `--worker-bin` 指定路径。通过 `--profile` 为组合命名，默认名为 `A-B`。配置和运行数据归档于 `~/.a2a-core/profiles/<profile>`。

| 宿主 | A 端接入 | B 端前置条件 |
| --- | --- | --- |
| Codex | 注册 stdio MCP | 已登录的 Codex CLI，默认继承个人 `~/.codex` |
| Antigravity | 注册 stdio MCP | 可用的 `agy` 命令和对应账户 |
| Claude | Claude Code 注册 stdio MCP | 已登录的 Claude Code CLI |
| DSH | 由支持 MCP 客户端的 DSH 宿主加载注册配置，安装预览会给出接入方式 | 已运行的旧版 `dsh-a2a` 桥，固定工作区和受限权限。需要现有的端口文件及令牌文件，由 `A2A_DSH_PORT_FILE` 和 `A2A_DSH_TOKEN_FILE` 指定，或填入 profile 配置的 `dsh.portFile` 和 `dsh.tokenFile` |

同一 A 端已有本仓库的注册时，可以重新选择 B 端并运行安装。安装器只改写指向同一个适配器的注册，遇到其他同名服务器或已定制的 Codex 注册会报冲突。Codex A 端配置的作用域是当前 CODEX_HOME。DSH Web 使用安装结果中的启动命令加载 overlay，DSH Desktop 使用输出的 Settings 条目。

安装后，在 A 端重新加载 MCP 并调用 `a2a_card`。返回的 `default_driver` 是该配置选择的 B 端。以卡片实际报告的能力为准，有些 B 端不支持回合内阻塞反问、审批或 steer。Claude 与 Antigravity 的 B 端把反问放到回合结束后，同会话续答。DSH 旧桥的审批信息只支持拒绝与取消。原先的手工安装可以照常使用，未指定 `workerDrivers` 时默认使用 Codex。

## 用 Agent 安装

把 [A 端接入 Prompt](prompts/install-a-side.md) 交给你希望用作 A 端的 Agent，再用一句话指定组合和项目目录，例如：

> 用这个仓库安装 A2A。A 端用 Claude，B 端用 Codex，工作目录是 D:\Code\my-project。

同一个 Prompt 也可以交给其他支持 stdio MCP 的 Agent，让它为自己的宿主创建 A 端接入，并选择本项目已有的 B 端。

## 验证

```powershell
npm test
npm run e2e:codex
```

Codex E2E 使用临时仓库和实际账户配额，记录审批与命令退出码。直接启动的 daemon 默认将数据保存到 `~/.a2a-core`。原项目下的旧账本可通过 `A2A_DATA_DIR` 显式继续使用。
