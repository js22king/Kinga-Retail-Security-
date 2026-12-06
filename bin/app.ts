#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { KingaStack } from '../infra/kinga-stack.js';

const app = new App();
const stage = (app.node.tryGetContext('stage') as string | undefined) ?? 'dev';

new KingaStack(app, `Kinga-${stage}`, {
  stage,
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1' },
  description: 'Kinga silent retail alarm: ingestion, incident lifecycle, modules, inventory, admin and analytics',
});
