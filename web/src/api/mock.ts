// In-memory mock backend used when VITE_API_URL is not set. It mutates its own
// state so the UI flows (assign, pallet, release, Stolen) can be exercised.
import type {
  AnalyticsOverview, Handoff, Incident, IncidentAction, InventoryItem, Module, Org,
  RecoveredAsset, StoreSettings, ItemTaken, Role, Gateway, FeedEvent, FloorPlan, EvidenceCase, SystemHealth, NotificationPrefs, Store, CameraList, Camera, UploadPreview, User, UserAudit, Severity,
} from './types';

const now = Date.now();
const ago = (min: number) => new Date(now - min * 60_000).toISOString();

const orgs: Org[] = [{ id: 'org-1', name: 'Kinga Retail Group', plan: 'premium' }];

const stores: Store[] = [
  { id: 'st-101', orgId: 'org-1', name: 'Downtown Flagship', region: 'North', address: '120 Market St', modules: 0 },
  { id: 'st-102', orgId: 'org-1', name: 'Riverside Mall', region: 'North', address: '4 River Rd', modules: 0 },
  { id: 'st-203', orgId: 'org-1', name: 'Harbor Point', region: 'South', address: '88 Dock Ave', modules: 0 },
];

const inventory: InventoryItem[] = [
  { sku: 'TV-OLED-65', description: '65-inch OLED TV', upc: '0885909950805', unitPrice: 1899, category: 'TV', active: true },
  { sku: 'TV-LED-55', description: '55-inch LED TV', upc: '0885909950812', unitPrice: 549, category: 'TV', active: true },
  { sku: 'LAP-PRO-14', description: '14-inch Pro Laptop', upc: '0194253401234', unitPrice: 1999, category: 'Computing', active: true },
  { sku: 'PHN-ULT-256', description: 'Ultra Phone 256GB', upc: '0194253409876', unitPrice: 1199, category: 'Mobile', active: true },
  { sku: 'HP-NC-01', description: 'Noise-cancelling Headphones', upc: '0027242923232', unitPrice: 349, category: 'Audio', active: true },
  { sku: 'DRL-20V', description: '20V Cordless Drill Kit', upc: '0885911425162', unitPrice: 229, category: 'Tools', active: true },
  { sku: 'CAM-MIR-A7', description: 'Mirrorless Camera Body', upc: '0027242912345', unitPrice: 2499, category: 'Imaging', active: true },
  { sku: 'WCH-SMT-45', description: 'Smartwatch 45mm', upc: '0194253405555', unitPrice: 429, category: 'Wearables', active: true },
  { sku: 'GPU-RTX-80', description: 'Graphics Card 16GB', upc: '0812674024581', unitPrice: 1199, category: 'Computing', active: true },
  { sku: 'VAC-CRD-V15', description: 'Cordless Vacuum', upc: '0885609024577', unitPrice: 749, category: 'Home', active: false },
];

const zones = ['Sales floor A', 'Sales floor B', 'Stockroom', 'Loading bay', 'Exit portal', 'Parking lot'];

function seededModules(): Module[] {
  const out: Module[] = [];
  let seed = 7;
  const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  for (let i = 1; i <= 48; i++) {
    const store = stores[i % stores.length];
    const premium = i % 4 === 0;
    const battery = Math.round(8 + rnd() * 92);
    const assigned = i % 5 !== 0;
    const item = inventory[i % 9];
    const status: Module['status'] = i % 11 === 0 ? 'inactive' : assigned ? 'armed' : 'available';
    out.push({
      id: `MOD-${String(1000 + i)}`,
      tier: premium ? 'premium' : 'standard',
      storeId: store.id,
      zone: zones[i % zones.length],
      status,
      batteryPct: battery,
      batteryVoltage: Math.round((2.6 + (battery / 100) * 0.6) * 100) / 100,
      lifeLeftMonths: Math.round((battery / 100) * (premium ? 30 : 40)),
      lastHeartbeat: ago(Math.round(rnd() * (status === 'inactive' ? 3000 : 6))),
      gatewayId: `GW-${store.id.slice(3)}-${(i % 4) + 1}`,
      signalDbm: -Math.round(48 + rnd() * 45),
      assignment: assigned && status !== 'inactive'
        ? { sku: item.sku, description: item.description, assignedBy: 'j.ortiz', startedAt: ago(60 * 24 * (i % 20)) }
        : undefined,
    });
  }
  return out;
}
const modules = seededModules();
stores.forEach((s) => (s.modules = modules.filter((m) => m.storeId === s.id).length));

