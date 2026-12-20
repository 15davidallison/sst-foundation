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

// doorman 0.2.0: managed roles and linked identities reach apps through the same subpaths.
test("doorman 0.2.0's managed roles and linked identities come through", async () => {
  const core = await import("../src/doorman/index.ts");
  assert.equal(core.ROLES_VIEW_PERMISSION, "doorman.roles.view");
  assert.equal(core.ROLES_EDIT_PERMISSION, "doorman.roles.edit");
  const d = core.createDoorman({
    store: new core.MemoryStore(),
    codes: core.fixedCode("123456"),
    testSignIn: true,
    roles: { viewer: ["apps.view"] },
    permissions: { "apps.view": "See the applications" },
    log: () => {},
    minSignInMs: 0,
  });
  assert.equal(d.managedRoles, true);
  assert.equal(typeof d.signInWith, "function");
  assert.equal(typeof d.linkIdentity, "function");
  assert.deepEqual(await d.signInWith("github", "12345"), { ok: false, error: "unknown_identity" });
  assert.equal(typeof (await import("../src/doorman/react.ts")).useRoles, "function");
  assert.equal(typeof (await import("../src/doorman/client.ts")).doormanClient("/api/auth").roles.list, "function");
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
