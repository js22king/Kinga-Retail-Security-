import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  AdminAddUserToGroupCommand,
  AdminListGroupsForUserCommand,
  AdminRemoveUserFromGroupCommand,
  AdminUpdateUserAttributesCommand,
  AdminGetUserCommand,
  AdminCreateUserCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import { ulid } from 'ulid';
import { CreateThingGroupCommand, IoTClient } from '@aws-sdk/client-iot';
import { storeGroup } from '../domain/ota.js';
import { ddb } from '../lib/aws.js';
import { env, tables } from '../lib/env.js';
import { isConditionalFailure, queryAll } from '../lib/ddb-util.js';
import { HttpError, authorizeStore, body, json, pathParam, router, listClaim } from '../lib/http.js';
import { clearStoreCache } from '../lib/stores.js';
import { appendChained } from '../lib/chain.js';
import { orgStream } from '../domain/audit.js';
import { authorize, canAccessOrg, canGrant, isRole, visibleStores, type Principal, type Role } from '../domain/rbac.js';
import { STORE_ID, applySettingsPatch, defaultSettings, type Organization, type StoreRecord, type StoreSettings } from '../domain/store.js';

const cognito = new CognitoIdentityProviderClient({});
const iot = new IoTClient({});

/**
 * Central admin API: retailers (organizations), their stores and per-store settings, and user
 * access (roles + store scope). Org admins manage everything inside their own organization;
 * platform admins onboard organizations.
 *
 *   POST  /orgs                                   create organization (platform_admin)
 *   GET   /orgs/{orgId}/stores                    list stores the caller can see
 *   POST  /orgs/{orgId}/stores                    create store with legal-default settings
 *   GET   /stores/{storeId}                       store detail and settings
 *   PATCH /stores/{storeId}                       update name/status/settings (validated)
 *   POST  /orgs/{orgId}/users                     invite a user {email, username?} into the organization
 *   GET   /orgs/{orgId}/users/{username}          a user's roles and store scope
 *   PUT   /orgs/{orgId}/users/{username}/access   set a user's roles and store scope
 */