const trackFrom = (lat: number, lng: number, n: number): Incident['track'] =>
  Array.from({ length: n }, (_, k) => ({
    lat: lat + k * 0.0011 + Math.sin(k / 2) * 0.0004,
    lng: lng + k * 0.0016,
    ts: ago(n - k),
    speedKph: 25 + (k % 5) * 6,
  }));

const incidents: Incident[] = [
  { id: 'INC-24118', storeId: 'st-101', storeName: 'Downtown Flagship', zone: 'Sales floor A', displayId: 'D-14', moduleId: 'MOD-1004', tier: 'premium', trigger: 'left_zone', severity: 'critical', state: 'tracking', acknowledged: true, openedAt: ago(9), item: { sku: 'TV-OLED-65', description: '65-inch OLED TV', unitPrice: 1899 }, track: trackFrom(40.7128, -74.006, 9) },
  { id: 'INC-24117', storeId: 'st-102', storeName: 'Riverside Mall', zone: 'Exit portal', displayId: 'D-03', moduleId: 'MOD-1010', tier: 'standard', trigger: 'tamper', severity: 'high', state: 'open', acknowledged: false, openedAt: ago(4), item: { sku: 'PHN-ULT-256', description: 'Ultra Phone 256GB', unitPrice: 1199 } },
  { id: 'INC-24116', storeId: 'st-203', storeName: 'Harbor Point', zone: 'Stockroom', moduleId: 'MOD-1017', tier: 'standard', trigger: 'tamper', severity: 'medium', state: 'open', acknowledged: false, openedAt: ago(13) },
  { id: 'INC-24115', storeId: 'st-101', storeName: 'Downtown Flagship', zone: 'Loading bay', moduleId: 'GW-101-2', tier: 'standard', trigger: 'perimeter', severity: 'high', state: 'identifying', acknowledged: true, openedAt: ago(22) },
  { id: 'INC-24112', storeId: 'st-102', storeName: 'Riverside Mall', zone: 'Sales floor B', displayId: 'D-21', moduleId: 'MOD-1008', tier: 'premium', trigger: 'left_zone', severity: 'critical', state: 'handed_off', acknowledged: true, openedAt: ago(95), item: { sku: 'LAP-PRO-14', description: '14-inch Pro Laptop', unitPrice: 1999 }, track: trackFrom(40.73, -73.99, 14), liveShareUrl: 'https://track.example/live/INC-24112', policeCaseNumber: 'NYPD-26-118842', agency: 'Metro PD' },
  { id: 'INC-24109', storeId: 'st-203', storeName: 'Harbor Point', zone: 'Sales floor A', moduleId: 'MOD-1023', tier: 'standard', trigger: 'missed_heartbeat', severity: 'low', state: 'open', acknowledged: false, openedAt: ago(31) },
  { id: 'INC-24101', storeId: 'st-101', storeName: 'Downtown Flagship', zone: 'Sales floor B', moduleId: 'MOD-1031', tier: 'standard', trigger: 'tamper', severity: 'medium', state: 'false_alarm', acknowledged: true, openedAt: ago(300) },
];

const users: User[] = [
  { id: 'u-1', name: 'Avery Stone', email: 'avery@kinga.example', role: 'administrator', storeIds: stores.map((s) => s.id), active: true, lastLogin: ago(12), mfa: true },
  { id: 'u-2', name: 'Morgan Lee', email: 'morgan@kinga.example', role: 'regional_manager', storeIds: ['st-101', 'st-102'], region: 'North', active: true, lastLogin: ago(240), mfa: true },
  { id: 'u-3', name: 'Riley Chen', email: 'riley@kinga.example', role: 'regional_manager', storeIds: ['st-203'], region: 'South', active: true, lastLogin: ago(60 * 24 * 41), mfa: false },
  { id: 'u-4', name: 'Jordan Ortiz', email: 'jordan@kinga.example', role: 'store_operator', storeIds: ['st-101'], active: true, lastLogin: ago(3), mfa: true },
  { id: 'u-5', name: 'Sam Patel', email: 'sam@kinga.example', role: 'store_operator', storeIds: ['st-102'], active: true, lastLogin: ago(30), mfa: true },
  { id: 'u-6', name: 'Casey Brooks', email: 'casey@kinga.example', role: 'store_operator', storeIds: ['st-203'], active: false, lastLogin: ago(60 * 24 * 90), mfa: false },
];

