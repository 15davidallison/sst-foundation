import { classifyStage } from "./stages.ts";

// Default names for every app (offering decisions 2026-12-07, runbook 14): production at `<app>.<base>`, every other
// stage at `<stage>.<app>.<base>` (staging.<app>…, pr-<n>.<app>…, dev-<name>.<app>…). locksmith makes the app's zone
// `<app>.<base>` and one us-east-1 certificate for `<app>.<base>` and `*.<app>.<base>` in the app's account, so each
// stage only adds its own alias records: no certificate per stage, nothing to validate.
//
//   const d = appDomain({ app: $app.name, stage: $app.stage, zoneId: "Z…", certificateArn: "arn:aws:acm:us-east-1:…" });
//   new sst.aws.Router("Edge", { domain: { name: d.name, cert: d.certificateArn, dns: sst.aws.dns({ zone: d.zoneId }) } });
//
// A client's own production domain (redirecting `<app>.<base>` to it) isn't here yet: the first one gets designed then.

export const DEFAULT_BASE_DOMAIN = "opinionatedsoftware.org";

const APP_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface AppDomainOptions {
  app: string;
  stage: string;
  /** The app's own zone `<app>.<base>` (locksmith output `zoneIds`). */
  zoneId: string;
  /** The app's shared certificate in us-east-1 (locksmith output `certificates`). */
  certificateArn: string;
  /** Defaults to `production`. */
  productionStage?: string;
  /** Defaults to DEFAULT_BASE_DOMAIN. */
  baseDomain?: string;
}

export interface AppDomain {
  name: string;
  zoneId: string;
  certificateArn: string;
}

/** The host a stage is served at. Throws on stage names the stage model doesn't allow, and on account stages. */
export function appHost(app: string, stage: string, productionStage = "production", baseDomain = DEFAULT_BASE_DOMAIN): string {
  if (!APP_NAME.test(app)) throw new Error(`App name "${app}" isn't a DNS label (lowercase letters, digits, hyphens)`);
  if (stage === productionStage) return `${app}.${baseDomain}`;
  const kind = classifyStage(stage).kind;
  if (kind === "account") throw new Error(`Account stage "${stage}" has no web address`);
  if (kind === "production") throw new Error(`Stage "${stage}" is production but the app's production stage is "${productionStage}"`);
  return `${stage}.${app}.${baseDomain}`;
}

/** The Router `domain` inputs for a stage: its host, the app's zone and the shared certificate. */
export function appDomain(o: AppDomainOptions): AppDomain {
  if (!/^Z[A-Z0-9]{1,31}$/.test(o.zoneId)) throw new Error(`zoneId "${o.zoneId}" isn't a Route 53 zone id`);
  if (!/^arn:aws:acm:us-east-1:\d{12}:certificate\/[0-9a-f-]{36}$/.test(o.certificateArn))
    throw new Error(`certificateArn must be an ACM certificate in us-east-1 (CloudFront only uses those): "${o.certificateArn}"`);
  return { name: appHost(o.app, o.stage, o.productionStage, o.baseDomain), zoneId: o.zoneId, certificateArn: o.certificateArn };
}
