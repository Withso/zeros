// Gate 2.6b: what the window may offer for a send whose result never
// arrived, from the host's evidence alone: Send prompt as new only for an
// outcome-unknown prompt with its original text, never for a workspace or chat
// creation or a restored notice; each send scoped to its own destination.
import { describe, expect, it } from "vitest";
import type { RemoteUncertainSend } from "../../../platform/bridge/remote-host-bridge";
import { remoteUncertainCard, uncertainSendConcerns } from "../remote-uncertain-sends";

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const HOST = id(1), OTHER = id(2), W1 = id(20), W2 = id(21);
const send = (status: RemoteUncertainSend["status"], destination: RemoteUncertainSend["destination"], n = 50, operation = "chats.upsert"): RemoteUncertainSend =>
  ({ operationId: id(n), operation, status, sentAt: 1, destination });
const inW1 = { kind: "workspace" as const, hostId: HOST, workspaceId: W1 };
const inWeb = { kind: "repository" as const, hostId: HOST, repositoryId: "web" };

describe("uncertain sends in the window", () => {
  it("offers exactly what each piece of evidence allows", () => {
    const actions = (entry: RemoteUncertainSend, original = true) => remoteUncertainCard(entry, original);
    for (const operation of ["AGENT_PROMPT", "workspace.create", "chats.upsert"]) {
      const of = (status: RemoteUncertainSend["status"], destination: RemoteUncertainSend["destination"] = inW1) => send(status, destination, 50, operation);
      expect(actions(of("sent"))).toMatchObject({ state: "no-reply", actions: ["check-status"], duplicateWarning: false });
      // A missing receipt does not show the host never received it: only the identical request goes again.
      expect(actions(of("unconfirmed"))).toMatchObject({ state: "unconfirmed", actions: ["retry", "dismiss"], duplicateWarning: false });
      expect(actions(of("accepted"))).toMatchObject({ state: "running", actions: ["check-status"] });
      // May have run, original retained: never a new send, whatever the operation.
      expect(actions(of("may-have-run"))).toMatchObject({ actions: ["check-status", "dismiss"], restored: false, duplicateWarning: true });
      // Restored after a restart: no parameters, no destination, so no status lookup and nothing to resend.
      expect(actions(of("may-have-run", null))).toMatchObject({ state: "may-have-run", actions: ["dismiss"], restored: true });
      for (const status of ["unknown", "outcome-unknown"] as const) {
        // Send prompt as new only for a prompt with its original text here; never for a workspace or chat creation.
        expect(actions(of(status))).toMatchObject({
          state: "outcome-unknown", actions: operation === "AGENT_PROMPT" ? ["send-as-new", "dismiss"] : ["dismiss"], duplicateWarning: true,
        });
        expect(actions(of(status), false).actions).toEqual(["dismiss"]);
        expect(actions(of(status, null)).actions).toEqual(["dismiss"]);
      }
    }
  });

  it("scopes a send to its own workspace, or to its repository for a create, and never a restored one to a workspace", () => {
    expect(uncertainSendConcerns(send("sent", inW1), inW1)).toBe(true);
    expect(uncertainSendConcerns(send("sent", inW1), { ...inW1, workspaceId: W2 })).toBe(false);
    expect(uncertainSendConcerns(send("sent", inW1), { ...inW1, hostId: OTHER })).toBe(false);
    expect(uncertainSendConcerns(send("sent", inWeb), inWeb)).toBe(true);
    expect(uncertainSendConcerns(send("sent", inWeb), inW1)).toBe(false);
    expect(uncertainSendConcerns(send("may-have-run", null), inW1)).toBe(false);
  });
});
