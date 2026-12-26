// Registers one edge video box with AWS IoT and writes its certificate and config skeleton.
//   npm run provision-edge -- --stage dev --store st-101 --edge edge-1 --out ./edge-st-101
// Then copy the folder to the box as /etc/kinga/, fill in the camera RTSP URLs and calibration,
// and start it (see edge/README.md). The private key is written once and never leaves that folder.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AttachPolicyCommand, AttachThingPrincipalCommand, CreateKeysAndCertificateCommand, CreateThingCommand, DescribeEndpointCommand, IoTClient } from '@aws-sdk/client-iot';

const { values: v } = parseArgs({ options: { stage: { type: 'string', default: 'dev' }, store: { type: 'string' }, edge: { type: 'string', default: 'edge-1' }, out: { type: 'string' } } });
if (!v.store || !/^[A-Za-z0-9_-]{1,64}$/.test(v.store) || !/^[A-Za-z0-9_-]{1,64}$/.test(v.edge!)) {
  console.error('Usage: npm run provision-edge -- --store <storeId> [--edge edge-1] [--stage dev] [--out ./folder]');
  process.exit(1);
}
const iot = new IoTClient({});
const thingName = `kinga-edge-${v.store}-${v.edge}`;
const out = v.out ?? `./${thingName}`;

await iot.send(new CreateThingCommand({ thingName, attributePayload: { attributes: { storeId: v.store, edgeId: v.edge! } } }));
const cert = await iot.send(new CreateKeysAndCertificateCommand({ setAsActive: true }));
await iot.send(new AttachPolicyCommand({ policyName: `kinga-edge-box-${v.stage}`, target: cert.certificateArn! }));
await iot.send(new AttachThingPrincipalCommand({ thingName, principal: cert.certificateArn! }));
const endpoint = (await iot.send(new DescribeEndpointCommand({ endpointType: 'iot:Data-ATS' }))).endpointAddress!;

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'edge.crt'), cert.certificatePem!);
writeFileSync(join(out, 'edge.key'), cert.keyPair!.PrivateKey!, { mode: 0o600 });
writeFileSync(join(out, 'edge.json'), JSON.stringify({
  storeId: v.store, edgeId: v.edge,
  iot: { endpoint, thingName, certFile: '/etc/kinga/edge.crt', keyFile: '/etc/kinga/edge.key', caFile: '/etc/kinga/AmazonRootCA1.pem' },
  cameras: [{ cameraId: 'CAM-01', url: 'rtsp://user:password@nvr.local:554/ch1', calibration: [] }],
  bufferDays: 7, bufferMaxGb: 500,
  models: { detector: '/opt/kinga/models/detector.onnx', reid: '/opt/kinga/models/reid.onnx' },
  plateReads: false,
}, null, 2));
console.log(`Thing ${thingName} registered. Files in ${out}. Add AmazonRootCA1.pem from https://www.amazontrust.com/repository/AmazonRootCA1.pem`);
