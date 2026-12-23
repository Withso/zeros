import type { DevicePairingStates } from "@zeros/protocol/device-commands";

export type DevicePairingView = {
  pairingId: string; state: (typeof DevicePairingStates)[number]; chatId: string; expiresAt: string;
  /** The device that entered the code, once one has. */
  machine: { name: string; platform: "darwin" | "linux" | "win32"; shell: "posix" | "powershell" } | null;
  /** Computed by main; null until the device's nonce is in and this app revealed its own. */
  comparisonCode: string | null;
  deviceConfirmed: boolean; appConfirmed: boolean; machineId: string | null;
};
export type DevicePairingAnswer<T> = { ok: true; value: T } | { ok: false; retry: boolean };
