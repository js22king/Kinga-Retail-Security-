// Camera map, AI tracking, alert roster and multi-viewer. Backend routes per docs/api.md
// ("Camera map, tracking and alert roster"); without VITE_API_URL a mock store is served.
import { get, http, post, enc, usingMock } from './client';
import {
  autoSetup, beamPolygon, camerasForTrigger, coverageReport, deriveZoneLinks, resolveTiles,
  type CameraMap, type CameraPlacement, type CameraSource, type FloorPoint, type Layout, type MapZone, type SpatialCamera, type SubjectTrack, type Tile, type ViewMode,
} from '../domain';

export interface MapCamera extends SpatialCamera {
  name: string;
  hasStream: boolean;
  owner?: string;
  coveredZones: string[];
  neighbours: { cameraId: string; gapM: number }[];
}
export interface CoverageRow { zoneId: string; name: string; kind: string; coveredPct: number; overlapPct: number; cameraIds: string[] }
export interface CameraMapView { storeId: string; widthM: number; heightM: number; zones: MapZone[]; walls: CameraMap['walls']; cameras: MapCamera[]; coverage: CoverageRow[] }
export interface AutoSetupView { applied: boolean; suggestions: { cameraId: string; placement: CameraPlacement; zoneIds: string[]; gain: number }[]; coverage: CoverageRow[]; gaps: { zoneId: string; name: string; coveredPct: number; suggestedPoint: FloorPoint }[] }
export interface CameraPick { cameraId: string; score: number; why: string }
export interface Shift { shiftId: string; sub: string; displayName?: string; days: number[]; start: string; end: string }
export interface OnDuty { sub: string; displayName?: string; tier: 0 | 1 | 2; delivery: string[]; reason: string; notifyAfterS: number; canView: boolean }
export type PublicTrack = Omit<SubjectTrack, 'signature'>;
export interface TrackView {
  incidentId: string;
  state: string;
  track: PublicTrack | null;
  vehicle: { detectionId: string; cameraId: string; at: number; plate?: string } | null;
  widthM: number;
  heightM: number;
  zones: MapZone[];
  walls: CameraMap['walls'];
  cameras: { cameraId: string; name: string; source: CameraSource; placement: CameraPlacement | null }[];
}
export interface ViewerState { viewerId: string; mode: ViewMode; layout: Layout; pinnedCameraId?: string; replayFrom?: number }
export interface ViewerTile extends Tile { name: string; source: CameraSource; hlsUrl?: string; status: 'live' | 'offline' }
export interface OtherViewer { viewerId: string; sub: string; mode: ViewMode; layout: Layout; replaying: boolean; you: boolean }

