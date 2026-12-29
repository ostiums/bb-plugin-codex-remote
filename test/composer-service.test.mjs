import assert from "node:assert/strict";
import { test } from "node:test";
import activate from "../dist/server.js";

function fixture({ beforeEndpoint, beforeSinglePair, beforeSharedPair, existingUnavailable = false, customLauncher = false, threads } = {}) {
  const token = "123e4567-e89b-42d3-a456-426614174000";
  const values = new Map([["selected:host-a", { threadId: "chat-a", token }]]);
  const calls = [];
  let methods;
  let cli;
  let remoteOn = false;
  let allCodexChats = false;
  let useExistingCodexServer = false;
  let resolver;
  let settingChanged;
  let sharedOn = false;

  activate({
    hosts: { experimental_client: () => ({
      async call(method, input) {
        if (method === "approveRecovery") {
          calls.push({ action: method, ...input });
          return null;
        }
        if (method === "existingEndpoint") {
          calls.push({ action: method });
          return {
            launcher: "/host/launcher",
            gateway: existingUnavailable ? null : { path: "/tmp/existing.sock", fingerprint: "b".repeat(64) },
          };
        }
        if (method === "existingStatus") {
          calls.push({ action: method });
          return existingUnavailable ? { kind: "offline" } : { kind: "status", value: { status: "connected" }, route: "shared" };
        }
        if (method === "drainExisting") {
          calls.push({ action: method });
          return null;
        }
        if (method === "launcher") return "/host/launcher";
        if (method === "sharedEndpoint") {
          calls.push({ action: method, ...input });
          await beforeEndpoint?.();
          return { launcher: "/host/launcher", path: "/tmp/shared.sock", fingerprint: "a".repeat(64) };
        }
        if (method === "drainShared") {
          calls.push({ action: method });
          sharedOn = false;
          return null;
        }
        if (method === "sharedControl") {
          calls.push({ action: input.action, threadId: input.threadId });
          if (input.action === "pair") {
            await beforeSharedPair?.();
            sharedOn = true;
            return { kind: "pair", value: { manualPairingCode: "TEST-CODE", expiresAt: 2000000000 } };
          }
          if (input.action === "off") sharedOn = false;
          return { kind: "status", value: { status: sharedOn ? "connected" : "disabled" }, route: "shared" };
        }
        calls.push(input);
        if (input.token !== token) return { kind: "offline" };
        if (input.action === "pair") {
          await beforeSinglePair?.();
          remoteOn = true;
          return { kind: "pair", value: { manualPairingCode: "TEST-CODE", expiresAt: 2000000000 } };
        }
        if (input.action === "off") remoteOn = false;
        return { kind: "status", value: { status: remoteOn ? "connected" : "disabled" } };
      },
    }) },
    storage: { kv: {
      get: (key) => values.get(key),
      set: (key, value) => values.set(key, value),
      list: (prefix) => [...values.keys()].filter((key) => key.startsWith(prefix)),
    } },
    sdk: {
      threads: threads ?? { get: async ({ threadId }) => ({
        id: threadId, providerId: "codex", environmentId: "environment-a", archivedAt: null, status: "idle",
      }) },
      environments: { get: async () => ({ hostId: "host-a" }) },
      system: { machineEnvironment: async () => ({ variables: customLauncher ? [{ name: "BB_CODEX_BRIDGE_APP_SERVER_COMMAND", value: "custom" }] : [] }) },
    },
    settings: { define(descriptors) {
      assert.equal(descriptors.allCodexChats.default, false);
      assert.equal(descriptors.useExistingCodexServer.default, false);
      return {
        get: async () => ({ allCodexChats, useExistingCodexServer }),
        experimental_set: async ({ allCodexChats: value }) => {
          const previous = allCodexChats;
          allCodexChats = value;
          settingChanged({ allCodexChats, useExistingCodexServer }, { allCodexChats: previous, useExistingCodexServer });
        },
        onChange: (listener) => { settingChanged = listener; },
      };
    } },
    providers: { experimental_contributeEnv(_id, callback) { resolver = callback; } },
    rpc: { register: (_contract, handlers) => { methods = handlers; }, experimental_invalidateAll() {} },
    cli: { register(value) { cli = value; } },
  });

  const context = { experimental_signal: new AbortController().signal };
  return {
    calls,
    env: (threadId, hostId = "host-a") => resolver({ threadId, hostId }),
    shared(value) {
      const previous = allCodexChats;
      allCodexChats = value;
      settingChanged({ allCodexChats, useExistingCodexServer }, { allCodexChats: previous, useExistingCodexServer });
    },
    existing(value) {
      const previous = useExistingCodexServer;
      useExistingCodexServer = value;
      settingChanged({ allCodexChats, useExistingCodexServer }, { allCodexChats, useExistingCodexServer: previous });
    },
    status: (threadId = "chat-a") => methods.status({ threadId }, context),
    inspect: () => methods.writerConflict({ threadId: "chat-a" }, context),
    recover: () => methods.recover({ threadId: "chat-a", turnRequestId: "failed" }, context),
    change: (action, threadId = "chat-a") => methods.change({ action, threadId }, context),
    legacy: (command) => cli.run([command, "chat-a"], { signal: context.experimental_signal }),
  };
}

