import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import WebSocket from "ws";
import { z } from "zod";
import { pairing, remoteStatus, type controlAction, type reply, type sharedRoute, writerId } from "./contract.js";
import { existingServerSocket } from "./existing-server.js";
import { environmentFingerprint, sharedEnvironment } from "./shared-environment.js";
import { createSharedSessionProtocol, dedicatedNotice } from "./shared-protocol.js";

const ephemeral = { ephemeral: true };
const relayConflict = "Remote app server already online";
const remoteLogFilter = "codex_app_server_transport::transport::remote_control::websocket=warn";
const init = z.object({ userAgent: z.string() });
type SharedAction = z.infer<typeof controlAction> | "enable";
type Route = z.infer<typeof sharedRoute>;
const clientHello = z.object({
  threadId: z.string().max(512).optional(), compatible: z.boolean(), recoveryToken: z.uuid().optional(),
});
const incoming = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown(),
});
const extraRoots = z.object({ extraRoots: z.array(z.string()) });
const writableRootsKey = "sandbox_workspace_write.writable_roots";
const resumeOptions = z.object({
  cwd: z.string().nullish(),
  approvalPolicy: z.unknown().optional(),
  permissions: z.string().nullish(),
  approvalsReviewer: z.string().nullish(),
  sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).nullish(),
  config: z.object({ [writableRootsKey]: z.array(z.string()).optional() }).nullish(),
});
const resumedScope = resumeOptions.omit({ sandbox: true, config: true, permissions: true }).extend({
  activePermissionProfile: z.object({ id: z.string() }).nullish(),
  sandbox: z.object({ type: z.string(), writableRoots: z.array(z.string()).optional() }).optional(),
});
const resumeReply = z.object({
  id: z.union([z.number(), z.string()]),
  method: z.undefined().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const resumeSource = z.object({
  ...resumeOptions.shape,
  threadId: z.string(),
  config: z.record(z.string(), z.unknown()).nullish(),
  baseInstructions: z.string().nullish(),
  developerInstructions: z.string().nullish(),
  dynamicTools: z.array(z.unknown()).nullish(),
  excludeTurns: z.boolean().optional(),
  model: z.string().nullish(),
  modelProvider: z.string().nullish(),
  serviceTier: z.string().nullish(),
  runtimeWorkspaceRoots: z.array(z.string()).nullish(),
  useSearchMcp: z.boolean().nullish(),
  path: z.unknown().optional(),
  history: z.unknown().optional(),
});
const writerConflict = z.object({ code: z.literal([-32600, -32000, -32603]), message: z.string() });
type ResumeOptions = z.infer<typeof resumeOptions>;
type PendingResume = { wanted: ResumeOptions; fork?: z.infer<typeof resumeSource> };
const sandboxTypes = {
  "read-only": "readOnly",
  "workspace-write": "workspaceWrite",
  "danger-full-access": "dangerFullAccess",
};
const response = z.union([
  z.object({ id: z.number(), result: z.unknown(), method: z.undefined().optional() }),
  z.object({ id: z.number(), error: z.object({ message: z.string() }), method: z.undefined().optional() }),
]);
export const sharedDaemonFlag = "--bb-codex-remote-daemon";
const exec = promisify(execFile);

function supportsSharedControl(version: string) {
  const parsed = /^(\d+)\.(\d+)\./.exec(version);
  return parsed !== null && (Number(parsed[1]) > 0 || Number(parsed[2]) >= 174);
}

function canonicalPath(path: string) {
  try { return realpathSync(path); } catch { return path; }
}

function canonicalRoots(roots: string[]) {
  return [...new Set(roots.map(canonicalPath))].sort();
}

function scopeMatches(wanted: ResumeOptions, result: unknown) {
  const parsed = resumedScope.safeParse(result);
  if (!parsed.success) return false;
  const actual = parsed.data;
  const writableRoots = wanted.config?.[writableRootsKey];
  return (!wanted.cwd || !!actual.cwd && canonicalPath(wanted.cwd) === canonicalPath(actual.cwd))
    && (wanted.approvalPolicy == null || isDeepStrictEqual(wanted.approvalPolicy, actual.approvalPolicy))
    && (!wanted.permissions || wanted.permissions === actual.activePermissionProfile?.id)
    && (!wanted.approvalsReviewer || wanted.approvalsReviewer === actual.approvalsReviewer)
    && (!wanted.sandbox || sandboxTypes[wanted.sandbox] === actual.sandbox?.type)
    && (!writableRoots || isDeepStrictEqual(canonicalRoots(writableRoots), canonicalRoots(actual.sandbox?.writableRoots ?? [])));
}

export async function runSharedDaemon(socket: string) {
  const child = spawn("codex", ["app-server", "--listen", `unix://${socket}`], {
    env: {
      ...process.env,
      CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: "1",
      RUST_LOG: `${process.env.RUST_LOG || "warn"},${remoteLogFilter}`,
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
    timer.unref();
    child.once("close", () => clearTimeout(timer));
  };
  process.stdin.resume();
  process.stdin.once("end", stop);
  process.once("SIGTERM", stop);
  try {
    const [code] = await once(child, "close");
    process.exitCode = code ?? 1;
  } finally {
    process.stdin.pause();
    process.stdin.off("end", stop);
    process.off("SIGTERM", stop);
  }
}

export type GatewaySource = "owned" | "existing";

async function connectNative(nativeSocket: string) {
  const socket = new WebSocket(`ws+unix://${nativeSocket}:/`, { handshakeTimeout: 2000, maxPayload: 64 * 1024 * 1024 });
  try {
    await once(socket, "open");
    return socket;
  } catch (error) {
    socket.terminate();
    throw error;
  }
}

export async function startSharedServer(
  directory: string, onClose: () => void, source: GatewaySource,
  claimRecovery: (token: string, threadId: string) => Promise<string | undefined>,
) {
  const token = randomUUID().replaceAll("-", "");
  const nativeSocket = join(directory, `n-${token}.sock`);
  const clientSocket = join(directory, `s-${token}.sock`);
  const env = sharedEnvironment(process.env);
  if (source === "owned") {
    const version = await exec("codex", ["--version"], { env, timeout: 2000 });
    if (!supportsSharedControl(version.stdout.trim().split(" ").at(-1) ?? "")) {
      throw new Error("Shared Remote Control needs Codex 0.174.0 or newer.");
    }
  }
  const child = source === "owned" ? spawn("node", [fileURLToPath(import.meta.url), sharedDaemonFlag, nativeSocket], {
    env,
    stdio: ["pipe", "ignore", "pipe"],
  }) : undefined;
  const clients = new Set<Socket>();
  const routes = new Map<string, Route>();
  let commonRoots: string | undefined;
  const server = createServer(accept);
  let live = true;
  let accepting = true;
  let closing = false;
  let relayAlreadyOnline = false;
  let diagnosticTail = "";
  let command = Promise.resolve();
  let gatewayClosed: () => void = () => {};
  const exited = child ? once(child, "close") : new Promise<void>((resolve) => { gatewayClosed = resolve; });
  void exited.catch(() => undefined);
  child?.stderr.setEncoding("utf8");
  child?.stderr.on("data", (chunk: string) => {
    const text = diagnosticTail + chunk;
    relayAlreadyOnline ||= text.includes(relayConflict);
    diagnosticTail = text.slice(1 - relayConflict.length);
  });
  child?.stdin.on("error", () => {});
  child?.once("error", () => close());
  child?.once("close", () => {
    live = false;
    close();
    onClose();
  });

  async function connect() {
    return connectNative(source === "owned" ? nativeSocket : await existingServerSocket());
  }

  function close() {
    if (closing) return;
    closing = true;
    accepting = false;
    server.close();
    for (const client of clients) client.destroy();
    if (!child) {
      gatewayClosed();
      onClose();
      return;
    }
    if (!live) return;
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    timer.unref();
    child.once("close", () => clearTimeout(timer));
  }

  function accept(client: Socket) {
    if (!accepting || closing) {
      client.end("unavailable\n");
      return;
    }
    client.on("error", () => client.destroy());
    client.setTimeout(3000, () => client.destroy());
    const lines = createInterface({ input: client });
    lines.once("line", (hello) => {
      try {
        const { threadId, compatible, recoveryToken } = clientHello.parse(JSON.parse(hello));
        if (!compatible || !accepting || closing) {
          if (threadId) recordRoute(threadId, "dedicated");
          client.end("unavailable\n");
        } else {
          attach(client, lines, threadId, recoveryToken);
        }
      } catch {
        client.destroy();
      }
    });
  }

  function recordRoute(threadId: string, route: Route) {
    if (routes.size >= 2048) {
      const oldest = routes.keys().next().value;
      if (oldest) routes.delete(oldest);
    }
    routes.set(threadId, route);
  }

  function attach(client: Socket, lines: ReturnType<typeof createInterface>, threadId?: string, recoveryToken?: string) {
    clients.add(client);
    client.once("close", () => {
      clients.delete(client);
      if (threadId && routes.get(threadId) === "shared") routes.delete(threadId);
      if (!accepting && !clients.size) close();
    });
    const claim = recoveryToken && threadId ? claimRecovery(recoveryToken, threadId) : undefined;
    void Promise.resolve(claim).then(async (sourceId) => {
      if (client.destroyed) return;
      const socket = await connect();
      if (client.destroyed) {
        socket.terminate();
        return;
      }
      const protocol = createSharedSessionProtocol();
      const resumes = new Map<number | string, PendingResume>();

      let claimedRoot = false;
      let configured = false;
      let outputBlocked = false;
      socket.on("error", () => client.destroy());
      socket.once("close", () => client.destroy());
      client.once("close", () => socket.terminate());
      function rejectScope(id: number | string | undefined) {
        if (!claimedRoot) {
          if (threadId) recordRoute(threadId, "dedicated");
          client.end(dedicatedNotice + "\n");
          return;
        }
        client.write(JSON.stringify({
          id, error: { code: -32602, message: "This chat has different skill roots. Restart it in BB to apply the new skill configuration." },
        }) + "\n");
      }
      lines.on("line", (line) => {
        if (client.writableEnded) return;
        let message: z.infer<typeof incoming> | undefined;
        try {
          const parsed = incoming.safeParse(JSON.parse(line));
          if (parsed.success) message = parsed.data;
        } catch {
          // Leave wire validation of other commands to Codex.
        }
        if (message?.method === "skills/extraRoots/set") {
          const roots = extraRoots.safeParse(message.params);
          if (!roots.success) return rejectScope(message.id);
          if (source === "existing") {
            if (message.id !== undefined) client.write(JSON.stringify({ id: message.id, result: {} }) + "\n");
            return;
          }
          const requested = JSON.stringify(roots.data.extraRoots);
          if (commonRoots !== undefined && commonRoots !== requested) return rejectScope(message.id);
          commonRoots = requested;
          configured = true;
        } else if (message?.method === "thread/start" || message?.method === "thread/resume" || message?.method === "thread/fork") {
          if (!configured && commonRoots !== undefined && commonRoots !== "[]") return rejectScope(message.id);
          commonRoots ??= "[]";
          claimedRoot = true;
          if (threadId) recordRoute(threadId, "shared");
          if (message.method === "thread/resume" && message.id !== undefined) {
            let fork: PendingResume["fork"];
            if (sourceId) {
              const candidate = resumeSource.safeParse(message.params);
              if (candidate.success && candidate.data.threadId === sourceId &&
                candidate.data.path == null && candidate.data.history == null) fork = candidate.data;
              sourceId = undefined;
            }
            const parsed = resumeOptions.safeParse(message.params);
            if (parsed.success) resumes.set(message.id, { wanted: parsed.data, fork });
          }
        }
        protocol.sent(line);
        socket.send(line, (error) => { if (error) client.destroy(); });
      });
      socket.on("message", (data) => {
        const wire = data.toString();
        const envelope = resumes.size ? resumeReply.safeParse(JSON.parse(wire)) : undefined;
        const pending = envelope?.success ? resumes.get(envelope.data.id) : undefined;
        if (envelope?.success && pending) {
          const { id, result, error } = envelope.data;
          const { wanted, fork } = pending;
          resumes.delete(id);
          if (fork && result === undefined) {
            const conflict = writerConflict.safeParse(error);
            if (conflict.success && writerId(conflict.data.message) === fork.threadId) {
              const { path, history, ...params } = fork;
              resumes.set(id, { wanted });
              socket.send(JSON.stringify({ id, method: "thread/fork", params: { ...params, deferGoalContinuation: true } }),
                (sendError) => { if (sendError) client.destroy(); });
              return;
            }
          }
          if (result !== undefined && !scopeMatches(wanted, result)) {
            if (threadId) recordRoute(threadId, source === "owned" ? "dedicated" : "pending");
            const stopRemote = source === "owned" ? control("off", AbortSignal.timeout(10_000)) : Promise.resolve();
            void stopRemote.then(() => {
              const error = {
                id,
                error: { code: -32602, message: source === "owned"
                  ? "Codex kept older working-directory or permission settings. Remote Control was turned off. Close the other Codex client and reopen this chat."
                  : "Codex kept older working-directory or permission settings. Close the other Codex client and reopen this chat. Remote Control is managed in Codex." },
              };
              for (const line of protocol.received(JSON.stringify(error))) client.write(`${line}\n`);
            }).catch(close);
            return;
          }
        }
        for (const line of protocol.received(wire)) {
          if (!client.write(`${line}\n`) && !outputBlocked) {
            outputBlocked = true;
            socket.pause();
            client.once("drain", () => {
              outputBlocked = false;
              socket.resume();
            });
          }
        }
      });
      client.setTimeout(0);
      client.write("ready\n");
    }).catch(() => client.end("unavailable\n"));
  }
  async function runControl(action: SharedAction, signal: AbortSignal): Promise<z.infer<typeof reply>> {
    if (source === "existing" && action !== "status") {
      throw new Error("Remote Control for the existing daemon is managed in Codex.");
    }
    return nativeControl(nativeSocket, signal, async (request) => {
      const status = async () => remoteStatus.parse(await request("remoteControl/status/read"));
      if (action === "off") {
        const value = remoteStatus.parse(await request("remoteControl/disable", ephemeral));
        if (value.status !== "disabled") throw new Error("Codex did not confirm that Remote Control stopped.");
        return { kind: "status", value };
      }
      let value = await status();
      if (action === "status") return { kind: "status", value };
      const wasEnabled = value.status === "connected";
      try {
        if (!wasEnabled && value.status !== "connecting") {
          relayAlreadyOnline = false;
          diagnosticTail = "";
          value = remoteStatus.parse(await request("remoteControl/enable", ephemeral));
        }
        const deadline = Date.now() + 12000;
        while (value.status === "connecting" && Date.now() < deadline) {
          await delay(350, undefined, { signal });
          value = await status();
        }
        if (value.status !== "connected") {
          if (relayAlreadyOnline) {
            throw new Error("Codex already has a Remote Control connection for this machine. Turn off Remote Control in the other Codex app or daemon, then try again in BB.");
          }
          throw new Error(`Codex Remote Control is ${value.status}. Check the Codex login and any existing Remote Control connection on this Mac.`);
        }
        if (action === "enable") return { kind: "status", value };
        return { kind: "pair", value: pairing.parse(await request("remoteControl/pairing/start", { manualCode: true })) };
      } catch (error) {
        if (!wasEnabled) {
          await nativeControl(nativeSocket, AbortSignal.timeout(9000), async (disable) => {
            await disable("remoteControl/disable", ephemeral);
          }).catch(close);
        }
        throw error;
      }
    });
  }

  function control(action: SharedAction, signal: AbortSignal) {
    const result = command.then(() => runControl(action, signal));
    command = result.then(() => undefined, () => undefined);
    return result;
  }

  try {
    if (source === "existing") {
      await nativeControl(await existingServerSocket(), AbortSignal.timeout(2500), async () => {});
    } else {
      const deadline = Date.now() + 2500;
      for (;;) {
        try {
          const ready = await connect();
          ready.on("error", () => {});
          ready.terminate();
          break;
        } catch (error) {
          if (closing || Date.now() >= deadline) {
            throw new Error("The shared Codex App Server could not start its private socket.", { cause: error });
          }
          await delay(50);
        }
      }
    }
    server.listen(clientSocket);
    await once(server, "listening");
  } catch (error) {
    close();
    throw error;
  }

  return {
    path: clientSocket,
    fingerprint: environmentFingerprint(process.env),
    route: (threadId: string) => routes.get(threadId) ?? "pending",
    control,
    close,
    resume() {
      if (closing) return false;
      accepting = true;
      return true;
    },
    drain() {
      accepting = false;
      if (!clients.size) close();
    },
    exited,
  };
}

type NativeRequest = (method: string, params?: object) => Promise<unknown>;

async function nativeControl<T>(nativeSocket: string, signal: AbortSignal, run: (request: NativeRequest) => Promise<T>) {
  signal.throwIfAborted();
  const socket = await connectNative(nativeSocket);
  let nextId = 0;
  async function request(method: string, params?: object) {
    signal.throwIfAborted();
    return new Promise<unknown>((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => finish(new Error(`Codex did not answer ${method}.`)), 8000);
      const abort = () => finish(new Error("Remote Control command cancelled."));
      const ended = () => finish(new Error("Shared Codex App Server disconnected."));
      function receive(data: WebSocket.RawData) {
        let raw: unknown;
        try { raw = JSON.parse(data.toString()); } catch { return; }
        const envelope = response.safeParse(raw);
        if (!envelope.success || envelope.data.id !== id) return;
        const value = envelope.data;
        if ("error" in value) finish(new Error(value.error.message.slice(0, 512)));
        else finish(null, value.result);
      }
      function finish(error: Error | null, result?: unknown) {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        socket.off("message", receive);
        socket.off("close", ended);
        if (error) reject(error);
        else resolve(result);
      }
      socket.on("message", receive);
      socket.once("close", ended);
      signal.addEventListener("abort", abort, { once: true });
      socket.send(JSON.stringify({ id, method, params }), (error) => {
        if (error) finish(error);
      });
    });
  }
  socket.on("error", () => socket.terminate());
  try {
    const result = init.parse(await request("initialize", {
      clientInfo: { name: "bb-codex-remote", version: "0.2.0" },
      capabilities: { experimentalApi: true },
    }));
    if (!supportsSharedControl(result.userAgent.split("/")[1] ?? "")) {
      throw new Error("Shared Remote Control needs Codex 0.174.0 or newer.");
    }
    return await run(request);
  } finally {
    socket.terminate();
  }
}

export async function readExistingStatus(signal: AbortSignal) {
  return nativeControl(await existingServerSocket(), signal, async (request) => remoteStatus.parse(await request("remoteControl/status/read")));
}
