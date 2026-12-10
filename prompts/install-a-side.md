# 供其他 Agent 使用的 A2A A 端接入 Prompt

你将把你所在的 Agent 宿主配置成 A 端。用户会指定 B 端和目标工程目录。A 端负责澄清需求、保存范围和验收条件、派单、接收反馈和验收。B 端在任务指定的工作区执行。同一任务期间保持一个写入方。

1. 找到 A2A Core 仓库和 Node.js 24+，确认用户指定的绝对工程路径和 B 端名称。当前 B 端名称为 `codex`、`antigravity`、`claude`、`dsh`。检查相应宿主的可执行程序与登录状态。DSH 支持 CLI 模式（`--dsh-transport cli`，支持任意 `cwd`）与 Desktop Bridge 模式（`--dsh-transport bridge`，需 `--dsh-port-file` 与 `--dsh-token-file`；若接入旧版固定工作区桌面桥且其权限为 `danger-full-access`，需 `--no-audit` 与一致的 `cwd`）。凭据始终由原宿主管理。
2. 若你的宿主对应上述四种 A 端，先向用户确认安装模式：**审查版（`--audit`，默认，严格校对沙箱/审批/权限与会话配置）**或**非审查版（`--no-audit`，跳过会话权限、沙箱、Hooks 与模型白名单校对，适合会同时手动接管同一 B 端会话的场景）**。随后在 A2A Core 仓库中运行 `npm run setup -- --a <A> --b <B> --workspace <绝对路径> [--worker-bin <B路径>] [--leader-bin <A路径>] [--dsh-transport auto|bridge|cli] [--dsh-port-file <路径> --dsh-token-file <路径>] [--audit|--no-audit] --check`。检查输出的宿主配置路径、工作区、模式和 profile。用户授权安装时，以相同参数增加 `--apply`。如果结果给出手工接入配置（如 DSH Desktop Settings 条目或 `--patch` 命令），按该宿主的官方 MCP 方式完成加载并检查是否生效。
   - Windows 上若用户希望在 Codex Desktop 实时查看 B 端 Codex 回合，预览时加入 `--shared-ws`，需要固定端口时再加入 `--ws-port PORT`。核对 `sharedWs` 中的用户环境变量和登录计划任务。经用户授权应用后，完全重启 Codex Desktop、该 profile 的 A2A daemon 和 A 端 MCP，检查 `a2a_card` 的 `drivers.codex.transport` 为 `ws`。停用时对同一 profile 使用 `--no-shared-ws` 预览，再经授权加 `--apply`，重启后检查传输为 `stdio`。
3. 对其他宿主，使用该宿主文档提供的 stdio MCP 注册方式。MCP command 是 Node 的绝对路径，唯一的程序参数是本仓库 `src/adapter-mcp.mjs` 的绝对路径。在 MCP 进程环境中设置 `A2A_CONFIG_FILE` 指向你创建的私有 profile。Profile 包含 `workerDrivers: ["<B>"]`、`defaultDriver: "<B>"` 和专用的绝对 `dataDir`。合并已有配置，保留其他服务器。配置示例见仓库根目录的 `a2a.config.example.json`。如果宿主无法连接 stdio MCP，先确认可用的原生接口，再实现适配器。
4. 重新加载 MCP。调用 `a2a_card` 验证返回的 `default_driver`、已通过健康检查的 `drivers` 和实际 `capabilities`（如 `turnSteer`、`midTurnClarification`、`midTurnApproval`）。若后端暴露可选模型，先调用 `a2a_session(inspect)` 检查 `b_state` 与 `workspace_sessions`，确认后调用 `a2a_session(configure)`（后端不支持推理强度时传入 `effort: "none"`），并在 `a2a_task_send` 中使用绝对 `cwd` 和唯一 `idempotency_key`。
5. 用 `a2a_task_wait` 等待状态变化。出现待答事项时，通过 `a2a_task_reply` 回复该任务的准确 `ask_id`。范围、权限和认证问题交由用户决策。只有能力明确支持时，才用 `a2a_task_steer` 追加当前回合信息，并提供 `expected_turn_id`。取消后等待真实终态。
6. 报告安装实际写入的配置、选定的 A/B 组合、检测结果和仍需用户处理的前置条件。验收代码改动时核对工作区差异与实际测试退出码。
