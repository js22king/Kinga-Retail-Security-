// Typed API client. When VITE_API_URL is set it calls the backend (routes and
// shapes per docs/api.md) and adapts responses into the UI's view models in
// ./types; otherwise it serves the in-memory mock.
import { mock, setMockRole } from './mock';
import { idToken } from '../auth';
import type {
  AnalyticsOverview, CadStatus, Gateway, Handoff, Incident, IncidentAction, IncidentState, InventoryItem, ItemTaken,
  Module, Org, RecoveredAsset, Role, Severity, Store, StoreSettings, UploadPreview, User, UserAudit,
  Custody, EvidenceCase, FeedEvent, FloorPlan, NotificationPrefs, SystemHealth, Camera, CameraList,
} from './types';

const BASE = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, '');
export const usingMock = !BASE;

let orgId = 'org-1';
const storeNames = new Map<string, string>();
let onUnauthorized: () => void = () => {};
export function setSession(s: { orgId?: string; role?: Role; onUnauthorized?: () => void }) {
  if (s.orgId) orgId = s.orgId;
  if (s.role) setMockRole(s.role);
  if (s.onUnauthorized) onUnauthorized = s.onUnauthorized;
}
async function authHeader(): Promise<Record<string, string>> {
  const t = await idToken();
  return t ? { Authorization: `Bearer ${t}` } : {};
}

async function http<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(await authHeader()),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) onUnauthorized();
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const j = await res.json();
      msg = j.error ?? j.message ?? msg;
      if (Array.isArray(j.problems)) msg += ': ' + j.problems.map((p: { moduleId: string; error: string }) => `${p.moduleId} ${p.error}`).join('; ');
    } catch { /* not JSON */ }
    if (res.status === 409 && msg.startsWith('409')) msg = 'Someone else already decided this, or the decision window closed. Refresh to see the latest state.';
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return res.status === 204 ? (undefined as T) : res.json();
}
const get = <T,>(p: string) => http<T>('GET', p);
const post = <T,>(p: string, b?: unknown) => http<T>('POST', p, b ?? {});
const enc = encodeURIComponent;
/** Shared with feature clients (api/spatial.ts). */
export { http, get, post, enc };
const iso = (t?: number | string) => (t === undefined ? undefined : typeof t === 'number' ? new Date(t).toISOString() : t);
const store = (id: string) => storeNames.get(id) ?? id;
const months = (days?: number) => (days === undefined ? 0 : Math.round(days / 30.4));

/* ------------------------------ adapters ------------------------------ */
// Backend shapes are typed loosely here on purpose: only fields the UI reads.
/* eslint-disable @typescript-eslint/no-explicit-any */
const STATE: Record<string, IncidentState> = { OPEN: 'open', TRACKING: 'tracking', STOLEN: 'stolen', RECOVERED: 'recovered', CLOSED: 'closed', PURGED: 'expired' };

/** Severity rule from docs/api.md. */
function severityOf(b: any): Severity {
  if (b.state === 'STOLEN') return 'critical';
  const premiumOffsite = b.trigger?.eventType === 'left_zone' && (b.modules ?? []).some((m: any) => m.tier === 'premium');
  if (premiumOffsite || (b.items?.length ?? 0) >= 3) return 'high';
  if (b.likelyDeadBattery) return 'low';
  return b.severity ?? 'medium';
}

function toIncident(b: any): Incident {
  const first = b.items?.[0];
  const tier = (b.modules ?? []).some((m: any) => m.tier === 'premium') ? 'premium' : 'standard';
  return {
    id: b.incidentId,
    storeId: b.storeId,
    storeName: store(b.storeId),
    zone: b.trigger?.zone ?? '—',
    displayId: first?.displayId,
    moduleId: first?.moduleId ?? b.trigger?.sourceId ?? '—',
    tier,
    trigger: b.trigger?.eventType ?? 'tamper',
    severity: severityOf(b),
    state: STATE[b.state] ?? 'open',
    acknowledged: b.acknowledged ?? (!b.waitingForDecision || b.state !== 'OPEN'),
    openedAt: iso(b.openedAt)!,
    decisionDeadline: iso(b.decisionDeadline),
    likelyDeadBattery: b.likelyDeadBattery,
    item: first?.description ? { sku: first.sku ?? '', description: first.description, unitPrice: first.unitPrice } : undefined,
    prefillItemsTaken: b.prefillItemsTaken,
    track: b.track?.map((f: any) => ({ lat: f.lat, lng: f.lon ?? f.lng, ts: iso(f.ts)!, speedKph: f.speedMps ? Math.round(f.speedMps * 3.6) : undefined })),
    liveShareUrl: b.liveShareUrl,
    allowedActions: b.allowedActions,
  };
}

