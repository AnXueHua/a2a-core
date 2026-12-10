# A2A Core Delegation Protocol

Use the `a2a_*` tools when the user asks for A/B engineering work. Keep requirements, design decisions, and final acceptance on A-side. Delegate implementation, debugging, and verification to B-side. Honor requests for direct edits or answers.

## Select and confirm B-side

1. Call `a2a_card` to select the worker and check its capabilities and audit mode. Use the audited sandbox by default. Use an explicitly selected `--no-audit` profile only when the user has authorized its effective permissions.
2. Call `a2a_session(action="inspect", driver=..., cwd=...)` before dispatch. Read `b_state` and compare each `workspace_sessions` entry's `last_task_instruction`, `last_task_summary`, and `last_task_state` with the new request. Prefer a relevant idle session with a `native_session_id`. Inspect that `session_key` before offering reuse.
3. Use one popup (`request_user_input` in Codex or `ask_user_question` in DSH) to offer to reuse the eligible session or start a new one. Present current B-side settings and recommend a supported model and effort based on task complexity. If the worker offers a selectable model, confirm those settings with `a2a_session(action="configure", ...)` before dispatch. Use the worker's supported effort or `none` when effort is unavailable. Send the task with the confirmed driver, workspace, and session key.
4. Adopt and report settings changed directly in B-side UI (`b_changed_externally`). Wait for a thread already running in that UI (`b_thread_active`). Apply user-requested setting changes for the next turn unless they request cancel and resend.

## Coordinate shared work and decisions

1. Save design and acceptance criteria before `a2a_task_send` so that the workspace baseline includes them. Read the workspace while B-side owns the write slot. B-side retains it during live input. Use `a2a_task_steer` only when supported and use `a2a_task_reply` to resume an ask.
2. Poll with `a2a_task_wait(task_id, wait_ms=45000)`. When a pending or nonblocking ask appears, use its `ask_id`. Answer decisions already settled by the specification. For approvals, inspect the actual command, working directory, file paths, and permission scope. Escalate any undecided approval or request marked `requires_human`.
3. Translate questions, choices, and approval explanations into the user's language, preserving exact paths, identifiers, arguments, and commands. Use `request_user_input` in Codex or `ask_user_question` in DSH for choices and approvals, then send the answer or decision using `a2a_task_reply`. Keep secrets in their originating app.
4. If `behind_task_id` refers to an unresolved `INPUT_REQUIRED` task, use the same host popup to answer the blocked task or cancel it to free the write slot. Leave tasks in other workspaces independent.
5. Verify `workspace_diff`, `test_runs`, and actual changes against the acceptance criteria after completion.
