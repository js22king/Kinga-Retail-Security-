/**
 * Signal-loss response wiring. PATENT PENDING. Kinga Retail Security.
 *
 * Gateway loss report -> Critical incident -> last position from gateway RSSI -> cameras whose
 * mapped cones cover it -> request for the recorded-CCTV review (EventBridge, consumed by the
 * alarm-to-camera Lambda) -> findings label the cause and move the incident on. The store stays
 * silent; every step is a remote notification on the live feed.
 */
import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { ddb, events } from './aws.js';
import { tables } from './env.js';
import { queryAll } from './ddb-util.js';
import { pushFeed } from './feed.js';
import { log } from './log.js';
import { getIncident, openOrJoinIncident } from './incidents.js';
import { camerasCovering, classifyCause, footageWindow, timelineLine, type LossDecision, type ReviewFindings } from '../domain/signal-loss.js';
import { estimatePosition, type GatewayPlacement, type Sighting } from '../domain/location.js';
import type { CameraRecord } from '../domain/cameras.js';
import type { DeviceRecord } from '../domain/types.js';
import type { IncidentRecord, SignalLossState } from '../domain/incident.js';

export const REVIEW_SOURCE = 'kinga.signal-loss';
export const REVIEW_REQUESTED = 'Recorded Footage Review Requested';

async function storeGateways(storeId: string): Promise<Map<string, GatewayPlacement>> {
  const rows = await queryAll<GatewayPlacement & { gatewayId: string; x?: number; y?: number }>({
    TableName: tables.gateways,
    IndexName: 'StoreIndex',
    KeyConditionExpression: 'storeId = :s',
    ExpressionAttributeValues: { ':s': storeId },
  });
  return new Map(rows.filter((g) => typeof g.x === 'number' && typeof g.y === 'number').map((g) => [g.gatewayId, g]));
}

async function storeCameras(storeId: string): Promise<CameraRecord[]> {
  const res = await ddb.send(new QueryCommand({ TableName: tables.cameras, KeyConditionExpression: 'storeId = :s', ExpressionAttributeValues: { ':s': storeId } }));
  return ((res.Items ?? []) as CameraRecord[]).filter((c) => c.enabled !== false);
}

async function sightingsOf(moduleId: string): Promise<Sighting[]> {
  const res = await ddb.send(new QueryCommand({ TableName: tables.sightings, KeyConditionExpression: 'moduleId = :m', ExpressionAttributeValues: { ':m': moduleId } }));
  return (res.Items ?? []) as Sighting[];
}

/** Cameras for the spot: mapped cones first, then cameras listed on the module, then the zone's cameras. */
export function pickCameras(cameras: CameraRecord[], device: Pick<DeviceRecord, 'cameraIds' | 'zone'>, position?: { x: number; y: number; floor?: number; accuracyM: number }): CameraRecord[] {
  if (position) {
    // The camera map's placement (spatial.ts) wins; the older cone field is the fallback.
    const coned = cameras.filter((c) => c.placement ?? c.cone).map((c) => ({ cameraId: c.cameraId, ...(c.placement ?? c.cone)! }));
    const hits = camerasCovering(position, position.accuracyM, coned).map((h) => cameras.find((c) => c.cameraId === h.cameraId)!);
    if (hits.length) return hits;
  }
  const listed = new Set(device.cameraIds ?? []);
  const byModule = cameras.filter((c) => listed.has(c.cameraId));
  if (byModule.length) return byModule;
  return cameras.filter((c) => c.zone && c.zone === device.zone);
}

