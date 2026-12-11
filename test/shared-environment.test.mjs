import assert from "node:assert/strict";
import { test } from "node:test";
import { environmentFingerprint, sharedEnvironment, withSharedShellContext } from "../shared-environment.ts";

test("per-thread BB credentials stay out of shared Codex launches", () => {
  const host = { PATH: "/usr/bin", CODEX_HOME: "/test/codex" };
  for (const token of ["synthetic-token-a", "synthetic-token-b"]) {
    const client = { ...host, BB_THREAD_TOKEN: token };
    assert.equal(environmentFingerprint(client), environmentFingerprint(host));
    assert.deepEqual(sharedEnvironment(client), host);
    const request = withSharedShellContext('{"method":"thread/start","params":{}}', client);
    assert.equal(request.includes(token), false);
  }
  assert.notEqual(environmentFingerprint({ ...host, CODEX_HOME: "/other/codex" }), environmentFingerprint(host));
});
