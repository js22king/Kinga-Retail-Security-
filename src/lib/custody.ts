import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';
import { ddb } from './aws.js';
import { tables } from './env.js';

/** Chain of custody: who did what to an incident and its evidence. Kept with the bundle. */
export async function appendCustody(incidentId: string, entry: { actor: string; action: string; objectHash?: string; detail?: Record<string, unknown> }, at = Date.now()) {
  await ddb.send(
    new PutCommand({
      TableName: tables.custody,
      Item: { incidentId, sk: `${String(at).padStart(15, '0')}#${ulid(at)}`, at, ...entry },
    }),
  );
}
