// This app's side of pairing a device from a Cloud chat. Main holds the approver key and makes every signature; the
// renderer only shows the code to enter on the device, the device's name and the comparison code, and relays the
// person's choice.
//
// The comparison code is computed here from this app's own approver key and the machine key the control plane relayed,
// never taken from the server. Confirming names the code the person saw: main reads the pairing again, recomputes the
// code, and signs the machine key only when it is still the same, so a key swapped after the person looked is refused.
import { createHash } from "node:crypto";
import {
  deviceApproverProofMessage, devicePairingComparisonCode, type DevicePairingStates,
} from "@zeros/protocol/device-commands";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import type { ApproverKeys } from "./approver-key";
import type { DeviceControl } from "./control";

const sha256 = (data: Uint8Array) => new Uint8Array(createHash("sha256").update(data).digest());

export type DevicePairingView = {
  pairingId: string; state: (typeof DevicePairingStates)[number]; chatId: string; expiresAt: string;
  /** The device that entered the code, once one has. */
  machine: { name: string; platform: "darwin" | "linux" | "win32"; shell: "posix" | "powershell" } | null;
  /** Computed here; null until a device entered the code. */
  comparisonCode: string | null;
  deviceConfirmed: boolean; appConfirmed: boolean; machineId: string | null;
};

/** A refusal main explains; `code` is closed. */
export class DevicePairingError extends Error {
  constructor(readonly code: "signed_out" | "not_ready" | "changed" | "not_redeemed", message: string) { super(message); }
}

type Control = Pick<DeviceControl, "pairingIssue" | "pairingRead" | "pairingConfirm" | "pairingCancel">;

export class AppDevicePairing {
  constructor(private readonly deps: {
    control: Control; keys: ApproverKeys;
    session(): { accountId: string; sessionId: string } | null;
    device(): LocalCommandDevice | undefined;
  }) {}

  private ready() {
    const session = this.deps.session();
    if (!session) throw new DevicePairingError("signed_out", "Sign in to pair a device.");
    const device = this.deps.device();
    if (!device) throw new DevicePairingError("not_ready", "This app isn't connected to Zeros yet. Try again in a moment.");
    return { session, device };
  }

  /** A new code for the chat; any earlier open code of the chat ends. */
  async issue(workspaceId: string, chatId: string) {
    const { session, device } = this.ready();
    const signer = await this.deps.keys.loadOrCreate(session.accountId);
    const signature = signer.sign(deviceApproverProofMessage({ action: "issue", userId: session.accountId, sessionId: session.sessionId,
      deviceId: device.deviceId, workspaceId, chatId, approverKey: signer.publicKey }));
    return this.deps.control.pairingIssue(device, workspaceId, { chatId, approverKey: signer.publicKey, signature });
  }

  async read(workspaceId: string, pairingId: string): Promise<DevicePairingView> {
    const { session, device } = this.ready();
    const [view, signer] = await Promise.all([this.deps.control.pairingRead(device, workspaceId, pairingId), this.deps.keys.load(session.accountId)]);
    const comparisonCode = view.machine && signer ? devicePairingComparisonCode({ sha256 }, view.pairingId, signer.publicKey, view.machine.key) : null;
    return { pairingId: view.pairingId, state: view.state, chatId: view.chatId, expiresAt: view.expiresAt,
      machine: view.machine && { name: view.machine.name, platform: view.machine.platform, shell: view.machine.shell },
      comparisonCode, deviceConfirmed: view.deviceConfirmed, appConfirmed: view.appConfirmed, machineId: view.machineId };
  }

  /** The person saw `comparisonCode` match the device's. Signs the machine key only while it still gives that code. */
  async confirm(workspaceId: string, pairingId: string, comparisonCode: string): Promise<DevicePairingView> {
    const { session, device } = this.ready();
    const signer = await this.deps.keys.load(session.accountId);
    const view = await this.deps.control.pairingRead(device, workspaceId, pairingId);
    if (!signer) throw new DevicePairingError("changed", "This app no longer has the key that asked for this code. Ask for a new code.");
    if (!view.machine) throw new DevicePairingError("not_redeemed", "Enter the code on the device first.");
    const machineKey = view.machine.key;
    if (devicePairingComparisonCode({ sha256 }, pairingId, signer.publicKey, machineKey) !== comparisonCode)
      throw new DevicePairingError("changed", "The pairing changed after the code was shown. Cancel it and ask for a new code.");
    const signature = signer.sign(deviceApproverProofMessage({ action: "confirm", userId: session.accountId, pairingId, workspaceId,
      chatId: view.chatId, machineKey }));
    await this.deps.control.pairingConfirm(device, workspaceId, pairingId, { signature });
    return this.read(workspaceId, pairingId);
  }

  async cancel(workspaceId: string, pairingId: string): Promise<void> {
    const { device } = this.ready();
    await this.deps.control.pairingCancel(device, workspaceId, pairingId);
  }
}
