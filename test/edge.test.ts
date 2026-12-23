import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { applyEdgeNaming, edgeResourceName, nonprodGateHashFromEnv, nonprodGateInjection } from "../src/index.ts";

test("edge names carry the app-stage prefix and fit CloudFront's limit", () => {
  assert.equal(edgeResourceName("donut-nook", "staging", "RouterKvStore"), "donut-nook-staging-RouterKvStore");
  assert.equal(edgeResourceName("a", "pr-7", "x.y z"), "a-pr-7-x-y-z");
  const long = edgeResourceName("donut-nook", "staging", "A".repeat(80));
  assert.equal(long.length, 64);
  assert.ok(long.startsWith("donut-nook-staging-"));
  assert.notEqual(long, edgeResourceName("donut-nook", "staging", `${"A".repeat(79)}B`));
});

test("applyEdgeNaming names Functions and KeyValueStores; keeps only names with the app-stage prefix", () => {
  const cbs = new Map<unknown, (args: { name?: string }, opts: unknown, name: string) => void>();
  const Fn = class {};
  const Kvs = class {};
  const Cp = class {};
  applyEdgeNaming({
    transform: (r, cb) => cbs.set(r, cb),
    cloudfront: { Function: Fn, KeyValueStore: Kvs, CachePolicy: Cp },
    app: "donut-nook",
    stage: "staging",
  });
  const a: { name?: string } = {};
  cbs.get(Fn)?.(a, {}, "RouterFn");
  assert.equal(a.name, "donut-nook-staging-RouterFn");
  const b = { name: "donut-nook-staging-explicit" };
  cbs.get(Kvs)?.(b, {}, "Kv");
  assert.equal(b.name, "donut-nook-staging-explicit");
  // SST's own truncated name (Router redirects): replaced, so the deploy role's prefix scoping covers it.
  const d = { name: "don-staging-EdgeCdnRedirectCloudfrontFunctionRequest-kfrzhbno" };
  cbs.get(Fn)?.(d, {}, "EdgeCdnRedirectCloudfrontFunctionRequest");
  assert.equal(d.name, "donut-nook-staging-EdgeCdnRedirectCloudfrontFunctionRequest");
  // Another app's or stage's prefix is not ours either.
  const e = { name: "donut-nook-production-Fn" };
  cbs.get(Fn)?.(e, {}, "Fn");
  assert.equal(e.name, "donut-nook-staging-Fn");
  // An Output can't be inspected: left alone.
  const out = {};
  const f = { name: out };
  cbs.get(Fn)?.(f as unknown as { name?: string }, {}, "Fn");
  assert.equal(f.name, out);
  const c: { name?: string } = {};
  cbs.get(Cp)?.(c, {}, "EdgeServerCachePolicy");
  assert.equal(c.name, "donut-nook-staging-EdgeServerCachePolicy");
});

// Runs the generated code the way CloudFront does: inside the viewer-request handler.
function gate(token: string) {
  const hash = createHash("sha256").update(token).digest("hex");
  const body = `${nonprodGateInjection(hash)}\nreturn event.request;`;
  const fn = new Function("event", "require", body) as (e: unknown, r: NodeRequire) => {
    statusCode?: number;
    headers: Record<string, { value: string }>;
  };
  const require = createRequire(import.meta.url);
  return (headers: Record<string, { value: string }>) => fn({ request: { headers } }, require);
}

test("gate: no or wrong token is 401 with a Basic challenge", () => {
  const run = gate(randomBytes(32).toString("hex"));
  const cases: Record<string, { value: string }>[] = [{}, { "x-nonprod-token": { value: "nope" } }, { authorization: { value: `Basic ${btoa("u:nope")}` } }];
  for (const headers of cases) {
    const res = run(headers);
    assert.equal(res.statusCode, 401);
    assert.match(res.headers["www-authenticate"].value, /^Basic /);
  }
});

