import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer, WebSocketLambdaAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration, WebSocketLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as iot from 'aws-cdk-lib/aws-iot';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as location from 'aws-cdk-lib/aws-location';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { AwsCustomResource, AwsCustomResourcePolicy, PhysicalResourceId } from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import { Data } from './data.js';
import { Tls13Edge } from './tls13.js';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { ROLES } from '../src/domain/rbac.js';
import { RECOVERY_WINDOW_SECONDS } from '../src/handlers/incident-steps.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const handlerPath = (name: string) => path.join(here, '..', 'src', 'handlers', `${name}.ts`);

export interface KingaStackProps extends StackProps {
  stage: string;
}

export class KingaStack extends Stack {
  constructor(scope: Construct, id: string, props: KingaStackProps) {
    super(scope, id, props);
    const prod = props.stage === 'prod';
    const data = new Data(this, 'Data', { prod });

    // ---------- Shared plumbing ----------
    const bus = new events.EventBus(this, 'Bus', { eventBusName: `kinga-${props.stage}` });
    const onCall = new sns.Topic(this, 'OnCall', { displayName: 'Kinga on-call' });
    const ruleDlq = new sqs.Queue(this, 'IotRuleDlq', { retentionPeriod: Duration.days(14), enforceSSL: true });

    const tracker = new location.CfnTracker(this, 'Tracker', {
      trackerName: `kinga-${props.stage}`,
      positionFiltering: 'AccuracyBased',
      eventBridgeEnabled: true,
    });
    const geofences = new location.CfnGeofenceCollection(this, 'Geofences', { collectionName: `kinga-${props.stage}` });
    new location.CfnTrackerConsumer(this, 'TrackerGeofences', { trackerName: tracker.trackerName, consumerArn: geofences.attrArn }).node.addDependency(tracker);

    const iotEndpoint = new AwsCustomResource(this, 'IotDataEndpoint', {
      onUpdate: {
        service: 'Iot',
        action: 'describeEndpoint',
        parameters: { endpointType: 'iot:Data-ATS' },
        physicalResourceId: PhysicalResourceId.of('iot-data-ats'),
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({ resources: AwsCustomResourcePolicy.ANY_RESOURCE }),
      installLatestAwsSdk: false,
    }).getResponseField('endpointAddress');

    const commonEnv = {
      ...data.tableEnv(),
      STAGE: props.stage,
      EVENT_BUS_NAME: bus.eventBusName,
      STAGING_BUCKET: data.stagingBucket.bucketName,
      VAULT_BUCKET: data.vaultBucket.bucketName,
      INVENTORY_BUCKET: data.inventoryBucket.bucketName,
      FIRMWARE_BUCKET: data.firmwareBucket.bucketName,
      ACCOUNT_ID: this.account,
      EVIDENCE_SIGNING_KEY_ID: data.evidenceSigningKey.keyArn,
      OBJECT_LOCK_MODE: prod ? 'COMPLIANCE' : 'GOVERNANCE',
      IOT_DATA_ENDPOINT: iotEndpoint,
      TRACKER_NAME: tracker.trackerName,
      NODE_OPTIONS: '--enable-source-maps',
    };

    const fn = (name: string, opts: { timeout?: Duration; memorySize?: number; env?: Record<string, string> } = {}) =>
      new NodejsFunction(this, name, {
        entry: handlerPath(name),
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: opts.memorySize ?? 512,
        timeout: opts.timeout ?? Duration.seconds(15),
        environment: { ...commonEnv, ...opts.env },
        tracing: lambda.Tracing.ACTIVE,
        logGroup: new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.THREE_MONTHS, removalPolicy: RemovalPolicy.DESTROY }),
        bundling: {
          format: OutputFormat.ESM,
          target: 'node22',
          minify: true,
          sourceMap: true,
          // ESM bundles need require() for a few CommonJS dependencies.
          banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
        },
      });

    // ---------- Ingestion ----------
    const ingestAlert = fn('ingest-alert');
    const ingestHeartbeat = fn('ingest-heartbeat');
    const ingestLocation = fn('ingest-location');
    const ingestGateway = fn('ingest-gateway-status');
    const gatewayOffline = fn('gateway-offline');
    const watchdog = fn('heartbeat-watchdog', { timeout: Duration.seconds(55) });
    const batteryEstimate = fn('battery-estimate', { timeout: Duration.minutes(15), memorySize: 1024 });

    // ---------- Incident lifecycle ----------
    const steps = fn('incident-steps');
    const purge = fn('purge-incident', { timeout: Duration.minutes(5) });
    const commit = fn('commit-evidence', { timeout: Duration.minutes(15), memorySize: 1024 });

    // ---------- APIs ----------
    const incidentsApi = fn('incidents-api');
    const modulesApi = fn('modules-api');
    const inventoryApi = fn('inventory-api', { timeout: Duration.seconds(29), memorySize: 1024 });
    const inventoryImport = fn('inventory-import', { timeout: Duration.minutes(5), memorySize: 2048 });
    const adminApi = fn('admin-api');
    const analyticsApi = fn('analytics-api', { timeout: Duration.seconds(29), memorySize: 1024 });
    const cadExport = fn('cad-export', { timeout: Duration.seconds(60) });
    const transfersApi = fn('transfers-api', { timeout: Duration.seconds(29) });
    const transitCheck = fn('transit-check', { timeout: Duration.seconds(60) });
    const otaApi = fn('ota-api', { timeout: Duration.seconds(29), memorySize: 1024 });
    const mapApi = fn('map-api', { timeout: Duration.seconds(29), memorySize: 1024 });
    const auditApi = fn('audit-api', { timeout: Duration.seconds(29) });
    const auditAnchor = fn('audit-anchor', { timeout: Duration.minutes(5) });
    const meApi = fn('me-api', { timeout: Duration.seconds(29) });
    const camerasApi = fn('cameras-api', { timeout: Duration.seconds(29) });
    // Camera map, AI tracking, alert routing and multi-viewer (see docs/camera-map-and-tracking.md).
    const spatialApi = fn('spatial-api', { timeout: Duration.seconds(29), memorySize: 1024 });
    const trackingApi = fn('tracking-api', { timeout: Duration.seconds(29) });
    const alarmDispatch = fn('alarm-dispatch', { timeout: Duration.seconds(30), memorySize: 1024 });
    const ingestDetections = fn('ingest-detections', { timeout: Duration.seconds(30), memorySize: 1024 });
    const alertEscalation = fn('alert-escalation', { timeout: Duration.seconds(55) });
    // Phone push (docs/push-notifications.md). Native platform apps and VAPID keys come from scripts/setup-push.ts.
    const pushEnv = {
      VAPID_SECRET_ARN: (this.node.tryGetContext('vapidSecretName') as string | undefined) ?? `kinga/push/vapid-${props.stage}`,
      APNS_PLATFORM_ARN: (this.node.tryGetContext('apnsPlatformArn') as string | undefined) ?? '',
      FCM_PLATFORM_ARN: (this.node.tryGetContext('fcmPlatformArn') as string | undefined) ?? '',
    };
    const edgeStatus = fn('edge-status', { timeout: Duration.seconds(30) });
    const pushApi = fn('push-api', { env: pushEnv });
    const pushDelivery = fn('push-delivery', { timeout: Duration.seconds(30), env: pushEnv });

