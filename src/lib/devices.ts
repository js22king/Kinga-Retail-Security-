import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from './aws.js';
import { epochSeconds, tables } from './env.js';
import { isConditionalFailure } from './ddb-util.js';
import { verifyModuleSignature } from '../domain/signature.js';
import type { DeviceRecord } from '../domain/types.js';

/** Messages older than this are refused, so a captured message cannot be replayed later. */
export const MAX_MESSAGE_AGE_MS = 60 * 60 * 1000;
/** Allowed device clock skew into the future. */
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export async function getDevice(moduleId: string): Promise<DeviceRecord | undefined> {
  const res = await ddb.send(new GetCommand({ TableName: tables.devices, Key: { moduleId } }));
  return res.Item as DeviceRecord | undefined;
}

export type Rejection = 'unknown_module' | 'store_mismatch' | 'topic_mismatch' | 'bad_signature' | 'stale' | 'future' | 'replay' | 'malformed';

export interface Accepted {
  ok: true;
  device: DeviceRecord;
  /** Undo the replay marker so an async retry of a failed invocation is not refused as a replay. */
  release: () => Promise<void>;
}

export type Verification = Accepted | { ok: false; reason: Rejection };

/**
 * Checks a signed module message: the module is registered to the store in the topic, the
 * Ed25519 signature is valid, the message is fresh, and (moduleId, seq) has not been seen.
 * QoS 1 redelivery of the same message is therefore dropped here as a replay.
 */
export async function verifyModuleMessage(
  payload: Record<string, unknown>,
  topic: { storeId: string; moduleId: string },
  now: number,
  /** 'seen' records (moduleId, seq) to refuse replays; 'none' leaves ordering to the caller (heartbeats). */
  replayCheck: 'seen' | 'none' = 'seen',
): Promise<Verification> {
  const { moduleId, storeId, seq, deviceTs } = payload;
  if (typeof moduleId !== 'string' || typeof storeId !== 'string' || !Number.isInteger(seq) || typeof deviceTs !== 'number') {
    return { ok: false, reason: 'malformed' };
  }
  if (moduleId !== topic.moduleId || storeId !== topic.storeId) return { ok: false, reason: 'topic_mismatch' };
  const device = await getDevice(moduleId);
  if (!device) return { ok: false, reason: 'unknown_module' };
  // A module in transit is expected to be heard at another store (its destination, or a wrong one).
  if (device.storeId !== storeId && !device.transferId) return { ok: false, reason: 'store_mismatch' };
  if (!verifyModuleSignature(payload, device.publicKey)) return { ok: false, reason: 'bad_signature' };
  if (deviceTs < now - MAX_MESSAGE_AGE_MS) return { ok: false, reason: 'stale' };
  if (deviceTs > now + MAX_CLOCK_SKEW_MS) return { ok: false, reason: 'future' };

  if (replayCheck === 'none') return { ok: true, device, release: async () => undefined };

  const pk = `seen#${moduleId}#${seq}`;
  try {
    await ddb.send(
      new PutCommand({
        TableName: tables.locks,
        Item: { pk, expiresAt: epochSeconds(now + 2 * MAX_MESSAGE_AGE_MS) },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
  } catch (err) {
    if (isConditionalFailure(err)) return { ok: false, reason: 'replay' };
    throw err;
  }
  return {
    ok: true,
    device,
    release: async () => {
      await ddb.send(new DeleteCommand({ TableName: tables.locks, Key: { pk } }));
    },
  };
}
