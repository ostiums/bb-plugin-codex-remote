import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "../dist/host.js";
import { existingServerSocket } from "../existing-server.ts";

async function fixture(t) {
  const root = await mkdtemp("/tmp/bb-existing-");
  const native = join(root, "native");
  const home = join(root, "home");
  await mkdir(native, { mode: 0o700 });
  await mkdir(join(home, "app-server-control"), { recursive: true });
  const path = join(native, "server.sock");
  const ws = new WebSocketServer({ noServer: true });
  const { createServer: createHttpServer } = await import("node:http");
  const server = createHttpServer();
  server.on("upgrade", (request, socket, head) => ws.handleUpgrade(request, socket, head, (client) => ws.emit("connection", client)));
  server.listen(path);
  await once(server, "listening");
  await symlink(path, join(home, "app-server-control", "app-server-control.sock"));
  const methods = [];
  let count = 0;
  ws.on("connection", (client) => {
    client.on("message", (wire) => {
      const message = JSON.parse(wire);
      if (message.id === undefined) return;
      methods.push(message.method);
      let result;
      switch (message.method) {
        case "initialize": result = { userAgent: "codex/0.175.0" }; break;
        case "remoteControl/status/read": result = { status: "connected" }; break;
        case "thread/start": result = { thread: { id: `native-${++count}` } }; break;
        case "thread/resume":
          result = {
            thread: { id: message.params.threadId }, cwd: "/old",
            sandbox: message.params.config ? { type: "workspaceWrite", writableRoots: ["/broader"] } : { type: "readOnly" },
          };
          break;
        default: throw new Error(`Unexpected daemon mutation: ${message.method}`);
      }
      client.send(JSON.stringify({ id: message.id, result }));
    });
  });
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  const harness = experimental_createHostEntryHarness(hostEntry);
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.destroy();
    await harness.experimental_dispose();
    for (const client of ws.clients) client.terminate();
    await new Promise((resolve) => ws.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  async function connect(endpoint, threadId) {
    const socket = createConnection(endpoint.path);
    clients.push(socket);
    await once(socket, "connect");
    const iterator = createInterface({ input: socket })[Symbol.asyncIterator]();
    socket.write(JSON.stringify({ compatible: true, threadId }) + "\n");
    assert.equal((await iterator.next()).value, "ready");
    return {
      async request(id, method, params) {
        socket.write(JSON.stringify({ id, method, params }) + "\n");
        return JSON.parse((await iterator.next()).value);
      },
    };
  }
  return { harness, methods, connect, home, native, path };
}

test("two BB clients attach to an existing daemon without changing global skills or Remote Control", { timeout: 10000 }, async (t) => {
  const { harness, methods, connect } = await fixture(t);
  assert.deepEqual(await harness.experimental_call("existingStatus", { threadId: "bb-a" }), { kind: "status", value: { status: "connected" }, route: "pending" });
  const endpoint = await harness.experimental_call("existingEndpoint", null);
  const a = await connect(endpoint.gateway, "bb-a");
  const b = await connect(endpoint.gateway, "bb-b");
  await a.request(1, "initialize", {});
  await b.request(1, "initialize", {});
  assert.deepEqual(await a.request(2, "skills/extraRoots/set", { extraRoots: ["/bb/a"] }), { id: 2, result: {} });
  assert.deepEqual(await b.request(2, "skills/extraRoots/set", { extraRoots: ["/bb/b"] }), { id: 2, result: {} });
  assert.equal((await a.request(3, "thread/start", {})).result.thread.id, "native-1");
  assert.equal((await b.request(3, "thread/start", {})).result.thread.id, "native-2");
  const rejected = await a.request(4, "thread/resume", { threadId: "native-1", cwd: "/new", sandbox: "workspace-write" });
  assert.match(rejected.error.message, /older working-directory/);
  const broader = await a.request(5, "thread/resume", {
    threadId: "native-1", cwd: "/old", sandbox: "workspace-write",
    config: { "sandbox_workspace_write.writable_roots": ["/narrow"] },
  });
  assert.match(broader.error.message, /older working-directory/);
  assert.equal((await harness.experimental_call("existingStatus", { threadId: "bb-a" })).route, "pending");
  await harness.experimental_call("drainExisting", null);
  assert.equal((await b.request(5, "thread/start", {})).result.thread.id, "native-3");
  assert.deepEqual(methods.filter((method) => method.startsWith("remoteControl/") && method !== "remoteControl/status/read"), []);
  assert.equal(methods.includes("skills/extraRoots/set"), false);
});

test("official socket aliases are accepted only when their target directory is private", async (t) => {
  const { home, native, path } = await fixture(t);
  assert.equal(await existingServerSocket(home), await realpath(path));
  await chmod(native, 0o755);
  await assert.rejects(existingServerSocket(home), /same-user socket in a private directory/);
});

test("launches follow the native alias after its socket changes", { timeout: 10000 }, async (t) => {
  const { harness, connect, home, native, path } = await fixture(t);
  const { gateway } = await harness.experimental_call("existingEndpoint", null);
  const alias = join(home, "app-server-control", "app-server-control.sock");
  const replacement = join(native, "restarted.sock");
  await rename(path, replacement);
  await unlink(alias);
  await symlink(replacement, alias);
  const client = await connect(gateway, "bb-restarted");
  await client.request(1, "initialize", {});
  assert.equal((await client.request(2, "thread/start", {})).result.thread.id, "native-1");
});