/* ---------------------------------- mock ---------------------------------- */
const rect = (x: number, y: number, w: number, h: number) => [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
const W = 50, H = 30;
const mockMaps = new Map<string, { map: CameraMap; cameras: MapCamera[]; shifts: Shift[] }>();
function mockStore(storeId: string) {
  let s = mockMaps.get(storeId);
  if (s) return s;
  const map: CameraMap = {
    zones: [
      { zoneId: 'lot', name: 'Parking lot', kind: 'parking', polygon: rect(-24, 0, 22, 30) },
      { zoneId: 'entry', name: 'Entrance', kind: 'entrance', polygon: rect(0, 10, 7, 10) },
      { zoneId: 'checkout', name: 'Checkout', kind: 'sales', polygon: rect(7, 18, 18, 10) },
      { zoneId: 'floor-a', name: 'Sales floor A', kind: 'sales', polygon: rect(7, 2, 18, 15) },
      { zoneId: 'elec', name: 'Electronics', kind: 'sales', polygon: rect(26, 2, 14, 26) },
      { zoneId: 'stock', name: 'Stockroom', kind: 'stockroom', polygon: rect(41, 2, 9, 16) },
      { zoneId: 'exit', name: 'Exit portal', kind: 'exit', polygon: rect(0, 21, 4, 7), warnDistanceM: 4 },
      { zoneId: 'loading', name: 'Loading door', kind: 'restricted', polygon: rect(44, 22, 6, 6), warnDistanceM: 3 },
    ],
    walls: [{ a: { x: 41, y: 2 }, b: { x: 41, y: 14 } }, { a: { x: 41, y: 18 }, b: { x: 50, y: 18 } }],
  };
  const cam = (cameraId: string, name: string, placement: CameraPlacement | undefined, extra: Partial<MapCamera> = {}): MapCamera =>
    ({ cameraId, name, placement, hasStream: true, coveredZones: [], neighbours: [], source: 'store', ...extra });
  const cameras = [
    cam('CAM-01', 'Front door', { x: 2, y: 15, headingDeg: 90, fovDeg: 110, rangeM: 14, setBy: 'manual' }),
    cam('CAM-02', 'Checkout dome', { x: 16, y: 23, headingDeg: 0, fovDeg: 360, rangeM: 8, setBy: 'manual' }),
    cam('CAM-03', 'Aisle A', { x: 8, y: 3, headingDeg: 120, fovDeg: 90, rangeM: 18 }),
    cam('CAM-04', 'Electronics wall', { x: 39, y: 15, headingDeg: 270, fovDeg: 100, rangeM: 16, setBy: 'manual' }),
    cam('CAM-05', 'Stockroom', { x: 49, y: 3, headingDeg: 220, fovDeg: 90, rangeM: 12 }),
    cam('CAM-06', 'Lot pole (landlord)', { x: -3, y: 15, headingDeg: 270, fovDeg: 120, rangeM: 25 }, { source: 'owner', owner: 'Riverside Plaza LLC' }),
    cam('CAM-07', 'Neighbour storefront', { x: -20, y: 2, headingDeg: 150, fovDeg: 80, rangeM: 15 }, { source: 'third_party', owner: 'Corner Pharmacy', shareConsent: true }),
    cam('CAM-08', 'Loading bay', undefined),
  ];
  s = { map, cameras, shifts: [
    { shiftId: 'm1', sub: 'mon-day', displayName: 'R. Patel (monitor)', days: [1, 2, 3, 4, 5], start: '08:00', end: '16:00' },
    { shiftId: 'm2', sub: 'mon-eve', displayName: 'D. Okafor (monitor)', days: [0, 1, 2, 3, 4, 5, 6], start: '16:00', end: '00:00' },
    { shiftId: 's1', sub: 'floor-1', displayName: 'J. Ortiz (floor staff)', days: [1, 2, 3, 4, 5, 6], start: '09:00', end: '17:00' },
  ] };
  mockMaps.set(storeId, s);
  return s;
}
function mockView(storeId: string): CameraMapView {
  const s = mockStore(storeId);
  const links = deriveZoneLinks(s.cameras, s.map);
  return {
    storeId, widthM: W, heightM: H, zones: s.map.zones, walls: s.map.walls,
    cameras: s.cameras.map((c) => ({ ...c, coveredZones: links.get(c.cameraId) ?? [] })),
    coverage: coverageReport(s.cameras, s.map),
  };
}
const wait = <T,>(v: T) => new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), 120));

/** A subject walking from the lot to Electronics and back towards the exit, generated around the incident time. */
function mockTrack(incidentId: string, storeId: string, openedAt: number): SubjectTrack {
  const pt = (id: string, cameraId: string, dt: number, x: number, y: number, zoneId: string) => ({ detectionId: id, cameraId, at: openedAt + dt, position: { x, y }, zoneId, similarity: 0.9 });
  const backward = [
    pt('b1', 'CAM-06', -260_000, -12, 18, 'lot'), pt('b2', 'CAM-06', -240_000, -4, 16, 'lot'), pt('b3', 'CAM-01', -225_000, 3, 15, 'entry'),
    pt('b4', 'CAM-03', -190_000, 12, 9, 'floor-a'), pt('b5', 'CAM-04', -120_000, 30, 12, 'elec'), pt('b6', 'CAM-04', -30_000, 33, 15, 'elec'),
  ];
  const elapsed = Math.max(0, Date.now() - openedAt);
  const live = [
    pt('f0', 'CAM-04', 1000, 33, 15, 'elec'), pt('f1', 'CAM-04', 15_000, 28, 20, 'elec'), pt('f2', 'CAM-02', 30_000, 20, 22, 'checkout'),
    pt('f3', 'CAM-02', 45_000, 12, 24, 'checkout'), pt('f4', 'CAM-01', 60_000, 6, 23, 'entry'), pt('f5', 'CAM-01', 75_000, 3, 24, 'exit'),
  ].filter((p) => p.at - openedAt <= Math.max(elapsed, 46_000));
  const last = live[live.length - 1]!;
  return {
    incidentId, storeId, status: 'locked', triggerAt: openedAt, triggerCameraIds: ['CAM-04'], lockedAt: openedAt + 1000,
    forward: live, backward, primaryCameraId: last.cameraId, primarySince: last.at,
    watchCameraIds: last.cameraId === 'CAM-01' ? ['CAM-01', 'CAM-06', 'CAM-02'] : ['CAM-02', 'CAM-01', 'CAM-04'],
    entry: { at: backward[0]!.at, cameraId: 'CAM-06', zoneId: 'lot', kind: 'parking' },
    vehicle: { detectionId: 'v1', cameraId: 'CAM-06', at: openedAt - 280_000 },
    keyframes: [{ detectionId: 'b3', cameraId: 'CAM-01', at: openedAt - 225_000, kind: 'face', quality: 0.92 }, { detectionId: 'v1', cameraId: 'CAM-06', at: openedAt - 280_000, kind: 'vehicle', quality: 0.8 }],
    fenceAlerts: live.some((p) => p.zoneId === 'exit') ? ['exit:approaching', 'exit:inside'] : live.length >= 5 ? ['exit:approaching'] : [],
    lastSeenAt: last.at, updatedAt: last.at, version: live.length,
  };
}
const mockViewers = new Map<string, ViewerState & { incidentId: string }>();
function mockTiles(incidentId: string, v: ViewerState, openedAt: number, storeId: string): ViewerTile[] {
  const s = mockStore(storeId);
  const track = mockTrack(incidentId, storeId, openedAt);
  const ok = new Set(s.cameras.filter((c) => c.hasStream && (c.source !== 'third_party' || c.shareConsent)).map((c) => c.cameraId));
  return resolveTiles(track, v, ok).map((t) => {
    const c = s.cameras.find((x) => x.cameraId === t.cameraId)!;
    return { ...t, name: c.name, source: c.source ?? 'store', status: 'live' as const };
  });
}

