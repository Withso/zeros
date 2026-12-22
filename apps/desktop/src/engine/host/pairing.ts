import { randomUUID } from "node:crypto";
import { REMOTE_PAIRING_TTL_MS, type RemoteGrantSummary } from "@zeros/protocol/remote-pairing";
import type { RemoteGrant } from "@zeros/protocol/remote-host";
import { OutdatedControllerError, type DeviceApproval, type HostControllers } from "./controllers";

/**
 * Pairing requests waiting for the host owner, for this boot only. Nothing
 * here is persisted, so a restart invalidates every unfinished pairing; the
 * controller's connection ends with the process and it must start again.
 *
 * Lifecycle: offered → confirmed → approved | refused | expired | cancelled.
 * Exactly one final state wins: every transition is a synchronous
 * check-and-set, and approval writes the registration and first grant in one
 * transaction whose last step re-checks this pairing.
 */

export type PairingFinal =
  | { kind: "approved"; controllerId: string; grant: RemoteGrantSummary }
  | { kind: "refused" | "expired" | "cancelled" };

export type PairingState = "offered" | "confirmed" | PairingFinal["kind"];

/** What the owner reviews. The comparison code is included because the admin channel is the owner's; the CLI never prints it. */
export interface PairingView {
  pairingId: string;
  state: "offered" | "confirmed";
  controllerName: string;
  controllerKey: string;
  hostKey: string;
  comparisonCode: string;
  createdAt: number;
  expiresAt: number;
}

export type PairingApproval =
  | { ok: true; controllerId: string; grant: RemoteGrant }
  | { ok: false; reason: "unknown" | "not-confirmed" | "final" | "expired" | "invalid-grant" | "outdated-controller"; message?: string };

interface Pairing {
  view: Omit<PairingView, "state">;
  state: PairingState;
  timer: ReturnType<typeof setTimeout> | null;
  /** The pairing's end on the monotonic clock; the wall-clock expiresAt is for display only. */
  deadline: number;
  listener: (final: PairingFinal) => void;
  takesEmptyGrant: boolean | undefined;
}

export interface HostPairingsDeps {
  controllers: Pick<HostControllers, "register">;
  hostKey: string;
  now?: () => number;
  /** Milliseconds on a clock that never jumps (performance.now by default): the pairing's lifetime. */
  monotonic?: () => number;
  newId?: () => string;
  ttlMs?: number;
}

export class HostPairings {
  private current: Pairing | null = null;
  private readonly now: () => number;
  private readonly monotonic: () => number;
  private readonly newId: () => string;
  private readonly ttlMs: number;

  constructor(private readonly deps: HostPairingsDeps) {
    this.now = deps.now ?? Date.now;
    this.monotonic = deps.monotonic ?? (() => performance.now());
    this.newId = deps.newId ?? randomUUID;
    this.ttlMs = deps.ttlMs ?? REMOTE_PAIRING_TTL_MS;
  }

  /**
   * Opens the one pending pairing, or refuses while another is live. The
   * listener hears the single final state, whichever path reaches it.
   */
  open(
    input: { controllerKey: string; controllerName: string; takesEmptyGrant?: boolean; comparisonCode: (pairingId: string) => string },
    listener: (final: PairingFinal) => void,
  ): { ok: true; pairingId: string; expiresAt: number } | { ok: false; reason: "busy" } {
    this.expireIfDue();
    if (this.current && !isFinal(this.current.state)) return { ok: false, reason: "busy" };
    const pairingId = this.newId();
    const createdAt = this.now();
    const expiresAt = createdAt + this.ttlMs;
    const pairing: Pairing = {
      view: {
        pairingId, controllerName: input.controllerName, controllerKey: input.controllerKey, hostKey: this.deps.hostKey,
        comparisonCode: input.comparisonCode(pairingId), createdAt, expiresAt,
      },
      state: "offered",
      timer: null,
      deadline: this.monotonic() + this.ttlMs,
      listener,
      takesEmptyGrant: input.takesEmptyGrant,
    };
    pairing.timer = setTimeout(() => this.expireIfDue(), this.ttlMs);
    pairing.timer.unref?.();
    this.current = pairing;
    return { ok: true, pairingId, expiresAt };
  }

