# Changelog

Release notes per released version (not per commit). Apps pin a tag; read the entry before upgrading.
Each entry is written as it goes out: its heading is the tag and the release date, `## vX.Y.Z (YYYY-MM-DD)`, in the
same PR that ships it, and the tag follows that PR's merge. No "Unreleased" entries.
Each entry summarizes what changed for consumers; breaking changes are marked **BREAKING** with
upgrade steps.

Version numbers, while on 0.x and from v0.15.1 on: the middle number goes up for a breaking change, the last number for
everything else, features included. A release that carries a new doorman is breaking only if that doorman release is
breaking for apps.

## v0.15.4 (2026-12-24)

`logRetention(stage)` has a return type that SST's `logging.retention` accepts as it is. No breaking changes. 0.15.3 isn't
on npm, so this is the first version there with the SLO history and log retention described below.

Upgrade: pin `@opinionatedsoftware/sst-foundation` at exactly 0.15.4 and bump `uses:` to `v0.15.4`.

- An app's own values (`logRetention(stage, { production: "1 year" })`) are checked against SST's list where they're used.

## v0.15.3 (2026-12-24)

New: SLO history kept in the app's own account, and a shared log retention rule. No breaking changes.

Upgrade: pin `@opinionatedsoftware/sst-foundation` at exactly 0.15.3 and bump `uses:` to `v0.15.3`. Nothing else is needed
unless you want SLO history: `docs/usage.md`, "SLO history".

- New entry points `slo`, `slo/hono` and `slo/aws`: a job that checks uptime every minute, reads request counts, and rolls
  both up into 1-minute, 10-minute, 1-hour and 1-day slots in DynamoDB. Hours and days are kept for good by default.
- Each app chooses its SLOs (`slos`, by name, from any source of good and total counts), how long each tier is kept (`keep`)
  and how far back the job repairs interruptions (`lookbackMinutes`).
- `summarize` gives the ratio, the error budget left, and `coverage`: how much of the window was actually checked.
- `requestCounts`, Hono middleware that counts requests and 5xx answers as CloudWatch metrics.
- `logRetention(stage)`: 90 days of function logs in production, 30 elsewhere, or an app's own values.
- New optional peer dependencies, only for `slo/aws`: `@aws-sdk/client-cloudwatch` and `@aws-sdk/client-ssm`.

## v0.15.2 (2026-12-22)

New: timed windows on gated stages, for demos and for testing the real sign-in, and doorman 0.3.3. No breaking changes.

Upgrade: pin `@opinionatedsoftware/sst-foundation` at exactly 0.15.2 and bump `uses:` to `v0.15.2`. Nothing else is needed
unless you want the windows: `docs/usage.md`, "Timed windows", lists the four things to set up together.

- `app-ops` actions `real-sign-in` and `gate-off`, for 15, 60 or 240 minutes, and `test-sign-in` and `gate-on` to end them
  early. They write end times, so windows close by themselves, and they deploy nothing. New inputs `minutes` and
  `timed-windows` (off by default), and a new block, `sign-in-window`.
- `nonprodGateInjection(hash, { timedGateOff: true })` lets `gate-off` open the gate. It ignores end times more than 240
  minutes away. New exports: `MAX_GATE_OFF_MINUTES`, `NonprodGateOptions`.
- While a gate is off, sign-in always uses real codes.
- The gate's code is about 400 bytes smaller, which leaves more of CloudFront's 10 KB for the rest of the function. It
  accepts and refuses the same requests as before.
