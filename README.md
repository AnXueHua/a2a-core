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
| Codex | 注册 stdio MCP（写入当前 `CODEX_HOME` 与 `AGENTS.md`） | 已登录的 Codex CLI，默认继承个人 `~/.codex` |
| Antigravity | 注册工作区 `.agents/mcp_config.json` 与 `.agents/rules/a2a-core.md` | 可用的 `agy` 命令（通过 `agy acp --stdio --sandbox` 运行）和对应登录账户 |
| Claude | 注册工作区 `.mcp.json` | 已登录的 Claude Code CLI（兼容模式） |
| DSH | 生成工作区 `.a2a-dsh.patch.yml`（overlay）与 `AGENTS.md`，安装输出含 CLI 启动命令及 Desktop Settings 条目 | 支持 CLI (`--dsh-transport cli`，默认，通过内置 Cordis worker 在任意工作区运行，实时模型推理需配置有效模型凭据）与 Desktop Bridge (`--dsh-transport bridge`，传入 `--dsh-port-file` 与 `--dsh-token-file`，对接内置桥插件 v0.2.0 或兼容的 `dsh-a2a` 桌面桥；若旧版桌面桥固定工作区且配置为 `danger-full-access`，需配合 `--no-audit` 与匹配 `cwd`） |

同一 A 端已有本仓库的注册时，可以重新选择 B 端并运行安装。安装器只改写指向同一个适配器的注册并合并工作区规则块，遇到其他同名服务器或已定制的 Codex 注册会报冲突。Codex A 端配置的作用域是当前 `CODEX_HOME`。DSH 可使用安装输出中的 `--patch` 命令或 Settings 条目加载 MCP 客户端。

安装后，在 A 端重新加载 MCP 并调用 `a2a_card`。返回的 `default_driver` 是该配置选择的 B 端，实际能力以 `drivers.<name>.capabilities` 为准：`codex` 与 `dsh`（CLI）支持回合内 `turnSteer`，`codex`、`antigravity`（ACP）、`dsh`（CLI 与完整支持双向 RPC 的 Desktop 桥）均支持回合内阻塞提问、审批转发与同回合恢复；`claude` 兼容模式将反问放到回合结束后同会话续答。不支持扩展推理强度的后端在 `a2a_session(configure)` 中使用 `"none"`。原先的手工安装可以照常使用，未指定 `workerDrivers` 时默认使用 `codex`。

### 在 Windows 上与 Codex Desktop 共享连接

```powershell
npm run setup -- --a antigravity --b codex --workspace D:\Code\my-project --shared-ws
npm run setup -- --a antigravity --b codex --workspace D:\Code\my-project --shared-ws --apply
npm run setup -- --a antigravity --b codex --workspace D:\Code\my-project --no-shared-ws --apply
```

Windows 下，任意 A 端选用 Codex 作为 B 端时，可通过 `--shared-ws` 启用原生实时窗口。安装器仅保存 profile 回环地址，首次自动选空闲端口，也可用 `--ws-port PORT` 指定。应用配置时会检查旧任务归属，遇到正在运行的旧任务或端口冲突会停止迁移。只清理本 profile 的旧登录任务和匹配的用户级 WebSocket 变量。用 `--no-shared-ws --apply` 恢复 stdio。配置变更需重启对应 A2A daemon。

首次健康检查或派发会按需启动后台，建立任务会话前自动打开专用 Desktop。只有这个窗口的启动环境包含 `CODEX_APP_SERVER_WS_URL`。日常 Desktop 不受影响。专用窗口使用独立的 Electron 数据目录，仍共享本 profile 的 CODEX_HOME。请勿在专用窗口保留未提交草稿。

启动时按修改时间选择本机完整的 Desktop 运行时，将四个组件复制到独立目录。默认空闲 5 分钟后释放，可用 `codex.idleMs` 调整。发现运行目录变更或新更新日志时提前释放，活跃回合、等待审批和正在处理的调用会延后释放。先请求关闭专用窗口，6 秒后仍驻留时再次核对活动，再只结束本次创建的专用进程。后台退出后清理运行副本。此机制不替代 Microsoft Store 安装更新。手动指定的独立 CLI 路径由用户维护。

也可手动配置 `codex.wsUrl` 连接外部服务，已有外部服务的进程生命周期由其所有者管理。环境变量 `A2A_CODEX_WS_URL` 不再覆盖配置。

`a2a_session(inspect)` 的 `workspace_sessions` 按最近更新时间列出当前工作目录中该驱动的会话，附带 `active_task_state` 及最近任务的 `last_task_state`、`last_task_instruction`、`last_task_summary` 摘要，便于结合语义判断是否复用已有 `session_key`。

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
