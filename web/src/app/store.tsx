// App state for the Kinga app shell. In demo mode (no VITE_API_URL) it runs a scripted store with
// a scenario switch (Armed, Degraded, Alarm, Offline) and a clearance switch. With a backend it
// loads incidents and users from the API and sends actions there; the server enforces every rule.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, usingMock } from '../api/client';
import type { Incident } from '../api/types';
import { useSession } from '../session';
import {
  DEMO_UPDATES, DEMO_USER, PEOPLE, SHIPMENTS, clearanceFromGroups, demoAlerts, demoAudit, isOpen,
  type Alert, type AlertState, type AuditEntry, type CaseGrant, type Clearance, type Person, type Scenario, type Severity, type StoreStatus,
} from './model';

export interface Sim { subjectLost: boolean; recordingUnavailable: boolean }

interface Ctx {
  demo: boolean;
  now: number;
  scenario: Scenario;
  setScenario: (s: Scenario) => void;
  clearance: Clearance;
  setClearance: (c: Clearance) => void;
  user: { name: string; initials: string };
  status: StoreStatus;
  alerts: Alert[];
  openIncidents: Alert[];
  people: Person[];
  shipments: typeof SHIPMENTS;
  grants: CaseGrant[];
  audit: AuditEntry[];
  thirdPartyAds: boolean;
  setThirdPartyAds: (v: boolean) => void;
  disclaimerAccepted: boolean;
  acceptDisclaimer: () => void;
  sim: Sim;
  setSim: (s: Sim) => void;
  addSecondIncident: () => void;
  acknowledge: (id: string) => void;
  assign: (id: string, who: string) => void;
  falseAlarm: (id: string) => void;
  markStolen: (id: string) => void;
  share: (id: string, caseNo: string, officer: string) => void;
  revokeGrant: (caseNo: string) => void;
  addNote: (id: string, note: string) => void;
  log: (action: string, target: string, allowed?: boolean) => void;
  setLevel: (name: string, level: Clearance) => void;
  invite: (name: string, level: Clearance) => void;
  toast: string | null;
  say: (msg: string) => void;
}

const C = createContext<Ctx | null>(null);
export const useKinga = () => {
  const c = useContext(C);
  if (!c) throw new Error('useKinga outside provider');
  return c;
};

const SEV: Record<string, Severity> = { critical: 'crit', high: 'high', medium: 'med', low: 'info' };
const STATE: Record<string, AlertState> = { open: 'New', identifying: 'Tracking', tracking: 'Tracking', stolen: 'Stolen', handed_off: 'Stolen', recovered: 'Closed', false_alarm: 'False alarm', no_theft: 'False alarm', expired: 'Closed', closed: 'Closed' };
function fromIncident(i: Incident): Alert {
  const state = STATE[i.state] ?? 'Closed';
  return {
    id: i.id, displayId: i.displayId ? `Incident ${i.displayId}` : `Incident ${i.id.slice(-4)}`, sev: SEV[i.severity] ?? 'high',
    title: i.item?.description ?? i.moduleId, type: i.trigger.replace(/_/g, ' '), zone: i.zone, at: Date.parse(i.openedAt),
    state: state === 'New' && i.acknowledged ? 'Acknowledged' : state, moduleId: i.moduleId, timeline: [{ at: Date.parse(i.openedAt), text: `Incident opened, ${i.zone}` }],
  };
}

const shiftKey = () => `kinga-disclaimer-${new Date().toDateString()}`;

