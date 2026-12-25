// SLO history an app keeps in its own account: good and total counts per time slot, in four tiers, so any window (a week,
// a year, year over year) is a sum. No AWS SDK here; the DynamoDB, CloudWatch and SSM parts are in ./aws.ts.
// Hours and days may be kept for good, so one rule holds throughout: missing or late data is left out or retried. It never
// replaces good counts and never counts as success. See docs/usage.md, "SLO history".

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export type Tier = "1m" | "10m" | "1h" | "1d";

/** Slot lengths. The same for every app, so stored history always means the same thing. */
export const SLOT_MS: Record<Tier, number> = { "1m": MINUTE, "10m": 10 * MINUTE, "1h": HOUR, "1d": DAY };

/** Whole days each tier's slots are kept, or "forever". */
export type KeepDays = Record<Tier, number | "forever">;

export const DEFAULT_KEEP_DAYS: Readonly<KeepDays> = { "1m": 1, "10m": 7, "1h": "forever", "1d": "forever" };

/** The defaults with an app's own values over them. Throws on anything but whole days or "forever". */
export function keepDays(keep: Partial<KeepDays> = {}): KeepDays {
  const all = { ...DEFAULT_KEEP_DAYS, ...keep };
  for (const [tier, days] of Object.entries(all)) {
    if (!(tier in SLOT_MS)) throw new Error(`keepDays: unknown tier "${tier}"`);
    if (days !== "forever" && !(Number.isInteger(days) && days >= 1)) throw new Error(`keepDays: ${tier} must be whole days or "forever", got ${days}`);
  }
  return all;
}

/** Counts for one slot. `at` is its start (ms epoch, UTC slots). A slot nothing was counted in has no entry. */
export interface Slot {
  at: number;
  good: number;
  total: number;
}

