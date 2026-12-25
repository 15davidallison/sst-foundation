import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { cloudWatchRequests, DynamoSloStore, gateHeaders } from "../src/slo/aws.ts";
import { requestCounts } from "../src/slo/hono.ts";
import { checkUrl, MemorySloStore, rollup, type Slot, sloJob, slotExpiry, summarize, urlCheck } from "../src/slo/index.ts";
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

test("rollup: a range inside slots recounts them whole, and other SLOs and days are left alone", async () => {
  const store = new MemorySloStore();
  await store.write("a", "1m", { at: T0 - MIN, good: 1, total: 1 });
  for (let i = 0; i < 20; i++) await store.write("a", "1m", { at: T0 + i * MIN, good: 1, total: 1 });
  await store.write("b", "1m", { at: T0, good: 0, total: 5 });
  await rollup(store, "a", T0, T0 + 5 * MIN);
  await rollup(store, "a", T0 + 15 * MIN, T0 + 20 * MIN);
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
  const s = summarize([{ good: 1, total: 2 }, { good: 1998, total: 1998 }], 0.999, { expected: 4000 });
  assert.equal(s.coverage, 0.5);
  assert.equal(s.ratio, 0.9995);
  assert.ok(Math.abs((s.budgetLeft ?? 0) - 0.5) < 1e-9);
  assert.ok((summarize([{ good: 9, total: 10 }], 0.99).budgetLeft ?? 0) < 0);
  assert.deepEqual(summarize([], 0.999), { good: 0, total: 0, ratio: null, budgetLeft: null, coverage: null });
  assert.throws(() => summarize([], 1), /between 0 and 1/);
});

test("checkUrl: one failure is retried, two are down, a lasting 401 is unknown only behind a gate", async () => {
  const run = async (...s: (number | Error)[]) => checkUrl({ url: "https://x.example", fetch: answers(...s).get });
  assert.equal(await run(200), "up");
  assert.equal(await run(503, 200), "up");
  assert.equal(await run(new Error("timeout"), 200), "up");
  assert.equal(await run(503), "down");
  assert.equal(await run(302), "down");
  assert.equal(await run(403), "down");
  assert.equal(await run(new Error("refused")), "down");
  assert.equal(await run(401), "down"); // nothing in front of the app, so the app said it
  const gated = async (...s: (number | Error)[]) => checkUrl({ url: "https://x.example", headers: async () => ({}), fetch: answers(...s).get });
  assert.equal(await gated(401), "unknown");
  assert.equal(await gated(401, 503, 200), "up"); // re-reading the headers doesn't use up a try
  assert.equal(await gated(401, 503), "down");
});

test("a missing setting throws at startup instead of reading as downtime or no data", () => {
  assert.throws(() => urlCheck({ url: "" }), /absolute http/);
  assert.throws(() => urlCheck({ url: "x.example/health" }), /absolute http/);
  assert.throws(() => new DynamoSloStore("", { db: { send: async () => ({}) } }), /no table/);
  assert.throws(() => cloudWatchRequests({ namespace: "app", stage: "", client: { send: async () => ({}) } }), /required/);
  assert.equal(gateHeaders(""), undefined);
  const store = new MemorySloStore();
  assert.throws(() => sloJob({ store, slos: {} }), /no SLOs/);
  assert.throws(() => sloJob({ store, slos: { "a#1h": { counts: async () => [] } } }), /SLO name/);
});

test("keep: an app's own retention, refused when it's too short to roll up", async () => {
  const slos = { requests: { counts: async () => [] } };
  const store = new MemorySloStore({ keep: { "1m": 14, "1d": 400 } });
  assert.deepEqual(store.keep, { "1m": 14, "10m": 7, "1h": "forever", "1d": 400 });
  assert.equal(slotExpiry("1m", T0, store.keep), (T0 + MIN + 14 * DAY) / 1000);
  sloJob({ store, slos, lookbackMinutes: 5 * 1440 });
  assert.throws(() => sloJob({ store: new MemorySloStore(), slos, lookbackMinutes: 1440 }), /1m slots are kept 1 day/);
  assert.throws(() => sloJob({ store: new MemorySloStore({ keep: { "1h": 1 } }), slos }), /1h slots are kept 1 day/);
  assert.throws(() => new MemorySloStore({ keep: { "1m": 0.5 } }), /whole days/);
});

