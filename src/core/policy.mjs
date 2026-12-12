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

/** Fill missing fields from the worker, using the effort of the selected catalog entry only. */
export function resolveWorkerDefaults({ model, effort }, state) {
  const models = Array.isArray(state?.models) ? state.models : [];
  const selected = model || state?.b_config?.model || state?.model || models.find((item) => item.isDefault)?.id;
  return {
    model: selected || undefined,
    effort: effort || state?.b_config?.effort || models.find((item) => item.id === selected)?.defaultReasoningEffort ||
      state?.effort || undefined,
  };
}

// Driver defaults apply before auditing so an invalid configured default is rejected too.
export function validateDriverPolicy(config, driverName, requested = {}) {
  const driverCfg = config[driverName] ?? {};
  const model = String(requested.model ?? "").trim();
  const effort = String(requested.effort ?? "").trim();
  const sandbox = String(requested.sandbox ?? driverCfg.sandbox ?? "workspace-write").trim();
  const approvalPolicy = String(requested.approval_policy ?? requested.approvalPolicy ?? driverCfg.approvalPolicy ?? "on-request").trim();
  const policy = { model, effort, sandbox, approvalPolicy };
  if (config.auditEffectiveConfig === false) return policy;

  const { allowedModels, allowedEfforts } = driverCfg;
  if (model && allowedModels && !allowedModels.includes(model)) {
    throw new A2AError("policy_denied", `model "${model}" is not in allowedModels (${allowedModels.join(", ")})`);
  }
  if (effort && allowedEfforts && !allowedEfforts.includes(effort)) {
    throw new A2AError("policy_denied", `effort "${effort}" is not in allowedEfforts (${allowedEfforts.join(", ")})`);
  }
  if (!ALLOWED_SANDBOXES.has(sandbox)) {
    throw new A2AError("policy_denied", `sandbox "${sandbox}" is not permitted (allowed: ${[...ALLOWED_SANDBOXES].join(", ")})`);
  }

  if (!ALLOWED_APPROVALS.has(approvalPolicy)) {
    throw new A2AError("policy_denied", `approval_policy "${approvalPolicy}" is not permitted`);
  }

  return policy;
}
