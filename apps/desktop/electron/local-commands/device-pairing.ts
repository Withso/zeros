// This app's side of pairing a device from a Cloud chat. Main holds the approver key and its nonces and makes every
// signature. The renderer only shows the code to enter on the device, the device's name and the comparison code, and
// relays the person's choice.
//
// The comparison code is short (30 bits) and the control plane relays both keys, so it is commit-reveal:
// - issue: commit to a fresh 32-byte nonce, held in main's memory only;
// - read: once the device's key and nonce are in, record exactly those, then reveal the nonce, once;
// - the code is computed here over the pairing id, both keys and both nonces, never taken from the server, and only
//   from the values recorded before the reveal. A relay that learns the nonce from the reveal cannot change what this
//   side shows.
// Confirming names the code the person saw. Main checks it against the recorded values, then signs them.
import { createHash, randomBytes } from "node:crypto";
import {
  deviceApproverProofMessage, devicePairingCommitmentMessage, devicePairingComparisonCode,
} from "@zeros/protocol/device-commands";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import type { DevicePairingAnswer, DevicePairingView } from "../../shared/device-pairing";
import type { ApproverKeys } from "./approver-key";
import { DeviceControlError, type DeviceControl } from "./control";

const sha256 = (data: Uint8Array) => new Uint8Array(createHash("sha256").update(data).digest());
/** Pairings this app holds a nonce for at once; a pairing lives at most 10 minutes. */
const HELD = 16;


/** A refusal main explains; `code` is closed. */
export class DevicePairingError extends Error {
  constructor(readonly code: "signed_out" | "not_ready" | "changed" | "not_redeemed", message: string) { super(message); }
}

type Control = Pick<DeviceControl, "pairingIssue" | "pairingRead" | "pairingReveal" | "pairingConfirm" | "pairingCancel">;
type Held = { nonce: string; approverKey: string; revealed: { machineKey: string; machineNonce: string } | null; chat: string; replaced?: true };

/** After these the next read says what ended the pairing. */
const ENDED = new Set(["pairing_expired", "pairing_cancelled"]);
/** For the window. `retry`: this answer settles nothing, so it asks again. */
export async function pairingAnswer<T>(run: Promise<T>): Promise<DevicePairingAnswer<T>> {
  try { return { ok: true, value: await run }; } catch (error) {
    const retry = error instanceof DevicePairingError ? error.code === "not_ready"
      : error instanceof DeviceControlError ? error.status >= 500 || error.status === 429 || ENDED.has(error.code)
      // No answer at all.
      : error instanceof TypeError || error instanceof DOMException;
    return { ok: false, retry };
  }
}

const changed = () => new DevicePairingError("changed", "The pairing changed after the code was shown. Cancel it and ask for a new code.");

export class AppDevicePairing {
  /** Per account and pairing: the nonce this app committed to, and what it revealed it for. Memory only. */
  private readonly held = new Map<string, Held>();

