# Kinga Retail Security

Backend for a silent retail alarm: tamper modules on displays, BLE-to-Wi-Fi gateways, AWS IoT Core ingestion, a temporary incident that a human monitor either purges or commits as **Stolen**, and the module, inventory, multi-store admin and analytics APIs around it.

- [Architecture summary and code map](docs/ARCHITECTURE.md)
- [Multi-store framework and roles](docs/multi-store-rbac.md)
- [HTTP API and device messages](docs/api.md)
- [Limitation of liability](docs/LEGAL-DISCLAIMER.md)
- [Original architecture notes](architecture.md)

## Stack

TypeScript on Node.js 22, AWS CDK v2, Lambda (arm64), IoT Core, Step Functions, DynamoDB, S3 (Object Lock vault), KMS, EventBridge, Amazon Location Service, Cognito, API Gateway HTTP API. Tests run on Vitest with mocked AWS clients.

## Layout

```
bin/app.ts            CDK app (stage from -c stage=dev|prod)
infra/                CDK stack: data (tables, buckets, keys) and everything else
src/domain/           Pure logic: incident lifecycle, RBAC, store settings, inventory, battery, analytics
src/lib/              AWS clients, HTTP helpers, incident open/join, evidence helpers
src/handlers/         One Lambda per file
test/                 Unit tests and handler tests
docs/                 Architecture, roles, API
```

## Develop

```sh
npm install
npm test          # unit and handler tests
npm run typecheck # type check
npm run build     # type check, then build ./web into ./dist (what Amplify Hosting runs)
npm run synth     # synthesize CloudFormation (needs no AWS credentials)
```

## Deploy

```sh
npx cdk bootstrap                 # once per account and region
npx cdk deploy -c stage=dev       # dev: evidence vault uses Object Lock governance mode
npx cdk deploy -c stage=prod      # prod: compliance mode, tables and buckets retained
```

After deploying: create the first organization as a platform admin (`POST /orgs`), create stores, invite users and grant roles, then register modules with their Ed25519 public keys.

Before production: move the evidence vault to its own AWS account, get counsel's sign-off on face mode, plate reads and signage per state, and replace the battery model's placeholder figures with the hardware's measured current draw.

## First admin account

After the first deploy, create the platform admin once with `npm run create-admin -- --username jking --email <your email>`. See [docs/admin-setup.md](docs/admin-setup.md).
