import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import host from "../dist/host.js";

async function openAppServer(t, { fake = false, stale = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "bb-codex-remote-test-"));
  const launcher = fileURLToPath(new URL("../dist/host.js", import.meta.url));
  let path = process.env.PATH;
  if (fake) {
    const script = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
    await writeFile(join(root, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "\$@"\n`, { mode: 0o700 });
    path = `${root}:${path}`;
  }
  const token = randomUUID();
  if (stale) {
    const directory = `/tmp/bb-codex-remote-${process.getuid()}`;
    const socket = `${directory}/${token}.sock`;
    const abandoned = spawn(process.execPath, ["-e", `
      const { mkdirSync } = require("node:fs");
      const { createServer } = require("node:net");
      const [directory, socket] = process.argv.slice(1);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      createServer().listen(socket, () => process.stdout.write("ready"));
    `, directory, socket], { stdio: ["ignore", "pipe", "inherit"] });
    const abandonedExit = once(abandoned, "close");
    try {
      await once(abandoned.stdout, "data");
    } finally {
      abandoned.kill("SIGKILL");
      await abandonedExit;
    }
    t.after(() => rm(socket, { force: true }));
  }
  const child = spawn(process.execPath, [launcher, "--bb-codex-remote-launch", token], {
    cwd: root,
    env: { PATH: path, HOME: root, CODEX_HOME: root },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(child, "close");
  t.after(async () => {
    child.stdin.end();
    await exited;
    await rm(root, { force: true, recursive: true });
  });

  const replies = createInterface({ input: child.stdout });
  const heard = [];
  replies.on("line", (line) => heard.push(JSON.parse(line)));

  async function send(id, method, params) {
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    for (let attempt = 0; attempt < 300; attempt++) {
      const match = heard.find((message) => message.id === id);
      if (match) {
        assert.equal(match.error, undefined, JSON.stringify(match.error));
        return match.result;
      }
      await delay(20);
    }
    throw new Error(`Missing response to ${method}`);
  }
  const initialize = () => send(1, "initialize", {
    clientInfo: { name: "bb", version: "1.0.0" },
    capabilities: { experimentalApi: true },
  });
  const control = (action) =>
    host.handlers.control({ token, action }, {
      signal: AbortSignal.timeout(3000),
      experimental_retainWorker: () => ({ dispose: async () => {} }),
    });
  return { child, exited, heard, initialize, send, control };
}

test("pairs and disables the same child Codex process while preserving BB stdio", { timeout: 10000 }, async (t) => {
  const { child, exited, heard, initialize, send, control } = await openAppServer(t, { fake: true });
  assert.deepEqual(await initialize(), { userAgent: "codex/0.174.0" });
  assert.deepEqual(await control("status"), { kind: "status", value: { status: "disabled" } });
  assert.match((await control("pair")).message, /thread to load/);
  assert.deepEqual(await send(2, "thread/start"), { thread: { id: "native-thread" } });
  assert.deepEqual(await control("pair"), { kind: "error", message: "Pairing unavailable" });
  assert.deepEqual(await control("status"), { kind: "status", value: { status: "disabled" } });
  assert.deepEqual(await control("pair"), {
    kind: "pair", value: { manualPairingCode: "TEST-CODE", expiresAt: 2000000000 },
  });
  assert.deepEqual(await control("status"), { kind: "status", value: { status: "connected" } });
  assert.deepEqual(await control("off"), { kind: "status", value: { status: "disabled" } });
  assert.equal((await control("pair")).kind, "pair");
  host.dispose();
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await control("status");
    if (result.kind === "status" && result.value.status === "disabled") break;
    await delay(20);
  }
  assert.deepEqual(await control("status"), { kind: "status", value: { status: "disabled" } });
  assert.deepEqual(await send(3, "thread/loaded/list", {}), { data: ["native-thread"] });
  assert.deepEqual(heard.map((message) => message.id), [1, 2, 3]);

  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(await control("status"), { kind: "offline" });
});

test("restarts the installed Codex app-server after a crashed launcher", { timeout: 10000 }, async (t) => {
  const version = spawnSync("codex", ["--version"], { encoding: "utf8" });
  if (version.status !== 0) return t.skip("Codex CLI is not installed");
  const { initialize, send, control } = await openAppServer(t, { stale: true });
  assert.ok((await initialize()).userAgent.includes(version.stdout.trim().split(" ").at(-1)));
  assert.deepEqual(await control("status"), { kind: "status", value: { status: "disabled" } });
  assert.match((await control("pair")).message, /thread to load/);
  assert.deepEqual(await control("off"), { kind: "status", value: { status: "disabled" } });
  assert.deepEqual((await send(2, "thread/loaded/list", {})).data, []);
});
