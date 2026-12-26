// Kinga app model: clearance ladder, alert severities, store states and the demo scenario data.
// PATENT PENDING. Kinga Retail Security. All people, stores and numbers here are sample data.

export type Clearance = 'L1' | 'L2' | 'L3' | 'L4' | 'L5' | 'LE' | 'AUDITOR';
export const CLEARANCE_LABEL: Record<Clearance, string> = {
  L1: 'L1 Associate', L2: 'L2 Loss prevention', L3: 'L3 Store manager', L4: 'L4 Regional', L5: 'L5 Owner', LE: 'Law enforcement', AUDITOR: 'Auditor',
};
const LADDER: Clearance[] = ['L1', 'L2', 'L3', 'L4', 'L5'];
/** Numeric level on the ladder; Law enforcement and Auditor sit outside it (0). */
export const lvl = (c: Clearance) => (LADDER.includes(c) ? LADDER.indexOf(c) + 1 : 0);
export const atLeast = (c: Clearance, min: number) => lvl(c) >= min;

/** Mirrors the backend's clearanceOf (src/domain/rbac.ts): highest ladder role wins. */
export function clearanceFromGroups(groups: readonly string[]): Clearance {
  const map: Record<string, Clearance> = { platform_admin: 'L5', org_admin: 'L5', regional_manager: 'L4', store_manager: 'L3', monitor: 'L2', staff: 'L1', police: 'LE', auditor: 'AUDITOR' };
  const levels = groups.map((g) => map[g]).filter(Boolean) as Clearance[];
  const ladder = levels.filter((l) => LADDER.includes(l)).sort((a, b) => LADDER.indexOf(b) - LADDER.indexOf(a));
  if (ladder.length) return ladder[0]!;
  if (levels.includes('LE')) return 'LE';
  if (levels.includes('AUDITOR')) return 'AUDITOR';
  return 'L1';
}

export type Scenario = 'armed' | 'degraded' | 'alarm' | 'offline';
export type StoreStatus = Scenario;
export const STATUS: Record<StoreStatus, { label: string; tone: Tone; icon: IconName; detail: string }> = {
  armed: { label: 'Armed', tone: 'ok', icon: 'shieldCheck', detail: 'All devices reporting' },
  degraded: { label: 'Degraded', tone: 'warn', icon: 'triangle', detail: 'Gateway G3 offline, store on cellular backup' },
  alarm: { label: 'Alarm', tone: 'bad', icon: 'pulse', detail: 'Incident open' },
  offline: { label: 'Offline', tone: 'off', icon: 'cloudOff', detail: 'No link to the store. Events queue on the hub.' },
};

export type Tone = 'ok' | 'warn' | 'hi' | 'bad' | 'off' | 'info' | 'steel';
export type IconName =
  | 'house' | 'camera' | 'bell' | 'truck' | 'key' | 'sun' | 'moon' | 'eye' | 'shieldCheck' | 'triangle' | 'pulse' | 'cloudOff' | 'info' | 'link'
  | 'pin' | 'search' | 'scan' | 'chev' | 'down' | 'back' | 'lock' | 'x' | 'pause' | 'play' | 'upload' | 'grid' | 'police' | 'check' | 'user'
  | 'chart' | 'gear' | 'shield' | 'logout' | 'menu' | 'plus' | 'download' | 'fingerprint' | 'wall' | 'clock' | 'battery' | 'map' | 'box' | 'doc';

export type Severity = 'crit' | 'high' | 'med' | 'info';
export const SEVERITY: Record<Severity, { label: string; tone: Tone; icon: IconName; delivery: string; mutable: string }> = {
  crit: { label: 'Critical', tone: 'bad', icon: 'pulse', delivery: 'Silent push, banner, Watch Mode prompt', mutable: 'Never muted for the on-duty monitor' },
  high: { label: 'High', tone: 'hi', icon: 'link', delivery: 'Silent push and banner', mutable: 'Per user; store admin always gets it' },
  med: { label: 'Medium', tone: 'warn', icon: 'triangle', delivery: 'Silent push, grouped', mutable: 'Yes' },
  info: { label: 'Info', tone: 'info', icon: 'info', delivery: 'Inbox only', mutable: 'Yes' },
};

