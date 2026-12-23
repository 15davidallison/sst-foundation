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

// doorman 0.3.0: a real code provider needs the consent notice, and code requests must name its version.
test("doorman 0.3.0's consent records come through", async () => {
  const { CodeProviderError, createDoorman, MemoryStore } = await import("../src/doorman/index.ts");
  const sent: string[] = [];
  const codes = {
    kind: "real" as const,
    send: async (phone: string) => {
      sent.push(phone);
      return { ref: "VE0001" };
    },
    check: async () => false,
  };
  const base = { codes, roles: { staff: ["menu.edit"] }, admins: ["+12025550100"], minSignInMs: 0, log: () => {} };
  assert.throws(() => createDoorman({ ...base, store: new MemoryStore() }), /consent/);
  const store = new MemoryStore();
  const consent = { version: "2026-12-20", notice: "Message and data rates may apply. Terms and Privacy Policy", termsUrl: "/terms" };
  const d = createDoorman({ ...base, store, consent });
  assert.deepEqual(await d.startSignIn("+12025550100", "192.0.2.1"), { ok: false, error: "consent_required" });
  assert.deepEqual(await d.startSignIn("+12025550100", "192.0.2.1", { consentVersion: consent.version }), { ok: true });
  assert.deepEqual(sent, ["+12025550100"]);
  const [record] = await store.query("CONSENT#+12025550100");
  assert.equal(record?.type, "opt_in");
  assert.equal(record?.providerRef, "VE0001");
  assert.equal(new CodeProviderError("opted_out", "refused", true).reason, "opted_out");
});

// doorman 0.3.1: people change their own name, and names are unique, printable ASCII.
test("doorman 0.3.1's own-name changes and unique names come through", async () => {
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
  assert.ok(r.ok);
  assert.equal(r.principal.name, "Admin");
  assert.equal((await d.updateProfile(r.principal, { name: "Dana" })).name, "Dana");
  await assert.rejects(d.addPerson(r.principal, { phone: "+12025550101", name: "dana", roles: ["staff"] }), { code: "conflict" });
  await assert.rejects(d.updateProfile(r.principal, { name: "Dané" }), { code: "invalid" });
  assert.equal(typeof (await import("../src/doorman/client.ts")).doormanClient("/api/auth").updateMe, "function");
});

// doorman 0.3.2: pairing devices has its own permission, which doorman.team includes.
test("doorman 0.3.2's pairing permission comes through", async () => {
  const { createDoorman, fixedCode, MemoryStore, PAIR_PERMISSION } = await import("../src/doorman/index.ts");
  assert.equal(PAIR_PERMISSION, "doorman.pair");
  const d = createDoorman({
    store: new MemoryStore(),
    codes: fixedCode("123456"),
    testSignIn: true,
    roles: { staff: [PAIR_PERMISSION, "orders.view"], tablet: ["orders.view"], owner: ["doorman.team"] },
    log: () => {},
    minSignInMs: 0,
  });
  const { principal: staff } = await d.createTestPrincipal({ name: "Staff", roles: ["staff"] });
  const { principal: owner } = await d.createTestPrincipal({ name: "Owner", roles: ["owner"] });
  assert.ok(d.can(owner, PAIR_PERMISSION));
  const { code } = await d.startPairing("192.0.2.1");
  assert.equal((await d.approvePairing(staff, code, { name: "Tablet", roles: ["tablet"] })).pairedBy, staff.id);
  await assert.rejects(d.listTeam(staff), { code: "forbidden" });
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

// doorman 0.3.3: test stages use the fixed code except while the table's setting turns real sign-in on. The item and
// attribute are what the sign-in-window action writes.
test("doorman 0.3.3's timed real sign-in comes through", async () => {
  const { createDoorman, fixedCode, MemoryStore } = await import("../src/doorman/index.ts");
  let t = Date.UTC(2030, 0, 1);
  const store = new MemoryStore(() => t);
  const real = { kind: "real" as const, send: async () => {}, check: async (_phone: string, code: string) => code === "808080" };
  const d = createDoorman({
    store,
    codes: real,
    testCodes: fixedCode("123456"),
    testSignIn: true,
    consent: { version: "2026-12-20", notice: "Message and data rates may apply. Terms and Privacy Policy", termsUrl: "/terms" },
    roles: { staff: ["menu.edit"] },
    admins: ["+12025550100"],
    minSignInMs: 0,
    now: () => t,
    log: () => {},
  });
  const works = async (code: string) => (await d.checkSignIn("+12025550100", code, "192.0.2.1")).ok;
  assert.deepEqual([await works("123456"), await works("808080")], [true, false]);
  await store.put({ pk: "SETTINGS", sk: "signin", realSignInUntil: t + 900_000 });
  t += 10_000;
  assert.deepEqual([await works("123456"), await works("808080")], [false, true]);
  t += 900_000;
  assert.deepEqual([await works("123456"), await works("808080")], [true, false]);
});
