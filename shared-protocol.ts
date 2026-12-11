import { z } from "zod";

export const dedicatedNotice = '{"bbCodexRemote":"dedicated"}';

const requestId = z.union([z.string(), z.number()]);
const frame = z.looseObject({
  id: requestId.optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const thread = z.looseObject({ id: z.string().min(1) });
const constructionResult = z.object({ thread });
const parent = z.object({ parentThreadId: z.string() });
const legacyParent = z.object({
  source: z.object({
    subAgent: z.object({ thread_spawn: z.object({ parent_thread_id: z.string() }) }),
  }),
});
const delegation = z.object({
  item: z.union([
    z.object({ type: z.literal("collabAgentToolCall"), tool: z.literal("spawnAgent"), receiverThreadIds: z.array(z.string()) }),
    z.object({ type: z.literal("subAgentActivity"), agentThreadId: z.string() }),
  ]),
});
type Frame = z.infer<typeof frame>;
type ObjectFields = Record<string, unknown>;
type Buffered = {
  line: string;
  method: string;
  direct?: string;
  nested?: ObjectFields;
  nestedId?: string;
  item?: ObjectFields;
};

function isFields(value: unknown): value is ObjectFields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fields(value: unknown): ObjectFields | undefined {
  return isFields(value) ? value : undefined;
}

function parse(line: string): Frame | undefined {
  try {
    const parsed = frame.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Isolate a BB stdio client from broadcasts on a shared native app-server. */
export function createSharedSessionProtocol() {
  const constructing = new Set<z.infer<typeof requestId>>();
  const owned = new Set<string>();
  let root: string | undefined;
  let buffered: Buffered[] = [];

  function learn(event: Buffered) {
    const { method, direct, nested, nestedId, item } = event;
    if (direct !== undefined && nestedId !== undefined && direct !== nestedId) return;
    if (method === "thread/started" && nestedId !== undefined) {
      const withParent = parent.safeParse(nested);
      const legacy = withParent.success ? undefined : legacyParent.safeParse(nested);
      const parentId = withParent.success ? withParent.data.parentThreadId
        : legacy?.success ? legacy.data.source.subAgent.thread_spawn.parent_thread_id : undefined;
      if (parentId && owned.has(parentId)) owned.add(nestedId);
    }
    if (direct !== undefined && owned.has(direct)
      && (item?.type === "subAgentActivity" || item?.type === "collabAgentToolCall")) {
      const call = delegation.safeParse({ item });
      if (call.success) {
        const item = call.data.item;
        const children = item.type === "subAgentActivity" ? [item.agentThreadId] : item.receiverThreadIds;
        for (const child of children) owned.add(child);
      }
    }
  }

  function allowed(event: Buffered) {
    // The BB bridge treats every thread/started as a new root identity.
    const { direct, nestedId } = event;
    if (event.method === "thread/started") {
      return (direct === undefined || direct === root) && (nestedId === undefined || nestedId === root);
    }
    return (direct === undefined || owned.has(direct)) && (nestedId === undefined || owned.has(nestedId));
  }

  function flush() {
    let previousSize: number;
    do {
      previousSize = owned.size;
      for (const event of buffered) learn(event);
    } while (owned.size !== previousSize);
    const lines = buffered.filter(allowed).map(({ line }) => line);
    buffered = [];
    return lines;
  }

  return {
    sent(line: string): void {
      const message = parse(line);
      if (message?.id !== undefined && (
        message.method === "thread/start" || message.method === "thread/resume" || message.method === "thread/fork"
      )) constructing.add(message.id);
    },
    received(line: string): string[] {
      const message = parse(line);
      if (!message) return [line];
      if (!message.method) {
        if (message.id !== undefined && constructing.delete(message.id)) {
          const result = constructionResult.safeParse(message.result);
          if (result.success) {
            if (root !== result.data.thread.id) owned.clear();
            root = result.data.thread.id;
            owned.add(root);
            return [...flush(), line];
          }
          if (!constructing.size) buffered = [];
        }
        return [line];
      }
      const params = fields(message.params);
      const direct = typeof params?.threadId === "string" ? params.threadId : undefined;
      const nested = fields(params?.thread);
      const nestedId = typeof nested?.id === "string" && nested.id ? nested.id : undefined;
      if (direct === undefined && nestedId === undefined) return [line];
      const event = { line, method: message.method, direct, nested, nestedId, item: fields(params?.item) };
      learn(event);
      if (constructing.size) {
        // A start broadcast is not proof of ownership; only the RPC result is.
        buffered.push(event);
        return [];
      }
      return allowed(event) ? [line] : [];
    },
  };
}