export type AlertState = 'New' | 'Acknowledged' | 'Tracking' | 'Stolen' | 'False alarm' | 'Closed';
export const STATE_TONE: Record<AlertState, Tone> = { New: 'bad', Acknowledged: 'steel', Tracking: 'bad', Stolen: 'hi', 'False alarm': 'off', Closed: 'off' };
export const isOpen = (s: AlertState) => s === 'New' || s === 'Acknowledged' || s === 'Tracking';

export interface TimelineEntry { at: number; text: string; who?: string }
export interface Alert {
  id: string;
  displayId: string;
  sev: Severity;
  /** Item name if the module has merchandise data, otherwise the module id. */
  title: string;
  type: string;
  zone: string;
  at: number;
  state: AlertState;
  /** Critical incidents only: camera covering the zone, if any. */
  camera?: string;
  moduleId?: string;
  monitor?: string;
  timeline: TimelineEntry[];
  /** Grouped Medium alerts: the members. */
  group?: string[];
  telemetry?: { tamper: string; signal: string; battery: string };
  notes?: string;
  /** Signal-loss incidents: what the recorded-CCTV review found. */
  cause?: string;
  evidence?: { sealed: boolean; hash?: string };
  caseShared?: string;
}

export interface Shipment { id: string; from: string; to: string; modules: number; state: 'In transit' | 'Delivered' | 'Exception'; eta: string; note?: string; mine?: boolean }
export interface Person { initials: string; name: string; level: Clearance; mfa: 'Passkey' | 'TOTP' | 'Not set'; last: string; onShift: boolean; stores: string }
export interface CaseGrant { caseNo: string; officer: string; incident: string; expires: string }
export interface AuditEntry { at: number; actor: string; level: string; action: string; target: string; allowed: boolean }

export interface Camera { id: string; name: string; zone: string; x: number; y: number }
export const CAMERAS: Camera[] = [
  { id: 'CAM 07', name: 'Aisle 14', zone: 'Aisle 14', x: 266, y: 40 },
  { id: 'CAM 09', name: 'Exit 2', zone: 'Exit 2', x: 256, y: 170 },
  { id: 'CAM 03', name: 'Aisle 9', zone: 'Aisle 9', x: 40, y: 18 },
  { id: 'CAM 05', name: 'Aisle 11', zone: 'Aisle 11', x: 130, y: 18 },
  { id: 'CAM 12', name: 'Dock', zone: 'Dock', x: 302, y: 18 },
  { id: 'CAM 14', name: 'Lot', zone: 'Lot', x: 160, y: 200 },
];

export const STORES = [{ id: '0412', name: 'Store 0412 · Riverside' }, { id: '0377', name: 'Store 0377 · Harbor Point' }, { id: '0519', name: 'Store 0519 · Downtown' }];

const min = 60_000;
export function demoAlerts(s: Scenario, now: number): Alert[] {
  const a: Alert[] = [];
  if (s === 'alarm') {
    a.push({
      id: '2297', displayId: 'Incident 2297', sev: 'crit', title: 'Milwaukee M18 drill kit', type: 'Signal lost: possible shielding', zone: 'Aisle 14',
      at: now - 2 * min, state: 'New', camera: 'CAM 07', moduleId: 'M-2210',
      telemetry: { tamper: 'Shielded', signal: 'Last −71 dBm', battery: '82%' },
      timeline: [{ at: now - 2 * min, text: 'Signal lost, Aisle 14' }, { at: now - 2 * min + 9000, text: 'Last position pinned in Aisle 14' }, { at: now - 2 * min + 14000, text: 'Reviewing 3 cameras' }],
    });
  }
  if (s === 'degraded') a.push({ id: 'g3', displayId: 'Device alert', sev: 'high', title: 'Gateway G3 offline', type: 'Last Will received, store on cellular backup', zone: 'Receiving dock', at: now - 45 * min, state: 'Acknowledged', timeline: [] });
  if (s === 'offline') a.push({ id: 'h1', displayId: 'Device alert', sev: 'high', title: 'Store link lost', type: 'Hub H1 Last Will, events queue on the hub', zone: 'Whole store', at: now - 4 * min, state: 'New', timeline: [] });
  a.push({ id: 'bat', displayId: 'Grouped alert', sev: 'med', title: '3 modules under 10% battery', type: 'Grouped: M-1042, M-1188, M-2019', zone: 'Aisles 9, 11', at: now - 260 * min, state: 'New', group: ['M-1042', 'M-1188', 'M-2019'], timeline: [] });
  a.push({ id: '2291', displayId: 'Incident 2291', sev: 'crit', title: 'Dyson V15 vacuum', type: 'Geofence line crossed', zone: 'Aisle 6', at: now - 220 * min, state: 'False alarm', monitor: 'Dana Ortiz', timeline: [{ at: now - 220 * min, text: 'Incident opened, Aisle 6' }, { at: now - 213 * min, text: 'Marked false alarm by Dana Ortiz (L2). Footage purged.' }] });
  a.push({ id: 'shp', displayId: 'Transfer alert', sev: 'med', title: 'Transfer overdue: SHP-2208', type: 'Store 0377 to 0412', zone: 'In transit', at: now - 90 * min, state: 'Acknowledged', timeline: [] });
  a.push({ id: 'fw', displayId: 'System notice', sev: 'info', title: 'Firmware 3.2.1 installed', type: '248 modules updated', zone: 'All zones', at: now - 430 * min, state: 'Closed', timeline: [] });
  a.push({ id: 'dev', displayId: 'System notice', sev: 'info', title: 'New sign-in: Jo Vega', type: 'New device, Chrome on Android', zone: 'Account', at: now - 150 * min, state: 'Closed', timeline: [] });
  return a;
}

