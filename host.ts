import { mkdir, lstat, realpath } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { experimental_defineHostEntry, type ExperimentalHostRpcContext } from "@get-bb/plugin-sdk/host";
import { z } from "zod";
import { existingDedicatedLaunchFlag, existingLaunchFlag, hostContract, launchFlag, recoveryFlag, reply, sharedLaunchFlag } from "./contract.js";
import { launch } from "./launcher.js";
import { connectShared, runDedicated } from "./shared-client.js";
import { readExistingStatus, runSharedDaemon, sharedDaemonFlag, startSharedServer, type GatewaySource } from "./shared-host.js";

const approvals = new Map<string, z.infer<typeof hostContract.approveRecovery.input>>();
const pairings = new Map<string, Socket>();
type Gateway = ReturnType<typeof startSharedServer>;
const gateways = new Map<GatewaySource, Gateway>();
let restoring: Gateway | undefined;

function socketDirectory() {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Codex Remote Control needs a Unix host.");
  return { uid, path: `/tmp/bb-codex-remote-${uid}` };
}

async function ensurePrivateDirectory(path: string, uid: number) {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error("The local Remote Control socket directory is not private.");
  }
  return path;
}

async function privateSocketDirectory() {
  const { uid, path } = socketDirectory();
  return ensurePrivateDirectory(path, uid);
}

async function sharedSocketDirectory() {
  const { uid } = socketDirectory();
  const temporary = await realpath("/tmp");
  return ensurePrivateDirectory(`${temporary}/codex-daemon-${uid}`, uid);
}

async function socketPath(token: string) {
  return `${await privateSocketDirectory()}/${token}.sock`;
}

async function claimRecovery(token: string, threadId: string) {
  for (let i = 0; i < 20 && !approvals.has(token); i++) await delay(50);
  const approval = approvals.get(token);
  if (!approval || approval.threadId !== threadId) return;
  approvals.delete(token);
  return approval.sourceId;
}

async function ensureGateway(source: GatewaySource, context: ExperimentalHostRpcContext) {
  let gateway = gateways.get(source);
  if (!gateway) {
    const lease = context.experimental_retainWorker();
    const release = () => {
      if (gateways.get(source) === starting) gateways.delete(source);
      if (restoring === starting) restoring = undefined;
      void lease.dispose().catch(() => undefined);
    };
    const starting = sharedSocketDirectory()
      .then((directory) => {
        context.lifecycle.signal.throwIfAborted();
        return startSharedServer(directory, release, source, claimRecovery);
      })
      .catch((error: unknown) => {
        release();
        throw error;
      });
    gateways.set(source, starting);
    gateway = starting;
  }
  const server = await gateway;
  if (server.resume()) return server;
  await server.exited;
  return ensureGateway(source, context);
}

