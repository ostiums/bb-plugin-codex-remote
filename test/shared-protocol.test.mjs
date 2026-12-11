import assert from "node:assert/strict";
import { test } from "node:test";
import { createSharedSessionProtocol } from "../shared-protocol.ts";

const rpc = (id, method, params = {}) => JSON.stringify({ id, method, params });
const event = (method, params) => JSON.stringify({ method, params });
const started = (id, extra = {}) => event("thread/started", { thread: { id, ...extra } });
const reply = (id, threadId) => JSON.stringify({ id, result: { thread: { id: threadId } } });
const delta = (threadId) => event("item/agentMessage/delta", { threadId, delta: "text" });

test("interleaved native broadcasts cannot map either BB client to the other root", () => {
  const first = createSharedSessionProtocol();
  const second = createSharedSessionProtocol();
  first.sent(rpc(1, "thread/start"));
  second.sent(rpc(1, "thread/start"));
  for (const frame of [started("other"), started("first"), delta("first"), started("second"), delta("second")]) {
    assert.deepEqual(first.received(frame), []);
    assert.deepEqual(second.received(frame), []);
  }
  assert.deepEqual(first.received(reply(1, "first")), [started("first"), delta("first"), reply(1, "first")]);
  assert.deepEqual(second.received(reply(1, "second")), [started("second"), delta("second"), reply(1, "second")]);
  assert.deepEqual(first.received(started("second")), []);
  assert.deepEqual(second.received(delta("first")), []);
  assert.deepEqual(first.received(delta("first")), [delta("first")]);
});

test("resume and fork use the correlated response identity, never the input source", () => {
  for (const method of ["thread/resume", "thread/fork"]) {
    const protocol = createSharedSessionProtocol();
    protocol.sent(rpc("construction", method, { threadId: "source" }));
    assert.deepEqual(protocol.received(started("source")), []);
    assert.deepEqual(protocol.received(reply("unrelated", "source")), [reply("unrelated", "source")]);
    assert.deepEqual(protocol.received(started("result")), []);
    assert.deepEqual(protocol.received(reply("construction", "result")), [started("result"), reply("construction", "result")]);
    assert.deepEqual(protocol.received(delta("source")), []);
    assert.deepEqual(protocol.received(started("result")), [started("result")]);
  }
});

test("descendant events survive startup reordering without child identity announcements", () => {
  const protocol = createSharedSessionProtocol();
  protocol.sent(rpc(1, "thread/start"));
  const grandchild = started("grandchild", { parentThreadId: "child" });
  const child = started("child", { source: { subAgent: { thread_spawn: { parent_thread_id: "root", depth: 1 } } } });
  for (const frame of [delta("grandchild"), grandchild, child, started("root"), started("foreign-child", { parentThreadId: "foreign" })]) {
    assert.deepEqual(protocol.received(frame), []);
  }
  assert.deepEqual(protocol.received(reply(1, "root")), [delta("grandchild"), started("root"), reply(1, "root")]);
  assert.deepEqual(protocol.received(grandchild), []);
  assert.deepEqual(protocol.received(delta("child")), [delta("child")]);
  assert.deepEqual(protocol.received(delta("foreign-child")), []);
});

test("owned spawn and subagent activity items establish descendants", () => {
  const protocol = createSharedSessionProtocol();
  protocol.sent(rpc(1, "thread/start"));
  protocol.received(reply(1, "root"));
  const spawn = event("item/completed", { threadId: "root", item: {
    type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["child"],
  } });
  assert.deepEqual(protocol.received(spawn), [spawn]);
  const activity = event("item/started", { threadId: "child", item: { type: "subAgentActivity", agentThreadId: "grandchild" } });
  assert.deepEqual(protocol.received(activity), [activity]);
  assert.deepEqual(protocol.received(delta("grandchild")), [delta("grandchild")]);
  assert.deepEqual(protocol.received(started("child")), []);
  const foreignSpawn = event("item/completed", { threadId: "foreign", item: {
    type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["foreign-child"],
  } });
  assert.deepEqual(protocol.received(foreignSpawn), []);
  assert.deepEqual(protocol.received(delta("foreign-child")), []);
});

test("global events, JSON-RPC replies, and correctly scoped server requests stay intact", () => {
  const protocol = createSharedSessionProtocol();
  protocol.sent(rpc(1, "thread/resume", { threadId: "root" }));
  protocol.received(reply(1, "root"));
  for (const frame of [
    event("account/rateLimits/updated", { rateLimits: {} }),
    event("warning", { threadId: null, message: "global" }),
    event("remoteControl/status/changed", { status: "disabled" }),
    JSON.stringify({ id: 8, error: { code: -1, message: "failure" } }),
    JSON.stringify({ id: 9, result: ["foreign"] }),
    rpc("approval", "item/commandExecution/requestApproval", { threadId: "root" }),
  ]) assert.deepEqual(protocol.received(frame), [frame]);
  assert.deepEqual(protocol.received(rpc("other-approval", "item/commandExecution/requestApproval", { threadId: "other" })), []);
  assert.deepEqual(protocol.received(event("thread/reverted", { thread: { id: "other" } })), []);
  assert.deepEqual(protocol.received(event("thread/started", { threadId: "root", thread: { id: "other" } })), []);
  assert.deepEqual(protocol.received(event("warning", { threadId: "other", thread: null })), []);
});

test("construction failures discard unproven starts and a later construction replaces ownership", () => {
  const protocol = createSharedSessionProtocol();
  protocol.sent(rpc(1, "thread/start"));
  protocol.received(started("failed"));
  const error = JSON.stringify({ id: 1, error: { code: -1, message: "no" } });
  assert.deepEqual(protocol.received(error), [error]);
  protocol.sent(rpc(2, "thread/start"));
  assert.deepEqual(protocol.received(reply(2, "root")), [reply(2, "root")]);
  protocol.received(started("child", { parentThreadId: "root" }));
  protocol.sent(rpc(3, "thread/fork", { threadId: "root" }));
  assert.deepEqual(protocol.received(reply(3, "replacement")), [reply(3, "replacement")]);
  assert.deepEqual(protocol.received(delta("root")), []);
  assert.deepEqual(protocol.received(delta("child")), []);
  assert.deepEqual(protocol.received(delta("replacement")), [delta("replacement")]);
});
