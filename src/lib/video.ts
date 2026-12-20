import { GetDataEndpointCommand, KinesisVideoClient } from '@aws-sdk/client-kinesis-video';
import { GetHLSStreamingSessionURLCommand, KinesisVideoArchivedMediaClient } from '@aws-sdk/client-kinesis-video-archived-media';
import { log } from './log.js';

const kvs = new KinesisVideoClient({});
const endpoints = new Map<string, KinesisVideoArchivedMediaClient>();
/** Video sessions last 5 minutes; dashboards refetch to renew. */
export const HLS_EXPIRES_SECONDS = 300;

export type Playback = { mode: 'LIVE' } | { mode: 'ON_DEMAND'; start: number; end: number };

/**
 * One Kinesis Video HLS session URL. Every call creates a separate session, so two people
 * watching the same camera (or one live and one replaying) never share a player position.
 * Returns undefined when the stream does not exist or has no media for the window.
 */
export async function hlsUrl(streamName: string, playback: Playback = { mode: 'LIVE' }): Promise<string | undefined> {
  try {
    let media = endpoints.get(streamName);
    if (!media) {
      const ep = await kvs.send(new GetDataEndpointCommand({ StreamName: streamName, APIName: 'GET_HLS_STREAMING_SESSION_URL' }));
      media = new KinesisVideoArchivedMediaClient({ endpoint: ep.DataEndpoint });
      endpoints.set(streamName, media);
    }
    const res = await media.send(
      new GetHLSStreamingSessionURLCommand(
        playback.mode === 'LIVE'
          ? { StreamName: streamName, PlaybackMode: 'LIVE', Expires: HLS_EXPIRES_SECONDS }
          : {
              StreamName: streamName,
              PlaybackMode: 'ON_DEMAND',
              Expires: HLS_EXPIRES_SECONDS,
              HLSFragmentSelector: { FragmentSelectorType: 'PRODUCER_TIMESTAMP', TimestampRange: { StartTimestamp: new Date(playback.start), EndTimestamp: new Date(playback.end) } },
            },
      ),
    );
    return res.HLSStreamingSessionURL;
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === 'ResourceNotFoundException' || name === 'NoDataRetentionException') return undefined;
    log('warn', 'hls url failed', { streamName, error: (err as Error).message });
    return undefined;
  }
}
