import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { cloudWatchRequests, DynamoSloStore, gateHeaders } from "../src/slo/aws.ts";
import { requestCounts } from "../src/slo/hono.ts";
import { checkUrl, MemorySloStore, rollup, type Slot, sloJob, slotExpiry, summarize } from "../src/slo/index.ts";
import { logRetention } from "../src/index.ts";

const MIN = 60_000;
const DAY = 1440 * MIN;
const T0 = Date.UTC(2030, 0, 1);
const answers = (...statuses: (number | Error)[]) => {
  const seen: Record<string, string>[] = [];
  const get = (async (_url: string, init: RequestInit) => {
    seen.push(init.headers as Record<string, string>);
    const s = statuses[Math.min(seen.length, statuses.length) - 1];
    if (s instanceof Error) throw s;
    return new Response("x", { status: s });
  }) as unknown as typeof fetch;
  return { get, seen };
};

test("rollup: every tier has the same counts, and running it again writes nothing", async () => {
  const store = new MemorySloStore();
  for (let i = 0; i < 130; i++) await store.write("uptime", "1m", { at: T0 + i * MIN, good: i % 13 === 0 ? 0 : 1, total: 1 });
  await rollup(store, "uptime", T0, T0 + 130 * MIN);
  for (const tier of ["10m", "1h", "1d"] as const) {
    const slots = await store.read("uptime", tier, T0, T0 + DAY);
    assert.equal(slots.length, { "10m": 13, "1h": 3, "1d": 1 }[tier]);
    assert.deepEqual([slots.reduce((n, s) => n + s.good, 0), slots.reduce((n, s) => n + s.total, 0)], [120, 130]);
  }
  const { writes } = store;
  await rollup(store, "uptime", T0 + 125 * MIN, T0 + 130 * MIN);
  assert.equal(store.writes, writes);
});

test("rollup: a late start recounts whole slots, and other SLOs and days are left alone", async () => {
  const store = new MemorySloStore();
  await store.write("a", "1m", { at: T0 - MIN, good: 1, total: 1 });
  for (let i = 0; i < 20; i++) await store.write("a", "1m", { at: T0 + i * MIN, good: 1, total: 1 });
  await store.write("b", "1m", { at: T0, good: 0, total: 5 });
  await rollup(store, "a", T0, T0 + 5 * MIN);
  await rollup(store, "a", T0 + 15 * MIN, T0 + 20 * MIN);
  assert.deepEqual(await store.read("a", "1d", T0 - DAY, T0 + DAY), [{ at: T0, good: 15, total: 15 }]);
  await rollup(store, "a", T0, T0 + 20 * MIN);
  assert.deepEqual(await store.read("a", "1d", T0 - DAY, T0 + DAY), [{ at: T0, good: 20, total: 20 }]);
  assert.deepEqual(await store.read("b", "10m", T0, T0 + DAY), []);
});

test("only the two fine tiers expire", () => {
  assert.equal(slotExpiry("1m", T0), (T0 + MIN + DAY) / 1000);
  assert.equal(slotExpiry("10m", T0), (T0 + 10 * MIN + 7 * DAY) / 1000);
  assert.equal(slotExpiry("1h", T0), undefined);
  assert.equal(slotExpiry("1d", T0), undefined);
});

test("summarize: ratio and error budget over counts, not an average of ratios", () => {
  const s = summarize([{ good: 1, total: 2 }, { good: 1998, total: 1998 }], 0.999);
  assert.equal(s.ratio, 0.9995);
  assert.ok(Math.abs((s.budgetLeft ?? 0) - 0.5) < 1e-9);
  assert.ok((summarize([{ good: 9, total: 10 }], 0.99).budgetLeft ?? 0) < 0);
  assert.deepEqual(summarize([], 0.999), { good: 0, total: 0, ratio: null, budgetLeft: null });
  assert.throws(() => summarize([], 1), /between 0 and 1/);
});

test("checkUrl: one failure is retried, two are down, a lasting 401 is unknown", async () => {
  const run = async (...s: (number | Error)[]) => checkUrl({ url: "https://x.example", fetch: answers(...s).get });
  assert.equal(await run(200), "up");
  assert.equal(await run(503, 200), "up");
  assert.equal(await run(new Error("timeout"), 200), "up");
  assert.equal(await run(503), "down");
  assert.equal(await run(302), "down");
  assert.equal(await run(403), "down");
  assert.equal(await run(new Error("refused")), "down");
  assert.equal(await run(401), "unknown");
});

test("gateHeaders: reads the code once, and again after a 401", async () => {
  const codes = ["old", "new"];
  let reads = 0;
  const headers = gateHeaders("/qa/app/nonprod-gate-token", { send: async () => ({ Parameter: { Value: codes[reads++] } }) });
  await headers(false);
  await headers(false);
  assert.equal(reads, 1);
  const { get, seen } = answers(401, 200);
  assert.equal(await checkUrl({ url: "https://x.example", headers, fetch: get }), "up");
  assert.deepEqual(seen.map((h) => h["x-nonprod-token"]), ["old", "new"]);
});

