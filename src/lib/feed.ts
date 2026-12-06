import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';
import { ddb } from './aws.js';
import { epochSeconds, tables } from './env.js';
import { log } from './log.js';

const FEED_RETENTION_MS = 7 * 86_400_000;

export type FeedType = 'alert' | 'incident' | 'battery' | 'transit' | 'gateway' | 'module';

/**
 * Store-wide live event feed for the dashboard ticker. Short, media-free summaries only (no faces,
 * names or plates), kept for 7 days. Never throws: the feed must not break ingestion.
 */
export async function pushFeed(storeId: string, type: FeedType, summary: string, ref: Record<string, string | number | undefined> = {}, at = Date.now()) {
  try {
    await ddb.send(
      new PutCommand({
        TableName: tables.storeFeed,
        Item: { storeId, sk: `${String(at).padStart(15, '0')}#${ulid(at)}`, at, type, summary: summary.slice(0, 280), ref, expiresAt: epochSeconds(at + FEED_RETENTION_MS) },
      }),
    );
  } catch (err) {
    log('warn', 'feed write failed', { storeId, type, error: (err as Error).message });
  }
}