function toModule(b: any, storeId: string): Module {
  return {
    id: b.moduleId,
    tier: b.tier,
    storeId,
    zone: b.zone ?? b.displayId ?? '—',
    status: b.inIncident ? 'tracking' : b.armed ? 'armed' : b.lastHeartbeatAt ? 'available' : 'inactive',
    batteryPct: b.batteryPct ?? 0,
    batteryVoltage: b.battery?.voltage ?? b.batteryVoltage,
    signalDbm: b.rssi ?? b.signalDbm,
    gatewayId: b.gatewayId,
    lifeLeftMonths: months(b.estimatedLifeDays),
    lastHeartbeat: iso(b.lastHeartbeatAt) ?? new Date(0).toISOString(),
    assignment: b.assigned ? { sku: b.assignment?.sku ?? '', description: b.item?.description ?? b.assignment?.description ?? 'Assigned item', assignedBy: b.assignment?.assignedBy ?? '', startedAt: iso(b.assignment?.startedAt) ?? '' } : undefined,
  };
}

const ROLE_GROUPS: Record<Role, string[]> = {
  administrator: ['org_admin'],
  regional_manager: ['regional_manager'],
  store_operator: ['store_manager', 'staff', 'monitor'],
};
function roleOf(groups: string[]): Role {
  if (groups.some((g) => g === 'org_admin' || g === 'platform_admin')) return 'administrator';
  if (groups.includes('regional_manager')) return 'regional_manager';
  return 'store_operator';
}
function toUser(b: any): User {
  return {
    id: b.username, name: b.name ?? b.email ?? b.username, email: b.email ?? '', role: roleOf(b.roles ?? []), groups: b.roles,
    storeIds: b.stores ?? [], active: b.enabled !== false, lastLogin: iso(b.lastModified),
  };
}
const CAD: Record<string, CadStatus> = { pending_integration: 'pending_integration', sent: 'sent', acknowledged: 'acknowledged' };
const itemsText = (items: ItemTaken[] = []) => items.map((i) => (i.quantity > 1 ? `${i.description} ×${i.quantity}` : i.description)).join(', ') || 'Unlinked module';

/** Fans out a store-scoped GET across stores and merges the lists. */
async function acrossStores<T>(storeIds: string[], path: (s: string) => string, pick: (body: any, storeId: string) => T[]): Promise<T[]> {
  const lists = await Promise.all(storeIds.map(async (s) => pick(await get<any>(path(s)), s)));
  return lists.flat();
}

/* ------------------------------ API ------------------------------ */
export interface Me { sub: string; orgId: string | null; roles: string[]; stores: string[] }

