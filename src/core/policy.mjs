import fs from "node:fs";
import path from "node:path";
import { A2AError } from "./constants.mjs";
import { normalizePathKey } from "../config.mjs";

import { findWorktreeRoot } from "./workspace.mjs";

const ALLOWED_SANDBOXES = new Set(["read-only", "workspace-write"]);
const ALLOWED_APPROVALS = new Set(["on-request", "untrusted", "never"]);

export function validateWorkspaceCwd(rawCwd) {
  const s = String(rawCwd ?? "").trim();
  if (!s) throw new A2AError("invalid_cwd", "cwd is required");
  if (!path.isAbsolute(s)) throw new A2AError("invalid_cwd", `cwd must be an absolute path: ${s}`);
  let st;
  try {
    st = fs.statSync(s);
  } catch {
    throw new A2AError("invalid_cwd", `cwd does not exist: ${s}`);
  }
  if (!st.isDirectory()) throw new A2AError("invalid_cwd", `cwd is not a directory: ${s}`);
  const resolved = path.resolve(s);
  const cwdKey = normalizePathKey(resolved);
  try {
    const worktreeRoot = findWorktreeRoot(resolved);
    return { cwd: resolved, cwdKey, workspaceKey: worktreeRoot ? normalizePathKey(worktreeRoot) : cwdKey };
  } catch {
    throw new A2AError("workspace_unavailable", "could not determine the Git worktree for " + resolved);
  }
}

export function validateDriverPolicy(config, driverName, requested = {}) {
  if (driverName !== "codex" || config.auditEffectiveConfig === false) {
    return {
      model: String(requested.model ?? "").trim(),
      effort: String(requested.effort ?? "").trim(),
      sandbox: String(requested.sandbox ?? (driverName === "codex" ? config.codex.sandbox : "workspace-write")).trim(),
      approvalPolicy: String(requested.approval_policy ?? requested.approvalPolicy ?? (driverName === "codex" ? config.codex.approvalPolicy : "on-request")).trim(),
    };
  }

  const codexCfg = config.codex;
  const model = requested.model !== undefined && requested.model !== null ? String(requested.model).trim() : "";
  const effort = requested.effort !== undefined && requested.effort !== null ? String(requested.effort).trim() : "";
  if (model && !codexCfg.allowedModels.includes(model)) {
    throw new A2AError("policy_denied", `model "${model}" is not in allowedModels (${codexCfg.allowedModels.join(", ")})`);
  }
  if (effort && !codexCfg.allowedEfforts.includes(effort)) {
    throw new A2AError("policy_denied", `effort "${effort}" is not in allowedEfforts (${codexCfg.allowedEfforts.join(", ")})`);
  }

  const sandbox = requested.sandbox !== undefined && requested.sandbox !== null ? String(requested.sandbox).trim() : codexCfg.sandbox;
  if (!ALLOWED_SANDBOXES.has(sandbox)) {
    throw new A2AError("policy_denied", `sandbox "${sandbox}" is not permitted (allowed: ${[...ALLOWED_SANDBOXES].join(", ")})`);
  }

  const approvalPolicy =
    requested.approval_policy !== undefined && requested.approval_policy !== null
      ? String(requested.approval_policy).trim()
      : requested.approvalPolicy !== undefined && requested.approvalPolicy !== null
        ? String(requested.approvalPolicy).trim()
        : codexCfg.approvalPolicy;
  if (!ALLOWED_APPROVALS.has(approvalPolicy)) {
    throw new A2AError("policy_denied", `approval_policy "${approvalPolicy}" is not permitted`);
  }

  return { model, effort, sandbox, approvalPolicy };
}
