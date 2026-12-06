// Real-time incident alerts. The backend has no push socket yet, so this polls
// the store incident lists: every 4 s while the tab is visible, every 15 s in
// the background. Swap `subscribeIncidents` for a WebSocket/AppSync stream
// when one exists; callers only see the callback.
import { api } from './client';
import type { Incident } from './types';

const ACTIVE = new Set(['open', 'identifying', 'tracking']);
const RANK = { low: 0, medium: 1, high: 2, critical: 3 } as const;

export interface AlertEvent { incident: Incident; reason: 'new' | 'escalated' }

export function subscribeIncidents(storeIds: string[], onAlert: (e: AlertEvent) => void, onList?: (l: Incident[]) => void): () => void {
  const seen = new Map<string, Incident['severity']>();
  let primed = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function tick() {
    try {
      const list = await api.incidents(storeIds);
      onList?.(list);
      for (const i of list) {
        if (!ACTIVE.has(i.state)) continue;
        const prev = seen.get(i.id);
        if (primed && prev === undefined) onAlert({ incident: i, reason: 'new' });
        else if (primed && prev && RANK[i.severity] > RANK[prev]) onAlert({ incident: i, reason: 'escalated' });
        seen.set(i.id, i.severity);
      }
      primed = true;
    } catch { /* keep polling; the page shows its own errors */ }
    if (!stopped) timer = setTimeout(tick, document.hidden ? 15000 : 4000);
  }
  const wake = () => { if (!document.hidden) { clearTimeout(timer); tick(); } };
  document.addEventListener('visibilitychange', wake);
  tick();
  return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', wake); };
}
