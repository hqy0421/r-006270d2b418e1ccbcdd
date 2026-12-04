import type { Storage } from "../journal/workbook.ts";
import type { DeviceIdentity } from "./model.ts";
import { stableHash } from "./model.ts";

export const DEVICE_KEY = "conservefield/device";

/** Load this install's stable device identity, creating and persisting it once. */
export async function loadOrCreateDevice(storage: Storage, label?: string): Promise<DeviceIdentity> {
  const raw = await storage.getItem(DEVICE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<DeviceIdentity>;
      if (typeof parsed.id === "string" && parsed.id && typeof parsed.label === "string" && parsed.label) {
        return { id: parsed.id, label: label?.trim() || parsed.label };
      }
    } catch {
      // fall through and recreate the device identity
    }
  }
  const device: DeviceIdentity = {
    id: `dev-${stableHash(`${Date.now()}-${Math.random()}`).slice(0, 10)}`,
    label: label?.trim() || `Field device ${new Date().toISOString().slice(0, 10)}`,
  };
  await storage.setItem(DEVICE_KEY, JSON.stringify(device));
  return device;
}

export async function saveDeviceLabel(storage: Storage, device: DeviceIdentity, label: string): Promise<DeviceIdentity> {
  const next: DeviceIdentity = { ...device, label: label.trim() || device.label };
  await storage.setItem(DEVICE_KEY, JSON.stringify(next));
  return next;
}