test("rollup: a slot whose finer slots may have expired is left alone", async () => {
  const store = new MemorySloStore();
  await store.write("a", "10m", { at: T0, good: 10, total: 10 });
  for (let i = 5; i < 20; i++) await store.write("a", "1m", { at: T0 + i * MIN, good: 1, total: 1 });
  await rollup(store, "a", T0, T0 + 20 * MIN, T0 + DAY + 5 * MIN + 1);
  assert.deepEqual((await store.read("a", "10m", T0, T0 + DAY)).map((s) => s.total), [10, 10]);
});

test("job: replaying an old run changes nothing", async () => {
  const store = new MemorySloStore();
  let clock = T0;
  const job = sloJob({ store, slos: { uptime: urlCheck({ url: "https://x.example", fetch: answers(200).get }) }, now: () => clock, log: () => {} });
  const run = (i: number) => job({ time: new Date(T0 + i * MIN).toISOString() });
  for (let i = 0; i <= 300; i++) {
    clock = T0 + i * MIN;
    await run(i);
  }
  const { writes } = store;
  await run(30);
  assert.equal(store.writes, writes);
  assert.deepEqual((await store.read("uptime", "1h", T0, T0 + DAY)).map((s) => s.total), [60, 60, 60, 60, 60, 1]);
});

test("job: a run that comes late makes no check, so an outage isn't recorded as uptime", async () => {
  const store = new MemorySloStore();
  const lines: string[] = [];
  const { get, seen } = answers(200);
  const job = sloJob({ store, slos: { uptime: urlCheck({ url: "https://x.example", fetch: get }) }, now: () => T0 + 45 * MIN, log: (l) => lines.push(l) });
  await job({ time: new Date(T0 + MIN).toISOString() });
  assert.deepEqual([seen.length, store.writes], [0, 0]);
  assert.match(lines[0], /slo\.late/);
});

test("job: counts missed during an interruption are read once it's over", async () => {
  const store = new MemorySloStore();
  let broken = false;
  const counts = async (from: number, to: number): Promise<Slot[]> => {
    if (broken) throw new Error("throttled");
    return Array.from({ length: (to - from) / MIN }, (_, i) => ({ at: from + i * MIN, good: 1, total: 1 })).filter((s) => s.at >= T0);
  };
  const job = sloJob({ store, slos: { requests: { counts } }, log: () => {} });
  for (let i = 0; i <= 240; i += 10) {
    broken = i >= 20 && i < 140;
    await job({ time: new Date(T0 + i * MIN).toISOString() }).catch(() => {});
  }
  assert.deepEqual((await store.read("requests", "1h", T0, T0 + DAY)).map((s) => s.total), [60, 60, 60, 60]);
});

test("gateHeaders: reads the code once, and again after a 401", async () => {
  const codes = ["old", "new"];
  let reads = 0;
  const headers = gateHeaders("/qa/app/nonprod-gate-token", { send: async () => ({ Parameter: { Value: codes[reads++] } }) });
  await headers?.(false);
  await headers?.(false);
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
  const job = sloJob({ store, slos: { uptime: urlCheck({ url: "https://x.example", fetch: answers(200).get }), requests: { counts } }, log: () => {} });
  for (let i = 0; i <= 10; i++) await job({ time: new Date(T0 + i * MIN).toISOString() });
  await job({ time: new Date(T0 + 10 * MIN).toISOString() }); // a retry
  assert.deepEqual(asked[1], [T0 - 170 * MIN, T0 + 10 * MIN]);
  assert.deepEqual(await store.read("uptime", "1d", T0, T0 + DAY), [{ at: T0, good: 11, total: 11 }]);
  assert.deepEqual(await store.read("requests", "1h", T0, T0 + DAY), [{ at: T0, good: 7, total: 8 }]);
});

