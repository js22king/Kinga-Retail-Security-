import type { Assignment, DeviceRecord, InventoryItem } from './types.js';

/**
 * Rules for tagging modules to merchandise. Links are always temporary: they live in the
 * Assignments table and are closed on Release, so a module can be reused for its whole life.
 */

export const MAX_PALLET_MODULES = 50;

export class AssignmentError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
    readonly moduleId?: string,
  ) {
    super(message);
  }
}

export function checkAssignable(device: DeviceRecord | undefined, moduleId: string, storeId: string): DeviceRecord {
  if (!device) throw new AssignmentError(`module ${moduleId} is not registered`, 404, moduleId);
  if (device.storeId !== storeId) throw new AssignmentError(`module ${moduleId} belongs to another store`, 409, moduleId);
  if (device.currentAssignmentId) {
    throw new AssignmentError(`module ${moduleId} is still assigned; release it first`, 409, moduleId);
  }
  if (device.openIncidentId) {
    throw new AssignmentError(`module ${moduleId} is part of an open incident`, 409, moduleId);
  }
  return device;
}

export function checkItem(item: InventoryItem | undefined, sku: string): InventoryItem {
  if (!item) throw new AssignmentError(`item ${sku} is not in this store's inventory`, 404);
  if (!item.active) throw new AssignmentError(`item ${sku} is inactive`, 409);
  return item;
}

/** Validates a pallet save: one item, many distinct modules, all or nothing. */
export function checkPallet(moduleIds: readonly string[]): string[] {
  const unique = [...new Set(moduleIds.map((m) => m.trim()).filter(Boolean))];
  if (unique.length === 0) throw new AssignmentError('pallet has no modules');
  if (unique.length !== moduleIds.length) throw new AssignmentError('pallet lists a module more than once');
  if (unique.length > MAX_PALLET_MODULES) {
    throw new AssignmentError(`a pallet save holds at most ${MAX_PALLET_MODULES} modules; save in batches`);
  }
  return unique;
}

export function newAssignment(input: {
  assignmentId: string;
  moduleId: string;
  storeId: string;
  sku: string;
  assignedBy: string;
  now: number;
  palletSessionId?: string;
}): Assignment {
  return {
    assignmentId: input.assignmentId,
    moduleId: input.moduleId,
    storeId: input.storeId,
    sku: input.sku,
    assignedBy: input.assignedBy,
    startedAt: input.now,
    palletSessionId: input.palletSessionId,
    storeSku: `${input.storeId}#${input.sku}`,
  };
}