const sourceId = "01a20000-0000-7000-8000-000000000001";

function writerFailure(retry, overrides = {}) {
  const { accepted = false, queued = false, requestId = "failed", message = `thread ${sourceId} already has an active writer` } = overrides;
  return {
    get: async () => ({
      providerId: "codex", environmentId: "env", archivedAt: null, status: "error", projectId: null,
      failedTurn: { turnRequestId: "failed", inputAccepted: accepted, retryQueued: queued },
    }),
    events: { list: async () => [{ type: "client/turn/rejected", data: { requestId, message, reason: "command_failed" } }] },
    retry,
  };
}

test("only the chosen failed retry can fork the locked session on its own thread", async () => {
  const args = async (id) => JSON.parse((await f.env(id)).find((v) => v.name.endsWith("_ARGS")).value);
  let token;
  const f = fixture({ threads: writerFailure(async (request) => {
    assert.equal(request.turnRequestId, "failed");
    assert.equal(request.threadId, "chat-a");
    assert.equal((await args("chat-b")).includes("--fork-if-busy"), false);
    const [flag, nonce] = (await args("chat-a")).slice(-2);
    assert.equal(flag, "--fork-if-busy");
    assert.notEqual(nonce, sourceId);
    token = nonce;
    return { delivery: "sent" };
  }) });
  f.existing(true);
  assert.equal((await f.inspect()).turnRequestId, "failed");
  assert.equal((await args("chat-a")).includes("--fork-if-busy"), false);
  await f.recover();
  assert.deepEqual(f.calls.at(-1), { action: "approveRecovery", threadId: "chat-a", sourceId, token });
  assert.equal((await args("chat-a")).includes("--fork-if-busy"), false);
});

test("stale, accepted, queued and unrelated failures never offer a fork", async () => {
  for (const options of [{ accepted: true }, { queued: true }, { requestId: "older" }, { message: "login required" }]) {
    const f = fixture({ threads: writerFailure(assert.fail, options) });
    f.existing(true);
    assert.equal(await f.inspect(), null);
    await assert.rejects(f.recover());
  }
});

test("failure to retry leaves no fork permission on future launches", async () => {
  const f = fixture({ threads: writerFailure(async () => { throw new Error("cancelled"); }) });
  f.shared(true);
  await assert.rejects(f.recover(), /cancelled/);
  assert.ok(!f.calls.some(c => c.action === "approveRecovery"));
  assert.equal(JSON.stringify(await f.env("chat-a")).includes("--fork-if-busy"), false);
});

test("composer and popup status reads share the same Codex request", async () => {
  const { status, calls } = fixture();
  const disabled = { kind: "off", shared: true, route: "pending" };
  assert.deepEqual(await Promise.all([status(), status()]), [disabled, disabled]);
  assert.deepEqual(calls.map(({ action }) => action), ["status"]);
});

test("turning off orders an in-flight automatic restore before disabling the relay", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { calls, env, change, status, shared } = fixture({
    beforeEndpoint: () => { entered.resolve(); return release.promise; },
  });
  shared(true);
  assert.equal((await change("enable")).kind, "pair");
  const launch = env("chat-a");
  await entered.promise;
  assert.deepEqual(calls.at(-1), { action: "sharedEndpoint", remote: true });
  const off = change("off");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.at(-1).action, "sharedEndpoint");
  release.resolve();
  await launch;
  assert.deepEqual(await off, { kind: "off", shared: true });
  assert.equal(calls.at(-1).action, "off");
  assert.equal((await status()).value.status, "disabled");
  await env("chat-b");
  assert.deepEqual(calls.at(-1), { action: "sharedEndpoint", remote: false });
});

test("the legacy CLI can still turn off and reuse a configured process", async () => {
  const { legacy, calls } = fixture();
  assert.equal((await legacy("pair")).exitCode, 0);
  assert.equal((await legacy("off")).exitCode, 0);
  assert.equal((await legacy("prepare")).exitCode, 0);
  assert.equal((await legacy("pair")).exitCode, 0);
  assert.deepEqual(calls.map(({ action }) => action), ["pair", "off", "status", "pair"]);
  assert.equal(new Set(calls.map(({ token }) => token)).size, 1);
});

test("one popup toggle starts a machine-wide connection and replaces legacy access", async () => {
  const { calls, env, status, change, legacy } = fixture();
  assert.equal((await legacy("pair")).exitCode, 0);
  assert.equal((await status("chat-b")).singleActive, true);
  assert.equal((await change("enable", "chat-b")).kind, "pair");
  assert.deepEqual(calls.map(({ action }) => action), ["pair", "status", "off", "pair"]);
  assert.equal((await status("chat-a")).shared, true);
  assert.equal((await status("chat-b")).shared, true);
  assert.deepEqual(await env("chat-a"), await env("chat-b"));
  assert.deepEqual(await env("chat-on-host-b", "host-b"), []);
});

