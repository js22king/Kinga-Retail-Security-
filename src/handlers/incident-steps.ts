import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { CreateKeyCommand } from '@aws-sdk/client-kms';
import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { ddb, events, kms } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { isConditionalFailure } from '../lib/ddb-util.js';
import { getIncident, unlinkDevices } from '../lib/incidents.js';
import { appendCustody } from '../lib/custody.js';
import { log } from '../lib/log.js';
import { secondsUntilDeadline, type IncidentRecord, type MonitorDecision } from '../domain/incident.js';
import { stopPremiumTracking } from './purge-incident.js';
import { sendEdge } from '../lib/edge.js';

/** After Stolen, tracking continues until someone marks the item recovered or closes the case. */
export const RECOVERY_WINDOW_SECONDS = 30 * 24 * 60 * 60;

export type StepInput =
  | { op: 'provision'; incidentId: string }
  | { op: 'prepareWait'; incidentId: string }
  | { op: 'awaitDecision'; incidentId: string; taskToken: string; stage: 'decision' | 'recovery' }
  | { op: 'apply'; incidentId: string; decision: MonitorDecision };

/**
 * Small tasks of the incident state machine. The monitor's decisions arrive as task-token
 * callbacks (see incidents-api.ts), so all waiting happens in Step Functions, not in Lambda.
 */
export async function handler(input: StepInput) {
  switch (input.op) {
    case 'provision':
      return provision(input.incidentId);
    case 'prepareWait':
      return prepareWait(input.incidentId);
    case 'awaitDecision':
      return awaitDecision(input.incidentId, input.taskToken, input.stage);
    case 'apply':
      return apply(input.incidentId, input.decision);
  }
}

async function requireIncident(incidentId: string): Promise<IncidentRecord> {
  const incident = await getIncident(incidentId);
  if (!incident) throw new Error(`incident ${incidentId} not found`);
  return incident;
}

/** Creates the per-incident KMS key used to encrypt staged evidence (deleted on purge: crypto-shredding). */
async function provision(incidentId: string) {
  const incident = await requireIncident(incidentId);
  if (!incident.kmsKeyId) {
    const key = await kms.send(
      new CreateKeyCommand({
        Description: `Kinga incident ${incidentId} staging key`,
        KeyUsage: 'ENCRYPT_DECRYPT',
        Tags: [
          { TagKey: 'kinga:incidentId', TagValue: incidentId },
          { TagKey: 'kinga:storeId', TagValue: incident.storeId },
        ],
      }),
    );
    await ddb.send(
      new UpdateCommand({
        TableName: tables.incidents,
        Key: { incidentId },
        UpdateExpression: 'SET kmsKeyId = :k',
        ConditionExpression: 'attribute_not_exists(kmsKeyId)',
        ExpressionAttributeValues: { ':k': key.KeyMetadata!.KeyId },
      }),
    ).catch((err) => {
      if (!isConditionalFailure(err)) throw err;
    });
  }
  await publish('Incident Opened', incident);
  return { incidentId, waitSeconds: secondsUntilDeadline(incident.decisionDeadline, Date.now()) };
}

async function prepareWait(incidentId: string) {
  const incident = await requireIncident(incidentId);
  return { incidentId, waitSeconds: secondsUntilDeadline(incident.decisionDeadline, Date.now()) };
}

/** Stores the task token so the monitor console can resume the workflow with a decision. */
async function awaitDecision(incidentId: string, taskToken: string, stage: 'decision' | 'recovery') {
  const states = stage === 'decision' ? ['OPEN', 'TRACKING'] : ['STOLEN'];
  const stateValues = Object.fromEntries(states.map((st, i) => [`:s${i}`, st]));
  await ddb.send(
    new UpdateCommand({
      TableName: tables.incidents,
      Key: { incidentId },
      UpdateExpression: 'SET taskToken = :t, waitingFor = :w',
      ConditionExpression: `#s IN (${Object.keys(stateValues).join(', ')})`,
      ExpressionAttributeNames: { '#s': 'state' },
      ExpressionAttributeValues: { ':t': taskToken, ':w': stage, ...stateValues },
    }),
  );
  return {};
}

/** Applies decisions that do not purge or commit: confirm subject, recovered, close. */
async function apply(incidentId: string, decision: MonitorDecision) {
  const incident = await requireIncident(incidentId);
  const at = decision.at ?? Date.now();
  if (decision.action === 'confirm_subject') {
    await transition(incidentId, 'OPEN', 'TRACKING', { subjectConfirmedBy: decision.actor, subjectConfirmedAt: at });
    await appendCustody(incidentId, { actor: decision.actor, action: 'confirm_subject' }, at);
    await publish('Subject Confirmed', { ...incident, state: 'TRACKING' });
    return { state: 'TRACKING' };
  }
  if (decision.action === 'recovered' || decision.action === 'close') {
    const to = decision.action === 'recovered' ? 'RECOVERED' : 'CLOSED';
    await transition(incidentId, 'STOLEN', to, { outcome: decision.action === 'recovered' ? 'recovered' : 'closed', endedAt: at, endedBy: decision.actor });
    await stopPremiumTracking(incident);
    await sendEdge(incident.storeId, { type: 'stop', incidentId }).catch((err) => log('warn', 'edge stop failed', { incidentId, error: (err as Error).message }));
    await unlinkDevices(incident);
    await appendCustody(incidentId, { actor: decision.actor, action: decision.action, detail: decision.note ? { note: decision.note } : undefined }, at);
    await publish(to === 'RECOVERED' ? 'Incident Recovered' : 'Incident Closed', { ...incident, state: to });
    return { state: to };
  }
  throw new Error(`apply does not handle ${decision.action}`);
}

async function transition(incidentId: string, from: string, to: string, extra: Record<string, unknown>) {
  const sets = Object.keys(extra).map((k) => `#${k} = :${k}`);
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tables.incidents,
        Key: { incidentId },
        UpdateExpression: `SET #s = :to, ${sets.join(', ')} ADD version :one REMOVE taskToken, waitingFor`,
        ConditionExpression: '#s = :from',
        ExpressionAttributeNames: { '#s': 'state', ...Object.fromEntries(Object.keys(extra).map((k) => [`#${k}`, k])) },
        ExpressionAttributeValues: { ':to': to, ':from': from, ':one': 1, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`:${k}`, v])) },
      }),
    );
  } catch (err) {
    if (!isConditionalFailure(err)) throw err;
    // Retried step: fine if the transition already happened.
    const now = await getIncident(incidentId);
    if (now?.state !== to) throw new Error(`incident ${incidentId} is ${now?.state}, expected ${from}`);
  }
}

/** Fan-out for monitor routing and staff/manager notices. Carries no faces, names or plates. */
export async function publish(detailType: string, incident: Pick<IncidentRecord, 'incidentId' | 'storeId' | 'state' | 'trigger' | 'modules' | 'likelyDeadBattery'>) {
  await events.send(
    new PutEventsCommand({
      Entries: [
        {
          Source: 'kinga.incidents',
          DetailType: detailType,
          EventBusName: process.env.EVENT_BUS_NAME,
          Detail: JSON.stringify({
            incidentId: incident.incidentId,
            storeId: incident.storeId,
            state: incident.state,
            trigger: incident.trigger,
            likelyDeadBattery: incident.likelyDeadBattery ?? false,
            displays: incident.modules.map((m) => ({ moduleId: m.moduleId, displayId: m.displayId, zone: m.zone, item: m.merchandise?.description })),
          }),
        },
      ],
    }),
  );
  log('info', 'incident event', { detailType, incidentId: incident.incidentId });
}
