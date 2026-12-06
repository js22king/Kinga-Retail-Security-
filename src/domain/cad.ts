import type { IncidentRecord, ItemTaken } from './incident.js';
import type { StoreRecord } from './store.js';

/**
 * CAD export. Builds a standardized incident log for Computer-Aided Dispatch systems in two forms:
 *
 *  - `eido`: a JSON incident object modelled on the NENA Emergency Incident Data Object (EIDO),
 *    the JSON format NENA adopted for sharing incident data between NG9-1-1 and CAD systems.
 *    Field names follow EIDO's structure (incident, location, notes, agency) but this has NOT been
 *    validated against the published NENA schema; check it with each agency's CAD vendor before
 *    relying on direct import.
 *  - `text`: a fixed-order plain-text log for agencies that paste or fax into CAD.
 *
 * Only data a committed (Stolen) incident may share is included: no faces, no bystanders, and a
 * subject identity only if a monitor confirmed a watchlist match (later slice).
 */

export interface CadInput {
  incident: IncidentRecord;
  store: Pick<StoreRecord, 'storeId' | 'name' | 'address' | 'timezone' | 'region'> & { lat?: number; lon?: number };
  lastFix?: { lat: number; lon: number; ts: number; speedMps?: number; accuracyM?: number };
  /** Time-limited, view-only live map link, when tracking is active. */
  liveMapUrl?: string;
  evidence?: { manifestDigest?: string; bundleUrl?: string };
  subjectDescription?: string;
  vehicle?: { plate?: string; state?: string; make?: string; color?: string; direction?: string };
  generatedAt: number;
}

export interface CadEido {
  $schema: 'kinga.cad-eido/1';
  eidoVersion: 'kinga-eido-aligned-1';
  incidentComponent: {
    incidentTrackingIdentifier: string;
    incidentStatus: 'Active' | 'Closed';
    incidentTypeCommonRegistryText: string;
    incidentDescription: string;
    incidentCreatedTimestamp: string;
    lastUpdateTimestamp: string;
  };
  agencyComponent: { agencyName: string; agencyIdentifier: string; role: 'Originator' }[];
  locationComponent: {
    locationId: string;
    locationType: 'IncidentLocation' | 'LastKnownLocation';
    civicAddressText?: string;
    latitude?: number;
    longitude?: number;
    horizontalAccuracyMeters?: number;
    timestamp?: string;
  }[];
  personComponent: { personRole: 'Suspect'; description?: string }[];
  vehicleComponent: { licensePlate?: string; licensePlateState?: string; make?: string; color?: string; directionOfTravel?: string }[];
  propertyComponent: { description: string; quantity: number; unitValueUsd?: number; sku?: string }[];
  notesComponent: { noteDateTimeStamp: string; noteText: string; author: string }[];
  linksComponent: { rel: 'live-map' | 'evidence-bundle'; href: string; expires?: string }[];
  evidenceManifestSha256?: string;
}

const iso = (ms: number) => new Date(ms).toISOString();

export function totalValue(items: readonly ItemTaken[]): number {
  return Math.round(items.reduce((s, i) => s + (i.unitPrice ?? 0) * i.quantity, 0) * 100) / 100;
}

