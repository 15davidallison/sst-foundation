// SLO history an app keeps in its own account: good and total counts per time slot, in four tiers, so any window (a week,
// a year, year over year) is a sum. No AWS SDK here; the DynamoDB, CloudWatch and SSM parts are in ./aws.ts.
// See docs/usage.md, "SLO history".

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export type Tier = "1m" | "10m" | "1h" | "1d";

/** Slot length and how long a slot is kept. No `keepMs`: kept for good. */
export const TIERS: Record<Tier, { ms: number; keepMs?: number }> = {
  "1m": { ms: MINUTE, keepMs: DAY },
  "10m": { ms: 10 * MINUTE, keepMs: 7 * DAY },
  "1h": { ms: HOUR },
  "1d": { ms: DAY },
};

/** Counts for one slot. `at` is its start (ms epoch, UTC slots). A slot nothing was counted in has no entry. */
export interface Slot {
  at: number;
  good: number;
  total: number;
}

export interface SloStore {
  /** Slots with from <= at < to, oldest first. */
  read(slo: string, tier: Tier, from: number, to: number): Promise<Slot[]>;
  /** With ifAbsent, leaves a slot that's already there alone. */
  write(slo: string, tier: Tier, slot: Slot, opts?: { ifAbsent?: boolean }): Promise<void>;
}

/** Table shape for `sst.aws.Dynamo`. */
export const sloTable = {
  fields: { pk: "string", sk: "string" },
  primaryIndex: { hashKey: "pk", rangeKey: "sk" },
  ttl: "expires",
} as const;

export const slotStart = (at: number, tier: Tier) => Math.floor(at / TIERS[tier].ms) * TIERS[tier].ms;

/** The table's key for a slot: `SLO#uptime#1h`, `2030-01-01T10:00:00.000Z`. */
export const slotKey = (slo: string, tier: Tier, at: number) => ({ pk: `SLO#${slo}#${tier}`, sk: new Date(at).toISOString() });

/** When a slot expires (epoch seconds, for the table's TTL), or undefined for a tier that's kept. */
export function slotExpiry(tier: Tier, at: number): number | undefined {
  const { ms, keepMs } = TIERS[tier];
  return keepMs === undefined ? undefined : Math.floor((at + ms + keepMs) / 1000);
}

/** Writes the slots that are new or whose counts changed. */
export async function writeChanged(store: SloStore, slo: string, tier: Tier, slots: Slot[]): Promise<void> {
  if (slots.length === 0) return;
  const at = slots.map((s) => s.at);
  const existing = new Map((await store.read(slo, tier, Math.min(...at), Math.max(...at) + 1)).map((s) => [s.at, s]));
  for (const s of slots) {
    const old = existing.get(s.at);
    if (old?.good !== s.good || old?.total !== s.total) await store.write(slo, tier, s);
  }
}

const STEPS: [fine: Tier, coarse: Tier][] = [
  ["1m", "10m"],
  ["10m", "1h"],
  ["1h", "1d"],
];

/**
 * Recounts every coarser slot that overlaps [from, to) from the next finer tier. Slots are set, never added to, so a
 * repeated or late run gives the same counts. `from` may go back as far as the minute slots do (TIERS).
 */
export async function rollup(store: SloStore, slo: string, from: number, to: number): Promise<void> {
  for (const [fine, coarse] of STEPS) {
    const sums = new Map<number, Slot>();
    for (const s of await store.read(slo, fine, slotStart(from, coarse), to)) {
      const at = slotStart(s.at, coarse);
      const sum = sums.get(at) ?? { at, good: 0, total: 0 };
      sums.set(at, { at, good: sum.good + s.good, total: sum.total + s.total });
    }
    await writeChanged(store, slo, coarse, [...sums.values()]);
  }
}

export interface SloSummary {
  good: number;
  total: number;
  /** good / total, or null when nothing was counted. */
  ratio: number | null;
  /** Share of the error budget left: 1 untouched, 0 spent, negative overspent. Null when nothing was counted. */
  budgetLeft: number | null;
}

/** Any window's result, from its slots of one tier. `target` is a ratio below 1, e.g. 0.999. */
export function summarize(slots: Pick<Slot, "good" | "total">[], target: number): SloSummary {
  if (!(target > 0 && target < 1)) throw new Error(`summarize: target must be between 0 and 1, got ${target}`);
  const good = slots.reduce((n, s) => n + s.good, 0);
  const total = slots.reduce((n, s) => n + s.total, 0);
  if (total === 0) return { good, total, ratio: null, budgetLeft: null };
  return { good, total, ratio: good / total, budgetLeft: 1 - (total - good) / (total * (1 - target)) };
}