  /** The controller's signed confirmation arrived for this pairing. */
  confirm(pairingId: string): boolean {
    const pairing = this.live(pairingId);
    if (!pairing || pairing.state !== "offered") return false;
    pairing.state = "confirmed";
    return true;
  }

  /** Cancel from the controller (signed, or its connection closed). */
  cancel(pairingId: string): boolean {
    return this.finish(pairingId, { kind: "cancelled" });
  }

  /** The owner refused. */
  refuse(pairingId: string): boolean {
    return this.finish(pairingId, { kind: "refused" });
  }

  /**
   * The owner approved. Effective only for a confirmed, unexpired pairing.
   * The controller registration and first grant commit in one transaction,
   * whose last step re-checks that this pairing is still the confirmed one; if
   * anything fails, nothing is registered and the pairing stays confirmed. A
   * device too old for the grant is refused instead, so it hears an answer.
   */
  approve(pairingId: string, input: DeviceApproval): PairingApproval {
    this.expireIfDue();
    const pairing = this.current?.view.pairingId === pairingId ? this.current : null;
    if (!pairing) return { ok: false, reason: "unknown" };
    if (pairing.state === "expired") return { ok: false, reason: "expired" };
    if (isFinal(pairing.state)) return { ok: false, reason: "final" };
    if (pairing.state !== "confirmed") return { ok: false, reason: "not-confirmed" };
    let grant: RemoteGrant;
    try {
      grant = this.deps.controllers.register(
        { deviceKey: pairing.view.controllerKey, displayName: pairing.view.controllerName, ...input, takesEmptyGrant: pairing.takesEmptyGrant },
        () => {
          if (this.current !== pairing || pairing.state !== "confirmed" || this.monotonic() >= pairing.deadline)
            throw new Error("The pairing ended before approval committed.");
        },
      );
    } catch (error) {
      if (error instanceof OutdatedControllerError) {
        this.settle(pairing, { kind: "refused" });
        return { ok: false, reason: "outdated-controller", message: error.message };
      }
      return { ok: false, reason: "invalid-grant", message: (error as Error).message };
    }
    this.settle(pairing, {
      kind: "approved", controllerId: grant.controllerId,
      grant: { grantEpoch: grant.epoch, repositories: grant.repositories, ...(grant.expiresAt === undefined ? {} : { expiresAt: grant.expiresAt }) },
    });
    return { ok: true, controllerId: grant.controllerId, grant };
  }

  /** The live pairing, if any, for the owner to review. */
  pending(): PairingView[] {
    this.expireIfDue();
    const pairing = this.current;
    if (!pairing || isFinal(pairing.state)) return [];
    return [{ ...pairing.view, state: pairing.state as "offered" | "confirmed" }];
  }

  state(pairingId: string): PairingState | undefined {
    this.expireIfDue();
    return this.current?.view.pairingId === pairingId ? this.current.state : undefined;
  }

  /** Host shutdown: every unfinished pairing is cancelled. */
  close(): void {
    if (this.current && !isFinal(this.current.state)) this.settle(this.current, { kind: "cancelled" });
  }

  private live(pairingId: string): Pairing | null {
    this.expireIfDue();
    const pairing = this.current;
    return pairing && pairing.view.pairingId === pairingId && !isFinal(pairing.state) ? pairing : null;
  }

  private finish(pairingId: string, final: PairingFinal): boolean {
    const pairing = this.live(pairingId);
    if (!pairing) return false;
    this.settle(pairing, final);
    return true;
  }

  private expireIfDue(): void {
    const pairing = this.current;
    // A wall clock set back never extends a pairing, and one set forward never cuts it short.
    if (pairing && !isFinal(pairing.state) && this.monotonic() >= pairing.deadline) this.settle(pairing, { kind: "expired" });
  }

  private settle(pairing: Pairing, final: PairingFinal): void {
    if (isFinal(pairing.state)) return;
    pairing.state = final.kind;
    if (pairing.timer) clearTimeout(pairing.timer);
    pairing.timer = null;
    try {
      pairing.listener(final);
    } catch {
      // A connection's failure to deliver the verdict never changes the outcome.
    }
  }
}

function isFinal(state: PairingState): boolean {
  return state !== "offered" && state !== "confirmed";
}
