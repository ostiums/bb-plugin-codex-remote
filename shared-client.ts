import { spawn } from "node:child_process";
import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { disableAutomaticRemoteControl } from "./contract.js";
import { environmentFingerprint, withSharedShellContext } from "./shared-environment.js";
import { dedicatedNotice } from "./shared-protocol.js";

export async function connectShared(
  path: string, fingerprint: string, args: string[], { existing, recoveryToken }: { existing: boolean; recoveryToken?: string },
) {
  const compatible = !args.length && !process.env.CODEX_POOL_AUTH_TOKEN && (
    environmentFingerprint(process.env) === fingerprint ||
    environmentFingerprint(process.env, true) === fingerprint
  );
  const socket = createConnection(path);
  const close = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  try {
    socket.setTimeout(3000, () => socket.destroy(new Error("Shared App Server did not accept the connection.")));
    await once(socket, "connect");
    socket.write(JSON.stringify({
      compatible, threadId: process.env.BB_THREAD_ID, recoveryToken: compatible ? recoveryToken : undefined,
    }) + "\n");
    const [ready] = await Promise.race([
      once(socket, "data"),
      close.then(() => { throw new Error("Shared App Server closed during startup."); }),
    ]);
    if (ready.toString() !== "ready\n") throw new Error("Shared App Server is unavailable.");
  } catch {
    socket.destroy();
    return runDedicated(args, undefined, existing);
  }

  socket.setTimeout(0);
  socket.on("error", () => socket.destroy());
  const terminate = () => socket.destroy();
  process.once("SIGINT", terminate);
  process.once("SIGTERM", terminate);
  const input = createInterface({ input: process.stdin });
  const output = createInterface({ input: socket });
  let initialize: { line: string; id: string | number } | undefined;
  let requestedDedicated = false;
  const pending = new Map<number | string, string>();
  const buffered: string[] = [];
  input.on("line", (line) => {
    if (requestedDedicated) {
      buffered.push(line);
      return;
    }
    const message = JSON.parse(line);
    if (typeof message.method === "string" && (typeof message.id === "number" || typeof message.id === "string")) {
      if (message.method === "initialize") initialize = { line, id: message.id };
      else pending.set(message.id, line);
    }
    if (!socket.write(`${withSharedShellContext(line, process.env)}\n`)) input.pause();
  });
  input.once("close", () => socket.end());
  socket.on("drain", () => input.resume());
  output.on("line", (line) => {
    if (line === dedicatedNotice) {
      requestedDedicated = true;
      buffered.push(...pending.values());
      pending.clear();
      socket.destroy();
    } else if (!requestedDedicated) {
      if (pending.size) {
        const message = JSON.parse(line);
        if (message.method === undefined) pending.delete(message.id);
      }
      process.stdout.write(`${line}\n`);
    }
  });
  try {
    await close;
    if (requestedDedicated && initialize) {
      input.close();
      await runDedicated(args, { initialize, buffered }, existing);
    }
  } finally {
    output.close();
    input.close();
    process.stdin.pause();
    process.off("SIGINT", terminate);
    process.off("SIGTERM", terminate);
  }
}

export async function runDedicated(
  args: string[],
  replay?: { initialize: { line: string; id: string | number }; buffered: string[] },
  existing = false,
) {
  const child = spawn("codex", ["app-server", ...args], {
    env: existing ? { ...process.env, [disableAutomaticRemoteControl]: "1" } : process.env,
    stdio: replay ? ["pipe", "pipe", "inherit"] : "inherit",
  });
  const terminate = () => child.kill("SIGTERM");
  process.once("SIGINT", terminate);
  process.once("SIGTERM", terminate);
  if (replay && child.stdin && child.stdout) {
    const stdin = child.stdin;
    stdin.on("error", terminate);
    const messages = createInterface({ input: child.stdout });
    let initialized = false;
    messages.on("line", (line) => {
      if (!initialized && JSON.parse(line).id === replay.initialize.id) {
        initialized = true;
        stdin.write(replay.buffered.join("\n") + "\n");
        process.stdin.pipe(stdin);
        return;
      }
      process.stdout.write(`${line}\n`);
    });
    stdin.write(replay.initialize.line + "\n");
  }
  try {
    const [code] = await once(child, "close");
    process.exitCode = code ?? 1;
  } finally {
    if (child.stdin) process.stdin.unpipe(child.stdin);
    process.stdin.pause();
    process.off("SIGINT", terminate);
    process.off("SIGTERM", terminate);
  }
}