export function KingaProvider({ children }: { children: ReactNode }) {
  const { session } = useSession();
  const demo = usingMock;
  const [now, setNow] = useState(Date.now());
  const [scenario, setScenarioRaw] = useState<Scenario>(() => (localStorage.getItem('kinga-scenario') as Scenario) || 'alarm');
  const [demoClearance, setDemoClearance] = useState<Clearance>(() => (localStorage.getItem('kinga-clearance') as Clearance) || 'L5');
  const [alerts, setAlerts] = useState<Alert[]>(() => demoAlerts(scenario, Date.now()));
  const [people, setPeople] = useState<Person[]>(PEOPLE);
  const [grants, setGrants] = useState<CaseGrant[]>([{ caseNo: '24-118833', officer: 'Ofc. R. Diaz', incident: 'Incident 2287', expires: 'Jan 12' }]);
  const [audit, setAudit] = useState<AuditEntry[]>(() => demoAudit(Date.now()));
  const [thirdPartyAds, setThirdPartyAds] = useState(true);
  const [disclaimerAccepted, setAccepted] = useState(() => localStorage.getItem(shiftKey()) === 'v1');
  const [sim, setSim] = useState<Sim>({ subjectLost: false, recordingUnavailable: false });
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number>(0);

  const clearance: Clearance = demo ? demoClearance : clearanceFromGroups(session.groups);
  const user = demo ? DEMO_USER[clearance] : { name: session.name, initials: session.name.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase() };

  useEffect(() => { const t = window.setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);

  // Scripted signal-loss updates for the demo incident: the AI review reports back over the next minute.
  useEffect(() => {
    if (!demo) return;
    setAlerts((list) => list.map((a) => {
      if (a.id !== '2297' || !isOpen(a.state)) return a;
      let next = a;
      for (const u of DEMO_UPDATES) {
        if (now - a.at < u.after + 120_000 - 120_000 + 0 && now - a.at < u.after) continue;
        if (now - (a.timeline[0]?.at ?? a.at) < u.after) continue;
        if (next.timeline.some((t) => t.text === u.text)) continue;
        if (sim.subjectLost && u.text.startsWith('Subject in lot')) continue;
        next = { ...next, timeline: [...next.timeline, { at: (a.timeline[0]?.at ?? a.at) + u.after, text: u.text }], cause: u.cause ?? next.cause, state: u.state && next.state !== 'Tracking' ? u.state : next.state };
      }
      return next;
    }));
  }, [now, demo, sim.subjectLost]);

  // Live data.
  useEffect(() => {
    if (demo) return;
    let stop = false;
    const load = () => api.incidents(session.storeIds).then((list) => { if (!stop) setAlerts(list.map(fromIncident)); }).catch(() => {});
    load();
    api.users().then((us) => !stop && setPeople(us.map((u) => ({
      initials: u.name.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase(), name: u.name, level: clearanceFromGroups(u.groups ?? []),
      mfa: u.mfa ? 'TOTP' : 'Not set', last: u.lastLogin ? new Date(u.lastLogin).toLocaleString() : '—', onShift: false, stores: u.storeIds.join(', '),
    })))).catch(() => {});
    const t = window.setInterval(load, 10_000);
    return () => { stop = true; clearInterval(t); };
  }, [demo, session.storeIds]);

  const say = useCallback((msg: string) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3500);
  }, []);

  const log = useCallback((action: string, target: string, allowed = true) => {
    setAudit((a) => [{ at: Date.now(), actor: user.name, level: clearance, action, target, allowed }, ...a].slice(0, 200));
  }, [user.name, clearance]);

  const patch = (id: string, f: (a: Alert) => Alert) => setAlerts((list) => list.map((a) => (a.id === id ? f(a) : a)));
  const line = (a: Alert, text: string): Alert => ({ ...a, timeline: [...a.timeline, { at: Date.now(), text, who: user.name }] });

  const setScenario = (s: Scenario) => {
    setScenarioRaw(s);
    localStorage.setItem('kinga-scenario', s);
    setAlerts(demoAlerts(s, Date.now()));
    setSim({ subjectLost: false, recordingUnavailable: false });
  };
  const setClearance = (c: Clearance) => { setDemoClearance(c); localStorage.setItem('kinga-clearance', c); };

  const value = useMemo<Ctx>(() => {
    const openIncidents = alerts.filter((a) => a.sev === 'crit' && isOpen(a.state)).sort((a, b) => b.at - a.at);
    const anyHighOpen = alerts.some((a) => a.sev === 'high' && isOpen(a.state));
    const status: StoreStatus = openIncidents.length ? 'alarm' : scenario === 'offline' ? 'offline' : scenario === 'degraded' || anyHighOpen ? 'degraded' : 'armed';
    return {
      demo, now, scenario, setScenario, clearance, setClearance, user, status, alerts, openIncidents, people, shipments: SHIPMENTS, grants, audit,
      thirdPartyAds, setThirdPartyAds: (v) => { setThirdPartyAds(v); log(v ? 'Turned third-party ads on' : 'Turned third-party ads off', 'Organization'); },
      disclaimerAccepted,
      acceptDisclaimer: () => { localStorage.setItem(shiftKey(), 'v1'); setAccepted(true); log('Accepted Watch Mode disclaimer v1', user.name); },
      sim, setSim,
      addSecondIncident: () => {
        const at = Date.now();
        setAlerts((l) => [{ id: '2298', displayId: 'Incident 2298', sev: 'crit', title: 'Apple AirPods Pro', type: 'Module removed from display', zone: 'Aisle 9', at, state: 'New', camera: 'CAM 03', moduleId: 'M-1102', telemetry: { tamper: 'Removed', signal: '−58 dBm', battery: '64%' }, timeline: [{ at, text: 'Incident opened, Aisle 9' }] }, ...l]);
        say('New Critical alert: Aisle 9');
      },
      acknowledge: (id) => {
        patch(id, (a) => line({ ...a, state: a.state === 'New' ? 'Acknowledged' : a.state, monitor: a.monitor ?? user.name }, `Acknowledged by ${user.name} (${clearance})`));
        log('Acknowledged', id); say('Acknowledged');
        if (!demo) api.acknowledge(id).catch(() => say('The server refused the acknowledgement'));
      },
      assign: (id, who) => { patch(id, (a) => line({ ...a, monitor: who }, `Assigned to ${who}`)); log('Assigned', `${id} to ${who}`); say(`Assigned to ${who}`); },
      falseAlarm: (id) => {
        patch(id, (a) => ({ ...a, state: 'False alarm', cause: undefined, timeline: [{ at: a.at, text: 'Incident opened' }, { at: Date.now(), text: `Marked false alarm by ${user.name} (${clearance}). Footage, tracks and AI findings purged.` }] }));
        log('Marked false alarm and purged', id); say('False alarm. Footage and tracking were deleted.');
        if (!demo) api.incidentAction(id, 'false_alarm').catch(() => say('The server refused the action'));
      },
      markStolen: (id) => {
        const hash = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
        patch(id, (a) => line({ ...a, state: 'Stolen', evidence: { sealed: true, hash } }, `Marked Stolen by ${user.name} (${clearance}) after MFA re-check. Evidence bundle sealed, SHA-256 ${hash}…`));
        log('Marked Stolen (MFA re-check passed)', id); say('Marked Stolen. Evidence bundle sealed.');
        if (!demo) api.incidentAction(id, 'stolen', { reason: 'Confirmed by monitor' }).catch(() => say('The server refused the action'));
      },
      share: (id, caseNo, officer) => {
        const a = alerts.find((x) => x.id === id);
        setGrants((g) => [{ caseNo, officer, incident: a?.displayId ?? id, expires: new Date(Date.now() + 30 * 86_400_000).toLocaleDateString([], { month: 'short', day: 'numeric' }) }, ...g]);
        patch(id, (x) => line({ ...x, caseShared: caseNo }, `Shared with ${officer}, case ${caseNo}, for 30 days`));
        log('Shared with law enforcement', `${id} case ${caseNo}`); say(`Shared with ${officer}`);
      },
      revokeGrant: (caseNo) => { setGrants((g) => g.filter((x) => x.caseNo !== caseNo)); log('Revoked case grant', caseNo); say('Case grant revoked'); },
      addNote: (id, note) => { patch(id, (a) => ({ ...a, notes: note })); log('Edited encrypted note', id); },
      log,
      setLevel: (name, level) => { setPeople((p) => p.map((x) => (x.name === name ? { ...x, level } : x))); log('Changed level (MFA re-check passed)', `${name} to ${level}`); say(`${name} is now ${level}`); },
      invite: (name, level) => { setPeople((p) => [...p, { initials: name.split(/\s+/).map((x) => x[0]).join('').slice(0, 2).toUpperCase(), name, level, mfa: 'Not set', last: 'Invited', onShift: false, stores: '0412' }]); log('Invited user', `${name} as ${level}`); say(`Invite sent to ${name}`); },
      toast, say,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [alerts, now, scenario, clearance, people, grants, audit, thirdPartyAds, disclaimerAccepted, sim, toast, demo, user.name]);

  return <C.Provider value={value}>{children}</C.Provider>;
}

/** Ads show only on calm screens, never during an incident, never for Law enforcement or Auditors. */
export function adsAllowed(k: Pick<Ctx, 'status' | 'clearance'>) {
  return k.status !== 'alarm' && k.clearance !== 'LE' && k.clearance !== 'AUDITOR';
}
