import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// .github/actions/sign-in-window/sign-in-window.sh against a fake `aws` that keeps its state in a file and logs writes in
// order. The rule under test: while any gate that shares the table is off, sign-in uses real codes.
const script = new URL("../.github/actions/sign-in-window/sign-in-window.sh", import.meta.url).pathname;
const MIN = 60_000;

interface State {
  stores: string[];
  /** SETTINGS/signin's attributes. */
  item: Record<string, number>;
  /** gate-off-until per store name. */
  kvs: Record<string, string>;
  log: string[];
  /** A concurrent writer: the first conditional update finds this value instead. */
  race?: number;
  /** Another run right after the first table write: this stage's recorded gate end becomes this. */
  then?: number;
  kvsDown?: boolean;
}

const FAKE = `#!/usr/bin/env node
const fs = require("node:fs");
const file = process.env.FAKE_STATE, s = JSON.parse(fs.readFileSync(file, "utf8"));
const a = process.argv.slice(2), opt = (n) => a[a.indexOf(n) + 1];
const done = (out, code = 0) => { fs.writeFileSync(file, JSON.stringify(s)); if (out) (code ? console.error : console.log)(out); process.exit(code); };
const arn = (n) => "arn:aws:cloudfront::111122223333:key-value-store/" + n;
if (a[1] === "list-key-value-stores") done(JSON.stringify({ KeyValueStoreList: { Items: s.stores.map((Name) => ({ Name, ARN: arn(Name) })) } }));
if (a[1] === "describe-key-value-store") done("ETAG");
if (a[1] === "put-key") {
  if (s.kvsDown) done("ServiceUnavailable", 254);
  const n = opt("--kvs-arn").split("/")[1];
  s.kvs[n] = opt("--value"); s.log.push("gate " + n); done("{}");
}
if (a[1] === "get-item") {
  const names = JSON.parse(opt("--expression-attribute-names"));
  const Item = {};
  for (const p of opt("--projection-expression").split(", ")) if (s.item[names[p]] !== undefined) Item[names[p]] = { N: String(s.item[names[p]]) };
  done(Object.keys(Item).length ? JSON.stringify({ Item }) : "");
}
if (a[1] === "update-item") {
  if (s.race !== undefined) { s.item.realSignInUntil = s.race; delete s.race; }
  const n = JSON.parse(opt("--expression-attribute-names")), v = JSON.parse(opt("--expression-attribute-values"));
  if (s.item.realSignInUntil !== undefined && String(s.item.realSignInUntil) !== v[":seen"].N) done("An error occurred (ConditionalCheckFailedException)", 254);
  s.item[n["#r"]] = Number(v[":r"].N); s.item[n["#g"]] = Number(v[":g"].N); s.log.push("table");
  if (s.then !== undefined) { s.item[n["#g"]] = s.then; delete s.then; }
  done();
}
done("unexpected: " + a.join(" "), 2);
`;

const STAGING = "my-app-staging-EdgeKvStore-abcdefgh";
const PR = "my-app-pr-7-EdgeKvStore-ijklmnop";

function run(env: Record<string, string>, over: Partial<State> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sign-in-window-"));
  const file = join(dir, "state.json");
  const state: State = { stores: [STAGING, PR, "my-app-pr-71-EdgeKvStore-x", "my-app-two-staging-EdgeKvStore-y"], item: {}, kvs: {}, log: [], ...over };
  writeFileSync(file, JSON.stringify(state));
  writeFileSync(join(dir, "aws"), FAKE);
  chmodSync(join(dir, "aws"), 0o755);
  const before = Date.now();
  const r = spawnSync("bash", [script], {
    env: { PATH: `${dir}:${process.env.PATH}`, FAKE_STATE: file, APP: "my-app", STAGE: "staging", SETTLE_SECONDS: "0", ...env },
    encoding: "utf8",
  });
  const after = Date.now();
  /** `t` is `ms` after the script ran. */
  const about = (t: number | string | undefined, ms: number) => {
    assert.ok(Number(t) >= before + ms - 5 && Number(t) <= after + ms + 5, `${t} should be ${ms} ms after ${before}..${after}`);
  };
  return { status: r.status, out: r.stdout + r.stderr, state: JSON.parse(readFileSync(file, "utf8")) as State, about };
}

