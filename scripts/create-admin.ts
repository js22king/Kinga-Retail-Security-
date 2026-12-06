// One-time setup: create the first platform admin after `npm run deploy`.
//   npm run create-admin -- --username jking --email you@example.com [--stage dev] [--resend]
// Cognito emails a temporary password; the first sign-in forces a new password and authenticator setup.
import { parseArgs } from 'node:util';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { bootstrapAdmin } from '../src/ops/bootstrap-admin.js';

const { values } = parseArgs({
  options: {
    username: { type: 'string' },
    email: { type: 'string' },
    stage: { type: 'string', default: 'dev' },
    'user-pool-id': { type: 'string' },
    resend: { type: 'boolean', default: false },
  },
});

if (!values.username || !values.email) {
  console.error('Usage: npm run create-admin -- --username <name> --email <address> [--stage dev] [--user-pool-id <id>] [--resend]');
  process.exit(1);
}

let userPoolId = values['user-pool-id'];
if (!userPoolId) {
  const stackName = `Kinga-${values.stage}`;
  const res = await new CloudFormationClient({}).send(new DescribeStacksCommand({ StackName: stackName }));
  userPoolId = res.Stacks?.[0]?.Outputs?.find((o) => o.OutputKey === 'UserPoolId')?.OutputValue;
  if (!userPoolId) {
    console.error(`No UserPoolId output on stack ${stackName}. Deploy first, or pass --user-pool-id.`);
    process.exit(1);
  }
}

try {
  const r = await bootstrapAdmin(new CognitoIdentityProviderClient({}), { userPoolId, username: values.username, email: values.email, resend: values.resend });
  if (r.status === 'created') console.log(`Created ${r.username} as platform_admin. A temporary password has been emailed; sign in to set a new password and your authenticator app.`);
  else if (r.status === 'resent') console.log(`Re-sent the invitation email to ${r.username}.`);
  else if (r.status === 'exists') console.log(`${r.username} already exists (status ${r.userStatus}) and is in platform_admin. Use --resend if the invitation expired.`);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
