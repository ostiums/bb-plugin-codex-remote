import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  cliCommand,
  defineCli,
  experimental_PluginRpcRefusal as RpcRefusal,
  type BbPluginApi,
  type PluginCliContext,
  type PluginRpcResult,
} from "@get-bb/plugin-sdk";
import { disableAutomaticRemoteControl, existingDedicatedLaunchFlag, existingLaunchFlag, hostContract, launchFlag, recoveryFlag, rpc, selection, sharedLaunchFlag, writerId } from "./contract.js";

const command = "codex-remote";
const description = "Manage native Codex Remote Control for a selected BB thread.";
const commands = {
  prepare: "Select a Codex thread for its next launch",
  status: "Read this process's Remote Control status",
  pair: "Enable access and print a one-time Codex pairing code",
  off: "Turn off access and release the selection",
};
type Action = keyof typeof commands | "enable";
type Binding = ReturnType<typeof selection.parse>;
type State = PluginRpcResult<typeof rpc.status>;
type Result = PluginRpcResult<typeof rpc.change>;

export default function activate(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const settings = bb.settings.define({
    useExistingCodexServer: {
      type: "boolean",
      label: "Use the existing local Codex daemon",
      description: "Attach compatible chats to the running Codex daemon. It supplies the account, process configuration and native skills; BB extra skill roots are not applied. Manage Remote Control in Codex. Restart existing BB chats to change their route.",
      default: false,
    },
    allCodexChats: {
      type: "boolean",
      label: "Shared Codex App Server on every machine",
      description: "Use a shared App Server on all execution machines before pairing. The phone menu enables it for the current machine.",
      default: false,
    },
  });
  const changing = new Set<string>();
  const recovering = new Map<string, { token: string; launches: number }>();
  const reads = new Map<string, Promise<State>>();
  const sharedHosts = new Set<string>();
  const existingHosts = new Set<string>();
  const sharedOperations = new Map<string, Promise<void>>();
  const bindingPrefix = "selected:";
  const bindingKey = (hostId: string) => bindingPrefix + hostId;
  const remotePrefix = "shared-remote:";
  const remoteKey = (hostId: string) => remotePrefix + hostId;
  const sharedKey = (hostId: string) => `shared-launch:${hostId}`;

  function recoveryArgs(threadId: string) {
    const attempt = recovering.get(threadId);
    if (!attempt) return [];
    attempt.launches++;
    return [recoveryFlag, attempt.token];
  }

  async function usesSharedServer(hostId: string) {
    const config = await settings.get();
    return !config.useExistingCodexServer && ((await bb.storage.kv.get(sharedKey(hostId))) === true || config.allCodexChats);
  }

  settings.onChange((next, previous) => {
    if (next.allCodexChats === previous.allCodexChats && next.useExistingCodexServer === previous.useExistingCodexServer) return;
    bb.rpc.experimental_invalidateAll();
    if (next.useExistingCodexServer) {
      if (!previous.useExistingCodexServer) void drainUnusedSharedHosts(true).catch(logDrainError);
      return;
    }
    if (previous.useExistingCodexServer) {
      for (const hostId of existingHosts) {
        void serializeShared(hostId, async () => {
          if (!(await settings.get()).useExistingCodexServer) await host.call("drainExisting", null, { hostId });
        }).catch(logDrainError);
      }
    }
    if (!next.allCodexChats) void drainUnusedSharedHosts(false).catch(logDrainError);
  });

  function logDrainError(error: unknown) {
    bb.log.warn(`Could not release the previous BB Codex connection: ${String(error)}`);
  }

  async function drainUnusedSharedHosts(switchToExisting: boolean) {
    const [savedHosts, selectedHosts] = await Promise.all([
      bb.storage.kv.list(remotePrefix),
      switchToExisting ? bb.storage.kv.list(bindingPrefix) : [],
    ]);
    const shared = new Set([...sharedHosts, ...savedHosts.map((key) => key.slice(remotePrefix.length))]);
    const selected = new Set(selectedHosts.map((key) => key.slice(bindingPrefix.length)));
    for (const hostId of new Set([...shared, ...selected])) {
      void serializeShared(hostId, async () => {
        if (switchToExisting && !(await settings.get()).useExistingCodexServer) return;
        if (await usesSharedServer(hostId)) return;
        if (shared.has(hostId)) await bb.storage.kv.set(remoteKey(hostId), false);
        const binding = selected.has(hostId) ? await getBinding(hostId) : null;
        await Promise.all([
          sharedHosts.has(hostId) && host.call("drainShared", null, { hostId, timeoutMs: 48_000 }),
          binding?.selected && turnOff(binding, hostId),
        ]);
      }).catch(logDrainError);
    }
  }

  function serializeShared<T>(hostId: string, operation: () => Promise<T>) {
    const result = (sharedOperations.get(hostId) ?? Promise.resolve()).then(operation);
    const settled = result.then(() => undefined, () => undefined);
    sharedOperations.set(hostId, settled);
    void settled.then(() => {
      if (sharedOperations.get(hostId) === settled) sharedOperations.delete(hostId);
    });
    return result;
  }

  async function usesCustomLauncher(projectId: string | null) {
    const variables = projectId
      ? await bb.sdk.projects.machineEnvironment({ projectId }).then((view) => [...view.variables, ...view.inheritedVariables])
      : (await bb.sdk.system.machineEnvironment()).variables;
    return variables.some(({ name }) => name === "BB_CODEX_BRIDGE_APP_SERVER_COMMAND" || name === "BB_CODEX_BRIDGE_APP_SERVER_ARGS");
  }

  async function getBinding(hostId: string) {
    const saved = await bb.storage.kv.get(bindingKey(hostId));
    return saved == null ? null : selection.parse(saved);
  }

  bb.providers.experimental_contributeEnv("codex", async ({ threadId, hostId, projectId }) => {
    if (!threadId) return [];
    if ((await settings.get()).useExistingCodexServer) {
      existingHosts.add(hostId);
      if (await usesCustomLauncher(projectId)) return [];
      return serializeShared(hostId, async () => {
        if (!(await settings.get()).useExistingCodexServer) return [];
        const endpoint = await host.call("existingEndpoint", null, { hostId, timeoutMs: 3500 }).catch(() => null);
        if (!(await settings.get()).useExistingCodexServer) return [];
        if (!endpoint) return [{ name: disableAutomaticRemoteControl, value: "1", reason: "Keep Remote Control on the existing Codex daemon" }];
        const { launcher, gateway } = endpoint;
        return launchWith(gateway
          ? [launcher, existingLaunchFlag, gateway.path, gateway.fingerprint, ...recoveryArgs(threadId)]
          : [launcher, existingDedicatedLaunchFlag]);
      });
    }
    if (await usesSharedServer(hostId)) {
      sharedHosts.add(hostId);
      if (await usesCustomLauncher(projectId)) return [];
      return serializeShared(hostId, async () => {
        if (!(await usesSharedServer(hostId))) return [];
        const remote = (await bb.storage.kv.get(remoteKey(hostId))) === true;
        const endpoint = await host.call("sharedEndpoint", { remote }, { hostId, timeoutMs: 3500 });
        if (!(await usesSharedServer(hostId))) return [];
        return launchWith([endpoint.launcher, sharedLaunchFlag, endpoint.path, endpoint.fingerprint, ...recoveryArgs(threadId)]);
      });
    }
    const binding = await getBinding(hostId);
    if (!binding?.selected || binding.threadId !== threadId) return [];

    const launcher = await host.call("launcher", null, { hostId, timeoutMs: 3500 });
    return launchWith([launcher, launchFlag, binding.token]);
  });

  async function target(threadId: string, signal?: AbortSignal) {
    const thread = await bb.sdk.threads.get({ threadId, signal });
    if (thread.providerId !== "codex" || !thread.environmentId) {
      throw new RpcRefusal({ code: "invalid", message: "Open a chat using BB's built-in Codex provider." });
    }
    const { hostId } = await bb.sdk.environments.get({ environmentId: thread.environmentId, signal });
    return { thread, hostId };
  }

  async function callHost(action: "status" | "pair" | "off", binding: Binding, hostId: string, signal?: AbortSignal) {
    const result = await host.call("control", { token: binding.token, action }, { hostId, signal, timeoutMs: 48_000 });
    if (result.kind === "error") throw new RpcRefusal({ code: "conflict", message: result.message });
    return result;
  }

  function readStatus(binding: Binding, hostId: string): Promise<State> {
    const pending = reads.get(binding.token);
    if (pending) return pending;
    const read = callHost("status", binding, hostId)
      .then((result): State => {
        if (result.kind === "offline") return { kind: "waiting" };
        if (result.kind === "status") return { kind: "live", value: result.value };
        throw new Error("Codex returned an unexpected Remote Control status.");
      })
      .finally(() => reads.delete(binding.token));
    reads.set(binding.token, read);
    return read;
  }

  async function status(threadId: string, signal?: AbortSignal): Promise<State> {
    const { hostId, thread } = await target(threadId, signal);
    if ((await settings.get()).useExistingCodexServer) return existingStatus(hostId, threadId, thread.projectId, signal);
    if (changing.has(hostId)) return { kind: "busy" };
    if (await usesSharedServer(hostId)) return sharedStatus({ hostId, threadId, projectId: thread.projectId, configured: true, signal });
    const binding = await getBinding(hostId);
    if (!binding?.selected) return { kind: "off" };
    if (binding.threadId !== threadId) return { kind: "other", threadId: binding.threadId };
    return readStatus(binding, hostId);
  }

  async function popupStatus(threadId: string, signal?: AbortSignal): Promise<State> {
    const { hostId, thread } = await target(threadId, signal);
    if ((await settings.get()).useExistingCodexServer) return existingStatus(hostId, threadId, thread.projectId, signal);
    if (changing.has(hostId)) return { kind: "busy" };
    return sharedStatus({ hostId, threadId, projectId: thread.projectId, configured: await usesSharedServer(hostId), signal });
  }

  async function existingStatus(hostId: string, threadId: string, projectId: string | null, signal?: AbortSignal): Promise<State> {
    const result = await host.call("existingStatus", { threadId }, { hostId, signal }).catch(() => ({ kind: "offline" } as const));
    const currentRoute = result.kind === "status" ? result.route ?? "pending" : "pending";
    const route = currentRoute === "pending" && await usesCustomLauncher(projectId) ? "dedicated" : currentRoute;
    return { kind: "existing", status: result.kind === "status" ? result.value.status : "unavailable", route };
  }

  async function sharedStatus({ hostId, threadId, projectId, configured, signal }: {
    hostId: string; threadId: string; projectId: string | null; configured: boolean; signal?: AbortSignal;
  }): Promise<State> {
    const state: State = configured ? await readSharedStatus(hostId, threadId, signal)
      : { kind: "off", shared: true, route: "pending" };
    if (state.kind === "off" || (state.kind === "live" && state.value.status === "disabled")) {
      const previous = await getBinding(hostId);
      if (previous?.selected) {
        const legacy = await readStatus(previous, hostId);
        if (legacy.kind === "live" && (legacy.value.status === "connected" || legacy.value.status === "connecting")) {
          return { kind: "live", value: legacy.value, shared: true, route: "pending", singleActive: true };
        }
      }
    }
    return configured && state.route === "pending" && await usesCustomLauncher(projectId)
      ? { ...state, route: "dedicated" } : state;
  }

  async function readSharedStatus(hostId: string, threadId: string, signal?: AbortSignal): Promise<State> {
    const result = await host.call("sharedControl", { action: "status", threadId }, { hostId, signal });
    if (result.kind === "offline") return { kind: "off", shared: true, route: "pending" };
    if (result.kind === "status") return { kind: "live", value: result.value, shared: true, route: result.route };
    throw new RpcRefusal({ code: "conflict", message: "Codex could not read the shared Remote Control status." });
  }

  async function changeShared(action: Exclude<Action, "status">, hostId: string, threadId: string, signal?: AbortSignal): Promise<Result> {
    if (action === "prepare") return readSharedStatus(hostId, threadId, signal);
    if (action !== "off" && !(await usesSharedServer(hostId))) return { kind: "off" };
    const previous = await getBinding(hostId);
    if (previous?.selected) await turnOff(previous, hostId, signal);
    const off = action === "off";
    sharedHosts.add(hostId);
    if (off) await bb.storage.kv.set(remoteKey(hostId), false);
    const result = await host.call("sharedControl", { action: off ? "off" : "pair" }, { hostId, signal, timeoutMs: 48_000 });
    if (off && (result.kind === "offline" || (result.kind === "status" && result.value.status === "disabled"))) {
      return { kind: "off", shared: true };
    }
    if (!off && result.kind === "pair" && await usesSharedServer(hostId)) {
      await bb.storage.kv.set(remoteKey(hostId), true);
      return result;
    }
    if (!(await usesSharedServer(hostId))) await host.call("drainShared", null, { hostId });
    throw new RpcRefusal({ code: "conflict", message: "Codex did not complete the shared Remote Control command." });
  }

  async function turnOff(binding: Binding, hostId: string, signal?: AbortSignal) {
    const result = await callHost("off", binding, hostId, signal);
    if (result.kind !== "offline" && (result.kind !== "status" || result.value.status !== "disabled")) {
      throw new Error("Codex did not confirm that Remote Control stopped.");
    }
    await bb.storage.kv.set(bindingKey(hostId), { ...binding, selected: false });
  }

  async function change(action: Exclude<Action, "status">, threadId: string, signal?: AbortSignal, popup = false): Promise<Result> {
    const { thread, hostId } = await target(threadId, signal);
    if (action !== "off" && action !== "prepare" && thread.archivedAt !== null) {
      throw new RpcRefusal({ code: "conflict", message: "Reopen the chat in BB first." });
    }
    if (changing.has(hostId)) return { kind: "busy" };
    changing.add(hostId);
    try {
      return await serializeShared(hostId, async () => {
        if ((await settings.get()).useExistingCodexServer) {
          throw new RpcRefusal({ code: "conflict", message: "The existing Codex daemon manages Remote Control. Pair or turn off access in Codex. To use BB controls, disable Use the existing local Codex daemon in BB Settings." });
        }
        if (popup || await usesSharedServer(hostId)) {
          if (popup && action === "enable") {
            const alreadyEnabled = (await bb.storage.kv.get(sharedKey(hostId))) === true;
            const previous = await getBinding(hostId);
            if (previous?.selected) await turnOff(previous, hostId, signal);
            await bb.storage.kv.set(sharedKey(hostId), true);
            try {
              return await changeShared(action, hostId, threadId, signal);
            } catch (error) {
              if (!alreadyEnabled) {
                await bb.storage.kv.set(sharedKey(hostId), false);
                if (!(await usesSharedServer(hostId))) {
                  await host.call("drainShared", null, { hostId }).catch(() => undefined);
                }
              }
              throw error;
            }
          }
          return changeShared(action, hostId, threadId, signal);
        }
        let binding = await getBinding(hostId);
        if (binding) await reads.get(binding.token)?.catch(() => undefined);
        if (binding?.selected && binding.threadId !== threadId) {
          return { kind: "other", threadId: binding.threadId };
        }

        if (action === "prepare") {
          if (!binding?.selected) {
            await host.call("launcher", null, { hostId, signal });
            binding = {
              threadId,
              token: binding?.threadId === threadId ? binding.token : randomUUID(),
              selected: true,
            };
            await bb.storage.kv.set(bindingKey(hostId), binding);
          }
          return readStatus(binding, hostId);
        }

        if (!binding?.selected) return { kind: "off" };
        if (action === "off") {
          await turnOff(binding, hostId, signal);
          return { kind: "off" };
        }

        const result = await callHost("pair", binding, hostId, signal);
        if (result.kind === "offline") return { kind: "waiting" };
        if (result.kind === "pair") {
          if ((await settings.get()).useExistingCodexServer) {
            throw new RpcRefusal({ code: "conflict", message: "Pairing stopped because BB switched to the existing Codex daemon." });
          }
          return result;
        }
        throw new Error("Codex did not return a pairing code.");
      });
    } finally {
      changing.delete(hostId);
      bb.rpc.experimental_invalidateAll();
    }
  }

  async function writerConflict(threadId: string, signal?: AbortSignal) {
    const { thread, hostId } = await target(threadId, signal);
    const failed = thread.failedTurn;
    if (thread.status !== "error" || thread.archivedAt !== null || !failed || failed.inputAccepted || failed.retryQueued) return null;
    const [rejection] = await bb.sdk.threads.events.list({
      threadId, types: ["client/turn/rejected"], order: "desc", limit: 1, signal,
    });
    if (rejection?.type !== "client/turn/rejected" || rejection.data.requestId !== failed.turnRequestId ||
      rejection.data.reason !== "command_failed") return null;
    const source = z.uuid().safeParse(writerId(rejection.data.message));
    if (!source.success || await usesCustomLauncher(thread.projectId)) return null;
    if (!(await settings.get()).useExistingCodexServer && !(await usesSharedServer(hostId))) return null;
    return { hostId, sourceId: source.data, turnRequestId: failed.turnRequestId };
  }

  async function recover(threadId: string, expected: string | undefined, signal?: AbortSignal) {
    const conflict = await writerConflict(threadId, signal);
    if (!conflict || (expected && conflict.turnRequestId !== expected) || recovering.has(threadId)) {
      throw new RpcRefusal({ code: "conflict", message: "This message is no longer waiting for writer recovery." });
    }
    signal?.throwIfAborted();
    const attempt = { token: randomUUID(), launches: 0 };
    recovering.set(threadId, attempt);
    let delivery;
    try {
      ({ delivery } = await bb.sdk.threads.retry({ threadId, turnRequestId: conflict.turnRequestId }));
    } finally {
      recovering.delete(threadId);
    }
    if (delivery === "sent" && attempt.launches === 1) {
      await host.call("approveRecovery", { threadId, token: attempt.token, sourceId: conflict.sourceId },
        { hostId: conflict.hostId, timeoutMs: 3000 }).catch(() => {
        bb.log.warn("Could not authorize a Codex copy. BB will retry the original session only.");
      });
    }
    return delivery;
  }

  bb.rpc.register(rpc, {
    writerConflict: async ({ threadId }, { experimental_signal }) => {
      const conflict = await writerConflict(threadId, experimental_signal);
      return conflict && { turnRequestId: conflict.turnRequestId };
    },
    recover: ({ threadId, turnRequestId }, { experimental_signal }) => recover(threadId, turnRequestId, experimental_signal),
    status: ({ threadId }, { experimental_signal }) => popupStatus(threadId, experimental_signal),
    change: ({ action, threadId }, { experimental_signal }) => change(action, threadId, experimental_signal, true),
  });

  function commandFor(action: keyof typeof commands) {
    return cliCommand({
      summary: commands[action],
      positionals: [{ name: "threadId", description: "BB thread to control" }],
      run: ({ positionals }, context) => run(action, positionals.threadId ?? context.threadId, context),
    });
  }

  bb.cli.register(defineCli({
    name: command,
    summary: description,
    commands: {
      prepare: commandFor("prepare"),
      status: commandFor("status"),
      pair: commandFor("pair"),
      off: commandFor("off"),
      recover: cliCommand({
        summary: "Retry the rejected message, copying Codex history if the session is still locked",
        positionals: [{ name: "threadId", description: "BB thread to recover" }],
        async run({ positionals }, { signal }) {
          if (!positionals.threadId) return { exitCode: 2, stderr: "Pass the BB thread ID." };
          try {
            const delivery = await recover(positionals.threadId, undefined, signal);
            return { exitCode: 0, stdout: delivery === "sent" ? "Retry dispatched." : "BB queued a normal retry. No copy was requested for later sends." };
          } catch (error) {
            return { exitCode: 1, stderr: error instanceof Error ? error.message : "Could not retry the message." };
          }
        },
      }),
    },
  }));

  async function run(action: keyof typeof commands, threadId: string | null | undefined, { signal }: PluginCliContext) {
    if (!threadId) return { exitCode: 2, stderr: "Pass the BB thread ID." };
    try {
      const result = action === "status" ? await status(threadId, signal) : await change(action, threadId, signal);
      switch (result.kind) {
        case "existing":
          return { exitCode: 0, stdout: `Existing Codex daemon Remote Control is ${result.status}. The BB chat route is ${result.route ?? "pending"}. Manage Remote Control in Codex.` };
        case "busy":
          throw new Error("Another Remote Control command is active on this machine.");
        case "other":
          if (action === "status" || action === "off") return { exitCode: 0, stdout: "Remote Control is not configured for this thread." };
          throw new Error(`Run bb codex-remote off ${result.threadId} before selecting another thread on this machine.`);
        case "off":
          if (action === "pair") throw new Error("Select the thread first with bb codex-remote prepare <thread-id>.");
          return { exitCode: 0, stdout: action === "off" ? "Remote Control is off." : "Remote Control is not configured for this thread." };
        case "waiting": {
          const message = action === "prepare"
            ? "Selected. When the thread is idle, run bb thread stop and then send its next message. Use pair once Codex is running."
            : "Selected. Waiting for the thread to launch its configured Codex process.";
          return action === "pair" ? { exitCode: 1, stderr: message } : { exitCode: 0, stdout: message };
        }
        case "live":
          return {
            exitCode: 0,
            stdout: action === "prepare"
              ? "Selected. Codex is running. Use pair for a code."
              : `Codex Remote Control is ${result.value.status}.`,
          };
        case "pair":
          return { exitCode: 0, stdout: `Codex pairing code: ${result.value.manualPairingCode}\nExpires: ${new Date(result.value.expiresAt * 1000).toISOString()}` };
      }
    } catch (error) {
      return { exitCode: 1, stderr: error instanceof Error ? error.message : "Remote Control failed." };
    }
  }
}

function launchWith(args: string[]) {
  return [
    { name: "BB_CODEX_BRIDGE_APP_SERVER_COMMAND", value: "node", reason: "Use the Codex Remote Control launcher" },
    { name: "BB_CODEX_BRIDGE_APP_SERVER_ARGS", value: JSON.stringify(args), reason: "Route Codex to its configured App Server" },
  ];
}