  constructor(private readonly deps: {
    control: Control;
    /** Resolved on first use, so startup never depends on pairing's storage. */
    keys(): ApproverKeys;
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
    const signer = await this.deps.keys().loadOrCreate(session.accountId);
    const nonce = randomBytes(32).toString("base64url");
    const approverCommitment = createHash("sha256").update(devicePairingCommitmentMessage(signer.publicKey, nonce)).digest("hex");
    const signature = signer.sign(deviceApproverProofMessage({ action: "issue", userId: session.accountId, sessionId: session.sessionId,
      deviceId: device.deviceId, workspaceId, chatId, approverKey: signer.publicKey, approverCommitment }));
    const reply = await this.deps.control.pairingIssue(device, workspaceId, { chatId, approverKey: signer.publicKey, approverCommitment, signature });
    const chat = `${session.accountId}:${workspaceId}:${chatId}`;
    for (const held of this.held.values()) if (held.chat === chat) held.replaced = true;
    this.held.set(`${session.accountId}:${reply.pairingId}`, { nonce, approverKey: signer.publicKey, revealed: null, chat });
    while (this.held.size > HELD) this.held.delete(this.held.keys().next().value!);
    return reply;
  }

  /** The pairing as the server has it, revealing this app's nonce once the device's is in. The code comes only from
   * the values recorded before that reveal; a view that differs from them is refused. */
  private async current(workspaceId: string, pairingId: string) {
    const { session, device } = this.ready();
    const held = this.held.get(`${session.accountId}:${pairingId}`);
    let view = await this.deps.control.pairingRead(device, workspaceId, pairingId);
    if (held && view.machine && view.machineNonce && !view.approverNonce && view.state === "redeemed") {
      // Recorded before the nonce leaves this app: after it, nothing the server relays changes this side's code. A
      // reveal whose reply was lost is sent again, the same nonce for the same values only.
      if (!held.revealed) held.revealed = { machineKey: view.machine.key, machineNonce: view.machineNonce };
      else if (view.machine.key !== held.revealed.machineKey || view.machineNonce !== held.revealed.machineNonce) throw changed();
      try {
        view = await this.deps.control.pairingReveal(device, workspaceId, pairingId, { nonce: held.nonce });
      } catch (error) {
        // The server takes a nonce once: an earlier reveal of ours landed after all. Continue only with our own value;
        // the check below refuses any other.
        if (!(error instanceof DeviceControlError && error.code === "pairing_nonce_set")) throw error;
        view = await this.deps.control.pairingRead(device, workspaceId, pairingId);
      }
    }
    let comparisonCode: string | null = null;
    if (held?.revealed && view.approverNonce !== null) {
      if (view.approverNonce !== held.nonce || view.machine?.key !== held.revealed.machineKey || view.machineNonce !== held.revealed.machineNonce)
        throw changed();
      comparisonCode = devicePairingComparisonCode({ sha256 }, { pairingId, approverKey: held.approverKey, machineKey: held.revealed.machineKey,
        approverNonce: held.nonce, machineNonce: held.revealed.machineNonce });
    }
    return { session, device, held, view, comparisonCode };
  }

  async read(workspaceId: string, pairingId: string): Promise<DevicePairingView> {
    const { view, held, comparisonCode } = await this.current(workspaceId, pairingId);
    // Zeros cancels a code when its chat gets a newer one; nobody said no.
    return { pairingId: view.pairingId, state: held?.replaced && view.state === "cancelled" ? "expired" : view.state, chatId: view.chatId, expiresAt: view.expiresAt,
      machine: view.machine && { name: view.machine.name, platform: view.machine.platform, shell: view.machine.shell },
      comparisonCode, deviceConfirmed: view.deviceConfirmed, appConfirmed: view.appConfirmed, machineId: view.machineId };
  }

  /** The person saw `comparisonCode` match the device's. Signs only the values that give that code. */
  async confirm(workspaceId: string, pairingId: string, comparisonCode: string): Promise<DevicePairingView> {
    const { session, device, held, view, comparisonCode: expected } = await this.current(workspaceId, pairingId);
    if (!view.machine) throw new DevicePairingError("not_redeemed", "Enter the code on the device first.");
    if (!held?.revealed || expected === null)
      throw new DevicePairingError("changed", "This app can't confirm this pairing. Cancel it and ask for a new code.");
    if (expected !== comparisonCode) throw changed();
    const signer = await this.deps.keys().load(session.accountId);
    if (signer?.publicKey !== held.approverKey)
      throw new DevicePairingError("changed", "This app no longer has the key that asked for this code. Ask for a new code.");
    const signature = signer.sign(deviceApproverProofMessage({ action: "confirm", userId: session.accountId, pairingId, workspaceId,
      chatId: view.chatId, machineKey: held.revealed.machineKey, approverNonce: held.nonce, machineNonce: held.revealed.machineNonce }));
    await this.deps.control.pairingConfirm(device, workspaceId, pairingId, { signature });
    return this.read(workspaceId, pairingId);
  }

  async cancel(workspaceId: string, pairingId: string): Promise<void> {
    const { session, device } = this.ready();
    this.held.delete(`${session.accountId}:${pairingId}`);
    await this.deps.control.pairingCancel(device, workspaceId, pairingId);
  }
}