test("a stale popup cannot switch modes during a single-chat pairing", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { change, status, legacy } = fixture({
    beforeSinglePair: () => { entered.resolve(); return release.promise; },
  });
  const pairing = legacy("pair");
  await entered.promise;
  assert.deepEqual(await change("enable", "chat-b"), { kind: "busy" });
  release.resolve();
  await pairing;
  assert.equal((await status()).singleActive, true);
});

test("a first pairing failure keeps chat launch routing disabled", async () => {
  const { change, status, env, calls } = fixture({
    beforeSharedPair: () => { throw new Error("Relay unavailable"); },
  });
  await assert.rejects(change("enable"), /Relay unavailable/);
  assert.deepEqual(await status(), { kind: "off", shared: true, route: "pending" });
  assert.deepEqual(await env("chat-b"), []);
  assert.equal(calls.at(-1).action, "drainShared");
});

test("enabling multiple chats in Settings keeps existing single-chat access visible", async () => {
  const { change, status, shared, legacy } = fixture();
  assert.equal((await legacy("pair")).exitCode, 0);
  shared(true);
  const active = await status();
  assert.equal(active.kind, "live");
  assert.equal(active.value.status, "connected");
  assert.equal(active.singleActive, true);
  assert.match((await legacy("status")).stdout, /connected/);
  await change("off");
  assert.equal((await status()).value.status, "disabled");
});

test("one opt-in setting routes chats through one host and pairs once", async () => {
  const { calls, env, status, legacy, shared } = fixture();
  assert.deepEqual(await env("chat-b"), []);
  shared(true);
  const first = await env("chat-a");
  assert.deepEqual(await env("chat-b"), first);
  assert.equal(JSON.parse(first[1].value)[1], "--bb-codex-remote-shared");
  assert.equal((await legacy("pair")).exitCode, 0);
  assert.deepEqual(await status("chat-b"), { kind: "live", value: { status: "connected" }, shared: true, route: "shared" });
  await env("chat-b");
  assert.deepEqual(calls.at(-1), { action: "sharedEndpoint", remote: true });
  shared(false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.at(-1).action, "drainShared");
  assert.deepEqual(await env("chat-b"), []);
});

test("existing daemon opt-in takes precedence and makes CLI and popup controls read-only", async () => {
  const { existing, shared, env, status, change, legacy, calls } = fixture();
  shared(true);
  existing(true);
  const launch = await env("chat-a");
  assert.equal(JSON.parse(launch[1].value)[1], "--bb-codex-remote-existing");
  assert.deepEqual(await status(), { kind: "existing", status: "connected", route: "shared" });
  for (const command of ["pair", "prepare", "off"]) {
    const result = await legacy(command);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /managed|manages/);
  }
  await assert.rejects(change("enable"), /manages Remote Control/);
  assert.ok(calls.every(({ action }) => action === "existingEndpoint" || action === "existingStatus" || action === "off"));
  existing(false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.at(-1).action, "drainExisting");
});

test("existing daemon unavailable status stays read-only and custom launchers stay intact", async () => {
  const { existing, env, status, calls } = fixture({ existingUnavailable: true, customLauncher: true });
  existing(true);
  assert.deepEqual(await env("chat-a"), []);
  assert.deepEqual(await status(), { kind: "existing", status: "unavailable", route: "dedicated" });
  assert.ok(calls.some(({ action }) => action === "existingStatus"));
  assert.ok(calls.every(({ action }) => action === "existingStatus" || action === "off"));
});

test("unavailable daemon selects the explicit dedicated launcher", async () => {
  const { existing, env, status } = fixture({ existingUnavailable: true });
  existing(true);
  const launch = await env("chat-a");
  assert.deepEqual(JSON.parse(launch[1].value), ["/host/launcher", "--bb-codex-remote-existing-fallback"]);
  assert.deepEqual(await status(), { kind: "existing", status: "unavailable", route: "pending" });
});

test("switching to an existing daemon waits for an in-flight legacy BB pairing before releasing it", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { existing, legacy, env, calls } = fixture({
    beforeSinglePair: () => { entered.resolve(); return release.promise; },
  });
  const pair = legacy("pair");
  await entered.promise;
  existing(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map(({ action }) => action), ["pair"]);
  release.resolve();
  const superseded = await pair;
  assert.equal(superseded.exitCode, 1);
  assert.match(superseded.stderr, /switched to the existing Codex daemon/);
  await env("chat-a");
  assert.ok(calls.some(({ action, token }) => action === "off" && token));
  assert.deepEqual(calls.filter(({ action }) => action === "pair").map(({ action }) => action), ["pair"]);
});

test("an ordinary same-thread send that wins admission cannot use the recovery approval", async () => {
  for (const delivery of ["sent", "queued"]) {
    const f = fixture({ threads: writerFailure(async () => {
      await f.env("chat-a");
      if (delivery === "sent") await f.env("chat-a");
      return { delivery };
    }) });
    f.existing(true);
    await f.recover();
    assert.ok(!f.calls.some(c => c.action === "approveRecovery"));
  }
});