export const handler = router({
  'POST /orgs': async (event, p) => {
    authorize(p, 'org:manage');
    const req = body<{ name?: string; orgId?: string }>(event);
    const name = req.name?.trim();
    if (!name) throw new HttpError(400, 'name is required');
    const orgId = req.orgId?.trim() || `org_${ulid().toLowerCase()}`;
    if (!STORE_ID.test(orgId)) throw new HttpError(400, 'orgId may contain letters, digits, - and _ only');
    const org: Organization = { orgId, name, createdAt: Date.now(), status: 'active' };
    await ddb
      .send(new PutCommand({ TableName: tables.organizations, Item: org, ConditionExpression: 'attribute_not_exists(orgId)' }))
      .catch(conflict('organization already exists'));
    await appendChained(orgStream(orgId), { actor: p.sub, action: 'org_created', name });
    return json(201, org);
  },

  'GET /orgs/{orgId}/stores': async (event, p) => {
    const orgId = pathParam(event, 'orgId');
    requireOrg(p, orgId);
    authorize(p, 'store:read');
    const stores = await queryAll<StoreRecord>({
      TableName: tables.stores,
      IndexName: 'OrgIndex',
      KeyConditionExpression: 'orgId = :o',
      ExpressionAttributeValues: { ':o': orgId },
    });
    return json(200, { stores: visibleStores(p, stores) });
  },

  'POST /orgs/{orgId}/stores': async (event, p) => {
    const orgId = pathParam(event, 'orgId');
    requireOrg(p, orgId);
    authorize(p, 'store:create');
    const org = await ddb.send(new GetCommand({ TableName: tables.organizations, Key: { orgId } }));
    if (!org.Item) throw new HttpError(404, 'organization not found');

    const req = body<Partial<StoreRecord> & { settings?: Partial<StoreSettings> }>(event);
    const storeId = req.storeId?.trim();
    if (!storeId || !STORE_ID.test(storeId)) throw new HttpError(400, 'storeId is required (letters, digits, - and _)');
    if (!req.name?.trim()) throw new HttpError(400, 'name is required');
    if (!req.region || !/^[A-Za-z]{2}$/.test(req.region)) throw new HttpError(400, 'region must be a two-letter state or country code');
    const format = req.format === 'large' ? 'large' : 'standard';
    const region = req.region.toUpperCase();
    const settings = applySettingsPatch({ region, format, settings: defaultSettings(region) }, req.settings ?? {});
    const now = Date.now();
    const store: StoreRecord = {
      storeId,
      orgId,
      name: req.name.trim(),
      region,
      timezone: req.timezone ?? 'America/New_York',
      format,
      address: req.address,
      status: 'active',
      settings,
      createdAt: now,
      updatedAt: now,
    };
    // storeId is global because it appears in MQTT topics and IoT policies.
    await ddb
      .send(new PutCommand({ TableName: tables.stores, Item: store, ConditionExpression: 'attribute_not_exists(storeId)' }))
      .catch(conflict('storeId is already taken'));
    // OTA targets: one thing group for the store's gateways, one for its Premium modules.
    for (const cls of ['gateway', 'module_premium'] as const) {
      await iot
        .send(new CreateThingGroupCommand({ thingGroupName: storeGroup(storeId, cls), tags: [{ Key: 'kinga:orgId', Value: orgId }, { Key: 'kinga:storeId', Value: storeId }] }))
        .catch((err) => {
          if ((err as { name?: string }).name !== 'ResourceAlreadyExistsException') throw err;
        });
    }
    await appendChained(orgStream(orgId), { actor: p.sub, action: 'store_created', storeId, region, settings });
    return json(201, store);
  },

  'GET /stores/{storeId}': async (event, p) => {
    const store = await authorizeStore(p, 'store:read', pathParam(event, 'storeId'));
    return json(200, store);
  },

  'PATCH /stores/{storeId}': async (event, p) => {
    const storeId = pathParam(event, 'storeId');
    const store = await authorizeStore(p, 'store:update', storeId);
    const req = body<{ name?: string; status?: StoreRecord['status']; timezone?: string; format?: StoreRecord['format']; settings?: Partial<StoreSettings> }>(event);
    const format = req.format ?? store.format;
    const settings = applySettingsPatch({ ...store, format }, req.settings ?? {});
    const updated: StoreRecord = {
      ...store,
      name: req.name?.trim() || store.name,
      status: req.status === 'inactive' ? 'inactive' : req.status === 'active' ? 'active' : store.status,
      timezone: req.timezone ?? store.timezone,
      format,
      settings,
      updatedAt: Date.now(),
    };
    await ddb
      .send(
        new PutCommand({
          TableName: tables.stores,
          Item: updated,
          ConditionExpression: 'updatedAt = :u',
          ExpressionAttributeValues: { ':u': store.updatedAt },
        }),
      )
      .catch(conflict('store changed since it was read; retry'));
    clearStoreCache();
    await appendChained(orgStream(store.orgId), { actor: p.sub, action: 'store_updated', storeId, changes: req });
    return json(200, updated);
  },

  'POST /orgs/{orgId}/users': async (event, p) => {
    const orgId = pathParam(event, 'orgId');
    requireOrg(p, orgId);
    authorize(p, 'user:manage');
    const req = body<{ email?: string; username?: string }>(event);
    const email = req.email?.trim().toLowerCase();
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'a valid email is required');
    // Email is a sign-in alias, so Cognito forbids an email-shaped username. Default to the
    // address's local part; users can sign in with either.
    const username = (req.username ?? email.split('@')[0]!).trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(username)) throw new HttpError(400, 'username must be 2-64 characters: letters, digits, . _ -');
    const res = await cognito
      .send(
        new AdminCreateUserCommand({
          UserPoolId: env('USER_POOL_ID'),
          Username: username,
          DesiredDeliveryMediums: ['EMAIL'],
          UserAttributes: [
            { Name: 'email', Value: email },
            { Name: 'email_verified', Value: 'true' },
            { Name: 'custom:orgId', Value: orgId },
            { Name: 'custom:stores', Value: '' },
          ],
        }),
      )
      .catch((err) => {
        if ((err as { name?: string }).name === 'UsernameExistsException') throw new HttpError(409, 'that username is taken; pass a different "username"');
        throw err;
      });
    await appendChained(orgStream(orgId), { actor: p.sub, action: 'user_invited', username: res.User?.Username });
    // New users start with no roles; grant them with PUT .../access.
    return json(201, { username: res.User?.Username, orgId, roles: [], stores: [] });
  },

  'GET /orgs/{orgId}/users/{username}': async (event, p) => {
    const orgId = pathParam(event, 'orgId');
    requireOrg(p, orgId);
    authorize(p, 'user:manage');
    const user = await loadUser(pathParam(event, 'username'), orgId, p);
    return json(200, user);
  },

  'PUT /orgs/{orgId}/users/{username}/access': async (event, p) => {
    const orgId = pathParam(event, 'orgId');
    const username = pathParam(event, 'username');
    requireOrg(p, orgId);
    authorize(p, 'user:manage');
    const req = body<{ roles?: string[]; stores?: string[] }>(event);
    const roles = [...new Set(req.roles ?? [])];
    const stores = [...new Set(req.stores ?? [])];
    if (!roles.every(isRole)) throw new HttpError(400, 'unknown role');
    if (!canGrant(p, roles)) throw new HttpError(403, 'not permitted to grant these roles');
    if (!stores.every((s) => s === '*' || STORE_ID.test(s))) throw new HttpError(400, 'invalid store id');
    for (const s of stores.filter((s) => s !== '*')) {
      const store = await ddb.send(new GetCommand({ TableName: tables.stores, Key: { storeId: s } }));
      if (!store.Item || store.Item.orgId !== orgId) throw new HttpError(400, `store ${s} is not in this organization`);
    }
    const current = await loadUser(username, orgId, p);
    // An org admin cannot change another user's platform_admin membership.
    if (current.roles.includes('platform_admin') && !p.roles.includes('platform_admin')) throw new HttpError(403, 'not permitted');

    const pool = env('USER_POOL_ID');
    await cognito.send(
      new AdminUpdateUserAttributesCommand({
        UserPoolId: pool,
        Username: username,
        UserAttributes: [
          { Name: 'custom:orgId', Value: orgId },
          { Name: 'custom:stores', Value: stores.join(',') },
        ],
      }),
    );
    for (const r of current.roles.filter((r) => !roles.includes(r))) {
      await cognito.send(new AdminRemoveUserFromGroupCommand({ UserPoolId: pool, Username: username, GroupName: r }));
    }
    for (const r of roles.filter((r) => !current.roles.includes(r as Role))) {
      await cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: pool, Username: username, GroupName: r }));
    }
    await ddb.send(
      new UpdateCommand({
        TableName: tables.organizations,
        Key: { orgId },
        UpdateExpression: 'SET lastAccessChangeAt = :t',
        ExpressionAttributeValues: { ':t': Date.now() },
      }),
    );
    await appendChained(orgStream(orgId), { actor: p.sub, action: 'access_changed', username, before: { roles: current.roles, stores: current.stores }, after: { roles, stores } });
    return json(200, { username, orgId, roles, stores, note: 'takes effect at the user’s next sign-in or token refresh' });
  },
});