/** Slots in memory, for tests and local runs. */
export class MemorySloStore implements SloStore {
  private slots = new Map<string, Slot>();
  writes = 0;
  async read(slo: string, tier: Tier, from: number, to: number) {
    const { pk } = slotKey(slo, tier, 0);
    return [...this.slots]
      .filter(([k, s]) => k.startsWith(`${pk}|`) && s.at >= from && s.at < to)
      .map(([, s]) => ({ ...s }))
      .sort((a, b) => a.at - b.at);
  }
  async write(slo: string, tier: Tier, slot: Slot, opts?: { ifAbsent?: boolean }) {
    const { pk, sk } = slotKey(slo, tier, slot.at);
    if (opts?.ifAbsent && this.slots.has(`${pk}|${sk}`)) return;
    this.writes++;
    this.slots.set(`${pk}|${sk}`, { ...slot });
  }
}

export type CheckResult = "up" | "down" | "unknown";

export interface CheckOptions {
  url: string;
  /** Request headers, e.g. a gate code. Called with `fresh` after a 401, to re-read a value that may have rotated. */
  headers?: (fresh: boolean) => Promise<Record<string, string>>;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * Up on a 2xx, down when two tries in a row fail. A 401 that survives fresh headers is "unknown": the check wasn't let
 * in, which says nothing about the app.
 */
export async function checkUrl({ url, headers, timeoutMs = 5000, fetch: get = fetch }: CheckOptions): Promise<CheckResult> {
  let result: CheckResult = "down";
  let fresh = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const h: Record<string, string> = (await headers?.(fresh)) ?? {}; // outside the try: failing to read them isn't the app being down
    try {
      const res: Response = await get(url, { headers: h, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      await res.body?.cancel();
      if (res.ok) return "up";
      fresh = res.status === 401;
      result = fresh ? "unknown" : "down";
    } catch {
      result = "down";
      fresh = false;
    }
  }
  return result;
}

export interface SloJobOptions {
  store: SloStore;
  /** Checked every run (once a minute). A slot counts one check, good when it's up. */
  uptime?: CheckOptions & { slo?: string };
  /** Per-minute request counts for a period, e.g. `cloudWatchRequests` in the `slo/aws` entry point. */
  requests?: { slo?: string; counts: (from: number, to: number) => Promise<Slot[]> };
  now?: () => number;
  log?: (line: string) => void;
}

/** Request counts are re-read this far back, since metrics can arrive late. */
const LOOKBACK = 30 * MINUTE;

/**
 * The scheduled function: run it every minute. Each run checks uptime; every tenth also reads request counts and rolls
 * everything up. A check that can't run, or isn't let in, leaves its minute out of the counts. Failures are logged and
 * the run then throws, so they show in the function's error metric; a retry never counts a minute twice.
 */
export function sloJob({ store, uptime, requests, now = Date.now, log = console.log }: SloJobOptions) {
  const uptimeSlo = uptime?.slo ?? "uptime";
  const requestSlo = requests?.slo ?? "requests";
  return async (event?: { time?: string }): Promise<void> => {
    const scheduled = Date.parse(event?.time ?? "");
    const at = slotStart(Number.isNaN(scheduled) ? now() : scheduled, "1m");
    const failed: string[] = [];
    const step = async (name: string, run: () => Promise<void>) => {
      try {
        await run();
      } catch (e) {
        failed.push(name);
        log(JSON.stringify({ level: "error", event: "slo.failed", step: name, error: String(e) }));
      }
    };

    if (uptime) {
      await step("uptime", async () => {
        const result = await checkUrl(uptime);
        if (result !== "up") log(JSON.stringify({ level: "warn", event: `slo.${result}`, slo: uptimeSlo, at: new Date(at).toISOString() }));
        if (result !== "unknown") await store.write(uptimeSlo, "1m", { at, good: result === "up" ? 1 : 0, total: 1 }, { ifAbsent: true });
      });
    }
    if ((at / MINUTE) % 10 === 0) {
      const from = slotStart(at - LOOKBACK, "10m");
      if (requests) await step("requests", async () => writeChanged(store, requestSlo, "1m", await requests.counts(from, at)));
      if (uptime) await step("uptime rollup", () => rollup(store, uptimeSlo, from, at + MINUTE));
      if (requests) await step("requests rollup", () => rollup(store, requestSlo, from, at + MINUTE));
    }
    if (failed.length) throw new Error(`SLO job: ${failed.join(", ")} failed`);
  };
}
