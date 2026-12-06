import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { isConditionalFailure, queryAll } from '../lib/ddb-util.js';
import { transitEvent } from '../lib/transit.js';
import { log } from '../lib/log.js';
import { isOverdue, transferSummary, type TransferRecord } from '../domain/transfer.js';

/** transit-check. Every 15 minutes: alerts once per transfer that is overdue with modules still unaccounted for. */
export async function handler() {
  const now = Date.now();
  const open = await queryAll<TransferRecord>({
    TableName: tables.transfers,
    IndexName: 'OpenIndex',
    KeyConditionExpression: 'openShard = :o AND expectedArrivalAt < :now',
    FilterExpression: 'attribute_not_exists(overdueAlertedAt)',
    ExpressionAttributeValues: { ':o': 'OPEN', ':now': now },
  });
  let alerted = 0;
  for (const t of open.filter((x) => isOverdue(x, now))) {
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: tables.transfers,
          Key: { transferId: t.transferId },
          UpdateExpression: 'SET overdueAlertedAt = :now',
          ConditionExpression: 'attribute_not_exists(overdueAlertedAt)',
          ExpressionAttributeValues: { ':now': now },
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) continue;
      throw err;
    }
    await transitEvent('Transfer Overdue', t, { expectedArrivalAt: t.expectedArrivalAt, summary: transferSummary(t) });
    alerted++;
  }
  if (alerted) log('warn', 'overdue transfers', { alerted });
  return { checked: open.length, alerted };
}
