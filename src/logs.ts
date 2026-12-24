import { classifyStage } from "./stages.ts";

/**
 * How long a stage's function logs are kept, for `logging.retention` on `sst.aws.Function`: 90 days in production, 30
 * everywhere else.
 */
export function logRetention(stage: string): "1 month" | "3 months" {
  return classifyStage(stage).env === "production" ? "3 months" : "1 month";
}
