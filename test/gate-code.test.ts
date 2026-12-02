import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

// .github/actions/gate-code/gate-code.sh against a fake `aws` that keeps the parameter in a file. The point: the code
// never reaches the log except in the `::add-mask::` line (which GitHub doesn't print), and never on a command line.
const script = new URL("../.github/actions/gate-code/gate-code.sh", import.meta.url).pathname;
const CODE = "a".repeat(32) + "b".repeat(32);

function run(env: Record<string, string>, stored: string | null) {
  const dir = mkdtempSync(join(tmpdir(), "gate-code-"));
  if (stored !== null) writeFileSync(join(dir, "param"), stored);
  // Records every argv so the test can check no value was passed on a command line.
  writeFileSync(
    join(dir, "aws"),
    `#!/usr/bin/env bash
echo "$*" >> "${dir}/argv.txt"
case "$2" in
  put-parameter)
    f="\${4#file://}"
    if [ "$f" = /dev/stdin ] || [ ! -s "$f" ]; then echo "Error parsing parameter 'cli-input-json': Invalid JSON received." >&2; exit 252; fi
    ls -l "$f" | cut -c1-10 > "${dir}/req-mode"; echo "$f" > "${dir}/req-path"
    jq -r .Value "$f" > "${dir}/param"; echo 2 ;;
  add-tags-to-resource) echo "$*" > "${dir}/tags" ;;
  get-parameter)
    if [ -f "${dir}/param" ]; then cat "${dir}/param"; echo
    else echo "An error occurred (ParameterNotFound) when calling the GetParameter operation:" >&2; exit 254; fi ;;
  *) exit 2 ;;
esac
`,
  );
  chmodSync(join(dir, "aws"), 0o755);
  writeFileSync(join(dir, "env"), "");
  const r = spawnSync("bash", [script], {
    env: { PATH: `${dir}:${process.env.PATH}`, APP: "my-app", RUNNER_TEMP: dir, GITHUB_ENV: join(dir, "env"), ...env },
    encoding: "utf8",
  });
  const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
  const exported = Object.fromEntries(
    read("env")
      .split("\n")
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  return {
    status: r.status,
    log: r.stdout + r.stderr,
    exported,
    param: read("param").trim(),
    argv: read("argv.txt"),
    tags: read("tags"),
    reqMode: read("req-mode"),
    reqPath: read("req-path"),
  };
}

const unmasked = (log: string, secret: string) => log.split("\n").filter((l) => l.includes(secret) && !l.startsWith("::add-mask::"));

it("reads the code, masks it first, and exports it and its SHA-256", () => {
  const r = run({ STAGE: "staging" }, CODE);
  assert.equal(r.status, 0, r.log);
  assert.equal(r.exported.NONPROD_GATE_TOKEN, CODE);
  // sha256 of the 64-character code, computed independently
  assert.equal(r.exported.NONPROD_GATE_TOKEN_SHA256, createHash("sha256").update(CODE).digest("hex"));
  assert.deepEqual(unmasked(r.log, CODE), []);
  assert.ok(r.log.indexOf(`::add-mask::${CODE}`) >= 0);
});

it("rotates on staging: writes a new random code via a private temp file it removes, tags it, then exports the new one", () => {
  const r = run({ STAGE: "staging", ROTATE: "true" }, CODE);
  assert.equal(r.status, 0, r.log);
  assert.match(r.param, /^[0-9a-f]{64}$/);
  assert.notEqual(r.param, CODE);
  assert.equal(r.exported.NONPROD_GATE_TOKEN, r.param);
  assert.deepEqual(unmasked(r.log, r.param), []);
  assert.ok(!r.argv.includes(r.param), "the code must never be on a command line");
  assert.match(r.argv, /put-parameter --cli-input-json file:\/\/\S+gate-put\.\w+ /);
  assert.equal(r.reqMode.trim(), "-rw-------", "the request file must be private");
  assert.ok(!existsSync(r.reqPath.trim()), "the request file must be removed");
  assert.match(r.tags, /Key=app,Value=my-app Key=env,Value=nonprod Key=managed-by,Value=sst-foundation/);
});

it("creates the parameter on first rotation", () => {
  const r = run({ STAGE: "staging", ROTATE: "true" }, null);
  assert.equal(r.status, 0, r.log);
  assert.match(r.param, /^[0-9a-f]{64}$/);
});

it("refuses to rotate anywhere but staging", () => {
  for (const STAGE of ["pr-7", "production"]) {
    const r = run({ STAGE, ROTATE: "true" }, CODE);
    assert.equal(r.status, 1, STAGE);
    assert.equal(r.param, CODE, `${STAGE} must not change the code`);
  }
});

it("does nothing on production (not gated)", () => {
  const r = run({ STAGE: "production" }, CODE);
  assert.equal(r.status, 0, r.log);
  assert.deepEqual(r.exported, {});
  assert.equal(r.argv, "");
});

it("a missing parameter is an error that says how to create it", () => {
  const r = run({ STAGE: "pr-7" }, null);
  assert.equal(r.status, 1);
  assert.match(r.log, /rotate-gate-code, stage staging/);
});

it("a missing parameter on a removal exports a hash nothing matches", () => {
  const r = run({ STAGE: "pr-7", ALLOW_MISSING: "true" }, null);
  assert.equal(r.status, 0, r.log);
  assert.equal(r.exported.NONPROD_GATE_TOKEN_SHA256, "0".repeat(64));
  assert.equal(r.exported.NONPROD_GATE_TOKEN, undefined);
});

it("refuses a multi-line value and never prints its lines", () => {
  const r = run({ STAGE: "staging" }, "line-one-secret\nline-two-secret");
  assert.equal(r.status, 1);
  assert.deepEqual(r.exported, {});
  assert.deepEqual(unmasked(r.log, "line-two-secret"), []);
});
