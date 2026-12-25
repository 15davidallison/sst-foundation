import { classifyStage } from "./stages.ts";

type Chosen<O, K extends string, Default extends string> = O extends Record<K, infer V extends string> ? V : Default;

/**
 * How long a stage's function logs are kept, for `logging.retention` on `sst.aws.Function`: 90 days in production (account
 * stages included), 30 everywhere else. An app can set either, with any value SST accepts:
 *   logRetention($app.stage, { production: "1 year" })
 * The return type is the exact values, so SST's own type checks them where the result is used.
 */
export function logRetention<const O extends { production?: string; nonprod?: string } = Record<never, never>>(
  stage: string,
  keep?: O,
): Chosen<O, "production", "3 months"> | Chosen<O, "nonprod", "1 month">;
export function logRetention(stage: string, { production = "3 months", nonprod = "1 month" }: { production?: string; nonprod?: string } = {}): string {
  return classifyStage(stage).env === "production" ? production : nonprod;
}