- doorman 0.3.2 → **0.3.3** (see doorman's CHANGELOG): `testCodes`, a fixed-code provider used except while real sign-in
  is on. Its table schema moves to version 6 and rewrites nothing.

## v0.15.1 (2026-12-22)

New: carries doorman 0.3.2, where pairing devices has its own permission. No breaking changes.

Upgrade: pin `@opinionatedsoftware/sst-foundation` at exactly 0.15.1 and bump `uses:` to `v0.15.1`. To let a role pair
devices without managing the team, add `doorman.pair` to it. On a team screen, offer to remove a leaver's devices too:
they stay signed in otherwise, as before.

- doorman 0.3.1 → **0.3.2** (see doorman's CHANGELOG). `doorman.pair` allows approving a pairing code and nothing else
  on the team; a device still gets only roles its pairer could grant, and without `doorman.team` never one that
  itself pairs. `doorman.team` includes it, so existing roles work as before, and `me()` now lists it for anyone with
  `doorman.team`.
- Devices in the team list have `pairedBy`, the ID of whoever paired them. Removing a member can remove the devices they
  paired too: `client.team.remove(id, { devices: true })`.
- Approving with `replace: true` removes the device that already has the name, if you paired it or manage the team.
- An approved device that never collects its session is gone when its code expires, instead of staying on the team.
- With managed roles, `doorman.pair` appears in the catalog.
- New export through `/doorman`: `PAIR_PERMISSION`.
- doorman's table schema moves to version 5 and rewrites nothing. After a rollback to 0.3.1, a device approved by 0.3.2
  but not yet signed in has to be paired again. doorman makes the same DynamoDB calls as before, so roles and policies
  don't change.

## v0.15.0 (2026-12-21)

New: carries doorman 0.3.1, where people change their own name and names are unique. **BREAKING** for apps that add,
pair or rename people with names already on the team, or with names that aren't plain ASCII, and for test runs that
create test principals with a fixed name against a table that persists.

Upgrade: pin `@opinionatedsoftware/sst-foundation` at exactly 0.15.0 and bump `uses:` to `v0.15.0`. Then:

1. Show a clear message for `conflict` (HTTP 409) where people are added, paired or renamed: the name is already on
   the team (or, when adding, the phone number or identity is).
2. Tell people the name rule where they type a name: 1 to 60 printable ASCII characters. Others are refused with
   `invalid` (HTTP 400).
3. Test setups that create a test principal on a table that persists between runs remove it afterwards or vary its
   name.

- doorman 0.3.0 → **0.3.1** (see doorman's CHANGELOG). New: `updateProfile(actor, { name })`, the `PATCH /me` route
  and `client.updateMe({ name })` let every person change their own name, admins included. Test principals and
  devices are refused.
- Names are unique among people, devices and test principals, ignoring case and extra spaces. Names saved by earlier
  releases stay as they are until changed. A second configured admin starts as "Admin 2".
- Audit events carry names: `profile.changed` (new), `team.changed` with `fromName` and `name`, `name` on
  `team.added`, `team.device_paired`, `team.test_created` and `team.removed`, and the new `team.admin_added` and
  `team.admin_removed`.
- doorman's table schema moves to version 4: it adds short-lived `NAME` items and rewrites nothing, and 0.3.0 can
  still read it. doorman makes the same DynamoDB calls as before, so roles and policies don't change.

## v0.14.0 (2026-12-20)

New: carries doorman 0.3.0, which records consent for every texted sign-in code. **BREAKING** for apps that sign in
with a real code provider (`twilioVerify`, or any `kind: "real"`); apps on the fixed code alone keep working.

Upgrade: `npm i --save-exact @opinionatedsoftware/sst-foundation@0.14.0` and bump `uses:` to `v0.14.0`. Then, if the
app texts codes:

1. Give `createDoorman` the consent notice that the phone form shows: `consent: { version, notice, termsUrl }`.
   Keep it in one module that both the API and the screens import, so the two can't drift apart.
2. Show that notice, with its terms link, next to the phone field.
3. Send its version with each code request: `useSignIn(client, onSignedIn, { consentVersion })`, or
   `client.start(phone, { consentVersion })`. Requests without the current version are refused with
   `consent_required` (HTTP 409). A screen older than the API gets that answer until it reloads.

- doorman 0.2.0 → **0.3.0** (see doorman's CHANGELOG, "Consent records"). Before each real text, doorman writes an
  opt-in record to the app's table. When the provider refuses a send because the recipient has unsubscribed, it
  writes an opt-out record. Records never expire.
- doorman's table schema moves to version 3: it adds items and rewrites nothing, and 0.2.x can still read it.
- doorman makes the same DynamoDB calls as before, so roles and policies don't change.
- New exports through the existing `/doorman` subpaths: the `ConsentNotice` and `SignInContext` types, and the
  `consent_required` sign-in error.

## v0.13.0 (2026-12-20)

New: carries doorman 0.2.0, with managed roles and linked identities. No breaking changes.

Upgrade: `npm i --save-exact @opinionatedsoftware/sst-foundation@0.13.0` and bump `uses:` to `v0.13.0`.

- doorman 0.1.1 → **0.2.0** (see doorman's CHANGELOG). Both features are opt-in, and apps that use neither behave as
  before:
  - **Managed roles.** A `permissions` catalog lets people create roles at run time. Roles in code stay authoritative.
    `doorman.roles.view` and `doorman.roles.edit` govern them, through `listRoles`, `createRole`, `updateRole`,
    `deleteRole`, routes under `/roles` and `useRoles`.
  - **Linked identities.** People can sign in by phone or by an identity the app has verified (e.g. GitHub), as the
    same principal. This adds `signInWith`, `linkIdentity`, `removeIdentity` and `startSession` from
    `/doorman/hono`.
- doorman's table schema moves to version 2: it adds items and rewrites nothing, and 0.1.x can still read it.
- The new exports come through the existing `/doorman` subpaths, with no new entry points.

## v0.12.0 (2026-12-18)

New: published to npm as `@opinionatedsoftware/sst-foundation`, and phone sign-in by doorman at new entry points.

**BREAKING** (package name): the `github:` dependency is replaced by the npm package, under a new name.

Upgrade:
1. `npm uninstall sst-foundation && npm i --save-exact @opinionatedsoftware/sst-foundation@0.12.0`.
2. Change imports from `"sst-foundation"` to `"@opinionatedsoftware/sst-foundation"` (`accounts.ts`, both
   `await import(...)` calls in `sst.config.ts`, and any tests).
3. Bump `uses:` to `v0.12.0`.
4. Optional: `"allowImportingTsExtensions"` is no longer needed for sst-foundation; keep it if your own code imports
   `.ts` paths.

- Ships compiled JavaScript and type declarations from `dist/` (the source stays in the package), so it also loads in
  plain Node (`node --test`, `node --watch`). Published from the release tag by trusted publishing, with provenance;
  no `allow-git` setting needed under npm 12.
- `@opinionatedsoftware/sst-foundation/doorman`, `/doorman/hono`, `/doorman/dynamo`, `/doorman/client`,
  `/doorman/react`: re-exports of `@opinionatedsoftware/doorman` **0.1.1** (docs/usage.md, "Sign-in: doorman"). Its
  peer dependencies are optional; apps that don't use sign-in install nothing extra.
- The repository's `.npmrc` (`allow-git=root`) is gone: nothing is fetched from git.

## v0.11.1 (2026-12-17)

Fix: a production Router with `domain.redirects` could not deploy. No input changes.

Upgrade: bump `uses:` (and the npm dependency) to `v0.11.1`.

- `applyEdgeNaming` now also renames edge resources (CloudFront Functions, KeyValueStores, cache policies) whose name
  a component set itself, when that name lacks the `<app>-<stage>-` prefix. SST names the redirect function
  explicitly and, for a long app name, cuts the app part down to its first letters. That puts the function outside a
  deploy role scoped to `<app>-<stage>-*`, so PublishFunction is denied. Names that already carry the prefix are
  unchanged; a resource with an unprefixed name is replaced (new name) on the next deploy.

## v0.11.0 (2026-12-08)

New: default web addresses under `opinionatedsoftware.org` (offering runbook 14). No change for apps that don't use it.

Upgrade: bump `uses:` (and the npm dependency) to `v0.11.0`; to use the addresses, see below.

- `appHost(app, stage)`: production at `<app>.opinionatedsoftware.org`, every other stage at
  `<stage>.<app>.opinionatedsoftware.org`. Refuses account stages and names that aren't DNS labels.
- `appDomain({ app, stage, zoneId, certificateArn })`: the Router `domain` inputs for a stage. The zone and the shared
  us-east-1 certificate come from locksmith (outputs `zoneIds` / `certificates` of the app account's stage):
  `domain: { name: d.name, cert: d.certificateArn, dns: sst.aws.dns({ zone: d.zoneId }) }`. The app's deploy roles
  need Route 53 record rights for their own names only and no certificate requests.

## v0.10.4 (2026-12-02)

Fix: a quick second push could leave a preview stage locked. No input changes.

Upgrade: bump `uses:` (and the npm dependency) to `v0.10.4`.

- The preview job's concurrency no longer cancels a deploy in progress. Cancelling one partway left SST's lock on
  `pr-<n>`, and every later preview failed with "A concurrent update was detected on the app" until someone ran
  `sst unlock` (donut-nook pr-40). Now a newer push waits for the running deploy to finish, and GitHub keeps only the
  newest waiting run, so pushes in a row still end with one deploy of the latest commit. A push lands on the preview a
  few minutes later than before when one is already deploying.

## v0.10.3 (2026-12-01)

Fix: previews failed when the base stage (staging) has no secrets at all. No input changes.

Upgrade: bump `uses:` (and the npm dependency) to `v0.10.3`.

- `copy-secrets`: `sst secret list` exits 1 with "No secrets found" on a stage with no secrets, which stopped the
  preview before its deploy (donut-nook pr-40, after its last secret was removed). That now copies nothing and goes on.
  Any other listing failure still stops the copy, and only SST's error lines are shown.

## v0.10.2 (2026-12-01)

Fix: smoke checks fail too early after the CloudFront gate changes. No breaking changes.

Upgrade: bump `uses:` (and the npm dependency) to `v0.10.2`.

- `smoke` retries a non-200 answer every 10 s for up to `wait-seconds` (new input, default 180). Before, it checked
  once (curl's `--retry` covers network errors, not a 401), so the first successful rotation (donut-nook ops run
  after v0.10.1) wrote the new code and redeployed staging, then failed its smoke with 401: the edge still ran the old
  gate. Staging accepted the new code a minute later.

## v0.10.1 (2026-12-01)

Fix: `rotate-gate-code` failed before writing anything. No input changes.

Upgrade: bump `uses:` (and the npm dependency) to `v0.10.1`.

- `gate-code` (rotation) passed the new code to `aws ssm put-parameter` through `file:///dev/stdin`, which the AWS CLI
  v2 reads as empty ("Error parsing parameter 'cli-input-json': Invalid JSON received"; reproduced with aws-cli
  2.37.9). It now writes the request to a private (0600) temp file under `RUNNER_TEMP` and removes it right after. The
  code is still never on a command line or in the log. The failed rotation changed nothing: the old code kept working.

## v0.10.0 (2026-12-01)

The non-prod gate code moves to one copy in SSM, with a rotation action. Opt-in; no breaking changes.

Upgrade (per app, after its non-prod deploy role can read and write `/qa/<app>/nonprod-gate-token`, see docs/usage.md):
1. Bump `uses:` (and the npm dependency) to `v0.10.0`. Add `nonprod-gate: true` to the `app-ci.yml`, `app-ops.yml` and
   `preview-cleanup.yml` calls, and `rotate-gate-code` to `ops.yml`'s action choices.
2. In `sst.config.ts`, replace `new sst.Secret("NonprodGateTokenSha256").value.apply(nonprodGateInjection)` with
   `nonprodGateInjection(nonprodGateHashFromEnv())`.
3. If `/qa/<app>/nonprod-gate-token` doesn't exist yet, run ops `rotate-gate-code` on `staging` once after merging
   (staging's deploy on merge fails until it exists).
4. Remove `nonprod-token: ${{ secrets.NONPROD_GATE_TOKEN }}` from the calls; then delete the repo secret and the
   `NonprodGateTokenSha256` SST secret.

- New block `gate-code`: reads the code from SSM (or writes a new one first), masks it, exports `NONPROD_GATE_TOKEN`
  and `NONPROD_GATE_TOKEN_SHA256` to the job. Never prints it; masks each line of a malformed multi-line value.
- New `nonprodGateHashFromEnv()`: the hash for `nonprodGateInjection`, from the environment (not via Pulumi, which
  would keep the plain code in state).
- `app-ci.yml`: input `nonprod-gate`. Non-prod deploys read the code first; non-prod smoke jobs log in with `role-arn`
  only to read it (`id-token: write` on those jobs). The `nonprod-token` secret is deprecated.
- `app-ops.yml`: action `rotate-gate-code` (staging only): new code, redeploy staging, smoke, then redeploy every live
  preview. Input `nonprod-gate`; teardown reads the code too (a missing one is fine).
- `preview-cleanup.yml`: input `nonprod-gate`.
- `smoke`: sends the code a `gate-code` step exported, before `nonprod-token`; the smoke command gets it as `NONPROD_TOKEN`.

## v0.9.0 (2026-11-27)

Released 2026-11-27. Preview TTL is now 24 hours. No breaking changes.

Upgrade: bump `uses:` (and the npm dependency) to `v0.9.0`. Apps that pass their own `ttl-minutes` keep it.

- `preview-cleanup.yml`'s `ttl-minutes` defaults to 1440 (24 h), up from 15, so a preview can be reviewed across a day. `PREVIEW_TTL_MINUTES` / `classifyStage("pr-<n>").ttlMinutes` match.
- The preview PR comment now says "about 24 hours after the last push, or when the PR closes".
- The preview PR comment links the site (`site-url-output`), not the smoke check's URL. Before, apps whose smoke check hits a health endpoint (e.g. `/api`) got that endpoint as the preview link.
- The example sweep schedule is hourly (`0 * * * *`); a 15-minute sweep is wasted work with a 24 h TTL. Existing `*/15` schedules still work.

## v0.8.0 (2026-11-24)

Released 2026-11-24. **Security fix** for previews. No input changes.

Upgrade: bump `uses:` (and the npm dependency) to `v0.8.0`. **Before** your next preview deploy, check that no secret
on the preview base stage (normally `staging`) spans several lines; store any that do on one line (e.g. base64) and
decode in your app.

- The preview's copy of base-stage secrets no longer leaks values. Before, a value spanning several lines (a PEM
  private key) was misread by `sst secret load`, which printed part of it in the job log as a "secret name". The copy
  now refuses any multi-line value and copies nothing. It logs only counts, never names or values; `sst secret load`'s
  output is hidden except its error lines. If you ran a preview with a multi-line secret on an earlier version, delete
  that run's logs and rotate the secret.
- A preview whose job fails before the deploy (e.g. the secret copy) now marks its deployment record `failure`. Before, the record stayed `in_progress` forever and consoles showed it as coming online. Old stuck records aren't touched; mark them by hand if they bother you.
- New block `copy-secrets` (`from`, `to`, `production-stage`): the same copy, usable in your own jobs. Refuses a
  production stage as `from`.

## v0.7.0 (2026-11-23)

Released 2026-11-23. Account stages. No breaking changes for existing apps.

Upgrade: bump `uses:` (and the npm dependency) to `v0.7.0`.

- New stage kind `acct-<alias>` (`kind: "account"`): one stage per AWS account, for apps that manage account-level resources. Retained, protected, tagged `env=production`; the teardown override never applies.
- New `AccountStageMap` (`{ accounts: { <alias>: target } }`), accepted by `foundationApp` instead of the usual map. An app with it deploys only `acct-<alias>` stages for listed aliases; an app with the usual map rejects `acct-*` stages.
- Exported `ACCOUNT_STAGE` (the stage pattern) and the `AccountStageMap` type.
- `app-ops.yml` still accepts only `production`, `staging`, `dev-<name>` and `pr-<n>`.

## v0.6.0 (2026-11-23)

Released 2026-11-23 (tested as v0.6.0-rc.1). CI building blocks. No breaking changes: same inputs, jobs, check names, permissions, OIDC subjects, concurrency groups and deployment records as v0.5.0.

Upgrade: bump `uses:` (and the npm dependency) to `v0.6.0`.

- The steps shared by `app-ci.yml`, `app-ops.yml` and `preview-cleanup.yml` are now composite actions in `.github/actions/`: `setup`, `aws-login`, `record-start`, `sst-deploy`, `record-outcome`, `smoke`. Apps that need a different pipeline can build their own jobs from them (docs/usage.md, "Building blocks"). Each third-party action is pinned in one place.
- New block `sst-diff`: `sst diff --json` to a file, unmodified, plus its SHA-256, to bind an approval to an exact diff.
- The missing-secret error (previews) now names the stage generically ("pr-12 needs secret value(s) that are not set on staging: ...").
- The smoke check writes the response body to `$RUNNER_TEMP/smoke-body.json` instead of `body.json` in the workspace. Only matters if your `smoke-command` read that file.

## v0.5.0 (2026-11-22)

Released 2026-11-23 (tested as v0.5.0-rc.1 to rc.4). Deployment records and operations (redeploy, rollback, teardown).

**BREAKING:** the calling `ci` job must grant `deployments: write`, or GitHub refuses to start the run (`startup_failure`). Upgrade steps:
1. Bump `uses:` (and the npm dependency) to `v0.5.0`.
2. Add `deployments: write` to the `ci` job's `permissions` (and to the `cleanup` job's, if you call `preview-cleanup.yml`).
3. Optional: set `site-url-output` if your public URL isn't the `url` output; set `app-name` if it differs from the repository name.
4. Optional: add `ops.yml` (docs/usage.md, "Operations").

- Records are created when a deploy or operation **starts** (`in_progress`, so consoles show it while it runs) and get their outcome when it ends. `app-ci.yml`: every deploy (staging, production, preview) records a GitHub deployment (production's from a follow-up `record-production` job: GitHub's own deployment for the `environment: production` job would otherwise retire it) with the commit, the site URL and `payload: { sstFoundation: 1, app, stage, account, region }`. Recording failures warn but don't fail the release. New inputs `site-url-output` (default `url`) and `app-name` (default repository name).
- `preview-cleanup.yml`: removed previews' deployments are marked `inactive`, then an explicit teardown record (`payload.action: "teardown"`) is added. Needs `deployments: write`.
- New `app-ops.yml`: `redeploy`, `rollback` (only to a commit with a successful deployment on that stage), `teardown` (production keeps stateful resources; records an explicit `teardown` deployment, so consoles never infer "torn down" from an `inactive` status, which GitHub can also set by itself). Validates inputs before assuming any role; same roles, trust and concurrency groups as `app-ci.yml`.
- `foundationApp`: `SST_FOUNDATION_TEARDOWN=<app>/production` lifts `protect` for that app's production only (`removal` stays `retain`). Exported `TEARDOWN_OVERRIDE_VAR`, `teardownOverride(app, stage, environ)`.

## v0.4.0 (2026-11-17)

Released 2026-11-17. Preview stages and the non-prod CloudFront gate.

**BREAKING:** the calling `ci` job must grant `pull-requests: write`, even if you never turn previews on. Without it GitHub refuses to start the run (`startup_failure`): a called job may not ask for more permissions than the caller grants, and the preview comment step asks for it. Upgrade steps:
1. Bump `uses:` (and the npm dependency) to `v0.4.0`.
2. Add `pull-requests: write` to the `ci` job's `permissions`.

Preview stages (opt-in, `preview: true`):
- On a pull request whose head branch starts with `preview-branch-prefix` (default `preview/`), deploys `pr-<n>` with the non-prod role, smoke-tests it, and posts one comment with the URL (updated on each push; `preview-comment`). Never for Dependabot PRs (by PR author) or fork PRs.
- Previews inherit secrets from `preview-base-stage` (default `staging`; production refused), copied on every deploy through a private temp file. A secret missing there fails the deploy with an error naming it and the `sst secret set <NAME> <value> --stage staging` command.
- New reusable `preview-cleanup.yml`: removes `pr-<n>` on PR close (no-op without a preview) and, on a schedule, any `pr-*` stage last deployed more than `ttl-minutes` (default 15) ago. Deletes the empty state object `sst remove` leaves behind.
- New optional secret `nonprod-token`: sent as `x-nonprod-token` by the staging and preview smoke checks, never production.

Non-prod edge (library):
- `nonprodGateInjection(tokenSha256Hex)`: CloudFront Function code for a Router's `edge.viewerRequest.injection` that requires a token (Basic auth password or `x-nonprod-token`). Only the token's SHA-256 is embedded.
- `applyEdgeNaming(...)`: names CloudFront Functions, KeyValueStores and cache policies `<app>-<stage>-...`; call first in `run()`.
- `edgeResourceName(app, stage, logical)`.

Verified and not verified: see `docs/usage.md`, Verification status.

## v0.3.0 (2026-11-17)

Released 2026-11-17. Release pipeline in `app-ci.yml`; backwards compatible (no `production-stage` = same behaviour as v0.2.x, except the smoke check now runs in its own job).
- On push to `main`: `deploy` (first stage) -> `smoke` -> `deploy-production` -> `smoke-production`. A failed smoke stops the run.
- New inputs: `production-stage`, `smoke-command`.
- Production job uses `environment: production` and the environment variable `AWS_DEPLOY_ROLE_ARN_PRODUCTION`; see `docs/usage.md`.
- The smoke check no longer runs inside the deploy job; it runs in a job with no AWS credentials.
- Verified on a real run (staging -> smoke -> production -> smoke) and with negative tests; see `docs/usage.md`, Verification status.
- Upgrade: bump the `uses:` tag to `v0.3.0`. To add production, set `production-stage: production` and give your production role a trust on the `production` GitHub environment (see the offering runbook linked in usage.md).

## v0.2.1 (2026-11-16)

Released 2026-11-16. Documentation only; no code or workflow changes, so upgrading is optional.
- New troubleshooting section: SST's "Unexpected error" on an unknown stage, the `AWS_PROFILE` guard,
  AccessDenied after a stage rename, and removing a stage whose name is no longer valid.
- New verification status: `defaultTags` confirmed on a real deploy; `allowedAccountIds` enforcement
  still unverified.

## v0.2.0 (2026-11-16)

Released 2026-11-16.

**BREAKING: renamed from `tribute` to `sst-foundation`.** Upgrade steps:
1. Replace the dependency: `npm rm tribute && npm i --save-exact github:15davidallison/sst-foundation#v0.2.0`
2. Rename `tributeApp` to `foundationApp` (and `TributeAppOptions` to `FoundationAppOptions`).
3. Change workflow references from `15davidallison/tribute/...` to `15davidallison/sst-foundation/...@v0.2.0`.

Fixes and additions:
- `sst.config.ts` must import dynamically: SST rejects top-level imports. The docs show the pattern.
- Consumers need `"allowImportingTsExtensions": true` in `tsconfig.json`, because the package ships
  TypeScript source.
- `app-ci.yml` now passes `--stage` to `sst install`, so apps no longer fail on SST's default stage name.
- New `sst-install` input on `app-ci.yml` (default `true`) to skip `sst install` in non-SST repos.
- MIT license, and a documented eject procedure for handing an app off.

## v0.1.0

Released 2026-11-16. Initial release, published as `tribute`.
- Stage model: `production`, `staging`, `dev-<name>`, `pr-<n>` (15 min preview TTL); unknown names throw.
- Default tags: `client`, `app`, `env`, `stage`, `managed-by`.
- Account map with per-stage overrides, `AWS_PROFILE` mismatch guard and `allowedAccountIds` pinning.
- `tributeApp()` for `sst.config.ts`.
- Reusable workflow `app-ci.yml`: lint, typecheck, optional tests, OIDC deploy on `main`, smoke check.