export function buildEido(input: CadInput): CadEido {
  const { incident: i, store } = input;
  if (i.state !== 'STOLEN' && i.state !== 'RECOVERED' && i.state !== 'CLOSED') {
    throw new Error('CAD export is only available for committed (Stolen) incidents');
  }
  const items = i.stolen?.itemsTaken ?? [];
  const value = totalValue(items);
  const locations: CadEido['locationComponent'] = [
    {
      locationId: `${i.incidentId}-store`,
      locationType: 'IncidentLocation',
      civicAddressText: [store.name, store.address].filter(Boolean).join(', '),
      latitude: store.lat,
      longitude: store.lon,
    },
  ];
  if (input.lastFix) {
    locations.push({
      locationId: `${i.incidentId}-last`,
      locationType: 'LastKnownLocation',
      latitude: input.lastFix.lat,
      longitude: input.lastFix.lon,
      horizontalAccuracyMeters: input.lastFix.accuracyM,
      timestamp: iso(input.lastFix.ts),
    });
  }
  const links: CadEido['linksComponent'] = [];
  if (input.liveMapUrl) links.push({ rel: 'live-map', href: input.liveMapUrl });
  if (input.evidence?.bundleUrl) links.push({ rel: 'evidence-bundle', href: input.evidence.bundleUrl });

  return {
    $schema: 'kinga.cad-eido/1',
    eidoVersion: 'kinga-eido-aligned-1',
    incidentComponent: {
      incidentTrackingIdentifier: `KINGA-${i.incidentId}`,
      incidentStatus: i.state === 'STOLEN' ? 'Active' : 'Closed',
      incidentTypeCommonRegistryText: 'Theft/Retail',
      incidentDescription: `Retail theft confirmed by monitor at ${store.name}. ${items.length} item line(s), est. value $${value.toFixed(2)}. Silent alarm: suspect not alerted.`,
      incidentCreatedTimestamp: iso(i.openedAt),
      lastUpdateTimestamp: iso(input.generatedAt),
    },
    agencyComponent: [{ agencyName: store.name, agencyIdentifier: `kinga-store-${store.storeId}`, role: 'Originator' }],
    locationComponent: locations,
    personComponent: input.subjectDescription ? [{ personRole: 'Suspect', description: input.subjectDescription }] : [],
    vehicleComponent: input.vehicle
      ? [{ licensePlate: input.vehicle.plate, licensePlateState: input.vehicle.state, make: input.vehicle.make, color: input.vehicle.color, directionOfTravel: input.vehicle.direction }]
      : [],
    propertyComponent: items.map((it) => ({ description: it.description, quantity: it.quantity, unitValueUsd: it.unitPrice, sku: it.sku })),
    notesComponent: [
      { noteDateTimeStamp: iso(i.stolen?.at ?? input.generatedAt), noteText: `Stolen confirmed. Reason: ${i.stolen?.reason ?? 'n/a'}`, author: 'monitor' },
      ...(i.trigger ? [{ noteDateTimeStamp: iso(i.openedAt), noteText: `Trigger: ${i.trigger.eventType} (${i.trigger.source}${i.trigger.zone ? `, zone ${i.trigger.zone}` : ''})`, author: 'system' }] : []),
    ],
    linksComponent: links,
    evidenceManifestSha256: input.evidence?.manifestDigest,
  };
}

/** Plain-text CAD log, fixed field order, one field per line, for manual entry. */
export function buildCadText(input: CadInput): string {
  const e = buildEido(input);
  const loc = e.locationComponent[0]!;
  const last = e.locationComponent.find((l) => l.locationType === 'LastKnownLocation');
  const veh = e.vehicleComponent[0];
  const lines = [
    `INCIDENT: ${e.incidentComponent.incidentTrackingIdentifier}`,
    `TYPE: ${e.incidentComponent.incidentTypeCommonRegistryText}`,
    `STATUS: ${e.incidentComponent.incidentStatus}`,
    `OPENED: ${e.incidentComponent.incidentCreatedTimestamp}`,
    `LOCATION: ${loc.civicAddressText ?? ''}${loc.latitude !== undefined ? ` (${loc.latitude}, ${loc.longitude})` : ''}`,
    `LAST KNOWN: ${last ? `${last.latitude}, ${last.longitude} at ${last.timestamp}` : 'n/a'}`,
    `SUSPECT: ${e.personComponent[0]?.description ?? 'n/a'}`,
    `VEHICLE: ${veh ? [veh.color, veh.make, veh.licensePlate && `plate ${veh.licensePlate} ${veh.licensePlateState ?? ''}`.trim(), veh.directionOfTravel && `heading ${veh.directionOfTravel}`].filter(Boolean).join(', ') : 'n/a'}`,
    `PROPERTY: ${e.propertyComponent.map((p) => `${p.quantity} x ${p.description}${p.unitValueUsd !== undefined ? ` @ $${p.unitValueUsd}` : ''}`).join('; ') || 'n/a'}`,
    `LIVE MAP: ${e.linksComponent.find((l) => l.rel === 'live-map')?.href ?? 'n/a'}`,
    `EVIDENCE SHA-256: ${e.evidenceManifestSha256 ?? 'pending'}`,
    `NOTES: ${e.notesComponent.map((n) => n.noteText).join(' | ')}`,
  ];
  return lines.join('\n') + '\n';
}