export default experimental_defineHostEntry({
  contract: hostContract,
  async dispose() {
    for (const socket of pairings.values()) socket.destroy();
    await Promise.all([...gateways.values()].map(async (gateway) => {
      const server = await gateway.catch(() => undefined);
      server?.close();
      await server?.exited.catch(() => undefined);
    }));
  },
  handlers: {
    async approveRecovery(approval) {
      approvals.set(approval.token, approval);
      setTimeout(() => approvals.delete(approval.token), 30_000).unref();
      return null;
    },
    async existingEndpoint(_, context) {
      const launcher = fileURLToPath(import.meta.url);
      try {
        const { path, fingerprint } = await ensureGateway("existing", context);
        return { launcher, gateway: { path, fingerprint } };
      } catch {
        return { launcher, gateway: null };
      }
    },
    async existingStatus({ threadId }, context) {
      try {
        const value = await readExistingStatus(context.signal);
        const server = await gateways.get("existing")?.catch(() => undefined);
        return { kind: "status" as const, value, route: server?.route(threadId) ?? "pending" };
      } catch {
        return { kind: "offline" as const };
      }
    },
    async drainExisting() {
      const server = await gateways.get("existing")?.catch(() => undefined);
      server?.drain();
      return null;
    },
    async sharedEndpoint({ remote }, context) {
      const server = await ensureGateway("owned", context);
      const shared = gateways.get("owned");
      if (remote && restoring !== shared) {
        restoring = shared;
        const signal = AbortSignal.any([context.lifecycle.signal, AbortSignal.timeout(35_000)]);
        void server.control("enable", signal).catch(() => {
          // A fresh pairing command can retry recovery and return the native error.
        });
      }
      return { path: server.path, fingerprint: server.fingerprint, launcher: fileURLToPath(import.meta.url) };
    },
    async sharedControl({ action, threadId }, context): Promise<z.infer<typeof reply>> {
      const shared = gateways.get("owned");
      if (!shared && action !== "pair") return { kind: "offline" };
      const server = action === "pair" ? await ensureGateway("owned", context) : await shared;
      if (!server) return { kind: "offline" };
      if (action !== "status") restoring = gateways.get("owned");
      const result = await server.control(action, context.signal);
      return result.kind === "status" && threadId ? { ...result, route: server.route(threadId) } : result;
    },
    async drainShared(_, context) {
      const server = await gateways.get("owned");
      if (!server) return null;
      try {
        await server.control("off", context.signal);
        server.drain();
      } catch (error) {
        server.close();
        throw error;
      }
      return null;
    },
    async launcher() {
      socketDirectory();
      return fileURLToPath(import.meta.url);
    },
    async control({ token, action }, context) {
      const { signal } = context;
      const path = await socketPath(token);
      return new Promise<z.infer<typeof reply>>((resolve, reject) => {
        signal.throwIfAborted();
        const socket = createConnection(path);
        let response = "";
        let received = false;
        const abort = () => socket.destroy(new Error("Remote Control command cancelled."));
        signal.addEventListener("abort", abort, { once: true });
        socket.setEncoding("utf8");
        socket.setTimeout(45_000, () => socket.destroy(new Error("Remote Control command timed out.")));
        socket.once("connect", () => socket.write(`${action}\n`));
        function read(chunk: string) {
          response += chunk;
          if (response.length > 2000) {
            socket.destroy(new Error("Remote Control response is too large."));
            return;
          }
          if (!response.endsWith("\n")) return;
          socket.off("data", read);
          signal.removeEventListener("abort", abort);
          try {
            const result = reply.parse(JSON.parse(response));
            if (result.kind === "pair") {
              const lease = context.experimental_retainWorker();
              const earlier = pairings.get(token);
              pairings.set(token, socket);
              earlier?.destroy();
              socket.setTimeout(0);
              socket.once("close", () => {
                if (pairings.get(token) === socket) pairings.delete(token);
                void lease.dispose().catch(() => undefined);
              });
            } else {
              socket.end();
            }
            received = true;
            resolve(result);
          } catch {
            socket.destroy(new Error("The live Codex process returned an invalid Remote Control result."));
          }
        }
        socket.on("data", read);
        socket.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ECONNREFUSED") {
            received = true;
            resolve({ kind: "offline" });
          } else {
            reject(error);
          }
        });
        socket.once("close", () => {
          signal.removeEventListener("abort", abort);
          if (!received) reject(new Error("The live Codex process closed without a Remote Control result."));
        });
      });
    },
  },
});

if (process.argv[2] === launchFlag) {
  try {
    const token = z.uuid().parse(process.argv[3]);
    await launch(await socketPath(token), process.argv.slice(4));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Codex launch failed."}\n`);
    process.exitCode = 1;
  }
}
const launchMode = process.argv[2];
if (launchMode === sharedLaunchFlag || launchMode === existingLaunchFlag || launchMode === existingDedicatedLaunchFlag) {
  try {
    if (launchMode === existingDedicatedLaunchFlag) await runDedicated(process.argv.slice(3), undefined, true);
    else {
      const args = process.argv.slice(5);
      const recoveryToken = args[0] === recoveryFlag ? z.uuid().parse(args.splice(0, 2)[1]) : undefined;
      await connectShared(z.string().parse(process.argv[3]), z.string().parse(process.argv[4]), args, {
        existing: launchMode === existingLaunchFlag, recoveryToken,
      });
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Codex launch failed."}\n`);
    process.exitCode = 1;
  }
}
if (process.argv[2] === sharedDaemonFlag) {
  try {
    await runSharedDaemon(z.string().parse(process.argv[3]));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Shared Codex launch failed."}\n`);
    process.exitCode = 1;
  }
}
