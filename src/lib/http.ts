import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { authorize, clearanceOf, isRole, type Permission, type Principal } from '../domain/rbac.js';
import { checkSessionAge } from '../domain/session-policy.js';
import { getStore } from './stores.js';
import type { StoreRecord } from '../domain/store.js';

export type ApiEvent = APIGatewayProxyEventV2WithJWTAuthorizer;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The caller, from the Cognito ID/access token verified by the API Gateway JWT authorizer:
 * roles from cognito:groups, tenant from custom:orgId, store scope from custom:stores.
 */
export function principal(event: ApiEvent): Principal {
  const claims = event.requestContext.authorizer?.jwt?.claims ?? {};
  const sub = String(claims.sub ?? '');
  if (!sub) throw new HttpError(401, 'unauthenticated');
  const roles = listClaim(claims['cognito:groups']).filter(isRole);
  const orgId = typeof claims['custom:orgId'] === 'string' && claims['custom:orgId'] ? String(claims['custom:orgId']) : undefined;
  if (!orgId && !roles.includes('platform_admin')) throw new HttpError(403, 'user has no organization');
  // Per-clearance session length (spec MFA table). Cognito puts the sign-in time in auth_time.
  const authTime = claims.auth_time === undefined ? undefined : Number(claims.auth_time);
  const verdict = checkSessionAge(clearanceOf(roles), authTime, Math.floor(Date.now() / 1000));
  if (!verdict.ok) throw new HttpError(401, verdict.reason === 'session_expired' ? 'session expired for your clearance level, sign in again' : 'token has no sign-in time');
  return { sub, orgId, roles, stores: listClaim(claims['custom:stores']) };
}

export function listClaim(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v !== 'string' || !v) return [];
  const s = v.trim();
  // API Gateway renders array claims as "[a b]".
  const inner = s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
  return inner.split(/[\s,]+/).filter(Boolean);
}

/** Loads the store and checks permission plus tenant and store scope. 404 hides other tenants' stores. */
export async function authorizeStore(p: Principal, perm: Permission, storeId: string): Promise<StoreRecord> {
  const store = await getStore(storeId);
  if (!store) throw new HttpError(404, 'store not found');
  try {
    authorize(p, perm, store);
  } catch (err) {
    if (p.orgId && p.orgId !== store.orgId && !p.roles.includes('platform_admin')) throw new HttpError(404, 'store not found');
    throw err;
  }
  return store;
}

export function body<T>(event: ApiEvent): T {
  if (!event.body) throw new HttpError(400, 'missing body');
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    return JSON.parse(raw) as T;
  } catch {
    throw new HttpError(400, 'body is not valid JSON');
  }
}

export function pathParam(event: ApiEvent, name: string): string {
  const v = event.pathParameters?.[name];
  if (!v) throw new HttpError(400, `missing ${name}`);
  return decodeURIComponent(v);
}

export function json(status: number, data: unknown): APIGatewayProxyResultV2 {
  return { statusCode: status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) };
}

export type Route = (event: ApiEvent, p: Principal) => Promise<APIGatewayProxyResultV2>;

/** Dispatches on API Gateway's routeKey ("POST /stores/{storeId}/modules") and maps errors to status codes. */
export function router(routes: Record<string, Route>, opts: { publicRoutes?: string[] } = {}) {
  return async (event: ApiEvent): Promise<APIGatewayProxyResultV2> => {
    try {
      const route = routes[event.routeKey];
      if (!route) return json(404, { error: 'no such route' });
      if (opts.publicRoutes?.includes(event.routeKey)) return await route(event, { sub: 'anonymous', roles: [], stores: [] });
      return await route(event, principal(event));
    } catch (err) {
      const status = (err as { status?: number }).status;
      // 4xx and 503 (a feature that is not set up yet) go back to the caller; anything else is a 500.
      if (typeof status === 'number' && ((status >= 400 && status < 500) || status === 503)) {
        return json(status, { error: (err as Error).message });
      }
      console.error(err);
      return json(500, { error: 'internal error' });
    }
  };
}
