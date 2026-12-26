import { HttpError, body, json, pathParam, router } from '../lib/http.js';
import { createEndpoint, forgetDevice, getDevice, listDevices, platformArn, putDevice, sendToDevice, vapidKeys } from '../lib/push.js';
import { MAX_DEVICES_PER_USER, PushError, deviceKey, validateRegistration, type PushDevice } from '../domain/push.js';

/**
 * Phones and browsers that get alarm pushes.
 *
 *   GET    /push/config          which kinds of push are set up, and the VAPID public key for web push
 *   GET    /me/devices           my registered devices (no tokens or keys returned)
 *   POST   /me/devices           register or refresh {platform, label?, subscription? | token?}
 *   DELETE /me/devices/{id}      stop pushing to that device
 *   POST   /me/devices/{id}/test send a quiet test banner
 */
const shown = (d: PushDevice) => ({ deviceId: d.deviceId, platform: d.platform, label: d.label ?? null, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, lastError: d.lastError ?? null });

export const handler = router({
  'GET /push/config': async () => {
    const v = await vapidKeys();
    return json(200, { web: Boolean(v), vapidPublicKey: v?.publicKey ?? null, ios: Boolean(platformArn('ios')), android: Boolean(platformArn('android')) });
  },

  'GET /me/devices': async (_e, p) => json(200, { devices: (await listDevices(p.sub)).map(shown) }),

  'POST /me/devices': async (event, p) => {
    let reg;
    try { reg = validateRegistration(body(event)); } catch (err) { if (err instanceof PushError) throw new HttpError(400, err.message); throw err; }
    if (reg.platform === 'web' && !(await vapidKeys())) throw new HttpError(503, 'web push is not set up yet');
    const deviceId = deviceKey(reg);
    const existing = await getDevice(p.sub, deviceId);
    if (!existing && (await listDevices(p.sub)).length >= MAX_DEVICES_PER_USER) throw new HttpError(409, `at most ${MAX_DEVICES_PER_USER} devices; remove one first`);
    let endpointArn = existing?.endpointArn;
    if (reg.platform !== 'web') {
      try { endpointArn = await createEndpoint(reg.platform, reg.token!, p.sub); } catch (err) {
        if ((err as { status?: number }).status === 503) throw new HttpError(503, (err as Error).message);
        throw err;
      }
    }
    const t = Date.now();
    const d: PushDevice = { sub: p.sub, deviceId, platform: reg.platform, label: reg.label ?? existing?.label, subscription: reg.subscription, token: reg.token, endpointArn, createdAt: existing?.createdAt ?? t, lastSeenAt: t };
    await putDevice(d);
    return json(existing ? 200 : 201, shown(d));
  },

  'DELETE /me/devices/{id}': async (event, p) => {
    const d = await getDevice(p.sub, pathParam(event, 'id'));
    if (!d) throw new HttpError(404, 'device not found');
    await forgetDevice(d);
    return json(204, null);
  },

  'POST /me/devices/{id}/test': async (event, p) => {
    const d = await getDevice(p.sub, pathParam(event, 'id'));
    if (!d) throw new HttpError(404, 'device not found');
    const r = await sendToDevice(d, { kind: 'backtrack_complete', title: 'Kinga test alert', body: 'Alarm alerts will look like this. They never make a sound.', url: '/settings', tag: 'kinga-test', incidentId: 'test', requireInteraction: false, interruption: 'passive', vibrate: [60] });
    return json(r === 'sent' ? 200 : r === 'gone' ? 410 : 502, { result: r });
  },
});