export const api = {
  me: (): Promise<Me> => get('/me'),
  disclaimer: (): Promise<{ version: string; text: string }> =>
    usingMock ? Promise.resolve({ version: 'demo', text: '' }) : fetch(`${BASE}/legal/disclaimer`).then((r) => r.json()),
  incidents: (storeIds: string[]): Promise<Incident[]> =>
    usingMock ? mock.incidents() : acrossStores(storeIds, (s) => `/stores/${enc(s)}/incidents`, (b) => b.incidents.map(toIncident)),
  incident: async (id: string): Promise<Incident | null> => (usingMock ? mock.incident(id) : toIncident(await get(`/incidents/${enc(id)}`))),
  /** Monitor acknowledgement (POST /incidents/{id}/acknowledge). */
  acknowledge: async (id: string): Promise<Incident | null> => {
    if (usingMock) return mock.acknowledge(id);
    await post(`/incidents/${enc(id)}/acknowledge`);
    return api.incident(id);
  },
  incidentAction: async (id: string, action: IncidentAction, body?: { reason?: string; itemsTaken?: ItemTaken[]; note?: string }): Promise<Incident | null> => {
    if (usingMock) return mock.incidentAction(id, action, body);
    await post(`/incidents/${enc(id)}/actions`, { action, ...body });
    return api.incident(id); // 202: re-read the incident for the new state and allowed actions
  },

  modules: (storeIds: string[]): Promise<Module[]> =>
    usingMock ? mock.modules() : acrossStores(storeIds, (s) => `/stores/${enc(s)}/modules`, (b, s) => b.modules.map((m: any) => toModule(m, s))),
  /** Looks a scanned module up in the store's list (there is no single-module GET). */
  module: async (storeId: string, id: string): Promise<Module | null> => {
    if (usingMock) return mock.module(id);
    const all = await api.modules([storeId]);
    return all.find((m) => m.id.toLowerCase() === id.toLowerCase()) ?? null;
  },
  assign: async (storeId: string, moduleId: string, sku: string | null): Promise<void> => {
    if (usingMock) { await mock.assign(moduleId, sku ?? ''); return; }
    await post(`/stores/${enc(storeId)}/modules/${enc(moduleId)}/assign`, { sku });
  },
  release: async (storeId: string, moduleId: string): Promise<void> => {
    if (usingMock) { await mock.release(moduleId); return; }
    await post(`/stores/${enc(storeId)}/modules/${enc(moduleId)}/release`);
  },
  pallet: async (storeId: string, sku: string, moduleIds: string[]): Promise<{ count: number; label?: string }> => {
    if (usingMock) { const r = await mock.pallet(sku, moduleIds); return { count: r.assigned }; }
    return post(`/stores/${enc(storeId)}/pallets`, { sku, moduleIds });
  },

  inventory: async (storeId: string, q: string): Promise<InventoryItem[]> =>
    usingMock ? mock.inventory(q) : (await get<{ items: InventoryItem[] }>(`/stores/${enc(storeId)}/inventory?q=${enc(q)}`)).items,
  barcode: async (storeId: string, upc: string): Promise<InventoryItem | null> => {
    if (usingMock) return mock.barcode(upc);
    try { return (await get<{ items: InventoryItem[] }>(`/stores/${enc(storeId)}/inventory/barcode/${enc(upc)}`)).items[0] ?? null; }
    catch { return null; }
  },
  /** Upload flow: get a pre-signed URL, PUT the file, then poll until the preview is ready. */
  async uploadInventory(storeId: string, file: File): Promise<UploadPreview> {
    if (usingMock) return mock.uploadInventory(file);
    const { uploadId, uploadUrl, headers } = await post<{ uploadId: string; uploadUrl: string; headers?: Record<string, string> }>(
      `/stores/${enc(storeId)}/inventory/uploads`, { fileName: file.name });
    const put = await fetch(uploadUrl, { method: 'PUT', body: file, headers });
    if (!put.ok) throw new Error(`Upload failed (${put.status})`);
    for (let i = 0; i < 60; i++) {
      const r = await get<any>(`/stores/${enc(storeId)}/inventory/uploads/${enc(uploadId)}`);
      if (r.status === 'FAILED') throw new Error(r.error ?? 'Could not read the file');
      if (r.status === 'PREVIEW') {
        const sm = r.summary ?? {};
        return {
          uploadId, newRows: sm.created ?? 0, changedRows: sm.changed ?? 0, inactivated: sm.deactivated ?? 0,
          rejectedRows: (r.preview?.rejected ?? []).map((x: any) => ({ row: x.row ?? x.line, reason: x.reason ?? x.error })),
        };
      }
      await new Promise((res) => setTimeout(res, 1000));
    }
    throw new Error('The file is still being processed. Try again in a minute.');
  },
  applyUpload: (storeId: string, uploadId: string) =>
    usingMock ? mock.commitUpload(uploadId) : post(`/stores/${enc(storeId)}/inventory/uploads/${enc(uploadId)}/apply`),

  orgs: (): Promise<Org[]> => (usingMock ? mock.orgs() : get<any>('/orgs').then((b) => b.orgs ?? b)),
  stores: async (): Promise<Store[]> => {
    const list: Store[] = usingMock ? await mock.stores()
      : ((await get<any>(`/orgs/${enc(orgId)}/stores`)).stores ?? []).map((s: any) => ({ id: s.storeId, orgId, name: s.name, region: s.region, address: s.address ?? '', modules: s.moduleCount ?? 0 }));
    list.forEach((s) => storeNames.set(s.id, s.name));
    return list;
  },
  users: async (): Promise<User[]> => (usingMock ? mock.users() : (await api.userAudit()).users),
  saveUser: async (u: User): Promise<void> => {
    if (usingMock) { await mock.saveUser(u); return; }
    // Keep any extra groups (monitor, security_admin) the user already has.
    const extra = (u.groups ?? []).filter((g) => !Object.values(ROLE_GROUPS).flat().includes(g) && g !== 'platform_admin');
    await http('PUT', `/orgs/${enc(orgId)}/users/${enc(u.id)}/access`, { roles: u.active ? [...ROLE_GROUPS[u.role].slice(0, 1), ...extra] : [], stores: u.storeIds });
  },
  storeSettings: async (storeId: string): Promise<StoreSettings> =>
    usingMock ? mock.storeSettings(storeId) : (await get<any>(`/stores/${enc(storeId)}`)).settings,
  saveStoreSettings: async (storeId: string, s: StoreSettings): Promise<StoreSettings> =>
    usingMock ? mock.saveStoreSettings(storeId, s) : (await http<any>('PATCH', `/stores/${enc(storeId)}`, { settings: s })).settings ?? s,

  overview: async (): Promise<AnalyticsOverview> => {
    if (usingMock) return mock.overview();
    const b = await get<any>(`/orgs/${enc(orgId)}/analytics/overview?days=30`);
    const inc = b.incidents, fa = b.falseAlarms, mods = b.health.modules;
    const byType = inc.activeUnacknowledgedByType ?? {};
    return {
      activeTamperAlerts: (byType.tamper ?? 0) + (byType.perimeter ?? 0) + (byType.perimeter_breach ?? 0) || inc.activeUnacknowledged,
      unacknowledged: inc.activeUnacknowledged,
      bySeverity: { low: 0, medium: 0, high: 0, critical: 0, ...inc.bySeverity },
      temporaryIncidents: inc.temporary,
      verifiedTheft: inc.verifiedTheft,
      modules: { total: mods.total, active: mods.active, inactive: mods.inactive, offline: mods.offline, inIncident: mods.inIncident, byTier: mods.byTier },
      falseAlarms: { rate: fa.falseAlarmRate, falseAlarms: fa.falseAlarms, noTheft: fa.noTheft, timedOut: fa.timedOut, verifiedTheft: fa.verifiedTheft, trend: fa.trend },
      lowBattery: (b.health.lowBattery ?? []).map((m: any) => ({ moduleId: m.moduleId, storeId: m.storeId, batteryPct: m.batteryPct, lifeLeftMonths: m.estimatedLifeDays !== undefined ? months(m.estimatedLifeDays) : undefined, displayId: m.displayId })),
      updatedAt: new Date().toISOString(),
    };
  },
  handoffs: async (): Promise<Handoff[]> => {
    if (usingMock) return mock.handoffs();
    const b = await get<any>(`/orgs/${enc(orgId)}/analytics/handoffs`);
    return b.handoffs.map((h: any) => ({
      incidentId: h.incidentId, storeId: h.storeId, storeName: store(h.storeId), committedAt: iso(h.committedAt),
      cadStatus: CAD[h.cadStatus] ?? 'pending_integration', liveTracking: h.liveTracking, items: itemsText(h.itemsTaken),
    }));
  },
  recovered: async (): Promise<RecoveredAsset[]> => {
    if (usingMock) return mock.recovered();
    const b = await get<any>(`/orgs/${enc(orgId)}/analytics/recovered?days=90`);
    return b.rows.map((r: any) => ({ incidentId: r.incidentId, storeName: store(r.storeId), item: itemsText(r.items), value: r.value, recoveredAt: iso(r.recoveredAt) }));
  },
  gateways: async (): Promise<Gateway[]> => {
    if (usingMock) return mock.gateways();
    const b = await get<any>(`/orgs/${enc(orgId)}/analytics/mesh`);
    return b.nodes.map((n: any) => ({
      id: n.gatewayId, storeName: store(n.storeId ?? ''), zone: n.zone, quality: n.quality, uplink: n.uplink,
      packetLossPct: n.packetLossAvgPct, modulesSeen: n.modulesInRange, isolated: n.isolated,
    }));
  },
  userAudit: async (): Promise<UserAudit> => {
    if (usingMock) return mock.userAudit();
    const b = await get<any>(`/orgs/${enc(orgId)}/analytics/users`);
    const users: User[] = b.users.map(toUser);
    const flags = [
      ...users.filter((u) => u.active && u.role !== 'administrator' && u.storeIds.length === 0).map((u) => ({ userId: u.id, issue: 'No stores assigned' })),
      ...users.filter((u) => u.active && u.role === 'store_operator' && u.storeIds.length > 3).map((u) => ({ userId: u.id, issue: 'Operator with access to many stores' })),
    ];
    return {
      counts: { administrator: b.summary.administrators, regional_manager: b.summary.regionalManagers, store_operator: b.summary.storeOperators },
      disabled: b.summary.disabled,
      users,
      flags,
    };
  },

  /* ---- Routes from the backend's second PR (store map, feed, CAD, custody). ---- */
  /** GET /stores/{id}/cameras (backend PR 9). A 404 (route not deployed yet) reports the feed as unavailable. */
  cameras: async (storeIds: string[]): Promise<CameraList> => {
    if (usingMock) return mock.cameras();
    try {
      const cameras = await acrossStores<Camera>(storeIds, (s) => `/stores/${enc(s)}/cameras`, (b, s) => (b.cameras ?? []).map((c: any) => ({
        id: c.cameraId ?? c.id, name: c.name ?? c.cameraId, storeId: s, storeName: store(s), zone: c.zone ?? '',
        status: c.status === 'live' || c.status === 'offline' ? c.status : 'dormant', incidentId: c.incidentId, hlsUrl: c.hlsUrl, expiresAt: iso(c.expiresAt),
      })));
      return { cameras, available: true };
    } catch (e) {
      if ([403, 404].includes((e as { status?: number }).status ?? 0)) return { cameras: [], available: false };
      throw e;
    }
  },
  feed: async (storeIds: string[]): Promise<FeedEvent[]> => {
    if (usingMock) return mock.feed();
    const since = Date.now() - 6 * 3600_000;
    const all = await acrossStores<FeedEvent>(storeIds, (s) => `/stores/${enc(s)}/feed?since=${since}`, (b, s) => b.events.map((e: any, k: number) => ({
      id: `${s}-${e.at}-${k}`, ts: iso(e.at)!, storeName: store(s), kind: FEED_KIND[e.type] ?? 'gateway', text: e.summary,
      incidentId: typeof e.ref === 'string' && e.ref.startsWith('INC') ? e.ref : e.ref?.incidentId, moduleId: e.ref?.moduleId,
    })));
    return all.sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 40);
  },
  floorPlan: async (storeId: string): Promise<FloorPlan> => {
    if (usingMock) return mock.floorPlan(storeId);
    const b = await get<any>(`/stores/${enc(storeId)}/map`);
    // Backend plans are in metres; scale to ~1000 plan units so marks keep their size.
    const wM = b.floorPlan?.widthM ?? 100, hM = b.floorPlan?.heightM ?? 60, k = 1000 / wM;
    const P = (v: number) => Math.round(v * k);
    const perimeter: [number, number][] = (b.floorPlan?.perimeter ?? [{ x: 0, y: 0 }, { x: wM, y: 0 }, { x: wM, y: hM }, { x: 0, y: hM }]).map((p: any) => [P(p.x), P(p.y)]);
    return {
      storeId, width: P(wM), height: P(hM), zones: [], perimeter, exits: [],
      entrance: { x: perimeter[0][0], y: perimeter[0][1] },
      gateways: b.gateways.filter((g: any) => g.placed).map((g: any) => ({ id: g.label ?? g.gatewayId, x: P(g.x), y: P(g.y), online: g.quality !== 'offline', rangeM: P(15) })),
      modules: b.modules.filter((m: any) => m.position).map((m: any) => ({
        moduleId: m.moduleId, x: P(m.position.x), y: P(m.position.y), accuracy: Math.round(m.position.accuracyM ?? 5), zone: m.position.zone ?? '',
        status: m.inIncident ? 'tracking' : m.armed ? 'armed' : 'available', description: m.item?.description, sku: m.item?.sku,
      })),
    };
  },
  /** Asset finder: returns plan module IDs whose item matches. */
  locate: async (storeId: string, q: string): Promise<{ moduleId: string; description?: string; sku?: string }[]> => {
    if (usingMock) {
      const plan = await mock.floorPlan(storeId);
      const s = q.toLowerCase();
      return plan.modules.filter((m) => `${m.moduleId} ${m.sku ?? ''} ${m.description ?? ''}`.toLowerCase().includes(s));
    }
    const b = await get<any>(`/stores/${enc(storeId)}/locate?q=${enc(q)}`);
    return b.results.flatMap((r: any) => r.modules.map((m: any) => ({ moduleId: m.moduleId, description: r.description, sku: r.sku })));
  },
  /** Evidence locker: committed cases (GET /orgs/{orgId}/evidence). */
  evidence: async (): Promise<EvidenceCase[]> => {
    if (usingMock) return mock.evidence();
    const b = await get<any>(`/orgs/${enc(orgId)}/evidence`);
    return (b.cases ?? []).map((c: any) => ({
      incidentId: c.incidentId, storeName: c.storeName ?? store(c.storeId), committedAt: iso(c.committedAt) ?? iso(c.openedAt) ?? '',
      items: itemsText(c.items), value: (c.items ?? []).reduce((s: number, i: ItemTaken) => s + (i.unitPrice ?? 0) * i.quantity, 0),
      moduleId: c.moduleIds?.join(', '), clips: c.evidenceClips, stills: c.evidenceFiles !== undefined && c.evidenceClips !== undefined ? Math.max(0, c.evidenceFiles - c.evidenceClips) : undefined,
      manifestSha256: c.manifestDigest, retentionUntil: iso(c.retainUntil), cadStatus: CAD[c.cadStatus] ?? 'pending_integration',
    }));
  },
  custody: async (incidentId: string): Promise<Custody> => {
    if (usingMock) return mock.custody(incidentId);
    const b = await get<any>(`/incidents/${enc(incidentId)}/custody`);
    return { verified: b.verified, entries: b.entries.map((e: any) => ({ ts: iso(e.at ?? e.ts)!, actor: e.actor, action: e.action, to: e.to ?? e.agency })) };
  },
  /** CAD export package, from GET /incidents/{id}/cad?format=eido|text. */
  cadExport: async (incidentId: string, format: 'eido' | 'text'): Promise<Blob> => {
    if (usingMock) return mock.cadExport(incidentId, format);
    const res = await fetch(`${BASE}/incidents/${enc(incidentId)}/cad?format=${format}`, { headers: await authHeader() });
    if (!res.ok) throw new Error(`CAD export failed (${res.status})`);
    return res.blob();
  },
  /** System health: derived from the overview; buffer days from store settings (no live edge-box health yet). */
  health: async (storeIds: string[]): Promise<SystemHealth> => {
    if (usingMock) return mock.health();
    const b = await get<any>(`/orgs/${enc(orgId)}/analytics/overview?days=7`);
    const m = b.health.modules, g = b.health.gateways;
    const modPct = m.total ? Math.round(((m.total - m.offline) / m.total) * 100) : 100;
    const gwPct = g.total ? Math.round(((g.total - (g.signal?.offline ?? 0)) / g.total) * 100) : 100;
    const firstStore = storeIds[0] ? await get<any>(`/stores/${enc(storeIds[0])}`).catch(() => null) : null;
    return { score: Math.round(modPct * 0.6 + gwPct * 0.4), modulesOnlinePct: modPct, gatewaysOnlinePct: gwPct, buffer: { days: firstStore?.settings?.videoBufferDays ?? 7, storesTotal: storeIds.length } };
  },
  /** GET/PUT /me/preferences; minimum severity stays on this device (no backend field). */
  prefs: async (): Promise<NotificationPrefs> => {
    if (usingMock) return mock.prefs();
    const b = await get<any>('/me/preferences');
    const ch: string[] = b.incidentAlerts ?? [];
    return {
      push: ch.includes('push'), sms: ch.includes('sms'), email: ch.includes('email'),
      batteryAlerts: (b.batteryAlerts ?? []).length > 0, dailyDigest: !!b.dailyDigest, quietHours: !!b.quietHours,
      minSeverity: (localStorage.getItem('kinga-min-severity') as Severity) || 'low',
    };
  },
  savePrefs: async (p: NotificationPrefs): Promise<NotificationPrefs> => {
    if (usingMock) return mock.savePrefs(p);
    localStorage.setItem('kinga-min-severity', p.minSeverity);
    const channels = (['push', 'sms', 'email'] as const).filter((c) => p[c]);
    await http('PUT', '/me/preferences', {
      incidentAlerts: channels,
      batteryAlerts: p.batteryAlerts ? (channels.length ? channels : ['push']) : [],
      dailyDigest: p.dailyDigest,
      quietHours: p.quietHours ? { start: '22:00', end: '06:00', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } : null,
    });
    return p;
  },
};

const FEED_KIND: Record<string, FeedEvent['kind']> = {
  tamper: 'tamper', left_zone: 'left_zone', perimeter: 'perimeter', perimeter_breach: 'perimeter', heartbeat_lost: 'heartbeat_lost',
  released: 'released', module_released: 'released', armed: 'armed', module_assigned: 'armed', battery_low: 'battery_low', gateway: 'gateway', decision: 'decision',
};
