// The AWS parts of SLO history: slots in DynamoDB, request counts from CloudWatch, the gate code from SSM.
// See docs/usage.md, "SLO history".
import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { REQUEST_FAILURES_METRIC, REQUESTS_METRIC } from "./hono.ts";
import { type CheckOptions, type CountSource, type KeepDays, keepDays, type SloStore, type Slot, slotExpiry, slotKey, type Tier } from "./index.ts";

/** Anything with an AWS SDK client's `send`; tests pass their own. */
// biome-ignore lint/suspicious/noExplicitAny: the SDK's send is generic over its commands
type Sender = { send(command: any): Promise<any> };

export interface DynamoSloStoreOptions {
  /** How long to keep each tier; tiers left out keep their default. A slot's expiry is set when it's written, so a change applies to slots written from then on. */
  keep?: Partial<KeepDays>;
  /** A document client. */
  db?: Sender;
}

export class DynamoSloStore implements SloStore {
  readonly keep: KeepDays;
  private table: string;
  private db: Sender;
  constructor(table: string, { keep, db = DynamoDBDocumentClient.from(new DynamoDBClient({})) }: DynamoSloStoreOptions = {}) {
    if (!table) throw new Error("DynamoSloStore: no table name");
    this.keep = keepDays(keep);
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
    const expires = slotExpiry(tier, at, this.keep);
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

/**
 * A request SLO's counts, from the metrics `requestCounts` writes. Minutes without requests are left out, and so are
 * minutes that have only one of the two metrics yet. Throws when CloudWatch's answer is incomplete, so a later run retries.
 */
export function cloudWatchRequests({ namespace, stage, client = new CloudWatchClient({}) }: { namespace: string; stage: string; client?: Sender }): CountSource {
  if (!namespace || !stage) throw new Error("cloudWatchRequests: namespace and stage are required");
  const query = (Id: string, MetricName: string) => ({
    Id,
    MetricStat: { Metric: { Namespace: namespace, MetricName, Dimensions: [{ Name: "Stage", Value: stage }] }, Period: 60, Stat: "Sum" },
  });
  const counts = async (from: number, to: number): Promise<Slot[]> => {
    const total = new Map<number, number>();
    const failed = new Map<number, number>();
    const status: Record<string, string | undefined> = {}; // the last page's, per query: earlier pages may say PartialData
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
      for (const m of r.MetricDataResults ?? []) {
        status[m.Id] = m.StatusCode;
        const values = m.Id === "total" ? total : failed;
        (m.Timestamps ?? []).forEach((t: Date, i: number) => {
          values.set(t.getTime(), m.Values[i]);
        });
      }
      NextToken = r.NextToken;
    } while (NextToken);
    for (const id of ["total", "failed"]) {
      if (status[id] !== "Complete") throw new Error(`cloudWatchRequests: incomplete answer for "${id}" (${status[id] ?? "missing"})`);
    }
    const slots: Slot[] = [];
    for (const [at, n] of total) {
      const bad = failed.get(at);
      if (n > 0 && bad !== undefined) slots.push({ at, good: n - bad, total: n });
    }
    return slots.sort((a, b) => a.at - b.at);
  };
  return { counts };
}

/**
 * `urlCheck` headers that pass the non-prod gate: the code from its SSM parameter, kept until a 401 asks for it again.
 * Undefined without a parameter name, so the same code runs on stages that have no gate.
 */
export function gateHeaders(parameter: string | undefined, client?: Sender): CheckOptions["headers"] {
  if (!parameter) return undefined;
  const ssm: Sender = client ?? new SSMClient({});
  let code: string | undefined;
  return async (fresh) => {
    if (fresh || code === undefined) {
      const r = await ssm.send(new GetParameterCommand({ Name: parameter, WithDecryption: true }));
      code = r.Parameter?.Value;
      if (!code) throw new Error(`gateHeaders: ${parameter} has no value`);
    }
    return { "x-nonprod-token": code };
  };
}
