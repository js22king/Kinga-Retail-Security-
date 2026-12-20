import { beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  AdminAddUserToGroupCommand, AdminCreateUserCommand, AdminGetUserCommand, CognitoIdentityProviderClient, ListUsersInGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { bootstrapAdmin } from '../src/ops/bootstrap-admin.js';

const mock = mockClient(CognitoIdentityProviderClient);
const client = new CognitoIdentityProviderClient({ region: 'us-east-1' });
const input = { userPoolId: 'pool', username: 'JKing', email: 'admin@example.com' };
const notFound = Object.assign(new Error('nf'), { name: 'UserNotFoundException' });

describe('bootstrapAdmin', () => {
  beforeEach(() => {
    mock.reset();
    mock.onAnyCommand().resolves({});
    mock.on(ListUsersInGroupCommand).resolves({ Users: [] });
    mock.on(AdminGetUserCommand).rejects(notFound);
  });

  it('creates the user without a password and adds platform_admin', async () => {
    expect(await bootstrapAdmin(client, input)).toEqual({ status: 'created', username: 'jking' });
    const create = mock.commandCalls(AdminCreateUserCommand)[0]!.args[0].input;
    expect(create).toMatchObject({ Username: 'jking', DesiredDeliveryMediums: ['EMAIL'] });
    expect(create.TemporaryPassword).toBeUndefined();
    expect(create.MessageAction).toBeUndefined();
    expect(mock.commandCalls(AdminAddUserToGroupCommand)[0]!.args[0].input).toMatchObject({ Username: 'jking', GroupName: 'platform_admin' });
  });

  it('refuses once another platform admin exists', async () => {
    mock.on(ListUsersInGroupCommand).resolves({ Users: [{ Username: 'someone' }] });
    await expect(bootstrapAdmin(client, input)).rejects.toThrow(/already exists/);
    expect(mock.commandCalls(AdminCreateUserCommand)).toHaveLength(0);
  });

  it('is safe to re-run and can resend an expired invitation', async () => {
    mock.on(ListUsersInGroupCommand).resolves({ Users: [{ Username: 'jking' }] });
    mock.on(AdminGetUserCommand).resolves({ Username: 'jking', UserStatus: 'FORCE_CHANGE_PASSWORD' });
    expect(await bootstrapAdmin(client, input)).toMatchObject({ status: 'exists' });
    expect(await bootstrapAdmin(client, { ...input, resend: true })).toEqual({ status: 'resent', username: 'jking' });
    expect(mock.commandCalls(AdminCreateUserCommand)[0]!.args[0].input.MessageAction).toBe('RESEND');
  });

  it('rejects bad input', async () => {
    await expect(bootstrapAdmin(client, { ...input, username: 'a b' })).rejects.toThrow(/username/);
    await expect(bootstrapAdmin(client, { ...input, email: 'nope' })).rejects.toThrow(/email/);
  });
});