export interface SloStore {
  /** How long this store keeps each tier. Rollups use it to leave slots alone whose finer slots may be gone. */
  readonly keep: KeepDays;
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

export const slotStart = (at: number, tier: Tier) => Math.floor(at / SLOT_MS[tier]) * SLOT_MS[tier];

/** The table's key for a slot: `SLO#uptime#1h`, `2030-01-01T10:00:00.000Z`. */
export const slotKey = (slo: string, tier: Tier, at: number) => ({ pk: `SLO#${slo}#${tier}`, sk: new Date(at).toISOString() });

/** When a slot expires (epoch seconds, for the table's TTL), or undefined for a tier that's kept for good. */
export function slotExpiry(tier: Tier, at: number, keep: KeepDays = DEFAULT_KEEP_DAYS): number | undefined {
  const days = keep[tier];
  return days === "forever" ? undefined : Math.floor((at + SLOT_MS[tier] + days * DAY) / 1000);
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

/** Start of the first `coarse` slot whose `fine` slots are all still kept. */
function firstComplete(keep: KeepDays, fine: Tier, coarse: Tier, now: number): number {
  const days = keep[fine];
  if (days === "forever") return Number.NEGATIVE_INFINITY;
  return slotStart(now - days * DAY - SLOT_MS[fine], coarse) + SLOT_MS[coarse];
}

/**
 * Recounts every coarser slot that overlaps [from, to) from the next finer tier. Slots are always recounted whole and set,
 * never added to, so a repeated or late run gives the same counts. A slot whose finer slots may have expired is left as
 * it is.
 */
export async function rollup(store: SloStore, slo: string, from: number, to: number, now = Date.now()): Promise<void> {
  if (to <= from) return;
  for (const [fine, coarse] of STEPS) {
    const start = Math.max(slotStart(from, coarse), firstComplete(store.keep, fine, coarse, now));
    const end = slotStart(to - 1, coarse) + SLOT_MS[coarse];
    if (start >= end) continue;
    const sums = new Map<number, Slot>();
    for (const s of await store.read(slo, fine, start, end)) {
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
  /** Share of the expected counts that were made, at most 1. Null unless `expected` was given. */
  coverage: number | null;
}

/**
 * Any window's result, from its slots of one tier. `target` is a ratio below 1, e.g. 0.999. For an uptime check, pass the
 * window's minutes as `expected` and show `coverage` next to the ratio: missing minutes aren't in the ratio.
 */
export function summarize(slots: Pick<Slot, "good" | "total">[], target: number, { expected }: { expected?: number } = {}): SloSummary {
  if (!(target > 0 && target < 1)) throw new Error(`summarize: target must be between 0 and 1, got ${target}`);
  if (expected !== undefined && !(expected > 0)) throw new Error(`summarize: expected must be above 0, got ${expected}`);
  const good = slots.reduce((n, s) => n + s.good, 0);
  const total = slots.reduce((n, s) => n + s.total, 0);
  const coverage = expected === undefined ? null : Math.min(1, total / expected);
  if (total === 0) return { good, total, ratio: null, budgetLeft: null, coverage };
  return { good, total, ratio: good / total, budgetLeft: 1 - (total - good) / (total * (1 - target)), coverage };
}

/** Slots in memory, for tests and local runs. */
export class MemorySloStore implements SloStore {
  readonly keep: KeepDays;
  private slots = new Map<string, Slot>();
  writes = 0;
  constructor({ keep }: { keep?: Partial<KeepDays> } = {}) {
    this.keep = keepDays(keep);
  }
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
  /** An absolute http(s) URL. */
  url: string;
  /**
   * Request headers that let the check in, e.g. a gate code. Called with `fresh` after a 401, to re-read a value that may
   * have rotated. Leave it out where nothing stands in front of the app: a 401 then counts as down.
   */
  headers?: (fresh: boolean) => Promise<Record<string, string>>;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

function assertUrl(url: string) {
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw new Error(`SLO check: "${url}" isn't an absolute http(s) URL`);
}

/**
 * Up on a 2xx, down when two tries fail. With `headers`, a 401 re-reads them once without using up a try, and a 401 after
 * that is "unknown": the check wasn't let in, which says nothing about the app.
 */
export async function checkUrl({ url, headers, timeoutMs = 5000, fetch: get = fetch }: CheckOptions): Promise<CheckResult> {
  assertUrl(url);
  let failures = 0;
  let refreshed = false;
  let fresh = false;
  while (failures < 2) {
    const h: Record<string, string> = (await headers?.(fresh)) ?? {}; // outside the try: failing to read them isn't the app being down
    fresh = false;
    try {
      const res: Response = await get(url, { headers: h, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      await res.body?.cancel();
      if (res.ok) return "up";
      if (res.status === 401 && headers) {
        if (refreshed) return "unknown";
        refreshed = true;
        fresh = true;
        continue;
      }
    } catch {
      // refused, reset or timed out: a failed try
    }
    failures++;
  }
  return "down";
}

/** Measured now, once a minute: the counts for this minute, or undefined when it can't tell. */
export interface CheckSource {
  check: () => Promise<Pick<Slot, "good" | "total"> | undefined>;
}

/** Read afterwards from somewhere that already counted: per-minute counts for from <= at < to. Throw if they're incomplete. */
export interface CountSource {
  counts: (from: number, to: number) => Promise<Slot[]>;
}

/** Where an SLO's counts come from. Anything that can be put as good out of total fits. */
export type SloSource = CheckSource | CountSource;

/** An uptime SLO: one `checkUrl` a minute. Throws right away on a bad URL, so a missing setting never reads as downtime. */
export function urlCheck(opts: CheckOptions): CheckSource {
  assertUrl(opts.url);
  return {
    check: async () => {
      const result = await checkUrl(opts);
      return result === "unknown" ? undefined : { good: result === "up" ? 1 : 0, total: 1 };
    },
  };
}

export interface SloJobOptions {
  store: SloStore;
  /** The app's SLOs by name. A name is part of the stored key: renaming one starts a new history. */
  slos: Record<string, SloSource>;
  /**
   * How far back each rollup re-reads counts and recounts slots. Metrics can arrive late, and an interruption shorter than
   * this repairs itself. Default 180.
   */
  lookbackMinutes?: number;
  now?: () => number;
  log?: (line: string) => void;
}

/** A check answers for the present, so a run this long after its minute doesn't make one. */
const LATE = 2 * MINUTE;

/**
 * The scheduled function: run it every minute. Each run makes the checks; every tenth minute's run also reads counts and
 * rolls everything up. A check that can't run, runs late, or isn't let in leaves its minute out of the counts. Failures are
 * logged and the run then throws, so they show in the function's error metric; a retry never counts a minute twice.
 */
export function sloJob({ store, slos, lookbackMinutes = 180, now = Date.now, log = console.log }: SloJobOptions) {
  const entries = Object.entries(slos);
  if (entries.length === 0) throw new Error("sloJob: no SLOs given");
  for (const [name] of entries) if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`sloJob: SLO name "${name}" may only have letters, digits, - and _`);
  if (!(Number.isInteger(lookbackMinutes) && lookbackMinutes >= 10)) throw new Error(`sloJob: lookbackMinutes must be a whole number of at least 10, got ${lookbackMinutes}`);
  for (const [fine, coarse] of STEPS) {
    const days = store.keep[fine];
    if (days !== "forever" && days * DAY < lookbackMinutes * MINUTE + SLOT_MS[coarse]) {
      throw new Error(`sloJob: ${fine} slots are kept ${days} day(s), too short to roll up into ${coarse} slots with a lookback of ${lookbackMinutes} minutes`);
    }
  }

  return async (event?: { time?: string }): Promise<void> => {
    const parsed = Date.parse(event?.time ?? "");
    const scheduled = Number.isNaN(parsed) ? now() : parsed;
    const at = slotStart(scheduled, "1m");
    const line = (level: string, name: string, more: object) => log(JSON.stringify({ level, event: name, at: new Date(at).toISOString(), ...more }));
    const failed: string[] = [];
    const step = async (name: string, run: () => Promise<void>) => {
      try {
        await run();
      } catch (e) {
        failed.push(name);
        line("error", "slo.failed", { step: name, error: String(e) });
      }
    };

    await Promise.all(
      entries.map(([slo, source]) =>
        step(slo, async () => {
          if (!("check" in source)) return;
          if (now() - scheduled >= LATE) return line("warn", "slo.late", { slo });
          const counts = await source.check();
          if (!counts) return line("warn", "slo.unknown", { slo });
          if (counts.good < counts.total) line("warn", "slo.down", { slo });
          await store.write(slo, "1m", { at, good: counts.good, total: counts.total }, { ifAbsent: true });
        }),
      ),
    );
    if ((at / MINUTE) % 10 === 0) {
      const from = slotStart(at - lookbackMinutes * MINUTE, "10m");
      for (const [slo, source] of entries) {
        if ("counts" in source) await step(`${slo} counts`, async () => writeChanged(store, slo, "1m", await source.counts(from, at)));
        await step(`${slo} rollup`, () => rollup(store, slo, from, at + MINUTE, now()));
      }
    }
    if (failed.length) throw new Error(`SLO job: ${failed.join(", ")} failed`);
  };
}
