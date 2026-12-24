// The AWS parts of SLO history: slots in DynamoDB, request counts from CloudWatch, the gate code from SSM.
// See docs/usage.md, "SLO history".
import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { REQUEST_FAILURES_METRIC, REQUESTS_METRIC } from "./hono.ts";
import { type SloStore, type Slot, slotExpiry, slotKey, type Tier } from "./index.ts";

/** Anything with an AWS SDK client's `send`; tests pass their own. */
// biome-ignore lint/suspicious/noExplicitAny: the SDK's send is generic over its commands
type Sender = { send(command: any): Promise<any> };

export class DynamoSloStore implements SloStore {
  private table: string;
  private db: Sender;
  constructor(table: string, db: Sender = DynamoDBDocumentClient.from(new DynamoDBClient({}))) {
    this.table = table;
    this.db = db;
  }

  async read(slo: string, tier: Tier, from: number, to: number): Promise<Slot[]> {
    if (to <= from) return [];
    const out: Slot[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const r = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk AND sk BETWEEN :from AND :to",
          ExpressionAttributeValues: { ":pk": slotKey(slo, tier, 0).pk, ":from": new Date(from).toISOString(), ":to": new Date(to - 1).toISOString() },
          ConsistentRead: true, // a rollup reads what the same run just wrote
          ExclusiveStartKey: start,
        }),
      );
      for (const i of r.Items ?? []) out.push({ at: Date.parse(i.sk), good: i.good, total: i.total });
      start = r.LastEvaluatedKey;
    } while (start);
    return out;
  }

  async write(slo: string, tier: Tier, { at, good, total }: Slot, opts?: { ifAbsent?: boolean }): Promise<void> {
    const expires = slotExpiry(tier, at);
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: { ...slotKey(slo, tier, at), good, total, ...(expires !== undefined && { expires }) },
          ...(opts?.ifAbsent && { ConditionExpression: "attribute_not_exists(pk)" }),
        }),
      );
    } catch (e) {
      if (!(opts?.ifAbsent && (e as Error).name === "ConditionalCheckFailedException")) throw e;
    }
  }
}

/** Per-minute counts from the metrics `requestCounts` writes. Minutes without requests are left out. */
export function cloudWatchRequests({ namespace, stage, client = new CloudWatchClient({}) }: { namespace: string; stage: string; client?: Sender }) {
  const query = (Id: string, MetricName: string) => ({
    Id,
    MetricStat: { Metric: { Namespace: namespace, MetricName, Dimensions: [{ Name: "Stage", Value: stage }] }, Period: 60, Stat: "Sum" },
  });
  return async (from: number, to: number): Promise<Slot[]> => {
    const values: Record<string, Map<number, number>> = { total: new Map(), failed: new Map() };
    let NextToken: string | undefined;
    do {
      const r = await client.send(
        new GetMetricDataCommand({
          StartTime: new Date(from),
          EndTime: new Date(to),
          MetricDataQueries: [query("total", REQUESTS_METRIC), query("failed", REQUEST_FAILURES_METRIC)],
          NextToken,
        }),
      );
      for (const m of r.MetricDataResults ?? [])
        (m.Timestamps ?? []).forEach((t: Date, i: number) => {
          values[m.Id]?.set(t.getTime(), m.Values?.[i] ?? 0);
        });
      NextToken = r.NextToken;
    } while (NextToken);
    return [...values.total]
      .filter(([, total]) => total > 0)
      .map(([at, total]) => ({ at, good: total - (values.failed.get(at) ?? 0), total }))
      .sort((a, b) => a.at - b.at);
  };
}

/** `checkUrl` headers that pass the non-prod gate: the code from its SSM parameter, kept until a 401 asks for it again. */
export function gateHeaders(parameter: string, client: Sender = new SSMClient({})) {
  let code: string | undefined;
  return async (fresh: boolean): Promise<Record<string, string>> => {
    if (fresh || code === undefined) {
      const r = await client.send(new GetParameterCommand({ Name: parameter, WithDecryption: true }));
      code = r.Parameter?.Value;
      if (!code) throw new Error(`gateHeaders: ${parameter} has no value`);
    }
    return { "x-nonprod-token": code };
  };
}
