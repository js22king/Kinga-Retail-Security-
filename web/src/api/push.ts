// Phone alerts: registers this browser (installed web app) for silent Web Push alarm banners.
// Native iOS/Android builds register their APNs/FCM token through the same POST /me/devices.
import { get, http, post, enc, usingMock } from './client';

export interface PushConfig { web: boolean; vapidPublicKey: string | null; ios: boolean; android: boolean }
export interface PushDeviceView { deviceId: string; platform: 'web' | 'ios' | 'android'; label: string | null; createdAt: number; lastSeenAt: number; lastError: string | null }

export type PushSupport = 'ok' | 'unsupported' | 'needs_install' | 'denied';

/** iOS only allows Web Push for web apps added to the Home Screen (iOS 16.4+). */
export function pushSupport(): PushSupport {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
    return ios && !(navigator as { standalone?: boolean }).standalone ? 'needs_install' : 'unsupported';
  }
  if (Notification.permission === 'denied') return 'denied';
  return 'ok';
}

function keyBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (b64url.length % 4)) % 4);
  const raw = atob((b64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function registration() {
  return navigator.serviceWorker.register('./sw.js', { scope: './' });
}

function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android phone' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : 'This device';
  return `${os} · web app`;
}

let mockDevices: PushDeviceView[] = [];

export const pushApi = {
  config: async (): Promise<PushConfig> => (usingMock ? { web: true, vapidPublicKey: null, ios: false, android: false } : get('/push/config')),
  devices: async (): Promise<PushDeviceView[]> => (usingMock ? mockDevices : (await get<{ devices: PushDeviceView[] }>('/me/devices')).devices),

  /** Asks permission, subscribes this browser and registers it. Returns the device, or a reason it could not. */
  enableHere: async (): Promise<{ device?: PushDeviceView; error?: string }> => {
    const s = pushSupport();
    if (s === 'needs_install') return { error: 'On iPhone, add Kinga to your Home Screen first (Share, then Add to Home Screen), then open it from there.' };
    if (s === 'unsupported') return { error: 'This browser cannot get push alerts.' };
    if (s === 'denied') return { error: 'Notifications are blocked for Kinga. Allow them in your browser or phone settings.' };
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return { error: 'Notifications were not allowed.' };
    if (usingMock) {
      await registration().catch(() => undefined);
      const d: PushDeviceView = { deviceId: `web-demo-${Date.now()}`, platform: 'web', label: deviceLabel(), createdAt: Date.now(), lastSeenAt: Date.now(), lastError: null };
      mockDevices = [d, ...mockDevices.filter((x) => x.label !== d.label)];
      return { device: d };
    }
    const cfg = await pushApi.config();
    if (!cfg.web || !cfg.vapidPublicKey) return { error: 'Phone alerts are not switched on for this account yet. Ask your administrator.' };
    const reg = await registration();
    await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(cfg.vapidPublicKey) }));
    const device = await post<PushDeviceView>('/me/devices', { platform: 'web', label: deviceLabel(), subscription: sub.toJSON() });
    return { device };
  },

  remove: async (deviceId: string) => {
    if (usingMock) { mockDevices = mockDevices.filter((d) => d.deviceId !== deviceId); return; }
    await http('DELETE', `/me/devices/${enc(deviceId)}`);
  },

  /** Shows a test banner: from the server when connected, locally from the service worker in the demo. */
  test: async (deviceId: string): Promise<string> => {
    if (usingMock) {
      const reg = await navigator.serviceWorker?.getRegistration('./').catch(() => undefined);
      const opts = { body: 'Alarm alerts will look like this. They never make a sound.', tag: 'kinga-test', silent: true } as NotificationOptions;
      if (reg) await reg.showNotification('Kinga test alert', opts); else new Notification('Kinga test alert', opts);
      return 'Test banner shown on this device.';
    }
    const r = await post<{ result: string }>(`/me/devices/${enc(deviceId)}/test`, {}).catch((e: Error) => ({ result: e.message }));
    return r.result === 'sent' ? 'Test banner sent.' : r.result === 'gone' ? 'That device no longer accepts alerts and was removed.' : `Test failed: ${r.result}`;
  },
};

/** Keeps the backend registration fresh when the browser rotates the subscription. */
export function watchResubscribe() {
  if (usingMock || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.addEventListener('message', (e) => {
    if ((e.data as { type?: string })?.type === 'kinga-push-resubscribe' && Notification.permission === 'granted') void pushApi.enableHere();
  });
}