function requireOrg(p: Principal, orgId: string) {
  if (!canAccessOrg(p, orgId)) throw new HttpError(404, 'organization not found');
}

async function loadUser(username: string, orgId: string, p: Principal) {
  const pool = env('USER_POOL_ID');
  const user = await cognito.send(new AdminGetUserCommand({ UserPoolId: pool, Username: username })).catch((err) => {
    if ((err as { name?: string }).name === 'UserNotFoundException') throw new HttpError(404, 'user not found');
    throw err;
  });
  const attr = (n: string) => user.UserAttributes?.find((a) => a.Name === n)?.Value;
  const userOrg = attr('custom:orgId');
  // Users are only ever visible inside their own organization (platform admins see all).
  if (userOrg !== orgId && !(p.roles.includes('platform_admin') && !userOrg)) throw new HttpError(404, 'user not found');
  const groups = await cognito.send(new AdminListGroupsForUserCommand({ UserPoolId: pool, Username: username }));
  return {
    username,
    orgId: userOrg,
    roles: (groups.Groups ?? []).map((g) => g.GroupName!).filter(isRole),
    stores: listClaim(attr('custom:stores')),
    enabled: user.Enabled,
  };
}

function conflict(message: string) {
  return (err: unknown) => {
    if (isConditionalFailure(err)) throw new HttpError(409, message);
    throw err;
  };
}
