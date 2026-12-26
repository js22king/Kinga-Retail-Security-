/** Reads a required environment variable. Lambdas fail fast at cold start when wiring is wrong. */
export function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

export const tables = {
  get organizations() { return env('ORGANIZATIONS_TABLE'); },
  get stores() { return env('STORES_TABLE'); },
  get gateways() { return env('GATEWAYS_TABLE'); },
  get auditLog() { return env('AUDIT_LOG_TABLE'); },
  get auditHeads() { return env('AUDIT_HEADS_TABLE'); },
  get transfers() { return env('TRANSFERS_TABLE'); },
  get firmware() { return env('FIRMWARE_TABLE'); },
  get otaDeployments() { return env('OTA_DEPLOYMENTS_TABLE'); },
  get storeFeed() { return env('STORE_FEED_TABLE'); },
  get sightings() { return env('SIGHTINGS_TABLE'); },
  get userPrefs() { return env('USER_PREFS_TABLE'); },
  get cameras() { return env('CAMERAS_TABLE'); },
  get tracks() { return env('TRACKS_TABLE'); },
  get viewers() { return env('VIEWER_SESSIONS_TABLE'); },
  get connections() { return env('CONNECTIONS_TABLE'); },
  get devices() { return env('DEVICES_TABLE'); },
  get inventory() { return env('INVENTORY_TABLE'); },
  get assignments() { return env('ASSIGNMENTS_TABLE'); },
  get inventoryUploads() { return env('INVENTORY_UPLOADS_TABLE'); },
  get incidents() { return env('INCIDENTS_TABLE'); },
  get incidentEvents() { return env('INCIDENT_EVENTS_TABLE'); },
  get breadcrumbs() { return env('BREADCRUMBS_TABLE'); },
  get locks() { return env('LOCKS_TABLE'); },
  get tombstones() { return env('TOMBSTONES_TABLE'); },
  get batteryHistory() { return env('BATTERY_HISTORY_TABLE'); },
};

export const now = () => Date.now();
export const epochSeconds = (ms: number) => Math.floor(ms / 1000);
