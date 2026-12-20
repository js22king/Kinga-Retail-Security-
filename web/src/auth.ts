// Cognito sign-in (SRP) with the TOTP MFA the user pool requires, first-login
// password change, and authenticator setup. Tokens refresh automatically.
import {
  AuthenticationDetails, CognitoUser, CognitoUserPool, type CognitoUserSession,
} from 'amazon-cognito-identity-js';

const POOL_ID = import.meta.env.VITE_USER_POOL_ID as string | undefined;
const CLIENT_ID = import.meta.env.VITE_USER_POOL_CLIENT_ID as string | undefined;
export const authConfigured = Boolean(POOL_ID && CLIENT_ID);
const pool = authConfigured ? new CognitoUserPool({ UserPoolId: POOL_ID!, ClientId: CLIENT_ID! }) : null;

export type Step =
  | { kind: 'done' }
  | { kind: 'newPassword' }
  | { kind: 'totp' }
  | { kind: 'mfaSetup'; secret: string; uri: string };

let pending: CognitoUser | null = null;

function handlers(resolve: (s: Step) => void, reject: (e: Error) => void, user: CognitoUser, email: string) {
  return {
    onSuccess: () => { pending = null; resolve({ kind: 'done' }); },
    onFailure: (e: Error) => reject(e),
    newPasswordRequired: () => { pending = user; resolve({ kind: 'newPassword' }); },
    totpRequired: () => { pending = user; resolve({ kind: 'totp' }); },
    mfaRequired: () => { pending = user; resolve({ kind: 'totp' }); },
    mfaSetup: () => {
      pending = user;
      user.associateSoftwareToken({
        associateSecretCode: (secret: string) => resolve({ kind: 'mfaSetup', secret, uri: `otpauth://totp/Kinga:${encodeURIComponent(email)}?secret=${secret}&issuer=Kinga` }),
        onFailure: (e: Error) => reject(e),
      });
    },
  };
}

let lastEmail = '';
export function signIn(email: string, password: string): Promise<Step> {
  if (!pool) return Promise.reject(new Error('Sign-in is not configured'));
  lastEmail = email;
  const user = new CognitoUser({ Username: email, Pool: pool });
  return new Promise((resolve, reject) => user.authenticateUser(new AuthenticationDetails({ Username: email, Password: password }), handlers(resolve, reject, user, email)));
}

export function completeNewPassword(password: string): Promise<Step> {
  const user = pending;
  if (!user) return Promise.reject(new Error('Start sign-in again'));
  return new Promise((resolve, reject) => user.completeNewPasswordChallenge(password, {}, handlers(resolve, reject, user, lastEmail)));
}

export function sendTotp(code: string): Promise<Step> {
  const user = pending;
  if (!user) return Promise.reject(new Error('Start sign-in again'));
  return new Promise((resolve, reject) => user.sendMFACode(code, handlers(resolve, reject, user, lastEmail), 'SOFTWARE_TOKEN_MFA'));
}

export function verifyTotpSetup(code: string): Promise<Step> {
  const user = pending;
  if (!user) return Promise.reject(new Error('Start sign-in again'));
  return new Promise((resolve, reject) => user.verifySoftwareToken(code, 'Kinga web', {
    onSuccess: () => { pending = null; resolve({ kind: 'done' }); },
    onFailure: (e: Error) => reject(e),
  }));
}

/** Current ID token, refreshed if it expired; null when signed out. */
export function idToken(): Promise<string | null> {
  const user = pool?.getCurrentUser();
  if (!user) return Promise.resolve(null);
  return new Promise((resolve) => user.getSession((err: Error | null, s: CognitoUserSession | null) => resolve(err || !s?.isValid() ? null : s.getIdToken().getJwtToken())));
}

export function signOut() {
  pool?.getCurrentUser()?.signOut();
}

export function claimsOf(token: string): Record<string, unknown> {
  return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
}

/** Access token for calls Cognito authorizes itself (passkey registration). */
export function accessToken(): Promise<string | null> {
  const user = pool?.getCurrentUser();
  if (!user) return Promise.resolve(null);
  return new Promise((resolve) => user.getSession((err: Error | null, s: CognitoUserSession | null) => resolve(err || !s?.isValid() ? null : s.getAccessToken().getJwtToken())));
}
