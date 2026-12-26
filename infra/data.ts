import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';

export interface DataProps {
  prod: boolean;
}

/** Tables, buckets and keys. Table names are generated; Lambdas receive them as environment variables. */
export class Data extends Construct {
  readonly organizations: dynamodb.Table;
  readonly stores: dynamodb.Table;
  readonly devices: dynamodb.Table;
  readonly gateways: dynamodb.Table;
  readonly inventory: dynamodb.Table;
  readonly assignments: dynamodb.Table;
  readonly inventoryUploads: dynamodb.Table;
  readonly incidents: dynamodb.Table;
  readonly incidentEvents: dynamodb.Table;
  readonly breadcrumbs: dynamodb.Table;
  readonly locks: dynamodb.Table;
  readonly auditLog: dynamodb.Table;
  readonly storeFeed: dynamodb.Table;
  readonly userPrefs: dynamodb.Table;
  readonly connections: dynamodb.Table;
  readonly cameras: dynamodb.Table;
  readonly tracks: dynamodb.Table;
  readonly viewers: dynamodb.Table;
  readonly pushDevices: dynamodb.Table;
  readonly sightings: dynamodb.Table;
  readonly auditHeads: dynamodb.Table;
  readonly transfers: dynamodb.Table;
  readonly firmware: dynamodb.Table;
  readonly otaDeployments: dynamodb.Table;
  readonly tombstones: dynamodb.Table;
  readonly batteryHistory: dynamodb.Table;

  readonly stagingBucket: s3.Bucket;
  readonly vaultBucket: s3.Bucket;
  readonly inventoryBucket: s3.Bucket;
  readonly deviceLogBucket: s3.Bucket;
  readonly firmwareBucket: s3.Bucket;
  readonly evidenceSigningKey: kms.Key;
  /** Customer-managed AES-256 key for every table and bucket, rotated yearly. */
  readonly dataKey: kms.Key;

