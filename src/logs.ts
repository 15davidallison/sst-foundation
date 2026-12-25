import { classifyStage } from "./stages.ts";

/**
 * How long a stage's function logs are kept, for `logging.retention` on `sst.aws.Function`: 90 days in production (account
 * stages included), 30 everywhere else. An app can set either, with any value SST accepts:
 *   logRetention($app.stage, { production: "1 year" })
 */
export function logRetention<const P extends string = "3 months", const N extends string = "1 month">(
  stage: string,
  { production = "3 months" as P, nonprod = "1 month" as N }: { production?: P; nonprod?: N } = {},
): P | N {
  return classifyStage(stage).env === "production" ? production : nonprod;
}
