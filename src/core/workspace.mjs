import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function execGit(cwd, args) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      { windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) resolve({ ok: false, stdout: "", stderr: String(stderr || err.message).trim() });
        else resolve({ ok: true, stdout: String(stdout) });
      },
    );
  });
}

export async function captureWorkspaceStatus(cwd) {
  if (!cwd || !fs.existsSync(cwd)) {
    return { is_git: false, available: false, error: "cwd_missing" };
  }
  const inside = await execGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return { is_git: false, available: true, cwd };
  }

  const [head, status, diffStat] = await Promise.all([
    execGit(cwd, ["rev-parse", "--short", "HEAD"]),
    execGit(cwd, ["status", "--porcelain=v1", "-uall"]),
    execGit(cwd, ["diff", "--stat"]),
  ]);

  const staged = [];
  const unstaged = [];
  const untracked = [];
  for (const rawLine of (status.stdout || "").split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const x = rawLine[0];
    const y = rawLine[1];
    const file = rawLine.slice(3);
    if (x === "?" && y === "?") untracked.push(file);
    else {
      if (x !== " " && x !== "?") staged.push(`${x} ${file}`);
      if (y !== " " && y !== "?") unstaged.push(`${y} ${file}`);
    }
  }

  return {
    is_git: true,
    available: true,
    cwd,
    head: head.ok ? head.stdout.trim() : null,
    staged,
    unstaged,
    untracked,
    diff_stat: diffStat.ok ? diffStat.stdout.trim() : "",
  };
}

export function diffWorkspaceSnapshots(pre, post) {
  if (!pre?.is_git || !post?.is_git) {
    return { is_git: false, summary: "non-git workspace" };
  }
  const preSet = new Set([...(pre.staged || []), ...(pre.unstaged || []), ...(pre.untracked || [])]);
  const postAll = [...(post.staged || []), ...(post.unstaged || []), ...(post.untracked || [])];
  const newlyChanged = postAll.filter((entry) => !preSet.has(entry));
  return {
    is_git: true,
    head_before: pre.head,
    head_after: post.head,
    staged: post.staged,
    unstaged: post.unstaged,
    untracked: post.untracked,
    newly_changed_entries: newlyChanged,
    diff_stat: post.diff_stat,
  };
}

export function ensureWritableCacheEnv(cwd, extraEnv = {}) {
  const cacheRoot = path.join(cwd, ".a2a-cache");
  try {
    fs.mkdirSync(cacheRoot, { recursive: true });
  } catch {
    /* best effort */
  }
  return {
    ...extraEnv,
    npm_config_cache: extraEnv.npm_config_cache || path.join(cacheRoot, "npm"),
    PIP_CACHE_DIR: extraEnv.PIP_CACHE_DIR || path.join(cacheRoot, "pip"),
    PYTEST_CACHE_DIR: extraEnv.PYTEST_CACHE_DIR || path.join(cacheRoot, "pytest"),
  };
}
