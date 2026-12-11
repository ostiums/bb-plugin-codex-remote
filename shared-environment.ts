import { createHash } from "node:crypto";
import { delimiter, dirname, isAbsolute } from "node:path";
import { z } from "zod";

const perThread = new Set([
  "BB_THREAD_ID", "BB_THREAD_STORAGE", "BB_THREAD_TOKEN", "BB_PROJECT_ID", "BB_ENVIRONMENT_ID",
  "BB_CLI", "BB_SERVER_URL", "BB_HOST_DAEMON_PORT", "BB_DATA_DIR",
  "BB_CODEX_BRIDGE_APP_SERVER_COMMAND", "BB_CODEX_BRIDGE_APP_SERVER_ARGS",
  "PWD", "OLDPWD", "SHLVL", "_", "NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE",
  "ELECTRON_RUN_AS_NODE",
]);

export function sharedEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([name]) => !perThread.has(name)));
}

export function environmentFingerprint(source: NodeJS.ProcessEnv, withoutBbPrefix = false): string {
  const env = sharedEnvironment(source);
  if (withoutBbPrefix && env.PATH && source.BB_CLI && isAbsolute(source.BB_CLI)) {
    const parts = env.PATH.split(delimiter);
    if (parts[0] === dirname(source.BB_CLI)) env.PATH = parts.slice(1).join(delimiter);
  }
  return createHash("sha256")
    .update(JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b))))
    .digest("hex");
}

const construction = z.looseObject({
  method: z.enum(["thread/start", "thread/resume", "thread/fork"]),
  params: z.looseObject({ config: z.record(z.string(), z.unknown()).nullish() }),
});

export function withSharedShellContext(line: string, env: NodeJS.ProcessEnv): string {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return line; }
  const message = construction.safeParse(value);
  if (!message.success) return line;
  const config = { ...message.data.params.config };
  for (const name of ["PATH", "BB_DATA_DIR"] as const) {
    const setting = `shell_environment_policy.set.${name}`;
    if (env[name] !== undefined && config[setting] === undefined) config[setting] = env[name];
  }
  return JSON.stringify({ ...message.data, params: { ...message.data.params, config } });
}
