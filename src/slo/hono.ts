// Counts an app's requests for the request SLO, as CloudWatch metrics written in the embedded metric format (one JSON
// line per request on stdout). See docs/usage.md, "SLO history".
import type { MiddlewareHandler } from "hono";

export const REQUESTS_METRIC = "Requests";
export const REQUEST_FAILURES_METRIC = "RequestFailures";

export interface RequestCountsOptions {
  /** Metric namespace, usually the app's name. The metrics have one dimension, `Stage`. */
  namespace: string;
  stage: string;
  /** Paths left out. Default: health endpoints (`/health` and below), whose checks would drown out real requests. */
  ignore?: RegExp;
  write?: (line: string) => void;
}

/** Register it before everything else, so it sees the final status. A 5xx is a failure; a 4xx is the caller's. */
export function requestCounts({ namespace, stage, ignore = /\/health(\/|$)/, write = console.log }: RequestCountsOptions): MiddlewareHandler {
  const count = (method: string, status: number, start: number) =>
    write(
      JSON.stringify({
        _aws: {
          Timestamp: Date.now(),
          CloudWatchMetrics: [
            {
              Namespace: namespace,
              Dimensions: [["Stage"]],
              Metrics: [REQUESTS_METRIC, REQUEST_FAILURES_METRIC].map((Name) => ({ Name, Unit: "Count" })),
            },
          ],
        },
        Stage: stage,
        [REQUESTS_METRIC]: 1,
        [REQUEST_FAILURES_METRIC]: status >= 500 ? 1 : 0,
        event: "request",
        method,
        status,
        ms: Date.now() - start,
      }),
    );
  return async (c, next) => {
    if (ignore.test(c.req.path)) return next();
    const start = Date.now();
    try {
      await next();
    } catch (e) {
      count(c.req.method, 500, start);
      throw e;
    }
    count(c.req.method, c.res.status, start);
  };
}
