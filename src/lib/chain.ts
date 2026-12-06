import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from './aws.js';
import { tables } from './env.js';
import { isConditionalFailure, queryAll } from './ddb-util.js';
import { chainEntry, type ChainEntry, type ChainHead } from '../domain/audit.js';

/**
 * Appends to a hash-chained log stream. The head (last seq + hash) and the new entry are written
 * in one transaction conditioned on the head not having moved, so the chain can never fork.
 */
export async function appendChained(stream: string, body: Record<string, unknown>, at = Date.now()): Promise<ChainEntry> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = await ddb.send(new GetCommand({ TableName: tables.auditHeads, Key: { stream }, ConsistentRead: true }));
    const head = res.Item as ChainHead | undefined;
    const entry = chainEntry(stream, head, body, at);
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: tables.auditHeads,
                Item: { stream, seq: entry.seq, hash: entry.hash, updatedAt: at },
                ConditionExpression: head ? 'seq = :prev' : 'attribute_not_exists(stream)',
                ExpressionAttributeValues: head ? { ':prev': head.seq } : undefined,
              },
            },
            { Put: { TableName: tables.auditLog, Item: entry, ConditionExpression: 'attribute_not_exists(stream)' } },
          ],
        }),
      );
      return entry;
    } catch (err) {
      if (!isConditionalFailure(err)) throw err;
      await new Promise((r) => setTimeout(r, 10 * 2 ** attempt));
    }
  }
  throw new Error(`could not append to audit stream ${stream}`);
}

export async function readStream(stream: string): Promise<ChainEntry[]> {
  return queryAll<ChainEntry>({
    TableName: tables.auditLog,
    KeyConditionExpression: 'stream = :s',
    ExpressionAttributeValues: { ':s': stream },
  });
}
