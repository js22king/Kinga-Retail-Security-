# Phone alerts (push)

When an alarm goes off, the people the alert roster picks (see [camera-map-and-tracking.md](camera-map-and-tracking.md))
get a banner on their phone as well as the dashboard pop-up. Tapping it opens the AI tracking view for that incident.

## What gets pushed

| Event | Who | Banner |
|---|---|---|
| Alarm Alert | Watching admins, on-shift monitors and managers (`detail.push`), then escalation tiers if nobody acknowledges | "Tag ripped off in Electronics · AI is following the subject on CAM-04" · stays on screen |
| Geofence Approach | Notified viewers | "Subject nearing Exit · about 3 m away" |
| Geofence Breach | Notified viewers | "Geofence breached: Exit" |
| Keep Distance Notice | On-shift floor staff | "Alarm nearby: keep your distance" (no video link) |
| Backtrack Complete | Notified viewers | "Arrival traced to a vehicle" (quiet) |

Every banner is silent: no sound key on iOS, `default_sound: false` on Android, `silent: true` on the web. The store
stays silent on-site. Payloads carry the zone, the camera id and the incident link only: no stills, no plate, nothing
about the person. A user who removed push from their incident alert channels is skipped. Each delivery (reached,
failed, opted out, no device) is written to the incident's chain of custody.

## Three kinds of device

| Kind | How it registers | Needs |
|---|---|---|
| Web app (phone or desktop) | Settings > Phone alerts > "Get alerts on this device" (Web Push, VAPID) | Nothing from Apple or Google. On iPhone the app must be added to the Home Screen first (iOS 16.4+) |
| Native iOS build | The app posts its APNs token to `POST /me/devices` | Apple Developer account, APNs auth key |
| Native Android build | The app posts its FCM token to `POST /me/devices` | Firebase project, service-account JSON |

There is no native app in this repo yet; the web app installed on the phone is the phone app today.

## Setup

```bash
npm run deploy
npm run setup-push -- --stage dev --vapid --contact security@yourcompany.com    # web push, works right away
# later, once the native apps exist:
npm run setup-push -- --stage dev --apns-key ./AuthKey_X.p8 --apns-key-id X --apns-team-id T --apns-bundle-id com.kinga.app
npm run setup-push -- --stage dev --fcm-service-account ./firebase-sa.json
npx cdk deploy -c apnsPlatformArn=... -c fcmPlatformArn=...                      # the script prints this line
```

## Code

| Part | File |
|---|---|
| Banner text, silent payloads, recipient pick, device validation | `src/domain/push.ts` |
| Sending (web-push library, SNS endpoints), dead-device cleanup | `src/lib/push.ts` |
| `GET /push/config`, `GET/POST /me/devices`, `DELETE /me/devices/{id}`, `POST /me/devices/{id}/test` | `src/handlers/push-api.ts` |
| EventBridge rule `PushDelivery` | `src/handlers/push-delivery.ts`, `infra/kinga-stack.ts` |
| Service worker, manifest, Settings card | `web/public/sw.js`, `web/public/manifest.webmanifest`, `web/src/api/push.ts`, `PhoneAlerts` in `web/src/app/screens-more.tsx` |
| One-time keys and platform apps | `scripts/setup-push.ts` |