const settings: Record<string, StoreSettings> = Object.fromEntries(stores.map((st) => [st.id, {
  faceMode: 'off', watchlistEnabled: false, plateReadsEnabled: false, decisionWindowHours: 24,
  evidenceRetentionDays: 365, customerAlertsEnabled: false, ackTimeoutSeconds: 60,
} as StoreSettings]));

const recovered: RecoveredAsset[] = [
  { incidentId: 'INC-24088', storeName: 'Downtown Flagship', item: '65-inch OLED TV', value: 1899, recoveredAt: ago(60 * 26) },
  { incidentId: 'INC-24071', storeName: 'Riverside Mall', item: 'Mirrorless Camera Body', value: 2499, recoveredAt: ago(60 * 70) },
  { incidentId: 'INC-24066', storeName: 'Harbor Point', item: '20V Cordless Drill Kit ×3', value: 687, recoveredAt: ago(60 * 96) },
  { incidentId: 'INC-24040', storeName: 'Downtown Flagship', item: 'Graphics Card 16GB ×2', value: 2398, recoveredAt: ago(60 * 24 * 9) },
  { incidentId: 'INC-24012', storeName: 'Riverside Mall', item: 'Smartwatch 45mm', value: 429, recoveredAt: ago(60 * 24 * 15) },
];

const delay = <T,>(v: T, ms = 180): Promise<T> => new Promise((r) => setTimeout(() => r(structuredClone(v)), ms));
const ACTIVE: Incident['state'][] = ['open', 'identifying', 'tracking'];

function overview(): AnalyticsOverview {
  const live = incidents.filter((i) => ACTIVE.includes(i.state));
  const bySeverity = { low: 0, medium: 0, high: 0, critical: 0 } as Record<Severity, number>;
  live.forEach((i) => bySeverity[i.severity]++);
  const trend = Array.from({ length: 14 }, (_, k) => {
    const d = new Date(now - (13 - k) * 86_400_000);
    const raised = 18 + ((k * 7) % 11);
    return { day: d.toISOString().slice(0, 10), raised, suppressed: Math.round(raised * (0.55 + (k % 5) * 0.05)) };
  });
  const active = modules.filter((m) => m.status === 'armed' || m.status === 'tracking').length;
  return {
    activeTamperAlerts: live.filter((i) => i.trigger === 'tamper' || i.trigger === 'perimeter').length,
    unacknowledged: live.filter((i) => !i.acknowledged).length,
    bySeverity,
    temporaryIncidents: live.length,
    verifiedTheft: incidents.filter((i) => ['stolen', 'handed_off', 'recovered'].includes(i.state)).length + 11,
    modules: {
      total: modules.length,
      active,
      inactive: modules.length - active,
      offline: modules.filter((m) => m.status === 'inactive').length,
      inIncident: modules.filter((m) => m.status === 'tracking').length,
      byTier: { standard: modules.filter((m) => m.tier === 'standard').length, premium: modules.filter((m) => m.tier === 'premium').length },
    },
    falseAlarms: { rate: 0.71, falseAlarms: 212, noTheft: 64, timedOut: 9, verifiedTheft: 14, trend },
    lowBattery: [...modules].sort((a, b) => a.batteryPct - b.batteryPct).slice(0, 8)
      .map((m) => ({ moduleId: m.id, storeId: m.storeId, batteryPct: m.batteryPct, lifeLeftMonths: m.lifeLeftMonths, displayId: m.zone })),
    updatedAt: new Date().toISOString(),
  };
}

let prefs: NotificationPrefs = { push: true, sms: true, email: false, minSeverity: 'medium', quietHours: false, batteryAlerts: true, dailyDigest: true };

const storeName = (id: string) => stores.find((s) => s.id === id)?.name ?? id;

let currentRole: Role = 'store_operator';
export const setMockRole = (r: Role) => (currentRole = r);

