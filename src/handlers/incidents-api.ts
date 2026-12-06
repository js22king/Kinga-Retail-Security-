import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SendTaskSuccessCommand } from '@aws-sdk/client-sfn';
import { ddb, sfn } from '../lib/aws.js';
import { tables } from '../lib/env.js';
import { isConditionalFailure, queryAll } from '../lib/ddb-util.js';
import { HttpError, authorizeStore, body, json, pathParam, router } from '../lib/http.js';
import { getIncident } from '../lib/incidents.js';
import { appendCustody } from '../lib/custody.js';
import { allowedActions, prefillItemsTaken, roleMayPerform, validateDecision, type IncidentRecord, type MonitorDecision } from '../domain/incident.js';
import type { Principal } from '../domain/rbac.js';
import { buildCadText, buildEido } from '../domain/cad.js';
import { cadInput } from './cad-export.js';

/**
 * Monitor console API.
 *   GET  /stores/{storeId}/incidents         queue for a store (newest first)
 *   GET  /incidents/{incidentId}             detail, allowed actions, pre-filled Stolen item list
 *   POST /incidents/{incidentId}/actions     confirm_subject | false_alarm | no_theft | stolen | recovered | close
 *   GET  /incidents/{incidentId}/cad?format=eido|text   CAD export (committed incidents only)
 *   POST /incidents/{incidentId}/acknowledge  monitor has seen it (stops escalation, no state change)
 *
 * Decisions resume the incident's Step Functions execution through its task token. The token is
 * claimed with a conditional write first, so two monitors pressing at once cannot both win.
 */
export const handler = router({
  'GET /stores/{storeId}/incidents': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    await authorizeStore(p, 'incident:read', storeId);
    const items = await queryAll<IncidentRecord>({
      TableName: tables.incidents,
      IndexName: 'StoreIndex',
      KeyConditionExpression: 'storeId = :s',
      ExpressionAttributeValues: { ':s': storeId },
      ScanIndexForward: false,
      Limit: 100,
    });
    return json(200, { incidents: items.slice(0, 100).map((i) => summary(i, p)) });
  },

  'GET /incidents/{incidentId}': async (event, p) => {
    const incident = await loadAuthorized(pathParam(event, 'incidentId'), p);
    const track = await queryAll<{ lat: number; lon: number; ts: number; speedMps?: number; accuracyM?: number; moduleId: string }>({
      TableName: tables.breadcrumbs,
      KeyConditionExpression: 'incidentId = :i',
      ExpressionAttributeValues: { ':i': incident.incidentId },
      ScanIndexForward: false,
      Limit: 3600,
    });
    return json(200, {
      ...summary(incident, p),
      modules: incident.modules,
      stolen: incident.stolen,
      prefillItemsTaken: prefillItemsTaken(incident.modules),
      // Premium GNSS path, oldest first (last hour at 1 Hz).
      track: track.reverse().map(({ lat, lon, ts, speedMps, accuracyM, moduleId }) => ({ lat, lon, ts, speedMps, accuracyM, moduleId })),
    });
  },

  'GET /incidents/{incidentId}/cad': async (event, p) => {
    const incident = await loadAuthorized(pathParam(event, 'incidentId'), p);
    if (!incident.committed) throw new HttpError(409, 'CAD export is only available after Stolen is confirmed');
    const input = await cadInput(incident);
    if (event.queryStringParameters?.format === 'text') {
      return { statusCode: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: buildCadText(input) };
    }
    return json(200, buildEido(input));
  },

  'POST /incidents/{incidentId}/acknowledge': async (event, p) => {
    const incidentId = pathParam(event, 'incidentId');
    const incident = await loadAuthorized(incidentId, p);
    if (!p.roles.includes('monitor')) throw new HttpError(403, 'requires role: monitor');
    if (incident.state !== 'OPEN' && incident.state !== 'TRACKING') throw new HttpError(409, `incident is ${incident.state}`);
    const at = Date.now();
    await ddb.send(
      new UpdateCommand({
        TableName: tables.incidents,
        Key: { incidentId },
        UpdateExpression: 'SET acknowledgedBy = if_not_exists(acknowledgedBy, :by), acknowledgedAt = if_not_exists(acknowledgedAt, :at), assignedMonitor = if_not_exists(assignedMonitor, :by)',
        ExpressionAttributeValues: { ':by': p.sub, ':at': at },
      }),
    );
    await appendCustody(incidentId, { actor: p.sub, action: 'acknowledge' }, at);
    return json(200, { incidentId, acknowledged: true });
  },

  'POST /incidents/{incidentId}/actions': async (event, p) => {
    const incidentId = pathParam(event, 'incidentId');
    const incident = await loadAuthorized(incidentId, p);
    const req = body<Partial<MonitorDecision>>(event);
    const decision: MonitorDecision = {
      action: req.action as MonitorDecision['action'],
      actor: p.sub,
      at: Date.now(),
      reason: req.reason?.trim(),
      itemsTaken: req.itemsTaken,
      note: req.note?.slice(0, 2000),
    };
    const target = validateDecision(incident.state, p.roles, decision);

    const token = incident.taskToken;
    if (!token) throw new HttpError(409, 'incident is not waiting for a decision right now; retry in a moment');
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: tables.incidents,
          Key: { incidentId },
          UpdateExpression: 'REMOVE taskToken SET lastDecision = :d',
          ConditionExpression: 'taskToken = :t AND #s = :s',
          ExpressionAttributeNames: { '#s': 'state' },
          ExpressionAttributeValues: { ':t': token, ':s': incident.state, ':d': { action: decision.action, actor: p.sub, at: decision.at } },
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) throw new HttpError(409, 'another decision was just made on this incident');
      throw err;
    }

    try {
      await sfn.send(new SendTaskSuccessCommand({ taskToken: token, output: JSON.stringify(decision) }));
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'TaskTimedOut' || name === 'TaskDoesNotExist' || name === 'InvalidToken') {
        throw new HttpError(409, 'the decision window for this incident has closed');
      }
      throw err;
    }
    await appendCustody(incidentId, { actor: p.sub, action: `decision:${decision.action}` }, decision.at);
    return json(202, { incidentId, action: decision.action, nextState: target });
  },
});

async function loadAuthorized(incidentId: string, p: Principal): Promise<IncidentRecord> {
  const incident = await getIncident(incidentId);
  if (!incident) throw new HttpError(404, 'incident not found');
  await authorizeStore(p, 'incident:read', incident.storeId).catch((err) => {
    if ((err as { status?: number }).status === 403) throw new HttpError(404, 'incident not found');
    throw err;
  });
  return incident;
}

function summary(i: IncidentRecord, p: Principal) {
  return {
    incidentId: i.incidentId,
    storeId: i.storeId,
    state: i.state,
    trigger: i.trigger,
    openedAt: i.openedAt,
    decisionDeadline: i.decisionDeadline,
    eventCount: i.eventCount,
    likelyDeadBattery: i.likelyDeadBattery ?? false,
    items: i.modules.flatMap((m) => (m.merchandise ? [{ moduleId: m.moduleId, displayId: m.displayId, description: m.merchandise.description }] : [])),
    allowedActions: allowedActions(i.state).filter((a) => roleMayPerform(p.roles, a)),
    waitingForDecision: Boolean(i.taskToken),
    acknowledged: Boolean((i as IncidentRecord & { acknowledgedAt?: number }).acknowledgedAt),
    acknowledgedAt: (i as IncidentRecord & { acknowledgedAt?: number }).acknowledgedAt,
  };
}
