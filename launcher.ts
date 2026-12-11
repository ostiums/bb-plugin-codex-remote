import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { controlAction, pairing, remoteStatus, type reply } from "./contract.js";

const prefix = "bb-remote:";
const rpcTimeoutMs = 8000;
const enrollmentTimeoutMs = 12_000;
const ephemeral = { ephemeral: true };
const controlReplyId = z.object({ id: z.string().startsWith(prefix) });
const rpcReply = z.union([
  controlReplyId.extend({ result: z.unknown() }),
  controlReplyId.extend({ error: z.object({ message: z.string() }) }),
]);
const loaded = z.object({ data: z.array(z.string()) });
const initialize = z.object({ result: z.object({ userAgent: z.string() }) });

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function listen(server: Server, path: string) {
  function bind() {
    server.listen(path);
    return once(server, "listening");
  }

  try {
    await bind();
    return;
  } catch (error) {
    if (!hasCode(error, "EADDRINUSE")) throw error;
    const file = await lstat(path);
    if (!file.isSocket() || file.uid !== process.getuid?.()) throw error;

    const probe = createConnection(path);
    try {
      await once(probe, "connect");
      throw error;
    } catch (failure) {
      if (!hasCode(failure, "ECONNREFUSED")) throw failure;
    } finally {
      probe.destroy();
    }

    const current = await lstat(path);
    if (current.ino !== file.ino || current.dev !== file.dev) throw error;
    await unlink(path);
    await bind();
  }
}