function allowed(i: Incident): Incident['allowedActions'] {
  const out: NonNullable<Incident['allowedActions']> = [];
  if (ACTIVE.includes(i.state)) {
    if (i.state !== 'tracking') out.push('confirm_subject');
    out.push('false_alarm', 'no_theft');
    // Stolen is a store-operator-only confirmation.
    if (currentRole === 'store_operator') out.push('stolen');
  }
  if (i.state === 'stolen' || i.state === 'handed_off') out.push('recovered', 'close');
  return out;
}
const withAllowed = (i: Incident) => ({ ...i, allowedActions: allowed(i) });

// Demo: a new silent alert arrives every ~30 s so the real-time path can be seen.
let lastSim = Date.now();
let simN = 0;
function simulateAlert() {
  if (Date.now() - lastSim < 30_000) return;
  lastSim = Date.now();
  const m = modules.filter((x) => x.assignment && x.storeId === 'st-101')[simN % 5];
  simN++;
  if (!m) return;
  incidents.unshift({
    id: `INC-${24120 + simN}`, storeId: m.storeId, storeName: storeName(m.storeId), zone: m.zone, moduleId: m.id, tier: m.tier,
    trigger: m.tier === 'premium' ? 'left_zone' : 'tamper', severity: m.tier === 'premium' ? 'high' : 'medium', state: 'open', acknowledged: false,
    openedAt: new Date().toISOString(), item: m.assignment ? { sku: m.assignment.sku, description: m.assignment.description } : undefined,
  });
}

