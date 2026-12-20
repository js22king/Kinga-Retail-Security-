// Passkey (FIDO2/WebAuthn) registration against Cognito's native passkey API.
// StartWebAuthnRegistration returns publicKey creation options; the browser creates the
// credential; CompleteWebAuthnRegistration stores it. Required for L4 and L5 (spec MFA table).
import { accessToken } from '../auth';

const REGION = (import.meta.env.VITE_USER_POOL_ID as string | undefined)?.split('_')[0];

async function cognito<T>(target: string, body: unknown): Promise<T> {
  const res = await fetch(`https://cognito-idp.${REGION}.amazonaws.com/`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `AWSCognitoIdentityProviderService.${target}` },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.message ?? json.__type ?? `Cognito ${target} failed`);
  return json as T;
}

const b64u = {
  dec: (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0)),
  enc: (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
};

export async function registerPasskey(): Promise<string> {
  const token = await accessToken();
  if (!token || !REGION) return 'Sign in again before adding a passkey.';
  try {
    const { CredentialCreationOptions: o } = await cognito<{ CredentialCreationOptions: any }>('StartWebAuthnRegistration', { AccessToken: token });
    const cred = (await navigator.credentials.create({
      publicKey: {
        ...o,
        challenge: b64u.dec(o.challenge),
        user: { ...o.user, id: b64u.dec(o.user.id) },
        excludeCredentials: (o.excludeCredentials ?? []).map((c: any) => ({ ...c, id: b64u.dec(c.id) })),
      },
    })) as PublicKeyCredential | null;
    if (!cred) return 'Passkey creation was cancelled.';
    const r = cred.response as AuthenticatorAttestationResponse;
    await cognito('CompleteWebAuthnRegistration', {
      AccessToken: token,
      Credential: {
        id: cred.id, rawId: b64u.enc(cred.rawId), type: cred.type,
        response: { clientDataJSON: b64u.enc(r.clientDataJSON), attestationObject: b64u.enc(r.attestationObject), transports: r.getTransports?.() ?? [] },
        clientExtensionResults: cred.getClientExtensionResults(),
      },
    });
    return 'Passkey added. You can now sign in with it.';
  } catch (e) {
    return `Could not add a passkey: ${(e as Error).message}`;
  }
}
