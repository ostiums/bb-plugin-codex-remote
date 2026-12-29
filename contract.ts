import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const selection = z.object({
  threadId: z.string().min(1),
  token: z.uuid(),
  selected: z.boolean().default(true),
});

export const controlAction = z.enum(["status", "pair", "off"]);
export const sharedRoute = z.enum(["shared", "dedicated", "pending"]);
export const remoteStatus = z.object({
  status: z.enum(["disabled", "connecting", "connected", "errored"]),
});
export const pairing = z.object({
  manualPairingCode: z.string().min(1).max(100),
  expiresAt: z.number().int().positive(),
});

const statusReply = z.object({ kind: z.literal("status"), value: remoteStatus, route: sharedRoute.optional() });
const offlineReply = z.object({ kind: z.literal("offline") });
export const reply = z.union([
  statusReply,
  z.object({ kind: z.literal("pair"), value: pairing }),
  offlineReply,
  z.object({ kind: z.literal("error"), message: z.string().max(512) }),
]);

export const launchFlag = "--bb-codex-remote-launch";
export const sharedLaunchFlag = "--bb-codex-remote-shared";
export const existingLaunchFlag = "--bb-codex-remote-existing";
export const disableAutomaticRemoteControl = "CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED";
export const existingDedicatedLaunchFlag = "--bb-codex-remote-existing-fallback";
const gatewayEndpoint = z.object({
  path: z.string(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});

const launcher = z.object({ launcher: z.string() });

export const recoveryFlag = "--fork-if-busy";
export function writerId(message: string) {
  return /^thread (\S+) already has (?:an active writer|a live local writer)$/.exec(message)?.[1];
}

export const hostContract = defineRpcContract({
  approveRecovery: {
    input: z.object({ threadId: z.string().min(1), sourceId: z.uuid(), token: z.uuid() }),
    output: z.null(),
  },
  launcher: { input: z.null(), output: z.string() },
  control: { input: z.object({ token: z.uuid(), action: controlAction }), output: reply },
  sharedEndpoint: { input: z.object({ remote: z.boolean() }), output: launcher.extend(gatewayEndpoint.shape) },
  sharedControl: { input: z.object({ action: controlAction, threadId: z.string().optional() }), output: reply },
  drainShared: { input: z.null(), output: z.null() },
  existingEndpoint: { input: z.null(), output: launcher.extend({ gateway: gatewayEndpoint.nullable() }) },
  existingStatus: { input: z.object({ threadId: z.string() }), output: z.union([statusReply, offlineReply]) },
  drainExisting: { input: z.null(), output: z.null() },
});

const threadInput = z.object({ threadId: z.string().min(1) });
const threadState = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("off") }),
  z.object({ kind: z.literal("waiting") }),
  z.object({ kind: z.literal("busy") }),
  z.object({ kind: z.literal("other"), threadId: z.string() }),
  z.object({ kind: z.literal("live"), value: remoteStatus }),
  z.object({ kind: z.literal("existing"), status: remoteStatus.shape.status.or(z.literal("unavailable")) }),
]).and(z.object({ shared: z.boolean().optional(), route: sharedRoute.optional(), singleActive: z.boolean().optional() }));

export const rpc = defineRpcContract({
  writerConflict: {
    input: threadInput.extend({ revision: z.number() }),
    output: z.object({ turnRequestId: z.string() }).nullable(),
    experimental_retryable: true,
  },
  recover: {
    input: threadInput.extend({ turnRequestId: z.string().min(1) }),
    output: z.enum(["sent", "queued"]),
  },
  status: { input: threadInput, output: threadState },
  change: {
    input: threadInput.extend({ action: z.enum(["enable", "off"]) }),
    output: z.union([threadState, z.object({ kind: z.literal("pair"), value: pairing })]),
  },
});