  constructor(scope: Construct, id: string, props: DataProps) {
    super(scope, id);
    const removalPolicy = props.prod ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    // AES-256 at rest under a customer-managed KMS key (FIPS 140-3 validated HSMs), rotated yearly.
    this.dataKey = new kms.Key(this, 'DataKey', {
      description: 'Kinga data at rest: DynamoDB tables and S3 buckets (AES-256)',
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const S = dynamodb.AttributeType.STRING;
    const N = dynamodb.AttributeType.NUMBER;
    const table = (name: string, pk: string, sk?: [string, dynamodb.AttributeType], ttl = false) =>
      new dynamodb.Table(this, name, {
        partitionKey: { name: pk, type: S },
        sortKey: sk ? { name: sk[0], type: sk[1] } : undefined,
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
        encryptionKey: this.dataKey,
        timeToLiveAttribute: ttl ? 'expiresAt' : undefined,
        removalPolicy,
      });

    this.organizations = table('Organizations', 'orgId');
    this.stores = table('Stores', 'storeId');
    this.stores.addGlobalSecondaryIndex({ indexName: 'OrgIndex', partitionKey: { name: 'orgId', type: S }, sortKey: { name: 'storeId', type: S } });

    this.devices = table('Devices', 'moduleId');
    this.devices.addGlobalSecondaryIndex({ indexName: 'StoreIndex', partitionKey: { name: 'storeId', type: S }, sortKey: { name: 'moduleId', type: S } });
    // Sparse: only armed modules carry armedShard. Used by the heartbeat watchdog.
    this.devices.addGlobalSecondaryIndex({ indexName: 'ArmedIndex', partitionKey: { name: 'armedShard', type: S }, sortKey: { name: 'lastHeartbeatAt', type: N } });

    this.gateways = table('Gateways', 'gatewayId');
    this.gateways.addGlobalSecondaryIndex({ indexName: 'StoreIndex', partitionKey: { name: 'storeId', type: S }, sortKey: { name: 'gatewayId', type: S } });

    this.inventory = table('Inventory', 'storeId', ['sku', S]);
    this.inventory.addGlobalSecondaryIndex({ indexName: 'UpcIndex', partitionKey: { name: 'storeUpc', type: S } });
    this.assignments = table('Assignments', 'assignmentId');
    this.assignments.addGlobalSecondaryIndex({ indexName: 'SkuIndex', partitionKey: { name: 'storeSku', type: S }, sortKey: { name: 'startedAt', type: N } });
    this.assignments.addGlobalSecondaryIndex({ indexName: 'ModuleIndex', partitionKey: { name: 'moduleId', type: S }, sortKey: { name: 'startedAt', type: N } });
    this.inventoryUploads = table('InventoryUploads', 'storeId', ['uploadId', S]);

    this.incidents = table('Incidents', 'incidentId', undefined, true);
    this.incidents.addGlobalSecondaryIndex({ indexName: 'StoreIndex', partitionKey: { name: 'storeId', type: S }, sortKey: { name: 'openedAt', type: N } });
    this.incidentEvents = table('IncidentEvents', 'incidentId', ['sk', S], true);
    this.breadcrumbs = table('Breadcrumbs', 'incidentId', ['sk', S], true);
    this.locks = table('Locks', 'pk', undefined, true);
    // Hash-chained audit and custody log. Streams: incident#{id}, org#{orgId}.
    this.auditLog = table('AuditLog', 'stream', ['seq', N]);
    this.auditHeads = table('AuditHeads', 'stream');
    this.storeFeed = table('StoreFeed', 'storeId', ['sk', S], true);
    this.userPrefs = table('UserPreferences', 'sub');
    this.connections = table('WsConnections', 'connectionId', undefined, true);
    this.cameras = table('Cameras', 'storeId', ['cameraId', S]);
    // One AI subject track per incident; expires with the incident unless it is committed as Stolen.
    this.tracks = table('Tracks', 'incidentId', undefined, true);
    // Sparse: only alarms with a pending escalation tier carry escalationShard.
    this.tracks.addGlobalSecondaryIndex({ indexName: 'EscalationIndex', partitionKey: { name: 'escalationShard', type: S }, sortKey: { name: 'nextEscalationAt', type: N } });
    // Each person watching an incident, with their own layout and playback. TTL 2 minutes after the last heartbeat.
    this.viewers = table('ViewerSessions', 'incidentId', ['viewerId', S], true);
    // Phones and browsers registered for alarm push (web push subscriptions, SNS endpoints for native apps).
    this.pushDevices = table('PushDevices', 'sub', ['deviceId', S]);
    this.connections.addGlobalSecondaryIndex({ indexName: 'OrgIndex', partitionKey: { name: 'orgId', type: S } });
    this.sightings = table('ModuleSightings', 'moduleId', ['gatewayId', S], true);
    this.transfers = table('Transfers', 'transferId');
    this.transfers.addGlobalSecondaryIndex({ indexName: 'OrgIndex', partitionKey: { name: 'orgId', type: S }, sortKey: { name: 'createdAt', type: N } });
    // Sparse: only open transfers carry openShard. Used by the overdue check.
    this.transfers.addGlobalSecondaryIndex({ indexName: 'OpenIndex', partitionKey: { name: 'openShard', type: S }, sortKey: { name: 'expectedArrivalAt', type: N } });
    this.firmware = table('Firmware', 'firmwareId');
    this.firmware.addGlobalSecondaryIndex({ indexName: 'OrgIndex', partitionKey: { name: 'orgId', type: S }, sortKey: { name: 'createdAt', type: N } });
    this.otaDeployments = table('OtaDeployments', 'deploymentId');
    this.otaDeployments.addGlobalSecondaryIndex({ indexName: 'OrgIndex', partitionKey: { name: 'orgId', type: S }, sortKey: { name: 'createdAt', type: N } });
    this.tombstones = table('Tombstones', 'incidentId', undefined, true);
    this.tombstones.addGlobalSecondaryIndex({ indexName: 'StoreIndex', partitionKey: { name: 'storeId', type: S }, sortKey: { name: 'purgedAt', type: N } });
    this.batteryHistory = table('BatteryHistory', 'moduleId', ['ts', N], true);

    const bucketBase: s3.BucketProps = {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: this.dataKey,
      bucketKeyEnabled: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy,
      autoDeleteObjects: !props.prod,
    };

    // Temporary, uncommitted incident data. Step Functions purges sooner; this is the 72 h backstop.
    this.stagingBucket = new s3.Bucket(this, 'IncidentStaging', {
      ...bucketBase,
      versioned: true,
      lifecycleRules: [
        { prefix: 'incidents/', expiration: Duration.days(3), noncurrentVersionExpiration: Duration.days(1), abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
    });

    // Committed evidence. Object Lock: compliance mode in prod, governance in dev so test stacks can be removed.
    // Production target: a separate AWS account with cross-account write-only access (see docs).
    this.vaultBucket = new s3.Bucket(this, 'EvidenceVault', {
      ...bucketBase,
      removalPolicy: RemovalPolicy.RETAIN,
      autoDeleteObjects: false,
      versioned: true,
      objectLockEnabled: true,
      objectLockDefaultRetention: props.prod ? s3.ObjectLockRetention.compliance(Duration.days(7 * 365)) : s3.ObjectLockRetention.governance(Duration.days(1)),
    });

    this.inventoryBucket = new s3.Bucket(this, 'InventoryFiles', {
      ...bucketBase,
      cors: [{ allowedMethods: [s3.HttpMethods.PUT], allowedOrigins: ['*'], allowedHeaders: ['content-type'], maxAge: 3000 }],
      lifecycleRules: [{ expiration: Duration.days(30) }],
    });

    // Immutable raw device log written by Firehose from the IoT rule.
    this.deviceLogBucket = new s3.Bucket(this, 'DeviceLog', {
      ...bucketBase,
      lifecycleRules: [{ transitions: [{ storageClass: s3.StorageClass.GLACIER_INSTANT_RETRIEVAL, transitionAfter: Duration.days(30) }], expiration: Duration.days(400) }],
    });

    // Firmware images for OTA. Versioned so a deployed image can never be silently replaced.
    this.firmwareBucket = new s3.Bucket(this, 'FirmwareImages', {
      ...bucketBase,
      versioned: true,
      cors: [{ allowedMethods: [s3.HttpMethods.PUT], allowedOrigins: ['*'], allowedHeaders: ['content-type'], maxAge: 3000 }],
    });

    this.evidenceSigningKey = new kms.Key(this, 'EvidenceSigningKey', {
      description: 'Signs Kinga evidence manifests (ECDSA P-256)',
      keySpec: kms.KeySpec.ECC_NIST_P256,
      keyUsage: kms.KeyUsage.SIGN_VERIFY,
      removalPolicy: RemovalPolicy.RETAIN,
    });
  }

  tableEnv(): Record<string, string> {
    return {
      ORGANIZATIONS_TABLE: this.organizations.tableName,
      STORES_TABLE: this.stores.tableName,
      DEVICES_TABLE: this.devices.tableName,
      GATEWAYS_TABLE: this.gateways.tableName,
      INVENTORY_TABLE: this.inventory.tableName,
      ASSIGNMENTS_TABLE: this.assignments.tableName,
      INVENTORY_UPLOADS_TABLE: this.inventoryUploads.tableName,
      INCIDENTS_TABLE: this.incidents.tableName,
      INCIDENT_EVENTS_TABLE: this.incidentEvents.tableName,
      BREADCRUMBS_TABLE: this.breadcrumbs.tableName,
      LOCKS_TABLE: this.locks.tableName,
      AUDIT_LOG_TABLE: this.auditLog.tableName,
      AUDIT_HEADS_TABLE: this.auditHeads.tableName,
      TRANSFERS_TABLE: this.transfers.tableName,
      FIRMWARE_TABLE: this.firmware.tableName,
      OTA_DEPLOYMENTS_TABLE: this.otaDeployments.tableName,
      STORE_FEED_TABLE: this.storeFeed.tableName,
      USER_PREFS_TABLE: this.userPrefs.tableName,
      CONNECTIONS_TABLE: this.connections.tableName,
      CAMERAS_TABLE: this.cameras.tableName,
      TRACKS_TABLE: this.tracks.tableName,
      VIEWER_SESSIONS_TABLE: this.viewers.tableName,
      PUSH_DEVICES_TABLE: this.pushDevices.tableName,
      SIGHTINGS_TABLE: this.sightings.tableName,
      TOMBSTONES_TABLE: this.tombstones.tableName,
      BATTERY_HISTORY_TABLE: this.batteryHistory.tableName,
    };
  }
}
