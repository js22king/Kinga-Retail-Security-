import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { subscribeIncidents, type AlertEvent } from '../api/realtime';
import { useSession } from '../session';
import { SEVERITY, TRIGGER_LABEL } from '../format';
import { SeverityChip } from './ui';
import { IconX } from './icons';

interface Toast extends AlertEvent { key: string }

/**
 * Silent real-time alerts: in-app toasts, a browser notification (no sound),
 * a short vibration on phones, and an unacknowledged count in the tab title.
 */
export default function AlertCenter() {
  const { session } = useSession();
  const nav = useNavigate();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [perm, setPerm] = useState<NotificationPermission | 'unsupported'>(() => ('Notification' in window ? Notification.permission : 'unsupported'));
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const base = 'Kinga Retail Security';
    const stop = subscribeIncidents(session.storeIds, (e) => {
      const key = `${e.incident.id}-${e.reason}-${e.incident.severity}`;
      setToasts((t) => [{ ...e, key }, ...t.filter((x) => x.incident.id !== e.incident.id)].slice(0, 4));
      // Critical stays until dismissed; others fade after 20 s.
      if (e.incident.severity !== 'critical') timers.current.set(key, setTimeout(() => setToasts((t) => t.filter((x) => x.key !== key)), 20000));
      try { navigator.vibrate?.(e.incident.severity === 'critical' ? [80, 60, 80] : 40); } catch { /* unsupported */ }
      if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
        const n = new Notification(`${SEVERITY[e.incident.severity].label}: ${e.incident.item?.description ?? `Module ${e.incident.moduleId}`}`, {
          body: `${e.incident.storeName} · ${e.incident.zone} · ${TRIGGER_LABEL[e.incident.trigger as keyof typeof TRIGGER_LABEL] ?? e.incident.trigger}`,
          tag: e.incident.id, silent: true, requireInteraction: e.incident.severity === 'critical',
        });
        n.onclick = () => { window.focus(); nav(`/incidents/${e.incident.id}`); n.close(); };
      }
    }, (list) => {
      const n = list.filter((i) => !i.acknowledged && ['open', 'identifying', 'tracking'].includes(i.state)).length;
      document.title = n ? `(${n}) ${base}` : base;
    });
    const t = timers.current;
    return () => { stop(); t.forEach(clearTimeout); document.title = base; };
  }, [session.storeIds.join(), session.role, nav]); // eslint-disable-line react-hooks/exhaustive-deps

  const dismiss = (key: string) => setToasts((t) => t.filter((x) => x.key !== key));

  return (
    <>
      {perm === 'default' && (
        <button className="btn btn-sm btn-gold alert-enable" onClick={async () => setPerm(await Notification.requestPermission())}>
          Enable silent desktop alerts
        </button>
      )}
      <div className="toasts" role="region" aria-live="assertive" aria-label="Live alerts">
        {toasts.map((t) => (
          <div key={t.key} className={`toast ${t.incident.severity === 'critical' ? 'toast-critical' : ''}`}>
            <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
              <span className="row" style={{ gap: 8 }}><span className="pulse" aria-hidden /><strong>{t.reason === 'new' ? 'New alert' : 'Escalated'}</strong><SeverityChip s={t.incident.severity} /></span>
              <button className="btn btn-sm btn-ghost icon-btn" aria-label="Dismiss" onClick={() => dismiss(t.key)}><IconX width={16} /></button>
            </div>
            <div style={{ marginTop: 6 }}>{t.incident.item?.description ?? `Module ${t.incident.moduleId}`}</div>
            <div className="small muted">{t.incident.storeName} · {t.incident.zone} · {TRIGGER_LABEL[t.incident.trigger as keyof typeof TRIGGER_LABEL] ?? t.incident.trigger}</div>
            <Link to={`/incidents/${t.incident.id}`} className="btn btn-sm btn-gold" style={{ marginTop: 10 }} onClick={() => dismiss(t.key)}>Open incident</Link>
          </div>
        ))}
      </div>
    </>
  );
}
