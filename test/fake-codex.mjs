import { createInterface } from "node:readline";
import assert from "node:assert/strict";

if (process.env.BB_TEST_EXPECT_REMOTE_DISABLED) assert.equal(process.env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED, "1");

let status = "disabled";
let hasThread = false;
let failPairing = true;
function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  switch (method) {
    case "initialize":
      result = { userAgent: "codex/0.174.0" };
      break;
    case "thread/start":
      hasThread = true;
      result = { thread: { id: "native-thread" } };
      break;
    case "skills/extraRoots/set":
      result = {};
      break;
    case "thread/loaded/list":
      assert.deepEqual(params, {});
      result = { data: hasThread ? ["native-thread"] : [] };
      break;
    case "remoteControl/enable":
      assert.deepEqual(params, { ephemeral: true });
      status = "connected";
      result = { status };
      break;
    case "remoteControl/disable":
      assert.deepEqual(params, { ephemeral: true });
      status = "disabled";
      result = { status };
      break;
    case "remoteControl/status/read":
      result = { status };
      break;
    case "remoteControl/pairing/start":
      assert.deepEqual(params, { manualCode: true });
      assert.equal(status, "connected");
      if (failPairing) {
        failPairing = false;
        send({ id, error: { code: -32000, message: "Pairing unavailable" } });
        continue;
      }
      result = { manualPairingCode: "TEST-CODE", pairingCode: "never-forward", expiresAt: 2000000000 };
      break;
    default:
      throw new Error(`Unexpected method ${method}`);
  }
  send({ id, result });
}
