/** MQTT topic layout from the architecture doc. */

export type TopicKind = 'module_alert' | 'module_heartbeat' | 'module_location' | 'perimeter_alert' | 'gateway_status' | 'edge_detections' | 'edge_status';

export interface ParsedTopic {
  kind: TopicKind;
  storeId: string;
  /** moduleId for module topics, gatewayId for perimeter and gateway topics. */
  sourceId: string;
}

const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;

export function parseTopic(topic: string): ParsedTopic | undefined {
  const parts = topic.split('/');
  if (parts.length !== 5 || parts[0] !== 'stores') return undefined;
  const [, storeId, group, sourceId, leaf] = parts as [string, string, string, string, string];
  if (!SEGMENT.test(storeId) || !SEGMENT.test(sourceId)) return undefined;
  if (group === 'modules') {
    if (leaf === 'alert') return { kind: 'module_alert', storeId, sourceId };
    if (leaf === 'heartbeat') return { kind: 'module_heartbeat', storeId, sourceId };
    if (leaf === 'location') return { kind: 'module_location', storeId, sourceId };
  }
  if (group === 'perimeter' && leaf === 'alert') return { kind: 'perimeter_alert', storeId, sourceId };
  if (group === 'gateways' && leaf === 'status') return { kind: 'gateway_status', storeId, sourceId };
  if (group === 'edge' && leaf === 'detections') return { kind: 'edge_detections', storeId, sourceId };
  if (group === 'edge' && leaf === 'status') return { kind: 'edge_status', storeId, sourceId };
  return undefined;
}

export const moduleCommandTopic = (storeId: string, moduleId: string) =>
  `stores/${storeId}/modules/${moduleId}/command`;

/** Commands to the store's edge video box(es); edgeId "all" for every box in the store. */
export const edgeCommandTopic = (storeId: string, edgeId = 'all') => `stores/${storeId}/edge/${edgeId}/command`;
