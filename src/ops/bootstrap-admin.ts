import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
  ListUsersInGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';

export interface BootstrapAdminInput {
  userPoolId: string;
  username: string;
  email: string;
  /** Re-send the invitation email to a user that already exists but has not signed in yet. */
  resend?: boolean;
}

export type BootstrapAdminResult =
  | { status: 'created' | 'resent'; username: string }
  | { status: 'exists'; username: string; userStatus: string };

const ADMIN_GROUP = 'platform_admin';
const USERNAME = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * One-time creation of the first platform administrator.
 *
 * No password is set or seen here: Cognito generates a temporary password and emails it to the
 * admin. At first sign-in the pool forces a new password and then authenticator (TOTP) setup,
 * because MFA is required for every user. Later admins are invited from the admin API.
 *
 * Refuses to run once any other platform_admin exists, so it cannot be used to add a second
 * back-door admin after setup.
 */
export async function bootstrapAdmin(cognito: CognitoIdentityProviderClient, input: BootstrapAdminInput): Promise<BootstrapAdminResult> {
  const username = input.username.trim().toLowerCase();
  const email = input.email.trim();
  if (!USERNAME.test(username)) throw new Error(`Invalid username "${input.username}"`);
  if (!EMAIL.test(email)) throw new Error('Invalid email address');

  const admins = await cognito.send(new ListUsersInGroupCommand({ UserPoolId: input.userPoolId, GroupName: ADMIN_GROUP, Limit: 10 }));
  const others = (admins.Users ?? []).filter((u) => u.Username !== username);
  if (others.length > 0) {
    throw new Error(`A platform admin already exists (${others.map((u) => u.Username).join(', ')}). Invite further admins from the admin console instead.`);
  }

  const existing = await cognito
    .send(new AdminGetUserCommand({ UserPoolId: input.userPoolId, Username: username }))
    .catch((err: { name?: string }) => {
      if (err.name === 'UserNotFoundException') return undefined;
      throw err;
    });

  if (existing) {
    await cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: input.userPoolId, Username: username, GroupName: ADMIN_GROUP }));
    if (input.resend && existing.UserStatus === 'FORCE_CHANGE_PASSWORD') {
      await cognito.send(new AdminCreateUserCommand({ UserPoolId: input.userPoolId, Username: username, MessageAction: 'RESEND', DesiredDeliveryMediums: ['EMAIL'] }));
      return { status: 'resent', username };
    }
    return { status: 'exists', username, userStatus: existing.UserStatus ?? 'UNKNOWN' };
  }

  await cognito.send(
    new AdminCreateUserCommand({
      UserPoolId: input.userPoolId,
      Username: username,
      DesiredDeliveryMediums: ['EMAIL'],
      UserAttributes: [
        { Name: 'email', Value: email },
        { Name: 'email_verified', Value: 'true' },
      ],
    }),
  );
  await cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: input.userPoolId, Username: username, GroupName: ADMIN_GROUP }));
  return { status: 'created', username };
}
