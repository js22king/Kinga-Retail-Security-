# Security architecture

PATENT PENDING. Kinga Retail Security. Confidential.

The full specs are in these project docs:

- [Final app and security spec](https://claude.ai/artifact/7DZ7N8w9NGSjA6ow3MCgqo): the bottom tabs, alert layouts, Watch Mode and its disclaimer, admin controls, MFA, clearance levels, signal-loss response and ad slots.
- [Security, encryption and compliance architecture](https://claude.ai/artifact/Fshbo3Mu6oNAu3b4RV7L3o): TLS 1.3, AES-256 with KMS, mTLS, VLANs, device pairing and the audit log.
- [Alarm-to-camera integration](https://claude.ai/artifact/HSnYroZ4RWf6qri6nxjh4g): the signed footage request to the store's VMS.

## What this repository implements

| Control | Where |
| --- | --- |
| AES-256 at rest under a customer-managed KMS key with yearly rotation, for every table and bucket | `infra/data.ts` (`DataKey`) |
| Evidence vault locked in Object Lock compliance mode for 7 years in production | `infra/data.ts` |
| MFA required on every account (TOTP, no SMS) | `infra/kinga-stack.ts` (Cognito) |
| Clearance levels L1 to L5, plus Law enforcement and Auditor | `src/domain/rbac.ts` |
| Hash-chained audit and custody log, anchored in the vault | `src/domain/audit.ts`, `src/handlers/audit-anchor.ts` |
| No facial recognition and no watchlists | `src/domain/store.ts` refuses `faceMode: match` and `watchlistEnabled` |
| Signal-loss (shielding) detection, camera selection and cause labelling | `src/domain/signal-loss.ts` |

## Still to build

- TLS 1.3 only: the API and WebSocket currently use API Gateway's default endpoints, which also accept TLS 1.2. Enforcing 1.3 needs a custom domain or CloudFront in front, with a TLS 1.3 policy.
- Passkeys (WebAuthn) for L4 and L5 accounts, and the per-level session lengths from the spec.
- Wiring the signal-loss response into the gateway ingest path, and the recorded-CCTV review. That review needs the store NVR/VMS connection or the in-store edge video box.
- Frontend: remove the face "Match" option and the watchlist toggle from Settings. PR 8 rewrites that page, so the change belongs there.

Compliance wording until audited: "designed to meet SOC 2 and ISO 27001 controls, using FIPS 140-3 validated encryption modules."
