import { CognitoJwtVerifier } from 'aws-jwt-verify';
import type { APIGatewayRequestAuthorizerEvent, APIGatewayAuthorizerResult } from 'aws-lambda';
import { env } from '../lib/env.js';
import { listClaim } from '../lib/http.js';
import { isRole } from '../domain/rbac.js';

let verifier: ReturnType<typeof CognitoJwtVerifier.create<{ userPoolId: string; tokenUse: 'id'; clientId: string }>> | undefined;

/**
 * WebSocket $connect authorizer. Browsers cannot set headers on a WebSocket, so the Cognito ID
 * token comes as ?token=. The verified tenant, roles and store scope are passed to the connect
 * handler and stored with the connection; the broadcaster filters every message by them.
 */
export async function handler(event: APIGatewayRequestAuthorizerEvent): Promise<APIGatewayAuthorizerResult> {
  const token = event.queryStringParameters?.token;
  if (!token) throw new Error('Unauthorized');
  verifier ??= CognitoJwtVerifier.create({ userPoolId: env('USER_POOL_ID'), tokenUse: 'id', clientId: env('USER_POOL_CLIENT_ID') });
  let claims: Record<string, unknown>;
  try {
    claims = (await verifier.verify(token)) as unknown as Record<string, unknown>;
  } catch {
    throw new Error('Unauthorized');
  }
  const roles = listClaim(claims['cognito:groups']).filter(isRole);
  const orgId = typeof claims['custom:orgId'] === 'string' ? (claims['custom:orgId'] as string) : '';
  if (!orgId && !roles.includes('platform_admin')) throw new Error('Unauthorized');
  return {
    principalId: String(claims.sub),
    policyDocument: { Version: '2012-10-17', Statement: [{ Action: 'execute-api:Invoke', Effect: 'Allow', Resource: event.methodArn }] },
    context: { sub: String(claims.sub), orgId, roles: roles.join(','), stores: listClaim(claims['custom:stores']).join(','), exp: Number(claims.exp) },
  };
}
