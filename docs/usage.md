# Usage reference

Everything below is exported from `@opinionatedsoftware/sst-foundation` (source: `src/index.ts`), unless a section names another entry point.
The npm package ships compiled JavaScript with type declarations (and the source, for the maps), so it loads in
`sst.config.ts`, in bundled functions, and in plain Node (`node --test`, `node --watch`).

## Setup requirements

- **Dynamic imports in `sst.config.ts`.** SST rejects top-level imports there ("top level imports - this
  is not allowed"). Import inside `app()`, which may be `async`:
  `const { foundationApp } = await import("@opinionatedsoftware/sst-foundation");`
- **An explicit, valid stage on every SST command.** SST's default stage is your username, which
  `foundationApp` rejects. Use `--stage production|staging|dev-<name>|pr-<n>` (or `acct-<alias>`, below). This includes
  `sst install`, which `app-ci.yml` handles for you.
- **Running locally with `AWS_PROFILE` exported:** use `env -u AWS_PROFILE npx sst ...`, or the profile
  guard will refuse to run.
- **Same version twice:** the npm dependency and the workflows' `uses: …@vX.Y.Z` name the same release. Both come
  from one tag: the tag's `publish` workflow puts that version on npm.

## Eject (hand an app off without the library)

1. Copy `node_modules/@opinionatedsoftware/sst-foundation/src` into the app (for example `infra/foundation/`).
2. Point the dynamic import in `sst.config.ts` at the local copy and remove the dependency.
3. Copy `.github/workflows/app-ci.yml` into the app's workflows and call it as a local workflow.
4. If the app uses sign-in, depend on `@opinionatedsoftware/doorman` directly and import from it instead of the
   `doorman` entry points.

5. If the app keeps SLO history, add the AWS SDK clients listed under "SLO history" as direct dependencies, if they
   aren't already, and import `slo` from the copy.

The library's only required runtime dependency is doorman. The parts used at deploy time make no network calls, and
nothing calls a service of ours. SLO history, if the app uses it, calls the app's own URL and its own AWS account.

## Stages

`classifyStage(stage)` returns a `StagePolicy` or throws for unknown names.

| Stage | `kind` | `env` | `removal` | `protect` | Notes |
|---|---|---|---|---|---|
| `production` | `production` | `production` | `retain` | `true` | Live |
| `staging` | `staging` | `nonprod` | `remove` | `false` | Long-lived non-prod |
| `dev-<name>` | `dev` | `nonprod` | `remove` | `false` | `<name>`: lowercase letters, digits, `-`, max 21 chars |
| `pr-<number>` | `preview` | `nonprod` | `remove` | `false` | `ttlMinutes: 1440` (24 h) |
| `acct-<alias>` | `account` | `production` | `retain` | `true` | One stage per AWS account; `<alias>`: lowercase letters, digits, `-`, max 30 chars, no leading or trailing `-` |

`ttlMinutes` is advice for a cleanup job; sst-foundation does not delete stages itself.

### Account stages (`acct-<alias>`)

For an app that manages resources belonging to a whole AWS account rather than to one environment (for example
IAM roles and the GitHub OIDC provider), deploy one stage per account. Give `foundationApp` an `AccountStageMap`
instead of the usual map:

```ts
// accounts.ts
export const accounts = {
  accounts: {
    example: { account: "111111111111", profile: "example-power", region: "us-west-2" },
  },
};
```

```sh
npx sst diff --stage acct-example
```

- Such an app deploys only `acct-<alias>` stages, and only for aliases in its map. A normal app can't deploy an
  `acct-*` stage.
- Account stages are protected and retained like `production`, and tagged `env=production`. The teardown override
  doesn't apply to them, and `app-ops.yml` rejects them: changes go through the app's own pipeline (see
  "Building blocks", for example `sst-diff` on pull requests and an approved apply).

## Tags

`defaultTags({ client, app, policy })` returns:

| Tag | Value |
|---|---|
| `client` | client slug, e.g. `acme` |
| `app` | app name, e.g. `acme-site` |
| `env` | `production` or `nonprod` |
| `stage` | full stage name |
| `managed-by` | `sst` |

`foundationApp` applies these through the AWS provider's `defaultTags`. To split prod and non-prod cost
inside one account, activate `client`, `app` and `env` as cost-allocation tags in the AWS management
account (a manual, one-time step).

## Accounts

```ts
interface Target { account: string; profile: string; region: string }
interface AccountMap {
  production: Target;
  nonprod: Target;
  overrides?: Record<string, Target>; // exact stage name → target
}
```

- `resolveTarget(map, stage, env)`: an `overrides` entry for the exact stage wins, otherwise `map[env]`.
- A shared account for prod and non-prod is the default: give both entries the same target. A separate
  production account is the same map with a different `production` entry.
- `assertProfile(target, environ?)`: throws if `AWS_PROFILE` is set and differs from `target.profile`.
  Skipped in GitHub Actions (`GITHUB_ACTIONS=true`), where credentials come from the OIDC role.
- `foundationApp` also sets `allowedAccountIds: [target.account]`, so a deploy to the wrong account fails.

## `foundationApp(opts, input, environ?)`

Returns the object SST expects from `app()`:

| Field | Value |
|---|---|
| `name` | `opts.name` |
| `home` | `"aws"` |
| `removal`, `protect` | from the stage policy |
| `providers.aws` | `region`, `allowedAccountIds`, `defaultTags`, and `profile` (omitted in CI) |

`environ` defaults to `process.env`; pass an object in tests.

## Reusable workflow: `app-ci.yml`

Call it with `uses: 15davidallison/sst-foundation/.github/workflows/app-ci.yml@<tag>`. The calling job must
grant `permissions: { contents: read, id-token: write, pull-requests: write, deployments: write }`: `id-token` for the OIDC deploy,
`pull-requests` for the preview comment (v0.4.0), `deployments` for deployment records (v0.5.0). A missing one stops the run
before it starts (`startup_failure`).

Every deploy (staging, production, previews) records a **GitHub deployment** for its stage: the commit, `environment_url`
(the output named by `site-url-output`, default `url`), and `payload: { sstFoundation: 1, app, stage, account, region }`
(`app-name` input, default the repository name). Status `success` or `failure`; recording never fails the release.
Removed previews are marked `inactive`. Deployment consoles read these records for "what is deployed where".

Jobs, on push to `main` (pull requests run `checks` only):

```
checks -> deploy (deploy-stage) -> smoke -> deploy-production (production-stage) -> smoke-production
```

- `deploy` runs only if `role-arn` is set. `smoke` has no AWS credentials. If `smoke` fails, `deploy-production` never runs.
- `deploy-production` runs only if `production-stage` is set. It declares `environment: production`, so its OIDC
  subject is `repo:<owner>/<repo>:environment:production` (immutable-prefix form on newer repos). The production role must
  trust exactly that, and the `production` GitHub environment should restrict deployment branches to `main`.
- The production role ARN is read from the **environment variable** `AWS_DEPLOY_ROLE_ARN_PRODUCTION` on the `production`
  environment. It is not an input, because environment variables are visible only to a job that names the environment.
- The first-stage job declares **no** environment, on purpose: adding one would change its OIDC subject and break a non-prod role
  that trusts `main` and `pull_request`.
- A failed `smoke-production` leaves production changed and the run red; there is no automatic rollback.

| Input | Default | Meaning |
|---|---|---|
| `deploy-stage` | required | Stage deployed on push to `main` |
| `role-arn` | `""` | OIDC deploy role. Empty = checks only |
| `aws-region` | `us-west-2` | Region for the credentials step |
| `node-version` | `24` | |
| `lint-command` | `npm run lint` | |
| `typecheck-command` | `npm run typecheck` | |
| `test-command` | `""` | Empty = skip |
| `smoke-url-output` | `url` | Key in `.sst/outputs.json` to GET after deploy; empty = skip |
| `smoke-expect-jq` | `""` | Optional `jq -e` expression the JSON body must satisfy |
| `smoke-command` | `""` | Optional extra smoke test, run after the URL check with `SMOKE_URL` and `SMOKE_STAGE` set (e.g. `npm run smoke`) |
| `production-stage` | `""` | Stage deployed after staging smoke passes (normally `production`). Empty = no production jobs |

Customizing:
- **Inputs** cover commands, stage, region and smoke check.
- **Extra jobs:** add jobs to the caller workflow with `needs: ci`.
- **Your own pipeline:** write your own jobs from the building blocks below (same steps the reusable workflows use).
- **Opt out:** write your own workflow and don't call this one.

The deploy jobs serialize per stage (`concurrency: deploy-<stage>`, never cancelled mid-deploy). GitHub keeps at most one waiting run per group, so two quick merges can skip the older one's pipeline; the newer run deploys the newer commit.

## Building blocks (composite actions)

`app-ci.yml`, `app-ops.yml` and `preview-cleanup.yml` are built from composite actions in `.github/actions/`. An app
that needs a different pipeline uses the same blocks in its own jobs, pinned to the same tag:
`uses: 15davidallison/sst-foundation/.github/actions/<block>@<tag>`. The job keeps what only a job can set: `permissions`
(`id-token: write` to assume a role, `deployments: write` for records), `environment:` (which decides the OIDC subject),
and `concurrency`.

| Block | Does | Inputs (required in bold) | Outputs |
|---|---|---|---|
| `setup` | checkout (no persisted credentials), Node with the npm cache, `npm ci`, optional `sst install` | `node-version`, `ref`, `sst-install`, `stage` | |
| `aws-login` | assume a role with GitHub OIDC | **`role-arn`**, **`session-name`**, `region` | |
| `record-start` | create the stage's GitHub deployment record, `in_progress` | **`app-name`**, **`stage`**, **`region`**, **`sha`**, `action` | `id` |
| `copy-secrets` | Copy one stage's secret values to another (previews). Never prints names or values; refuses values spanning several lines | **`from`**, **`to`**, `production-stage` | none |
| `sst-deploy` | `sst deploy`, then read URLs from `.sst/outputs.json`; names missing secrets when `secrets-from` is set | **`stage`**, `url-output`, `site-url-output`, `secrets-from` | `url`, `site` |
| `record-outcome` | post the outcome to the record (or create one) | **`outcome`**, **`app-name`**, **`stage`**, **`region`**, **`sha`**, `deployment-id`, `action`, `site-url-output`, `account`, `site` | |
| `gate-code` | Read the non-prod gate code from SSM `/qa/<app>/nonprod-gate-token` (or, with `rotate`, write a new one first; staging only); mask it and export `NONPROD_GATE_TOKEN` and `NONPROD_GATE_TOKEN_SHA256` to the job's later steps. Never prints it; no-op on production | **`app-name`**, **`stage`**, `production-stage`, `rotate`, `allow-missing` | env only |
| `sign-in-window` | Open or end a timed window on a gated stage ("Timed windows" below) | **`action`**, **`app-name`**, **`stage`**, `minutes` | |
| `smoke` | GET the URL (200, optional `jq`), then an optional command; no AWS credentials needed. Sends `NONPROD_GATE_TOKEN` if a `gate-code` step exported it, else `nonprod-token` | `url`, `stage`, `expect-jq`, `command`, `nonprod-token` | |
| `sst-diff` | `sst diff --json` to a file, unmodified, and its SHA-256 (bind an approval to the exact diff: re-run before applying and compare) | **`stage`**, `path` | `path`, `sha256` |

Example, a plan job on pull requests:

```yaml
jobs:
  plan:
    runs-on: ubuntu-24.04
    permissions: { contents: read, id-token: write }
    steps:
      - uses: 15davidallison/sst-foundation/.github/actions/setup@<tag>
      - uses: 15davidallison/sst-foundation/.github/actions/aws-login@<tag>
        with: { role-arn: "${{ vars.PLAN_ROLE_ARN }}", session-name: plan }
      - id: diff
        uses: 15davidallison/sst-foundation/.github/actions/sst-diff@<tag>
        with: { stage: staging }
```

Inside this repo's reusable workflows the blocks are referenced as `$/.github/actions/<block>`, which GitHub resolves
against the workflow file's own repository at the running commit, so a caller pinned to a tag runs that tag's blocks.

## Operations: `app-ops.yml` (redeploy, rollback, teardown)

A reusable workflow for one-off operations on a deployed stage, run with `workflow_dispatch` from `main` (by hand, or by
a deployment console). Add to the app repo, e.g. `.github/workflows/ops.yml`:

```yaml
name: ops
on:
  workflow_dispatch:
    inputs:
      action: { description: "what to do", required: true, type: choice, options: [redeploy, rollback, teardown, rotate-gate-code] }
      stage: { description: "production, staging or pr-<n>", required: true, type: string }
      sha: { description: "rollback: full commit of an earlier successful deploy", required: false, type: string }
      requested-by: { description: "who asked", required: false, type: string }
permissions:
  contents: read
jobs:
  ops:
    uses: 15davidallison/sst-foundation/.github/workflows/app-ops.yml@v0.5.0
    permissions: { contents: read, id-token: write, deployments: write }
    with:
      action: ${{ inputs.action }}
      stage: ${{ inputs.stage }}
      sha: ${{ inputs.sha }}
      requested-by: ${{ inputs.requested-by }}
      role-arn: ${{ vars.AWS_DEPLOY_ROLE_ARN }}
      smoke-expect-jq: '.ok == true' # same as your app-ci call
      nonprod-gate: true # same as your app-ci call
```

- **redeploy**: deploys the newest commit with a successful deployment record on that stage, then smoke.
- **rollback**: deploys `sha`, which must have a successful deployment on that stage (otherwise refused), then smoke.
  Production rollback goes straight to production; it doesn't pass through staging.
- **teardown**: `sst remove`. Previews also lose their state object. Production is `protect: true`; this job alone sets
  `SST_FOUNDATION_TEARDOWN=<app>/production`, which makes `foundationApp` lift `protect` for that app's production only.
  `removal` stays `retain`, so stateful resources (buckets, tables) are **kept** and keep billing until removed by hand.
  All the stage's deployment records are marked `inactive`.
- **rotate-gate-code** (staging, `nonprod-gate: true`): writes a new random code to SSM, redeploys staging at the commit
  it runs, smokes it with the new code, then redeploys every live preview at its commit. Rotating is also revoking. The
  first run creates the parameter. If the staging deploy fails after the write, staging rejects every code until a
  re-run or redeploy (fails closed).
- **gate-off**, **gate-on**, **real-sign-in**, **test-sign-in** (staging and previews, `timed-windows: true`): see "Timed
  windows" below. They deploy nothing and record no deployment.
- Roles and trust are app-ci's: the non-prod job's OIDC subject is `...:ref:refs/heads/main`, the production job uses
  `environment: production`. No trust changes. Concurrency groups match app-ci's, so an operation never overlaps a deploy.
- The run summary shows the action, stage, commit and `requested-by`.

## Preview stages: `preview` and `preview-cleanup.yml`

Opt in with `preview: true` on the `app-ci.yml` call. A PR whose head branch starts with `preview/` (input `preview-branch-prefix`; empty = every PR) then deploys `pr-<n>` (non-prod role, OIDC subject `...:pull_request`), smoke-tests it, and comments the URL. The `ci` job's `permissions` must include `pull-requests: write`. Dependabot and fork PRs get `checks` only.

Removal is a separate small workflow in the app, calling `preview-cleanup.yml` on `pull_request: closed` (removes that PR's stage) and on `schedule`, hourly is plenty (removes `pr-*` stages whose state object in the SST state bucket was last written over `ttl-minutes` ago, default 1440 = 24 h). The header of `preview-cleanup.yml` has a copy-paste example. GitHub runs schedules best-effort and often hours late, so a preview lasts at least 24 h after its last push and sometimes several hours more; closing the PR removes it right away. Design and risks: offering `docs/runbooks/05-preview-stages.md`. Previews inherit secrets from a base stage (`preview-base-stage`, default `staging`, never production): each preview deploy copies its values to `pr-<n>`. Treat staging as the base environment and use non-production values there. Every value must be on one line (store PEM keys base64-encoded and decode in the app): a multi-line value stops the copy, which never prints names or values. A secret not set on staging fails the preview with the secret's name and the `sst secret set ... --stage staging` command. Note that PR workflow code can read what the non-prod role can read, including staging secrets, so only preview branches you trust.

Status: proven except the scheduled sweep (see Verification status).

## Non-prod edge: CloudFront gate

Put non-production stages behind a CloudFront Router whose function rejects requests without the gate code; the function URLs become `AWS_IAM` (origin access control), so the gate can't be bypassed. Design and IAM: offering `docs/runbooks/06-nonprod-edge.md` (the gate) and `12-gate-codes.md` (where the code lives, rotation).

The code has one copy: the SSM SecureString `/qa/<app>/nonprod-gate-token` in the app's account. With `nonprod-gate: true` on `app-ci.yml`, `app-ops.yml` and `preview-cleanup.yml`, a `gate-code` step reads it before every non-prod deploy or removal and exports its SHA-256 as `NONPROD_GATE_TOKEN_SHA256`, which `sst.config.ts` passes to the gate; non-prod smoke checks send the code. Create and rotate it with the ops action `rotate-gate-code`. The non-prod deploy role needs `ssm:GetParameter`, `ssm:PutParameter`, `ssm:AddTagsToResource` and `ssm:ListTagsForResource` on that parameter (KMS via SSM it already has).

```ts title="sst.config.ts"
async run() {
  const { applyEdgeNaming, nonprodGateHashFromEnv, nonprodGateInjection } = await import("@opinionatedsoftware/sst-foundation");
  applyEdgeNaming({ transform: $transform, cloudfront: aws.cloudfront, app: $app.name, stage: $app.stage });
  const router = $app.stage !== "production"
    ? new sst.aws.Router("Edge", {
        protection: "oac",
        edge: { viewerRequest: { injection: nonprodGateInjection(nonprodGateHashFromEnv()) } },
      })
    : undefined;
  const api = new sst.aws.Function("Api", { handler: "src/api.handler", url: router ? { router: { instance: router } } : true });
  return { url: api.url };
}
```

- The hash is read from the environment, not with `aws.ssm.getParameter`: that would store the plain code in Pulumi state. `nonprodGateHashFromEnv` throws when the variable is missing, so a gated stage never deploys ungated. Locally, export it first (the command is in its doc comment).
- The code is `openssl rand -hex 32` (rotation makes it), never a human-chosen password.
- Browser: the Basic auth prompt; any username, the code as password. Agents/CI: header `x-nonprod-token`.
- `protection: "oac"` needs `x-amz-content-sha256` on POST/PUT from clients; use `"oac-with-edge-signing"` when an app needs browser POSTs.
- Before v0.10.0 the hash was the SST secret `NonprodGateTokenSha256` and the code a repo secret passed as `nonprod-token`; both still work, see the changelog to move.

## Timed windows: real sign-in and gate off

A gated stage usually signs in with a fixed code. Two windows of 15, 60 or 240 minutes change that for a while, without
a deploy, and end by themselves:

| `app-ops` action | Effect |
|---|---|
| `real-sign-in` | Real codes instead of the fixed one; the gate stays on |
| `gate-off` | No gate code needed, with real codes for the same time |
| `test-sign-in`, `gate-on` | End them early |

While a gate is off, sign-in always uses real codes: `gate-off` turns them on before it opens the gate, they last a
minute longer, and `test-sign-in` is refused while the gate of any stage that shares the sign-in is off or has just
closed. Previews share staging's doorman table, so real sign-in applies to staging and all its previews; each stage has
its own gate.

To use them, all four together:

1. doorman gets both providers, `codes` (real) and `testCodes` (fixed): doorman's README, "Timed real sign-in".
2. `nonprodGateInjection(nonprodGateHashFromEnv(), { timedGateOff: true })`. Without the option the gate never opens.
3. The app's `ops.yml` passes `timed-windows: true` and a `minutes` input, and lists the four actions.
4. The non-prod deploy role gets `dynamodb:GetItem` and `dynamodb:UpdateItem` on `<app>-staging-doorman` for the partition
   `SETTINGS` (attributes `pk`, `sk`, `realSignInUntil`, `gateOffUntil:*` are enough), `cloudfront:ListKeyValueStores`, and
   `cloudfront-keyvaluestore:DescribeKeyValueStore` and `PutKey`.

The app's table must be named `<app>-staging-doorman`, and the stage's Router must have the only KeyValueStore named
`<app>-<stage>-…KvStore…` (`applyEdgeNaming` does this). The end times are `gate-off-until` in that store, which the gate
reads only for requests without the right code, and `realSignInUntil` in the table's `SETTINGS`/`signin` item.

## Sign-in: doorman

sst-foundation depends on [doorman](https://github.com/15davidallison/doorman) (phone sign-in, roles and team
management, deployed inside each app) at an exact version, and re-exports it, so an app gets doorman's version from
sst-foundation and never lists doorman itself (two listings could install two copies):

| Import | Is doorman's |
|---|---|
| `@opinionatedsoftware/sst-foundation/doorman` | `@opinionatedsoftware/doorman` |
| `@opinionatedsoftware/sst-foundation/doorman/hono` | `…/hono` |
| `@opinionatedsoftware/sst-foundation/doorman/dynamo` | `…/dynamo` |
| `@opinionatedsoftware/sst-foundation/doorman/client` | `…/client` |
| `@opinionatedsoftware/sst-foundation/doorman/react` | `…/react` |

Usage, options and the table schema are in doorman's README. Install the peer dependencies for the entry points you
use (`hono`; `@aws-sdk/client-dynamodb` and `@aws-sdk/lib-dynamodb`; `react`): they're optional, so apps that don't
sign anyone in install nothing extra. The CHANGELOG names the doorman version each release carries.

## SLO history

An app can keep its own SLO results, in its own AWS account, for as long as it wants. A function that runs every minute
checks the app's URL and reads its request counts, and stores good and total counts in a DynamoDB table in four tiers:

| Tier | Kept by default |
|---|---|
| 1 minute | 1 day |
| 10 minutes | 7 days |
| 1 hour | for good |
| 1 day | for good |

Slots hold counts, not percentages, so any window (30 days, a year, one year against another) is a sum of its slots, not
an average of averages. Slots are in UTC.

### What it doesn't do

- **It isn't alerting.** It records results. For alerts, use CloudWatch alarms, including one on this function's errors.
- **It isn't independent monitoring.** The check runs in the app's own account and region. An AWS problem that stops both
  leaves minutes missing rather than bad, so always show `coverage` (below) next to an uptime figure. If you owe someone
  an uptime commitment, add a check from outside AWS.
- **Uptime is sampled** once a minute, so an outage shorter than that can go unseen.

### Setup

| Entry point | What's in it |
|---|---|
| `…/slo` | `sloJob` (the scheduled function), `urlCheck`, `summarize`, `rollup`, `sloTable`, `MemorySloStore`. No AWS SDK. |
| `…/slo/hono` | `requestCounts`, middleware that counts requests and 5xx answers as CloudWatch metrics. |
| `…/slo/aws` | `DynamoSloStore`, `cloudWatchRequests`, `gateHeaders`. Needs `@aws-sdk/client-cloudwatch`, `client-dynamodb`, `lib-dynamodb` and `client-ssm`. |

1. Count requests. Register the middleware before everything else, so it sees the final status:

   ```ts
   app.use("*", requestCounts({ namespace: "acme-site", stage: process.env.APP_STAGE ?? "" }));
   ```

2. Write the job:

   ```ts title="api/slo.ts"
   import { sloJob, urlCheck } from "@opinionatedsoftware/sst-foundation/slo";
   import { cloudWatchRequests, DynamoSloStore, gateHeaders } from "@opinionatedsoftware/sst-foundation/slo/aws";

   export const handler = sloJob({
     store: new DynamoSloStore(process.env.SLO_TABLE ?? ""),
     slos: {
       uptime: urlCheck({ url: process.env.HEALTH_URL ?? "", headers: gateHeaders(process.env.GATE_PARAMETER) }),
       requests: cloudWatchRequests({ namespace: "acme-site", stage: process.env.APP_STAGE ?? "" }),
     },
   });
   ```

   A missing table name, URL or stage throws when the function starts, so it shows as an error and not as downtime.

3. Create the table and the schedule in `sst.config.ts`, inside `run()`:

   ```ts
   const { sloTable } = await import("@opinionatedsoftware/sst-foundation/slo");
   const table = new sst.aws.Dynamo("Slo", { ...sloTable });
   const gateParameter = ""; // on a gated stage: `/qa/${$app.name}/nonprod-gate-token`

   new sst.aws.CronV2("SloJob", {
     schedule: "rate(1 minute)",
     event: { time: "<aws.scheduler.scheduled-time>" }, // EventBridge Scheduler fills this in
     function: {
       handler: "api/slo.handler",
       timeout: "60 seconds",
       environment: {
         SLO_TABLE: table.name,
         HEALTH_URL: "https://acme.example/api/health",
         APP_STAGE: $app.stage,
         GATE_PARAMETER: gateParameter,
       },
       permissions: [
         { actions: ["dynamodb:Query", "dynamodb:PutItem"], resources: [table.arn] },
         { actions: ["cloudwatch:GetMetricData"], resources: ["*"] }, // has no resource-level permissions
         // on a gated stage also ssm:GetParameter on the parameter, and kms:Decrypt on its key
       ],
     },
   });
   ```

   Keep the `event` line: its `time` decides which minute a run counts for. Without it a retried run counts for the minute
   it ran in. (The older `sst.aws.Cron` sends a `time` by itself.) Run the job every minute; other intervals aren't
   supported, and some would never roll up.

### Reading results

```ts
const to = Date.now();
const from = to - 30 * 86_400_000;
const { ratio, budgetLeft, coverage } = summarize(await store.read("uptime", "1h", from, to), 0.999, { expected: 30 * 1440 });
```

`ratio` is good out of total, `budgetLeft` the share of the error budget left (negative when overspent), and `coverage` the
share of expected checks that were made. `expected` only makes sense for checks, one a minute; leave it out for requests.

### What counts

- **Uptime**: one check a minute, good on a 2xx, bad when two tries fail. Point it at an endpoint that exercises the
  app's dependencies.
- **Unknown minutes** aren't counted either way: the check didn't run, ran two minutes late or more, or wasn't let through
  the gate. Without `headers` there is no gate, and a 401 is bad like any other failure.
- **Requests**: a 5xx is a failure. `requestCounts` leaves out paths with a `/health` segment (`ignore` changes that), so
  checks don't drown out real requests. A request that never reaches the app, or that ends in a crash or timeout, isn't in
  these counts; uptime covers those.

### Changing the defaults

- **Retention**: `new DynamoSloStore(table, { keep: { "1m": 14, "1h": 730 } })`, in days or `"forever"`. Tiers left out
  keep their default. A slot's expiry is set when it's written, so a change applies to slots written from then on. A tier
  has to outlive the next one's slot plus the lookback, or `sloJob` throws. Slot lengths are fixed.
- **Lookback**: every ten minutes the job re-reads the last `lookbackMinutes` (180), which repairs shorter interruptions
  by itself. After a longer one, raise it for one deploy. The 1-minute tier limits how far it can reach: just under a day by
  default, more with a longer `keep`. CloudWatch has 1-minute metrics for 15 days. A missed uptime check can't be made up.
- **Other SLOs**: add an entry to `slos`, with any name. A source is either `{ check }`, which returns this minute's
  `{ good, total }` (or `undefined` when it can't tell), or `{ counts }`, which returns per-minute slots for a period and
  throws when it can't get them all. Anything that can be put as good out of total fits. A name is part of the stored key,
  so renaming an SLO starts a new history.

## Log retention

`logRetention(stage)` gives a value for `logging.retention` on `sst.aws.Function`: `"3 months"` in production (account
stages included) and `"1 month"` everywhere else. To set your own:
`logRetention($app.stage, { production: "1 year", nonprod: "1 week" })`. SLO history doesn't depend on it.

## Secrets and config

- Secrets: declare `new sst.Secret("Name")`; set values with `sst secret set Name --stage <stage>`.
  Values never appear in code, fixtures, logs or docs.
- Non-secret config: SSM parameters under `/<app>/<stage>/<key>`. SST already prefixes resource names
  with `<app>-<stage>`; don't add a second naming scheme.

## Troubleshooting

- **`✕ Unexpected error occurred` from SST, with no detail.** SST hides errors thrown while evaluating
  `sst.config.ts`. Re-run with `--print-logs` and look for the real message. The usual one is
  `Unknown stage "<name>"`: you ran SST without `--stage`, so it used your username. Pass
  `--stage production|staging|dev-<name>|pr-<n>`.
- **`AWS_PROFILE=... does not match pinned profile ...`.** Your shell exports `AWS_PROFILE`. Run
  `env -u AWS_PROFILE npx sst ...`.
- **AccessDenied in CI right after renaming a stage.** The deploy role's policy is usually scoped by
  resource name to the stage (for example `my-app-staging-*`). Renaming a stage means updating that
  policy; OIDC itself is fine if the role was assumed.
- **Removing a stage that is no longer a valid name** (for example an old `sandbox`): current config
  rejects it. Check out the commit that predates the rename in a scratch directory and run
  `sst remove --stage <old>` there.

## Verification status

- **Verified (v0.2.0 on a real deploy):** `defaultTags` reach AWS. A Lambda function and its log group
  carried `client`, `app`, `env`, `stage` and `managed-by`. The IAM role was not checked, because the
  tagging API does not list IAM roles.
- **Verified (2026-11-17):** `allowedAccountIds` is enforced. With the allow-list set to a different account
  than the credentials resolve to, `sst diff` failed with `AWS account ID not allowed: <account>` on the first
  provider call, before any plan.
- **Verified (2026-11-17, v0.3.0 pipeline on a real app):** staging deploy, smoke, production deploy under
  `environment: production`, production smoke all ran in order, and each deploy job assumed its own role.
  A `needs:`-gated job can use a different environment than its predecessor. Denied as expected: a PR job
  or a non-`main` branch job using the production role, and a non-`main` branch job using the non-prod
  role. Jobs that declare `environment: production` from a non-`main` ref are refused by GitHub's deployment
  branch rule, not by AWS (AWS would accept that subject), so the environment must keep that rule.
- **Verified (2026-11-17, v0.4.0 previews on donut-nook):** a `preview/` PR deploys `pr-<n>`, smoke passes and one
  comment is posted; a push redeploys the same stage and updates the comment; closing the PR removes the stage
  and its state object; a non-`preview/` branch gets no preview. A linked secret with no value fails the deploy
  (`SecretMissingError`) after partially creating the stage; with inheritance from `staging` the preview passed.
- **Verified (2026-11-17, non-prod gate on a donut-nook preview):** no or wrong token 401 with a Basic challenge,
  token 200 (CI smoke), direct function URL `AWS_IAM` and unsigned 403; removal deleted every CloudFront resource.
  A distribution takes about 3 minutes to create and about 25 to delete.
- **Verified (2026-11-23, v0.6.0-rc.1 on donut-nook):** blocks referenced with `$/` from a private caller pinned to a tag or branch resolve to sst-foundation at that ref. Preview PR (checks, deploy, smoke, comment, record; cleanup on close with a teardown record), push to `main` (staging, smoke, production, `record-production`, production smoke) and an `ops.yml` staging redeploy all ran with the same records as v0.5.0.
- **Not verified:** an `acct-<alias>` stage on a real deploy (unit-tested only); `sst-diff`'s output (that `sst diff --json` prints only JSON on stdout; the block fails if not); the scheduled TTL sweep (schedules run only on `main`; first app adoption will prove it); the
  gate on `staging` of a real app (proven on a preview stage only); whether Dependabot-triggered runs can request
  an OIDC token (previews skip Dependabot regardless).

## Known limitations

- No component wrappers (Lambda, ECS). Define resources directly with SST components.
- `protection: "oac"` rejects browser POST/PUT bodies (clients must send `x-amz-content-sha256`); use
  `"oac-with-edge-signing"` when an app needs them.
- Previews behind CloudFront are possible but slow to remove (~25 min); the default keeps previews off CloudFront.
- No automatic rollback: a failed production smoke check leaves production changed and the run red.