export async function launch(path: string, args: string[]) {
  const clients = new Set<Socket>();
  const owners = new Set<Socket>();
  const server = createServer(handleClient);
  try {
    await listen(server, path);
  } catch (error) {
    server.close();
    throw error;
  }

  const child = spawn("codex", ["app-server", ...args], { stdio: ["pipe", "pipe", "inherit"] });
  const commands = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map<string, (response?: z.infer<typeof rpcReply>) => void>();
  let closing = false;
  let busy = false;
  let compatible = false;
  let relayLeased = false;
  let stdoutBlocked = false;

  function stop() {
    if (closing) return;
    closing = true;
    server.close();
    for (const client of clients) client.destroy();
    for (const settle of pending.values()) settle();
    commands.close();
    process.stdin.pause();
    child.stdin.end();

    const deadline = setTimeout(() => child.kill("SIGKILL"), 3000);
    deadline.unref();
    child.once("close", () => clearTimeout(deadline));
  }

  function send(line: string) {
    if (!closing) child.stdin.write(`${line}\n`);
  }

  function request(method: string, params?: object) {
    return new Promise<unknown>((resolve, reject) => {
      if (closing) return reject(new Error("Codex has stopped."));
      const id = prefix + randomUUID();
      const timer = setTimeout(() => finish(), rpcTimeoutMs);
      function finish(response?: z.infer<typeof rpcReply>) {
        clearTimeout(timer);
        pending.delete(id);
        if (!response) reject(new Error(`Codex did not answer ${method}.`));
        else if ("error" in response) reject(new Error(response.error.message.slice(0, 512)));
        else resolve(response.result);
      }
      pending.set(id, finish);
      send(JSON.stringify({ id, method, params }));
    });
  }

  const status = async () => remoteStatus.parse(await request("remoteControl/status/read"));

  async function disable() {
    const value = remoteStatus.parse(await request("remoteControl/disable", ephemeral));
    if (value.status !== "disabled") throw new Error("Codex did not confirm that Remote Control stopped.");
    relayLeased = false;
    for (const owner of owners) owner.destroy();
    return value;
  }

  function releaseRelay() {
    if (closing || busy || !relayLeased || owners.size) return;
    busy = true;
    void disable().catch(terminate).finally(() => { busy = false; });
  }

  async function run(action: z.infer<typeof controlAction>, signal: AbortSignal): Promise<z.infer<typeof reply>> {
    if (!compatible && action === "off" && !relayLeased) {
      return { kind: "status", value: { status: "disabled" } };
    }
    if (!compatible) throw new Error("Wait for Codex to initialize. This plugin requires Codex 0.174.0 or newer.");
    if (action === "status") return { kind: "status", value: await status() };
    if (action === "off") {
      return { kind: "status", value: await disable() };
    }
    if (process.env.CODEX_POOL_AUTH_TOKEN) {
      throw new Error("Use a Codex thread signed in directly to ChatGPT to enable Remote Control.");
    }

    const active = loaded.parse(await request("thread/loaded/list", {}));
    if (!active.data.length) throw new Error("Wait for the BB Codex thread to load before pairing.");

    let value = await status();
    const wasDisabled = value.status === "disabled" || value.status === "errored";
    try {
      signal.throwIfAborted();
      if (wasDisabled) value = remoteStatus.parse(await request("remoteControl/enable", ephemeral));
      relayLeased = true;
      const deadline = Date.now() + enrollmentTimeoutMs;
      while (value.status === "connecting" && Date.now() < deadline) {
        await delay(350, undefined, { signal });
        value = await status();
      }
      signal.throwIfAborted();
      if (value.status !== "connected") {
        throw new Error(`Codex Remote Control is ${value.status}. Check the Codex ChatGPT login and whether the same host is already registered.`);
      }
      const code = pairing.parse(await request("remoteControl/pairing/start", { manualCode: true }));
      signal.throwIfAborted();
      return { kind: "pair", value: code };
    } catch (error) {
      if (wasDisabled && !closing) await disable().catch(terminate);
      throw error;
    }
  }

  function handleClient(socket: Socket) {
    clients.add(socket);
    const cancellation = new AbortController();
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clients.delete(socket);
      cancellation.abort();
      if (owners.delete(socket)) releaseRelay();
    });
    socket.setEncoding("utf8");
    socket.setTimeout(44_000, () => socket.destroy());
    let input = "";
    function read(chunk: string) {
      input += chunk;
      if (input.length > 32) return socket.destroy();
      if (!input.endsWith("\n")) return;

      socket.off("data", read);
      const action = controlAction.safeParse(input.trim());
      const finish = (result: z.infer<typeof reply>) => {
        const line = JSON.stringify(result) + "\n";
        if (result.kind === "pair" && !socket.destroyed) {
          owners.add(socket);
          socket.setTimeout(0);
          socket.write(line);
        } else {
          socket.end(line);
        }
      };
      if (!action.success || busy) {
        finish({ kind: "error", message: busy ? "Another command is in progress." : "Unknown command." });
        return;
      }
      busy = true;
      void run(action.data, cancellation.signal)
        .then(finish)
        .catch((error: unknown) => finish({
          kind: "error",
          message: error instanceof Error ? error.message.slice(0, 512) : "Codex Remote Control failed.",
        }))
        .finally(() => {
          busy = false;
          releaseRelay();
        });
    }
    socket.on("data", read);
  }

  commands.on("line", send);
  commands.once("close", stop);
  child.stdin.on("error", stop);
  output.on("line", (line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = null;
    }
    const controlId = controlReplyId.safeParse(parsed);
    if (controlId.success) {
      const response = rpcReply.safeParse(parsed);
      pending.get(controlId.data.id)?.(response.success ? response.data : undefined);
      return;
    }
    const initialized = initialize.safeParse(parsed);
    if (initialized.success) {
      const version = /^[^/]+\/(\d+)\.(\d+)\./.exec(initialized.data.result.userAgent);
      compatible = version !== null && (Number(version[1]) > 0 || Number(version[2]) >= 174);
    }
    if (!process.stdout.write(`${line}\n`) && !stdoutBlocked) {
      stdoutBlocked = true;
      output.pause();
      process.stdout.once("drain", () => {
        stdoutBlocked = false;
        output.resume();
      });
    }
  });
  const terminate = () => {
    stop();
    child.kill("SIGTERM");
  };
  process.once("SIGINT", terminate);
  process.once("SIGTERM", terminate);
  try {
    const [exitCode] = await once(child, "close");
    process.exitCode = exitCode ?? 1;
  } finally {
    stop();
    output.close();
    process.off("SIGINT", terminate);
    process.off("SIGTERM", terminate);
  }
}