export const mock = {
  incidents: () => { simulateAlert(); return delay(incidents.map(withAllowed)); },
  incident: (id: string) => { const i = incidents.find((x) => x.id === id); return delay(i ? withAllowed(i) : null); },
  acknowledge(id: string) {
    const inc = incidents.find((i) => i.id === id);
    if (!inc) return Promise.reject(new Error('Not found'));
    inc.acknowledged = true;
    return delay(withAllowed(inc));
  },
  incidentAction(id: string, action: IncidentAction, _body?: { reason?: string; itemsTaken?: ItemTaken[] }) {
    const inc = incidents.find((i) => i.id === id);
    if (!inc) return Promise.reject(new Error('Not found'));
    if (action === 'confirm_subject') { inc.acknowledged = true; inc.state = 'tracking'; }
    if (action === 'false_alarm') inc.state = 'false_alarm';
    if (action === 'no_theft') inc.state = 'no_theft';
    if (action === 'stolen') { inc.state = 'stolen'; inc.severity = 'critical'; if (inc.tier === 'premium') inc.liveShareUrl = `https://track.example/live/${inc.id}`; }
    if (action === 'recovered') inc.state = 'recovered';
    if (action === 'close') inc.state = 'closed';
    return delay(withAllowed(inc));
  },
  modules: () => delay(modules),
  module: (id: string) => delay(modules.find((m) => m.id.toLowerCase() === id.toLowerCase()) ?? null),
  assign(moduleId: string, sku: string) {
    const m = modules.find((x) => x.id === moduleId);
    const item = inventory.find((x) => x.sku === sku);
    if (!m || (sku && !item)) return Promise.reject(new Error('Module or item not found'));
    if (m.assignment) return Promise.reject(new Error(`${m.id} is already assigned. Release it first.`));
    m.assignment = item ? { sku, description: item.description, assignedBy: 'you', startedAt: new Date().toISOString() } : undefined;
    m.status = 'armed';
    return delay(m);
  },
  release(moduleId: string) {
    const m = modules.find((x) => x.id === moduleId);
    if (!m) return Promise.reject(new Error('Module not found'));
    m.assignment = undefined;
    m.status = 'available';
    return delay(m);
  },
  pallet(sku: string, moduleIds: string[]) {
    const busy = moduleIds.filter((id) => modules.find((m) => m.id === id)?.assignment);
    if (busy.length) return Promise.reject(new Error(`Already assigned: ${busy.join(', ')}`));
    moduleIds.forEach((id) => mock.assign(id, sku));
    return delay({ assigned: moduleIds.length });
  },
  inventory: (q = '') => {
    const s = q.trim().toLowerCase();
    return delay(inventory.filter((i) => !s || i.sku.toLowerCase().includes(s) || i.description.toLowerCase().includes(s)).slice(0, 25));
  },
  barcode: (upc: string) => delay(inventory.find((i) => i.upc === upc.trim()) ?? null),
  uploadInventory: (file: File): Promise<UploadPreview> =>
    delay({ uploadId: `up-${Date.now()}`, newRows: 12, changedRows: Math.max(1, Math.round(file.size / 400) % 30), rejectedRows: [{ row: 17, reason: 'Missing SKU' }, { row: 42, reason: 'Description is empty' }], inactivated: 1 }, 600),
  commitUpload: (_id: string) => delay({ ok: true }),
  orgs: () => delay(orgs),
  stores: () => delay(stores),
  users: () => delay(users),
  saveUser(u: User) {
    const i = users.findIndex((x) => x.id === u.id);
    if (i >= 0) users[i] = u; else users.push({ ...u, id: `u-${users.length + 1}` });
    return delay(u);
  },
  storeSettings: (storeId: string) => delay(settings[storeId]),
  saveStoreSettings: (storeId: string, v: StoreSettings) => { settings[storeId] = v; return delay(v); },
  overview: () => delay(overview()),
  handoffs: (): Promise<Handoff[]> => delay([
    ...incidents.filter((i) => i.state === 'handed_off' || i.state === 'stolen').map((i) => ({
      incidentId: i.id, storeId: i.storeId, storeName: i.storeName, committedAt: i.openedAt,
      cadStatus: (i.state === 'handed_off' ? 'acknowledged' : 'sent') as Handoff['cadStatus'],
      liveTracking: Boolean(i.track), items: i.item?.description ?? 'Unlinked module',
    })),
    { incidentId: 'INC-24088', storeId: 'st-101', storeName: 'Downtown Flagship', committedAt: ago(60 * 28), cadStatus: 'pending_integration', liveTracking: false, items: '65-inch OLED TV' },
  ]),
  recovered: () => delay(recovered),
  gateways: (): Promise<Gateway[]> => {
    const gws = new Map<string, Gateway & { rssi: number }>();
    const q = (dbm: number): Gateway['quality'] => (dbm >= -55 ? 'excellent' : dbm >= -67 ? 'good' : dbm >= -75 ? 'fair' : 'poor');
    modules.forEach((m) => {
      if (!m.gatewayId) return;
      const g = gws.get(m.gatewayId) ?? { id: m.gatewayId, storeName: storeName(m.storeId), zone: m.zone, quality: 'good', uplink: 'wifi', modulesSeen: 0, rssi: m.signalDbm ?? -70, packetLossPct: 0 };
      g.modulesSeen = (g.modulesSeen ?? 0) + 1;
      g.rssi = Math.round((g.rssi + (m.signalDbm ?? -70)) / 2);
      g.quality = q(g.rssi);
      g.packetLossPct = Math.round(Math.max(0, -g.rssi - 55) / 4 * 10) / 10;
      gws.set(m.gatewayId, g);
    });
    const list = [...gws.values()].sort((a, b) => a.id.localeCompare(b.id));
    const off = list.find((g) => g.id === 'GW-203-3'); if (off) off.quality = 'offline';
    const cell = list.find((g) => g.id === 'GW-102-2'); if (cell) cell.uplink = 'cellular';
    return delay(list);
  },
  userAudit: (): Promise<UserAudit> => delay({
    counts: {
      administrator: users.filter((u) => u.role === 'administrator' && u.active).length,
      regional_manager: users.filter((u) => u.role === 'regional_manager' && u.active).length,
      store_operator: users.filter((u) => u.role === 'store_operator' && u.active).length,
    },
    disabled: users.filter((u) => !u.active).length,
    users,
    flags: [
      ...users.filter((u) => u.active && u.mfa === false).map((u) => ({ userId: u.id, issue: 'MFA not enabled' })),
      ...users.filter((u) => u.active && u.lastLogin && now - Date.parse(u.lastLogin) > 30 * 86_400_000).map((u) => ({ userId: u.id, issue: 'No login in 30+ days' })),
    ],
  }),
  cameras: (): Promise<CameraList> => {
    const active = incidents.filter((i) => ['open', 'identifying', 'tracking'].includes(i.state));
    const cams: Camera[] = [];
    stores.forEach((s, si) => {
      ['Sales floor A', 'Sales floor B', 'Exit portal', 'Stockroom', 'Loading bay'].forEach((zone, zi) => {
        const inc = active.find((i) => i.storeId === s.id && i.zone === zone);
        cams.push({
          id: `CAM-${s.id.slice(3)}-${zi + 1}`, name: `${zone} cam`, storeId: s.id, storeName: s.name, zone,
          status: inc ? 'live' : si === 2 && zi === 4 ? 'offline' : 'dormant', incidentId: inc?.id,
        });
      });
    });
    return delay({ cameras: cams, available: true });
  },
  feed: (): Promise<FeedEvent[]> => {
    const kinds: [FeedEvent['kind'], (m: Module) => string][] = [
      ['armed', (m) => `${m.id} armed${m.assignment ? ` · ${m.assignment.description}` : ''}`],
      ['released', (m) => `${m.id} released at checkout`],
      ['tamper', (m) => `Tamper on ${m.id} · ${m.zone}`],
      ['battery_low', (m) => `${m.id} battery ${m.batteryPct}%`],
      ['gateway', (m) => `${m.gatewayId} back online`],
    ];
    const out: FeedEvent[] = incidents.slice(0, 4).map((i) => ({
      id: `f-${i.id}`, ts: i.openedAt, storeName: i.storeName, kind: (i.trigger === 'missed_heartbeat' ? 'heartbeat_lost' : i.trigger) as FeedEvent['kind'],
      text: `${i.trigger === 'left_zone' ? 'Left zone' : i.trigger === 'perimeter' ? 'Perimeter breach' : i.trigger === 'tamper' ? 'Tamper' : 'Missed heartbeat'} · ${i.zone}${i.item ? ` · ${i.item.description}` : ''}`,
      moduleId: i.moduleId, incidentId: i.id,
    }));
    const t = Math.floor(Date.now() / 7000);
    for (let k = 0; k < 10; k++) {
      const m = modules[(t + k * 5) % modules.length];
      const [kind, text] = kinds[(t + k) % kinds.length];
      out.push({ id: `f-${t}-${k}`, ts: new Date(Date.now() - k * 47_000).toISOString(), storeName: storeName(m.storeId), kind, text: text(m), moduleId: m.id });
    }
    return delay(out.sort((a, b) => b.ts.localeCompare(a.ts)));
  },
  floorPlan: (storeId: string): Promise<FloorPlan> => {
    const zonesDef = [
      { id: 'z-a', name: 'Sales floor A', x: 60, y: 60, w: 400, h: 260 },
      { id: 'z-b', name: 'Sales floor B', x: 480, y: 60, w: 300, h: 260 },
      { id: 'z-st', name: 'Stockroom', x: 800, y: 60, w: 160, h: 300 },
      { id: 'z-ld', name: 'Loading bay', x: 800, y: 380, w: 160, h: 170 },
      { id: 'z-ex', name: 'Exit portal', x: 60, y: 340, w: 260, h: 210 },
      { id: 'z-ck', name: 'Checkout', x: 340, y: 340, w: 440, h: 210 },
    ];
    const zoneByName = Object.fromEntries(zonesDef.map((z) => [z.name, z]));
    let seed = storeId.length * 31;
    const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
    const mods = modules.filter((m) => m.storeId === storeId).map((m) => {
      const z = zoneByName[m.zone] ?? zoneByName['Sales floor A'];
      return {
        moduleId: m.id, x: Math.round(z.x + 25 + rnd() * (z.w - 50)), y: Math.round(z.y + 35 + rnd() * (z.h - 60)),
        accuracy: Math.round(2 + rnd() * 5), status: m.status, sku: m.assignment?.sku, description: m.assignment?.description, zone: z.name,
      };
    });
    return delay({
      storeId, width: 1000, height: 600, zones: zonesDef,
      perimeter: [[40, 40], [980, 40], [980, 570], [40, 570]],
      exits: [{ id: 'ex-1', name: 'Main entrance', x: 40, y: 450 }, { id: 'ex-2', name: 'Loading door', x: 980, y: 470 }],
      entrance: { x: 40, y: 450 },
      gateways: [
        { id: `GW-${storeId.slice(3)}-1`, x: 260, y: 190, online: true, rangeM: 170 },
        { id: `GW-${storeId.slice(3)}-2`, x: 630, y: 190, online: true, rangeM: 170 },
        { id: `GW-${storeId.slice(3)}-3`, x: 880, y: 300, online: storeId !== 'st-203', rangeM: 160 },
        { id: `GW-${storeId.slice(3)}-4`, x: 400, y: 450, online: true, rangeM: 180 },
      ],
      modules: mods,
    });
  },
  evidence: (): Promise<EvidenceCase[]> => {
    const committed = incidents.filter((i) => ['stolen', 'handed_off', 'recovered'].includes(i.state));
    const extra: EvidenceCase[] = recovered.map((r, k) => ({
      incidentId: r.incidentId, storeName: r.storeName, zone: ['Sales floor A', 'Exit portal', 'Loading bay'][k % 3], moduleId: `MOD-${1040 + k}`,
      committedAt: r.recoveredAt ?? ago(600), committedBy: ['Jordan Ortiz', 'Sam Patel'][k % 2], items: r.item, value: r.value,
      clips: 3 + k, stills: 6 + k * 2, manifestSha256: `9f2c${(k + 7).toString(16)}a1d0b7e4c35f8a26d91e0c4b7f3a58e2d6c19b04f7a3e8d25c61b9f0e4a7${k}`,
      retentionUntil: new Date(now + (365 - k * 20) * 86_400_000).toISOString(), legalHold: k === 1, cadStatus: k === 0 ? 'acknowledged' : 'sent',
      transfers: [
        { ts: ago(60 * 30 + k), actor: 'commit-evidence', action: 'Bundle sealed and signed' },
        { ts: ago(60 * 29 + k), actor: 'cad-dispatch', action: 'Sent to CAD', to: 'Metro PD' },
        ...(k === 0 ? [{ ts: ago(60 * 27), actor: 'Officer R. Diaz', action: 'Downloaded bundle', to: 'Metro PD' }] : []),
      ],
    }));
    return delay([
      ...committed.map((i, k) => ({
        incidentId: i.id, storeName: i.storeName, zone: i.zone, moduleId: i.moduleId, committedAt: i.openedAt, committedBy: 'Jordan Ortiz',
        items: i.item?.description ?? 'Unlinked module', value: i.item?.unitPrice ?? 0, clips: 4, stills: 9,
        manifestSha256: `4be1${k}c09d7f2a3e5b8c1d4f6a9e2b7c0d3f5a8e1b4c7d0f2a5e8b1c4d7f0a3e6b9${k}`,
        retentionUntil: new Date(now + 365 * 86_400_000).toISOString(), legalHold: false,
        cadStatus: (i.state === 'handed_off' ? 'acknowledged' : 'sent') as EvidenceCase['cadStatus'],
        transfers: [{ ts: i.openedAt, actor: 'commit-evidence', action: 'Bundle sealed and signed' }, { ts: i.openedAt, actor: 'cad-dispatch', action: 'Sent to CAD', to: i.agency ?? 'Metro PD' }],
      })),
      ...extra,
    ]);
  },
  cadExport: (incidentId: string, format: 'eido' | 'text'): Promise<Blob> => {
    const body = format === 'text'
      ? `CAD EXPORT\nIncident: ${incidentId}\nGenerated: ${new Date().toISOString()}\n(Sample data: connect the backend for real packages.)\n`
      : JSON.stringify({ '$schema': 'NENA EIDO (sample)', incidentId, generatedAt: new Date().toISOString(), note: 'Sample data' }, null, 2);
    return delay(new Blob([body], { type: format === 'text' ? 'text/plain' : 'application/json' }));
  },
  health: (): Promise<SystemHealth> => {
    const online = modules.filter((m) => m.status !== 'inactive').length;
    return delay({ score: 96, modulesOnlinePct: Math.round((online / modules.length) * 100), gatewaysOnlinePct: 92, buffer: { days: 7, storesOk: 3, storesTotal: 3, oldestSegmentHours: 167, usedPct: 81 } });
  },
  custody: (id: string) => mock.evidence().then((cs) => ({ verified: true, entries: cs.find((c) => c.incidentId === id)?.transfers ?? [] })),
  prefs: () => delay(prefs),
  savePrefs: (p: NotificationPrefs) => { prefs = p; return delay(prefs); },
};