/** Signal-loss live updates for the demo incident, revealed on a clock after it opens (spec wording). */
export const DEMO_UPDATES: { after: number; text: string; cause?: string; state?: AlertState }[] = [
  { after: 25_000, text: 'Person with grey backpack at shelf 14-B', cause: 'Person seen concealing item', state: 'Tracking' },
  { after: 45_000, text: 'Backtracked path: entered via Exit 1 at 2:31 PM' },
  { after: 60_000, text: 'Subject at Exit 2' },
  { after: 85_000, text: 'Subject in lot, heading to row C (CAM 14)' },
];

export const SHIPMENTS: Shipment[] = Array.from({ length: 14 }, (_, i) => {
  const st = (['In transit', 'Delivered', 'Delivered', 'In transit', 'Exception', 'Delivered', 'Delivered', 'In transit', 'Delivered', 'Delivered', 'Delivered', 'Delivered', 'Delivered', 'In transit'] as const)[i]!;
  const from = ['0377', '0412', '0519', '0412', '0377', '0412'][i % 6]!;
  const to = ['0412', '0519', '0412', '0108', '0412', '0377'][i % 6]!;
  return {
    id: `SHP-${2212 - i}`, from, to, modules: [24, 60, 12, 8, 36, 18][i % 6]!, state: st,
    eta: st === 'In transit' ? `ETA ${['3:30 PM', '5:10 PM', 'Tomorrow'][i % 3]}` : st === 'Exception' ? '2 missing' : `Dec ${13 - Math.floor(i / 3)}`,
    note: st === 'Exception' ? '2 of 36 modules not scanned at the dock. Transit mode kept them armed.' : undefined,
    mine: i % 3 === 0,
  };
});

export const PEOPLE: Person[] = [
  { initials: 'RM', name: 'Rae Moss', level: 'L3', mfa: 'Passkey', last: 'Today 7:02 AM', onShift: true, stores: '0412' },
  { initials: 'DO', name: 'Dana Ortiz', level: 'L2', mfa: 'TOTP', last: 'Today 1:55 PM', onShift: true, stores: '0412, 0377' },
  { initials: 'KP', name: 'Kai Park', level: 'L1', mfa: 'TOTP', last: 'Today 9:00 AM', onShift: true, stores: '0412' },
  { initials: 'JV', name: 'Jo Vega', level: 'L2', mfa: 'Not set', last: 'Dec 2', onShift: false, stores: '0412' },
  { initials: 'LS', name: 'Lee Sato', level: 'L4', mfa: 'Passkey', last: 'Dec 12', onShift: false, stores: 'East region' },
  { initials: 'AM', name: 'Ari Mendez', level: 'L1', mfa: 'TOTP', last: 'Dec 13', onShift: false, stores: '0412' },
];

export const DEMO_USER: Record<Clearance, { name: string; initials: string }> = {
  L1: { name: 'Kai Park', initials: 'KP' }, L2: { name: 'Dana Ortiz', initials: 'DO' }, L3: { name: 'Rae Moss', initials: 'RM' }, L4: { name: 'Lee Sato', initials: 'LS' },
  L5: { name: 'Josh King', initials: 'JK' }, LE: { name: 'Ofc. R. Diaz', initials: 'RD' }, AUDITOR: { name: 'Pat Quinn (audit)', initials: 'PQ' },
};

