import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const gitEnv = { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_PREFIX"]) {
  delete gitEnv[key];
}

const gitOptions = {
  windowsHide: true,
  timeout: 10_000,
  maxBuffer: 4 * 1024 * 1024,
  env: gitEnv,
};

export function findWorktreeRoot(cwd) {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      ...gitOptions,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).replace(/\r?\n$/, "");
  } catch (error) {
    if (/not a git repository/i.test(String(error.stderr ?? ""))) return null;
    throw error;
  }
}

function execGit(cwd, args) {
  return new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], gitOptions, (error, stdout, stderr) => {
      if (error) resolve({ ok: false, stdout: "", stderr: String(stderr || error.message).trim() });
      else resolve({ ok: true, stdout: String(stdout) });
    });
  });
}

async function fingerprintWorkingFile(root, file) {
  const absolute = path.resolve(root, file);
  const relative = path.relative(root, absolute);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("Git status reported a path outside the worktree");
  }
  let info;
  try {
    info = await fs.promises.lstat(absolute);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "missing";
    throw error;
  }
  if (info.isSymbolicLink()) {
    return "link:" + createHash("sha256").update(await fs.promises.readlink(absolute, { encoding: "buffer" })).digest("hex");
  }
  if (info.isDirectory()) {
    // Git represents submodule checkouts as directories. Their HEAD is observable,
    // but the parent repository does not enumerate individual dirty submodule paths.
    const head = await execGit(absolute, ["rev-parse", "--verify", "HEAD"]);
    return head.ok ? "directory:" + head.stdout.trim() : "directory";
  }
  if (!info.isFile()) return "special:" + info.mode;
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(absolute)) hash.update(chunk);
  return "file:" + info.mode + ":" + hash.digest("hex");
}

function parseStatus(stdout) {
  const records = stdout.split("\0");
  const changes = [];
  for (let i = 0; i < records.length - 1; i++) {
    const record = records[i];
    const x = record[0];
    const y = record[1];
    const file = record.slice(3);
    // Porcelain v1 -z reports a rename as destination, then source.
    const source = x === "R" || x === "C" || y === "R" || y === "C" ? records[++i] : null;
    const display = source ? source + " -> " + file : file;
    if (x === "?" && y === "?") changes.push({ kind: "untracked", entry: display, file });
    else {
      if (x !== " " && x !== "?") changes.push({ kind: "staged", entry: x + " " + display, file });
      if (y !== " " && y !== "?") changes.push({ kind: "unstaged", entry: y + " " + display, file });
    }
  }
  return changes;
}

async function readIndexFingerprints(root, files) {
  const index = new Map();
  for (let i = 0; i < files.length; i += 16) {
    const result = await execGit(root, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...files.slice(i, i + 16)]);
    if (!result.ok) throw new Error(result.stderr);
    for (const record of result.stdout.split("\0")) {
      if (!record) continue;
      const tab = record.indexOf("\t");
      const file = record.slice(tab + 1);
      const stages = index.get(file) ?? [];
      stages.push(record.slice(0, tab));
      index.set(file, stages);
    }
  }
  return index;
}

export async function captureWorkspaceStatus(cwd) {
  if (!cwd || !fs.existsSync(cwd)) {
    return { is_git: false, available: false, error: "cwd_missing" };
  }

  const top = await execGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) {
    if (/not a git repository/i.test(top.stderr)) return { is_git: false, available: true, cwd };
    return { is_git: false, available: false, cwd, error: top.stderr };
  }
  const root = top.stdout.replace(/\r?\n$/, "");
  const [head, status, diffStat] = await Promise.all([
    execGit(root, ["rev-parse", "--short", "HEAD"]),
    execGit(root, ["status", "--porcelain=v1", "-z", "-uall"]),
    execGit(root, ["diff", "--stat"]),
  ]);

  if (!status.ok) return { is_git: true, available: false, cwd, error: status.stderr };
  const changes = parseStatus(status.stdout);
  const snapshot = {
    is_git: true,
    available: true,
    cwd,
    head: head.ok ? head.stdout.trim() : null,
    staged: changes.filter(({ kind }) => kind === "staged").map(({ entry }) => entry),
    unstaged: changes.filter(({ kind }) => kind === "unstaged").map(({ entry }) => entry),
    untracked: changes.filter(({ kind }) => kind === "untracked").map(({ entry }) => entry),
    diff_stat: diffStat.ok ? diffStat.stdout.trim() : "",
  };

  try {
    const stagedFiles = [...new Set(changes.filter(({ kind }) => kind === "staged").map(({ file }) => file))];
    const index = await readIndexFingerprints(root, stagedFiles);
    const worktree = new Map();
    snapshot.fingerprints = [];
    for (const { kind, entry, file } of changes) {
      if (kind !== "staged" && !worktree.has(file)) {
        worktree.set(file, await fingerprintWorkingFile(root, file));
      }
      const fingerprint = kind === "staged" ? (index.get(file) ?? []).join("\n") : worktree.get(file);
      snapshot.fingerprints.push({ kind, entry, fingerprint });
    }
  } catch (error) {
    delete snapshot.fingerprints;
    snapshot.available = false;
    snapshot.error = error.message;
  }
  return snapshot;
}

export function diffWorkspaceSnapshots(pre, post) {
  if (pre?.available === false || post?.available === false) {
    return {
      is_git: Boolean(pre?.is_git || post?.is_git),
      available: false,
      summary: "workspace snapshot unavailable",
      ...(pre?.error ? { pre_error: pre.error } : {}),
      ...(post?.error ? { post_error: post.error } : {}),
    };
  }
  if (!pre?.is_git || !post?.is_git) {
    return { is_git: false, summary: "non-git workspace" };
  }

  const kinds = ["staged", "unstaged", "untracked"];
  const keyOf = ({ kind, entry }) => kind + "\0" + entry;
  const before = new Map((pre.fingerprints ?? []).map((change) => [keyOf(change), change.fingerprint]));
  const after = new Map((post.fingerprints ?? []).map((change) => [keyOf(change), change.fingerprint]));
  const newlyChanged = [];
  const removed = [];
  for (const kind of kinds) {
    const previous = new Set(pre[kind] || []);
    const current = new Set(post[kind] || []);
    for (const entry of previous) {
      if (!current.has(entry)) removed.push(entry);
    }
    for (const entry of current) {
      const key = keyOf({ kind, entry });
      if (!previous.has(entry) || (before.has(key) && after.has(key) && before.get(key) !== after.get(key))) {
        newlyChanged.push(entry);
      }
    }
  }

  return {
    is_git: true,
    head_before: pre.head,
    head_after: post.head,
    staged: post.staged,
    unstaged: post.unstaged,
    untracked: post.untracked,
    newly_changed_entries: newlyChanged,
    removed_status_entries: removed,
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
