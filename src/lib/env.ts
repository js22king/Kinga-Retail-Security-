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
  get devices() { return env('DEVICES_TABLE'); },
  get inventory() { return env('INVENTORY_TABLE'); },
  get assignments() { return env('ASSIGNMENTS_TABLE'); },
  get inventoryUploads() { return env('INVENTORY_UPLOADS_TABLE'); },
  get incidents() { return env('INCIDENTS_TABLE'); },
  get incidentEvents() { return env('INCIDENT_EVENTS_TABLE'); },
  get breadcrumbs() { return env('BREADCRUMBS_TABLE'); },
  get locks() { return env('LOCKS_TABLE'); },
  get custody() { return env('CUSTODY_TABLE'); },
  get tombstones() { return env('TOMBSTONES_TABLE'); },
  get batteryHistory() { return env('BATTERY_HISTORY_TABLE'); },
};

export const now = () => Date.now();
export const epochSeconds = (ms: number) => Math.floor(ms / 1000);