    // ---------- Permissions (least privilege per function) ----------
    const t = data;
    t.cameras.grantReadWriteData(camerasApi);
    t.incidents.grantReadData(camerasApi);
    for (const tbl of [t.stores, t.auditLog, t.auditHeads]) tbl.grantReadWriteData(camerasApi);
    camerasApi.addToRolePolicy(new iam.PolicyStatement({
      actions: ['kinesisvideo:GetDataEndpoint', 'kinesisvideo:GetHLSStreamingSessionURL'],
      resources: [`arn:${this.partition}:kinesisvideo:${this.region}:${this.account}:stream/kinga-*/*`],
    }));
    // Camera map and tracking.
    for (const f of [spatialApi, trackingApi, alarmDispatch, ingestDetections]) {
      t.cameras.grantReadWriteData(f);
      t.stores.grantReadWriteData(f);
      t.incidents.grantReadData(f);
      for (const tbl of [t.auditLog, t.auditHeads, t.storeFeed]) tbl.grantReadWriteData(f);
    }
    for (const f of [spatialApi, alarmDispatch, ingestDetections]) for (const tbl of [t.gateways, t.sightings, t.devices]) tbl.grantReadData(f);
    for (const f of [spatialApi, alarmDispatch]) t.connections.grantReadData(f);
    for (const f of [trackingApi, alarmDispatch, ingestDetections, alertEscalation, purge, commit]) t.tracks.grantReadWriteData(f);
    for (const f of [trackingApi, purge]) t.viewers.grantReadWriteData(f);
    for (const f of [pushApi, pushDelivery]) {
      t.pushDevices.grantReadWriteData(f);
      t.userPrefs.grantReadData(f);
      f.addToRolePolicy(new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: [`arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:kinga/push/*`] }));
      f.addToRolePolicy(new iam.PolicyStatement({ actions: ['sns:Publish', 'sns:DeleteEndpoint'], resources: [`arn:${this.partition}:sns:${this.region}:${this.account}:endpoint/*`] }));
    }
    pushApi.addToRolePolicy(new iam.PolicyStatement({ actions: ['sns:CreatePlatformEndpoint'], resources: [`arn:${this.partition}:sns:${this.region}:${this.account}:app/*`] }));
    for (const tbl of [t.auditLog, t.auditHeads]) tbl.grantReadWriteData(pushDelivery);
    for (const tbl of [t.incidents, t.auditLog, t.auditHeads]) tbl.grantReadWriteData(alertEscalation);
    trackingApi.addToRolePolicy(new iam.PolicyStatement({
      actions: ['kinesisvideo:GetDataEndpoint', 'kinesisvideo:GetHLSStreamingSessionURL'],
      resources: [`arn:${this.partition}:kinesisvideo:${this.region}:${this.account}:stream/kinga-*/*`],
    }));
    const edgePublish = new iam.PolicyStatement({ actions: ['iot:Publish'], resources: [`arn:${this.partition}:iot:${this.region}:${this.account}:topic/stores/*/edge/*/command`] });
    for (const f of [alarmDispatch, ingestDetections, purge, steps, edgeStatus]) f.addToRolePolicy(edgePublish);
    for (const tbl of [t.stores, t.auditLog, t.auditHeads, t.storeFeed]) tbl.grantReadWriteData(edgeStatus);
    for (const tbl of [t.incidents, t.tracks]) tbl.grantReadData(edgeStatus);
    const openers = [ingestAlert, ingestLocation, watchdog, gatewayOffline, ingestGateway];
    for (const f of openers) {
      for (const tbl of [t.devices, t.incidents, t.incidentEvents, t.locks, t.stores, t.assignments, t.inventory]) tbl.grantReadWriteData(f);
    }
    t.devices.grantReadWriteData(ingestHeartbeat);
    t.batteryHistory.grantWriteData(ingestHeartbeat);
    t.locks.grantReadWriteData(ingestHeartbeat);
    t.breadcrumbs.grantWriteData(ingestLocation);
    t.gateways.grantReadWriteData(ingestGateway);
    t.gateways.grantReadWriteData(gatewayOffline);
    bus.grantPutEventsTo(gatewayOffline);
    t.devices.grantReadWriteData(batteryEstimate);
    t.batteryHistory.grantReadData(batteryEstimate);
    t.stores.grantReadData(batteryEstimate);
    for (const f of [ingestHeartbeat, steps, commit]) bus.grantPutEventsTo(f);

    for (const f of [steps, purge, commit]) {
      t.incidents.grantReadWriteData(f);
      t.devices.grantReadWriteData(f);
    }
    // Hash-chained audit and custody log: every writer needs the log and its heads.
    const auditWriters = [steps, commit, incidentsApi, cadExport, adminApi, transfersApi, otaApi, mapApi];
    for (const f of auditWriters) {
      t.auditLog.grantReadWriteData(f);
      t.auditHeads.grantReadWriteData(f);
    }
    t.auditLog.grantReadData(auditApi);
    t.auditHeads.grantReadData(auditAnchor);
    // Live feed writers.
    for (const f of [ingestAlert, ingestLocation, ingestHeartbeat, ingestGateway, gatewayOffline, watchdog]) t.storeFeed.grantWriteData(f);
    for (const f of [purge, commit]) {
      t.incidentEvents.grantReadWriteData(f);
      t.breadcrumbs.grantReadWriteData(f);
      data.stagingBucket.grantReadWrite(f);
      data.stagingBucket.grantDelete(f);
      f.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:ListBucketVersions', 's3:DeleteObjectVersion'], resources: [data.stagingBucket.bucketArn, data.stagingBucket.arnForObjects('*')] }));
    }
    t.tombstones.grantWriteData(purge);
    // Vault: write only. No app role may delete evidence.
    data.vaultBucket.grantPut(commit);
    commit.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:PutObjectRetention'], resources: [data.vaultBucket.arnForObjects('*')] }));
    data.evidenceSigningKey.grant(commit, 'kms:Sign', 'kms:GetPublicKey');
    steps.addToRolePolicy(new iam.PolicyStatement({ actions: ['kms:CreateKey', 'kms:TagResource'], resources: ['*'], conditions: { 'ForAllValues:StringEquals': { 'aws:TagKeys': ['kinga:incidentId', 'kinga:storeId'] } } }));
    purge.addToRolePolicy(new iam.PolicyStatement({ actions: ['kms:ScheduleKeyDeletion'], resources: ['*'], conditions: { StringLike: { 'aws:ResourceTag/kinga:incidentId': '*' } } }));

    const iotPublish = new iam.PolicyStatement({ actions: ['iot:Publish'], resources: [`arn:${this.partition}:iot:${this.region}:${this.account}:topic/stores/*/modules/*/command`] });
    for (const f of [ingestLocation, purge, steps]) f.addToRolePolicy(iotPublish);
    ingestLocation.addToRolePolicy(new iam.PolicyStatement({ actions: ['geo:BatchUpdateDevicePosition'], resources: [tracker.attrArn] }));

    t.incidents.grantReadWriteData(incidentsApi);
    t.breadcrumbs.grantReadData(incidentsApi);
    for (const f of [incidentsApi, cadExport]) {
      t.breadcrumbs.grantReadData(f);
      t.stores.grantReadData(f);
    }
    t.incidents.grantReadWriteData(cadExport);
    data.vaultBucket.grantPut(cadExport);
    cadExport.addToRolePolicy(new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: [`arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:kinga/cad/*`] }));

    // Transit: ingest paths read transfers and move modules on arrival.
    for (const f of [ingestAlert, ingestHeartbeat, ingestLocation]) {
      t.transfers.grantReadWriteData(f);
      bus.grantPutEventsTo(f);
    }
    t.devices.grantReadWriteData(ingestHeartbeat);
    for (const tbl of [t.transfers, t.devices]) tbl.grantReadWriteData(transfersApi);
    t.stores.grantReadData(transfersApi);
    t.transfers.grantReadWriteData(transitCheck);
    bus.grantPutEventsTo(transitCheck);

    // OTA: IoT Jobs against per-store thing groups.
    for (const tbl of [t.firmware, t.otaDeployments, t.stores]) tbl.grantReadWriteData(otaApi);
    data.firmwareBucket.grantReadWrite(otaApi);
    const presignRole = new iam.Role(this, 'OtaPresignRole', { assumedBy: new iam.ServicePrincipal('iot.amazonaws.com') });
    data.firmwareBucket.grantRead(presignRole);
    otaApi.addEnvironment('OTA_PRESIGN_ROLE_ARN', presignRole.roleArn);
    otaApi.addToRolePolicy(new iam.PolicyStatement({ actions: ['iam:PassRole'], resources: [presignRole.roleArn] }));
    otaApi.addToRolePolicy(new iam.PolicyStatement({
      actions: ['iot:CreateJob', 'iot:DescribeJob', 'iot:CancelJob'],
      resources: [`arn:${this.partition}:iot:${this.region}:${this.account}:job/kinga-*`, `arn:${this.partition}:iot:${this.region}:${this.account}:thinggroup/kinga-*`],
    }));
    adminApi.addToRolePolicy(new iam.PolicyStatement({ actions: ['iot:CreateThingGroup', 'iot:TagResource'], resources: [`arn:${this.partition}:iot:${this.region}:${this.account}:thinggroup/kinga-*`] }));

    t.userPrefs.grantReadWriteData(meApi);
    for (const tbl of [t.stores, t.incidents]) tbl.grantReadData(meApi);

    // Map, asset finder, feed.
    for (const tbl of [t.stores, t.gateways]) tbl.grantReadWriteData(mapApi);
    for (const tbl of [t.devices, t.inventory, t.assignments, t.sightings, t.storeFeed]) tbl.grantReadData(mapApi);
    t.sightings.grantWriteData(ingestGateway);
    t.stores.grantReadData(auditApi);
    t.incidents.grantReadData(auditApi);
    data.vaultBucket.grantRead(auditApi);
    data.vaultBucket.grantPut(auditAnchor);
    auditAnchor.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:PutObjectRetention'], resources: [data.vaultBucket.arnForObjects('anchors/*')] }));
    data.evidenceSigningKey.grant(auditAnchor, 'kms:Sign');
    for (const f of [incidentsApi, modulesApi, inventoryApi, adminApi, analyticsApi]) t.stores.grantReadData(f);
    for (const tbl of [t.devices, t.assignments, t.inventory]) tbl.grantReadWriteData(modulesApi);
    for (const tbl of [t.inventory, t.inventoryUploads]) {
      tbl.grantReadWriteData(inventoryApi);
      tbl.grantReadWriteData(inventoryImport);
    }
    data.inventoryBucket.grantReadWrite(inventoryApi);
    data.inventoryBucket.grantReadWrite(inventoryImport);
    data.inventoryBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(inventoryImport),
      { prefix: 'uploads/' },
    );
    t.organizations.grantReadWriteData(adminApi);
    t.stores.grantReadWriteData(adminApi);
    for (const tbl of [t.incidents, t.tombstones, t.devices, t.gateways]) tbl.grantReadData(analyticsApi);

    // ---------- Incident state machine ----------
    const stateMachine = this.incidentStateMachine(steps, purge, commit, cadExport);
    stateMachine.grantStartExecution(ingestAlert);
    stateMachine.grantStartExecution(ingestLocation);
    stateMachine.grantStartExecution(watchdog);
    stateMachine.grantStartExecution(gatewayOffline);
    stateMachine.grantTaskResponse(incidentsApi);
    for (const f of [ingestAlert, ingestLocation, watchdog, gatewayOffline]) f.addEnvironment('INCIDENT_STATE_MACHINE_ARN', stateMachine.stateMachineArn);

    // ---------- IoT Core rules ----------
    const deliveryRole = new iam.Role(this, 'FirehoseRole', { assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com') });
    data.deviceLogBucket.grantWrite(deliveryRole);
    const deviceLog = new firehose.CfnDeliveryStream(this, 'DeviceLogStream', {
      deliveryStreamType: 'DirectPut',
      extendedS3DestinationConfiguration: {
        bucketArn: data.deviceLogBucket.bucketArn,
        roleArn: deliveryRole.roleArn,
        prefix: 'raw/!{timestamp:yyyy/MM/dd}/',
        errorOutputPrefix: 'errors/!{firehose:error-output-type}/!{timestamp:yyyy/MM/dd}/',
        bufferingHints: { intervalInSeconds: 60, sizeInMBs: 5 },
        compressionFormat: 'GZIP',
      },
    });
    deviceLog.node.addDependency(deliveryRole);

    const ruleRole = new iam.Role(this, 'IotRuleRole', { assumedBy: new iam.ServicePrincipal('iot.amazonaws.com') });
    ruleDlq.grantSendMessages(ruleRole);
    ruleRole.addToPolicy(new iam.PolicyStatement({ actions: ['firehose:PutRecord', 'firehose:PutRecordBatch'], resources: [deviceLog.attrArn] }));

    const rule = (name: string, sql: string, target: lambda.IFunction, archive: boolean) => {
      const r = new iot.CfnTopicRule(this, name, {
        topicRulePayload: {
          sql,
          awsIotSqlVersion: '2016-03-23',
          ruleDisabled: false,
          actions: [
            { lambda: { functionArn: target.functionArn } },
            ...(archive ? [{ firehose: { deliveryStreamName: deviceLog.ref, roleArn: ruleRole.roleArn, separator: '\n' } }] : []),
          ],
          errorAction: { sqs: { queueUrl: ruleDlq.queueUrl, roleArn: ruleRole.roleArn, useBase64: false } },
        },
      });
      target.addPermission(`${name}Invoke`, { principal: new iam.ServicePrincipal('iot.amazonaws.com'), sourceArn: r.attrArn });
      return r;
    };
    rule('AlertRule', "SELECT *, topic() AS topic FROM 'stores/+/+/+/alert'", ingestAlert, true);
    rule('HeartbeatRule', "SELECT *, topic() AS topic FROM 'stores/+/modules/+/heartbeat'", ingestHeartbeat, true);
    rule('LocationRule', "SELECT *, topic() AS topic FROM 'stores/+/modules/+/location'", ingestLocation, true);
    // Edge video box: person/vehicle detections, only for active incidents. Not archived (appearance vectors).
    rule('EdgeDetectionsRule', "SELECT *, topic() AS topic FROM 'stores/+/edge/+/detections'", ingestDetections, false);
    // Edge video box certificate policy. Things are named kinga-edge-{storeId}-{edgeId} with attributes
    // storeId and edgeId (scripts/provision-edge.ts), so a box can only use its own store's topics.
    const edgeAttr = (k: string) => `\${iot:Connection.Thing.Attributes[${k}]}`;
    const topicArn = (kind: 'topic' | 'topicfilter', rest: string) => `arn:${this.partition}:iot:${this.region}:${this.account}:${kind}/stores/${edgeAttr('storeId')}/edge/${rest}`;
    new iot.CfnPolicy(this, 'EdgeBoxPolicy', {
      policyName: `kinga-edge-box-${props.stage}`,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Action: 'iot:Connect', Resource: `arn:${this.partition}:iot:${this.region}:${this.account}:client/\${iot:Connection.Thing.ThingName}`, Condition: { Bool: { 'iot:Connection.Thing.IsAttached': 'true' } } },
          { Effect: 'Allow', Action: 'iot:Publish', Resource: [topicArn('topic', `${edgeAttr('edgeId')}/detections`), topicArn('topic', `${edgeAttr('edgeId')}/status`)] },
          { Effect: 'Allow', Action: 'iot:Subscribe', Resource: topicArn('topicfilter', '+/command') },
          { Effect: 'Allow', Action: 'iot:Receive', Resource: topicArn('topic', '*/command') },
        ],
      },
    });
    // Edge box online / offline (its MQTT Last Will): dashboard notice, and open incidents re-sent when it returns.
    rule('EdgeStatusRule', "SELECT *, topic() AS topic FROM 'stores/+/edge/+/status'", edgeStatus, true);
    rule('GatewayStatusRule', "SELECT *, topic() AS topic FROM 'stores/+/gateways/+/status' WHERE isUndefined(state) OR state <> 'offline'", ingestGateway, false);
    // MQTT Last Will: gateways register {"state":"offline"} (retained) on their status topic, so a
    // dropped connection alerts immediately instead of after the 5-minute silence check.
    rule('GatewayOfflineRule', "SELECT *, topic() AS topic FROM 'stores/+/gateways/+/status' WHERE state = 'offline'", gatewayOffline, true);

    // Geofence exits from Amazon Location Service (default bus) feed the same ingest Lambda.
    new events.Rule(this, 'GeofenceExit', {
      eventPattern: { source: ['aws.geo'], detailType: ['Location Geofence Event'], detail: { EventType: ['EXIT'] } },
      targets: [new targets.LambdaFunction(ingestAlert, { retryAttempts: 4 })],
    });

    new events.Rule(this, 'WatchdogSchedule', { schedule: events.Schedule.rate(Duration.minutes(1)), targets: [new targets.LambdaFunction(watchdog)] });
    new events.Rule(this, 'AlertEscalation', { schedule: events.Schedule.rate(Duration.minutes(1)), targets: [new targets.LambdaFunction(alertEscalation)] });
    new events.Rule(this, 'TransitCheck', { schedule: events.Schedule.rate(Duration.minutes(15)), targets: [new targets.LambdaFunction(transitCheck)] });
    new events.Rule(this, 'AuditAnchorNightly', { schedule: events.Schedule.cron({ minute: '30', hour: '6' }), targets: [new targets.LambdaFunction(auditAnchor)] });
    new events.Rule(this, 'BatteryNightly', { schedule: events.Schedule.cron({ minute: '15', hour: '7' }), targets: [new targets.LambdaFunction(batteryEstimate)] });

    // ---------- Users and roles ----------
    const userPool = new cognito.UserPool(this, 'Users', {
      selfSignUpEnabled: false,
      // Sign in with a username (e.g. jking) or the account's email address.
      signInAliases: { username: true, email: true },
      signInCaseSensitive: false,
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: { otp: true, sms: false },
      passwordPolicy: { minLength: 12, requireSymbols: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      featurePlan: cognito.FeaturePlan.PLUS,
      // Passkeys (FIDO2/WebAuthn) as a first factor, required for L4 and L5 by the app (spec MFA table).
      signInPolicy: { allowedFirstAuthFactors: { password: true, passkey: true } },
      passkeyRelyingPartyId: this.node.tryGetContext('webDomain') as string | undefined,
      passkeyUserVerification: cognito.PasskeyUserVerification.REQUIRED,
      customAttributes: {
        orgId: new cognito.StringAttribute({ mutable: true, maxLen: 64 }),
        stores: new cognito.StringAttribute({ mutable: true, maxLen: 2048 }),
      },
      removalPolicy: prod ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
    // A passkey with user verification satisfies required MFA on its own (Cognito
    // FactorConfiguration MULTI_FACTOR_WITH_USER_VERIFICATION). TOTP stays as the backup factor.
    new AwsCustomResource(this, 'PasskeyCountsAsMfa', {
      onUpdate: {
        service: 'CognitoIdentityServiceProvider',
        action: 'setUserPoolMfaConfig',
        parameters: {
          UserPoolId: userPool.userPoolId,
          MfaConfiguration: 'ON',
          SoftwareTokenMfaConfiguration: { Enabled: true },
          WebAuthnConfiguration: {
            ...(this.node.tryGetContext('webDomain') ? { RelyingPartyId: this.node.tryGetContext('webDomain') } : {}),
            UserVerification: 'required',
            FactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
          },
        },
        physicalResourceId: PhysicalResourceId.of('passkey-mfa'),
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({ resources: [userPool.userPoolArn] }),
      installLatestAwsSdk: true,
    });
    for (const role of ROLES) new cognito.CfnUserPoolGroup(this, `Group-${role}`, { userPoolId: userPool.userPoolId, groupName: role });
    // Users can read but never write their own tenant or store scope.
    const readAttrs = new cognito.ClientAttributes().withStandardAttributes({ email: true, emailVerified: true }).withCustomAttributes('orgId', 'stores');
    const writeAttrs = new cognito.ClientAttributes().withStandardAttributes({ email: true });
    const client = userPool.addClient('WebClient', {
      // user: choice-based sign-in (passkey or password + TOTP).
      authFlows: { userSrp: true, user: true },
      readAttributes: readAttrs,
      writeAttributes: writeAttrs,
      accessTokenValidity: Duration.minutes(60),
      idTokenValidity: Duration.minutes(60),
      refreshTokenValidity: Duration.days(1),
      preventUserExistenceErrors: true,
    });
    for (const f of [adminApi, analyticsApi, spatialApi, alarmDispatch]) f.addEnvironment('USER_POOL_ID', userPool.userPoolId);
    for (const f of [spatialApi, alarmDispatch]) f.addToRolePolicy(new iam.PolicyStatement({ actions: ['cognito-idp:ListUsersInGroup'], resources: [userPool.userPoolArn] }));
    adminApi.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cognito-idp:AdminGetUser', 'cognito-idp:AdminCreateUser', 'cognito-idp:AdminUpdateUserAttributes', 'cognito-idp:AdminAddUserToGroup', 'cognito-idp:AdminRemoveUserFromGroup', 'cognito-idp:AdminListGroupsForUser'],
      resources: [userPool.userPoolArn],
    }));
    analyticsApi.addToRolePolicy(new iam.PolicyStatement({ actions: ['cognito-idp:ListUsersInGroup'], resources: [userPool.userPoolArn] }));

    // ---------- HTTP API ----------
    // ID tokens carry cognito:groups and the custom attributes the handlers authorize on.
    const authorizer = new HttpJwtAuthorizer('Cognito', `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`, {
      jwtAudience: [client.userPoolClientId],
    });
    const api = new apigw.HttpApi(this, 'Api', {
      defaultAuthorizer: authorizer,
      corsPreflight: { allowOrigins: ['*'], allowHeaders: ['authorization', 'content-type'], allowMethods: [apigw.CorsHttpMethod.ANY] },
    });
    const routes: [lambda.IFunction, string[]][] = [
      [incidentsApi, ['GET /stores/{storeId}/incidents', 'GET /incidents/{incidentId}', 'POST /incidents/{incidentId}/actions', 'POST /incidents/{incidentId}/acknowledge', 'GET /incidents/{incidentId}/cad']],
      [meApi, ['GET /me', 'GET /me/preferences', 'PUT /me/preferences', 'GET /orgs/{orgId}/evidence']],
      [modulesApi, ['POST /stores/{storeId}/modules', 'GET /stores/{storeId}/modules', 'POST /stores/{storeId}/modules/{moduleId}/assign', 'POST /stores/{storeId}/pallets', 'POST /stores/{storeId}/modules/{moduleId}/release']],
      [inventoryApi, ['POST /stores/{storeId}/inventory/uploads', 'GET /stores/{storeId}/inventory/uploads/{uploadId}', 'POST /stores/{storeId}/inventory/uploads/{uploadId}/apply', 'GET /stores/{storeId}/inventory', 'GET /stores/{storeId}/inventory/barcode/{upc}']],
      [adminApi, ['POST /orgs', 'GET /orgs/{orgId}/stores', 'POST /orgs/{orgId}/stores', 'GET /stores/{storeId}', 'PATCH /stores/{storeId}', 'POST /orgs/{orgId}/users', 'GET /orgs/{orgId}/users/{username}', 'PUT /orgs/{orgId}/users/{username}/access']],
      [cadExport, []],
      [transfersApi, ['POST /orgs/{orgId}/transfers', 'GET /orgs/{orgId}/transfers', 'GET /transfers/{transferId}', 'POST /transfers/{transferId}/receive', 'POST /transfers/{transferId}/cancel']],
      [otaApi, ['POST /orgs/{orgId}/firmware', 'POST /orgs/{orgId}/firmware/{firmwareId}/ready', 'GET /orgs/{orgId}/firmware', 'POST /orgs/{orgId}/ota/deployments', 'GET /orgs/{orgId}/ota/deployments', 'GET /ota/deployments/{deploymentId}', 'POST /ota/deployments/{deploymentId}/cancel']],
      [mapApi, ['PUT /stores/{storeId}/floor-plan', 'PUT /stores/{storeId}/gateways/{gatewayId}', 'GET /stores/{storeId}/map', 'GET /stores/{storeId}/locate', 'GET /stores/{storeId}/feed']],
      [camerasApi, ['GET /stores/{storeId}/cameras', 'PUT /stores/{storeId}/cameras/{cameraId}']],
      [spatialApi, ['GET /stores/{storeId}/camera-map', 'PUT /stores/{storeId}/camera-map', 'PUT /stores/{storeId}/cameras/{cameraId}/placement', 'POST /stores/{storeId}/camera-map/auto-setup', 'POST /stores/{storeId}/camera-map/resolve', 'GET /stores/{storeId}/shifts', 'PUT /stores/{storeId}/shifts', 'GET /stores/{storeId}/on-duty']],
      [pushApi, ['GET /push/config', 'GET /me/devices', 'POST /me/devices', 'DELETE /me/devices/{id}', 'POST /me/devices/{id}/test']],
      [trackingApi, ['GET /incidents/{incidentId}/track', 'POST /incidents/{incidentId}/viewers', 'PUT /incidents/{incidentId}/viewers/{viewerId}', 'DELETE /incidents/{incidentId}/viewers/{viewerId}', 'GET /incidents/{incidentId}/viewers']],
      [auditApi, ['GET /orgs/{orgId}/audit', 'GET /incidents/{incidentId}/custody']],
      [analyticsApi, ['GET /orgs/{orgId}/analytics/overview', 'GET /orgs/{orgId}/analytics/handoffs', 'GET /orgs/{orgId}/analytics/recovered', 'GET /orgs/{orgId}/analytics/mesh', 'GET /orgs/{orgId}/analytics/users']],
    ];
    api.addRoutes({ path: '/legal/disclaimer', methods: [apigw.HttpMethod.GET], integration: new HttpLambdaIntegration('DisclaimerIntegration', mapApi), authorizer: new apigw.HttpNoneAuthorizer() });
    for (const [handler, keys] of routes) {
      if (!keys.length) continue;
      const integration = new HttpLambdaIntegration(`${handler.node.id}Integration`, handler);
      for (const key of keys) {
        const [method, routePath] = key.split(' ') as [string, string];
        api.addRoutes({ path: routePath, methods: [method as apigw.HttpMethod], integration });
      }
    }

    // ---------- Realtime push (WebSocket) ----------
    const wsAuth = fn('ws-authorizer', { env: { USER_POOL_ID: userPool.userPoolId, USER_POOL_CLIENT_ID: client.userPoolClientId } });
    const wsConnect = fn('ws-connect');
    const wsBroadcast = fn('ws-broadcast', { timeout: Duration.seconds(30) });
    data.connections.grantReadWriteData(wsConnect);
    data.connections.grantReadWriteData(wsBroadcast);
    data.stores.grantReadData(wsBroadcast);
    const wsApi = new apigw.WebSocketApi(this, 'RealtimeApi', {
      connectRouteOptions: {
        integration: new WebSocketLambdaIntegration('WsConnect', wsConnect),
        authorizer: new WebSocketLambdaAuthorizer('WsAuthorizer', wsAuth, { identitySource: ['route.request.querystring.token'] }),
      },
      disconnectRouteOptions: { integration: new WebSocketLambdaIntegration('WsDisconnect', wsConnect) },
      defaultRouteOptions: { integration: new WebSocketLambdaIntegration('WsDefault', wsConnect), returnResponse: true },
    });
    const wsStage = new apigw.WebSocketStage(this, 'RealtimeStage', { webSocketApi: wsApi, stageName: 'live', autoDeploy: true });
    wsStage.grantManagementApiAccess(wsBroadcast);
    wsBroadcast.addEnvironment('WS_ENDPOINT', wsStage.callbackUrl);
    new events.Rule(this, 'RealtimeFanout', {
      eventBus: bus,
      eventPattern: { source: ['kinga.incidents', 'kinga.modules', 'kinga.transfers', 'kinga.gateways'] },
      targets: [new targets.LambdaFunction(wsBroadcast, { retryAttempts: 2 })],
    });
    bus.grantPutEventsTo(purge);
    for (const f of [alarmDispatch, ingestDetections, alertEscalation, edgeStatus]) bus.grantPutEventsTo(f);
    // Every new incident: link cameras, start AI lock-on and backtracking, alert the on-duty roster.
    new events.Rule(this, 'AlarmDispatch', {
      eventBus: bus,
      eventPattern: { source: ['kinga.incidents'], detailType: ['Incident Opened'] },
      targets: [new targets.LambdaFunction(alarmDispatch, { retryAttempts: 4 })],
    });
    // Phone push: the same alarm events the dashboards get, as banners on registered phones.
    new events.Rule(this, 'PushDelivery', {
      eventBus: bus,
      eventPattern: { source: ['kinga.incidents'], detailType: ['Alarm Alert', 'Geofence Approach', 'Geofence Breach', 'Keep Distance Notice', 'Backtrack Complete'] },
      targets: [new targets.LambdaFunction(pushDelivery, { retryAttempts: 2, maxEventAge: Duration.minutes(5) })],
    });
    new CfnOutput(this, 'RealtimeUrl', { value: wsStage.url });

    // ---------- Alarm-to-camera (Python) and signal-loss review ----------
    const cameraMap = new dynamodb.Table(this, 'CameraMap', {
      partitionKey: { name: 'store_zone', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: data.dataKey,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: prod ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
    const seenEvents = new dynamodb.Table(this, 'SeenModuleEvents', {
      partitionKey: { name: 'event_id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: data.dataKey,
      timeToLiveAttribute: 'ttl',
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const alertTopic = new sns.Topic(this, 'IncidentAlerts', { displayName: 'Kinga incident alerts', masterKey: data.dataKey, enforceSSL: true });
    const geofenceTrigger = new lambda.Function(this, 'GeofenceTrigger', {
      functionName: `kinga-geofence-trigger-${props.stage}`,
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.ARM_64,
      handler: 'handler.handler',
      code: lambda.Code.fromAsset(path.join(here, '..', 'lambda', 'geofence_trigger'), { exclude: ['test_*', '__pycache__', 'requirements.txt'] }),
      timeout: Duration.seconds(60),
      memorySize: 1024,
      tracing: lambda.Tracing.ACTIVE,
      environment: {
        CAMERA_MAP_TABLE: cameraMap.tableName,
        SEEN_EVENTS_TABLE: seenEvents.tableName,
        INCIDENT_BUCKET: data.stagingBucket.bucketName,
        ALERT_TOPIC_ARN: alertTopic.topicArn,
        EVENT_BUS_NAME: bus.eventBusName,
        STITCH_CALLBACK_URL: `${api.apiEndpoint}/vms-callbacks`,
        VMS_HOST_TEMPLATE: (this.node.tryGetContext('vmsHostTemplate') as string | undefined) ?? 'vms.{store}.internal',
        VMS_CA_BUNDLE: '/opt/kinga/vms-ca.pem',
        CLIENT_CERT: '/opt/kinga/client.pem',
        CLIENT_KEY: '/opt/kinga/client.key',
      },
      logGroup: new logs.LogGroup(this, 'GeofenceTriggerLogs', { retention: logs.RetentionDays.THREE_MONTHS, removalPolicy: RemovalPolicy.DESTROY }),
    });
    cameraMap.grantReadData(geofenceTrigger);
    seenEvents.grantReadWriteData(geofenceTrigger);
    data.stagingBucket.grantPut(geofenceTrigger);
    alertTopic.grantPublish(geofenceTrigger);
    bus.grantPutEventsTo(geofenceTrigger);
    geofenceTrigger.addToRolePolicy(new iam.PolicyStatement({
      actions: ['kinesisvideo:GetDataEndpoint', 'kinesisvideo:GetClip', 'kinesisvideo:GetHLSStreamingSessionURL'],
      resources: [`arn:${this.partition}:kinesisvideo:${this.region}:${this.account}:stream/kinga-*/*`],
    }));
    geofenceTrigger.addToRolePolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [`arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:kinga/*`],
    }));
    // Modules publish {headers, body} envelopes (HMAC-signed body) on kinga/{store}/{module}/events.
    rule('ModuleEventRule', "SELECT * FROM 'kinga/+/+/events'", geofenceTrigger, true);
    new events.Rule(this, 'SignalLossReview', {
      eventBus: bus,
      eventPattern: { source: ['kinga.signal-loss'], detailType: ['Recorded Footage Review Requested'] },
      targets: [new targets.LambdaFunction(geofenceTrigger, { retryAttempts: 2 })],
    });
    const findings = fn('signal-loss-findings');
    t.incidents.grantReadWriteData(findings);
    t.storeFeed.grantWriteData(findings);
    new events.Rule(this, 'SignalLossFindings', {
      eventBus: bus,
      eventPattern: { source: ['kinga.video-review'], detailType: ['Recorded Footage Review Finished'] },
      targets: [new targets.LambdaFunction(findings, { retryAttempts: 4 })],
    });
    // Signed VMS callbacks (stitch ready, review findings). No JWT: the HMAC signature authenticates.
    api.addRoutes({ path: '/vms-callbacks', methods: [apigw.HttpMethod.POST], integration: new HttpLambdaIntegration('VmsCallbackIntegration', geofenceTrigger), authorizer: new apigw.HttpNoneAuthorizer() });
    // The gateway status path now runs the signal-loss response.
    t.cameras.grantReadData(ingestGateway);
    t.sightings.grantReadData(ingestGateway);
    bus.grantPutEventsTo(ingestGateway);

    // ---------- TLS 1.3-only edge ----------
    new Tls13Edge(this, 'Tls13', { apiEndpoint: api.apiEndpoint, realtimeUrl: wsStage.url });
    new CfnOutput(this, 'AlertTopicArn', { value: alertTopic.topicArn });

    // ---------- Alarms ----------
    const alarm = (name: string, metric: cloudwatch.IMetric, threshold = 1) =>
      new cloudwatch.Alarm(this, name, { metric, threshold, evaluationPeriods: 1, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING }).addAlarmAction(new cwActions.SnsAction(onCall));
    alarm('IotRuleDlqDepth', ruleDlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(1) }));
    alarm('IngestAlertErrors', ingestAlert.metricErrors({ period: Duration.minutes(1) }));
    alarm('GeofenceTriggerErrors', geofenceTrigger.metricErrors({ period: Duration.minutes(1) }));
    alarm('GatewayOfflineErrors', gatewayOffline.metricErrors({ period: Duration.minutes(1) }));
    alarm('PurgeFailures', purge.metricErrors({ period: Duration.minutes(5) }));
    alarm('CommitFailures', commit.metricErrors({ period: Duration.minutes(5) }));
    alarm('CadExportFailures', cadExport.metricErrors({ period: Duration.minutes(5) }));
    const cadPushFailed = new logs.MetricFilter(this, 'CadPushFailedFilter', {
      logGroup: cadExport.logGroup,
      metricNamespace: 'Kinga',
      metricName: 'CadHandoffFailed',
      filterPattern: logs.FilterPattern.literal('"CAD_HANDOFF_FAILED"'),
      metricValue: '1',
    });
    alarm('CadHandoffFailed', cadPushFailed.metric({ period: Duration.minutes(5), statistic: 'Sum' }));
    alarm('IncidentWorkflowFailures', stateMachine.metricFailed({ period: Duration.minutes(5) }));

    new CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new CfnOutput(this, 'UserPoolClientId', { value: client.userPoolClientId });
    new CfnOutput(this, 'IotDataEndpointAddress', { value: iotEndpoint });
    new CfnOutput(this, 'EventBusName', { value: bus.eventBusName });
    new CfnOutput(this, 'OnCallTopicArn', { value: onCall.topicArn });
  }

  /**
   *  Provision ─▶ PrepareWait ─▶ AwaitDecision ──timeout──▶ Purge(timeout)
   *                   ▲              │
   *                   │   confirm_subject ─▶ ApplyConfirm ─┘
   *                   │   false_alarm / no_theft ─▶ Purge
   *                   │   stolen ─▶ Commit ─▶ AwaitRecovery ──timeout──▶ AutoClose ─▶ Seal
   *                                                 └ recovered / close ─▶ ApplyEnd ─▶ Seal
   */
  private incidentStateMachine(steps: lambda.IFunction, purge: lambda.IFunction, commit: lambda.IFunction, cad: lambda.IFunction): sfn.StateMachine {
    const invoke = (id: string, fnc: lambda.IFunction, payload: Record<string, unknown>, resultPath: string | typeof sfn.JsonPath.DISCARD = sfn.JsonPath.DISCARD) =>
      new tasks.LambdaInvoke(this, id, {
        lambdaFunction: fnc,
        payload: sfn.TaskInput.fromObject(payload),
        payloadResponseOnly: true,
        resultPath,
        retryOnServiceExceptions: true,
      }).addRetry({ errors: ['States.TaskFailed'], interval: Duration.seconds(5), backoffRate: 2, maxAttempts: 4 });

    const incidentId = sfn.JsonPath.stringAt('$.incidentId');
    const done = new sfn.Succeed(this, 'Done');

    const purgeDecided = invoke('Purge', purge, { incidentId, outcome: sfn.JsonPath.stringAt('$.decision.action'), actor: sfn.JsonPath.stringAt('$.decision.actor') }).next(done);
    const purgeTimeout = invoke('PurgeTimeout', purge, { incidentId, outcome: 'timeout', actor: 'system' }).next(new sfn.Succeed(this, 'DoneTimeout'));

    const seal = invoke('Seal', commit, { op: 'seal', incidentId }).next(new sfn.Succeed(this, 'DoneSealed'));
    const applyEnd = invoke('ApplyEnd', steps, { op: 'apply', incidentId, decision: sfn.JsonPath.objectAt('$.recovery') }).next(seal);
    const autoClose = invoke('AutoClose', steps, { op: 'apply', incidentId, decision: { action: 'close', actor: 'system', note: 'recovery window expired' } }).next(seal);

    const awaitRecovery = new tasks.LambdaInvoke(this, 'AwaitRecovery', {
      lambdaFunction: steps,
      integrationPattern: sfn.IntegrationPattern.WAIT_FOR_TASK_TOKEN,
      payload: sfn.TaskInput.fromObject({ op: 'awaitDecision', incidentId, taskToken: sfn.JsonPath.taskToken, stage: 'recovery' }),
      taskTimeout: sfn.Timeout.duration(Duration.seconds(RECOVERY_WINDOW_SECONDS)),
      resultPath: '$.recovery',
    });
    awaitRecovery.addCatch(autoClose, { errors: ['States.Timeout'], resultPath: '$.error' });
    const recoveryChoice = new sfn.Choice(this, 'RecoveryDecision')
      .when(sfn.Condition.or(sfn.Condition.stringEquals('$.recovery.action', 'recovered'), sfn.Condition.stringEquals('$.recovery.action', 'close')), applyEnd)
      .otherwise(awaitRecovery);
    // CAD handoff never blocks the case: a failed push is logged, alarmed and retried by hand.
    const cadHandoff = new tasks.LambdaInvoke(this, 'CadHandoff', {
      lambdaFunction: cad,
      payload: sfn.TaskInput.fromObject({ incidentId }),
      payloadResponseOnly: true,
      resultPath: '$.cad',
      retryOnServiceExceptions: true,
    });
    cadHandoff.addCatch(awaitRecovery, { errors: ['States.ALL'], resultPath: '$.cadError' });
    cadHandoff.next(awaitRecovery);
    const commitStolen = invoke('CommitEvidence', commit, { op: 'commit', incidentId, decision: sfn.JsonPath.objectAt('$.decision') }).next(cadHandoff);
    awaitRecovery.next(recoveryChoice);

    const prepareWait = invoke('PrepareWait', steps, { op: 'prepareWait', incidentId }, '$.wait');
    const awaitDecision = new tasks.LambdaInvoke(this, 'AwaitDecision', {
      lambdaFunction: steps,
      integrationPattern: sfn.IntegrationPattern.WAIT_FOR_TASK_TOKEN,
      payload: sfn.TaskInput.fromObject({ op: 'awaitDecision', incidentId, taskToken: sfn.JsonPath.taskToken, stage: 'decision' }),
      taskTimeout: sfn.Timeout.at('$.wait.waitSeconds'),
      resultPath: '$.decision',
    });
    awaitDecision.addCatch(purgeTimeout, { errors: ['States.Timeout'], resultPath: '$.error' });
    const applyConfirm = invoke('ApplyConfirm', steps, { op: 'apply', incidentId, decision: sfn.JsonPath.objectAt('$.decision') }).next(prepareWait);

    const decisionChoice = new sfn.Choice(this, 'Decision')
      .when(sfn.Condition.stringEquals('$.decision.action', 'confirm_subject'), applyConfirm)
      .when(sfn.Condition.or(sfn.Condition.stringEquals('$.decision.action', 'false_alarm'), sfn.Condition.stringEquals('$.decision.action', 'no_theft')), purgeDecided)
      .when(sfn.Condition.stringEquals('$.decision.action', 'stolen'), commitStolen)
      .otherwise(prepareWait);

    const definition = invoke('Provision', steps, { op: 'provision', incidentId }, '$.wait')
      .next(prepareWait)
      .next(awaitDecision)
      .next(decisionChoice);

    return new sfn.StateMachine(this, 'IncidentWorkflow', {
      stateMachineType: sfn.StateMachineType.STANDARD,
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      tracingEnabled: true,
      logs: {
        destination: new logs.LogGroup(this, 'IncidentWorkflowLogs', { retention: logs.RetentionDays.THREE_MONTHS, removalPolicy: RemovalPolicy.DESTROY }),
        level: sfn.LogLevel.ERROR,
      },
    });
  }
}