export function demoAudit(now: number): AuditEntry[] {
  return [
    { at: now - 1 * min, actor: 'Dana Ortiz', level: 'L2', action: 'Opened stream', target: 'CAM 07', allowed: true },
    { at: now - 3 * min, actor: 'Kai Park', level: 'L1', action: 'Tried to open Watch Mode', target: 'Incident 2297', allowed: false },
    { at: now - 90 * min, actor: 'Rae Moss', level: 'L3', action: 'Changed level', target: 'Jo Vega to L2', allowed: true },
    { at: now - 213 * min, actor: 'System', level: '—', action: 'Purged incident', target: 'Incident 2291', allowed: true },
    { at: now - 400 * min, actor: 'Lee Sato', level: 'L4', action: 'Signed in (passkey)', target: 'Web console', allowed: true },
  ];
}

export const ADMIN_AREAS: { key: string; title: string; desc: string; min: number; extra?: string; to?: string }[] = [
  { key: 'org', title: 'Organization', desc: 'Company, stores, regions, billing contact, master account transfer', min: 5 },
  { key: 'ads', title: 'Ads', desc: 'Third-party ads on or off for the organization', min: 5 },
  { key: 'delegation', title: 'Delegation', desc: 'Hand surveillance management to named people, optional end date', min: 5 },
  { key: 'users', title: 'Users', desc: 'Invite, set level up to one below yours, suspend, reset MFA', min: 3, to: '/access' },
  { key: 'routing', title: 'Alert routing', desc: 'Who gets each severity by zone and shift, quiet hours, escalation', min: 3, to: '/admin/cameras' },
  { key: 'cameras', title: 'Cameras and coverage', desc: 'Place cameras, aim their beams, auto setup, test an alarm, on-shift roster', min: 3, to: '/admin/cameras' },
  { key: 'map', title: 'Store map', desc: 'Floor plan, camera cones, geofence lines, check-in zones', min: 3, to: '/admin/map' },
  { key: 'devices', title: 'Devices', desc: 'Pair, revoke, rename, battery, staged OTA rollout', min: 3, to: '/admin/devices' },
  { key: 'inventory', title: 'Inventory', desc: 'CSV or Excel upload, items and photos, pallet defaults', min: 3, to: '/admin/devices' },
  { key: 'evidence', title: 'Evidence locker', desc: 'Sealed Stolen bundles, manifest hashes, CAD export', min: 3, to: '/admin/evidence' },
  { key: 'retention', title: 'Privacy and retention', desc: 'Evidence 7 years, temporary footage window, state rules', min: 5, extra: '+ 2nd approver' },
  { key: 'integrations', title: 'Integrations', desc: 'CAD export, police contacts, NVR/VMS, edge video box', min: 4 },
  { key: 'security', title: 'Security policy', desc: 'Session length, MFA methods, IP allow-list, review schedule', min: 5 },
  { key: 'legal', title: 'Legal', desc: 'Terms of Service and Watch Mode disclaimer versions', min: 5 },
];

export const DISCLAIMER_VERSION = 'v1';
export const DISCLAIMER = [
  'Do not approach, follow, stop or confront the person. Your safety comes first. Leave any stop to law enforcement.',
  'Tracking can lose the person or the item. Cameras, Bluetooth, GPS and cellular can be blocked, out of range or delayed. Kinga gives a strong chance of recovery, not a guarantee.',
  'Kinga does not identify people by face and keeps no watchlists. Treat everyone as innocent until a theft is confirmed.',
  'If you mark this a false alarm, the video and tracking for it are deleted. If you mark it Stolen, it is saved as evidence.',
  'Everything you do here is logged.',
];

export const TOS_CLAUSES = [
  'Kinga is a monitoring aid. It gives a strong chance of recovery and identification, not a guarantee, and it does not stop all theft.',
  'Staff must never approach, stop or confront a subject. Any stop is left to law enforcement.',
  'The system is silent on-site. There are no sirens, strobes or sounds, and no setting turns them on.',
  'Kinga uses no facial recognition and keeps no watchlists. Cameras act only on a module alarm, within that one incident.',
  'Footage of a false alarm is deleted. Only an incident a person marks Stolen is kept as evidence.',
  'Everything you do in the app is written to an audit log that nobody can edit.',
];

export const fmtTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export const fmtClock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
export function ago(ms: number, now: number) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}
export function elapsed(ms: number, now: number) {
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
