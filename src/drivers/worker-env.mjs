/**
 * Build a child-only environment. Codex desktop routing and overrides belong
 * to the dedicated Codex launcher and must not propagate through other agents.
 */
export function isolatedWorkerEnv(name, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:CODEX_APP_SERVER_WS_URL|CODEX_APP_SERVER_FORCE_CLI|A2A_CODEX_WS_URL)$/i.test(key)) delete env[key];
  }
  return { ...env, ...extra, A2A_WORKER_ROLE: name };
}
