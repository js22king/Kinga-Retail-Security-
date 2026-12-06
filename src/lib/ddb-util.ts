import { BatchWriteCommand, QueryCommand, type QueryCommandInput } from '@aws-sdk/lib-dynamodb';
import { ddb } from './aws.js';

export function isConditionalFailure(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  return name === 'ConditionalCheckFailedException' || name === 'TransactionCanceledException';
}

/** Queries every page. Keep to partitions known to be small (one incident, one store's inventory). */
export async function queryAll<T>(input: QueryCommandInput): Promise<T[]> {
  const out: T[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  // Limit caps the total returned (DynamoDB's Limit is per page, before filters).
  const cap = input.Limit;
  do {
    const res = await ddb.send(new QueryCommand({ ...input, ExclusiveStartKey }));
    out.push(...((res.Items ?? []) as T[]));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey && (cap === undefined || out.length < cap));
  return cap === undefined ? out : out.slice(0, cap);
}

/** Batch delete or put with retry of unprocessed items. */
export async function batchWrite(table: string, requests: Record<string, unknown>[]): Promise<void> {
  for (let i = 0; i < requests.length; i += 25) {
    let chunk: Record<string, unknown>[] | undefined = requests.slice(i, i + 25);
    for (let attempt = 0; chunk && chunk.length; attempt++) {
      if (attempt > 8) throw new Error(`batch write to ${table} did not finish`);
      if (attempt) await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
      const res = await ddb.send(new BatchWriteCommand({ RequestItems: { [table]: chunk } }));
      chunk = res.UnprocessedItems?.[table] as Record<string, unknown>[] | undefined;
    }
  }
}

export async function deletePartition(table: string, pkName: string, skName: string, pk: string): Promise<number> {
  const items = await queryAll<Record<string, unknown>>({
    TableName: table,
    KeyConditionExpression: '#pk = :pk',
    ExpressionAttributeNames: { '#pk': pkName, '#sk': skName },
    ExpressionAttributeValues: { ':pk': pk },
    ProjectionExpression: '#pk, #sk',
  });
  await batchWrite(
    table,
    items.map((Key) => ({ DeleteRequest: { Key } })),
  );
  return items.length;
}