test("gate: right token via Basic or header passes and the credential is stripped", () => {
  const token = randomBytes(32).toString("hex");
  const run = gate(token);
  const viaBasic = run({ authorization: { value: `Basic ${btoa(`anyone:${token}`)}` }, host: { value: "h" } });
  assert.equal(viaBasic.statusCode, undefined);
  assert.deepEqual(Object.keys(viaBasic.headers), ["host"]);
  const viaHeader = run({ "x-nonprod-token": { value: token } });
  assert.equal(viaHeader.statusCode, undefined);
  assert.deepEqual(Object.keys(viaHeader.headers), []);
});

test("gate rejects a hash that is not 64 lowercase hex", () => {
  assert.throws(() => nonprodGateInjection("ABC"), /64 lowercase hex/);
});

test("nonprodGateHashFromEnv returns the exported hash and refuses a missing or malformed one", () => {
  const hash = createHash("sha256").update("code").digest("hex");
  assert.equal(nonprodGateHashFromEnv({ NONPROD_GATE_TOKEN_SHA256: hash }), hash);
  assert.throws(() => nonprodGateHashFromEnv({}), /NONPROD_GATE_TOKEN_SHA256 isn't set/);
  assert.throws(() => nonprodGateHashFromEnv({ NONPROD_GATE_TOKEN_SHA256: "code" }), /isn't set/);
  // The removal placeholder is accepted (it matches no code), so a gated stage can still be removed.
  assert.equal(nonprodGateHashFromEnv({ NONPROD_GATE_TOKEN_SHA256: "0".repeat(64) }), "0".repeat(64));
});

// The timed gate, run as in an SST Router's function: async, with `cf` imported.
function timedGate(token: string, now: number, until?: string) {
  const hash = createHash("sha256").update(token).digest("hex");
  const AsyncFunction = (async () => {}).constructor as FunctionConstructor;
  const fn = new AsyncFunction("event", "require", "cf", "Date", `${nonprodGateInjection(hash, { timedGateOff: true })}\nreturn event.request;`);
  let reads = 0;
  const cf = {
    kvs: () => ({
      get: async (key: string) => {
        reads++;
        if (key !== "gate-off-until" || until === undefined) throw new Error("KeyNotFound");
        return until;
      },
    }),
  };
  const run = async (headers: Record<string, { value: string }>) =>
    (await fn({ request: { headers } }, createRequire(import.meta.url), cf, { now: () => now })) as { statusCode?: number; headers: Record<string, unknown> };
  return { run, reads: () => reads };
}

test("timed gate: open until the end time, then shut, and shut without one", async () => {
  const now = Date.UTC(2030, 0, 1);
  const status = async (until?: string) => (await timedGate("t", now, until).run({})).statusCode;
  assert.equal(await status(String(now + 1)), undefined);
  assert.equal(await status(String(now + 240 * 60_000)), undefined);
  for (const shut of [undefined, String(now), String(now - 1), "0", "", "soon"]) assert.equal(await status(shut), 401, String(shut));
});

test("timed gate: an end time beyond the longest window is ignored", async () => {
  const now = Date.UTC(2030, 0, 1);
  assert.equal((await timedGate("t", now, String(now + 242 * 60_000)).run({})).statusCode, 401);
});

test("timed gate: open, a wrong credential passes and is stripped; the right token never reads the store", async () => {
  const now = Date.UTC(2030, 0, 1);
  const open = await timedGate("t", now, String(now + 60_000)).run({ authorization: { value: `Basic ${btoa("u:old")}` }, "x-nonprod-token": { value: "old" } });
  assert.deepEqual([open.statusCode, open.headers], [undefined, {}]);
  const g = timedGate("t", now);
  assert.equal((await g.run({ "x-nonprod-token": { value: "t" } })).statusCode, undefined);
  assert.equal(g.reads(), 0);
});

test("timed gate: awaits into a variable, the form CloudFront documents", () => {
  assert.doesNotMatch(nonprodGateInjection("0".repeat(64), { timedGateOff: true }), /\([^)]*\bawait\b/);
});

test("the gate opens on a timer only when asked for, and stays small", () => {
  assert.doesNotMatch(nonprodGateInjection("0".repeat(64)), /kvs/);
  // An SST 4.17 Router's own function code takes about 8,900 of CloudFront's 10,240 bytes.
  assert.ok(nonprodGateInjection("0".repeat(64), { timedGateOff: true }).length < 950);
});
