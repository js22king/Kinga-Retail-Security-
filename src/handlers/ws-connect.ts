import type { APIGatewayProxyWebsocketEventV2 } from 'aws-lambda';
import { DeleteCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../lib/aws.js';
import { tables } from '../lib/env.js';

type WsEvent = APIGatewayProxyWebsocketEventV2 & { requestContext: { authorizer?: Record<string, string | number> } };

/** $connect / $disconnect / $default for the realtime WebSocket API. */
export async function handler(event: WsEvent) {
  const { connectionId, routeKey } = event.requestContext;
  if (routeKey === '$connect') {
    const a = event.requestContext.authorizer ?? {};
    const now = Date.now();
    // A connection lives no longer than its token (API Gateway also closes it after 2 h).
    const exp = Number(a.exp) || Math.floor(now / 1000) + 3600;
    await ddb.send(
      new PutCommand({
        TableName: tables.connections,
        Item: {
          connectionId,
          sub: String(a.sub ?? ''),
          orgId: String(a.orgId || 'platform'),
          roles: String(a.roles ?? '').split(',').filter(Boolean),
          stores: String(a.stores ?? '').split(',').filter(Boolean),
          connectedAt: now,
          expiresAt: Math.min(exp, Math.floor(now / 1000) + 2 * 3600),
        },
      }),
    );
    return { statusCode: 200 };
  }
  if (routeKey === '$disconnect') {
    await ddb.send(new DeleteCommand({ TableName: tables.connections, Key: { connectionId } }));
    return { statusCode: 200 };
  }
  // $default: clients may send {"action":"ping"} to keep the socket alive.
  return { statusCode: 200, body: JSON.stringify({ type: 'pong', at: Date.now() }) };
}
