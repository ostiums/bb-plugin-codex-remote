import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { environmentFingerprint } from "../shared-environment.ts";
import { dedicatedNotice } from "../shared-protocol.ts";

test("dedicated fallback replays every outstanding BB initialization request", { timeout: 8000 }, async (t) => {
  const root = await mkdtemp("/tmp/bb-shared-fallback-");
  const path = join(root, "bb.sock");
  const launcher = fileURLToPath(new URL("../dist/host.js", import.meta.url));
  const script = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
  await writeFile(join(root, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "\$@"\n`, { mode: 0o700 });
  let redirected = false;
  const server = createServer((socket) => {
    let count = 0;
    createInterface({ input: socket }).on("line", (line) => {
      const frame = JSON.parse(line);
      if ("compatible" in frame) {
        assert.equal(frame.compatible, true);
        socket.write("ready\n");
      }
      if (frame.method === "initialize") socket.write(JSON.stringify({ id: frame.id, result: { userAgent: "codex/0.174.0" } }) + "\n");
      if (frame.method === "skills/extraRoots/set" && ++count === 2) {
        redirected = true;
        socket.end(dedicatedNotice + "\n");
      }
    });
  });
  server.listen(path);
  await once(server, "listening");
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, HOME: root, CODEX_HOME: root };
  delete env.CODEX_POOL_AUTH_TOKEN;
  const child = spawn(process.execPath, [launcher, "--bb-codex-remote-shared", path, environmentFingerprint(env)], {
    env,
    cwd: root,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(child, "close");
  t.after(async () => {
    child.stdin.end();
    await exited;
    await new Promise((resolve) => server.close(resolve));
    await rm(root,{ recursive: true, force: true });
  });
  const responses = [];
  createInterface({ input: child.stdout }).on("line", (line) => responses.push(JSON.parse(line)));
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  async function waitFor(id) {
    for (let attempt = 0; attempt < 160; attempt++) {
      if (responses.some((value) => value.id === id)) return;
      await delay(20);
    }
    throw new Error(`Missing response to startup request ${id}`);
  }
  send(1, "initialize", {});
  await waitFor(1);
  send(2, "skills/extraRoots/set", { extraRoots: ["/skills/first"] });
  send(3, "skills/extraRoots/set", { extraRoots: ["/skills/second"] });
  await Promise.all([waitFor(2), waitFor(3)]);
  assert.ok(redirected);
  assert.deepEqual(responses.map(({ id }) => id), [1, 2, 3]);
});

test("an unavailable existing daemon uses dedicated Codex without automatic Remote Control", { timeout: 8000 }, async (t) => {
  const root = await mkdtemp("/tmp/bb-existing-fallback-");
  const launcher = fileURLToPath(new URL("../dist/host.js", import.meta.url));
  const script = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
  await writeFile(join(root, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "\$@"\n`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, HOME: root, CODEX_HOME: root, BB_TEST_EXPECT_REMOTE_DISABLED: "1" };
  delete env.CODEX_POOL_AUTH_TOKEN;
  delete env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED;
  const child = spawn(process.execPath, [launcher, "--bb-codex-remote-existing-fallback"], {
    env, cwd: root, stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(child, "close");
  t.after(async () => {
    child.stdin.end();
    await exited;
    await rm(root, { recursive: true, force: true });
  });
  const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.write(JSON.stringify({ id: 1, method: "initialize", params: {} }) + "\n");
  assert.equal(JSON.parse((await responses.next()).value).result.userAgent, "codex/0.174.0");
  child.stdin.write(JSON.stringify({ id: 2, method: "thread/start", params: {} }) + "\n");
  assert.equal(JSON.parse((await responses.next()).value).result.thread.id, "native-thread");
});
