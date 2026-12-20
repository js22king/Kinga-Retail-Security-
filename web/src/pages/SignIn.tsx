import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { completeNewPassword, sendTotp, signIn, verifyTotpSetup, type Step } from '../auth';
import { useTheme } from '../hooks';

/** Sign-in: password, then the authenticator code the pool requires (with first-time setup). */
export default function SignIn({ onSignedIn, error: initialError }: { onSignedIn: () => void; error?: string | null }) {
  useTheme();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<Step | { kind: 'password' }>({ kind: 'password' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [legal, setLegal] = useState<string>('');
  useEffect(() => { api.disclaimer().then((d) => setLegal(d.text)).catch(() => {}); }, []);

  async function run(fn: () => Promise<Step>) {
    setBusy(true); setError(null);
    try {
      const next = await fn();
      setCode('');
      if (next.kind === 'done') onSignedIn(); else setStep(next);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <div style={{ minHeight: '100%', display: 'grid', placeItems: 'center', padding: 20 }}>
      <form className="card stack" style={{ width: 'min(420px, 100%)', padding: 28 }} onSubmit={(e) => {
        e.preventDefault();
        if (step.kind === 'password') run(() => signIn(email.trim(), password));
        else if (step.kind === 'newPassword') run(() => completeNewPassword(password));
        else if (step.kind === 'totp') run(() => sendTotp(code.trim()));
        else if (step.kind === 'mfaSetup') run(() => verifyTotpSetup(code.trim()));
      }}>
        <div className="brand" style={{ justifyContent: 'center', marginBottom: 6 }}>
          <span className="brand-mark">K</span>
          <span className="brand-name">Kinga<small>Retail Security</small></span>
        </div>
        <h1 style={{ textAlign: 'center', fontSize: '1.4rem' }}>
          {step.kind === 'password' ? 'Sign in' : step.kind === 'newPassword' ? 'Choose a new password' : step.kind === 'mfaSetup' ? 'Set up your authenticator' : 'Enter your code'}
        </h1>
        {error && <div className="banner error" role="alert" style={{ margin: 0 }}>{error}</div>}

        {step.kind === 'password' && <>
          <label className="field">Username or email<input type="text" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus /></label>
          <label className="field">Password<input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        </>}
        {step.kind === 'newPassword' && (
          <label className="field">New password<input type="password" autoComplete="new-password" required minLength={12} value={password} onChange={(e) => setPassword(e.target.value)} autoFocus /></label>
        )}
        {step.kind === 'mfaSetup' && <>
          <p className="small muted" style={{ margin: 0 }}>Add Kinga to an authenticator app (Google Authenticator, 1Password, Authy). Enter this key, or open the link on your phone:</p>
          <code className="mono" style={{ wordBreak: 'break-all', padding: 10, background: 'var(--surface-2)', borderRadius: 8 }}>{step.secret}</code>
          <a href={step.uri} className="small">Open in authenticator app</a>
        </>}
        {(step.kind === 'totp' || step.kind === 'mfaSetup') && (
          <label className="field">6-digit code<input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" required value={code} onChange={(e) => setCode(e.target.value)} autoFocus /></label>
        )}
        <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Please wait…' : step.kind === 'password' ? 'Continue' : 'Verify'}</button>
        {step.kind !== 'password' && <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setStep({ kind: 'password' }); setPassword(''); }}>Start over</button>}
        {legal && <details className="small muted"><summary style={{ cursor: 'pointer' }}>Legal notice</summary><p style={{ whiteSpace: 'pre-wrap' }}>{legal}</p></details>}
      </form>
    </div>
  );
}