/* --------------------------------- client --------------------------------- */
const fromBackendMap = (b: any): CameraMapView => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  storeId: b.storeId, widthM: b.floorPlan?.widthM ?? 50, heightM: b.floorPlan?.heightM ?? 30, zones: b.zones, walls: b.walls,
  cameras: b.cameras.map((c: any) => ({ ...c, placement: c.placement ?? undefined })), // eslint-disable-line @typescript-eslint/no-explicit-any
  coverage: b.coverage,
});

export const spatialApi = {
  cameraMap: async (storeId: string): Promise<CameraMapView> => (usingMock ? wait(mockView(storeId)) : fromBackendMap(await get(`/stores/${enc(storeId)}/camera-map`))),

  saveZones: async (storeId: string, map: CameraMap): Promise<void> => {
    if (usingMock) { mockStore(storeId).map = structuredClone(map); return; }
    await http('PUT', `/stores/${enc(storeId)}/camera-map`, map);
  },

  placeCamera: async (storeId: string, cameraId: string, placement: CameraPlacement | null, extra: { source?: CameraSource; shareConsent?: boolean } = {}): Promise<void> => {
    if (usingMock) {
      const c = mockStore(storeId).cameras.find((x) => x.cameraId === cameraId)!;
      c.placement = placement ? { ...placement, setBy: 'manual' } : undefined;
      Object.assign(c, extra);
      return;
    }
    await http('PUT', `/stores/${enc(storeId)}/cameras/${enc(cameraId)}/placement`, { placement, ...extra });
  },

  autoSetup: async (storeId: string, apply: boolean): Promise<AutoSetupView> => {
    if (usingMock) {
      const s = mockStore(storeId);
      const r = autoSetup(s.cameras, s.map);
      if (apply) for (const sug of r.suggestions) s.cameras.find((c) => c.cameraId === sug.cameraId)!.placement = sug.placement;
      return wait({ applied: apply, ...r });
    }
    return post(`/stores/${enc(storeId)}/camera-map/auto-setup`, { apply });
  },

  resolve: async (storeId: string, zone: string): Promise<CameraPick[]> => {
    if (usingMock) { const s = mockStore(storeId); return wait(camerasForTrigger(s.cameras, s.map, { zone })); }
    return (await post<{ cameras: CameraPick[] }>(`/stores/${enc(storeId)}/camera-map/resolve`, { zone })).cameras;
  },

  shifts: async (storeId: string): Promise<Shift[]> => (usingMock ? wait(mockStore(storeId).shifts) : (await get<{ shifts: Shift[] }>(`/stores/${enc(storeId)}/shifts`)).shifts),

  saveShifts: async (storeId: string, shifts: Shift[]): Promise<void> => {
    if (usingMock) { mockStore(storeId).shifts = structuredClone(shifts); return; }
    await http('PUT', `/stores/${enc(storeId)}/shifts`, { shifts });
  },

  onDuty: async (storeId: string): Promise<OnDuty[]> => {
    if (usingMock) {
      const day = new Date().getDay(), m = new Date().getHours() * 60 + new Date().getMinutes();
      const on = (s: Shift) => { const a = +s.start.slice(0, 2) * 60 + +s.start.slice(3), b = +s.end.slice(0, 2) * 60 + +s.end.slice(3); return b > a ? s.days.includes(day) && m >= a && m < b : (s.days.includes(day) && m >= a) || (s.days.includes((day + 6) % 7) && m < b); };
      const shifted = mockStore(storeId).shifts.filter(on);
      return wait<OnDuty[]>([
        { sub: 'you', displayName: 'You (console open)', tier: 0, delivery: ['console_popup', 'push'], reason: 'watching', notifyAfterS: 0, canView: true },
        ...shifted.map((s): OnDuty => s.sub.startsWith('floor')
          ? { sub: s.sub, displayName: s.displayName, tier: 0, delivery: ['keep_distance'], reason: 'on_shift', notifyAfterS: 0, canView: false }
          : { sub: s.sub, displayName: s.displayName, tier: 0, delivery: ['push'], reason: 'on_shift', notifyAfterS: 0, canView: true }),
        { sub: 'mgr', displayName: 'A. Chen (store manager)', tier: 1, delivery: ['push'], reason: 'escalation', notifyAfterS: 60, canView: true },
        { sub: 'admin', displayName: 'Org admins', tier: 2, delivery: ['push'], reason: 'escalation', notifyAfterS: 120, canView: true },
      ]);
    }
    return (await get<{ recipients: OnDuty[] }>(`/stores/${enc(storeId)}/on-duty`)).recipients;
  },

  track: async (incidentId: string, ctx: { storeId: string; openedAt: string }): Promise<TrackView> => {
    if (usingMock) {
      const s = mockStore(ctx.storeId);
      const t = mockTrack(incidentId, ctx.storeId, Date.parse(ctx.openedAt));
      return wait({ incidentId, state: 'tracking', track: t, vehicle: t.vehicle ?? null, widthM: W, heightM: H, zones: s.map.zones, walls: s.map.walls,
        cameras: s.cameras.map((c) => ({ cameraId: c.cameraId, name: c.name, source: c.source ?? 'store', placement: c.placement ?? null })) });
    }
    const b = await get<any>(`/incidents/${enc(incidentId)}/track`); // eslint-disable-line @typescript-eslint/no-explicit-any
    return { ...b, widthM: b.floorPlan?.widthM ?? 50, heightM: b.floorPlan?.heightM ?? 30 };
  },

  joinViewer: async (incidentId: string, v: Partial<ViewerState>, ctx: { storeId: string; openedAt: string }): Promise<{ viewer: ViewerState; tiles: ViewerTile[] }> => {
    if (usingMock) {
      const viewer: ViewerState = { viewerId: `v-${Math.random().toString(36).slice(2, 8)}`, mode: v.pinnedCameraId ? 'pinned' : 'follow', layout: 4, ...v };
      mockViewers.set(viewer.viewerId, { ...viewer, incidentId });
      return wait({ viewer, tiles: mockTiles(incidentId, viewer, Date.parse(ctx.openedAt), ctx.storeId) });
    }
    return post(`/incidents/${enc(incidentId)}/viewers`, v);
  },

  updateViewer: async (incidentId: string, viewerId: string, patch: Omit<Partial<ViewerState>, 'replayFrom'> & { replayFrom?: number | null }, ctx: { storeId: string; openedAt: string }): Promise<{ viewer: ViewerState; tiles: ViewerTile[] }> => {
    if (usingMock) {
      const cur = mockViewers.get(viewerId)!;
      const next = { ...cur, ...patch } as ViewerState & { incidentId: string };
      if (patch.pinnedCameraId && !patch.mode) next.mode = 'pinned';
      if (patch.replayFrom === null) delete next.replayFrom;
      mockViewers.set(viewerId, next);
      return wait({ viewer: next, tiles: mockTiles(incidentId, next, Date.parse(ctx.openedAt), ctx.storeId) });
    }
    return http('PUT', `/incidents/${enc(incidentId)}/viewers/${enc(viewerId)}`, patch);
  },

  leaveViewer: async (incidentId: string, viewerId: string): Promise<void> => {
    if (usingMock) { mockViewers.delete(viewerId); return; }
    await http('DELETE', `/incidents/${enc(incidentId)}/viewers/${enc(viewerId)}`).catch(() => undefined);
  },

  viewers: async (incidentId: string): Promise<OtherViewer[]> => {
    if (usingMock) {
      const mine = [...mockViewers.values()].filter((v) => v.incidentId === incidentId).map((v) => ({ viewerId: v.viewerId, sub: 'you', mode: v.mode, layout: v.layout, replaying: Boolean(v.replayFrom), you: true }));
      return wait([...mine, { viewerId: 'v-other', sub: 'R. Patel (monitor)', mode: 'follow' as ViewMode, layout: 4 as Layout, replaying: false, you: false }]);
    }
    return (await get<{ viewers: OtherViewer[] }>(`/incidents/${enc(incidentId)}/viewers`)).viewers;
  },
};

export { beamPolygon };
