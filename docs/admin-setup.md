# First admin account (one-time setup)

Run this once, right after the first `npm run deploy`, to create the platform administrator. No password is ever written into code, config or this repo.

```bash
# AWS credentials for the account the stack is deployed to
npm run create-admin -- --username jking --email <your email> --stage dev
```

What happens:

1. The script reads `UserPoolId` from the `Kinga-<stage>` stack outputs (or pass `--user-pool-id`).
2. Cognito creates the user `jking`, marks the email as verified, and adds it to the `platform_admin` group.
3. Cognito emails a **temporary password** straight to that address. The script never sees it.
4. At first sign-in on the dashboard you sign in with `jking` (or the email) and the temporary password. You are then asked to:
   - choose a new password (12+ characters with a symbol), and
   - scan the QR code with an authenticator app (Google Authenticator, 1Password, Authy, etc.) and enter the 6-digit code. MFA is required for every account, so this cannot be skipped.

Notes:

- The temporary password expires after 7 days (Cognito default). If it expires, re-send it: `npm run create-admin -- --username jking --email <your email> --resend`.
- The script is safe to re-run. It refuses to create anyone once a *different* `platform_admin` exists, so it cannot be used later to add a back-door admin. Further users are invited from the admin console (`POST /admin/users`).
- Cognito's built-in email sender is limited to a few dozen emails a day. That is fine for setup; switch the pool to Amazon SES before inviting many users.
- Sign-in accepts a username or the account's email address, case-insensitive.