test("job: a check that isn't let in counts nothing; a failing step is thrown after the others ran", async () => {
  const lines: string[] = [];
  const locked = new MemorySloStore();
  await sloJob({ store: locked, slos: { uptime: urlCheck({ url: "https://x.example", headers: async () => ({}), fetch: answers(401).get }) }, log: (l) => lines.push(l) })({ time: new Date(T0).toISOString() });
  assert.equal(locked.writes, 0);
  assert.match(lines[0], /slo\.unknown/);

  const store = new MemorySloStore();
  const counts = async () => Promise.reject(new Error("throttled"));
  const job = sloJob({ store, slos: { uptime: urlCheck({ url: "https://x.example", fetch: answers(500).get }), requests: { counts } }, log: () => {} });
  await assert.rejects(job({ time: new Date(T0).toISOString() }), /requests counts failed/);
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

test("requestCounts: an ignore pattern with a g flag leaves out every match", async () => {
  const lines: string[] = [];
  const app = new Hono();
  app.use("*", requestCounts({ namespace: "app", stage: "staging", ignore: /\/ping/g, write: (l) => lines.push(l) }));
  for (let i = 0; i < 4; i++) await app.request("/ping");
  assert.equal(lines.length, 0);
});

test("cloudWatchRequests: joins both metrics by minute, across pages; a minute with only one is left out", async () => {
  const pages = [
    { MetricDataResults: [{ Id: "total", StatusCode: "PartialData", Timestamps: [new Date(T0 + MIN), new Date(T0)], Values: [4, 10] }], NextToken: "2" },
    {
      MetricDataResults: [
        { Id: "total", StatusCode: "Complete", Timestamps: [new Date(T0 + 2 * MIN)], Values: [5] },
        { Id: "failed", StatusCode: "Complete", Timestamps: [new Date(T0), new Date(T0 + 2 * MIN)], Values: [1, 0] },
      ],
    },
  ];
  const { counts } = cloudWatchRequests({ namespace: "app", stage: "staging", client: { send: async () => pages.shift() } });
  assert.deepEqual(await counts(T0, T0 + 3 * MIN), [{ at: T0, good: 9, total: 10 }, { at: T0 + 2 * MIN, good: 5, total: 5 }]);
});

test("cloudWatchRequests: an incomplete answer throws", async () => {
  const total = { Id: "total", StatusCode: "Complete", Timestamps: [new Date(T0)], Values: [100] };
  for (const MetricDataResults of [[total], [total, { Id: "failed", StatusCode: "InternalError" }]]) {
    const { counts } = cloudWatchRequests({ namespace: "app", stage: "staging", client: { send: async () => ({ MetricDataResults }) } });
    await assert.rejects(counts(T0, T0 + MIN), /incomplete answer for "failed"/);
  }
});

test("DynamoSloStore: half-open range, expiry only on fine tiers, ifAbsent tolerates an existing slot", async () => {
  const sent: { input: Record<string, unknown> }[] = [];
  let fail = "";
  const store = new DynamoSloStore("t", {
    keep: { "1m": 3 },
    db: {
      send: async (c) => {
        sent.push(c);
        if (fail) throw Object.assign(new Error(fail), { name: fail });
        return { Items: [{ sk: new Date(T0).toISOString(), good: 1, total: 2 }] };
      },
    },
  });
  assert.deepEqual(await store.read("uptime", "1h", T0, T0 + 60 * MIN), [{ at: T0, good: 1, total: 2 }]);
  assert.deepEqual(sent[0].input.ExpressionAttributeValues, { ":pk": "SLO#uptime#1h", ":from": "2030-01-01T00:00:00.000Z", ":to": "2030-01-01T00:59:59.999Z" });
  await store.write("uptime", "1h", { at: T0, good: 1, total: 2 });
  assert.deepEqual(sent[1].input.Item, { pk: "SLO#uptime#1h", sk: "2030-01-01T00:00:00.000Z", good: 1, total: 2 });
  await store.write("uptime", "1m", { at: T0, good: 1, total: 1 });
  assert.equal((sent[2].input.Item as { expires: number }).expires, (T0 + MIN + 3 * DAY) / 1000);
  fail = "ConditionalCheckFailedException";
  await store.write("uptime", "1m", { at: T0, good: 1, total: 1 }, { ifAbsent: true });
  await assert.rejects(store.write("uptime", "1m", { at: T0, good: 1, total: 1 }));
});

test("logRetention: 90 days in production, 30 elsewhere", () => {
  assert.equal(logRetention("production"), "3 months");
  assert.equal(logRetention("staging"), "1 month");
  assert.equal(logRetention("pr-7"), "1 month");
  const own: "1 year" | "1 week" = logRetention("production", { production: "1 year", nonprod: "1 week" });
  assert.equal(own, "1 year");
  assert.equal(logRetention("staging", { production: "1 year" }), "1 month");
});

test("logRetention fits SST's retention option, and a value SST doesn't have is a type error", () => {
  // The shape of `logging.retention` on sst.aws.Function: Pulumi's Input over a union of names.
  type Output<T> = { apply<U>(f: (t: T) => U): Output<U> };
  type Input<T> = T | Promise<T> | Output<T>;
  type Args = { logging?: Input<{ retention?: Input<"1 week" | "1 month" | "3 months" | "1 year"> }> };
  const all: Args[] = [
    { logging: { retention: logRetention("staging") } },
    { logging: { retention: logRetention("staging", { production: "1 year" }) } },
    { logging: { retention: logRetention("staging", { nonprod: "1 week" }) } },
    // @ts-expect-error not one of SST's values
    { logging: { retention: logRetention("staging", { production: "1 yeer" }) } },
  ];
  assert.equal(all.length, 4);
});
