import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SFNClient } from '@aws-sdk/client-sfn';
import { S3Client } from '@aws-sdk/client-s3';
import { KMSClient } from '@aws-sdk/client-kms';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { IoTDataPlaneClient } from '@aws-sdk/client-iot-data-plane';
import { LocationClient } from '@aws-sdk/client-location';

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
export const sfn = new SFNClient({});
export const s3 = new S3Client({});
export const kms = new KMSClient({});
export const events = new EventBridgeClient({});
export const location = new LocationClient({});

let iotData: IoTDataPlaneClient | undefined;
/** IoT data plane needs the account-specific endpoint (IOT_DATA_ENDPOINT, e.g. xxxx-ats.iot.region.amazonaws.com). */
export function iot(): IoTDataPlaneClient {
  iotData ??= new IoTDataPlaneClient({ endpoint: `https://${process.env.IOT_DATA_ENDPOINT}` });
  return iotData;
}
