// CloudFront helpers: stage-scoped names for edge resources, and the non-prod access gate.
// Design and IAM: offering/docs/runbooks/06-nonprod-edge.md.
import { createHash } from "node:crypto";

const MAX_EDGE_NAME = 64; // CloudFront Function and KeyValueStore names: [A-Za-z0-9_-]{1,64}

/**
 * `<app>-<stage>-<logical>`, sanitized for CloudFront. Names longer than 64 characters are
 * truncated and suffixed with a short hash of the full name, so they stay unique and keep the
 * `<app>-<stage>-` prefix that the deploy role's IAM policy scopes on.
 */
export function edgeResourceName(app: string, stage: string, logical: string): string {
  const full = `${app}-${stage}-${logical}`.replace(/[^A-Za-z0-9_-]/g, "-");
  if (full.length <= MAX_EDGE_NAME) return full;
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 8);
  return `${full.slice(0, MAX_EDGE_NAME - 9)}-${hash}`;
}

/** The SST globals `applyEdgeNaming` needs, passed in so this module has no SST dependency. */
export interface EdgeNamingDeps {
  // biome-ignore lint/suspicious/noExplicitAny: SST's $transform is generic over Pulumi resource classes
  transform: (resource: any, cb: (args: any, opts: any, name: string) => void) => void;
  // biome-ignore lint/suspicious/noExplicitAny: the aws.cloudfront namespace from @pulumi/aws
  cloudfront: { Function: any; KeyValueStore: any; CachePolicy: any };
  app: string;
  stage: string;
}

/**
 * Give every CloudFront Function, KeyValueStore and cache policy a `<app>-<stage>-` name, since the deploy roles can
 * only update, publish or delete edge resources with their own stage's prefix. Call it first thing in `run()`:
 *   applyEdgeNaming({ transform: $transform, cloudfront: aws.cloudfront, app: $app.name, stage: $app.stage });
 * A name that already has the prefix is kept. Any other name is replaced, including one a component set itself: SST
 * names some functions explicitly with its own truncation, which can cut a long app name short (a Router's redirect
 * function can come out as `<first letters>-<stage>-…`, outside the deploy role's scope). A name that is not a plain
 * string (a Pulumi Output) can't be checked here and is left alone.
 */
export function applyEdgeNaming(deps: EdgeNamingDeps): void {
  const prefix = `${deps.app}-${deps.stage}-`;
  for (const resource of [deps.cloudfront.Function, deps.cloudfront.KeyValueStore, deps.cloudfront.CachePolicy]) {
    deps.transform(resource, (args, _opts, name) => {
      if (args.name === undefined || (typeof args.name === "string" && !args.name.startsWith(prefix))) {
        args.name = edgeResourceName(deps.app, deps.stage, name);
      }
    });
  }
}

/** The longest gate-off window, in minutes. The gate ignores an end time further away than this. */
export const MAX_GATE_OFF_MINUTES = 240;

export interface NonprodGateOptions {
  /**
   * Lets app-ops' `gate-off` open this stage for up to 240 minutes: requests without the token pass until the end time
   * in the key `gate-off-until` of the function's KeyValueStore. Turn it on only when nobody can sign in with a fixed
   * code meanwhile, e.g. with doorman's `testCodes` next to a real provider in `codes`. Needs a function that imports
   * `cf` from "cloudfront" and has a KeyValueStore, as an SST Router's does.
   */
  timedGateOff?: boolean;
}

/**
 * CloudFront Function code (for `edge.viewerRequest.injection` on a Router or site) that rejects
 * requests without the non-prod token. Accepts HTTP Basic auth (any user, token as password; what
 * browsers prompt for) or an `x-nonprod-token` header (agents, CI). Only the SHA-256 hex of the token
 * is embedded, so reading the function code does not reveal the token. Use a random token of at
 * least 32 bytes: a hash of a short or human-chosen password can be cracked offline.
 *
 * The code is one block, written compactly: a CloudFront Function may hold 10 KB, and a Router's own code fills most.
 */
export function nonprodGateInjection(tokenSha256Hex: string, opts: NonprodGateOptions = {}): string {
  if (!/^[0-9a-f]{64}$/.test(tokenSha256Hex)) {
    throw new Error("nonprodGateInjection: expected the token's SHA-256 as 64 lowercase hex characters");
  }
  // Read only when the token is missing or wrong. A missing key, or anything but a near end time, keeps the gate shut.
  // The extra minute allows for clock differences between the writer and the edge. The awaited value gets its own
  // variable: CloudFront's runtime doesn't document `await` inside call arguments.
  const timed = opts.timedGateOff
    ? `if(!ok)try{const v=await cf.kvs().get("gate-off-until"),l=Number(v)-Date.now();ok=l>0&&l<=${(MAX_GATE_OFF_MINUTES + 1) * 60_000}}catch(e){}\n`
    : "";
  return `
{const h=event.request.headers,a=h.authorization?h.authorization.value:"",x=h["x-nonprod-token"];
let t=x?x.value:"";
if(a.indexOf("Basic ")===0){const d=atob(a.slice(6));t=d.slice(d.indexOf(":")+1)}
let ok=t&&require("crypto").createHash("sha256").update(t).digest("hex")==="${tokenSha256Hex}";
${timed}if(!ok)return{statusCode:401,statusDescription:"Unauthorized",headers:{"www-authenticate":{value:'Basic realm="non-production", charset="UTF-8"'},"cache-control":{value:"no-store"}}};
delete h.authorization;delete h["x-nonprod-token"]}
`;
}

/**
 * The gate hash for `nonprodGateInjection`, from `NONPROD_GATE_TOKEN_SHA256`, which sst-foundation's `gate-code` block
 * exports before every deploy and removal (app-ci `nonprod-gate: true`). The hash is derived from the code's one copy in
 * SSM (`/qa/<app>/nonprod-gate-token`) on each deploy, so it can't go stale and previews follow a rotation on their next
 * deploy. Not read through Pulumi on purpose: `aws.ssm.getParameter` stores a SecureString's plain value in state.
 * Throws when the variable is missing, so a gated stage never deploys without its gate. Locally:
 *   export NONPROD_GATE_TOKEN_SHA256=$(aws ssm get-parameter --name /qa/<app>/nonprod-gate-token --with-decryption \
 *     --query Parameter.Value --output text | tr -d '\n' | sha256sum | cut -d' ' -f1)
 */
export function nonprodGateHashFromEnv(env: Record<string, string | undefined> = process.env): string {
  const hash = env.NONPROD_GATE_TOKEN_SHA256 ?? "";
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    throw new Error(
      "NONPROD_GATE_TOKEN_SHA256 isn't set (or isn't a SHA-256 hex): in CI pass `nonprod-gate: true` to app-ci/app-ops/preview-cleanup; locally see nonprodGateHashFromEnv's comment",
    );
  }
  return hash;
}