describe("sign-in-window.sh", { concurrency: true }, () => {
  it("gate-off: real sign-in first, then the gate, with sign-in outlasting it by a minute", () => {
    const r = run({ ACTION: "gate-off", MINUTES: "15" });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.state.log, ["table", `gate ${STAGING}`]);
    r.about(r.state.kvs[STAGING], 15 * MIN);
    r.about(r.state.item["gateOffUntil:staging"], 15 * MIN);
    r.about(r.state.item.realSignInUntil, 16 * MIN);
  });

  it("gate-off on a preview opens that preview's gate only, and never shortens real sign-in", () => {
    const real = Date.now() + 240 * MIN;
    const r = run({ ACTION: "gate-off", MINUTES: "15", STAGE: "pr-7" }, { item: { realSignInUntil: real } });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(r.state.kvs), [PR]);
    assert.ok(r.state.item.realSignInUntil > real);
  });

  it("gate-off that can't write the gate fails, with real sign-in left on", () => {
    const r = run({ ACTION: "gate-off", MINUTES: "15" }, { kvsDown: true });
    assert.equal(r.status, 1);
    r.about(r.state.item.realSignInUntil, 16 * MIN);
  });

  it("gate-off doesn't open the gate when another run changed it meanwhile", () => {
    const then = Date.now() + 2 * MIN; // what a gate-on records
    const r = run({ ACTION: "gate-off", MINUTES: "240" }, { then });
    assert.equal(r.status, 1);
    assert.match(r.out, /Another run changed/);
    assert.deepEqual(r.state.kvs, {});
    assert.equal(r.state.item["gateOffUntil:staging"], then);
    r.about(r.state.item.realSignInUntil, 241 * MIN);
  });

  it("gate-on closes the gate before anything else and leaves real sign-in alone", () => {
    const real = Date.now() + 61 * MIN;
    const r = run({ ACTION: "gate-on" }, { item: { realSignInUntil: real, "gateOffUntil:staging": real - MIN } });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.state.log, [`gate ${STAGING}`, "table"]);
    assert.equal(r.state.kvs[STAGING], "0");
    assert.equal(r.state.item.realSignInUntil, real);
    r.about(r.state.item["gateOffUntil:staging"], 2 * MIN);
  });

  it("real-sign-in: for the time asked, without touching a gate", () => {
    const r = run({ ACTION: "real-sign-in", MINUTES: "60" });
    assert.equal(r.status, 0, r.out);
    r.about(r.state.item.realSignInUntil, 60 * MIN);
    assert.deepEqual(r.state.kvs, {});
  });

  it("real-sign-in can't end before an open gate, on any live stage", () => {
    const gate = Date.now() + 200 * MIN;
    const r = run({ ACTION: "real-sign-in", MINUTES: "15" }, { item: { realSignInUntil: gate + MIN, "gateOffUntil:pr-7": gate } });
    assert.equal(r.state.item.realSignInUntil, gate + MIN);
  });

  it("test-sign-in ends real sign-in, but not while a gate that shares it is off or just closed", () => {
    const now = Date.now();
    const ended = run({ ACTION: "test-sign-in" }, { item: { realSignInUntil: now + 60 * MIN, "gateOffUntil:staging": now - 5 * MIN } });
    assert.equal(ended.status, 0, ended.out);
    ended.about(ended.state.item.realSignInUntil, 0);
    for (const gate of [now + 10 * MIN, now - 30_000]) {
      const item = { realSignInUntil: now + 60 * MIN, "gateOffUntil:pr-7": gate };
      const r = run({ ACTION: "test-sign-in" }, { item });
      assert.equal(r.status, 1);
      assert.match(r.out, /gate is off/);
      assert.equal(r.state.item.realSignInUntil, item.realSignInUntil);
    }
  });

  it("test-sign-in: a removed preview's old window doesn't count", () => {
    const now = Date.now();
    assert.equal(run({ ACTION: "test-sign-in" }, { item: { realSignInUntil: now + 60 * MIN, "gateOffUntil:pr-99": now + 60 * MIN } }).status, 0);
  });

  it("a concurrent change is read again, not overwritten", () => {
    const race = Date.now() + 240 * MIN;
    const r = run({ ACTION: "gate-off", MINUTES: "15" }, { item: { realSignInUntil: 5 }, race });
    assert.equal(r.status, 0, r.out);
    assert.ok(r.state.item.realSignInUntil > race);
  });

  it("refuses production, other durations, unknown actions and stages with no gate", () => {
    const bad: Record<string, string>[] = [
      { ACTION: "gate-off", MINUTES: "15", STAGE: "production" },
      { ACTION: "gate-off", MINUTES: "600" },
      { ACTION: "real-sign-in" },
      { ACTION: "open" },
      { ACTION: "gate-off", MINUTES: "15", STAGE: "pr-8" },
    ];
    for (const env of bad) {
      const r = run(env);
      assert.equal(r.status, 1, JSON.stringify(env));
      assert.deepEqual(r.state.log, []);
    }
  });
});