test("job: counts each minute once, and every tenth run brings in requests and rolls up", async () => {
  const store = new MemorySloStore();
  const asked: number[][] = [];
  const counts = async (from: number, to: number): Promise<Slot[]> => {
    asked.push([from, to]);
    return [{ at: to - MIN, good: 7, total: 8 }];
  };
  const job = sloJob({ store, uptime: { url: "https://x.example", fetch: answers(200).get }, requests: { counts }, log: () => {} });
  for (let i = 0; i <= 10; i++) await job({ time: new Date(T0 + i * MIN).toISOString() });
  await job({ time: new Date(T0 + 10 * MIN).toISOString() }); // a retry
  assert.deepEqual(asked[1], [T0 - 20 * MIN, T0 + 10 * MIN]);
  assert.deepEqual(await store.read("uptime", "1d", T0, T0 + DAY), [{ at: T0, good: 11, total: 11 }]);
  assert.deepEqual(await store.read("requests", "1h", T0, T0 + DAY), [{ at: T0, good: 7, total: 8 }]);
});

test("job: a check that isn't let in counts nothing; a failing step is thrown after the others ran", async () => {
  const lines: string[] = [];
  const locked = new MemorySloStore();
  await sloJob({ store: locked, uptime: { url: "https://x.example", fetch: answers(401).get }, log: (l) => lines.push(l) })({ time: new Date(T0).toISOString() });
  assert.equal(locked.writes, 0);
  assert.match(lines[0], /slo\.unknown/);

  const store = new MemorySloStore();
  const counts = async () => Promise.reject(new Error("throttled"));
  const job = sloJob({ store, uptime: { url: "https://x.example", fetch: answers(500).get }, requests: { counts }, log: () => {} });
  await assert.rejects(job({ time: new Date(T0).toISOString() }), /requests failed/);
  assert.deepEqual(await store.read("uptime", "1h", T0, T0 + DAY), [{ at: T0, good: 0, total: 1 }]);
});

test("requestCounts: 5xx and thrown errors are failures, 4xx isn't, health checks aren't counted", async () => {
  const lines: Record<string, unknown>[] = [];
  const app = new Hono();
  app.use("*", requestCounts({ namespace: "app", stage: "staging", write: (l) => lines.push(JSON.parse(l)) }));
  app.onError((_e, c) => c.text("oops", 500));
  app.get("/api/ok", (c) => c.text("ok"));
  app.get("/api/throws", () => {
    throw new Error("x");
  });
  app.get("/api/health/ready", (c) => c.text("ok"));
  for (const p of ["/api/ok", "/api/throws", "/api/missing", "/api/health/ready"]) await app.request(p);
  assert.deepEqual(lines.map((l) => [l.status, l.Requests, l.RequestFailures]), [[200, 1, 0], [500, 1, 1], [404, 1, 0]]);
  assert.deepEqual((lines[0]._aws as { CloudWatchMetrics: unknown[] }).CloudWatchMetrics, [
    { Namespace: "app", Dimensions: [["Stage"]], Metrics: [{ Name: "Requests", Unit: "Count" }, { Name: "RequestFailures", Unit: "Count" }] },
  ]);
});

test("cloudWatchRequests: joins both metrics by minute, across pages", async () => {
  const pages = [
    { MetricDataResults: [{ Id: "total", Timestamps: [new Date(T0 + MIN), new Date(T0)], Values: [4, 10] }], NextToken: "2" },
    { MetricDataResults: [{ Id: "failed", Timestamps: [new Date(T0)], Values: [1] }] },
  ];
  const counts = cloudWatchRequests({ namespace: "app", stage: "staging", client: { send: async () => pages.shift() } });
  assert.deepEqual(await counts(T0, T0 + 2 * MIN), [{ at: T0, good: 9, total: 10 }, { at: T0 + MIN, good: 4, total: 4 }]);
});

test("DynamoSloStore: half-open range, expiry only on fine tiers, ifAbsent tolerates an existing slot", async () => {
  const sent: { input: Record<string, unknown> }[] = [];
  let fail = "";
  const store = new DynamoSloStore("t", {
    send: async (c) => {
      sent.push(c);
      if (fail) throw Object.assign(new Error(fail), { name: fail });
      return { Items: [{ sk: new Date(T0).toISOString(), good: 1, total: 2 }] };
    },
  });
  assert.deepEqual(await store.read("uptime", "1h", T0, T0 + 60 * MIN), [{ at: T0, good: 1, total: 2 }]);
  assert.deepEqual(sent[0].input.ExpressionAttributeValues, { ":pk": "SLO#uptime#1h", ":from": "2030-01-01T00:00:00.000Z", ":to": "2030-01-01T00:59:59.999Z" });
  await store.write("uptime", "1h", { at: T0, good: 1, total: 2 });
  assert.deepEqual(sent[1].input.Item, { pk: "SLO#uptime#1h", sk: "2030-01-01T00:00:00.000Z", good: 1, total: 2 });
  await store.write("uptime", "1m", { at: T0, good: 1, total: 1 });
  assert.equal((sent[2].input.Item as { expires: number }).expires, slotExpiry("1m", T0));
  fail = "ConditionalCheckFailedException";
  await store.write("uptime", "1m", { at: T0, good: 1, total: 1 }, { ifAbsent: true });
  await assert.rejects(store.write("uptime", "1m", { at: T0, good: 1, total: 1 }));
});

test("logRetention: 90 days in production, 30 elsewhere", () => {
  assert.equal(logRetention("production"), "3 months");
  assert.equal(logRetention("staging"), "1 month");
  assert.equal(logRetention("pr-7"), "1 month");
});
