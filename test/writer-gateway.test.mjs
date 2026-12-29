import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "../dist/host.js";
import { environmentFingerprint } from "../shared-environment.ts";

const source = "01a20000-0000-7000-8000-000000000001";
const writerError = (threadId = source, message = "an active writer", code = -32600) => ({
  code, message: `thread ${threadId} already has ${message}`,
});

async function fixture(t, reply) {
  const home = await mkdtemp("/tmp/bb-writer-");
  const control = join(home, "app-server-control");
  const path = join(home, "native.sock");
  await mkdir(control);
  const server = createServer();
  const ws = new WebSocketServer({ server });
  server.listen(path);
  await once(server, "listening");
  await symlink(path, join(control, "app-server-control.sock"));
  const calls = [];
  ws.on("connection", (peer) => {
    peer.on("message", (wire) => {
      const request = JSON.parse(wire);
      if (request.method === "initialize") {
        peer.send(JSON.stringify({ id: request.id, result: { userAgent: "codex/0.180.0" } }));
      } else {
        calls.push(request);
        for (const message of reply(request)) peer.send(JSON.stringify(message));
      }
    });
  });
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  const harness = experimental_createHostEntryHarness(hostEntry);
  const clients = [];
  t.after(async () => {
    for (const close of clients) close();
    await harness.experimental_dispose();
    for (const client of ws.clients) client.terminate();
    await new Promise((resolve) => ws.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const { gateway, launcher } = await harness.experimental_call("existingEndpoint", null);
  assert.ok(gateway, "the native fixture must be reachable through the shared gateway");
  async function approve(sourceId, token = randomUUID()) {
    await harness.experimental_call("approveRecovery", { threadId: "chat", sourceId, token });
    return token;
  }
  async function connect(forkIfBusy, token) {
    const recoveryToken = token ?? (forkIfBusy && await approve(forkIfBusy));
    const socket = createConnection(gateway.path);
    clients.push(() => socket.destroy());
    await once(socket, "connect");
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    socket.write(JSON.stringify({ compatible: true, threadId: "chat", recoveryToken }) + "\n");
    assert.equal((await lines.next()).value, "ready");
    return rpc(socket, lines);
  }
  async function launch({ compatible, flag, args = [] }) {
    await writeFile(join(home, "codex"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    const env = { ...process.env, BB_THREAD_ID: "chat", PATH: `${home}:${process.env.PATH}`, HOME: home };
    delete env.CODEX_POOL_AUTH_TOKEN;
    const fingerprint = compatible ? environmentFingerprint(env) : "mismatch";
    const child = spawn(process.execPath, [launcher, flag, gateway.path, fingerprint, "--fork-if-busy", await approve(source), ...args], {
      env, cwd: home, stdio: ["pipe", "pipe", "inherit"],
    });
    const exited = once(child, "close");
    clients.push(() => child.kill());
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return { ...rpc(child.stdin, lines), lines, exited };
  }
  return { calls, connect, launch, approve };
}

function rpc(output, lines) {
  const receive = async () => JSON.parse((await lines.next()).value);
  return {
    receive,
    async request(id, method, params) {
      output.write(JSON.stringify({ id, method, params }) + "\n");
      return receive();
    },
  };
}

test("the launcher forks once on a writer error and exposes only the new thread", { timeout: 8000 }, async (t) => {
  const profile = "bb-workspace";
  const scope = {
    cwd: "/tmp/bb-writer-workspace",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  };
  const forkResult = {
    ...scope, thread: { id: "native-copy" }, activePermissionProfile: { id: profile },
  };
  const id = "recover";
  const unrelated = { id: "unrelated", error: writerError() };
  const notification = { id, method: "fixture/notification", error: writerError() };
  const { calls, launch } = await fixture(t, ({ id, method }) => {
    if (method === "thread/fork") return [
      { method: "thread/started", params: { thread: { id: source } } },
      { method: "thread/started", params: { thread: forkResult.thread } },
      { id, result: forkResult },
    ];
    if (method === "thread/read") return [{ id, result: forkResult }];
    const conflict = { id, error: writerError(source, "a live local writer", -32000) };
    return id === notification.id ? [unrelated, notification, conflict] : [conflict];
  });
  const client = await launch({ compatible: true, flag: "--bb-codex-remote-existing" });
  const settings = { config: { example: true }, permissions: profile, model: "fixture" };
  const params = { threadId: source, ...scope, ...settings };
  await client.request(1, "initialize", {});
  assert.deepEqual(await client.request(id, "thread/resume", params), unrelated);
  assert.deepEqual(await client.receive(), notification);
  assert.deepEqual(await client.receive(), {
    method: "thread/started", params: { thread: forkResult.thread },
  });
  assert.deepEqual(await client.receive(), { id, result: forkResult });
  const { params: forkParams, ...forkEnvelope } = calls[1];
  assert.deepEqual(forkEnvelope, { id, method: "thread/fork" });
  assert.deepEqual(forkParams, { ...calls[0].params, deferGoalContinuation: true });
  assert.equal(forkParams.config.example, true);
  assert.equal(forkParams.permissions, profile);
  assert.deepEqual(await client.request(2, "thread/read", { threadId: "native-copy" }), { id: 2, result: forkResult });
  assert.deepEqual(await client.request(3, "thread/resume", { threadId: source }), { id: 3, error: writerError(source, "a live local writer", -32000) });
  assert.deepEqual(calls.map(({ method }) => method), ["thread/resume", "thread/fork", "thread/read", "thread/resume"]);
});

test("a first matching resume consumes the opt-in, including a failed fork", { timeout: 8000 }, async (t) => {
  const cases = [
    { source: "other", error: writerError("other") },
    { error: writerError("different") },
    { error: writerError(source, "an active writer", -32601) },
    { error: { code: -32600, message: `unrelated: ${writerError().message}` } },
    { params: { path: "/tmp/resume-by-path.jsonl" }, error: writerError() },
    { params: { history: [] }, error: writerError() },
    { result: { thread: { id: source } } },
    { error: writerError() },
  ];
  const { calls, connect } = await fixture(t, ({ id, method }) => {
    const reply = typeof id === "number" && id < cases.length && method === "thread/resume" ? cases[id] : {};
    return [reply.result ? { id, result: reply.result } : { id, error: reply.error ?? writerError() }];
  });
  for (const [id, entry] of cases.entries()) {
    const client = await connect(source);
    const before = calls.length;
    const first = await client.request(id, "thread/resume", { threadId: entry.source ?? source, ...entry.params });
    assert.deepEqual(first, entry.result ? { id, result: entry.result } : { id, error: entry.error });
    assert.deepEqual(await client.request("next", "thread/resume", { threadId: source }), { id: "next", error: writerError() });
    const expected = id === cases.length - 1 ? ["thread/resume", "thread/fork", "thread/resume"]
      : ["thread/resume", "thread/resume"];
    assert.deepEqual(calls.slice(before).map(({ method }) => method), expected);
  }
  const ordinary = await connect();
  assert.deepEqual(await ordinary.request("normal", "thread/resume", { threadId: source }), { id: "normal", error: writerError() });
  assert.equal(calls.at(-1).method, "thread/resume");
});

test("the fork uses normal scope validation", { timeout: 8000 }, async (t) => {
  const { calls, connect } = await fixture(t, ({ id, method }) => [
    method === "thread/resume" ? { id, error: writerError() }
      : { id, result: { thread: { id: "copy" }, cwd: "/tmp/bb-unexpected" } },
  ]);
  const client = await connect(source);
  const result = await client.request(7, "thread/resume", { threadId: source, cwd: "/tmp/bb-requested" });
  assert.equal(result.id, 7);
  assert.equal(result.error.code, -32602);
  assert.deepEqual(calls.map(({ method }) => method), ["thread/resume", "thread/fork"]);
});

test("the recovery marker stays out of dedicated launcher arguments", { timeout: 8000 }, async (t) => {
  const { calls, launch } = await fixture(t, () => []);
  const child = await launch({ compatible: false, flag: "--bb-codex-remote-shared", args: ["--listen", "stdio://"] });
  const args = [];
  for await (const line of child.lines) args.push(line);
  assert.deepEqual(args, ["app-server", "--listen", "stdio://"]);
  assert.deepEqual(await child.exited, [0, null]);
  assert.deepEqual(calls, []);
});

test("an unapproved or already used retry token cannot fork on the same thread", async (t) => {
  const { calls, connect, approve } = await fixture(t, ({ id, method }) => [
    method === "thread/resume" ? { id, error: writerError(source, "an active writer", -32603) }
      : { id, result: { thread: { id: "copy" } } },
  ]);
  const token = await approve(source);
  for (const id of [randomUUID(), token, token]) {
    const client = await connect(undefined, id);
    await client.request(2, "thread/resume", { threadId: source });
  }
  assert.deepEqual(calls.map(c => c.method), ["thread/resume", "thread/resume", "thread/fork", "thread/resume"]);
});

test("an approval arriving after the first rejection cannot arm a later resume", { timeout: 8000 }, async (t) => {
  const { calls, connect, approve } = await fixture(t, ({ id }) => [{ id, error: writerError() }]);
  const token = randomUUID();
  const client = await connect(undefined, token);
  await client.request(1, "thread/resume", { threadId: source });
  await approve(source, token);
  await client.request(2, "thread/resume", { threadId: source });
  assert.deepEqual(calls.map(c => c.method), ["thread/resume", "thread/resume"]);
});

test("recovery refuses a copy created under a different permission profile", async (t) => {
  const { connect } = await fixture(t, ({ id, method }) => [
    method === "thread/resume" ? { id, error: writerError() }
      : { id, result: { thread: { id: "copy" }, activePermissionProfile: { id: "different" } } },
  ]);
  const client = await connect(source);
  const response = await client.request(1, "thread/resume", { threadId: source, permissions: "bb-workspace" });
  assert.equal(response.error?.code, -32602);
});
