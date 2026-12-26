import { CognitoIdentityProviderClient, ListUsersInGroupCommand, type UserType } from '@aws-sdk/client-cognito-identity-provider';
import { env } from './env.js';
import { listClaim } from './http.js';
import { ROLES, type Role } from '../domain/rbac.js';
import type { Staffer } from '../domain/alert-routing.js';

const cognito = new CognitoIdentityProviderClient({});
const cache = new Map<string, { at: number; staff: Staffer[] }>();
const TTL_MS = 5 * 60_000;

/** Roles that can receive alarms. Police and platform admins never do. */
const ALERT_ROLES: Role[] = ROLES.filter((r) => r !== 'police' && r !== 'platform_admin' && r !== 'auditor');

/**
 * Everyone in an organisation who can receive alarms, from the Cognito groups (the same source
 * the API uses for roles), cached for 5 minutes.
 */
export async function orgStaff(orgId: string): Promise<Staffer[]> {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.staff;
  const bySub = new Map<string, Staffer>();
  for (const role of ALERT_ROLES) {
    let token: string | undefined;
    do {
      const res = await cognito.send(new ListUsersInGroupCommand({ UserPoolId: env('USER_POOL_ID'), GroupName: role, NextToken: token, Limit: 60 }));
      for (const u of res.Users ?? []) {
        const s = toStaffer(u, orgId);
        if (!s) continue;
        const prev = bySub.get(s.sub);
        if (prev) prev.roles.push(role);
        else bySub.set(s.sub, { ...s, roles: [role] });
      }
      token = res.NextToken;
    } while (token);
  }
  const staff = [...bySub.values()];
  cache.set(orgId, { at: Date.now(), staff });
  return staff;
}

function toStaffer(u: UserType, orgId: string): Omit<Staffer, 'roles'> | undefined {
  if (u.Enabled === false) return undefined;
  const attr = (n: string) => u.Attributes?.find((a) => a.Name === n)?.Value;
  if (attr('custom:orgId') !== orgId) return undefined;
  const sub = attr('sub');
  if (!sub) return undefined;
  return { sub, orgId, stores: listClaim(attr('custom:stores') ?? ''), displayName: attr('name') ?? attr('preferred_username') ?? u.Username };
}

export const clearDirectoryCache = () => cache.clear();
