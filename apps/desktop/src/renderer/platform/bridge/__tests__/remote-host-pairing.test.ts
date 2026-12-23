// Add a Mac in the window: a refresh reads main's pairing list, but main's
// events keep arriving while that read is in flight. A list read before an
// event never undoes it, and an older refresh never replaces a newer one.

import { describe, expect, it } from "vitest";
import { RemotePairingClient, type RemotePairingCommands } from "../remote-host-pairing";

const P1 = "00000000-0000-4000-8000-000000000001";
const P2 = "00000000-0000-4000-8000-000000000002";
const HOST = "00000000-0000-4000-8000-000000000003";
const code = {
  code: "4821-7730", hostId: HOST, hostKeyFingerprint: "SHA256:host", controllerKeyFingerprint: "SHA256:controller",
  expiresAt: 1_000, instruction: "Compare the code.",
};
const failed = { step: "failed", reason: "cancelled" } as const;
const confirm = { step: "confirm-code", code } as const;
const waiting = { step: "waiting", code } as const;

/** A client over main's commands, whose pairing-list reads answer only when the test says. */
function client() {
  const reads: Array<(state: unknown) => void> = [];
  const commands = {
    pairings: () => new Promise(resolve => reads.push(state => resolve({ ok: true, result: state }))),
  } as unknown as RemotePairingCommands;
  const window = new RemotePairingClient({ commands, active: () => true });
  window.enable();
  const answer = (index: number, active: Array<{ pairingId: string; progress: unknown }>) => reads[index]!({ active, pending: [] });
  const steps = () => Object.fromEntries(window.snapshot().pairings.map(entry => [entry.pairingId, entry.progress.step]));
  return { window, answer, steps };
}

describe("refreshing the window's pairings", () => {
  it("keeps a step main reported after the read was sent", async () => {
    const { window, answer, steps } = client();
    window.apply({ kind: "pairing", pairingId: P1, progress: confirm });
    const refreshed = window.refresh();
    // Main read the list while P1 asked for the code, then P1 moved on and P2 started.
    window.apply({ kind: "pairing", pairingId: P1, progress: waiting });
    window.apply({ kind: "pairing", pairingId: P2, progress: confirm });
    answer(0, [{ pairingId: P1, progress: confirm }]);
    await refreshed;
    expect(steps()).toEqual({ [P1]: "waiting", [P2]: "confirm-code" });
  });

  it("keeps a failure main reported after the read, though the read still listed the pairing as active", async () => {
    const { window, answer, steps } = client();
    window.apply({ kind: "pairing", pairingId: P1, progress: waiting });
    const refreshed = window.refresh();
    window.apply({ kind: "pairing", pairingId: P1, progress: failed });
    answer(0, [{ pairingId: P1, progress: waiting }]);
    await refreshed;
    expect(steps()).toEqual({ [P1]: "failed" });
  });

  it("an older refresh that answers last never replaces a newer one", async () => {
    const { window, answer, steps } = client();
    window.apply({ kind: "pairing", pairingId: P1, progress: confirm });
    const older = window.refresh();
    const newer = window.refresh();
    answer(1, [{ pairingId: P1, progress: waiting }]);
    await newer;
    answer(0, [{ pairingId: P1, progress: confirm }, { pairingId: P2, progress: confirm }]);
    await older;
    expect(steps()).toEqual({ [P1]: "waiting" });
  });

  it("keeps an ended pairing's outcome through later refreshes until the owner dismisses it", async () => {
    const { window, answer, steps } = client();
    window.apply({ kind: "pairing", pairingId: P1, progress: failed });
    // Main retired the ended run, so a later read no longer lists it: the outcome stays on the screens.
    const first = window.refresh();
    answer(0, []);
    await first;
    expect(steps()).toEqual({ [P1]: "failed" });
    const second = window.refresh();
    answer(1, [{ pairingId: P2, progress: confirm }]);
    await second;
    expect(steps()).toEqual({ [P1]: "failed", [P2]: "confirm-code" });
    window.dismiss(P1);
    const third = window.refresh();
    answer(2, [{ pairingId: P2, progress: confirm }]);
    await third;
    expect(steps()).toEqual({ [P2]: "confirm-code" });
  });
});

describe("the end of a pairing", () => {
  // Main describes a computer this Mac already knew more fully, one that is added again or belongs to an organization.
  it.each([["new here", {}], ["added again", { organizationId: null }],
    ["an organization's", { organizationId: P2, historyProhibited: true, unconfirmed: true }]] as const)("reaches the window for a computer that is %s", (_, known) => {
    const { window, steps } = client();
    window.apply({ kind: "pairing", pairingId: P1, progress: waiting });
    window.apply({ kind: "pairing", pairingId: P1, progress: { step: "approved", host: {
      hostId: HOST, name: "Mac mini", hostKeyFingerprint: "SHA256:host", carrier: "relay", sshKeyFingerprint: null, lastSeen: 1, repositoryLabels: {},
      connected: false, state: null, grant: { repositories: {} }, pairing: "0".repeat(32), ...known,
    } } });
    expect(steps()).toEqual({ [P1]: "approved" });
  });
});
