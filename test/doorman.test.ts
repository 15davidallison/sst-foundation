import assert from "node:assert/strict";
import { test } from "node:test";

// The doorman subpaths re-export the pinned doorman release: each one loads and has its main exports.
test("doorman subpaths re-export doorman", async () => {
  const core = await import("../src/doorman/index.ts");
  assert.equal(typeof core.createDoorman, "function");
  assert.equal(typeof core.twilioVerify, "function");
  assert.equal(typeof core.fixedCode, "function");
  assert.equal((await import("../src/doorman/hono.ts")).doormanHono.name, "doormanHono");
  assert.equal(typeof (await import("../src/doorman/hono.ts")).cloudFrontViewerIp, "function");
  assert.deepEqual((await import("../src/doorman/dynamo.ts")).doormanTable.primaryIndex, { hashKey: "pk", rangeKey: "sk" });
  assert.equal(typeof (await import("../src/doorman/client.ts")).doormanClient, "function");
  assert.equal(typeof (await import("../src/doorman/react.ts")).useSignIn, "function");
});

test("a doorman built through sst-foundation signs in with test sign-in", async () => {
  const { createDoorman, fixedCode, MemoryStore } = await import("../src/doorman/index.ts");
  const d = createDoorman({
    store: new MemoryStore(),
    codes: fixedCode("123456"),
    testSignIn: true,
    roles: { staff: ["menu.edit"] },
    admins: ["+12025550100"],
    minSignInMs: 0,
    log: () => {},
  });
  const r = await d.checkSignIn("+12025550100", "123456", "192.0.2.1");
  assert.ok(r.ok && r.principal.roles.includes("admin"));
});
