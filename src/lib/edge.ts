import { PublishCommand } from '@aws-sdk/client-iot-data-plane';
import { iot } from './aws.js';
import { log } from './log.js';
import { edgeCommandTopic } from '../domain/topics.js';

/**
 * Commands to the store's edge video box (QoS 1). The edge box subscribes to
 * stores/{storeId}/edge/+/command, so "all" reaches every box in the store.
 *
 *   lock_on    start detection on these cameras for this incident, around the alarm time
 *   watch      the cameras to prioritise now (primary plus neighbours)
 *   backtrack  search the rolling buffer on these cameras, back to `from`
 *   stop       incident ended: stop detection and drop everything held for it
 */
export type EdgeCommand =
  | { type: 'lock_on'; incidentId: string; cameraIds: string[]; triggerAt: number; modulePosition?: { x: number; y: number; floor?: number }; lockWindowS: number }
  | { type: 'watch'; incidentId: string; cameraIds: string[] }
  | { type: 'backtrack'; incidentId: string; cameraIds: string[]; from: number; to: number }
  | { type: 'stop'; incidentId: string };

export async function sendEdge(storeId: string, cmd: EdgeCommand, edgeId = 'all') {
  try {
    await iot().send(new PublishCommand({ topic: edgeCommandTopic(storeId, edgeId), qos: 1, payload: Buffer.from(JSON.stringify({ ...cmd, sentAt: Date.now() })) }));
  } catch (err) {
    log('error', 'edge command failed', { storeId, type: cmd.type, incidentId: cmd.incidentId, error: (err as Error).message });
    throw err;
  }
}