/** Runs the response for one tag. Returns the incident id. */
export async function respondToSignalLoss(storeId: string, decision: LossDecision, now = Date.now()): Promise<string | undefined> {
  const device = (await ddb.send(new GetCommand({ TableName: tables.devices, Key: { moduleId: decision.moduleId } }))).Item as DeviceRecord | undefined;
  if (!device || device.storeId !== storeId) {
    log('warn', 'signal loss for unknown module', { moduleId: decision.moduleId, storeId });
    return undefined;
  }
  // 0 to 5 s: the Critical, unmutable silent alert (via the incident and its push fan-out).
  const { incidentId } = await openOrJoinIncident({
    storeId,
    zone: device.zone,
    eventType: decision.kind,
    source: 'module',
    sourceId: device.moduleId,
    device,
    at: now,
    detail: { lastBeaconAt: decision.lastBeaconAt, kind: decision.kind },
  });

  // Under 10 s: pin the last position from gateway RSSI, then choose covering cameras.
  const [placements, sightings, cameras] = await Promise.all([storeGateways(storeId), sightingsOf(device.moduleId), storeCameras(storeId)]);
  const estimate = estimatePosition(sightings, placements, decision.lastBeaconAt + 1);
  const position = estimate ? { x: estimate.x, y: estimate.y, floor: estimate.floor, accuracyM: estimate.accuracyM, zone: estimate.zone ?? device.zone } : undefined;
  const chosen = pickCameras(cameras, device, position);
  const reviewable = chosen.filter((c) => c.streamName && c.recordingAvailable !== false);
  const window = footageWindow(decision.lastBeaconAt, now);
  const zone = position?.zone ?? device.zone;

  const timeline = [
    { at: decision.lastBeaconAt, text: timelineLine('lost', { zone }) },
    ...(position ? [{ at: now, text: timelineLine('located', { zone }) }] : []),
    { at: now, text: reviewable.length ? timelineLine('reviewing', { cameras: reviewable.length }) : timelineLine('no_cameras', {}) },
  ];
  const state: SignalLossState = {
    kind: decision.kind,
    moduleId: device.moduleId,
    lastBeaconAt: decision.lastBeaconAt,
    position,
    cameraIds: chosen.map((c) => c.cameraId),
    window,
    cause: reviewable.length ? 'pending' : 'recording_unavailable',
    label: reviewable.length ? undefined : classifyCause({ recordingAvailable: false, personPresent: false, concealmentSeen: false }).label,
    timeline,
  };
  await ddb.send(new UpdateCommand({
    TableName: tables.incidents,
    Key: { incidentId },
    UpdateExpression: 'SET signalLoss = if_not_exists(signalLoss, :s)',
    ExpressionAttributeValues: { ':s': state },
  }));
  for (const line of timeline) await pushFeed(storeId, 'alert', line.text, { incidentId, moduleId: device.moduleId }, line.at);

  // Under 30 s to first finding: the alarm-to-camera pipeline pulls the recorded window.
  if (reviewable.length) {
    await events.send(new PutEventsCommand({
      Entries: [{
        Source: REVIEW_SOURCE,
        DetailType: REVIEW_REQUESTED,
        EventBusName: process.env.EVENT_BUS_NAME,
        Detail: JSON.stringify({
          incidentId,
          storeId,
          moduleId: device.moduleId,
          kind: decision.kind,
          zone,
          position,
          window: { startMs: window.start, endMs: window.end },
          cameras: reviewable.map((c) => ({ cameraId: c.cameraId, streamName: c.streamName })),
          // The reviewer looks for a person, concealment and the drop moment only. No face matching.
          privacy: { faceRecognition: false, watchlists: false, scope: 'this_incident_only' },
        }),
      }],
    }));
  }
  log('info', 'signal loss response', { incidentId, moduleId: device.moduleId, kind: decision.kind, cameras: chosen.length, reviewable: reviewable.length });
  return incidentId;
}

export interface FindingsInput {
  incidentId: string;
  findings: ReviewFindings;
  /** Optional appearance-only note, e.g. "Person with grey backpack at shelf 14-B". */
  summary?: string;
  at?: number;
}

/** Applies the recorded-CCTV review result: labels the cause and updates the timeline. Never marks Stolen. */
export async function applyFindings(input: FindingsInput): Promise<{ status: string; next?: string }> {
  const incident = (await getIncident(input.incidentId)) as IncidentRecord | undefined;
  if (!incident?.signalLoss) return { status: 'not_found' };
  if (incident.signalLoss.overriddenBy) return { status: 'overridden' };
  const decision = classifyCause(input.findings);
  const at = input.at ?? Date.now();
  const line = { at, text: input.summary ? `${input.summary}` : decision.label };
  const nextState = decision.next === 'tracking' && incident.state === 'OPEN' ? 'TRACKING' : incident.state;
  await ddb.send(new UpdateCommand({
    TableName: tables.incidents,
    Key: { incidentId: input.incidentId },
    UpdateExpression: 'SET signalLoss.cause = :c, signalLoss.label = :l, signalLoss.timeline = list_append(signalLoss.timeline, :t), #s = :st',
    ConditionExpression: 'attribute_exists(signalLoss) AND attribute_not_exists(signalLoss.overriddenBy)',
    ExpressionAttributeNames: { '#s': 'state' },
    ExpressionAttributeValues: { ':c': decision.cause, ':l': decision.label, ':t': [line], ':st': nextState },
  }));
  await pushFeed(incident.storeId, 'alert', line.text, { incidentId: input.incidentId }, at);
  return { status: 'ok', next: decision.next };
}
